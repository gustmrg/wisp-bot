import type { ContextRequest, ContextView } from "../shared/context-policy.js";
import type {
  ConversationAgentEvent,
  ConversationModelView,
  ModelSelection,
  SequencedConversationAgentEvent,
  SendMessageRequest,
  WispFallback,
} from "../shared/contracts.js";
import { wispFallbackChoice } from "../shared/contracts.js";
import type { ManagedConversationStatus } from "../shared/conversations.js";
import { sanitizeBackendError, WispBackendError } from "./backend-error.js";
import {
  isCircleContext,
  type AgentContext,
  type ConversationAgent,
  type ConversationAgentFactory,
} from "./conversation-agent.js";

interface AgentEntry {
  agent: ConversationAgent;
  unsubscribe: () => void;
  status: ManagedConversationStatus;
  commandQueue: Promise<void>;
  reportedRequestErrors: Set<string>;
  pendingCommands: number;
  acceptedRequestIds: Set<string>;
  suppressedCancellationIds: Set<string>;
  /** Approval cards waiting for the person; the request deadline is paused while any wait. */
  pendingApprovals: Set<string>;
  /** A request whose turn went on to answer a follow-up, mapped to that follow-up. */
  followedBy: Map<string, string>;
  /**
   * The running requests' deadlines, which expire after a stretch without progress; more than one only for an
   * agent that takes requests side by side.
   */
  deadlines: Map<string, { pause(): void; resume(): void; restart(): void }>;
  disposed: boolean;
  override: ModelSelection | null;
  effective: ModelSelection | null;
  applied: ModelSelection | null;
  pending: ModelSelection | null;
  fallback: WispFallback;
  ready: boolean;
  modelQueue: Promise<void>;
}

const MAX_PENDING_COMMANDS_PER_CONVERSATION = 8;
const MAX_SIMULTANEOUS_AGENTS = 4;
const MAX_REMEMBERED_REQUEST_IDS = 1_024;
const DEFAULT_EXECUTION_TIMEOUT_MS = 10 * 60 * 1_000;

export interface AgentRegistryOptions {
  executionTimeoutMs?: number;
  validateModel?: (model: ModelSelection) => Promise<void>;
  /** Called when a conversation becomes free to take a request: configured, with nothing running or queued. */
  onAvailable?: (conversationId: string) => void;
  /** Whether files are being removed from the conversation's workspace; nothing runs there meanwhile. */
  isWorkspaceLocked?: (conversationId: string) => boolean;
  /** Called when a conversation's turn starts running, so follow-ups waiting for it can be handed over. */
  onTurnStarted?: (conversationId: string) => void;
  /** Called when a conversation's turn stops running, however it ended. */
  onTurnEnded?: (conversationId: string) => void;
}

type EventPublisher = (event: SequencedConversationAgentEvent) => void;

export class AgentRegistry {
  private readonly entries = new Map<string, AgentEntry>();
  private readonly factory: ConversationAgentFactory<AgentContext>;
  private readonly publish: EventPublisher;
  private readonly onConversationDisposed: (conversationId: string) => void;
  private readonly executionTimeoutMs: number;
  private readonly validateModel: (model: ModelSelection) => Promise<void>;
  private readonly onAvailable: (conversationId: string) => void;
  private readonly isWorkspaceLocked: (conversationId: string) => boolean;
  private readonly onTurnStarted: (conversationId: string) => void;
  private readonly onTurnEnded: (conversationId: string) => void;
  private model: ModelSelection | null = null;
  private eventSequence = 0;
  private activeAgents = 0;
  private readonly activeWaiters: Array<() => void> = [];

  constructor(
    factory: ConversationAgentFactory<AgentContext>,
    publish: EventPublisher,
    onConversationDisposed: (conversationId: string) => void = () => undefined,
    options: AgentRegistryOptions = {},
  ) {
    this.factory = factory;
    this.publish = publish;
    this.onConversationDisposed = onConversationDisposed;
    this.executionTimeoutMs = options.executionTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS;
    this.validateModel = options.validateModel ?? (async () => undefined);
    this.onAvailable = options.onAvailable ?? (() => undefined);
    this.isWorkspaceLocked = options.isWorkspaceLocked ?? (() => false);
    this.onTurnStarted = options.onTurnStarted ?? (() => undefined);
    this.onTurnEnded = options.onTurnEnded ?? (() => undefined);
  }

