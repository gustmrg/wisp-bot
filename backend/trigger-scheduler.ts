import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import type { SessionReportUsage } from "../shared/contracts.js";
import type { PluginId } from "../shared/plugins.js";
import {
  MAX_PENDING_TRIGGER_EVENTS,
  MAX_TRIGGER_EVENTS_PER_POLL,
  MAX_TRIGGER_RUNS_KEPT,
  MAX_TRIGGERS_PER_WISP,
  WEBHOOK_SOURCE_ID,
  type Trigger,
  type TriggerEventRecord,
  type TriggerPauseReason,
  type TriggerRun,
  type TriggerRunStatus,
  type TriggerRunsView,
  type TriggerSourceId,
  type TriggersView,
  type WebhookReceiverView,
  type WebhookSecret,
} from "../shared/triggers.js";
import { sanitizeBackendError, WispBackendError } from "./backend-error.js";
import { BackgroundRunPool, MAX_CONCURRENT_BACKGROUND_RUNS } from "./background-run-pool.js";
import type { ConversationRepository } from "./conversation-repository.js";
import type { JobRunOutcome } from "./job-scheduler.js";
import { TriggerPollAccessError } from "./plugin-service.js";
import type { PluginPollResult } from "./plugin-types.js";
import type { StructuredLogger } from "./structured-logger.js";
import type { WebhookDelivery, WebhookDeliveryOutcome } from "./webhook-receiver.js";

/** Timers pause while a laptop sleeps, so the clock is rechecked regularly. */
const MAX_TIMER_DELAY_MS = 60_000;
/** Plugin polls run at once when several triggers are due; each can take up to its timeout. */
const MAX_CONCURRENT_POLLS = 4;
/** How soon to look again when a due trigger is still being checked by another poll. */
const BUSY_RECHECK_MS = 1_000;
/** Timeout for a single deterministic plugin poll request. */
export const TRIGGER_POLL_TIMEOUT_MS = 30_000;
/** Timeout for a single unattended Wisp event run. */
export const TRIGGER_RUN_TIMEOUT_MS = 15 * 60_000;
/** Maximum backoff cap when polling fails repeatedly (1 hour). */
export const MAX_POLL_BACKOFF_MS = 60 * 60_000;
/** Consecutive poll failures before auto-pausing the trigger. */
export const MAX_CONSECUTIVE_POLL_FAILURES = 5;
/** Consecutive agent run failures before auto-pausing the trigger. */
export const MAX_CONSECUTIVE_RUN_FAILURES = 3;

const TRIGGER_OWNER_PREFIX = "trigger:";
const triggerOwnerKey = (triggerId: string) => `${TRIGGER_OWNER_PREFIX}${triggerId}`;

export interface TriggerRunContext {
  run: TriggerRun;
  signal: AbortSignal;
  saveState: (state: string) => Promise<void>;
  recordSession: (details: { sessionFile?: string; usage?: SessionReportUsage }) => void;
}

export interface NewTrigger {
  conversationId: string;
  title: string;
  pluginId: TriggerSourceId;
  triggerId: string;
  config: Record<string, unknown>;
  configSummary: string;
  intervalMs: number;
  instructions: string;
  skills: ReadonlyArray<string>;
  tools: ReadonlyArray<string>;
}

export type TriggerChanges = Partial<Omit<NewTrigger, "conversationId">>;

