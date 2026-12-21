import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import {
  ConversationStore,
  MESSAGE_PAGE_RADIUS,
  MESSAGE_PAGE_SIZE,
  type StoredMessagePage,
} from "../backend/conversation-store.js";
import { IntactDatabaseError } from "../backend/sqlite-backup.js";
import type { ConversationRecord, WispRecord } from "../backend/workspace-actions.js";
import type { Message } from "../shared/conversations.js";
import { messageSearchText } from "../shared/message-search.js";
import { DEFAULT_WISP_APPEARANCE } from "../shared/wisp-appearance.js";

async function databasePath(): Promise<string> {
  return path.join(await mkdtemp(path.join(os.tmpdir(), "wisp-store-")), "conversations.sqlite");
}

function record(id: string): ConversationRecord {
  return {
    chat: {
      id,
      kind: "wisp",
      wispId: id,
      notifyOnUpdatesEnabled: true,
      preview: "",
      lastActivityAt: "2026-09-01T00:00:00.000Z",
    },
    storageId: `${id}-workspace`,
    sessions: { [id]: { sessionId: `${id}-session`, piSessionId: null, piSessionFile: null } },
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
  };
}

function wispRecord(id: string): WispRecord {
  return {
    wisp: { id, name: id, role: "", soul: "", appearance: DEFAULT_WISP_APPEARANCE },
    storageId: `${id}-settings`,
    modelOverride: null,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
  };
}

function circleRecord(id: string, memberIds: string[]): ConversationRecord {
  return {
    chat: {
      id,
      kind: "circle",
      name: id,
      label: "",
      description: "",
      memberIds,
      notifyOnUpdatesEnabled: false,
      preview: "",
      unread: true,
      unreadCount: 1,
    },
    storageId: `${id}-workspace`,
    sessions: {},
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
  };
}

function numbered(count: number): Message[] {
  return Array.from({ length: count }, (_, index) => ({ id: `m${index}`, type: "incoming", text: `Message ${index}` }));
}

async function storeWith(messageCount: number): Promise<ConversationStore> {
  const store = ConversationStore.open(await databasePath());
  store.transaction(() => {
    store.replaceAll({ initialized: true, wisps: { one: wispRecord("one") }, conversations: { one: record("one") } });
    store.putMessages("one", numbered(messageCount));
  });
  return store;
}

const ids = (page: StoredMessagePage) => page.messages.map((message) => (message as { id: string }).id);

describe("ConversationStore dream positions (SWE-154)", () => {
  it("reads messages after a position, counts what the person wrote there, and starts a first dream at the newest", async () => {
    const store = await storeWith(0);
    store.transaction(() =>
      store.putMessages("one", [
        { id: "u1", type: "outgoing", text: "One", status: "complete" },
        { id: "w1", type: "incoming", text: "Reply one" },
        { id: "u2", type: "outgoing", text: "Two", status: "complete" },
        { id: "w2", type: "incoming", text: "Reply two" },
      ]),
    );
    const rows = store.readMessagesAfter("one", 0, 10);
    const id = (row: { body: unknown }) => (row.body as { id: string }).id;
    expect(rows.map(id)).toEqual(["u1", "w1", "u2", "w2"]);
    expect(store.countOutgoingAfter("one", 0)).toBe(2);

    const afterFirst = rows[1]!.seq;
    expect(store.readMessagesAfter("one", afterFirst, 1).map(id)).toEqual(["u2"]);
    expect(store.countOutgoingAfter("one", afterFirst)).toBe(1);
    // An edit keeps a message's position.
    store.transaction(() =>
      store.putMessages("one", [{ id: "u1", type: "outgoing", text: "Edited", status: "complete" }]),
    );
    expect(store.readMessagesAfter("one", 0, 10).map(id)).toEqual(["u1", "w1", "u2", "w2"]);

    expect(store.readMessagesAfter("one", store.dreamStartBefore("one", 2), 10).map(id)).toEqual(["u2", "w2"]);
    expect(store.dreamStartBefore("one", 100)).toBe(0);
    store.close();
  });
});

describe("ConversationStore pages", () => {
  it("reads the newest page with a cursor to older messages", async () => {
    const store = await storeWith(120);

    const latest = store.readPage("one", { page: "latest" });

    expect(ids(latest)).toEqual(Array.from({ length: MESSAGE_PAGE_SIZE }, (_, index) => `m${70 + index}`));
    expect(latest.olderCursor).not.toBeNull();
    expect(latest.newerCursor).toBeNull();
  });

  it("walks back to the first message and forward to the newest without gaps or repeats", async () => {
    const store = await storeWith(120);
    const backward: string[] = [];
    let page = store.readPage("one", { page: "latest" });
    backward.unshift(...ids(page));
    while (page.olderCursor !== null) {
      page = store.readPage("one", { page: "older", before: page.olderCursor });
      backward.unshift(...ids(page));
    }
    expect(backward).toEqual(numbered(120).map(({ id }) => id));
    expect(page.olderCursor).toBeNull();

    const forward = [...ids(page)];
    while (page.newerCursor !== null) {
      page = store.readPage("one", { page: "newer", after: page.newerCursor });
      forward.push(...ids(page));
    }
    expect(forward).toEqual(backward);
  });

  it("centers an around page on the target, clipped at either end", async () => {
    const store = await storeWith(120);

    const middle = store.readPage("one", { page: "around", messageId: "m60" });
    expect(ids(middle)).toEqual(
      Array.from({ length: MESSAGE_PAGE_RADIUS * 2 + 1 }, (_, index) => `m${60 - MESSAGE_PAGE_RADIUS + index}`),
    );
    expect(middle.olderCursor).not.toBeNull();
    expect(middle.newerCursor).not.toBeNull();

    const first = store.readPage("one", { page: "around", messageId: "m3" });
    expect(ids(first)[0]).toBe("m0");
    expect(first.olderCursor).toBeNull();

    const last = store.readPage("one", { page: "around", messageId: "m118" });
    expect(ids(last).at(-1)).toBe("m119");
    expect(last.newerCursor).toBeNull();
  });

  it("finds the person's messages still queued", async () => {
    const store = await storeWith(5);
    store.transaction(() =>
      store.putMessages("one", [
        { id: "sent", type: "outgoing", text: "Done", status: "complete" },
        { id: "waiting", type: "outgoing", text: "Still waiting", status: "queued" },
        { id: "reply", type: "incoming", text: "Working", status: "queued" },
      ]),
    );

    expect(store.readQueuedOutgoingMessages()).toEqual([{ conversationId: "one", messageId: "waiting" }]);
  });

  it("returns empty pages for empty conversations and missing targets", async () => {
    const store = ConversationStore.open(await databasePath());
    store.transaction(() =>
      store.replaceAll({ initialized: true, wisps: { one: wispRecord("one") }, conversations: { one: record("one") } }),
    );

    expect(store.readPage("one", { page: "latest" })).toEqual({ messages: [], olderCursor: null, newerCursor: null });
    expect(store.readPage("one", { page: "around", messageId: "missing" }).messages).toEqual([]);
  });

  it("keeps a message's position when it is updated", async () => {
    const store = await storeWith(3);
    store.transaction(() => store.putMessages("one", [{ id: "m0", type: "incoming", text: "Edited" }]));

    expect(ids(store.readPage("one", { page: "latest" }))).toEqual(["m0", "m1", "m2"]);
    expect(store.getMessage("one", "m0")).toMatchObject({ text: "Edited" });
  });
});

