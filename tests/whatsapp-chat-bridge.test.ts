import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { EncryptionService } from "../backend/encrypted-credential-store.js";
import { createBackendRuntime } from "../backend/runtime.js";
import { StructuredLogger } from "../backend/structured-logger.js";
import { WhatsAppChatBridge } from "../backend/whatsapp-chat-bridge.js";
import type {
  WhatsAppConnectionUpdate,
  WhatsAppConnectOptions,
  WhatsAppInboundMessage,
  WhatsAppSocketSession,
  WhatsAppTransport,
} from "../backend/whatsapp-transport.js";
import { DEFAULT_WISP_APPEARANCE } from "../shared/wisp-appearance.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wisp-wa-bridge-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function testEncryption(): EncryptionService {
  return {
    isAvailable: () => true,
    encrypt: (value: string) => Buffer.from(`enc:${Buffer.from(value, "utf8").toString("base64")}`, "utf8"),
    decrypt: (value: Buffer) => Buffer.from(value.toString("utf8").slice(4), "base64").toString("utf8"),
  };
}

describe("WhatsAppChatBridge", () => {
  it("routes inbound DMs, streams typing, delivers multi-message replies, and notifies on tool approvals", async () => {
    const enqueued: Array<{ conversationId: string; text: string; requestId: string }> = [];
    const sent: Array<{ conversationId: string; chatId: string; text: string }> = [];
    const typing: Array<{ conversationId: string; chatId: string; active: boolean }> = [];
    let counter = 0;

    const bridge = new WhatsAppChatBridge({
      enqueueMessage: async (conversationId, text, requestId) => {
        enqueued.push({ conversationId, text, requestId });
      },
      sendText: async (conversationId, chatId, text) => {
        sent.push({ conversationId, chatId, text });
      },
      sendTyping: async (conversationId, chatId, active) => {
        typing.push({ conversationId, chatId, active });
      },
      createId: () => `wa-req-${++counter}`,
      typingRefreshMs: 60_000,
    });

    await bridge.handleInboundMessage("wisp-1", {
      messageId: "m1",
      chatId: "5511999991111@s.whatsapp.net",
      senderId: "5511999991111@s.whatsapp.net",
      fromMe: false,
      isGroup: false,
      text: "Check my inbox",
      timestampMs: Date.now(),
    });

    expect(enqueued).toEqual([{ conversationId: "wisp-1", text: "Check my inbox", requestId: "wa-req-1" }]);
    expect(typing).toEqual([{ conversationId: "wisp-1", chatId: "5511999991111@s.whatsapp.net", active: true }]);

    // First message before tool call.
    bridge.handleAgentEvent({
      type: "assistant_message_started",
      conversationId: "wisp-1",
      requestId: "wa-req-1",
      messageId: "msg-1",
      createdAt: new Date().toISOString(),
    });
    bridge.handleAgentEvent({
      type: "assistant_text_delta",
      conversationId: "wisp-1",
      requestId: "wa-req-1",
      messageId: "msg-1",
      delta: "Looking into it.",
    });
    bridge.handleAgentEvent({
      type: "assistant_message_completed",
      conversationId: "wisp-1",
      requestId: "wa-req-1",
      messageId: "msg-1",
    });

    // Tool approval pauses typing and notifies WhatsApp once.
    const approvalEvent = {
      type: "tool_approval_requested" as const,
      conversationId: "wisp-1",
      request: {
        approvalId: "appr-1",
        conversationId: "wisp-1",
        toolCallId: "tc-1",
        toolName: "gmail_create_draft",
        category: "external_write" as const,
        scope: { kind: "integration" as const, value: "gmail" },
        summary: "Create a Gmail draft",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    };
    bridge.handleAgentEvent(approvalEvent);
    bridge.handleAgentEvent(approvalEvent);

    expect(sent.map((entry) => entry.text)).toEqual([
      "Looking into it.",
      "Approval needed in Wisp Bot: Create a Gmail draft\nOpen Wisp Bot to approve or deny this action.",
    ]);
    expect(typing.at(-1)?.active).toBe(false);

    // Resolving approval resumes typing until final reply finishes.
    bridge.handleAgentEvent({
      type: "tool_approval_resolved",
      conversationId: "wisp-1",
      approvalId: "appr-1",
      toolCallId: "tc-1",
      decision: "allow_once",
    });
    expect(typing.at(-1)?.active).toBe(true);

    bridge.handleAgentEvent({
      type: "assistant_message_started",
      conversationId: "wisp-1",
      requestId: "wa-req-1",
      messageId: "msg-2",
      createdAt: new Date().toISOString(),
    });
    bridge.handleAgentEvent({
      type: "assistant_text_delta",
      conversationId: "wisp-1",
      requestId: "wa-req-1",
      messageId: "msg-2",
      delta: "Draft created!",
    });
    bridge.handleAgentEvent({
      type: "assistant_message_completed",
      conversationId: "wisp-1",
      requestId: "wa-req-1",
      messageId: "msg-2",
    });
    bridge.handleAgentEvent({
      type: "conversation_status",
      conversationId: "wisp-1",
      status: "idle",
    });

    expect(sent.at(-1)?.text).toBe("Draft created!");
    expect(typing.at(-1)?.active).toBe(false);
    bridge.dispose();
  });

  it("preserves queued turns across an earlier turn finishing and handles follow-ups, errors, and cancellation", async () => {
    const sent: string[] = [];
    const typing: boolean[] = [];
    let counter = 0;

    const bridge = new WhatsAppChatBridge({
      enqueueMessage: async () => undefined,
      sendText: async (_conversationId, _chatId, text) => {
        sent.push(text);
      },
      sendTyping: async (_conversationId, _chatId, active) => {
        typing.push(active);
      },
      createId: () => `wa-req-${++counter}`,
      typingRefreshMs: 60_000,
    });

    // Two messages queued; first starts and ends, second stays intact until its own turn starts.
    await bridge.handleInboundMessage("wisp-1", {
      messageId: "m1",
      chatId: "5511999991111@s.whatsapp.net",
      senderId: "5511999991111@s.whatsapp.net",
      fromMe: false,
      isGroup: false,
      text: "First",
      timestampMs: Date.now(),
    });
    await bridge.handleInboundMessage("wisp-1", {
      messageId: "m2",
      chatId: "5511999991111@s.whatsapp.net",
      senderId: "5511999991111@s.whatsapp.net",
      fromMe: false,
      isGroup: false,
      text: "Second",
      timestampMs: Date.now(),
    });

    bridge.handleAgentEvent({
      type: "assistant_message_started",
      conversationId: "wisp-1",
      requestId: "wa-req-1",
      messageId: "msg-1",
      createdAt: new Date().toISOString(),
    });
    bridge.handleAgentEvent({
      type: "assistant_text_delta",
      conversationId: "wisp-1",
      requestId: "wa-req-1",
      messageId: "msg-1",
      delta: "Answer 1",
    });
    bridge.handleAgentEvent({
      type: "assistant_message_completed",
      conversationId: "wisp-1",
      requestId: "wa-req-1",
      messageId: "msg-1",
    });
    // Turn 1 goes idle; wa-req-2 has not started yet so it must NOT be dropped.
    bridge.handleAgentEvent({
      type: "conversation_status",
      conversationId: "wisp-1",
      status: "idle",
    });

    bridge.handleAgentEvent({
      type: "assistant_message_started",
      conversationId: "wisp-1",
      requestId: "wa-req-2",
      messageId: "msg-2",
      createdAt: new Date().toISOString(),
    });
    bridge.handleAgentEvent({
      type: "assistant_text_delta",
      conversationId: "wisp-1",
      requestId: "wa-req-2",
      messageId: "msg-2",
      delta: "Partial",
    });
    bridge.handleAgentEvent({
      type: "assistant_message_cancelled",
      conversationId: "wisp-1",
      requestId: "wa-req-2",
      messageId: "msg-2",
    });

    // Third message triggers a conversation_error.
    await bridge.handleInboundMessage("wisp-1", {
      messageId: "m3",
      chatId: "5511999991111@s.whatsapp.net",
      senderId: "5511999991111@s.whatsapp.net",
      fromMe: false,
      isGroup: false,
      text: "Third",
      timestampMs: Date.now(),
    });
    bridge.handleAgentEvent({
      type: "conversation_error",
      conversationId: "wisp-1",
      requestId: "wa-req-3",
      createdAt: new Date().toISOString(),
      error: { code: "model_unavailable", message: "No model configured.", retryable: false },
    });

    expect(sent).toEqual(["Answer 1", "Partial\n\n(Stopped)", "Could not answer: No model configured."]);
    expect(typing.at(-1)).toBe(false);
    bridge.dispose();
  });

  it("bounds oversized inbound WhatsApp messages to MAX_MESSAGE_LENGTH before enqueueing", async () => {
    const enqueued: string[] = [];
    const bridge = new WhatsAppChatBridge({
      enqueueMessage: async (_conversationId, text) => {
        enqueued.push(text);
      },
      sendText: async () => undefined,
      sendTyping: async () => undefined,
      typingRefreshMs: 60_000,
    });

    await bridge.handleInboundMessage("wisp-1", {
      messageId: "m-huge",
      chatId: "5511999991111@s.whatsapp.net",
      senderId: "5511999991111@s.whatsapp.net",
      fromMe: false,
      isGroup: false,
      text: "x".repeat(40_000),
      timestampMs: Date.now(),
    });

    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.length).toBe(32_000);
    bridge.dispose();
  });

  it("round-trips an authorized WhatsApp DM through createBackendRuntime and returns the Wisp reply", async () => {
    const dataDirectory = await makeTempDir();
    let emitConnection: ((update: WhatsAppConnectionUpdate) => void) | undefined;
    let emitMessage: ((message: WhatsAppInboundMessage) => void) | undefined;
    const sentTexts: Array<{ chatId: string; text: string }> = [];

    const transport: WhatsAppTransport = {
      connect: async (options: WhatsAppConnectOptions): Promise<WhatsAppSocketSession> => {
        emitConnection = options.onConnectionUpdate;
        emitMessage = options.onMessage;
        return {
          requestPairingCode: async () => "CODE-1234",
          sendText: async (chatId, text) => {
            sentTexts.push({ chatId, text });
            return { messageId: `sent-${sentTexts.length}` };
          },
          sendTyping: async () => undefined,
          logout: async () => undefined,
          close: async () => undefined,
        };
      },
    };

    const runtime = await createBackendRuntime({
      dataDirectory,
      encryption: testEncryption(),
      logger: new StructuredLogger({ info: () => undefined, warn: () => undefined }),
      agentMode: "fake",
      appVersion: "0.32.0",
      allowModelNetwork: false,
      selectApprovalWindowId: () => 1,
      openExternal: async () => undefined,
      openPath: async () => undefined,
      selectFiles: async () => [],
      onAgentEvent: () => undefined,
      onConversationChanged: () => undefined,
      onMcpSettingsChanged: () => undefined,
      onScheduledMessagesChanged: () => undefined,
      onMessageQueueChanged: () => undefined,
      onJobsChanged: () => undefined,
      whatsappTransport: transport,
    });

    try {
      await runtime.models.save({
        selection: { providerId: "openrouter", modelId: "openai/gpt-oss-120b" },
        apiKey: "fake-key",
      });
      await runtime.conversations.initialize();
      await runtime.conversations.createWisp(
        {
          id: "atlas",
          name: "Atlas",
          role: "Assistant",
          soul: "",
          appearance: DEFAULT_WISP_APPEARANCE,
        },
        { notifyOnUpdatesEnabled: true },
      );
      await runtime.reapplySavedModel();

      await runtime.whatsapp.saveAllowlist({ conversationId: "atlas", allowedUsers: ["+55 11 98888-1234"] });
      await runtime.whatsapp.startPairing({ conversationId: "atlas", method: "qr" });
      emitConnection?.({ connection: "open", phoneNumber: "5511900001111", accountName: "Atlas Bot" });
      await vi.waitFor(async () => expect((await runtime.whatsapp.getChannel("atlas")).phase).toBe("connected"));

      emitMessage?.({
        messageId: "in-1",
        chatId: "5511988881234@s.whatsapp.net",
        senderId: "5511988881234@s.whatsapp.net",
        fromMe: false,
        isGroup: false,
        text: "Hello from WhatsApp!",
        timestampMs: Date.now(),
      });

      await vi.waitFor(() => expect(sentTexts.length).toBeGreaterThanOrEqual(1), { timeout: 5_000 });
      expect(sentTexts[0]!.chatId).toBe("5511988881234@s.whatsapp.net");
      expect(sentTexts[0]!.text.length).toBeGreaterThan(0);

      const page = await runtime.conversations.getMessagePage({ conversationId: "atlas", page: "latest", limit: 20 });
      expect(page.messages.some((m) => m.type === "outgoing" && m.text === "Hello from WhatsApp!")).toBe(true);
      expect(page.messages.some((m) => m.type === "incoming" && m.status === "complete")).toBe(true);
    } finally {
      await runtime.dispose();
    }
  }, 15_000);
});
