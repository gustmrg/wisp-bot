import { randomUUID } from "node:crypto";

import type { ConversationAgentEvent } from "../../shared/contracts.js";
import { WispBackendError } from "../backend-error.js";
import type { CallTurns } from "./call-session.js";

/** What the Wisp reads before a message said in a call, never shown in the transcript. */
export const VOICE_CALL_NOTE =
  "[Said aloud in a voice call; your reply is read aloud. Answer in short spoken sentences, without markdown, lists, tables, links, or code. Before a task that takes a while, say in one sentence what you are about to do.]";

export interface WispCallTurnsOptions {
  conversationId: string;
  /** Queues the message as the composer does, so it joins the transcript right before its reply. */
  enqueue: (conversationId: string, text: string, id: string) => Promise<void>;
  subscribe: (listener: (event: ConversationAgentEvent) => void) => () => void;
  createId?: () => string;
}

type Next = { delta: string } | { done: true } | { error: WispBackendError };

/**
 * Turns of a call are messages in the Wisp's conversation: each thing the
 * person says is queued like a typed message, and the reply text to it streams
 * back from the Wisp's events. A reply the call stops speaking keeps running,
 * so work the Wisp started is not lost and its reply stays in the transcript.
 */
export function wispCallTurns(options: WispCallTurnsOptions): CallTurns {
  const createId = options.createId ?? randomUUID;
  return {
    async *reply(text, signal) {
      const id = createId();
      const pending: Next[] = [];
      let wake: (() => void) | undefined;
      const push = (next: Next): void => {
        pending.push(next);
        wake?.();
      };
      let started = false;
      const unsubscribe = options.subscribe((event) => {
        if (event.conversationId !== options.conversationId) return;
        if (event.type === "conversation_status") {
          if (started && event.status !== "working") push({ done: true });
          return;
        }
        if (!("requestId" in event) || event.requestId !== id) return;
        started = true;
        if (event.type === "assistant_text_delta") push({ delta: event.delta });
        else if (event.type === "assistant_message_cancelled") push({ done: true });
        // The rest of the running turn answers a later message.
        else if (event.type === "follow_up_taken") push({ done: true });
        else if (event.type === "conversation_error") {
          push({ error: new WispBackendError(event.error.code, event.error.message, event.error.retryable) });
        }
      });
      const aborted = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      try {
        await options.enqueue(options.conversationId, text, id);
        for (;;) {
          if (signal.aborted) return;
          const next = pending.shift();
          if (!next) {
            await Promise.race([new Promise<void>((resolve) => (wake = resolve)), aborted]);
            continue;
          }
          if ("delta" in next) yield next.delta;
          else if ("error" in next) throw next.error;
          else return;
        }
      } finally {
        unsubscribe();
      }
    },
  };
}
