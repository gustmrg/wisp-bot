import { describe, expect, it } from "vitest";

import type { ChatSummary, CircleSummary, Message, WispSummary } from "../shared/conversations.js";
import {
  applyWorkspaceAction,
  type ConversationRecord,
  type WispRecord,
  type WorkspaceRecords,
} from "../backend/workspace-actions.js";
import { DEFAULT_WISP_APPEARANCE } from "../shared/wisp-appearance.js";

function wispRecord(id: string): WispRecord {
  return {
    wisp: { id, name: "Same display name", role: "Test", soul: "Test", appearance: DEFAULT_WISP_APPEARANCE },
    storageId: `storage-${id}`,
    modelOverride: null,
    createdAt: "created",
    updatedAt: "before",
  };
}

function wispChat(id: string, overrides: Partial<WispSummary> = {}): WispSummary {
  return { id, kind: "wisp", wispId: id, notifyOnUpdatesEnabled: true, preview: "Ready", ...overrides };
}

function circle(id: string, memberIds: string[]): CircleSummary {
  return {
    id,
    kind: "circle",
    name: id,
    label: "Circle",
    description: "Test",
    memberIds,
    notifyOnUpdatesEnabled: true,
    preview: "Ready",
  };
}

function record(chat: ChatSummary): ConversationRecord {
  return {
    chat,
    storageId: `workspace-${chat.id}`,
    sessions:
      chat.kind === "wisp"
        ? { [chat.wispId]: { sessionId: `session-${chat.id}`, piSessionId: null, piSessionFile: null } }
        : {},
    createdAt: "created",
    updatedAt: "before",
  };
}

/** Wisps with their own conversations, and the given circles. */
function graph(wispIds: string[], circles: CircleSummary[] = []): WorkspaceRecords {
  return {
    wisps: Object.fromEntries(wispIds.map((id) => [id, wispRecord(id)])),
    conversations: Object.fromEntries([
      ...wispIds.map((id) => [id, record(wispChat(id))] as const),
      ...circles.map((chat) => [chat.id, record(chat)] as const),
    ]),
  };
}

