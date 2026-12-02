import type { ILogger } from "@whiskeysockets/baileys/lib/Utils/logger.js" with { "resolution-mode": "import" };

import type { StructuredLogger } from "./structured-logger.js";
import { extractWhatsAppPhoneFromJid, isGroupOrBroadcastJid } from "./whatsapp-allowlist.js";
import type { EncryptedWhatsAppAuthStore } from "./whatsapp-auth-state.js";
import { SerializedSendQueue } from "./whatsapp-outbound.js";

export interface WhatsAppConnectionUpdate {
  connection?: "connecting" | "open" | "close";
  qr?: string;
  disconnectStatusCode?: number;
  disconnectReason?: string;
  loggedOut?: boolean;
  restartRequired?: boolean;
  phoneNumber?: string;
  accountName?: string;
}

export interface WhatsAppInboundMessage {
  messageId: string;
  chatId: string;
  senderId: string;
  senderAltId?: string;
  fromMe: boolean;
  isGroup: boolean;
  text?: string;
  timestampMs: number;
}

export interface WhatsAppSocketSession {
  requestPairingCode(phoneNumber: string): Promise<string>;
  sendText(chatId: string, text: string): Promise<{ messageId?: string }>;
  sendTyping(chatId: string, active: boolean): Promise<void>;
  logout(): Promise<void>;
  close(): Promise<void>;
}

export interface WhatsAppConnectOptions {
  wispId: string;
  authStore: EncryptedWhatsAppAuthStore;
  onConnectionUpdate: (update: WhatsAppConnectionUpdate) => void;
  onMessage?: (message: WhatsAppInboundMessage) => void;
}

/** Injectable WhatsApp transport boundary so tests never open real network sockets (ADR 053). */
export interface WhatsAppTransport {
  connect(options: WhatsAppConnectOptions): Promise<WhatsAppSocketSession>;
}

function createBaileysLogger(logger: StructuredLogger, wispId: string): ILogger {
  const silent = () => undefined;
  const logWarn = (obj: unknown, msg?: string) => {
    logger.warn("whatsapp_baileys_warn", {
      wispId,
      message: msg ?? (obj instanceof Error ? obj.message : undefined),
    });
  };
  const logError = (obj: unknown, msg?: string) => {
    logger.warn("whatsapp_baileys_error", {
      wispId,
      message: msg ?? (obj instanceof Error ? obj.message : undefined),
    });
  };
  const adapter: ILogger = {
    level: "warn",
    child: () => adapter,
    trace: silent,
    debug: silent,
    info: silent,
    warn: logWarn,
    error: logError,
  };
  return adapter;
}

function extractMessageText(message: Record<string, unknown> | undefined | null): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const direct = message.conversation;
  if (typeof direct === "string" && direct.trim()) return direct;
  const extended = message.extendedTextMessage as { text?: unknown } | undefined;
  if (typeof extended?.text === "string" && extended.text.trim()) return extended.text;
  const image = message.imageMessage as { caption?: unknown } | undefined;
  if (typeof image?.caption === "string" && image.caption.trim()) return image.caption;
  const video = message.videoMessage as { caption?: unknown } | undefined;
  if (typeof video?.caption === "string" && video.caption.trim()) return video.caption;
  return undefined;
}

