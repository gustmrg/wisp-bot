import { describe, expect, it, vi } from "vitest";

import type { BackgroundRunTask } from "../backend/background-run-pool.js";
import { DREAM_IDLE_MS, DreamScheduler } from "../backend/dream-scheduler.js";
import type { DreamOutcome } from "../backend/dreamer.js";

const MINUTE = 60_000;

/** A scheduler over one Wisp, with a clock and a run pool the test drives. */
function setup(wisp: { memoryOff?: boolean; dreamingOff?: boolean } = {}) {
  const state = {
    nowMs: Date.parse("2026-12-19T10:00:00.000Z"),
    lastActivityAt: "2026-12-19T10:00:00.000Z",
    userMessages: 2,
    busy: false,
    hasModel: true,
  };
  const queued: BackgroundRunTask[] = [];
  const countUserMessagesAfter = vi.fn(async () => state.userMessages);
  const dream = vi.fn(async (): Promise<DreamOutcome> => ({ kind: "unchanged" }));
  const warn = vi.fn();
  const scheduler = new DreamScheduler({
    repository: {
      readWisps: () => ({ lumi: { id: "lumi", name: "Lumi", role: "", soul: "", ...wisp } }),
      readChat: () => ({ lastActivityAt: state.lastActivityAt }),
      getDreamStart: async () => 0,
      countUserMessagesAfter,
    } as never,
    hasModel: async () => state.hasModel,
    isBusy: () => state.busy,
    dream,
    runPool: {
      enqueue: (task: BackgroundRunTask) => queued.push(task),
      isActiveOrQueued: (ownerKey: string) => queued.some((task) => task.ownerKey === ownerKey),
      cancelByPrefix: async () => undefined,
    } as never,
    logger: { warn },
    now: () => new Date(state.nowMs),
  });
  /** Moves the clock to this many minutes after the last activity. */
  const idleFor = (minutes: number) => {
    state.nowMs = Date.parse(state.lastActivityAt) + minutes * MINUTE;
  };
  /** Runs the queued dream, as the pool would once a slot opens. */
  const runQueued = async () => {
    const task = queued.shift();
    expect(task?.ownerKey).toBe("dream:lumi");
    await task?.execute(new AbortController().signal);
  };
  return { state, queued, scheduler, dream, warn, countUserMessagesAfter, idleFor, runQueued };
}

describe("DreamScheduler", () => {
  it("dreams once the conversation has been quiet for half an hour and the person wrote twice since", async () => {
    const { state, queued, scheduler, dream, countUserMessagesAfter, idleFor, runQueued } = setup();

    idleFor(DREAM_IDLE_MS / MINUTE - 1);
    await scheduler.check();
    expect(queued).toHaveLength(0);

    state.userMessages = 1;
    idleFor(31);
    await scheduler.check();
    expect(queued).toHaveLength(0);
    // Until something new happens, the count is not read again.
    await scheduler.check();
    expect(countUserMessagesAfter).toHaveBeenCalledTimes(1);

    state.lastActivityAt = "2026-12-19T11:00:00.000Z";
    state.userMessages = 2;
    idleFor(31);
    await scheduler.check();
    await scheduler.check();
    expect(queued).toHaveLength(1);
    await runQueued();
    expect(dream).toHaveBeenCalledWith("lumi", expect.any(AbortSignal));
  });

  it("does not dream with memory or dreaming off, while busy, or without a dreaming model", async () => {
    for (const wisp of [{ memoryOff: true }, { dreamingOff: true }]) {
      const { queued, scheduler, idleFor } = setup(wisp);
      idleFor(31);
      await scheduler.check();
      expect(queued).toHaveLength(0);
    }

    const { state, queued, scheduler, idleFor } = setup();
    idleFor(31);
    state.busy = true;
    await scheduler.check();
    state.busy = false;
    state.hasModel = false;
    await scheduler.check();
    expect(queued).toHaveLength(0);
    state.hasModel = true;
    await scheduler.check();
    expect(queued).toHaveLength(1);
  });

  it("leaves the dream for later when the person writes while it waits for a slot", async () => {
    const { state, scheduler, dream, warn, idleFor, runQueued } = setup();
    idleFor(31);
    await scheduler.check();

    state.busy = true;
    await runQueued();
    expect(dream).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("waits longer after each failure in a row, and not after a success", async () => {
    const { state, queued, scheduler, dream, warn, idleFor, runQueued } = setup();
    dream.mockRejectedValue(Object.assign(new Error("Rate limited"), { code: "internal_error" }));
    idleFor(31);
    await scheduler.check();
    await runQueued();
    expect(warn).toHaveBeenLastCalledWith("dream_failed", { wispId: "lumi", code: "internal_error", failures: 1 });

    const failedAt = state.nowMs;
    state.nowMs = failedAt + 14 * MINUTE;
    await scheduler.check();
    expect(queued).toHaveLength(0);
    state.nowMs = failedAt + 15 * MINUTE;
    await scheduler.check();
    await runQueued();
    expect(warn).toHaveBeenLastCalledWith("dream_failed", expect.objectContaining({ failures: 2 }));

    const failedAgainAt = state.nowMs;
    state.nowMs = failedAgainAt + 59 * MINUTE;
    await scheduler.check();
    expect(queued).toHaveLength(0);
    state.nowMs = failedAgainAt + 60 * MINUTE;
    dream.mockResolvedValue({ kind: "unchanged" });
    await scheduler.check();
    await runQueued();

    await scheduler.check();
    expect(queued).toHaveLength(1);
  });
});