  async restore(contexts: ReadonlyArray<AgentContext>, model: ModelSelection | null): Promise<void> {
    this.model = model;
    const wanted = new Set(contexts.map(({ conversationId }) => conversationId));
    await Promise.all(
      [...this.entries.keys()]
        .filter((conversationId) => !wanted.has(conversationId))
        .map((conversationId) => this.delete(conversationId)),
    );
    await Promise.all(contexts.map((context) => this.create(context)));
  }

  async create(context: AgentContext): Promise<void> {
    const { conversationId } = context;
    if (this.entries.has(conversationId)) return;
    const agent = this.factory.create(context);
    // A circle has no model of its own: each member answers with its own.
    const override = isCircleContext(context) ? null : (context.modelOverride ?? null);
    const entry: AgentEntry = {
      agent,
      unsubscribe: () => undefined,
      status: "configuration_required",
      override,
      effective: override ?? this.model,
      applied: null,
      pending: null,
      fallback: wispFallbackChoice(override, isCircleContext(context) ? null : (context.fallback ?? null)),
      ready: false,
      modelQueue: Promise.resolve(),
      commandQueue: Promise.resolve(),
      reportedRequestErrors: new Set(),
      pendingCommands: 0,
      acceptedRequestIds: new Set(),
      suppressedCancellationIds: new Set(),
      pendingApprovals: new Set(),
      followedBy: new Map(),
      deadlines: new Map(),
      disposed: false,
    };
    agent.onWaiting?.((requestId, waiting) => {
      const deadline = entry.deadlines.get(requestId);
      if (waiting) deadline?.pause();
      else if (!entry.pendingApprovals.size) deadline?.resume();
    });
    agent.onCapacity?.(() => {
      if (this.entries.get(conversationId) === entry && this.isAvailable(conversationId)) {
        this.onAvailable(conversationId);
      }
    });
    entry.unsubscribe = agent.subscribe((event) => {
      if (event.type === "assistant_message_cancelled" && entry.suppressedCancellationIds.delete(event.requestId)) {
        return;
      }
      if (event.type === "conversation_status") {
        if (event.status === "configuration_required") entry.ready = false;
        const previous = entry.status;
        entry.status = entry.ready || event.status === "disposed" ? event.status : "configuration_required";
        this.publishEvent({ ...event, status: entry.status });
        if (entry.status === "working" && previous !== "working") this.onTurnStarted(conversationId);
        if (entry.status !== "working" && previous === "working") this.onTurnEnded(conversationId);
        return;
      }
      if (event.type === "circle_turn_started") {
        // Each member's turn in a circle gets the time a request of its own would.
        entry.deadlines.get(event.requestId)?.restart();
      }
      if (event.type === "follow_up_taken") {
        entry.followedBy.set(event.requestId, event.followUpId);
        rememberRequestId(entry.acceptedRequestIds, event.followUpId);
        // The follow-up gets the time a request of its own would.
        for (const deadline of entry.deadlines.values()) deadline.restart();
      }
      if (event.type === "conversation_model_changed") {
        entry.applied = event.applied;
        entry.pending = event.pending;
      }
      if (event.type === "conversation_error" && event.requestId) {
        entry.reportedRequestErrors.add(event.requestId);
      }
      if (isProgressEvent(event)) {
        // The deadline measures time without progress, so a long turn that keeps working is not cut off.
        for (const [requestId, deadline] of entry.deadlines) {
          if (answeringRequestId(entry, requestId) === event.requestId) deadline.restart();
        }
      }
      this.publishEvent(event);
    });
    this.entries.set(conversationId, entry);
    try {
      await agent.start();
    } catch (error) {
      this.entries.delete(conversationId);
      entry.unsubscribe();
      await agent.dispose().catch(() => undefined);
      throw error;
    }
    await this.updateEntryModel(conversationId, entry);
  }

  has(conversationId: string): boolean {
    return this.entries.has(conversationId);
  }

