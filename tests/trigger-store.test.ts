import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { ConversationRepository } from "../backend/conversation-repository.js";
import { ConversationStore } from "../backend/conversation-store.js";
import {
  DEFAULT_TRIGGER_INTERVAL_MS,
  type Trigger,
  type TriggerEventRecord,
  type TriggerRun,
} from "../shared/triggers.js";
import { DEFAULT_WISP_APPEARANCE } from "../shared/wisp-appearance.js";

const tempDirs: string[] = [];
const openRepos: ConversationRepository[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wisp-triggers-store-"));
  tempDirs.push(dir);
  return dir;
}

async function createRepo(): Promise<{ repo: ConversationRepository; wispId: string }> {
  const dir = await tempDir();
  const repo = new ConversationRepository({ dataDirectory: dir });
  openRepos.push(repo);
  await repo.load();
  await repo.createWisp(
    { id: "scout", name: "Scout", role: "Watcher", soul: "Watch.", appearance: DEFAULT_WISP_APPEARANCE },
    { notifyOnUpdatesEnabled: true },
  );
  return { repo, wispId: "scout" };
}

function makeTrigger(conversationId: string, id = "trig-1", overrides: Partial<Trigger> = {}): Trigger {
  return {
    id,
    conversationId,
    title: "Watch Linear issues",
    pluginId: "linear",
    triggerId: "linear_issue_updated",
    config: { assignee: "me" },
    configSummary: "Assigned to me",
    intervalMs: DEFAULT_TRIGGER_INTERVAL_MS,
    instructions: "Summarize newly assigned issues.",
    skills: [],
    tools: ["linear_get_issue"],
    bootstrapped: false,
    state: "",
    nextPollAt: "2026-12-07T12:00:00.000Z",
    consecutivePollFailures: 0,
    consecutiveRunFailures: 0,
    runCount: 0,
    createdAt: "2026-12-07T11:55:00.000Z",
    updatedAt: "2026-12-07T11:55:00.000Z",
    ...overrides,
  };
}

function makeEvent(triggerId: string, id: string, dedupeKey: string): TriggerEventRecord {
  return {
    id,
    triggerId,
    dedupeKey,
    title: `Event ${id}`,
    occurredAt: "2026-12-07T12:01:00.000Z",
    payload: { id, summary: "Details" },
    status: "pending",
    createdAt: "2026-12-07T12:01:00.000Z",
  };
}

function makeRun(triggerId: string, conversationId: string, id: string, eventId?: string): TriggerRun {
  return {
    id,
    triggerId,
    ...(eventId ? { eventId } : {}),
    conversationId,
    eventTitle: `Event ${id}`,
    startedAt: "2026-12-07T12:02:00.000Z",
    endedAt: "2026-12-07T12:02:10.000Z",
    status: "delivered",
    messageId: `msg-${id}`,
  };
}

