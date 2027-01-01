import type { ModelSelection, TurnItem } from "./contracts.js";
import type { ToolApprovalRequest } from "./tool-policy.js";
import type { WispAppearance } from "./wisp-appearance.js";

export type ChatId = string;
export type WispId = string;

export const WISP_NAME_MAX_LENGTH = 64;
export const WISP_ROLE_MAX_LENGTH = 40;
export const WISP_SOUL_MAX_LENGTH = 10_000;

/**
 * A Wisp: who it is, independent of the conversations it takes part in. The
 * same Wisp talks with the person in its own conversation and can join
 * circles with other Wisps.
 */
export interface Wisp {
  id: WispId;
  name: string;
  /** A short role or profession shown under the name, such as "Research". */
  role: string;
  /** Markdown that defines the Wisp's identity, personality, and behavior. */
  soul: string;
  /** How the Wisp is drawn. */
  appearance: WispAppearance;
  /** One of `WISP_COLORS`; without one, the color is derived from the name. */
  color?: string;
  /**
   * Set when the Wisp runs without memory: it neither reads nor saves any, and
   * its saved entries are kept for when memory is turned back on.
   */
  memoryOff?: boolean;
  /** The ElevenLabs voice its calls speak with; absent, the environment's call voice. */
  callVoice?: string;
  /**
   * Set when the Wisp does not review its recent conversation while idle to
   * update its memory. Dreaming is on unless this is set.
   */
  dreamingOff?: boolean;
}

export type WispCollection = Record<WispId, Wisp>;

export type NewWisp = Omit<Wisp, "id">;
/** Fields to change; `color` set to undefined, or `callVoice` set to null, is cleared. */
export type WispChanges = Partial<Omit<NewWisp, "callVoice">> & { callVoice?: string | null };

export type MessageStatus = "queued" | "streaming" | "complete" | "failed" | "cancelled";

interface MessageMetadata {
  id?: string;
  status?: MessageStatus;
  retryable?: boolean;
  createdAt?: string;
}

export interface ChatBase {
  id: ChatId;
  notifyOnUpdatesEnabled: boolean;
  preview: string;
  messages: ReadonlyArray<Message>;
  /** Whether any messages are unread. */
  unread?: boolean;
  /** Replies and questions from Wisps since the person last read the conversation. */
  unreadCount?: number;
  /** Pinned conversations come first in the list, on every device. */
  pinned?: boolean;
  /** Time of the newest message (ISO 8601), maintained by the backend. */
  lastActivityAt?: string;
  /** When the conversation was created (ISO 8601), set by the backend; a Wisp's own one, with the Wisp. */
  createdAt?: string;
  /** Whether background tasks run or wait here; set by the backend as it sends the conversation, never stored. */
  hasTasks?: boolean;
}

/** The conversation between the person and one Wisp. It shares the Wisp's ID. */
export interface WispChat extends ChatBase {
  kind: "wisp";
  wispId: WispId;
}

/** Who answers a circle's message that mentions no one: its lead, or the member the decision model chooses. */
export type CircleResponder = "lead" | "auto";

/** A conversation between the person and several Wisps. */
export interface CircleChat extends ChatBase {
  kind: "circle";
  name: string;
  label: string;
  description: string;
  /** The Wisps in the circle, in order. The first is its lead. */
  memberIds: ReadonlyArray<WispId>;
  /** Set when the decision model chooses who answers; absent, the lead does. */
  responder?: "auto";
}

/** The member that answers a message mentioning no one: the first. */
export function circleLeadId(circle: Pick<CircleChat, "memberIds">): WispId | undefined {
  return circle.memberIds[0];
}

/** The members with `leadId` moved to the front, the others in their order. */
export function withCircleLead(memberIds: ReadonlyArray<WispId>, leadId: WispId): WispId[] {
  return memberIds.includes(leadId) ? [leadId, ...memberIds.filter((id) => id !== leadId)] : [...memberIds];
}