describe("workspace actions", () => {
  it("creates a Wisp with its own conversation without mutating the prior graph", () => {
    const before = graph(["first"]);
    const created = applyWorkspaceAction(before, {
      type: "create-wisp",
      wisp: wispRecord("second"),
      conversation: record(wispChat("second")),
    });
    expect(created.status).toBe("applied");
    expect(created.records.wisps.second?.wisp.id).toBe("second");
    expect(created.records.conversations.second?.chat).toMatchObject({ kind: "wisp", wispId: "second" });
    expect(before.wisps).not.toHaveProperty("second");
    expect(before.conversations).not.toHaveProperty("second");
  });

  it("updates the Wisp itself and clears an optional field set to undefined", () => {
    const records = graph(["first"]);
    const colored = applyWorkspaceAction(records, {
      type: "update-wisp",
      wispId: "first",
      changes: { name: "Renamed", soul: "# Identity\nCareful", color: "#fff" },
      updatedAt: "after",
    });
    expect(colored.records.wisps.first).toMatchObject({
      wisp: { name: "Renamed", soul: "# Identity\nCareful", color: "#fff" },
      updatedAt: "after",
    });
    expect(colored.records.conversations).toBe(records.conversations);
    const cleared = applyWorkspaceAction(colored.records, {
      type: "update-wisp",
      wispId: "first",
      changes: { color: undefined },
      updatedAt: "later",
    });
    expect(cleared.records.wisps.first?.wisp).not.toHaveProperty("color");
    expect(
      applyWorkspaceAction(records, { type: "update-wisp", wispId: "missing", changes: {}, updatedAt: "x" }).status,
    ).toBe("not_found");
  });

  it("rejects duplicate creation and cross-kind updates", () => {
    const records = graph(["first"]);
    expect(
      applyWorkspaceAction(records, {
        type: "create-wisp",
        wisp: wispRecord("first"),
        conversation: record(wispChat("first")),
      }).status,
    ).toBe("already_exists");
    expect(applyWorkspaceAction(records, { type: "create", record: record(circle("first", [])) }).status).toBe(
      "already_exists",
    );
    expect(
      applyWorkspaceAction(records, {
        type: "update",
        conversationId: "first",
        changes: { kind: "circle", memberIds: [] },
        updatedAt: "after",
      }).status,
    ).toBe("kind_mismatch");
  });

  it("deletes a Wisp with its conversation and prunes every duplicate reference without changing order", () => {
    const records = graph(["first", "second"], [circle("crew", ["second", "first", "first", "second"])]);
    const result = applyWorkspaceAction(records, { type: "delete-wisp", wispId: "first", updatedAt: "after" });
    expect(result.status).toBe("applied");
    expect(result.records.wisps).not.toHaveProperty("first");
    expect(result.records.conversations).not.toHaveProperty("first");
    expect(result.deleted).toEqual({ wisp: records.wisps.first, conversation: records.conversations.first });
    expect(result.records.conversations.crew?.chat).toMatchObject({ memberIds: ["second", "second"] });
    expect(records.conversations.crew?.chat).toMatchObject({ memberIds: ["second", "first", "first", "second"] });
  });

  it("deletes a Wisp's conversation only with the Wisp", () => {
    const records = graph(["first"]);
    expect(applyWorkspaceAction(records, { type: "delete", conversationId: "first", updatedAt: "after" }).status).toBe(
      "kind_mismatch",
    );
  });

  it("replaces circle membership atomically, deduplicates IDs, and preserves selected order", () => {
    const records = graph(["first", "second"], [circle("crew", ["first"])]);
    const result = applyWorkspaceAction(records, {
      type: "replace-circle-members",
      conversationId: "crew",
      memberIds: ["second", "first", "second"],
      updatedAt: "after",
    });

    expect(result.status).toBe("applied");
    expect(result.records.conversations.crew?.chat).toMatchObject({ memberIds: ["second", "first"] });
    expect(records.conversations.crew?.chat).toMatchObject({ memberIds: ["first"] });
  });

  it("rejects missing, circle, and non-circle membership targets", () => {
    const records = graph(["first"], [circle("crew", [])]);
    for (const memberIds of [["missing"], ["crew"]]) {
      const result = applyWorkspaceAction(records, {
        type: "replace-circle-members",
        conversationId: "crew",
        memberIds,
        updatedAt: "after",
      });
      expect(result).toEqual({ records, status: "invalid_member" });
    }
    expect(
      applyWorkspaceAction(records, {
        type: "replace-circle-members",
        conversationId: "first",
        memberIds: [],
        updatedAt: "after",
      }).status,
    ).toBe("kind_mismatch");
  });

  it("deletes circles and supports an empty result", () => {
    const onlyCircle = graph([], [circle("crew", [])]);
    const result = applyWorkspaceAction(onlyCircle, {
      type: "delete",
      conversationId: "crew",
      updatedAt: "after",
    });
    expect(result.status).toBe("applied");
    expect(result.records).toEqual({ wisps: {}, conversations: {} });
  });

  it("marks unread records and leaves already-read or missing targets unchanged", () => {
    const records: WorkspaceRecords = {
      ...graph(["first"]),
      conversations: { first: record(wispChat("first", { unread: true })) },
    };
    const marked = applyWorkspaceAction(records, {
      type: "mark-read",
      conversationId: "first",
      updatedAt: "after",
    });
    expect(marked.records.conversations.first?.chat.unread).toBe(false);
    expect(
      applyWorkspaceAction(marked.records, {
        type: "mark-read",
        conversationId: "first",
        updatedAt: "later",
      }).status,
    ).toBe("unchanged");
    expect(
      applyWorkspaceAction(records, { type: "mark-read", conversationId: "missing", updatedAt: "after" }).status,
    ).toBe("not_found");
  });

  it("marks a read conversation unread, and leaves an unread or missing one unchanged", () => {
    const records = graph(["first"]);
    const marked = applyWorkspaceAction(records, {
      type: "mark-unread",
      conversationId: "first",
      updatedAt: "after",
    });
    expect(marked.status).toBe("applied");
    expect(marked.records.conversations.first?.chat).toMatchObject({ unread: true, unreadCount: 1 });
    expect(
      applyWorkspaceAction(marked.records, { type: "mark-unread", conversationId: "first", updatedAt: "later" }).status,
    ).toBe("unchanged");
    expect(
      applyWorkspaceAction(records, { type: "mark-unread", conversationId: "missing", updatedAt: "after" }).status,
    ).toBe("not_found");
  });

  it("pins and unpins a conversation through its shared fields", () => {
    const records = graph(["first"]);
    const pinned = applyWorkspaceAction(records, {
      type: "update",
      conversationId: "first",
      changes: { kind: "wisp", pinned: true },
      updatedAt: "after",
    });
    expect(pinned.records.conversations.first?.chat.pinned).toBe(true);
    const unpinned = applyWorkspaceAction(pinned.records, {
      type: "update",
      conversationId: "first",
      changes: { kind: "wisp", pinned: false },
      updatedAt: "later",
    });
    expect(unpinned.records.conversations.first?.chat).not.toHaveProperty("pinned");
  });

  it("marks a conversation unread when a Wisp's reply or question arrives, not for the person's own messages", () => {
    const records = graph(["first"]);
    const append = (message: Message & { id: string }) =>
      applyWorkspaceAction(records, {
        type: "append-message",
        conversationId: "first",
        message,
        earlier: undefined,
        updatedAt: "after",
      }).records.conversations.first?.chat.unread;

    expect(append({ id: "reply", type: "incoming", text: "Done", status: "complete" })).toBe(true);
    expect(append({ id: "failed", type: "incoming", text: "Rate limited", status: "failed" })).toBe(true);
    expect(append({ id: "question", type: "prompt", question: "Continue?", options: [] })).toBe(true);
    expect(append({ id: "sent", type: "outgoing", text: "Hi", status: "complete" })).toBeUndefined();
    expect(append({ id: "stopped", type: "incoming", text: "Partial", status: "cancelled" })).toBeUndefined();
    expect(append({ id: "notice", type: "time", text: "New topic · History preserved" })).toBeUndefined();
  });

  it("counts each reply and question once, and clears the count when read", () => {
    let records = graph(["first"]);
    // What the repository reads from the database: the stored message an append replaces.
    const stored = new Map<string, Message>();
    const append = (message: Message & { id: string }) => {
      const result = applyWorkspaceAction(records, {
        type: "append-message",
        conversationId: "first",
        message,
        earlier: stored.get(message.id),
        updatedAt: "after",
      });
      records = result.records;
      stored.set(message.id, result.message!);
      return records.conversations.first?.chat;
    };

    append({ id: "one", type: "incoming", text: "Wor", status: "streaming" });
    expect(append({ id: "one", type: "incoming", text: "Working", status: "complete" })).toMatchObject({
      unread: true,
      unreadCount: 1,
    });
    // Saving the finished reply again does not count it twice.
    expect(append({ id: "one", type: "incoming", text: "Working", status: "complete" })?.unreadCount).toBe(1);
    append({ id: "sent", type: "outgoing", text: "And?", status: "complete" });
    append({ id: "two", type: "incoming", text: "Failed", status: "failed" });
    expect(append({ id: "three", type: "prompt", question: "Continue?", options: [] })?.unreadCount).toBe(3);

    records = applyWorkspaceAction(records, { type: "mark-read", conversationId: "first", updatedAt: "later" }).records;
    expect(records.conversations.first?.chat).toMatchObject({ unread: false, unreadCount: 0 });
    expect(append({ id: "four", type: "incoming", text: "More", status: "complete" })?.unreadCount).toBe(1);
  });

  it("starts counting from one for a conversation marked unread before counts existed", () => {
    const records: WorkspaceRecords = {
      ...graph(["first"]),
      conversations: { first: record(wispChat("first", { unread: true })) },
    };
    const appended = applyWorkspaceAction(records, {
      type: "append-message",
      conversationId: "first",
      message: { id: "reply", type: "incoming", text: "Done", status: "complete" },
      earlier: undefined,
      updatedAt: "after",
    });
    expect(appended.records.conversations.first?.chat.unreadCount).toBe(2);
  });

  it("returns the message an append stores and treats a missing target as a no-op", () => {
    const records = graph(["first"]);
    const appended = applyWorkspaceAction(records, {
      type: "append-message",
      conversationId: "first",
      message: { id: "message-1", type: "incoming", text: "Hello", authorId: "first" },
      earlier: undefined,
      updatedAt: "after",
    });
    expect(appended.message).toEqual({
      id: "message-1",
      type: "incoming",
      text: "Hello",
      authorId: "first",
      status: "complete",
    });
    // The conversation keeps a summary: its preview and last activity, never the messages.
    expect(appended.records.conversations.first?.chat).toMatchObject({ preview: "Hello", lastActivityAt: "after" });
    expect(appended.records.conversations.first?.chat).not.toHaveProperty("messages");
    // A Wisp's conversation does not show where its context changed.
    const renewed = applyWorkspaceAction(appended.records, {
      type: "append-message",
      conversationId: "first",
      message: { id: "context:2026-12-01T22:00:00.000Z", type: "time", text: "New topic · History preserved" },
      earlier: undefined,
      updatedAt: "after",
    });
    expect(renewed.records.conversations.first?.chat.preview).toBe("Hello");
    const missing = applyWorkspaceAction(records, {
      type: "append-message",
      conversationId: "missing",
      message: { id: "message-1", type: "incoming", text: "Ignored" },
      earlier: undefined,
      updatedAt: "after",
    });
    expect(missing).toEqual({ records, status: "not_found" });
  });

  it("answers an existing prompt and reports a missing prompt", () => {
    const records = graph(["first"]);
    const answered = applyWorkspaceAction(records, {
      type: "answer-prompt",
      conversationId: "first",
      prompt: { id: "prompt-1", type: "prompt", question: "Continue?", options: [] },
      answer: "yes",
      updatedAt: "after",
    });
    expect(answered.message).toMatchObject({ id: "prompt-1", answer: "yes" });
    expect(answered.records.conversations.first?.updatedAt).toBe("after");
    // No such message, or one that is not a question.
    for (const prompt of [undefined, { id: "reply", type: "incoming", text: "Done" } as const]) {
      expect(
        applyWorkspaceAction(records, {
          type: "answer-prompt",
          conversationId: "first",
          prompt,
          answer: "yes",
          updatedAt: "after",
        }).status,
      ).toBe("prompt_not_found");
    }
  });

  it("does not link a replacement Wisp with the same display name to an old circle", () => {
    const initial = graph(["opaque-old"], [circle("crew", ["opaque-old"])]);
    const deleted = applyWorkspaceAction(initial, {
      type: "delete-wisp",
      wispId: "opaque-old",
      updatedAt: "after-delete",
    });
    const recreated = applyWorkspaceAction(deleted.records, {
      type: "create-wisp",
      wisp: wispRecord("opaque-new"),
      conversation: record(wispChat("opaque-new")),
    });
    expect(recreated.records.wisps["opaque-new"]?.wisp.name).toBe(initial.wisps["opaque-old"]?.wisp.name);
    expect(recreated.records.conversations.crew?.chat).toMatchObject({ memberIds: [] });
  });
});