/** Production Baileys transport running in-process inside the Node.js backend (ADR 053). */
export function createBaileysWhatsAppTransport(logger: StructuredLogger): WhatsAppTransport {
  return {
    async connect(options: WhatsAppConnectOptions): Promise<WhatsAppSocketSession> {
      const baileys = await import("@whiskeysockets/baileys");
      const baileysLogger = createBaileysLogger(logger, options.wispId);
      const { state, saveCreds } = await options.authStore.loadAuthState();
      const versionInfo = await baileys.fetchLatestWaWebVersion({}).catch(() => undefined);

      const sock = baileys.makeWASocket({
        auth: {
          creds: state.creds,
          keys: baileys.makeCacheableSignalKeyStore(state.keys, baileysLogger),
        },
        ...(versionInfo?.version ? { version: versionInfo.version } : {}),
        logger: baileysLogger,
        browser: ["Wisp Bot", "Desktop", "1.0.0"],
        syncFullHistory: false,
        markOnlineOnConnect: false,
        generateHighQualityLinkPreview: false,
      });

      const sendQueue = new SerializedSendQueue();
      let closed = false;

      sock.ev.on("creds.update", () => {
        void saveCreds().catch((error: unknown) => {
          logger.warn("whatsapp_creds_save_failed", {
            wispId: options.wispId,
            message: error instanceof Error ? error.message : String(error),
          });
        });
      });

      sock.ev.on("connection.update", (update) => {
        if (closed) return;
        const disconnectError = update.lastDisconnect?.error as
          | { output?: { statusCode?: number }; message?: string }
          | undefined;
        const statusCode = disconnectError?.output?.statusCode;
        const loggedOut = statusCode === baileys.DisconnectReason.loggedOut;
        const restartRequired = statusCode === baileys.DisconnectReason.restartRequired;
        const phoneNumber = update.connection === "open" ? extractWhatsAppPhoneFromJid(sock.user?.id) : undefined;
        const accountName =
          update.connection === "open" && typeof sock.user?.name === "string" && sock.user.name.trim()
            ? sock.user.name.trim()
            : undefined;
        options.onConnectionUpdate({
          ...(update.connection ? { connection: update.connection } : {}),
          ...(update.qr ? { qr: update.qr } : {}),
          ...(statusCode !== undefined ? { disconnectStatusCode: statusCode } : {}),
          ...(disconnectError?.message ? { disconnectReason: disconnectError.message } : {}),
          ...(loggedOut ? { loggedOut: true } : {}),
          ...(restartRequired ? { restartRequired: true } : {}),
          ...(phoneNumber ? { phoneNumber } : {}),
          ...(accountName ? { accountName } : {}),
        });
      });

      if (options.onMessage) {
        const onMessage = options.onMessage;
        sock.ev.on("messages.upsert", (upsert) => {
          if (closed || upsert.type !== "notify") return;
          for (const raw of upsert.messages) {
            const key = raw.key as {
              id?: string;
              remoteJid?: string;
              remoteJidAlt?: string;
              participant?: string;
              participantAlt?: string;
              fromMe?: boolean;
            };
            const chatId = key.remoteJid ?? "";
            if (!chatId) continue;
            const isGroup = isGroupOrBroadcastJid(chatId);
            const senderId = isGroup ? (key.participant ?? chatId) : chatId;
            const senderAltId = isGroup ? key.participantAlt : key.remoteJidAlt;
            const text = extractMessageText(raw.message as Record<string, unknown> | undefined);
            const rawTs =
              typeof raw.messageTimestamp === "number" ? raw.messageTimestamp : Number(raw.messageTimestamp);
            const timestampMs = Number.isFinite(rawTs) && rawTs > 0 ? rawTs * 1000 : Date.now();
            onMessage({
              messageId: key.id ?? "",
              chatId,
              senderId,
              ...(senderAltId ? { senderAltId } : {}),
              fromMe: key.fromMe === true,
              isGroup,
              ...(text !== undefined ? { text } : {}),
              timestampMs,
            });
          }
        });
      }

      return {
        requestPairingCode: (phoneNumber) => sock.requestPairingCode(phoneNumber),
        sendText: (chatId, text) =>
          sendQueue.enqueue(async () => {
            const sent = await sock.sendMessage(chatId, { text });
            return sent?.key?.id ? { messageId: sent.key.id } : {};
          }),
        sendTyping: (chatId, active) =>
          sendQueue.enqueue(async () => {
            await sock.sendPresenceUpdate(active ? "composing" : "paused", chatId);
          }),
        logout: async () => {
          await sock.logout();
        },
        close: async () => {
          closed = true;
          try {
            sock.end(undefined);
          } catch {
            // Closing an already ended socket is a no-op.
          }
        },
      };
    },
  };
}

/** Deterministic offline transport used in `WISP_AGENT_MODE=fake` so automated app checks never hit WhatsApp. */
export function createFakeWhatsAppTransport(): WhatsAppTransport {
  return {
    async connect(options: WhatsAppConnectOptions): Promise<WhatsAppSocketSession> {
      let closed = false;
      const hasSaved = await options.authStore.hasSavedCredentials();
      queueMicrotask(() => {
        if (closed) return;
        if (hasSaved) {
          options.onConnectionUpdate({
            connection: "open",
            phoneNumber: "5511999990000",
            accountName: "Wisp Fake Bot",
          });
        } else {
          options.onConnectionUpdate({
            qr: `wisp-fake-whatsapp-qr:${options.wispId}`,
          });
        }
      });
      return {
        requestPairingCode: async () => "WISP-1234",
        sendText: async () => ({ messageId: `fake-${Date.now()}` }),
        sendTyping: async () => undefined,
        logout: async () => undefined,
        close: async () => {
          closed = true;
        },
      };
    },
  };
}