  /**
   * Whether the conversation is configured, its workspace is not locked, and it
   * has no request running or queued; a circle takes requests side by side, up
   * to the limit, and `canTake` says which.
   */
  isAvailable(conversationId: string): boolean {
    const entry = this.entries.get(conversationId);
    if (!entry || !entry.ready || entry.disposed || this.isWorkspaceLocked(conversationId)) return false;
    return entry.agent.canTake
      ? entry.pendingCommands < MAX_PENDING_COMMANDS_PER_CONVERSATION
      : entry.pendingCommands === 0;
  }

  /** Whether a request with this text could start now, as opposed to waiting for what it needs. */
  canTake(conversationId: string, text: string): boolean {
    return this.entries.get(conversationId)?.agent.canTake?.(text) ?? true;
  }

  /** Whether the conversation takes requests side by side rather than one at a time. */
  takesSideBySide(conversationId: string): boolean {
    return Boolean(this.entries.get(conversationId)?.agent.canTake);
  }

  /** Whether a request is running or queued for the conversation. */
  isBusy(conversationId: string): boolean {
    const entry = this.entries.get(conversationId);
    return Boolean(entry && !entry.disposed && entry.pendingCommands > 0);
  }

  get(conversationId: string): ConversationAgent {
    return this.require(conversationId).agent;
  }

  list(): ReadonlyArray<string> {
    return [...this.entries.keys()];
  }

  statuses(): Record<string, ManagedConversationStatus> {
    return Object.fromEntries([...this.entries].map(([id, entry]) => [id, entry.status]));
  }

  getEventSequence(): number {
    return this.eventSequence;
  }

  publishExternalEvent(event: ConversationAgentEvent): void {
    const entry = this.entries.get(event.conversationId);
    if (!entry) return;
    // Time spent waiting for the person does not count toward the request deadline.
    if (event.type === "tool_approval_requested" && !event.request.taskTitle) {
      entry.pendingApprovals.add(event.request.approvalId);
      for (const deadline of entry.deadlines.values()) deadline.pause();
    } else if (event.type === "tool_approval_resolved" && entry.pendingApprovals.delete(event.approvalId)) {
      if (!entry.pendingApprovals.size) for (const deadline of entry.deadlines.values()) deadline.resume();
    }
    this.publishEvent(event);
  }

  send(request: SendMessageRequest): Promise<void> {
    const entry = this.require(request.conversationId);
    if (!entry.ready)
      throw new WispBackendError("configuration_required", "Configure a provider and model before sending a message.");
    if (entry.acceptedRequestIds.has(request.requestId)) {
      throw new WispBackendError("invalid_request", "This request ID has already been accepted.");
    }
    this.assertWorkspaceUnlocked(request.conversationId);
    if (entry.pendingCommands >= MAX_PENDING_COMMANDS_PER_CONVERSATION) {
      throw new WispBackendError("invalid_request", "This conversation already has too many queued requests.");
    }
    rememberRequestId(entry.acceptedRequestIds, request.requestId);
    entry.pendingCommands += 1;
    const run = async () => {
      await this.acquireActiveSlot();
      try {
        if (entry.disposed) {
          throw new WispBackendError("disposed", "The conversation was deleted before this request could run.");
        }
        await this.sendWithDeadline(entry, request);
      } finally {
        this.releaseActiveSlot();
      }
    };
    if (entry.agent.canTake) {
      entry.agent.reserve?.(request);
      return run().finally(() => this.settleCommand(request.conversationId, entry));
    }
    const operation = entry.commandQueue.then(run).finally(() => this.settleCommand(request.conversationId, entry));
    entry.commandQueue = operation.catch(() => undefined);
    return operation;
  }

  private assertWorkspaceUnlocked(conversationId: string): void {
    if (this.isWorkspaceLocked(conversationId)) {
      throw new WispBackendError(
        "unavailable",
        "This Wisp's workspace is being cleaned up. Try again in a moment.",
        true,
      );
    }
  }

  private settleCommand(conversationId: string, entry: AgentEntry): void {
    entry.pendingCommands -= 1;
    if (this.entries.get(conversationId) === entry && this.isAvailable(conversationId))
      this.onAvailable(conversationId);
  }