export interface TriggerSchedulerOptions {
  repository: Pick<
    ConversationRepository,
    | "listTriggers"
    | "getTrigger"
    | "getNextTriggerPollAt"
    | "listDueTriggers"
    | "addTrigger"
    | "changeTrigger"
    | "recordTriggerPoll"
    | "resetRunningTriggerEvents"
    | "claimNextTriggerEvent"
    | "updateTriggerEventStatus"
    | "listTriggerRuns"
    | "putTriggerRun"
    | "failInterruptedWebhookRuns"
    | "setWebhookSecret"
    | "getWebhookSecretHash"
    | "addWebhookEvent"
  >;
  /** Executes one deterministic plugin poll inside the credential boundary. */
  poll: (request: {
    wispId: string;
    pluginId: PluginId;
    triggerId: string;
    config: Record<string, unknown>;
    cursor?: string;
    isBootstrap: boolean;
    signal: AbortSignal;
  }) => Promise<PluginPollResult>;
  /** Executes one detected event in an isolated unattended Wisp session. */
  runEvent: (trigger: Trigger, event: TriggerEventRecord, context: TriggerRunContext) => Promise<JobRunOutcome>;
  /** Delivers a run's message to the Wisp's conversation; returns the new message ID. */
  deliver: (trigger: Trigger, event: TriggerEventRecord, text: string, run: TriggerRun) => Promise<string>;
  /** Adds a short notice to the trigger's conversation (e.g. when auto-paused). */
  notify: (trigger: Trigger, text: string) => Promise<void>;
  /** Publishes trigger list updates after state changes, polls, or runs. */
  onChanged: (view: TriggersView) => void;
  /** The webhook receiver's state, sent to clients with the triggers. */
  getWebhookReceiver?: () => WebhookReceiverView;
  /** Shared concurrency pool with `JobScheduler`; defaults to a private pool. */
  runPool?: BackgroundRunPool;
  logger?: Pick<StructuredLogger, "warn">;
  now?: () => Date;
  createId?: () => string;
  pollTimeoutMs?: number;
  runTimeoutMs?: number;
}

/**
 * Schedules deterministic plugin polls and dispatches detected events into
 * isolated unattended Wisp runs (one run per event).
 *
 * - First poll after creation is a silent bootstrap (`isBootstrap: true`) that
 *   populates `cursor` without firing existing history.
 * - Subsequent polls run without an LLM; only new events enqueue Wisp runs.
 * - Webhook triggers are never polled: the receiver hands their deliveries over.
 * - Runs share `BackgroundRunPool` with scheduled jobs and serialize per trigger.
 */
export class TriggerScheduler {
  private readonly repository: TriggerSchedulerOptions["repository"];
  private readonly pollPlugin: TriggerSchedulerOptions["poll"];
  private readonly runEvent: TriggerSchedulerOptions["runEvent"];
  private readonly deliver: TriggerSchedulerOptions["deliver"];
  private readonly notify: TriggerSchedulerOptions["notify"];
  private readonly onChanged: TriggerSchedulerOptions["onChanged"];
  private readonly getWebhookReceiver: TriggerSchedulerOptions["getWebhookReceiver"];
  private readonly runPool: BackgroundRunPool;
  private readonly logger: TriggerSchedulerOptions["logger"];
  private readonly now: () => Date;
  private readonly createId: () => string;
  private readonly pollTimeoutMs: number;
  private readonly runTimeoutMs: number;

  private timer: ReturnType<typeof setTimeout> | undefined;
  /** When the soonest unpaused trigger is due: null when none is, undefined when not known. */
  private nextPollAtMs: number | null | undefined;
  /** A published view about to be read, which changes made in the meantime share. */
  private pendingChange: Promise<TriggersView> | undefined;
  private checking: Promise<void> = Promise.resolve();
  private readonly polling = new Map<string, AbortController>();
  /** Triggers that got an event while one was running, which that run may have been too late to see. */
  private readonly drainAgain = new Set<string>();
  /** Compared against when no secret is stored, so an unknown webhook takes the same work as a wrong secret. */
  private readonly unmatchedHash = randomBytes(32).toString("hex");
  private disposed = false;

  constructor(options: TriggerSchedulerOptions) {
    this.repository = options.repository;
    this.pollPlugin = options.poll;
    this.runEvent = options.runEvent;
    this.deliver = options.deliver;
    this.notify = options.notify;
    this.onChanged = options.onChanged;
    this.getWebhookReceiver = options.getWebhookReceiver;
    this.runPool = options.runPool ?? new BackgroundRunPool(MAX_CONCURRENT_BACKGROUND_RUNS);
    this.logger = options.logger;
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? randomUUID;
    this.pollTimeoutMs = options.pollTimeoutMs ?? TRIGGER_POLL_TIMEOUT_MS;
    this.runTimeoutMs = options.runTimeoutMs ?? TRIGGER_RUN_TIMEOUT_MS;
  }

