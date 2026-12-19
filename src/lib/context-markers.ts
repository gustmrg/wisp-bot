import type { Message } from "@/chat-data";

/** The line a conversation records where its context was summarized or a new topic started. */
export function isContextMarker(message: Message): boolean {
  return message.type === "time" && Boolean(message.id?.startsWith("context:"));
}

/**
 * The latest new topic in a transcript, while **Restore context** can still undo
 * it: when it started, and the first message the person sent in it, if any.
 * Topics from before restoring existed do not say what they were, and stay.
 */
export function restorableTopic(messages: ReadonlyArray<Message>): { at: string; messageId?: string } | null {
  let messageId: string | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.type === "outgoing") messageId = message.id;
    if (message.type !== "time" || message.context !== "new_topic") continue;
    if (message.restored || !message.createdAt) return null;
    return { at: message.createdAt, ...(messageId ? { messageId } : {}) };
  }
  return null;
}