  private async sendWithDeadline(entry: AgentEntry, request: SendMessageRequest): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let remaining = this.executionTimeoutMs;
    let armedAt = 0;
    let expire: () => void = () => undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      expire = () => {
        timedOut = true;
        timeout = undefined;
        const answering = answeringRequestId(entry, request.requestId);
        entry.suppressedCancellationIds.add(answering);
        reject(
          new WispBackendError(
            "aborted",
            `The Wisp stopped after ${formatDuration(this.executionTimeoutMs)} without progress.`,
            true,
          ),
        );
        void (entry.agent.abortRequest ? entry.agent.abortRequest(request.requestId) : entry.agent.abort())
          .catch(() => undefined)
          .finally(() => entry.suppressedCancellationIds.delete(answering));
      };
    });
    const arm = () => {
      armedAt = Date.now();
      timeout = setTimeout(expire, remaining);
    };
    entry.deadlines.set(request.requestId, {
      pause: () => {
        if (timeout === undefined) return;
        clearTimeout(timeout);
        timeout = undefined;
        remaining = Math.max(0, remaining - (Date.now() - armedAt));
      },
      resume: () => {
        if (timeout === undefined && !timedOut) arm();
      },
      restart: () => {
        if (timedOut) return;
        const paused = timeout === undefined;
        if (timeout !== undefined) clearTimeout(timeout);
        timeout = undefined;
        remaining = this.executionTimeoutMs;
        if (!paused) arm();
      },
    });
    if (!entry.pendingApprovals.size) arm();
    try {
      await Promise.race([entry.agent.send(request), deadline]);
    } finally {
      entry.deadlines.delete(request.requestId);
      if (timeout !== undefined) clearTimeout(timeout);
      if (!timedOut) entry.suppressedCancellationIds.delete(answeringRequestId(entry, request.requestId));
    }
  }

  /** Sends without throwing: failures become error events. Resolves once the request has finished. */
  dispatch(request: SendMessageRequest): Promise<void> {
    const entry = this.require(request.conversationId);
    return this.send(request)
      .catch((error) => {
        if (this.entries.get(request.conversationId) !== entry) return;
        // A turn that took follow-ups fails as the last one it was answering.
        const requestId = answeringRequestId(entry, request.requestId);
        if (entry.reportedRequestErrors.has(requestId)) return;
        this.publishEvent({
          type: "conversation_error",
          conversationId: request.conversationId,
          requestId,
          createdAt: new Date().toISOString(),
          error: sanitizeBackendError(error),
        });
      })
      .finally(() => {
        let requestId: string | undefined = request.requestId;
        while (requestId) {
          entry.reportedRequestErrors.delete(requestId);
          const next = entry.followedBy.get(requestId);
          entry.followedBy.delete(requestId);
          requestId = next;
        }
      });
  }

  /**
   * Hands a follow-up to the conversation's running turn; see
   * `ConversationAgent.steer`. Resolves false when nothing is running that
   * can take it.
   */
  async steer(request: SendMessageRequest): Promise<boolean> {
    const entry = this.entries.get(request.conversationId);
    if (!entry || entry.disposed || !entry.ready || entry.status !== "working" || !entry.agent.steer) return false;
    if (entry.acceptedRequestIds.has(request.requestId)) return false;
    return entry.agent.steer(request);
  }

  /** Takes back the follow-ups handed to the running turn that it has not read, oldest first. */
  withdrawFollowUps(conversationId: string): string[] {
    const entry = this.entries.get(conversationId);
    return entry?.agent.withdrawFollowUps?.() ?? [];
  }

  /**
   * Adds a job's result to the Wisp's context after the conversation's current
   * and queued turns, without counting as a turn itself.
   */
  rememberJobResult(conversationId: string, text: string): Promise<void> {
    const entry = this.require(conversationId);
    const { agent } = entry;
    if (!agent.rememberJobResult) return Promise.resolve();
    const operation = entry.commandQueue.then(() => {
      if (entry.disposed) throw new WispBackendError("disposed", "The Wisp was deleted.");
      return agent.rememberJobResult!(text);
    });
    entry.commandQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  /** Stops the running turn. Resolves with the follow-ups it was handed and never read, oldest first. */
  async abort(conversationId: string): Promise<string[]> {
    const { agent } = this.require(conversationId);
    // Taken back first, so the turn cannot read one while it stops.
    const followUps = agent.withdrawFollowUps?.() ?? [];
    await agent.abort();
    return followUps;
  }

  async updateContext(context: AgentContext): Promise<void> {
    await this.require(context.conversationId).agent.updateContext(context);
  }

  async manageContext(request: ContextRequest): Promise<ContextView> {
    const entry = this.require(request.conversationId);
    if (!entry.agent.manageContext)
      throw new WispBackendError("configuration_required", "Context management requires a configured Pi session.");
    if (request.command.action === "get") return entry.agent.manageContext(request.command);
    if (entry.pendingCommands || entry.status === "working")
      throw new WispBackendError("invalid_request", "Wait for the Wisp to finish before changing its context.");
    this.assertWorkspaceUnlocked(request.conversationId);
    entry.pendingCommands += 1;
    const operation = entry.commandQueue
      .then(async () => {
        await this.acquireActiveSlot();
        try {
          if (entry.disposed) throw new WispBackendError("disposed", "The Wisp was deleted.");
          this.publishEvent({ type: "conversation_status", conversationId: request.conversationId, status: "working" });
          entry.status = "working";
          const timeout = setTimeout(() => {
            void entry.agent.abort().catch(() => undefined);
          }, this.executionTimeoutMs);
          try {
            return await entry.agent.manageContext!(request.command);
          } finally {
            clearTimeout(timeout);
          }
        } finally {
          this.releaseActiveSlot();
          if (!entry.disposed) {
            entry.status = entry.ready ? "idle" : "configuration_required";
            this.publishEvent({
              type: "conversation_status",
              conversationId: request.conversationId,
              status: entry.status,
            });
          }
        }
      })
      .finally(() => this.settleCommand(request.conversationId, entry));
    entry.commandQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  /** Renews an idle conversation's context if its policy says so; called before its next message joins the transcript. */
  async renewContextIfDue(conversationId: string): Promise<void> {
    const entry = this.entries.get(conversationId);
    if (!entry?.agent.renewContextIfDue || !entry.ready || entry.disposed || entry.pendingCommands) return;
    entry.pendingCommands += 1;
    const operation = entry.commandQueue
      .then(async () => {
        await this.acquireActiveSlot();
        const timeout = setTimeout(() => void entry.agent.abort().catch(() => undefined), this.executionTimeoutMs);
        try {
          if (!entry.disposed) await entry.agent.renewContextIfDue!();
        } finally {
          clearTimeout(timeout);
          this.releaseActiveSlot();
        }
      })
      .finally(() => this.settleCommand(conversationId, entry));
    entry.commandQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  getModelView(conversationId: string): ConversationModelView {
    const entry = this.require(conversationId);
    return structuredClone({
      override: entry.override,
      effective: entry.effective,
      applied: entry.applied,
      pending: entry.pending,
      fallback: entry.fallback,
      status: entry.status,
    });
  }

  async applyConversationModel(conversationId: string, model: ModelSelection | null): Promise<void> {
    const entry = this.require(conversationId);
    entry.override = model;
    await this.updateEntryModel(conversationId, entry);
  }

  /** Records a Wisp's fallback choice; its agent reads the fallback model when it needs one. */
  applyConversationFallback(conversationId: string, fallback: WispFallback): void {
    this.require(conversationId).fallback = fallback;
  }

  async applyModel(model: ModelSelection | null): Promise<void> {
    this.model = model;
    await Promise.all([...this.entries].map(([id, entry]) => this.updateEntryModel(id, entry)));
  }

  private updateEntryModel(conversationId: string, entry: AgentEntry): Promise<void> {
    const operation = entry.modelQueue.then(async () => {
      if (entry.disposed) return;
      const model = entry.override ?? this.model;
      entry.effective = model;
      try {
        if (entry.agent.applyAppModel) {
          entry.ready = await entry.agent.applyAppModel(this.model);
          entry.status = entry.ready
            ? entry.status === "configuration_required"
              ? "idle"
              : entry.status
            : "configuration_required";
        } else if (model) {
          await this.validateModel(model);
          await entry.agent.applyModel(model);
          entry.ready = true;
          if (entry.status === "configuration_required") entry.status = "idle";
        } else {
          await entry.agent.clearModel();
          entry.ready = false;
          entry.status = "configuration_required";
        }
      } catch (error) {
        entry.ready = false;
        entry.status = "configuration_required";
        await entry.agent.clearModel().catch(() => undefined);
        this.publishEvent({
          type: "conversation_error",
          conversationId,
          createdAt: new Date().toISOString(),
          error: sanitizeBackendError(error),
        });
      }
      this.publishEvent({ type: "conversation_status", conversationId, status: entry.status });
      if (this.isAvailable(conversationId)) this.onAvailable(conversationId);
    });
    entry.modelQueue = operation.catch(() => undefined);
    return operation;
  }

  async delete(conversationId: string): Promise<void> {
    const entry = this.entries.get(conversationId);
    if (!entry) return;
    this.entries.delete(conversationId);
    entry.disposed = true;
    this.onConversationDisposed(conversationId);
    entry.unsubscribe();
    await entry.agent.dispose();
  }

  async disposeAll(): Promise<void> {
    const ids = [...this.entries.keys()];
    await Promise.allSettled(ids.map((conversationId) => this.delete(conversationId)));
  }

  private require(conversationId: string): AgentEntry {
    const entry = this.entries.get(conversationId);
    if (!entry) throw new WispBackendError("not_found", "The conversation is not running.");
    return entry;
  }

  private publishEvent(event: ConversationAgentEvent): void {
    this.eventSequence += 1;
    this.publish({ ...event, sequence: this.eventSequence });
  }

  async withTaskSlot(signal: AbortSignal, run: () => Promise<void>) {
    signal.throwIfAborted();
    await this.acquireActiveSlot(signal);
    try {
      signal.throwIfAborted();
      await run();
    } finally {
      this.releaseActiveSlot();
    }
  }
  private acquireActiveSlot(signal?: AbortSignal): Promise<void> {
    if (this.activeAgents < MAX_SIMULTANEOUS_AGENTS) {
      this.activeAgents += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const cancel = () => {
        const index = this.activeWaiters.indexOf(grant);
        if (index >= 0) this.activeWaiters.splice(index, 1);
        reject(signal?.reason);
      };
      const grant = () => {
        signal?.removeEventListener("abort", cancel);
        this.activeAgents++;
        resolve();
      };
      this.activeWaiters.push(grant);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }

  private releaseActiveSlot(): void {
    this.activeAgents -= 1;
    this.activeWaiters.shift()?.();
  }
}

type ProgressEvent = Extract<
  ConversationAgentEvent,
  {
    type: "assistant_message_started" | "assistant_text_delta" | "assistant_message_completed" | "turn_item";
  }
>;

/** Events that show a running turn is still working: its reply streaming, or a tool call starting, updating, or ending. */
function isProgressEvent(event: ConversationAgentEvent): event is ProgressEvent {
  return (
    event.type === "assistant_message_started" ||
    event.type === "assistant_text_delta" ||
    event.type === "assistant_message_completed" ||
    event.type === "turn_item"
  );
}

function formatDuration(milliseconds: number): string {
  const minutes = Math.round(milliseconds / 60_000);
  if (minutes >= 1) return minutes === 1 ? "1 minute" : `${minutes} minutes`;
  const seconds = Math.max(1, Math.round(milliseconds / 1_000));
  return seconds === 1 ? "1 second" : `${seconds} seconds`;
}

/** The request a turn started for `requestId` answers now, after the follow-ups it took. */
function answeringRequestId(entry: AgentEntry, requestId: string): string {
  let current = requestId;
  for (let next = entry.followedBy.get(current); next; next = entry.followedBy.get(current)) current = next;
  return current;
}

function rememberRequestId(requestIds: Set<string>, requestId: string): void {
  requestIds.add(requestId);
  if (requestIds.size <= MAX_REMEMBERED_REQUEST_IDS) return;
  const oldest = requestIds.values().next().value;
  if (oldest !== undefined) requestIds.delete(oldest);
}
