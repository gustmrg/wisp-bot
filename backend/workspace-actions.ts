import type { ModelSelection } from "../shared/contracts.js";
import {
  isStepsMessage,
  type Chat,
  type ChatChanges,
  type ChatId,
  type ChatSummary,
  type Message,
  type Wisp,
  type WispChanges,
  type WispId,
} from "../shared/conversations.js";
import type { WispFallback } from "./ai-settings-store.js";
import { applyWispChanges, normalizeChatSummary, normalizeMessage } from "./conversation-normalizer.js";

export interface WispRecord {
  wisp: Wisp;
  /**
   * Names the Wisp's own directory (skills, saved memory, agent settings) and
   * keys its integration grants. It is not the Wisp's ID, so a deleted Wisp's
   * archived files never collide with a new Wisp that reuses the ID.
   */
  storageId: string;
  /** The Wisp's own model and fallback, from before **AI Model** set them; starting the backend moves them there. */
  modelOverride: ModelSelection | null;
  fallback?: WispFallback;
  createdAt: string;
  updatedAt: string;
}

/** A Wisp's agent session in one conversation. */
export interface ParticipantSession {
  /** Names the session's directory. */
  sessionId: string;
  piSessionId: string | null;
  piSessionFile: string | null;
}

export interface ConversationRecord {
  /** The conversation without its transcript, which is read from the database a page at a time. */
  chat: ChatSummary;
  /** Names the conversation's managed workspace directory, shared by the Wisps in it. */
  storageId: string;
  /** Optional external directory on the server bound as this conversation's workspace. */
  projectDirectory?: string | null;
  /** The agent session of each Wisp in this conversation that has one. */
  sessions: Readonly<Record<WispId, ParticipantSession>>;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceRecords {
  wisps: Readonly<Record<WispId, WispRecord>>;
  conversations: Readonly<Record<ChatId, ConversationRecord>>;
}

export type WorkspaceAction =
  | { type: "create-wisp"; wisp: WispRecord; conversation: ConversationRecord }
  | { type: "update-wisp"; wispId: WispId; changes: WispChanges; updatedAt: string }
  | { type: "delete-wisp"; wispId: WispId; updatedAt: string }
  | { type: "create"; record: ConversationRecord }
  | { type: "update"; conversationId: string; changes: ChatChanges; updatedAt: string }
  | {
      type: "replace-circle-members";
      conversationId: string;
      memberIds: ReadonlyArray<string>;
      /** Sessions for the Wisps joining; those leaving lose theirs. */
      newSessions?: Readonly<Record<WispId, ParticipantSession>>;
      updatedAt: string;
    }
  | { type: "delete"; conversationId: string; updatedAt: string }
  | { type: "mark-read"; conversationId: string; updatedAt: string }
  | { type: "mark-unread"; conversationId: string; updatedAt: string }
  | {
      type: "append-message";
      conversationId: string;
      message: Message & { id: string };
      /** The stored message this one replaces, if any. */
      earlier: Message | undefined;
      updatedAt: string;
    }
  | {
      type: "answer-prompt";
      conversationId: string;
      /** The stored message being answered, if there is one. */
      prompt: Message | undefined;
      answer: string;
      updatedAt: string;
    };

export type WorkspaceActionStatus =
  | "applied"
  | "unchanged"
  | "not_found"
  | "already_exists"
  | "kind_mismatch"
  | "invalid_member"
  | "prompt_not_found";

export interface WorkspaceActionResult {
  records: WorkspaceRecords;
  status: WorkspaceActionStatus;
  /** What a delete removed: the conversation, and for a Wisp also the Wisp. */
  deleted?: { conversation: ConversationRecord; wisp?: WispRecord };
  /** The message an append or an answer wrote, as it is stored. */
  message?: Message;
}

/** The chat's last activity: its newest timestamped message, else what it already had. */
export function lastActivityOf(chat: Pick<Chat, "messages" | "lastActivityAt">): string | undefined {
  for (let index = chat.messages.length - 1; index >= 0; index -= 1) {
    const createdAt = chat.messages[index]?.createdAt;
    if (createdAt) return createdAt;
  }
  return chat.lastActivityAt;
}

/**
 * A new chat as the backend keeps it: without its messages, and with its last
 * activity derived from them, replacing any value it arrived with.
 */
export function summaryWithLastActivity(chat: Chat): ChatSummary {
  const { lastActivityAt: _ignored, messages, ...rest } = chat;
  const lastActivityAt = lastActivityOf({ messages });
  return lastActivityAt ? { ...rest, lastActivityAt } : rest;
}

// Later of two ISO times. Writes can arrive out of order (a delivery status
// update after a newer message), so activity never moves backwards.
function laterOf(current: string | undefined, candidate: string): string {
  return current && Date.parse(current) >= Date.parse(candidate) ? current : candidate;
}

// A finished reply (or one that failed) and a question from a Wisp are news
// for the person; their own messages, notices, replies they stopped, and the
// steps a reply took are not.
function marksUnread(message: Message): boolean {
  if (message.type === "prompt") return true;
  return (
    message.type === "incoming" &&
    message.status !== "streaming" &&
    message.status !== "cancelled" &&
    !isStepsMessage(message)
  );
}

/** A Wisp's own conversation does not show where its context changed, so neither does its preview. */
function hiddenIn(chat: Pick<ChatSummary, "kind">, message: Message): boolean {
  return chat.kind === "wisp" && message.type === "time" && Boolean(message.id?.startsWith("context:"));
}

/** What a conversation's preview shows for a message: a reply that failed before writing anything shows why. */
function previewOf(message: Message, current: string): string {
  if (!("text" in message) || isStepsMessage(message)) return current;
  if (!message.text && message.type === "incoming" && message.error) return message.error.message;
  return message.text;
}

export function applyWorkspaceAction(records: WorkspaceRecords, action: WorkspaceAction): WorkspaceActionResult {
  switch (action.type) {
    case "create-wisp": {
      const id = action.wisp.wisp.id;
      if (records.wisps[id] || records.conversations[id]) return { records, status: "already_exists" };
      return {
        records: {
          wisps: { ...records.wisps, [id]: action.wisp },
          conversations: { ...records.conversations, [id]: action.conversation },
        },
        status: "applied",
      };
    }
    case "update-wisp": {
      const record = records.wisps[action.wispId];
      if (!record) return { records, status: "not_found" };
      return {
        records: {
          ...records,
          wisps: {
            ...records.wisps,
            [action.wispId]: {
              ...record,
              wisp: applyWispChanges(record.wisp, action.changes),
              updatedAt: action.updatedAt,
            },
          },
        },
        status: "applied",
      };
    }
    case "delete-wisp": {
      const wisp = records.wisps[action.wispId];
      const conversation = records.conversations[action.wispId];
      if (!wisp || !conversation) return { records, status: "not_found" };
      const { [action.wispId]: _wisp, ...wisps } = records.wisps;
      const conversations: Record<ChatId, ConversationRecord> = {};
      for (const [id, record] of Object.entries(records.conversations)) {
        if (id === action.wispId) continue;
        conversations[id] = withoutMember(record, action.wispId, action.updatedAt);
      }
      return { records: { wisps, conversations }, status: "applied", deleted: { conversation, wisp } };
    }
    case "create": {
      const id = action.record.chat.id;
      if (records.conversations[id] || records.wisps[id]) return { records, status: "already_exists" };
      return withConversation(records, id, action.record);
    }
    case "update": {
      const record = records.conversations[action.conversationId];
      if (!record) return { records, status: "not_found" };
      const { kind, ...fields } = action.changes;
      if (record.chat.kind !== kind) return { records, status: "kind_mismatch" };
      const chat = normalizeChatSummary({ ...record.chat, ...fields });
      return withConversation(records, action.conversationId, { ...record, chat, updatedAt: action.updatedAt });
    }
    case "replace-circle-members": {
      const record = records.conversations[action.conversationId];
      if (!record) return { records, status: "not_found" };
      if (record.chat.kind !== "circle") return { records, status: "kind_mismatch" };
      const memberIds = [...new Set(action.memberIds)];
      if (memberIds.some((memberId) => !records.wisps[memberId])) return { records, status: "invalid_member" };
      const sessions = Object.fromEntries(
        memberIds.flatMap((memberId) => {
          const session = record.sessions[memberId] ?? action.newSessions?.[memberId];
          return session ? [[memberId, session]] : [];
        }),
      );
      return withConversation(records, action.conversationId, {
        ...record,
        chat: { ...record.chat, memberIds },
        sessions,
        updatedAt: action.updatedAt,
      });
    }
    case "delete": {
      const conversation = records.conversations[action.conversationId];
      if (!conversation) return { records, status: "not_found" };
      // A Wisp's own conversation goes only with the Wisp.
      if (conversation.chat.kind !== "circle") return { records, status: "kind_mismatch" };
      const { [action.conversationId]: _deleted, ...conversations } = records.conversations;
      return { records: { ...records, conversations }, status: "applied", deleted: { conversation } };
    }
    case "mark-read": {
      const record = records.conversations[action.conversationId];
      if (!record) return { records, status: "not_found" };
      if (!record.chat.unread && !record.chat.unreadCount) return { records, status: "unchanged" };
      return withConversation(records, action.conversationId, {
        ...record,
        chat: { ...record.chat, unread: false, unreadCount: 0 },
        updatedAt: action.updatedAt,
      });
    }
    case "mark-unread": {
      const record = records.conversations[action.conversationId];
      if (!record) return { records, status: "not_found" };
      if (record.chat.unread) return { records, status: "unchanged" };
      // Like an unread reply, so a count shows one.
      return withConversation(records, action.conversationId, {
        ...record,
        chat: { ...record.chat, unread: true, unreadCount: 1 },
        updatedAt: action.updatedAt,
      });
    }
    case "append-message": {
      const record = records.conversations[action.conversationId];
      if (!record) return { records, status: "not_found" };
      const { chat } = record;
      // Stored messages were normalized when they were written, so only this one is validated.
      const message = normalizeMessage(action.message);
      // A message counts once: saving it again, say with its usage, adds nothing.
      const counts = marksUnread(message) && !(action.earlier && marksUnread(action.earlier));
      const unreadCount = (record.chat.unreadCount ?? (record.chat.unread ? 1 : 0)) + 1;
      return {
        ...withConversation(records, action.conversationId, {
          ...record,
          chat: {
            ...chat,
            preview: hiddenIn(chat, message) ? chat.preview : previewOf(message, chat.preview),
            ...(counts ? { unread: true, unreadCount } : {}),
            lastActivityAt: laterOf(chat.lastActivityAt, message.createdAt ?? action.updatedAt),
          },
          updatedAt: action.updatedAt,
        }),
        message,
      };
    }
    case "answer-prompt": {
      const record = records.conversations[action.conversationId];
      if (!record) return { records, status: "not_found" };
      if (action.prompt?.type !== "prompt") return { records, status: "prompt_not_found" };
      return {
        ...withConversation(records, action.conversationId, { ...record, updatedAt: action.updatedAt }),
        message: { ...action.prompt, answer: action.answer },
      };
    }
    default:
      return assertNever(action);
  }
}

function withoutMember(record: ConversationRecord, wispId: WispId, updatedAt: string): ConversationRecord {
  if (record.chat.kind !== "circle" || !record.chat.memberIds.includes(wispId)) return record;
  const { [wispId]: _session, ...sessions } = record.sessions;
  return {
    ...record,
    chat: { ...record.chat, memberIds: record.chat.memberIds.filter((memberId) => memberId !== wispId) },
    sessions,
    updatedAt,
  };
}

function withConversation(
  records: WorkspaceRecords,
  conversationId: string,
  record: ConversationRecord,
): WorkspaceActionResult {
  return {
    records: { ...records, conversations: { ...records.conversations, [conversationId]: record } },
    status: "applied",
  };
}

function assertNever(value: never): never {
  throw new Error(`Unsupported workspace action: ${JSON.stringify(value)}`);
}