  /** Recovers interrupted events and starts the polling loop. */
  async start(): Promise<void> {
    if (this.disposed) return;
    // First, so the reset below returns only webhook events whose run never started.
    const interrupted = await this.repository.failInterruptedWebhookRuns(this.now().toISOString());
    await this.repository.resetRunningTriggerEvents();
    for (const run of interrupted) await this.recordInterruptedRun(run);
    const triggers = await this.repository.listTriggers();
    for (const trigger of triggers) {
      if (!trigger.paused && (trigger.pendingEventCount ?? 0) > 0) {
        this.scheduleEventDrain(trigger.id);
      }
    }
    this.arm(0);
  }

  async getView(): Promise<TriggersView> {
    const triggers = await this.repository.listTriggers();
    return { triggers, ...(this.getWebhookReceiver ? { webhookReceiver: this.getWebhookReceiver() } : {}) };
  }

  async getTrigger(triggerId: string): Promise<Trigger> {
    const trigger = await this.repository.getTrigger(triggerId);
    if (!trigger) throw notFound();
    return trigger;
  }

  async listRuns(triggerId: string): Promise<TriggerRunsView> {
    return { triggerId, runs: await this.repository.listTriggerRuns(triggerId, MAX_TRIGGER_RUNS_KEPT) };
  }

