import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { WispBackendError } from "../backend/backend-error.js";
import { ConversationRepository } from "../backend/conversation-repository.js";
import { TriggerPollAccessError } from "../backend/plugin-service.js";
import type { PluginPollResult } from "../backend/plugin-types.js";
import {
  MAX_CONSECUTIVE_POLL_FAILURES,
  MAX_CONSECUTIVE_RUN_FAILURES,
  TriggerScheduler,
} from "../backend/trigger-scheduler.js";
import { DEFAULT_TRIGGER_INTERVAL_MS, type Trigger, type TriggerEventRecord } from "../shared/triggers.js";
import { DEFAULT_WISP_APPEARANCE } from "../shared/wisp-appearance.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

async function setup(options: {
  poll: (req: { isBootstrap: boolean; cursor?: string }) => Promise<PluginPollResult>;
  runEvent?: (
    event: TriggerEventRecord,
  ) => Promise<{ kind: "message"; text: string } | { kind: "silent"; reason: string }>;
}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wisp-trigger-sched-"));
  tempDirs.push(dir);
  const repo = new ConversationRepository({ dataDirectory: dir });
  await repo.load();
  await repo.createWisp(
    { id: "scout", name: "Scout", role: "Watcher", soul: "Watch.", appearance: DEFAULT_WISP_APPEARANCE },
    { notifyOnUpdatesEnabled: true },
  );

  let nowMs = Date.parse("2026-12-07T12:00:00.000Z");
  const delivered: Array<{ triggerId: string; eventTitle: string; text: string }> = [];
  const notices: Array<{ triggerId: string; text: string }> = [];

  const scheduler = new TriggerScheduler({
    repository: repo,
    poll: (req) => options.poll({ isBootstrap: req.isBootstrap, cursor: req.cursor }),
    runEvent: async (_trigger, event) =>
      options.runEvent ? options.runEvent(event) : { kind: "message", text: `Handled ${event.title}` },
    deliver: async (trigger, event, text, run) => {
      delivered.push({ triggerId: trigger.id, eventTitle: event.title, text });
      return `msg-${run.id}`;
    },
    notify: async (trigger, text) => {
      notices.push({ triggerId: trigger.id, text });
    },
    onChanged: () => undefined,
    now: () => new Date(nowMs),
  });

  cleanups.push(async () => {
    await scheduler.dispose();
    await repo.close();
  });

  return {
    repo,
    scheduler,
    delivered,
    notices,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

async function flushUntil(predicate: () => Promise<boolean>, attempts = 40): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for scheduler condition.");
}

function dueTrigger(id: string, nextPollAt: string): Trigger {
  return {
    id,
    conversationId: "scout",
    title: `Watch ${id}`,
    pluginId: "linear",
    triggerId: "linear_issue_updated",
    config: {},
    configSummary: "All issues",
    intervalMs: DEFAULT_TRIGGER_INTERVAL_MS,
    instructions: "Watch.",
    skills: [],
    tools: [],
    bootstrapped: false,
    state: "",
    nextPollAt,
    consecutivePollFailures: 0,
    consecutiveRunFailures: 0,
    runCount: 0,
    createdAt: nextPollAt,
    updatedAt: nextPollAt,
  };
}

afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length) await cleanups.pop()!();
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("TriggerScheduler", () => {
  it("runs a silent bootstrap poll first, then dispatches one isolated run per detected event", async () => {
    const polls: Array<{ isBootstrap: boolean; cursor?: string }> = [];
    let call = 0;
    const { scheduler, delivered } = await setup({
      poll: async (req) => {
        polls.push(req);
        call += 1;
        if (req.isBootstrap) {
          return {
            cursor: "v1",
            // Even if a buggy adapter returned events on bootstrap, the scheduler ignores them.
            events: [{ dedupeKey: "old-1", title: "Old issue", payload: { id: "old-1" } }],
          };
        }
        return {
          cursor: `v${call}`,
          events: [
            { dedupeKey: "ev-1", title: "Issue ENG-1", payload: { id: "1" } },
            { dedupeKey: "ev-2", title: "Issue ENG-2", payload: { id: "2" } },
          ],
        };
      },
    });

    const created = await scheduler.create({
      conversationId: "scout",
      title: "Watch Linear",
      pluginId: "linear",
      triggerId: "linear_issue_updated",
      config: { assignee: "me" },
      configSummary: "Assigned to me",
      intervalMs: DEFAULT_TRIGGER_INTERVAL_MS,
      instructions: "Review the issue.",
      skills: [],
      tools: ["linear_get_issue"],
    });

    // Trigger immediate bootstrap poll.
    await scheduler.checkNow(created.id);
    expect(polls).toEqual([{ isBootstrap: true, cursor: undefined }]);
    expect(delivered).toEqual([]);
    const afterBootstrap = await scheduler.getTrigger(created.id);
    expect(afterBootstrap.bootstrapped).toBe(true);
    expect(afterBootstrap.cursor).toBe("v1");

    // Next check detects 2 new events and executes 1 isolated run per event.
    await scheduler.checkNow(created.id);
    await flushUntil(async () => delivered.length === 2);

    expect(polls[1]).toEqual({ isBootstrap: false, cursor: "v1" });
    expect(delivered.map((d) => d.eventTitle)).toEqual(["Issue ENG-1", "Issue ENG-2"]);
    const runs = await scheduler.listRuns(created.id);
    expect(runs.runs).toHaveLength(2);
    expect(runs.runs.every((r) => r.status === "delivered")).toBe(true);
  });

  it("pauses immediately and notifies the conversation when plugin access is revoked", async () => {
    const { scheduler, notices } = await setup({
      poll: async () => {
        throw new TriggerPollAccessError("access_revoked", "This Wisp no longer has access to Linear.");
      },
    });

    const created = await scheduler.create({
      conversationId: "scout",
      title: "Watch Linear",
      pluginId: "linear",
      triggerId: "linear_issue_updated",
      config: {},
      configSummary: "All issues",
      intervalMs: DEFAULT_TRIGGER_INTERVAL_MS,
      instructions: "Watch.",
      skills: [],
      tools: [],
    });

    await scheduler.checkNow(created.id);
    const after = await scheduler.getTrigger(created.id);
    expect(after.paused?.reason).toBe("access_revoked");
    expect(notices).toHaveLength(1);
    expect(notices[0]?.text).toContain("paused");
  });

  it("pauses after repeated poll failures and resumes cleanly", async () => {
    const poll = vi.fn(async () => {
      throw new WispBackendError("internal_error", "Network down", true);
    });
    const { scheduler, notices } = await setup({ poll });

    const created = await scheduler.create({
      conversationId: "scout",
      title: "Watch Linear",
      pluginId: "linear",
      triggerId: "linear_issue_updated",
      config: {},
      configSummary: "All issues",
      intervalMs: DEFAULT_TRIGGER_INTERVAL_MS,
      instructions: "Watch.",
      skills: [],
      tools: [],
    });

    for (let i = 0; i < MAX_CONSECUTIVE_POLL_FAILURES; i += 1) {
      await scheduler.checkNow(created.id);
    }
    const paused = await scheduler.getTrigger(created.id);
    expect(paused.paused?.reason).toBe("poll_failures");
    expect(paused.consecutivePollFailures).toBe(MAX_CONSECUTIVE_POLL_FAILURES);
    expect(notices).toHaveLength(1);

    const resumed = await scheduler.resume(created.id);
    expect(resumed.paused).toBeUndefined();
    expect(resumed.consecutivePollFailures).toBe(0);
  });

  it("pauses after repeated agent run failures", async () => {
    let seq = 0;
    const { scheduler, notices } = await setup({
      poll: async ({ isBootstrap }) => {
        if (isBootstrap) return { cursor: "init", events: [] };
        seq += 1;
        return {
          cursor: `c${seq}`,
          events: [{ dedupeKey: `ev-${seq}`, title: `Event ${seq}`, payload: { seq } }],
        };
      },
      runEvent: async () => {
        throw new WispBackendError("internal_error", "Model failed", false);
      },
    });

    const created = await scheduler.create({
      conversationId: "scout",
      title: "Watch Linear",
      pluginId: "linear",
      triggerId: "linear_issue_updated",
      config: {},
      configSummary: "All issues",
      intervalMs: DEFAULT_TRIGGER_INTERVAL_MS,
      instructions: "Watch.",
      skills: [],
      tools: [],
    });

    await scheduler.checkNow(created.id); // bootstrap
    for (let i = 1; i <= MAX_CONSECUTIVE_RUN_FAILURES; i += 1) {
      await scheduler.checkNow(created.id);
      await flushUntil(async () => (await scheduler.getTrigger(created.id)).consecutiveRunFailures === i);
    }

    const paused = await scheduler.getTrigger(created.id);
    expect(paused.paused?.reason).toBe("run_failures");
    expect(notices).toHaveLength(1);
  });

  it("polls due triggers a few at a time instead of one after another", async () => {
    let started = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    let finished = 0;
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let fourStarted!: () => void;
    const fourRunning = new Promise<void>((resolve) => {
      fourStarted = resolve;
    });
    let allFinished!: () => void;
    const allDone = new Promise<void>((resolve) => {
      allFinished = resolve;
    });
    const { repo, scheduler } = await setup({
      poll: async () => {
        started += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (started === 4) fourStarted();
        await released;
        inFlight -= 1;
        finished += 1;
        if (finished === 6) allFinished();
        return { cursor: "v1", events: [] };
      },
    });
    for (let i = 0; i < 6; i += 1) await repo.addTrigger(dueTrigger(`t${i}`, "2026-12-07T11:59:00.000Z"), 10);

    await scheduler.start();
    await fourRunning;
    expect(started).toBe(4);
    release();
    await allDone;

    expect(maxInFlight).toBe(4);
  });

  it("skips reading triggers on a timer wake before the soonest one is due", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let polled!: () => void;
    const firstPoll = new Promise<void>((resolve) => {
      polled = resolve;
    });
    const { repo, scheduler, advance } = await setup({
      poll: async () => {
        polled();
        return { cursor: "v1", events: [] };
      },
    });
    await repo.addTrigger(dueTrigger("later", "2026-12-07T12:03:00.000Z"), 10);
    const listDue = vi.spyOn(repo, "listDueTriggers");
    const readNext = repo.getNextTriggerPollAt.bind(repo);
    const armed = new Promise<void>((resolve) => {
      vi.spyOn(repo, "getNextTriggerPollAt").mockImplementationOnce(async () => {
        const next = await readNext();
        resolve();
        return next;
      });
    });

    await scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    await armed;
    expect(listDue).toHaveBeenCalledTimes(1);

    advance(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listDue).toHaveBeenCalledTimes(1);

    advance(120_000);
    await vi.advanceTimersByTimeAsync(120_000);
    await firstPoll;
    expect(listDue).toHaveBeenCalledTimes(2);
  });
});