describe("ConversationStore search text", () => {
  const messages: Message[] = [
    { type: "incoming", text: "Hello there" },
    { type: "outgoing", text: "Reply" },
    { type: "time", text: "Context summarized" },
    { type: "circle_change", actor: { kind: "user" }, added: [{ id: "zai", name: "Zai" }], text: "You added Zai" },
    { type: "card", items: [] },
    {
      type: "card",
      items: [
        { label: "Cluster", text: "Kubernetes prod" },
        { label: "Region", text: "São Paulo" },
      ],
    },
    { type: "prompt", question: "Deploy now?", options: [] },
    {
      type: "prompt",
      question: "Deploy now?",
      options: [
        { key: "y", label: "Yes" },
        { key: "n", label: "No" },
      ],
      answer: "y",
    },
  ];

  it.each(messages)("indexes the same text the app searches: $type", async (message) => {
    const store = ConversationStore.open(await databasePath());

    expect(store.searchTextFor(message)).toBe(messageSearchText(message));
  });
});

describe("ConversationStore versions", () => {
  function meta(file: string): Record<string, string> {
    const db = new DatabaseSync(file);
    try {
      return Object.fromEntries(
        db
          .prepare("SELECT key, value FROM meta")
          .all()
          .map((row) => [row.key, row.value]),
      );
    } finally {
      db.close();
    }
  }

  it("stores Wisps and conversations as columns, related by foreign keys", async () => {
    const store = ConversationStore.open(await databasePath());
    const one: WispRecord = {
      ...wispRecord("one"),
      wisp: {
        id: "one",
        name: "One",
        role: "Research",
        soul: "# Soul",
        appearance: DEFAULT_WISP_APPEARANCE,
        color: "#123456",
      },
      modelOverride: { providerId: "anthropic", modelId: "claude-sonnet-5", maxOutputTokens: 4096 },
    };
    const records = {
      wisps: { one, two: wispRecord("two") },
      conversations: {
        one: record("one"),
        two: { ...record("two"), sessions: {} },
        crew: circleRecord("crew", ["two", "one"]),
      },
    };
    store.transaction(() => {
      store.replaceAll({ initialized: true, ...records });
      store.putMessages("one", numbered(2));
    });

    // Records come back without their messages, which are read a page at a time.
    const stored = store.read();
    expect(stored.wisps).toEqual(records.wisps);
    expect(stored.conversations).toEqual(records.conversations);
    expect(store.readPage("one", { page: "latest" }).messages).toEqual(numbered(2));

    // A deleted Wisp takes its own conversation and leaves every circle.
    store.transaction(() => store.deleteWisp("one"));
    const after = store.read().conversations as Record<string, { chat: { memberIds?: string[] } }>;
    expect(Object.keys(after)).toEqual(["two", "crew"]);
    expect(after.crew?.chat.memberIds).toEqual(["two"]);
    expect(store.getMessage("one", "m0")).toBeUndefined();
    // A Wisp's own conversation needs its Wisp.
    expect(() => store.transaction(() => store.putConversation(record("ghost")))).toThrow(/FOREIGN KEY/);
    store.close();
  });

  it("keeps who answers a circle's unaddressed messages, only while it is the decision model", async () => {
    const file = await databasePath();
    const store = ConversationStore.open(file);
    const record = circleRecord("crew", []);
    const chatsOf = (opened: ConversationStore) =>
      opened.read().conversations as Record<string, { chat: { responder?: string } }>;
    const auto = { ...record, chat: { ...record.chat, responder: "auto" } } as ConversationRecord;
    store.transaction(() => store.putConversation(record));
    expect(chatsOf(store).crew?.chat).not.toHaveProperty("responder");
    store.transaction(() => store.putConversation(auto));
    store.close();

    const reopened = ConversationStore.open(file);
    expect(chatsOf(reopened).crew?.chat.responder).toBe("auto");
    reopened.transaction(() => reopened.putConversation(record));
    expect(chatsOf(reopened).crew?.chat).not.toHaveProperty("responder");
    reopened.close();
  });

  it("adds the responder table to a store from the previous version, keeping what it holds", async () => {
    const file = await databasePath();
    const created = ConversationStore.open(file);
    created.transaction(() => created.setInitialized(true));
    created.close();
    const db = new DatabaseSync(file);
    db.exec("DROP TABLE circle_responders");
    db.exec("UPDATE meta SET value = '15' WHERE key = 'store_version'");
    db.close();

    const upgraded = ConversationStore.open(file);
    expect(upgraded.read().initialized).toBe(true);
    const record = circleRecord("crew", []);
    upgraded.transaction(() =>
      upgraded.putConversation({ ...record, chat: { ...record.chat, responder: "auto" } } as ConversationRecord),
    );
    expect(meta(file)).toMatchObject({ store_version: "22" });
    upgraded.close();
  });

  it("persists and clears a conversation's project directory and upgrades from v16", async () => {
    const file = await databasePath();
    const created = ConversationStore.open(file);
    created.transaction(() => created.setInitialized(true));
    created.close();
    const db = new DatabaseSync(file);
    db.exec("DROP TABLE conversation_project_directories");
    db.exec("UPDATE meta SET value = '16' WHERE key = 'store_version'");
    db.close();

    const upgraded = ConversationStore.open(file);
    expect(upgraded.read().initialized).toBe(true);
    const record = circleRecord("crew", []);
    upgraded.transaction(() =>
      upgraded.putConversation({ ...record, projectDirectory: "/srv/repos/demo" } as ConversationRecord),
    );
    upgraded.close();

    const reopened = ConversationStore.open(file);
    const stored = reopened.read().conversations as Record<string, { projectDirectory?: string }>;
    expect(stored.crew?.projectDirectory).toBe("/srv/repos/demo");
    expect(meta(file)).toMatchObject({ store_version: "22", min_reader_version: "12" });
    reopened.transaction(() => reopened.putConversation({ ...record, projectDirectory: null } as ConversationRecord));
    const cleared = reopened.read().conversations as Record<string, { projectDirectory?: string }>;
    expect(cleared.crew?.projectDirectory).toBeUndefined();
    reopened.close();
  });

  it("upgrades from v18 with partial queued index, guarded FTS5 update trigger, and single meta write", async () => {
    const file = await databasePath();
    const created = ConversationStore.open(file);
    created.transaction(() => {
      created.replaceAll({
        initialized: true,
        wisps: { one: wispRecord("one") },
        conversations: { one: record("one") },
      });
      created.putMessages("one", [
        { id: "m1", type: "outgoing", text: "Deploy release", status: "queued" },
        { id: "p1", type: "prompt", question: "Ship now?", options: [{ key: "y", label: "Yes" }] },
      ]);
    });
    created.close();

    // Simulate a v18 store: no partial queued index and unguarded update trigger.
    const raw = new DatabaseSync(file);
    raw.exec(`
      DROP INDEX IF EXISTS messages_queued_outgoing;
      DROP TRIGGER IF EXISTS message_search_update;
      CREATE TRIGGER message_search_update AFTER UPDATE OF body ON messages BEGIN
        DELETE FROM message_search WHERE rowid = old.seq;
        INSERT INTO message_search (rowid, text) VALUES (new.seq, COALESCE(json_extract(new.body, '$.text'), ''));
      END;
      UPDATE meta SET value = '18' WHERE key = 'store_version';
    `);
    raw.close();

    const upgraded = ConversationStore.open(file);
    expect((await readdir(path.dirname(file))).some((name) => name.endsWith(".v18.backup"))).toBe(true);
    expect(meta(file)).toMatchObject({ store_version: "22", min_reader_version: "12" });

    // Partial index is created and used by readQueuedOutgoingMessages.
    const plan = upgraded.database
      .prepare(
        "EXPLAIN QUERY PLAN SELECT conversation_id, id FROM messages WHERE type = 'outgoing' AND json_extract(body, '$.status') = 'queued' ORDER BY seq",
      )
      .all() as Array<{ detail: string }>;
    expect(plan.some(({ detail }) => detail.includes("messages_queued_outgoing"))).toBe(true);
    expect(upgraded.readQueuedOutgoingMessages()).toEqual([{ conversationId: "one", messageId: "m1" }]);

    // Track FTS5 shadow-table writes and meta updates.
    upgraded.database.exec(`
      CREATE TEMP TABLE fts_writes (n INTEGER PRIMARY KEY AUTOINCREMENT);
      CREATE TEMP TRIGGER audit_fts_ins AFTER INSERT ON message_search_data BEGIN INSERT INTO fts_writes (n) VALUES (NULL); END;
      CREATE TEMP TRIGGER audit_fts_upd AFTER UPDATE ON message_search_data BEGIN INSERT INTO fts_writes (n) VALUES (NULL); END;
      CREATE TEMP TABLE meta_writes (key TEXT);
      CREATE TEMP TRIGGER audit_meta_upd AFTER UPDATE ON meta BEGIN INSERT INTO meta_writes (key) VALUES (new.key); END;
    `);
    const ftsWrites = () => Number(upgraded.database.prepare("SELECT COUNT(*) AS c FROM fts_writes").get()?.c ?? 0);
    const metaWrites = () =>
      upgraded.database
        .prepare("SELECT key FROM meta_writes")
        .all()
        .map((row) => String(row.key));

    // Status-only update: FTS5 does not reindex and meta is not rewritten after upgrade.
    upgraded.transaction(() =>
      upgraded.putMessages("one", [{ id: "m1", type: "outgoing", text: "Deploy release", status: "complete" }]),
    );
    expect(ftsWrites()).toBe(0);
    expect(metaWrites()).toEqual([]);
    expect(upgraded.readQueuedOutgoingMessages()).toEqual([]);

    // Subsequent write transactions do not rewrite meta; step-only/metadata updates still skip FTS5.
    upgraded.transaction(() =>
      upgraded.putMessages("one", [
        {
          id: "m1",
          type: "outgoing",
          text: "Deploy release",
          status: "complete",
          createdAt: "2026-09-02T00:00:00.000Z",
        },
      ]),
    );
    expect(ftsWrites()).toBe(0);
    expect(metaWrites()).toEqual([]);

    // Changing searchable text (message text and prompt answer) reindexes FTS5 as expected.
    upgraded.transaction(() => {
      upgraded.putMessages("one", [{ id: "m1", type: "outgoing", text: "Rollback release", status: "complete" }]);
      upgraded.putMessages("one", [
        { id: "p1", type: "prompt", question: "Ship now?", options: [{ key: "y", label: "Yes" }], answer: "Confirmed" },
      ]);
    });
    expect(ftsWrites()).toBeGreaterThan(0);
    expect(
      upgraded.database.prepare("SELECT rowid FROM message_search WHERE message_search MATCH ?").all('"Deploy"'),
    ).toEqual([]);
    expect(
      upgraded.database.prepare("SELECT rowid FROM message_search WHERE message_search MATCH ?").all('"Rollback"'),
    ).toHaveLength(1);
    expect(
      upgraded.database.prepare("SELECT rowid FROM message_search WHERE message_search MATCH ?").all('"Confirmed"'),
    ).toHaveLength(1);

    expect(meta(file)).toMatchObject({ store_version: "22", min_reader_version: "12" });
    upgraded.close();

    // Reopening an already-v19 database skips meta writes completely on subsequent transactions.
    const reopened = ConversationStore.open(file);
    reopened.database.exec(`
      CREATE TEMP TABLE meta_writes (key TEXT);
      CREATE TEMP TRIGGER audit_meta_ins AFTER INSERT ON meta BEGIN INSERT INTO meta_writes (key) VALUES (new.key); END;
      CREATE TEMP TRIGGER audit_meta_upd AFTER UPDATE ON meta BEGIN INSERT INTO meta_writes (key) VALUES (new.key); END;
    `);
    reopened.transaction(() => reopened.putMessages("one", [{ id: "m2", type: "incoming", text: "No meta churn" }]));
    expect(reopened.database.prepare("SELECT key FROM meta_writes").all()).toEqual([]);
    reopened.close();
  });

  it("adds scheduler indexes to a version 21 store, and the schedulers' reads use them", async () => {
    const file = await databasePath();
    const created = ConversationStore.open(file);
    created.transaction(() => created.setInitialized(true));
    created.close();
    const indexes = [
      "scheduled_messages_by_next_run",
      "scheduled_messages_by_conversation_next_run",
      "jobs_due",
      "triggers_due",
      "trigger_events_by_trigger",
      "trigger_events_running",
    ];
    const raw = new DatabaseSync(file);
    raw.exec(
      `${indexes.map((name) => `DROP INDEX ${name};`).join("\n")} UPDATE meta SET value = '21' WHERE key = 'store_version';`,
    );
    raw.close();

    const upgraded = ConversationStore.open(file);
    upgraded.transaction(() => upgraded.setInitialized(true));
    expect(meta(file)).toMatchObject({ store_version: "22", min_reader_version: "12" });
    const present = upgraded.database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all()
      .map((row) => String(row.name));
    expect(present).toEqual(expect.arrayContaining(indexes));

    const prepare = vi.spyOn(upgraded.database, "prepare");
    upgraded.readNextScheduledMessageRunAt();
    upgraded.readDueScheduledMessages("2026-09-01T00:00:00.000Z");
    upgraded.readScheduledMessagesForConversation("one");
    upgraded.readNextJobRunAt();
    upgraded.readDueJobs("2026-09-01T00:00:00.000Z");
    upgraded.pruneTriggerEvents("trigger", 10);
    upgraded.resetRunningTriggerEvents();
    upgraded.readNextTriggerPollAt();
    upgraded.readDueTriggers("2026-09-01T00:00:00.000Z");
    upgraded.getTrigger("trigger");
    upgraded.countTriggersForConversation("one");
    const reads = prepare.mock.calls.map(([sql]) => sql);
    prepare.mockRestore();
    expect(reads).toHaveLength(11);
    for (const sql of reads) {
      const parameters = Array.from(sql.matchAll(/\?/g), () => "x");
      const plan = (
        upgraded.database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...parameters) as Array<{ detail: string }>
      )
        .map(({ detail }) => detail)
        .join("; ");
      // Scanning a partial index is fine; scanning a whole table, or sorting it, is not.
      expect(plan, sql).not.toMatch(
        /SCAN (scheduled_messages|jobs|triggers|trigger_events|t|e)\b(?! USING)|TEMP B-TREE/,
      );
    }
    upgraded.close();
  });

  it("updates conversation summary, sessions, and project directory without churning unrelated child tables", async () => {
    const file = await databasePath();
    const store = ConversationStore.open(file);
    const crew: ConversationRecord = {
      ...circleRecord("crew", ["one", "two"]),
      chat: { ...circleRecord("crew", ["one", "two"]).chat, responder: "auto" } as ConversationRecord["chat"],
      projectDirectory: "/srv/repos/crew",
      sessions: {
        one: { sessionId: "crew-one", piSessionId: null, piSessionFile: null },
        two: { sessionId: "crew-two", piSessionId: null, piSessionFile: null },
      },
    };
    store.transaction(() => {
      store.replaceAll({
        initialized: true,
        wisps: { one: wispRecord("one"), two: wispRecord("two") },
        conversations: { one: record("one"), two: record("two"), crew },
      });
    });

    store.database.exec(`
      CREATE TEMP TABLE child_events (tbl TEXT, op TEXT);
      CREATE TEMP TRIGGER t_cm_del AFTER DELETE ON circle_members BEGIN INSERT INTO child_events VALUES ('circle_members', 'del'); END;
      CREATE TEMP TRIGGER t_cr_del AFTER DELETE ON circle_responders BEGIN INSERT INTO child_events VALUES ('circle_responders', 'del'); END;
      CREATE TEMP TRIGGER t_pd_del AFTER DELETE ON conversation_project_directories BEGIN INSERT INTO child_events VALUES ('project_directories', 'del'); END;
      CREATE TEMP TRIGGER t_ps_del AFTER DELETE ON participant_sessions BEGIN INSERT INTO child_events VALUES ('participant_sessions', 'del'); END;
    `);
    const events = () =>
      store.database
        .prepare("SELECT tbl, op FROM child_events")
        .all()
        .map((row) => `${row.tbl}:${row.op}`);

    const updatedCrew: ConversationRecord = {
      ...crew,
      chat: { ...crew.chat, preview: "Latest update", unread: false, unreadCount: 0, pinned: true },
      updatedAt: "2026-09-02T00:00:00.000Z",
    };
    store.transaction(() => store.updateConversationSummary(updatedCrew));
    expect(events()).toEqual([]);

    store.transaction(() =>
      store.putParticipantSession(
        "crew",
        "one",
        { sessionId: "crew-one", piSessionId: "pi-1", piSessionFile: "/tmp/pi-1.jsonl" },
        "2026-09-03T00:00:00.000Z",
      ),
    );
    expect(events()).toEqual([]);

    store.transaction(() =>
      store.putConversationProjectDirectory("crew", "/srv/repos/next", "2026-09-04T00:00:00.000Z"),
    );
    expect(events()).toEqual([]);
    store.close();

    const reopened = ConversationStore.open(file);
    expect(reopened.read().conversations.crew).toEqual({
      ...updatedCrew,
      projectDirectory: "/srv/repos/next",
      sessions: {
        one: { sessionId: "crew-one", piSessionId: "pi-1", piSessionFile: "/tmp/pi-1.jsonl" },
        two: { sessionId: "crew-two", piSessionId: null, piSessionFile: null },
      },
      updatedAt: "2026-09-04T00:00:00.000Z",
    });
    reopened.close();
  });

  it("reads a newer store that older readers may still use, and refuses one they may not", async () => {
    const readable = await databasePath();
    const store = ConversationStore.open(readable);
    store.transaction(() => store.setInitialized(true));
    store.close();
    const raise = (file: string, storeVersion: string, minReader: string) => {
      const db = new DatabaseSync(file);
      db.prepare("UPDATE meta SET value = ? WHERE key = 'store_version'").run(storeVersion);
      db.prepare("UPDATE meta SET value = ? WHERE key = 'min_reader_version'").run(minReader);
      db.close();
    };

    raise(readable, "23", "12");
    const newer = ConversationStore.open(readable);
    expect(newer.read().initialized).toBe(true);
    // Writing here must not lower the markers the newer build set.
    newer.transaction(() => newer.setInitialized(true));
    newer.close();
    expect(meta(readable)).toMatchObject({ store_version: "23", min_reader_version: "12" });

    raise(readable, "24", "23");
    expect(() => ConversationStore.open(readable)).toThrow(IntactDatabaseError);
    expect(() => ConversationStore.open(readable)).toThrow("saved by a newer version of Wisp Bot");
    // Refusing leaves the newer build's layout exactly as it was.
    expect(meta(readable)).toMatchObject({ store_version: "24", min_reader_version: "23" });
  });

  it("upgrades a version 1 store: builds the search index and backfills last activity", async () => {
    const file = await databasePath();
    const v1 = new DatabaseSync(file);
    v1.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE conversations (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, record TEXT NOT NULL) STRICT;
      CREATE TABLE messages (
        seq INTEGER PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
        id TEXT NOT NULL, body TEXT NOT NULL, UNIQUE (conversation_id, id)) STRICT;
      INSERT INTO meta VALUES ('store_version', '1'), ('initialized', '1');
    `);
    // Version 1 records predate stored last activity and Wisps stored apart.
    const put = (id: string, timestamp: string) => {
      const { messages: _messages, lastActivityAt: _lastActivityAt, ...chat } = { ...record(id).chat, timestamp };
      v1.prepare("INSERT INTO conversations (id, record) VALUES (?, ?)").run(
        id,
        JSON.stringify({ ...record(id), chat }),
      );
    };
    put("talked", "Now");
    put("created", "2026-09-02T00:00:00.000Z");
    put("legacy", "Yesterday");
    const message = v1.prepare("INSERT INTO messages (conversation_id, id, body) VALUES (?, ?, ?)");
    message.run(
      "talked",
      "a",
      JSON.stringify({ id: "a", type: "incoming", text: "Budget orçamento", createdAt: "2026-09-10T10:00:00.000Z" }),
    );
    message.run("talked", "b", JSON.stringify({ id: "b", type: "time", text: "Divider" }));
    v1.close();

    const store = ConversationStore.open(file);
    const chats = store.read().conversations as Record<string, { chat: { lastActivityAt?: string } }>;

    expect(chats.talked?.chat.lastActivityAt).toBe("2026-09-10T10:00:00.000Z");
    expect(chats.created?.chat.lastActivityAt).toBe("2026-09-02T00:00:00.000Z");
    expect(chats.legacy?.chat).not.toHaveProperty("lastActivityAt");
    expect(store.hasJsonRecords()).toBe(true);
    store.close();
    // The records stay JSON until the repository rebuilds the store.
    expect(meta(file)).toMatchObject({ store_version: "2" });
    const db = new DatabaseSync(file, { readOnly: true });
    expect(db.prepare("SELECT rowid FROM message_search WHERE message_search MATCH ?").all('"orcamento"')).toHaveLength(
      1,
    );
    db.close();
  });

  it("gives Wisps stored with a shape by earlier layout 5 builds an appearance", async () => {
    const file = await databasePath();
    const store = ConversationStore.open(file);
    store.transaction(() => {
      store.putWisp(wispRecord("one"));
      store.putWisp(wispRecord("two"));
      store.putConversation(record("one"));
    });
    store.close();
    // Recreate the layout those builds wrote: one shape column instead of the appearance columns.
    const db = new DatabaseSync(file);
    db.exec(`
      ALTER TABLE wisps ADD COLUMN shape TEXT NOT NULL DEFAULT 'circle';
      ${["body", "trail", "tone", "eyes", "eye_ink", "finish", "mark"].map((column) => `ALTER TABLE wisps DROP COLUMN ${column};`).join("\n")}
      UPDATE wisps SET shape = 'hexagon' WHERE id = 'two';
    `);
    db.close();

    const upgraded = ConversationStore.open(file);
    const { wisps } = upgraded.read();
    const legacy = { trail: "none", tone: "vivid", eyes: "oval", eyeInk: "auto", finish: "solid", mark: "none" };
    expect(wisps.one).toMatchObject({ wisp: { appearance: { body: "round", ...legacy } } });
    expect(wisps.two).toMatchObject({ wisp: { appearance: { body: "crystal", ...legacy } } });
    upgraded.transaction(() => upgraded.putWisp({ ...wispRecord("three") }));
    upgraded.close();
    const columns = new DatabaseSync(file, { readOnly: true });
    expect(
      columns
        .prepare("SELECT name FROM pragma_table_info('wisps')")
        .all()
        .map(({ name }) => name),
    ).not.toContain("shape");
    columns.close();
  });

  it("drops the pictures version 5 stored for Wisps, and keeps version 5 builds out", async () => {
    const file = await databasePath();
    const store = ConversationStore.open(file);
    store.transaction(() => store.putWisp(wispRecord("one")));
    store.close();
    // Recreate the layout version 5 wrote: a picture column, and markers that let version 5 write.
    const db = new DatabaseSync(file);
    db.exec(`
      ALTER TABLE wisps ADD COLUMN avatar_image TEXT;
      UPDATE wisps SET avatar_image = 'data:image/webp;base64,AAAA';
      UPDATE meta SET value = '5' WHERE key IN ('store_version', 'min_reader_version');
    `);
    db.close();

    const upgraded = ConversationStore.open(file);
    expect(upgraded.read().wisps.one).toEqual(wispRecord("one"));
    upgraded.close();
    const columns = new DatabaseSync(file, { readOnly: true });
    expect(
      columns
        .prepare("SELECT name FROM pragma_table_info('wisps')")
        .all()
        .map(({ name }) => name),
    ).not.toContain("avatar_image");
    columns.close();
    expect(meta(file)).toMatchObject({ store_version: "22", min_reader_version: "12" });
  });

  it("adds unread counts to a version 6 store, keeping which conversations are unread", async () => {
    const file = await databasePath();
    const store = ConversationStore.open(file);
    store.transaction(() =>
      store.replaceAll({
        initialized: true,
        wisps: { one: wispRecord("one"), two: wispRecord("two") },
        conversations: {
          one: { ...record("one"), chat: { ...record("one").chat, unread: true } },
          two: { ...record("two"), chat: { ...record("two").chat, unread: false } },
        },
      }),
    );
    store.close();
    // Recreate the layout version 6 wrote: no count column.
    const db = new DatabaseSync(file);
    db.exec(`
      ALTER TABLE conversations DROP COLUMN unread_count;
      UPDATE meta SET value = '6' WHERE key IN ('store_version', 'min_reader_version');
    `);
    db.close();

    const upgraded = ConversationStore.open(file);
    const { conversations } = upgraded.read();
    expect(conversations.one).toMatchObject({ chat: { unread: true, unreadCount: 1 } });
    expect(conversations.two).toMatchObject({ chat: { unread: false, unreadCount: 0 } });
    upgraded.close();
    expect(meta(file)).toMatchObject({ store_version: "22", min_reader_version: "12" });
  });

  it("trusts unread over a count that a version 6 build left behind", async () => {
    const file = await databasePath();
    const store = ConversationStore.open(file);
    const counted = { ...record("one"), chat: { ...record("one").chat, unread: true, unreadCount: 4 } };
    store.transaction(() =>
      store.replaceAll({ initialized: true, wisps: { one: wispRecord("one") }, conversations: { one: counted } }),
    );
    expect(store.read().conversations.one).toMatchObject({ chat: { unread: true, unreadCount: 4 } });
    store.close();
    // A version 6 build marks it read without knowing about the count.
    const db = new DatabaseSync(file);
    db.exec("UPDATE conversations SET unread = 0");
    db.close();

    const reopened = ConversationStore.open(file);
    expect(reopened.read().conversations.one).toMatchObject({ chat: { unread: false, unreadCount: 0 } });
    reopened.close();
  });

  it("adds pinning to a version 7 store, and keeps pins written since", async () => {
    const file = await databasePath();
    const store = ConversationStore.open(file);
    store.transaction(() =>
      store.replaceAll({ initialized: true, wisps: { one: wispRecord("one") }, conversations: { one: record("one") } }),
    );
    store.close();
    // Recreate the layout version 7 wrote: no pinned column.
    const db = new DatabaseSync(file);
    db.exec(`
      ALTER TABLE conversations DROP COLUMN pinned;
      UPDATE meta SET value = '7' WHERE key = 'store_version';
    `);
    db.close();

    const upgraded = ConversationStore.open(file);
    expect(upgraded.read().conversations.one).toEqual(record("one"));
    const pinned = { ...record("one"), chat: { ...record("one").chat, pinned: true } };
    upgraded.transaction(() => upgraded.putConversation(pinned));
    upgraded.close();
    expect(meta(file)).toMatchObject({ store_version: "22", min_reader_version: "12" });

    const reopened = ConversationStore.open(file);
    expect(reopened.read().conversations.one).toEqual(pinned);
    reopened.close();
  });

  it("adds thinking levels to a version 8 store, and ignores one an older build leaves behind", async () => {
    const file = await databasePath();
    const store = ConversationStore.open(file);
    const own: WispRecord = { ...wispRecord("one"), modelOverride: { providerId: "anthropic", modelId: "claude" } };
    store.transaction(() =>
      store.replaceAll({ initialized: true, wisps: { one: own }, conversations: { one: record("one") } }),
    );
    store.close();
    // Recreate the layout version 8 wrote: no thinking level column.
    const db = new DatabaseSync(file);
    db.exec(`
      ALTER TABLE wisps DROP COLUMN model_thinking_level;
      UPDATE meta SET value = '8' WHERE key = 'store_version';
    `);
    db.close();

    const upgraded = ConversationStore.open(file);
    expect(upgraded.read().wisps.one).toEqual(own);
    const thinking: WispRecord = { ...own, modelOverride: { ...own.modelOverride!, thinkingLevel: "high" } };
    upgraded.transaction(() => upgraded.putWisp(thinking));
    upgraded.close();
    expect(meta(file)).toMatchObject({ store_version: "22", min_reader_version: "12" });

    const reopened = ConversationStore.open(file);
    expect(reopened.read().wisps.one).toEqual(thinking);
    reopened.close();

    // A version 8 build clearing the model leaves the level it does not know about.
    const older = new DatabaseSync(file);
    older.exec("UPDATE wisps SET model_provider_id = NULL, model_id = NULL");
    older.close();
    const cleared = ConversationStore.open(file);
    expect(cleared.read().wisps.one).toEqual({ ...own, modelOverride: null });
    cleared.close();
  });

  it("rebuilds a store of JSON records as columns", async () => {
    const file = await databasePath();
    const v4 = new DatabaseSync(file);
    v4.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE conversations (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, record TEXT NOT NULL) STRICT;
      CREATE TABLE wisps (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, record TEXT NOT NULL) STRICT;
      CREATE TABLE messages (
        seq INTEGER PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
        id TEXT NOT NULL, body TEXT NOT NULL, UNIQUE (conversation_id, id)) STRICT;
      INSERT INTO meta VALUES ('store_version', '4'), ('min_reader_version', '4'), ('initialized', '1');
    `);
    const one = wispRecord("one");
    const conversation = record("one");
    v4.prepare("INSERT INTO wisps (id, record) VALUES (?, ?)").run("one", JSON.stringify(one));
    for (const id of ["one", "dropped"]) {
      const { messages: _messages, ...chat } = { ...conversation.chat, id, wispId: id };
      v4.prepare("INSERT INTO conversations (id, record) VALUES (?, ?)").run(
        id,
        JSON.stringify({ ...conversation, chat }),
      );
      v4.prepare("INSERT INTO messages (conversation_id, id, body) VALUES (?, ?, ?)").run(
        id,
        "m0",
        JSON.stringify({ id: "m0", type: "incoming", text: "Kept", authorId: "one" }),
      );
    }
    v4.close();

    const store = ConversationStore.open(file);
    expect(store.hasJsonRecords()).toBe(true);
    expect(store.read().wisps).toEqual({ one });
    // The repository drops a record it cannot keep; its messages go with it.
    store.rebuild({ wisps: { one }, conversations: { one: conversation } }, { scheduled: [], queued: [] });

    expect(store.hasJsonRecords()).toBe(false);
    expect(store.read()).toEqual({ initialized: true, wisps: { one }, conversations: { one: conversation } });
    expect(store.readPage("one", { page: "latest" }).messages).toEqual([expect.objectContaining({ text: "Kept" })]);
    store.close();
    expect(meta(file)).toMatchObject({ store_version: "22", min_reader_version: "12" });
    const db = new DatabaseSync(file, { readOnly: true });
    expect(db.prepare("SELECT conversation_id, type, author_id FROM messages").all()).toEqual([
      { conversation_id: "one", type: "incoming", author_id: "one" },
    ]);
    db.close();
  });

  it("adds fallback choices to a version 10 store, and keeps the ones written since", async () => {
    const file = await databasePath();
    const store = ConversationStore.open(file);
    const own: WispRecord = { ...wispRecord("one"), modelOverride: { providerId: "anthropic", modelId: "claude" } };
    store.transaction(() =>
      store.replaceAll({ initialized: true, wisps: { one: own }, conversations: { one: record("one") } }),
    );
    store.close();
    // Recreate the layout version 10 wrote: no fallback columns.
    const db = new DatabaseSync(file);
    db.exec(`
      ALTER TABLE wisps DROP COLUMN fallback_mode;
      ALTER TABLE wisps DROP COLUMN fallback_provider_id;
      ALTER TABLE wisps DROP COLUMN fallback_model_id;
      UPDATE meta SET value = '10' WHERE key = 'store_version';
    `);
    db.close();

    const upgraded = ConversationStore.open(file);
    // A Wisp from before has no choice, so it follows its model.
    expect(upgraded.read().wisps.one).toEqual(own);
    const chosen: WispRecord = { ...own, fallback: { providerId: "openrouter", modelId: "backup" } };
    upgraded.transaction(() => upgraded.putWisp(chosen));
    upgraded.close();
    expect(meta(file)).toMatchObject({ store_version: "22", min_reader_version: "12" });

    const reopened = ConversationStore.open(file);
    expect(reopened.read().wisps.one).toEqual(chosen);
    reopened.transaction(() => reopened.putWisp({ ...chosen, fallback: "global" }));
    expect(reopened.read().wisps.one).toEqual({ ...chosen, fallback: "global" });
    reopened.transaction(() => reopened.putWisp(own));
    expect(reopened.read().wisps.one).toEqual(own);
    reopened.close();
  });

  it("runs a version 14 store's jobs without memory, and keeps the choice made since", async () => {
    const file = await databasePath();
    const store = ConversationStore.open(file);
    store.transaction(() =>
      store.replaceAll({ initialized: true, wisps: { one: wispRecord("one") }, conversations: { one: record("one") } }),
    );
    const job: Job = {
      id: "job-1",
      conversationId: "one",
      title: "Digest",
      instructions: "Summarize.",
      skills: [],
      tools: [],
      schedule: { kind: "daily", time: "09:00" },
      timeZone: "UTC",
      state: "",
      runCount: 0,
      consecutiveFailures: 0,
      createdAt: "2026-10-01T08:00:00.000Z",
      updatedAt: "2026-10-01T08:00:00.000Z",
    };
    store.transaction(() => store.putJob(job));
    store.close();
    // Recreate the layout version 14 wrote: no memory column on jobs, whose runs all read memory.
    const db = new DatabaseSync(file);
    db.exec(`
      ALTER TABLE jobs DROP COLUMN use_memory;
      UPDATE meta SET value = '14' WHERE key = 'store_version';
    `);
    db.close();

    const upgraded = ConversationStore.open(file);
    expect(upgraded.readJobs()).toEqual([job]);
    upgraded.transaction(() => upgraded.putJob({ ...job, useMemory: true }));
    upgraded.close();
    expect(meta(file)).toMatchObject({ store_version: "22", min_reader_version: "12" });

    // A version 14 build changes the job without naming the column.
    const older = new DatabaseSync(file);
    older.prepare("UPDATE jobs SET title = ? WHERE id = ?").run("Daily digest", "job-1");
    older.close();
    const reopened = ConversationStore.open(file);
    expect(reopened.readJobs()).toEqual([{ ...job, title: "Daily digest", useMemory: true }]);
    reopened.close();
  });

  it("adds the memory switch to a version 13 store, and older writers leave it alone", async () => {
    const file = await databasePath();
    const store = ConversationStore.open(file);
    const one = wispRecord("one");
    store.transaction(() =>
      store.replaceAll({ initialized: true, wisps: { one }, conversations: { one: record("one") } }),
    );
    store.close();
    // Recreate the layout version 13 wrote: no memory column.
    const db = new DatabaseSync(file);
    db.exec(`
      ALTER TABLE wisps DROP COLUMN memory_off;
      UPDATE meta SET value = '13' WHERE key = 'store_version';
    `);
    db.close();

    const upgraded = ConversationStore.open(file);
    // A Wisp from before keeps its memory.
    expect(upgraded.read().wisps.one).toEqual(one);
    const off: WispRecord = { ...one, wisp: { ...one.wisp, memoryOff: true } };
    upgraded.transaction(() => upgraded.putWisp(off));
    upgraded.close();
    expect(meta(file)).toMatchObject({ store_version: "22", min_reader_version: "12" });

    // A version 13 build renames the Wisp without naming the column.
    const older = new DatabaseSync(file);
    older.prepare("UPDATE wisps SET name = ? WHERE id = ?").run("Renamed", "one");
    older.close();
    const reopened = ConversationStore.open(file);
    expect(reopened.read().wisps.one?.wisp).toEqual({ ...off.wisp, name: "Renamed" });
    reopened.transaction(() => reopened.putWisp(one));
    expect(reopened.read().wisps.one).toEqual(one);
    reopened.close();
  });

  it("adds each Wisp's call voice to a version 19 store, and older writers leave it alone", async () => {
    const file = await databasePath();
    const store = ConversationStore.open(file);
    const one = wispRecord("one");
    store.transaction(() =>
      store.replaceAll({ initialized: true, wisps: { one }, conversations: { one: record("one") } }),
    );
    store.close();
    // Recreate the layout version 19 wrote: no call voice column.
    const db = new DatabaseSync(file);
    db.exec(`
      ALTER TABLE wisps DROP COLUMN call_voice;
      UPDATE meta SET value = '19' WHERE key = 'store_version';
    `);
    db.close();

    const upgraded = ConversationStore.open(file);
    // A Wisp from before speaks with the environment's voice.
    expect(upgraded.read().wisps.one).toEqual(one);
    const voiced: WispRecord = { ...one, wisp: { ...one.wisp, callVoice: "fakeVoiceGeorge" } };
    upgraded.transaction(() => upgraded.putWisp(voiced));
    upgraded.close();
    expect(meta(file)).toMatchObject({ store_version: "22", min_reader_version: "12" });

    // A version 19 build renames the Wisp without naming the column.
    const older = new DatabaseSync(file);
    older.prepare("UPDATE wisps SET name = ? WHERE id = ?").run("Renamed", "one");
    older.close();
    const reopened = ConversationStore.open(file);
    expect(reopened.read().wisps.one?.wisp).toEqual({ ...voiced.wisp, name: "Renamed" });
    reopened.transaction(() => reopened.putWisp(one));
    expect(reopened.read().wisps.one).toEqual(one);
    reopened.close();
  });

  it("adds dreaming to a version 20 store, and older writers leave it alone (SWE-154)", async () => {
    const file = await databasePath();
    const store = ConversationStore.open(file);
    const one = wispRecord("one");
    store.transaction(() =>
      store.replaceAll({ initialized: true, wisps: { one }, conversations: { one: record("one") } }),
    );
    store.close();
    // Recreate the layout version 20 wrote: no dreaming column or positions.
    const db = new DatabaseSync(file);
    db.exec(`
      ALTER TABLE wisps DROP COLUMN dreaming_off;
      DROP TABLE wisp_dreams;
      UPDATE meta SET value = '20' WHERE key = 'store_version';
    `);
    db.close();

    const upgraded = ConversationStore.open(file);
    // A Wisp from before dreams.
    expect(upgraded.read().wisps.one).toEqual(one);
    const off: WispRecord = { ...one, wisp: { ...one.wisp, dreamingOff: true } };
    upgraded.transaction(() => {
      upgraded.putWisp(off);
      upgraded.putDreamMarker("one", 7, "2026-12-19T00:00:00.000Z");
    });
    upgraded.close();
    expect(meta(file)).toMatchObject({ store_version: "22", min_reader_version: "12" });

    // A version 20 build renames the Wisp without naming the column.
    const older = new DatabaseSync(file);
    older.prepare("UPDATE wisps SET name = ? WHERE id = ?").run("Renamed", "one");
    older.close();
    const reopened = ConversationStore.open(file);
    expect(reopened.read().wisps.one?.wisp).toEqual({ ...off.wisp, name: "Renamed" });
    expect(reopened.getDreamMarker("one")).toBe(7);
    // The position goes with its Wisp.
    reopened.transaction(() => reopened.deleteWisp("one"));
    expect(reopened.getDreamMarker("one")).toBeUndefined();
    reopened.close();
  });

  it("names a version 11 store's job run files under the new session folder, and refuses older readers", async () => {
    const file = await databasePath();
    const store = ConversationStore.open(file);
    store.transaction(() =>
      store.replaceAll({ initialized: true, wisps: { one: wispRecord("one") }, conversations: { one: record("one") } }),
    );
    const job: Job = {
      id: "job-1",
      conversationId: "one",
      title: "Digest",
      instructions: "Summarize.",
      skills: [],
      tools: [],
      schedule: { kind: "once", at: "2026-10-01T09:00:00.000Z" },
      timeZone: "UTC",
      state: "",
      runCount: 0,
      consecutiveFailures: 0,
      createdAt: "2026-10-01T08:00:00.000Z",
      updatedAt: "2026-10-01T08:00:00.000Z",
    };
    const run = (id: string, sessionFile?: string): JobRun => ({
      id,
      jobId: job.id,
      conversationId: "one",
      trigger: "schedule",
      scheduledAt: job.createdAt,
      startedAt: job.createdAt,
      ...(sessionFile ? { sessionFile } : {}),
    });
    store.transaction(() => {
      store.putJob(job);
      store.putJobRun(run("old", "/data/pi-sessions/session-1/jobs/job-1/old.jsonl"), 10);
      store.putJobRun(run("windows", "C:\\data\\pi-sessions\\session-1\\jobs\\job-1\\windows.jsonl"), 10);
      store.putJobRun(run("none"), 10);
    });
    store.close();
    // The version 11 build named the folder after Pi and did not raise the reader marker.
    const db = new DatabaseSync(file);
    db.exec(
      "UPDATE meta SET value = '11' WHERE key = 'store_version'; UPDATE meta SET value = '6' WHERE key = 'min_reader_version';",
    );
    db.close();

    const upgraded = ConversationStore.open(file);
    const files = Object.fromEntries(
      (upgraded.readJobRuns(job.id, 10) as JobRun[]).map(({ id, sessionFile }) => [id, sessionFile]),
    );
    upgraded.close();
    expect(files).toEqual({
      old: "/data/wisp-sessions/session-1/jobs/job-1/old.jsonl",
      windows: "C:\\data\\wisp-sessions\\session-1\\jobs\\job-1\\windows.jsonl",
      none: undefined,
    });
    expect(meta(file)).toMatchObject({ store_version: "22", min_reader_version: "12" });
    expect(meta(`${file}.v11.backup`)).toMatchObject({ store_version: "11" });
    // A reader that predates the new names must not open it and find no sessions.
    const older = new DatabaseSync(file);
    older.exec("UPDATE meta SET value = '23' WHERE key IN ('store_version', 'min_reader_version')");
    older.close();
    expect(() => ConversationStore.open(file)).toThrow("saved by a newer version of Wisp Bot");
  });

  it("names the authors of a version 12 store's replies whose Wisps still exist", async () => {
    const file = await databasePath();
    const store = ConversationStore.open(file);
    store.transaction(() => {
      store.replaceAll({ initialized: true, wisps: { one: wispRecord("one") }, conversations: { one: record("one") } });
      store.putMessages("one", [
        { id: "1", type: "incoming", text: "Mine.", authorId: "one" },
        { id: "2", type: "incoming", text: "Long gone.", authorId: "gone" },
        { id: "3", type: "incoming", text: "Named.", authorId: "one", authorName: "Earlier" },
        { id: "4", type: "outgoing", text: "Hi." },
      ]);
    });
    store.close();
    const db = new DatabaseSync(file);
    db.exec("UPDATE meta SET value = '12' WHERE key = 'store_version'");
    db.close();

    const upgraded = ConversationStore.open(file);
    const { messages } = upgraded.readPage("one", { page: "latest" });
    upgraded.close();
    expect(messages).toEqual([
      { id: "1", type: "incoming", text: "Mine.", authorId: "one", authorName: "one" },
      { id: "2", type: "incoming", text: "Long gone.", authorId: "gone" },
      { id: "3", type: "incoming", text: "Named.", authorId: "one", authorName: "Earlier" },
      { id: "4", type: "outgoing", text: "Hi." },
    ]);
    expect(meta(file)).toMatchObject({ store_version: "22", min_reader_version: "12" });
  });

  it("finishes naming job run files that an interrupted upgrade left under the old folder", async () => {
    const file = await databasePath();
    const store = ConversationStore.open(file);
    store.transaction(() =>
      store.replaceAll({ initialized: true, wisps: { one: wispRecord("one") }, conversations: { one: record("one") } }),
    );
    store.close();
    const db = new DatabaseSync(file);
    db.exec(`
      INSERT INTO jobs (id, conversation_id, title, instructions, skills, tools, schedule, time_zone, state, run_count,
        consecutive_failures, created_at, updated_at)
      VALUES ('job-1', 'one', 'Digest', 'Summarize.', '[]', '[]', '{"kind":"once","at":"2026-10-01T09:00:00.000Z"}',
        'UTC', '', 0, 0, '2026-10-01T08:00:00.000Z', '2026-10-01T08:00:00.000Z');
      INSERT INTO job_runs (id, job_id, conversation_id, trigger, scheduled_at, started_at, session_file)
      VALUES ('run-1', 'job-1', 'one', 'schedule', '2026-10-01T09:00:00.000Z', '2026-10-01T09:00:00.000Z',
        '/data/pi-sessions/session-1/jobs/job-1/run-1.jsonl');
    `);
    db.close();

    const reopened = ConversationStore.open(file);
    expect((reopened.readJobRuns("job-1", 10) as JobRun[])[0]?.sessionFile).toBe(
      "/data/wisp-sessions/session-1/jobs/job-1/run-1.jsonl",
    );
    reopened.close();
  });

  it("backs up a store before upgrading it, keeping the newest few backups", async () => {
    const file = await databasePath();
    const created = ConversationStore.open(file);
    created.transaction(() => created.setInitialized(true));
    created.close();
    const directory = path.dirname(file);
    const backups = async () => (await readdir(directory)).filter((name) => name.endsWith(".backup")).sort();
    // A store this build created, or already upgraded, needs no backup.
    ConversationStore.open(file).close();
    expect(await backups()).toEqual([]);

    for (const version of [1, 2, 3]) await writeFile(`${file}.v${version}.backup`, "");
    const db = new DatabaseSync(file);
    db.exec("UPDATE meta SET value = '9' WHERE key = 'store_version'");
    db.close();
    const upgraded = ConversationStore.open(file);
    upgraded.transaction(() => upgraded.setInitialized(true));
    upgraded.close();

    expect(await backups()).toEqual([
      "conversations.sqlite.v2.backup",
      "conversations.sqlite.v3.backup",
      "conversations.sqlite.v9.backup",
    ]);
    expect(meta(`${file}.v9.backup`)).toMatchObject({ store_version: "9", initialized: "1" });
    expect(meta(file)).toMatchObject({ store_version: "22" });
  });
});