  /**
   * Creates an approved trigger; its initial silent bootstrap poll runs right
   * away. A webhook accepts nothing until a person creates its secret.
   */
  async create(request: NewTrigger): Promise<Trigger> {
    const now = this.now().toISOString();
    const webhook = request.pluginId === WEBHOOK_SOURCE_ID;
    const trigger: Trigger = {
      id: this.createId(),
      conversationId: request.conversationId,
      title: request.title,
      pluginId: request.pluginId,
      triggerId: request.triggerId,
      config: structuredClone(request.config),
      configSummary: request.configSummary,
      intervalMs: request.intervalMs,
      instructions: request.instructions,
      skills: [...request.skills],
      tools: [...request.tools],
      bootstrapped: webhook,
      state: "",
      ...(webhook ? {} : { nextPollAt: now }),
      consecutivePollFailures: 0,
      consecutiveRunFailures: 0,
      runCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    await this.repository.addTrigger(trigger, MAX_TRIGGERS_PER_WISP);
    await this.changed();
    return trigger;
  }

  /** Updates a trigger; changing source/config resets bootstrap and cursor so a fresh baseline runs. */
  async update(triggerId: string, changes: TriggerChanges): Promise<Trigger> {
    const now = this.now();
    const nowIso = now.toISOString();
    let updated: Trigger | undefined;
    const previous = await this.repository.changeTrigger(triggerId, (current) => {
      const sourceChanged =
        (changes.pluginId !== undefined && changes.pluginId !== current.pluginId) ||
        (changes.triggerId !== undefined && changes.triggerId !== current.triggerId) ||
        (changes.config !== undefined && JSON.stringify(changes.config) !== JSON.stringify(current.config));
      const { cursor: _oldCursor, lastPollError: _oldErr, ...base } = current;
      const next: Trigger = {
        ...base,
        ...(sourceChanged ? {} : current.cursor !== undefined ? { cursor: current.cursor } : {}),
        ...(changes.title !== undefined ? { title: changes.title } : {}),
        ...(changes.pluginId !== undefined ? { pluginId: changes.pluginId } : {}),
        ...(changes.triggerId !== undefined ? { triggerId: changes.triggerId } : {}),
        ...(changes.config !== undefined ? { config: structuredClone(changes.config) } : {}),
        ...(changes.configSummary !== undefined ? { configSummary: changes.configSummary } : {}),
        ...(changes.intervalMs !== undefined ? { intervalMs: changes.intervalMs } : {}),
        ...(changes.instructions !== undefined ? { instructions: changes.instructions } : {}),
        skills: changes.skills ? [...changes.skills] : current.skills,
        tools: changes.tools ? [...changes.tools] : current.tools,
        bootstrapped: sourceChanged ? false : current.bootstrapped,
        consecutivePollFailures: sourceChanged ? 0 : current.consecutivePollFailures,
        nextPollAt: sourceChanged
          ? nowIso
          : changes.intervalMs !== undefined
            ? new Date(now.getTime() + changes.intervalMs).toISOString()
            : current.nextPollAt,
        updatedAt: nowIso,
      };
      updated = next;
      return next;
    });
    if (!previous || !updated) throw notFound();
    await this.changed();
    return updated;
  }

  async delete(triggerId: string): Promise<void> {
    const previous = await this.repository.changeTrigger(triggerId, () => null);
    if (!previous) throw notFound();
    this.polling.get(triggerId)?.abort(new WispBackendError("aborted", "The trigger was deleted."));
    this.runPool.cancel(triggerOwnerKey(triggerId), new WispBackendError("aborted", "The trigger was deleted."));
    await this.changed();
  }

  async pause(triggerId: string): Promise<Trigger> {
    const at = this.now().toISOString();
    const updated = await this.change(triggerId, (current) =>
      current.paused ? undefined : { ...current, paused: { reason: "person", at }, updatedAt: at },
    );
    this.polling.get(triggerId)?.abort(new WispBackendError("aborted", "The trigger was paused."));
    return updated;
  }

  async resume(triggerId: string): Promise<Trigger> {
    const now = this.now().toISOString();
    const updated = await this.change(triggerId, (current) => {
      if (!current.paused) return undefined;
      const { paused: _paused, lastPollError: _err, ...rest } = current;
      return {
        ...rest,
        consecutivePollFailures: 0,
        consecutiveRunFailures: 0,
        ...(current.pluginId === WEBHOOK_SOURCE_ID ? {} : { nextPollAt: now }),
        updatedAt: now,
      };
    });
    if ((updated.pendingEventCount ?? 0) > 0) this.scheduleEventDrain(updated.id);
    return updated;
  }

  /** Runs a deterministic poll immediately without waiting for `nextPollAt`. */
  async checkNow(triggerId: string): Promise<void> {
    const trigger = await this.getTrigger(triggerId);
    if (trigger.pluginId === WEBHOOK_SOURCE_ID) {
      throw new WispBackendError("invalid_request", "A webhook waits for deliveries, so it has nothing to check.");
    }
    if (trigger.paused) {
      throw new WispBackendError("invalid_request", "Resume this trigger before checking now.");
    }
    if (this.polling.has(triggerId)) {
      throw new WispBackendError("invalid_request", "This trigger is already checking.");
    }
    await this.pollOne(trigger);
  }

  async setMemory(triggerId: string, useMemory: boolean): Promise<Trigger> {
    const at = this.now().toISOString();
    return this.change(triggerId, (current) => {
      if ((current.useMemory === true) === useMemory) return undefined;
      const { useMemory: _useMemory, ...rest } = current;
      return { ...rest, ...(useMemory ? { useMemory: true } : {}), updatedAt: at };
    });
  }

  /**
   * Gives a webhook a new secret, which replaces any it had at once. Only its
   * hash is kept, so the secret exists nowhere but in this reply.
   */
  async rotateWebhookSecret(triggerId: string): Promise<WebhookSecret> {
    const secret = randomBytes(32).toString("base64url");
    if (!(await this.repository.setWebhookSecret(triggerId, sha256(secret), this.now().toISOString()))) {
      throw notFound();
    }
    await this.changed();
    return { triggerId, secret };
  }

  /** The stored hash when `secret` is the webhook's; otherwise undefined, also when no such webhook exists. */
  async authorizeWebhook(triggerId: string, secret: string): Promise<string | undefined> {
    const hash = sha256(secret);
    const stored = await this.repository.getWebhookSecretHash(triggerId);
    const matches = timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(stored ?? this.unmatchedHash, "hex"));
    return stored !== undefined && matches ? hash : undefined;
  }

  /** Stores an authorized delivery as an event; its run happens in the background. */
  async acceptWebhook(
    triggerId: string,
    secretHash: string,
    delivery: WebhookDelivery,
  ): Promise<WebhookDeliveryOutcome> {
    const id = this.createId();
    const outcome = await this.repository.addWebhookEvent(
      {
        id,
        triggerId,
        dedupeKey: delivery.idempotencyKey ? `key:${sha256(delivery.idempotencyKey)}` : `delivery:${id}`,
        title: "Webhook delivery",
        // Kept as text: deeply nested JSON would break the store's and the prompt's own encoding.
        payload: { contentType: delivery.contentType, body: delivery.body },
        status: "pending",
        createdAt: this.now().toISOString(),
      },
      secretHash,
    );
    if (outcome.status === "accepted") {
      this.scheduleEventDrain(triggerId);
      this.refresh();
    }
    return outcome;
  }