afterEach(async () => {
  while (openRepos.length) await openRepos.pop()!.close();
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Trigger persistence", () => {
  it("upgrades a v17 store additively to v18 without raising min_reader_version", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "conversations.sqlite");
    const created = ConversationStore.open(file);
    created.transaction(() => created.setInitialized(true));
    created.close();

    const raw = new DatabaseSync(file);
    raw.exec("DROP TABLE trigger_runs; DROP TABLE trigger_events; DROP TABLE triggers;");
    raw.exec("UPDATE meta SET value = '17' WHERE key = 'store_version'");
    raw.close();

    const upgraded = ConversationStore.open(file);
    upgraded.transaction(() => upgraded.setInitialized(true));
    upgraded.close();

    const verify = new DatabaseSync(file);
    const meta = Object.fromEntries(
      verify
        .prepare("SELECT key, value FROM meta")
        .all()
        .map((row) => [String(row.key), String(row.value)]),
    );
    verify.close();
    expect(meta).toMatchObject({ store_version: "24", min_reader_version: "12" });
  });

  it("upgrades a v23 store additively, keeping its triggers, and gives webhooks no poll time", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "conversations.sqlite");
    const before = new ConversationRepository({ dataDirectory: dir });
    await before.load();
    await before.createWisp(
      { id: "scout", name: "Scout", role: "Watcher", soul: "Watch.", appearance: DEFAULT_WISP_APPEARANCE },
      { notifyOnUpdatesEnabled: true },
    );
    await before.addTrigger(makeTrigger("scout"), 10);
    const stored = await before.listTriggers();
    await before.close();
    const raw = new DatabaseSync(file);
    raw.exec("DROP TABLE webhook_secrets; UPDATE meta SET value = '23' WHERE key = 'store_version'");
    raw.close();

    const upgraded = new ConversationRepository({ dataDirectory: dir });
    await upgraded.load();
    expect(await upgraded.listTriggers()).toEqual(stored);
    const { nextPollAt: _nextPollAt, ...webhook } = makeTrigger("scout", "hook-1", { pluginId: "webhook" });
    await upgraded.addTrigger(webhook, 10);
    expect(await upgraded.setWebhookSecret("hook-1", "hash", "2026-12-07T12:00:00.000Z")).toBe(true);
    expect(await upgraded.setWebhookSecret("trig-1", "hash", "2026-12-07T12:00:00.000Z")).toBe(false);
    await upgraded.close();

    const verify = new DatabaseSync(file);
    const rows = verify.prepare("SELECT id, next_poll_at FROM triggers ORDER BY id").all();
    const versions = verify.prepare("SELECT value FROM meta WHERE key LIKE '%_version' ORDER BY key").all();
    // Older builds skip the row by its plugin ID and delete it only with its Wisp.
    verify.exec("PRAGMA foreign_keys = ON; DELETE FROM wisps");
    const secrets = verify.prepare("SELECT * FROM webhook_secrets").all();
    verify.close();
    expect(rows.map((row) => ({ ...row }))).toEqual([
      { id: "hook-1", next_poll_at: null },
      { id: "trig-1", next_poll_at: "2026-12-07T12:00:00.000Z" },
    ]);
    expect(versions.map(({ value }) => value)).toEqual(["12", "24"]);
    expect(secrets).toEqual([]);
  });

  it("persists triggers, deduplicates events by dedupeKey, enforces pending caps, and cascades on delete", async () => {
    const { repo, wispId } = await createRepo();

    const trigger = makeTrigger(wispId, "trig-1");
    await repo.addTrigger(trigger, 10);

    const poll1 = await repo.recordTriggerPoll(
      trigger.id,
      (current) => ({ ...current, bootstrapped: true, cursor: '{"since":"2026-12-07T12:00:00.000Z"}' }),
      [
        makeEvent(trigger.id, "ev-1", "linear:1:v1"),
        makeEvent(trigger.id, "ev-2", "linear:1:v1"), // duplicate key
        makeEvent(trigger.id, "ev-3", "linear:2:v1"),
        makeEvent(trigger.id, "ev-4", "linear:3:v1"),
      ],
      2,
    );
    // Max pending is 2: first two inputs are sliced (ev-1 and ev-2 share dedupeKey -> 1 queued, 2 dropped).
    expect(poll1.queuedCount).toBe(1);
    expect(poll1.droppedCount).toBe(2);

    const listed = await repo.listTriggers();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.bootstrapped).toBe(true);
    expect(listed[0]?.pendingEventCount).toBe(1);

    const claimed = await repo.claimNextTriggerEvent(trigger.id);
    expect(claimed?.id).toBe("ev-1");
    expect(claimed?.status).toBe("running");

    // Resetting running events simulates recovering after an unclean shutdown.
    await repo.resetRunningTriggerEvents();
    const reclaimed = await repo.claimNextTriggerEvent(trigger.id);
    expect(reclaimed?.id).toBe("ev-1");

    await repo.updateTriggerEventStatus(reclaimed!.id, "done");
    await repo.putTriggerRun(makeRun(trigger.id, wispId, "run-1", reclaimed!.id));
    expect(await repo.listTriggerRuns(trigger.id)).toHaveLength(1);

    // Deleting the Wisp cascades to triggers, events, and runs.
    await repo.deleteWisp(wispId);
    expect(await repo.listTriggers()).toEqual([]);
    expect(await repo.listTriggerRuns(trigger.id)).toEqual([]);
  });

  it("enforces the per-Wisp trigger limit", async () => {
    const { repo, wispId } = await createRepo();

    await repo.addTrigger(makeTrigger(wispId, "trig-1"), 2);
    await repo.addTrigger(makeTrigger(wispId, "trig-2"), 2);
    await expect(repo.addTrigger(makeTrigger(wispId, "trig-3"), 2)).rejects.toThrow("too many triggers");
  });
});
