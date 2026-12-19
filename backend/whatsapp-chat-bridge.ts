import { randomUUID } from "node:crypto";

import type { ConversationAgentEvent } from "../shared/contracts.js";
import { sanitizeBackendError } from "./backend-error.js";
import type { StructuredLogger } from "./structured-logger.js";
import type { WhatsAppInboundMessage } from "./whatsapp-transport.js";

const DEFAULT_TYPING_REFRESH_MS = 8_000;
/** Matches the backend message length limit enforced on client-originated messages. */
export const MAX_MESSAGE_LENGTH = 32_000;

/**
 * Starts the ID of every message that arrives from WhatsApp, which becomes the
 * stored message's ID. Anyone on the allowlist may have written it, so dreams
 * never learn from it.
 */
export const WHATSAPP_MESSAGE_ID_PREFIX = "wa-";

export function isWhatsAppMessageId(id: string): boolean {
  return id.startsWith(WHATSAPP_MESSAGE_ID_PREFIX);
}

export interface WhatsAppChatBridgeOptions {
  /** Enqueues an inbound WhatsApp message into the Wisp's real conversation under `requestId`. */
  enqueueMessage: (conversationId: string, text: string, requestId: string) => Promise<void>;
  /** Delivers a text reply (already chunked by `WhatsAppService`) back to the WhatsApp chat. */
  sendText: (conversationId: string, chatId: string, text: string) => Promise<void>;
  /** Updates the WhatsApp typing indicator (`composing` / `paused`). */
  sendTyping: (conversationId: string, chatId: string, active: boolean) => Promise<void>;
  logger?: Pick<StructuredLogger, "warn">;
  createId?: () => string;
  typingRefreshMs?: number;
}

interface PendingWhatsAppTurn {
  requestId: string;
  conversationId: string;
  chatId: string;
  started: boolean;
  /** Accumulated streamed text per `messageId` for this turn (a turn can emit multiple messages). */
  textByMessageId: Map<string, string>;
  /** Approval IDs already notified to WhatsApp for this turn. */
  notifiedApprovals: Set<string>;
}

interface TypingState {
  conversationId: string;
  chatId: string;
  timer: ReturnType<typeof setInterval>;
}

/**
 * Bridges authorized WhatsApp DMs into a Wisp's real conversation and routes
 * replies, typing indicators, errors, and tool-approval notices back to WhatsApp.
 */
export class WhatsAppChatBridge {
  private readonly options: WhatsAppChatBridgeOptions;
  private readonly createId: () => string;
  private readonly typingRefreshMs: number;
  private readonly pendingByRequestId = new Map<string, PendingWhatsAppTurn>();
  private readonly typingByChat = new Map<string, TypingState>();
  private readonly pausedForApproval = new Set<string>();
  private disposed = false;

  constructor(options: WhatsAppChatBridgeOptions) {
    this.options = options;
    this.createId = options.createId ?? (() => `${WHATSAPP_MESSAGE_ID_PREFIX}${randomUUID()}`);
    this.typingRefreshMs = options.typingRefreshMs ?? DEFAULT_TYPING_REFRESH_MS;
  }

  /** Accepts an authorized inbound WhatsApp DM and enqueues it for the Wisp. */
  async handleInboundMessage(conversationId: string, message: WhatsAppInboundMessage): Promise<void> {
    if (this.disposed) return;
    const trimmed = message.text?.trim();
    if (!trimmed) return;
    const text = boundMessageLength(trimmed);
    if (!text) return;

    const requestId = this.createId();
    const turn: PendingWhatsAppTurn = {
      requestId,
      conversationId,
      chatId: message.chatId,
      started: false,
      textByMessageId: new Map(),
      notifiedApprovals: new Set(),
    };
    this.pendingByRequestId.set(requestId, turn);
    this.startTyping(conversationId, message.chatId);

    try {
      await this.options.enqueueMessage(conversationId, text, requestId);
    } catch (error) {
      this.finishTurn(turn);
      const safe = sanitizeBackendError(error);
      this.deliverText(conversationId, message.chatId, `Could not deliver your message: ${safe.message}`);
    }
  }