  refresh(): void {
    void this.changed().catch((error) => this.warn("triggers_refresh_failed", error));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    for (const controller of this.polling.values()) {
      controller.abort(new WispBackendError("disposed", "The backend stopped."));
    }
    await this.checking;
    await this.runPool.cancelByPrefix(TRIGGER_OWNER_PREFIX, new WispBackendError("disposed", "The backend stopped."));
  }

  private async change(triggerId: string, change: (current: Trigger) => Trigger | undefined): Promise<Trigger> {
    let updated: Trigger | undefined;
    const previous = await this.repository.changeTrigger(triggerId, (current) => {
      updated = change(current);
      return updated;
    });
    if (!previous || !updated) return this.getTrigger(triggerId);
    await this.changed();
    return updated;
  }

  /**
   * Publishes the trigger list and re-arms the timer. Changes that land
   * together, such as several polls finishing at once, share one read and
   * one update.
   */
  private changed(): Promise<TriggersView> {
    this.pendingChange ??= Promise.resolve().then(async () => {
      this.pendingChange = undefined;
      const view = await this.getView();
      this.rearm(view.triggers);
      this.onChanged(view);
      return view;
    });
    return this.pendingChange;
  }

  private rearm(triggers: ReadonlyArray<Trigger>): void {
    const soonest = triggers.find((trigger) => trigger.nextPollAt && !trigger.paused);
    this.rearmAt(soonest?.nextPollAt ?? null);
  }

  private rearmAt(nextPollAt: string | null): void {
    this.nextPollAtMs = nextPollAt === null ? null : Date.parse(nextPollAt);
    if (this.nextPollAtMs === null || Number.isNaN(this.nextPollAtMs)) {
      if (this.timer !== undefined) clearTimeout(this.timer);
      this.timer = undefined;
      return;
    }
    this.arm(this.nextPollAtMs - this.now().getTime());
  }

