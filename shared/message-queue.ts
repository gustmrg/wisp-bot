import type { ChatId, ScheduledOrigin } from "./conversations.js";

/** Messages a single Wisp may have waiting at once. */
export const MAX_QUEUED_MESSAGES_PER_WISP = 8;

/**
 * A message waiting for its Wisp to be free. It joins the transcript only
 * when the Wisp takes it, so the transcript is always in the order the Wisp
 * read it.
 */
export interface QueuedMessage {
  /** Also the ID of the transcript message and of the request it becomes. */
  id: string;
  conversationId: ChatId;
  text: string;
  /** When it was queued (ISO 8601). */
  createdAt: string;
  /** Set when a scheduled message queued it. */
  scheduled?: ScheduledOrigin;
  /**
   * Handed to the Wisp's running turn, which reads it before its next step
   * instead of after it finishes. Never stored: a message still waiting when
   * the turn ends is sent like any other.
   */
  followUp?: true;
}

const NEW_TOPIC_COMMAND = /^\/new(?:\s+|$)/i;

/**
 * The rest of a message sent from the app that starts with `/new`, which
 * starts a new topic before it; undefined for any other message. Empty for
 * `/new` alone.
 */
export function newTopicMessage(text: string): string | undefined {
  const command = NEW_TOPIC_COMMAND.exec(text.trimStart());
  return command ? text.trimStart().slice(command[0].length) : undefined;
}

export interface MessageQueueView {
  /** Every waiting message, oldest first; each Wisp takes its own in this order. */
  messages: ReadonlyArray<QueuedMessage>;
}

export interface QueueMessageRequest {
  conversationId: ChatId;
  text: string;
}

export interface UpdateQueuedMessageRequest {
  queuedMessageId: string;
  text: string;
}

export interface QueuedMessageRequest {
  queuedMessageId: string;
}
