/** Maximum background agent runs (scheduled jobs + event triggers) executing simultaneously per backend. */
export const MAX_CONCURRENT_BACKGROUND_RUNS = 2;

export interface BackgroundRunTask {
  /** Ensures at most one active run at a time for this owner (e.g. `job:<id>` or `trigger:<id>`). */
  ownerKey: string;
  /** Runs when a slot opens; receives an AbortSignal aborted on cancel or disposal. */
  execute: (signal: AbortSignal) => Promise<void>;
  /** Called if `execute` rejects unexpectedly; errors are swallowed after reporting. */
  onError?: (error: unknown) => void;
  /** Called immediately after the task releases its slot, before draining waiting tasks. */
  onSettled?: () => void;
}

/**
 * Shared concurrency pool for unattended background runs (scheduled jobs and
 * plugin polling triggers). Caps total simultaneous agent sessions across the
 * backend while guaranteeing at most one active run per owner at a time.
 */
export class BackgroundRunPool {
  private readonly maxConcurrent: number;
  private readonly waiting: BackgroundRunTask[] = [];
  private readonly active = new Map<string, { controller: AbortController; done: Promise<void> }>();

  constructor(maxConcurrent = MAX_CONCURRENT_BACKGROUND_RUNS) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
  }

  enqueue(task: BackgroundRunTask): void {
    this.waiting.push(task);
    this.drain();
  }

  isActive(ownerKey: string): boolean {
    return this.active.has(ownerKey);
  }

  isActiveOrQueued(ownerKey: string): boolean {
    return this.active.has(ownerKey) || this.waiting.some((task) => task.ownerKey === ownerKey);
  }

  /** Cancels any active run and removes queued runs for `ownerKey`. */
  cancel(ownerKey: string, reason: unknown): void {
    this.removeQueued((task) => task.ownerKey === ownerKey);
    this.active.get(ownerKey)?.controller.abort(reason);
  }

  /**
   * Cancels all queued and active tasks whose `ownerKey` starts with `prefix`
   * and waits for those active runs to settle. Lets one scheduler dispose
   * cleanly without disturbing another scheduler sharing the pool.
   */
  async cancelByPrefix(prefix: string, reason: unknown): Promise<void> {
    this.removeQueued((task) => task.ownerKey.startsWith(prefix));
    const settled: Promise<void>[] = [];
    for (const [key, entry] of this.active) {
      if (!key.startsWith(prefix)) continue;
      entry.controller.abort(reason);
      settled.push(entry.done);
    }
    await Promise.all(settled);
  }

  private removeQueued(predicate: (task: BackgroundRunTask) => boolean): void {
    for (let index = this.waiting.length - 1; index >= 0; index -= 1) {
      if (predicate(this.waiting[index]!)) this.waiting.splice(index, 1);
    }
  }

  private drain(): void {
    while (this.active.size < this.maxConcurrent) {
      const index = this.waiting.findIndex((task) => !this.active.has(task.ownerKey));
      if (index < 0) return;
      const [task] = this.waiting.splice(index, 1);
      const controller = new AbortController();
      const entry = { controller, done: Promise.resolve() };
      this.active.set(task!.ownerKey, entry);
      entry.done = Promise.resolve()
        .then(() => task!.execute(controller.signal))
        .catch((error) => task!.onError?.(error))
        .finally(() => {
          this.active.delete(task!.ownerKey);
          task!.onSettled?.();
          this.drain();
        });
    }
  }
}