/** The job run that produced a Wisp's message. */
export interface JobOrigin {
  jobId: string;
  runId: string;
  /** The job's title when the run delivered, so the badge survives the job's deletion. */
  title: string;
}

/** The polling trigger run that produced a Wisp's message. */
export interface TriggerOrigin {
  triggerId: string;
  runId: string;
  /** The trigger's title when the run delivered, so the badge survives the trigger's deletion. */
  title: string;
  /** Short title of the event that fired this run. */
  eventTitle: string;
}

/** Why a Wisp's reply failed, kept apart from what it wrote before failing. */
export interface MessageFailure {
  /** A `BackendErrorCode`; stored as any short string so codes added later still load. */
  code: string;
  /** The reason as shown to the person. */
  message: string;
}

export const MESSAGE_FAILURE_MAX_LENGTH = 2_000;

/** The part of an error a failed reply keeps: never its raw detail. */
export function messageFailure(error: { code: string; message: string }): MessageFailure {
  return { code: error.code, message: error.message.slice(0, MESSAGE_FAILURE_MAX_LENGTH) };
}

/** Where a message the backend sent on the person's behalf came from. */
export interface ScheduledOrigin {
  scheduledMessageId: string;
  /** When the person scheduled it (ISO 8601). */
  scheduledAt: string;
  /** The IANA time zone they scheduled it in. */
  timeZone: string;
}

export interface TextMessage extends MessageMetadata {
  type: "incoming" | "outgoing";
  text: string;
  time?: string;
  reactions?: ReadonlyArray<string>;
  /**
   * The Wisp that wrote an incoming message. Absent on messages written
   * before Wisps were stored apart from conversations, which in a Wisp's own
   * conversation are its own.
   */
  authorId?: WispId;
  /**
   * The author's name when the reply was written, so the reply stays named
   * after its Wisp is deleted. Absent on replies of Wisps deleted before it
   * was stored. The Wisp's current name wins while it exists.
   */
  authorName?: string;
  /** Set on an outgoing message sent from a scheduled message rather than typed then. */
  scheduled?: ScheduledOrigin;
  /** Set on an outgoing message the person said in a voice call. */
  voice?: true;
  /** Set on an incoming message a job's run delivered, with no request before it. */
  job?: JobOrigin;
  /** Set on an incoming message a polling trigger's run delivered, with no request before it. */
  trigger?: TriggerOrigin;
  /** The fallback model's name, set on a reply it wrote because the Wisp's model failed. */
  fallbackModel?: string;
  /** Set on a circle's reply from the member the decision model chose to answer. */
  chosenAutomatically?: true;
  /**
   * Why a failed reply failed. Replies that failed before this was stored
   * carry the reason as their text instead.
   */
  error?: MessageFailure;
  /**
   * The steps a reply took between two of its parts, set on an incoming
   * message of its own with no text (see `workMessageId`). Versions that do
   * not know steps hide it, as they hide any reply part with no text.
   */
  steps?: ReadonlyArray<TurnItem>;
}

/** How many steps one group keeps; the oldest go first. */
export const MAX_MESSAGE_STEPS = 100;

/** Whether a message holds only the steps a reply took. */
export function isStepsMessage(message: Message): boolean {
  return message.type === "incoming" && Boolean(message.steps?.length) && !message.text;
}

export interface TimeMessage extends MessageMetadata {
  type: "time";
  text: string;
  /** Set on the line where a circle started a new topic for every member: no member is told what came before it. */
  circleTopic?: true;
  /** What a line that marks a change of context marks; lines stored before this was recorded have none. */
  context?: "new_topic" | "compacted";
  /** Set on a new topic's line once the person undid it with **Restore context**. */
  restored?: true;
}

export interface CardMessage extends MessageMetadata {
  activeTaskId?: string;
  type: "card";
  items: ReadonlyArray<{ label: string; text: string }>;
}