  private arm(delayMs: number): void {
    if (this.disposed) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.checking = this.checking.then(() => this.pollDue());
      },
      Math.min(Math.max(delayMs, 0), MAX_TIMER_DELAY_MS),
    );
  }

  private async pollDue(): Promise<void> {
    if (this.disposed) return;
    try {
      const now = this.now();
      const nowMs = now.getTime();
      // The regular recheck before anything is due needs no read.
      if (this.nextPollAtMs !== undefined && this.nextPollAtMs !== null && this.nextPollAtMs > nowMs) {
        this.arm(this.nextPollAtMs - nowMs);
        return;
      }
      const due = (await this.repository.listDueTriggers(now.toISOString())).filter(
        (trigger) => !this.polling.has(trigger.id),
      );
      // Each poll may wait on a slow plugin, so a few run at once rather than one after another.
      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < due.length && !this.disposed) await this.pollOne(due[next++]!);
      };
      await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_POLLS, due.length) }, worker));
      if (this.disposed) return;
      const nextPollAt = await this.repository.getNextTriggerPollAt();
      this.rearmAt(nextPollAt);
      // Still due means another poll, such as Check now, holds it; its end re-arms the timer too.
      if (nextPollAt !== null && Date.parse(nextPollAt) <= this.now().getTime()) this.arm(BUSY_RECHECK_MS);
    } catch (error) {
      this.nextPollAtMs = undefined;
      this.warn("triggers_poll_loop_failed", error);
      this.arm(MAX_TIMER_DELAY_MS);
    }
  }

  private async pollOne(trigger: Trigger): Promise<void> {
    if (trigger.pluginId === WEBHOOK_SOURCE_ID || this.disposed || this.polling.has(trigger.id)) return;
    const controller = new AbortController();
    this.polling.set(trigger.id, controller);
    const timedOut = new WispBackendError("aborted", "The trigger poll timed out.");
    const timeout = setTimeout(() => controller.abort(timedOut), this.pollTimeoutMs);
    try {
      const result = await this.pollPlugin({
        wispId: trigger.conversationId,
        pluginId: trigger.pluginId,
        triggerId: trigger.triggerId,
        config: trigger.config,
        ...(trigger.cursor !== undefined ? { cursor: trigger.cursor } : {}),
        isBootstrap: !trigger.bootstrapped,
        signal: controller.signal,
      });
      if (this.disposed) return;
      const now = this.now();
      const nowIso = now.toISOString();
      const nextPollAt = new Date(now.getTime() + trigger.intervalMs).toISOString();
      const events: TriggerEventRecord[] = trigger.bootstrapped
        ? result.events.slice(0, MAX_TRIGGER_EVENTS_PER_POLL).map((event) => ({
            id: this.createId(),
            triggerId: trigger.id,
            dedupeKey: event.dedupeKey,
            title: event.title,
            ...(event.occurredAt ? { occurredAt: event.occurredAt } : {}),
            payload: event.payload,
            status: "pending" as const,
            createdAt: nowIso,
          }))
        : [];
      const { updated, queuedCount } = await this.repository.recordTriggerPoll(
        trigger.id,
        (current) => {
          if (current.paused) return undefined;
          const { lastPollError: _cleared, ...rest } = current;
          return {
            ...rest,
            bootstrapped: true,
            ...(result.cursor !== undefined ? { cursor: result.cursor } : {}),
            lastPollAt: nowIso,
            nextPollAt,
            consecutivePollFailures: 0,
            updatedAt: nowIso,
          };
        },
        events,
        MAX_PENDING_TRIGGER_EVENTS,
      );
      if (updated) {
        await this.changed();
        if (queuedCount > 0) this.scheduleEventDrain(trigger.id);
      }
    } catch (error) {
      if (this.disposed) return;
      await this.recordPollFailure(trigger, error, controller.signal.reason === timedOut);
    } finally {
      clearTimeout(timeout);
      this.polling.delete(trigger.id);
    }
  }

  private async recordPollFailure(trigger: Trigger, error: unknown, timedOut: boolean): Promise<void> {
    const now = this.now();
    const nowIso = now.toISOString();
    const sanitized = sanitizeBackendError(error);
    const errorText = timedOut ? "Check timed out." : sanitized.message;
    let pausedNow: { trigger: Trigger; reason: TriggerPauseReason; notice: string } | undefined;

    await this.repository.changeTrigger(trigger.id, (current) => {
      if (current.paused) return undefined;
      if (error instanceof TriggerPollAccessError) {
        const next: Trigger = {
          ...current,
          lastPollAt: nowIso,
          lastPollError: errorText,
          paused: { reason: error.pauseReason, at: nowIso },
          updatedAt: nowIso,
        };
        pausedNow = {
          trigger: next,
          reason: error.pauseReason,
          notice: `The trigger "${current.title}" was paused: ${errorText}`,
        };
        return next;
      }
      const failures = current.consecutivePollFailures + 1;
      if (failures >= MAX_CONSECUTIVE_POLL_FAILURES) {
        const next: Trigger = {
          ...current,
          lastPollAt: nowIso,
          lastPollError: errorText,
          consecutivePollFailures: failures,
          paused: { reason: "poll_failures", at: nowIso },
          updatedAt: nowIso,
        };
        pausedNow = {
          trigger: next,
          reason: "poll_failures",
          notice: `The trigger "${current.title}" failed to check ${MAX_CONSECUTIVE_POLL_FAILURES} times in a row and was paused. Resume it from Automations once the problem is fixed.`,
        };
        return next;
      }
      const backoffMs = Math.min(current.intervalMs * 2 ** (failures - 1), MAX_POLL_BACKOFF_MS);
      return {
        ...current,
        lastPollAt: nowIso,
        lastPollError: errorText,
        consecutivePollFailures: failures,
        nextPollAt: new Date(now.getTime() + backoffMs).toISOString(),
        updatedAt: nowIso,
      };
    });
    this.warn("trigger_poll_failed", error, trigger);
    await this.changed();
    if (pausedNow) {
      await this.notify(pausedNow.trigger, pausedNow.notice).catch((noticeError) =>
        this.warn("trigger_notice_failed", noticeError, pausedNow!.trigger),
      );
    }
  }

  private scheduleEventDrain(triggerId: string): void {
    if (this.disposed) return;
    if (this.runPool.isActiveOrQueued(triggerOwnerKey(triggerId))) {
      if (this.runPool.isActive(triggerOwnerKey(triggerId))) this.drainAgain.add(triggerId);
      return;
    }
    let hasMore = false;
    this.runPool.enqueue({
      ownerKey: triggerOwnerKey(triggerId),
      execute: async (signal) => {
        hasMore = await this.drainOneEvent(triggerId, signal);
      },
      onError: (error) => this.warn("trigger_run_failed", error),
      onSettled: () => {
        const again = this.drainAgain.delete(triggerId);
        if ((hasMore || again) && !this.disposed) this.scheduleEventDrain(triggerId);
      },
    });
  }

  /** Claims and runs a single pending event for `triggerId`, returning whether more pending events remain. */
  private async drainOneEvent(triggerId: string, poolSignal: AbortSignal): Promise<boolean> {
    const trigger = await this.repository.getTrigger(triggerId);
    if (!trigger || trigger.paused) return false;
    const event = await this.repository.claimNextTriggerEvent(triggerId);
    if (!event) return false;

    const run: TriggerRun = {
      id: this.createId(),
      triggerId: trigger.id,
      eventId: event.id,
      conversationId: trigger.conversationId,
      eventTitle: event.title,
      startedAt: this.now().toISOString(),
    };
    await this.repository.putTriggerRun(run);

    const controller = new AbortController();
    const onPoolAbort = () => controller.abort(poolSignal.reason);
    if (poolSignal.aborted) controller.abort(poolSignal.reason);
    else poolSignal.addEventListener("abort", onPoolAbort, { once: true });

    const timedOut = new WispBackendError("aborted", "The trigger run took too long.");
    const timeout = setTimeout(() => controller.abort(timedOut), this.runTimeoutMs);
    let ended: TriggerRun;
    let session: Pick<TriggerRun, "sessionFile" | "usage"> = {};
    try {
      const outcome = await abortable(
        this.runEvent(trigger, event, {
          run,
          signal: controller.signal,
          saveState: (state) => this.saveState(trigger.id, state),
          recordSession: (details) => {
            session = { ...session, ...definedOf(details) };
          },
        }),
        controller.signal,
      );
      ended = await this.finishRun(trigger, event, { ...run, ...session }, outcome);
    } catch (error) {
      if (this.disposed && trigger.pluginId === WEBHOOK_SOURCE_ID) {
        // Left without an end, as a crash would leave it: the next start records and reports it.
        await this.repository.putTriggerRun({ ...run, ...session });
        return false;
      }
      ended = {
        ...run,
        ...session,
        endedAt: this.now().toISOString(),
        status: "failed",
        errorCode: controller.signal.reason === timedOut ? "timed_out" : sanitizeBackendError(error).code,
      };
      if (!this.disposed) this.warn("trigger_run_failed", error, trigger);
      await this.repository.putTriggerRun(ended);
      await this.repository.updateTriggerEventStatus(event.id, this.disposed ? "pending" : "failed");
      if (this.disposed) return false;
      await this.recordRunOutcome(trigger, ended);
      return this.hasMorePendingEvents(trigger.id);
    } finally {
      clearTimeout(timeout);
      poolSignal.removeEventListener("abort", onPoolAbort);
    }

    await this.repository.putTriggerRun(ended);
    await this.repository.updateTriggerEventStatus(event.id, ended.status === "failed" ? "failed" : "done");
    await this.recordRunOutcome(trigger, ended);
    return this.hasMorePendingEvents(trigger.id);
  }

  private async hasMorePendingEvents(triggerId: string): Promise<boolean> {
    if (this.disposed) return false;
    const latest = await this.repository.getTrigger(triggerId);
    return Boolean(latest && !latest.paused && (latest.pendingEventCount ?? 0) > 0);
  }

  private async finishRun(
    trigger: Trigger,
    event: TriggerEventRecord,
    base: TriggerRun,
    outcome: JobRunOutcome,
  ): Promise<TriggerRun> {
    if (outcome.kind === "silent") {
      return { ...base, endedAt: this.now().toISOString(), status: "silent", skipReason: outcome.reason };
    }
    if (!outcome.text.trim()) {
      return { ...base, endedAt: this.now().toISOString(), status: "failed", errorCode: "empty_response" };
    }
    try {
      const messageId = await this.deliver(trigger, event, outcome.text, base);
      return { ...base, endedAt: this.now().toISOString(), status: "delivered", messageId };
    } catch (error) {
      this.warn("trigger_delivery_failed", error, trigger);
      return {
        ...base,
        endedAt: this.now().toISOString(),
        status: "failed",
        deliveryErrorCode: sanitizeBackendError(error).code,
      };
    }
  }

  /**
   * A webhook run cut short by a restart may already have acted outside Wisp,
   * so it never runs again and the person is told. It does not count towards
   * the automatic pause, since the trigger is not at fault.
   */
  private async recordInterruptedRun(run: TriggerRun): Promise<void> {
    const endedAt = run.endedAt ?? this.now().toISOString();
    const trigger = await this.change(run.triggerId, (current) => ({
      ...current,
      runCount: current.runCount + 1,
      lastRun: {
        runId: run.id,
        eventTitle: run.eventTitle,
        status: "failed",
        endedAt,
        ...(run.errorCode ? { errorCode: run.errorCode } : {}),
      },
      updatedAt: endedAt,
    }));
    await this.notify(
      trigger,
      `Wisp stopped while the trigger "${trigger.title}" was handling a webhook delivery. That run may have done part of its work, and it will not run again.`,
    ).catch((error) => this.warn("trigger_notice_failed", error, trigger));
  }

  private async recordRunOutcome(trigger: Trigger, run: TriggerRun): Promise<void> {
    const status = run.status as TriggerRunStatus;
    const failed = status === "failed";
    let pausedNow: Trigger | undefined;
    await this.repository.changeTrigger(trigger.id, (current) => {
      const endedAt = run.endedAt ?? this.now().toISOString();
      const lastRun = {
        runId: run.id,
        eventTitle: run.eventTitle,
        status,
        endedAt,
        ...(run.errorCode ? { errorCode: run.errorCode } : {}),
        ...(run.deliveryErrorCode ? { deliveryErrorCode: run.deliveryErrorCode } : {}),
      };
      if (!failed) {
        return {
          ...current,
          runCount: current.runCount + 1,
          consecutiveRunFailures: 0,
          lastRun,
          updatedAt: endedAt,
        };
      }
      const consecutiveRunFailures = current.consecutiveRunFailures + 1;
      const next: Trigger = {
        ...current,
        runCount: current.runCount + 1,
        consecutiveRunFailures,
        lastRun,
        updatedAt: endedAt,
      };
      if (consecutiveRunFailures >= MAX_CONSECUTIVE_RUN_FAILURES && !current.paused) {
        pausedNow = { ...next, paused: { reason: "run_failures", at: endedAt } };
        return pausedNow;
      }
      return next;
    });
    await this.changed();
    if (pausedNow) {
      await this.notify(
        pausedNow,
        `The trigger "${pausedNow.title}" failed ${MAX_CONSECUTIVE_RUN_FAILURES} times in a row and was paused. Resume it from Automations once the problem is fixed.`,
      ).catch((error) => this.warn("trigger_notice_failed", error, pausedNow));
    }
  }

  private async saveState(triggerId: string, state: string): Promise<void> {
    const previous = await this.repository.changeTrigger(triggerId, (current) => ({ ...current, state }));
    if (!previous) throw notFound();
  }

  private warn(event: string, error: unknown, trigger?: Trigger): void {
    this.logger?.warn(event, {
      code: sanitizeBackendError(error).code,
      ...(trigger ? { conversationId: trigger.conversationId, triggerId: trigger.id } : {}),
    });
  }
}

function definedOf<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as Partial<T>;
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function notFound(): WispBackendError {
  return new WispBackendError("not_found", "The trigger was not found.");
}