  /** Observes backend agent events and mirrors WhatsApp-originated turns back to their chat. */
  handleAgentEvent(event: ConversationAgentEvent): void {
    if (this.disposed) return;

    switch (event.type) {
      case "turn_item": {
        const turn = this.pendingByRequestId.get(event.requestId);
        if (turn) turn.started = true;
        return;
      }
      case "assistant_message_started": {
        const turn = this.pendingByRequestId.get(event.requestId);
        if (!turn) return;
        turn.started = true;
        if (!turn.textByMessageId.has(event.messageId)) {
          turn.textByMessageId.set(event.messageId, "");
        }
        return;
      }
      case "assistant_text_delta": {
        const turn = this.pendingByRequestId.get(event.requestId);
        if (!turn) return;
        turn.started = true;
        const previous = turn.textByMessageId.get(event.messageId) ?? "";
        turn.textByMessageId.set(event.messageId, `${previous}${event.delta}`);
        return;
      }
      case "assistant_message_completed": {
        const turn = this.pendingByRequestId.get(event.requestId);
        if (!turn) return;
        turn.started = true;
        const text = (turn.textByMessageId.get(event.messageId) ?? "").trim();
        turn.textByMessageId.delete(event.messageId);
        if (text) {
          this.deliverText(turn.conversationId, turn.chatId, text);
        }
        return;
      }
      case "assistant_message_cancelled": {
        const turn = this.pendingByRequestId.get(event.requestId);
        if (!turn) return;
        const partial = (turn.textByMessageId.get(event.messageId) ?? "").trim();
        this.finishTurn(turn);
        this.deliverText(turn.conversationId, turn.chatId, partial ? `${partial}\n\n(Stopped)` : "Stopped.");
        return;
      }
      case "follow_up_taken": {
        const previous = this.pendingByRequestId.get(event.requestId);
        if (previous) {
          this.finishTurn(previous);
        }
        const followUp = this.pendingByRequestId.get(event.followUpId);
        if (followUp) {
          followUp.started = true;
          this.startTyping(followUp.conversationId, followUp.chatId);
        }
        return;
      }
      case "tool_approval_requested": {
        const activeTurns = this.activeTurnsForConversation(event.conversationId);
        if (activeTurns.length === 0) return;
        const notifiedChats = new Set<string>();
        for (const turn of activeTurns) {
          if (turn.notifiedApprovals.has(event.request.approvalId)) continue;
          turn.notifiedApprovals.add(event.request.approvalId);
          if (notifiedChats.has(turn.chatId)) continue;
          notifiedChats.add(turn.chatId);
          this.pausedForApproval.add(chatKey(turn.conversationId, turn.chatId));
          this.stopTyping(turn.conversationId, turn.chatId);
          const summary = event.request.summary.trim() || event.request.toolName;
          this.deliverText(
            turn.conversationId,
            turn.chatId,
            `Approval needed in Wisp Bot: ${summary}\nOpen Wisp Bot to approve or deny this action.`,
          );
        }
        return;
      }
      case "tool_approval_resolved": {
        const activeTurns = this.activeTurnsForConversation(event.conversationId);
        for (const turn of activeTurns) {
          const key = chatKey(turn.conversationId, turn.chatId);
          if (this.pausedForApproval.delete(key)) {
            this.startTyping(turn.conversationId, turn.chatId);
          }
        }
        return;
      }
      case "conversation_error": {
        if (!event.requestId) return;
        const turn = this.pendingByRequestId.get(event.requestId);
        if (!turn) return;
        this.finishTurn(turn);
        this.deliverText(turn.conversationId, turn.chatId, `Could not answer: ${event.error.message}`);
        return;
      }
      case "conversation_status": {
        if (event.status === "working") return;
        for (const turn of Array.from(this.pendingByRequestId.values())) {
          if (turn.conversationId === event.conversationId && turn.started) {
            this.finishTurn(turn);
          }
        }
        return;
      }
    }
  }

  /** Stops all typing timers and drops in-memory turn tracking on shutdown. */
  dispose(): void {
    this.disposed = true;
    for (const typing of this.typingByChat.values()) {
      clearInterval(typing.timer);
    }
    this.typingByChat.clear();
    this.pausedForApproval.clear();
    this.pendingByRequestId.clear();
  }

  private activeTurnsForConversation(conversationId: string): PendingWhatsAppTurn[] {
    const started: PendingWhatsAppTurn[] = [];
    const fallback: PendingWhatsAppTurn[] = [];
    for (const turn of this.pendingByRequestId.values()) {
      if (turn.conversationId !== conversationId) continue;
      if (turn.started) started.push(turn);
      else fallback.push(turn);
    }
    return started.length > 0 ? started : fallback;
  }

  private finishTurn(turn: PendingWhatsAppTurn): void {
    this.pendingByRequestId.delete(turn.requestId);
    const hasOtherTurnsForChat = Array.from(this.pendingByRequestId.values()).some(
      (other) => other.conversationId === turn.conversationId && other.chatId === turn.chatId,
    );
    if (!hasOtherTurnsForChat) {
      this.pausedForApproval.delete(chatKey(turn.conversationId, turn.chatId));
      this.stopTyping(turn.conversationId, turn.chatId);
    }
  }

  private startTyping(conversationId: string, chatId: string): void {
    const key = chatKey(conversationId, chatId);
    if (this.typingByChat.has(key) || this.pausedForApproval.has(key)) return;
    void this.options.sendTyping(conversationId, chatId, true).catch(() => undefined);
    const timer = setInterval(() => {
      if (this.disposed || this.pausedForApproval.has(key)) return;
      void this.options.sendTyping(conversationId, chatId, true).catch(() => undefined);
    }, this.typingRefreshMs);
    this.typingByChat.set(key, { conversationId, chatId, timer });
  }

  private stopTyping(conversationId: string, chatId: string): void {
    const key = chatKey(conversationId, chatId);
    const state = this.typingByChat.get(key);
    if (!state) return;
    clearInterval(state.timer);
    this.typingByChat.delete(key);
    void this.options.sendTyping(conversationId, chatId, false).catch(() => undefined);
  }

  private deliverText(conversationId: string, chatId: string, text: string): void {
    void this.options.sendText(conversationId, chatId, text).catch((error: unknown) => {
      this.options.logger?.warn("whatsapp_reply_delivery_failed", {
        conversationId,
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }
}

function chatKey(conversationId: string, chatId: string): string {
  return `${conversationId}\0${chatId}`;
}

function boundMessageLength(text: string): string {
  if (text.length <= MAX_MESSAGE_LENGTH) return text;
  let end = MAX_MESSAGE_LENGTH;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return text.slice(0, end).trimEnd();
}