export interface PromptMessage extends MessageMetadata {
  type: "prompt";
  question: string;
  options: ReadonlyArray<{ key: string; label: string }>;
  answer?: string;
}

/** A Wisp named in a circle change, with its name then, so the change reads the same after a rename or deletion. */
export interface CircleChangeMember {
  id: WispId;
  name: string;
}

/** A Wisp that left a circle; `stoppedReply` is set when leaving stopped the reply it was writing. */
export interface CircleChangeRemoval extends CircleChangeMember {
  stoppedReply?: true;
}

/** Who changed a circle's members: the person, or a Wisp acting with the person's approval. */
export type CircleChangeActor = { kind: "user" } | { kind: "wisp"; id: WispId; name: string };

/**
 * A change to who is in a circle or who leads it, kept in its transcript where
 * it happened. Only the person sees it: members are told the circle's current
 * members, never these changes. `text` says it in one sentence, for previews
 * and for apps that predate this type, which show it as a plain message.
 */
export interface CircleChangeMessage extends MessageMetadata {
  type: "circle_change";
  actor: CircleChangeActor;
  added?: ReadonlyArray<CircleChangeMember>;
  removed?: ReadonlyArray<CircleChangeRemoval>;
  /** Set when the removed Wisps left because they were deleted. */
  deleted?: true;
  /** The new lead, when another member leads after the change. */
  lead?: CircleChangeMember;
  /** Set when the lead changed because the former lead left, rather than by choice. */
  leadLeft?: true;
  text: string;
}

export type Message = TextMessage | TimeMessage | CardMessage | PromptMessage | CircleChangeMessage;

export type Chat = WispChat | CircleChat;

/** A conversation without its transcript: what lists, headers, and settings show. */
export type WispSummary = Omit<WispChat, "messages">;
export type CircleSummary = Omit<CircleChat, "messages">;
export type ChatSummary = WispSummary | CircleSummary;

export type NewCircle = Pick<CircleChat, "name" | "label" | "description" | "notifyOnUpdatesEnabled" | "memberIds"> & {
  kind: "circle";
};

type SharedChatChanges = Partial<Pick<ChatBase, "notifyOnUpdatesEnabled" | "unread" | "pinned">>;

export type WispChatChanges = SharedChatChanges & { kind: "wisp" };
export type CircleChatChanges = SharedChatChanges &
  Partial<Pick<CircleChat, "name" | "label" | "description" | "memberIds">> & {
    kind: "circle";
    responder?: CircleResponder;
  };
export type ChatChanges = WispChatChanges | CircleChatChanges;

export type ChatCollection = Record<ChatId, Chat>;
export type ChatSummaryCollection = Record<ChatId, ChatSummary>;

/**
 * A reply to a request can span several messages: text the Wisp writes before
 * using a tool ("Let me look that up") is its own message, and the reply that
 * follows is the next part. The first part keeps the original ID.
 */
export function assistantMessageId(requestId: string, part = 1): string {
  return part === 1 ? `${requestId}:assistant` : `${requestId}:assistant:${part}`;
}

/** The ID of the steps a reply took right before its part `part`. */
export function workMessageId(requestId: string, part = 1): string {
  return part === 1 ? `${requestId}:work` : `${requestId}:work:${part}`;
}

/** The reply part that follows a group of steps, by the group's ID; null for any other ID. */
export function replyPartAfterWork(workId: string): string | null {
  const match = /^(.+):work(?::(\d+))?$/.exec(workId);
  return match ? assistantMessageId(match[1]!, match[2] ? Number(match[2]) : 1) : null;
}

/** The request a reply message answers, or null for any other message. */
export function requestIdOfAssistantMessage(messageId: string): string | null {
  return /^(.+):assistant(?::\d+)?$/.exec(messageId)?.[1] ?? null;
}

export function chatSummary(chat: Chat): ChatSummary {
  const { messages: _messages, ...summary } = chat;
  return summary;
}

export type ManagedConversationStatus = "configuration_required" | "idle" | "working" | "disposed";

