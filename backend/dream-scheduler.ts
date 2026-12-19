import { sanitizeBackendError, WispBackendError } from "./backend-error.js";
import type { BackgroundRunPool } from "./background-run-pool.js";
import type { ConversationRepository } from "./conversation-repository.js";
import { type DreamOutcome, FIRST_DREAM_MESSAGES } from "./dreamer.js";
import type { StructuredLogger } from "./structured-logger.js";

/** How long a Wisp's conversation stays quiet before it dreams. */
export const DREAM_IDLE_MS = 30 * 60_000;
/** Messages the person must have written since the last dream for the next one. */
export const MIN_DREAM_USER_MESSAGES = 2;
/** How often Wisps are checked; timers stop while a laptop sleeps, so this stays short. */
const DREAM_CHECK_INTERVAL_MS = 5 * 60_000;
const DREAM_TIMEOUT_MS = 5 * 60_000;
/** Waits after one, two, and three or more failed dreams in a row. */
const DREAM_RETRY_DELAYS_MS: ReadonlyArray<number> = [15 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
const DREAM_OWNER_PREFIX = "dream:";

export interface DreamSchedulerOptions {
  repository: Pick<ConversationRepository, "readWisps" | "readChat" | "getDreamStart" | "countUserMessagesAfter">;
  /** Whether a dreaming model is chosen and can be used. */
  hasModel: () => Promise<boolean>;
  /** Whether the Wisp's conversation has a turn running or queued. */
  isBusy: (conversationId: string) => boolean;
  dream: (wispId: string, signal: AbortSignal) => Promise<DreamOutcome>;
  /** Shared with jobs and triggers, so dreams count toward the backend's background runs. */
  runPool: BackgroundRunPool;
  logger?: Pick<StructuredLogger, "warn">;
  now?: () => Date;
  checkIntervalMs?: number;
  timeoutMs?: number;
}

/**
 * Starts a Wisp's dream once its own conversation has been idle for a while
 * and the person wrote enough since the last one, for every Wisp with memory
 * and dreaming on, while a dreaming model is chosen. Failures wait longer
 * each time before the next try; that is kept in memory, so a restart tries
 * again at once.
 */
export class DreamScheduler {
  private readonly options: DreamSchedulerOptions;
  private readonly now: () => Date;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private checking: Promise<void> = Promise.resolve();
  private disposed = false;
  private readonly failures = new Map<string, { count: number; retryAtMs: number }>();
  /** The activity a Wisp had when too few messages were new, so it is counted again only after more. */
  private readonly waiting = new Map<string, string>();

  constructor(options: DreamSchedulerOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
  }

  start(): void {
    this.arm();
  }

  /** Queues the dreams that are due. The timer calls it; it never throws. */
  async check(): Promise<void> {
    if (this.disposed) return;
    try {
      if (!(await this.options.hasModel())) return;
    } catch {
      return;
    }
    const nowMs = this.now().getTime();
    for (const wisp of Object.values(this.options.repository.readWisps())) {
      if (this.disposed) return;
      if (wisp.memoryOff || wisp.dreamingOff) continue;
      const ownerKey = `${DREAM_OWNER_PREFIX}${wisp.id}`;
      if (this.options.runPool.isActiveOrQueued(ownerKey) || this.options.isBusy(wisp.id)) continue;
      const lastActivityAt = this.options.repository.readChat(wisp.id)?.lastActivityAt;
      if (!lastActivityAt || nowMs - Date.parse(lastActivityAt) < DREAM_IDLE_MS) continue;
      if ((this.failures.get(wisp.id)?.retryAtMs ?? 0) > nowMs) continue;
      if (this.waiting.get(wisp.id) === lastActivityAt) continue;
      try {
        const start = await this.options.repository.getDreamStart(wisp.id, FIRST_DREAM_MESSAGES);
        if ((await this.options.repository.countUserMessagesAfter(wisp.id, start)) < MIN_DREAM_USER_MESSAGES) {
          this.waiting.set(wisp.id, lastActivityAt);
          continue;
        }
      } catch {
        // Deleted meanwhile; the next check no longer lists it.
        continue;
      }
      this.waiting.delete(wisp.id);
      this.options.runPool.enqueue({ ownerKey, execute: (signal) => this.run(wisp.id, signal) });
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    await this.checking;
    await this.options.runPool.cancelByPrefix(
      DREAM_OWNER_PREFIX,
      new WispBackendError("disposed", "The backend stopped."),
    );
  }

  private async run(wispId: string, signal: AbortSignal): Promise<void> {
    // The person may have written while the dream waited for a slot; it waits for the next quiet spell.
    if (this.options.isBusy(wispId)) return;
    try {
      await this.options.dream(
        wispId,
        AbortSignal.any([signal, AbortSignal.timeout(this.options.timeoutMs ?? DREAM_TIMEOUT_MS)]),
      );
      this.failures.delete(wispId);
    } catch (error) {
      if (signal.aborted) return;
      const count = (this.failures.get(wispId)?.count ?? 0) + 1;
      const delay = DREAM_RETRY_DELAYS_MS[Math.min(count, DREAM_RETRY_DELAYS_MS.length) - 1] ?? 0;
      this.failures.set(wispId, { count, retryAtMs: this.now().getTime() + delay });
      this.options.logger?.warn("dream_failed", { wispId, code: sanitizeBackendError(error).code, failures: count });
    }
  }

  private arm(): void {
    if (this.disposed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.checking = this.checking.then(() => this.check()).finally(() => this.arm());
    }, this.options.checkIntervalMs ?? DREAM_CHECK_INTERVAL_MS);
  }
}