/** Summary shown once after an older multi-Wisp store migrates to the single-Wisp architecture. */
export interface SingleWispMigrationNotice {
  migratedAt: string;
  previousWispCount: number;
  previousCircleCount: number;
  migratedSkillCount: number;
  pausedJobCount: number;
  pausedTriggerCount: number;
  importedProjectCount: number;
  exportDirectory: string;
}

export interface ConversationStateView {
  initialized: boolean;
  wisps: WispCollection;
  chats: ChatCollection;
  statuses: Record<ChatId, ManagedConversationStatus>;
  /**
   * Messages that are not stored yet: replies still streaming or being saved.
   * They are as of `agentEventSequence`, so later events apply on top of them.
   */
  liveMessages: Record<ChatId, ReadonlyArray<Message>>;
  agentEventSequence: number;
  pendingToolApprovals: ReadonlyArray<ToolApprovalRequest>;
  recoveredCorruptState: boolean;
  /** Present until dismissed after a multi-Wisp environment migrates to a single Wisp. */
  migrationNotice?: SingleWispMigrationNotice;
}

/**
 * The Wisps and every conversation's summary, pushed after a Wisp was created,
 * changed or deleted, so every device sees it, including changes a Wisp made.
 */
export interface WispsView {
  wisps: WispCollection;
  chats: ChatSummaryCollection;
  statuses: Record<ChatId, ManagedConversationStatus>;
}

/**
 * One conversation's change: its summary and the messages the change touched,
 * as stored. A renderer applies it to the message window it holds, if any.
 */
export interface ConversationDelta {
  chat: ChatSummary;
  /** New messages at the end of the transcript, oldest first. */
  added: ReadonlyArray<Message>;
  /** Earlier messages whose content changed; each keeps its position. */
  updated: ReadonlyArray<Message>;
}

/** Creates a circle; a Wisp's own conversation is created with the Wisp. */
export interface CreateConversationRequest {
  conversation: CircleChat;
}

/** Creates a Wisp and its conversation, which shares the Wisp's ID. */
export interface CreateWispRequest {
  wisp: Wisp;
  notifyOnUpdatesEnabled: boolean;
  model?: ModelSelection | null;
}

export interface UpdateWispRequest {
  wispId: WispId;
  changes: WispChanges;
}

/** Deletes a Wisp with its conversation, and removes it from every circle. */
export interface DeleteWispRequest {
  wispId: WispId;
}

export interface UpdateConversationRequest {
  conversationId: ChatId;
  changes: ChatChanges;
}

export interface DeleteConversationRequest {
  conversationId: ChatId;
}

/** A message the user wrote; replies and notices are written only by the backend. */
export type OutgoingMessage = TextMessage & { type: "outgoing" };

export interface AppendConversationMessageRequest {
  conversationId: ChatId;
  message: OutgoingMessage;
}

export interface AnswerConversationPromptRequest {
  conversationId: ChatId;
  messageId: string;
  answer: string;
}

export interface MarkConversationReadRequest {
  conversationId: ChatId;
}

export type MarkConversationUnreadRequest = MarkConversationReadRequest;

/**
 * Which slice of a transcript to read. Cursors are opaque; they come from a
 * previous `MessagePage`.
 */
export type MessagePageRequest =
  | { conversationId: ChatId; page: "latest" }
  | { conversationId: ChatId; page: "older" | "newer"; cursor: string }
  | { conversationId: ChatId; page: "around"; messageId: string };

export interface MessagePage {
  /** Oldest first. */
  messages: ReadonlyArray<Message>;
  /** Reads the messages before this page; null when the page starts at the first message. */
  olderCursor: string | null;
  /** Reads the messages after this page; null when the page reaches the newest message. */
  newerCursor: string | null;
}

export interface SearchMessagesRequest {
  query: string;
}

export interface MessageSearchHit {
  conversationId: ChatId;
  messageId: string;
  snippet: string;
  createdAt?: string;
}
