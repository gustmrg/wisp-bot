import {
  MAX_WHATSAPP_ALLOWED_USERS,
  normalizeWhatsAppPhone,
  type SaveWispWhatsAppAllowlistRequest,
  type StartWispWhatsAppPairingRequest,
  type WhatsAppChannelPhase,
  type WhatsAppChannelView,
  type WhatsAppPairingView,
} from "../shared/whatsapp.js";
import { WispBackendError } from "./backend-error.js";
import type { EncryptionService } from "./encrypted-credential-store.js";
import type { StructuredLogger } from "./structured-logger.js";
import { isAllowedWhatsAppSender, isGroupOrBroadcastJid } from "./whatsapp-allowlist.js";
import { EncryptedWhatsAppAuthStore, type PersistedWhatsAppConfig } from "./whatsapp-auth-state.js";
import { OutboundIdTracker, splitWhatsAppMessage } from "./whatsapp-outbound.js";
import type {
  WhatsAppConnectionUpdate,
  WhatsAppInboundMessage,
  WhatsAppSocketSession,
  WhatsAppTransport,
} from "./whatsapp-transport.js";

const DEFAULT_RECONNECT_BASE_MS = 2_000;
const DEFAULT_RECONNECT_MAX_MS = 60_000;
const DEFAULT_CHUNK_DELAY_MS = 300;

export interface WhatsAppWispTarget {
  conversationId: string;
  wispId: string;
  configDirectory: string;
}

export interface WhatsAppServiceOptions {
  encryption: EncryptionService;
  logger: StructuredLogger;
  transport: WhatsAppTransport;
  resolveWisp: (conversationId: string) => WhatsAppWispTarget | undefined;
  listWisps: () => ReadonlyArray<WhatsAppWispTarget>;
  onChanged?: (view: WhatsAppChannelView) => void;
  /** Phase 2 hook: receives inbound DMs that passed bot-mode echo, group, and fail-closed allowlist gates. */
  onAuthorizedMessage?: (conversationId: string, message: WhatsAppInboundMessage) => Promise<void> | void;
  /** Override reconnect backoff delay for deterministic tests. */
  reconnectDelayMs?: (attempt: number) => number;
  /** Delay between chunked outbound messages (defaults to 300ms; override to 0 in tests). */
  chunkDelayMs?: number;
}

interface ChannelEntry {
  target: WhatsAppWispTarget;
  store: EncryptedWhatsAppAuthStore;
  config: PersistedWhatsAppConfig;
  phase: WhatsAppChannelPhase;
  pairing?: WhatsAppPairingView;
  message?: string;
  session?: WhatsAppSocketSession;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  reconnectAttempt: number;
  generation: number;
  outboundIds: OutboundIdTracker;
  inboundIds: OutboundIdTracker;
}

function defaultReconnectDelayMs(attempt: number): number {
  const exponent = Math.min(Math.max(attempt - 1, 0), 5);
  return Math.min(DEFAULT_RECONNECT_BASE_MS * 2 ** exponent, DEFAULT_RECONNECT_MAX_MS);
}

/**
 * Manages per-Wisp dedicated WhatsApp bot connections (1:1 per Wisp, ADR 053).
 * Owns encrypted auth state, QR / 8-digit pairing, reconnect backoff, fail-closed
 * sender allowlists, and clean teardown on disconnect, Wisp deletion, or shutdown.
 */
export class WhatsAppService {
  private readonly options: WhatsAppServiceOptions;
  private readonly channels = new Map<string, ChannelEntry>();
  private readonly reconnectDelayMs: (attempt: number) => number;
  private readonly chunkDelayMs: number;
  private authorizedMessageHandler:
    | ((conversationId: string, message: WhatsAppInboundMessage) => Promise<void> | void)
    | undefined;
  private disposed = false;

  constructor(options: WhatsAppServiceOptions) {
    this.options = options;
    this.reconnectDelayMs = options.reconnectDelayMs ?? defaultReconnectDelayMs;
    this.chunkDelayMs = options.chunkDelayMs ?? DEFAULT_CHUNK_DELAY_MS;
    this.authorizedMessageHandler = options.onAuthorizedMessage;
  }

  /** Registers or replaces the handler that receives authorized inbound WhatsApp DMs. */
  setAuthorizedMessageHandler(
    handler: ((conversationId: string, message: WhatsAppInboundMessage) => Promise<void> | void) | undefined,
  ): void {
    this.authorizedMessageHandler = handler;
  }

  /** Sends a text reply over a Wisp's connected WhatsApp socket, chunking long replies and tracking outbound IDs. */
  async sendText(conversationId: string, chatId: string, text: string): Promise<void> {
    const entry = this.channels.get(conversationId);
    const session = entry?.session;
    if (!entry || !session || entry.phase !== "connected") {
      this.options.logger.warn("whatsapp_send_skipped_disconnected", { conversationId });
      return;
    }
    const chunks = splitWhatsAppMessage(text);
    for (let index = 0; index < chunks.length; index += 1) {
      if (index > 0 && this.chunkDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.chunkDelayMs));
      }
      if (this.disposed || entry.session !== session) return;
      const sent = await session.sendText(chatId, chunks[index]!);
      if (sent.messageId) {
        entry.outboundIds.remember(sent.messageId);
      }
    }
  }

  /** Sends a best-effort WhatsApp typing indicator (`composing` or `paused`). */
  async sendTyping(conversationId: string, chatId: string, active: boolean): Promise<void> {
    const entry = this.channels.get(conversationId);
    const session = entry?.session;
    if (!entry || !session || entry.phase !== "connected") return;
    await session.sendTyping(chatId, active).catch(() => undefined);
  }

  /** Reconnects every Wisp that already has an enabled, saved encrypted WhatsApp session. */
  async activate(): Promise<void> {
    if (this.disposed) return;
    for (const target of this.options.listWisps()) {
      const entry = await this.loadEntry(target);
      if (!entry.config.enabled) continue;
      if (!entry.store.isSecureStorageAvailable()) {
        entry.phase = "error";
        entry.message = "Secure credential storage is unavailable on this device.";
        continue;
      }
      const hasCreds = await entry.store.hasSavedCredentials();
      if (!hasCreds) {
        entry.config = { ...entry.config, enabled: false };
        await entry.store.writeConfig(entry.config).catch(() => undefined);
        entry.phase = "disconnected";
        continue;
      }
      void this.connectEntry(entry, { isPairing: false }).catch((error: unknown) => {
        this.options.logger.warn("whatsapp_activate_connect_failed", {
          wispId: target.wispId,
          message: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }

  async getChannel(conversationId: string): Promise<WhatsAppChannelView> {
    const entry = await this.requireEntry(conversationId);
    return this.viewOf(entry);
  }

  async startPairing(request: StartWispWhatsAppPairingRequest): Promise<WhatsAppChannelView> {
    const entry = await this.requireEntry(request.conversationId);
    if (!entry.store.isSecureStorageAvailable()) {
      throw new WispBackendError(
        "secure_storage_unavailable",
        "Secure credential storage is unavailable on this device.",
      );
    }

    let pairingPhone: string | undefined;
    if (request.method === "pairing_code") {
      const normalized = normalizeWhatsAppPhone(request.phoneNumber ?? "");
      if (!normalized) {
        throw new WispBackendError(
          "invalid_request",
          "Enter the bot's phone number with country code (7 to 15 digits).",
        );
      }
      pairingPhone = normalized;
    }

    this.cancelReconnect(entry);
    await this.closeSession(entry);
    await entry.store.clearAuth();

    entry.config = {
      ...entry.config,
      enabled: false,
    };
    delete entry.config.phoneNumber;
    delete entry.config.accountName;
    await entry.store.writeConfig(entry.config);

    entry.phase = "pairing";
    entry.message = undefined;
    entry.reconnectAttempt = 0;
    entry.pairing = {
      method: request.method,
      ...(pairingPhone ? { phoneNumber: pairingPhone } : {}),
    };
    this.emit(entry);

    const connected = await this.connectEntry(entry, { isPairing: true });
    if (!connected || entry.generation !== connected.generation) {
      return this.viewOf(entry);
    }
    const { session, generation } = connected;

    if (request.method === "pairing_code" && pairingPhone) {
      try {
        const pairingCode = await session.requestPairingCode(pairingPhone);
        if (entry.generation === generation && entry.phase === "pairing") {
          entry.pairing = {
            method: "pairing_code",
            pairingCode,
            phoneNumber: pairingPhone,
          };
          this.emit(entry);
        }
      } catch (error) {
        if (entry.generation === generation) {
          await this.closeSession(entry);
          await entry.store.clearAuth();
          entry.phase = "error";
          entry.pairing = undefined;
          entry.message =
            error instanceof Error && error.message.trim()
              ? error.message
              : "Could not request a WhatsApp pairing code.";
          this.emit(entry);
        }
      }
    }

    return this.viewOf(entry);
  }

  async cancelPairing(conversationId: string): Promise<WhatsAppChannelView> {
    const entry = await this.requireEntry(conversationId);
    this.cancelReconnect(entry);
    await this.closeSession(entry);
    if (!entry.config.enabled) {
      await entry.store.clearAuth();
    }
    entry.pairing = undefined;
    entry.message = undefined;
    entry.phase = "disconnected";
    this.emit(entry);
    return this.viewOf(entry);
  }

  async disconnect(conversationId: string): Promise<WhatsAppChannelView> {
    const entry = await this.requireEntry(conversationId);
    this.cancelReconnect(entry);
    const active = entry.session;
    entry.generation += 1;
    entry.session = undefined;
    if (active) {
      if (entry.phase === "connected") {
        await active.logout().catch(() => undefined);
      }
      await active.close().catch(() => undefined);
    }
    await entry.store.clearAuth();
    entry.config = {
      schemaVersion: 1,
      enabled: false,
      allowedUsers: entry.config.allowedUsers,
    };
    await entry.store.writeConfig(entry.config);
    entry.phase = "disconnected";
    entry.pairing = undefined;
    entry.message = undefined;
    entry.reconnectAttempt = 0;
    entry.outboundIds.clear();
    entry.inboundIds.clear();
    this.emit(entry);
    return this.viewOf(entry);
  }

  async saveAllowlist(request: SaveWispWhatsAppAllowlistRequest): Promise<WhatsAppChannelView> {
    const entry = await this.requireEntry(request.conversationId);
    if (request.allowedUsers.length > MAX_WHATSAPP_ALLOWED_USERS) {
      throw new WispBackendError(
        "invalid_request",
        `At most ${MAX_WHATSAPP_ALLOWED_USERS} allowed numbers can be saved.`,
      );
    }
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const raw of request.allowedUsers) {
      const digits = normalizeWhatsAppPhone(raw);
      if (!digits) {
        throw new WispBackendError(
          "invalid_request",
          `Invalid phone number: ${JSON.stringify(raw)}. Use international digits (7 to 15 digits).`,
        );
      }
      if (!seen.has(digits)) {
        seen.add(digits);
        normalized.push(digits);
      }
    }
    entry.config = {
      ...entry.config,
      allowedUsers: normalized,
    };
    await entry.store.writeConfig(entry.config);
    this.emit(entry);
    return this.viewOf(entry);
  }

  /** Checks whether an inbound sender is authorized for a Wisp (fail-closed, resolving encrypted LID mappings). */
  async isAuthorizedSender(conversationId: string, senderId: string, senderAltId?: string): Promise<boolean> {
    const entry = await this.requireEntry(conversationId);
    if (isGroupOrBroadcastJid(senderId)) return false;
    return isAllowedWhatsAppSender({
      senderId,
      ...(senderAltId ? { senderAltId } : {}),
      allowedUsers: entry.config.allowedUsers,
      lookupLidMapping: (key) => entry.store.lookupLidMapping(key),
    });
  }

  /** Tears down any live socket and removes saved WhatsApp data when a Wisp is deleted. */
  async removeWisp(conversationId: string): Promise<void> {
    const entry = this.channels.get(conversationId);
    if (entry) {
      this.cancelReconnect(entry);
      await this.closeSession(entry);
      await entry.store.clearAll().catch(() => undefined);
      this.channels.delete(conversationId);
      return;
    }
    const target = this.options.resolveWisp(conversationId);
    if (target) {
      const store = new EncryptedWhatsAppAuthStore(target.configDirectory, this.options.encryption);
      await store.clearAll().catch(() => undefined);
    }
  }

  /** Tears down live sockets and saved auth for any Wisp no longer present in `activeConversationIds`. */
  async reconcile(activeConversationIds: ReadonlySet<string>): Promise<void> {
    const stale = Array.from(this.channels.keys()).filter((id) => !activeConversationIds.has(id));
    await Promise.all(stale.map((id) => this.removeWisp(id)));
  }

  /** Closes active sockets cleanly on server shutdown without deleting saved credentials. */
  async dispose(): Promise<void> {
    this.disposed = true;
    const entries = Array.from(this.channels.values());
    this.channels.clear();
    await Promise.all(
      entries.map(async (entry) => {
        this.cancelReconnect(entry);
        await this.closeSession(entry);
      }),
    );
  }

  private async requireEntry(conversationId: string): Promise<ChannelEntry> {
    const target = this.options.resolveWisp(conversationId);
    if (!target) {
      throw new WispBackendError("not_found", "Wisp not found.");
    }
    return this.loadEntry(target);
  }

  private async loadEntry(target: WhatsAppWispTarget): Promise<ChannelEntry> {
    const existing = this.channels.get(target.conversationId);
    if (existing) {
      existing.target = target;
      return existing;
    }
    const store = new EncryptedWhatsAppAuthStore(target.configDirectory, this.options.encryption);
    const config = await store.readConfig();
    const entry: ChannelEntry = {
      target,
      store,
      config,
      phase: "disconnected",
      reconnectAttempt: 0,
      generation: 0,
      outboundIds: new OutboundIdTracker(),
      inboundIds: new OutboundIdTracker(),
    };
    this.channels.set(target.conversationId, entry);
    return entry;
  }

  private async connectEntry(
    entry: ChannelEntry,
    options: { isPairing: boolean },
  ): Promise<{ session: WhatsAppSocketSession; generation: number } | undefined> {
    if (this.disposed) return undefined;
    const generation = ++entry.generation;
    if (!options.isPairing) {
      entry.phase = entry.reconnectAttempt > 0 ? "reconnecting" : "connecting";
      entry.pairing = undefined;
      this.emit(entry);
    }

    try {
      const session = await this.options.transport.connect({
        wispId: entry.target.wispId,
        authStore: entry.store,
        onConnectionUpdate: (update) => {
          void this.handleConnectionUpdate(entry, generation, update);
        },
        onMessage: (message) => {
          void this.handleInboundMessage(entry, generation, message);
        },
      });
      if (this.disposed || entry.generation !== generation) {
        await session.close().catch(() => undefined);
        return undefined;
      }
      entry.session = session;
      return { session, generation };
    } catch (error) {
      if (this.disposed || entry.generation !== generation) return undefined;
      entry.phase = "error";
      entry.pairing = undefined;
      entry.message =
        error instanceof Error && error.message.trim() ? error.message : "Could not start the WhatsApp connection.";
      this.emit(entry);
      return undefined;
    }
  }

  private async handleConnectionUpdate(
    entry: ChannelEntry,
    generation: number,
    update: WhatsAppConnectionUpdate,
  ): Promise<void> {
    if (this.disposed || entry.generation !== generation) return;

    if (update.qr && entry.phase === "pairing" && entry.pairing?.method === "qr") {
      entry.pairing = { method: "qr", qr: update.qr };
      entry.message = undefined;
      this.emit(entry);
      return;
    }

    if (update.connection === "open") {
      this.cancelReconnect(entry);
      const lastConnectedAt = new Date().toISOString();
      entry.config = {
        ...entry.config,
        enabled: true,
        ...(update.phoneNumber ? { phoneNumber: update.phoneNumber } : {}),
        ...(update.accountName ? { accountName: update.accountName } : {}),
        lastConnectedAt,
      };
      await entry.store.writeConfig(entry.config).catch((error: unknown) => {
        this.options.logger.warn("whatsapp_config_save_failed", {
          wispId: entry.target.wispId,
          message: error instanceof Error ? error.message : String(error),
        });
      });
      entry.phase = "connected";
      entry.pairing = undefined;
      entry.message = undefined;
      entry.reconnectAttempt = 0;
      this.emit(entry);
      return;
    }

    if (update.connection === "close") {
      const active = entry.session;
      entry.session = undefined;
      await active?.close().catch(() => undefined);

      if (update.loggedOut) {
        await entry.store.clearAuth().catch(() => undefined);
        entry.config = {
          schemaVersion: 1,
          enabled: false,
          allowedUsers: entry.config.allowedUsers,
        };
        await entry.store.writeConfig(entry.config).catch(() => undefined);
        entry.phase = "logged_out";
        entry.pairing = undefined;
        entry.message = "WhatsApp signed this device out. Pair again to reconnect.";
        entry.reconnectAttempt = 0;
        this.emit(entry);
        return;
      }

      // Baileys asks for an immediate socket restart (status 515) right after QR/code pairing completes.
      if (update.restartRequired) {
        entry.phase = "connecting";
        entry.message = undefined;
        this.emit(entry);
        void this.connectEntry(entry, { isPairing: false });
        return;
      }

      if (entry.phase === "pairing") {
        entry.phase = "error";
        entry.pairing = undefined;
        entry.message = update.disconnectReason || "WhatsApp pairing stopped before connecting. Try again.";
        this.emit(entry);
        return;
      }

      if (!entry.config.enabled) {
        entry.phase = "disconnected";
        entry.pairing = undefined;
        this.emit(entry);
        return;
      }

      entry.reconnectAttempt += 1;
      entry.phase = "reconnecting";
      entry.message = update.disconnectReason
        ? `Disconnected (${update.disconnectReason}). Reconnecting…`
        : "Disconnected from WhatsApp. Reconnecting…";
      this.emit(entry);

      const delay = this.reconnectDelayMs(entry.reconnectAttempt);
      this.cancelReconnect(entry);
      entry.reconnectTimer = setTimeout(() => {
        entry.reconnectTimer = undefined;
        if (this.disposed || entry.generation !== generation || !entry.config.enabled) return;
        void this.connectEntry(entry, { isPairing: false });
      }, delay);
    }
  }

  private async handleInboundMessage(
    entry: ChannelEntry,
    generation: number,
    message: WhatsAppInboundMessage,
  ): Promise<void> {
    if (this.disposed || entry.generation !== generation) return;
    // Bot mode only (ADR 053): ignore all own/echo messages, duplicate deliveries, and group/broadcast chats.
    if (message.fromMe || entry.outboundIds.has(message.messageId)) return;
    if (message.messageId) {
      if (entry.inboundIds.has(message.messageId)) return;
      // Record synchronously before any await so back-to-back duplicate deliveries cannot race.
      entry.inboundIds.remember(message.messageId);
    }
    if (message.isGroup || isGroupOrBroadcastJid(message.chatId)) return;

    const allowed = await isAllowedWhatsAppSender({
      senderId: message.senderId,
      ...(message.senderAltId ? { senderAltId: message.senderAltId } : {}),
      allowedUsers: entry.config.allowedUsers,
      lookupLidMapping: (key) => entry.store.lookupLidMapping(key),
    });
    if (!allowed) return;

    await this.authorizedMessageHandler?.(entry.target.conversationId, message);
  }

  private cancelReconnect(entry: ChannelEntry): void {
    if (entry.reconnectTimer !== undefined) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = undefined;
    }
  }

  private async closeSession(entry: ChannelEntry): Promise<void> {
    entry.generation += 1;
    const active = entry.session;
    entry.session = undefined;
    if (active) {
      await active.close().catch(() => undefined);
    }
  }

  private emit(entry: ChannelEntry): void {
    this.options.onChanged?.(this.viewOf(entry));
  }

  private viewOf(entry: ChannelEntry): WhatsAppChannelView {
    return {
      conversationId: entry.target.conversationId,
      phase: entry.phase,
      ...(entry.config.phoneNumber ? { phoneNumber: entry.config.phoneNumber } : {}),
      ...(entry.config.accountName ? { accountName: entry.config.accountName } : {}),
      allowedUsers: [...entry.config.allowedUsers],
      ...(entry.pairing ? { pairing: { ...entry.pairing } } : {}),
      ...(entry.message ? { message: entry.message } : {}),
      secureStorageAvailable: entry.store.isSecureStorageAvailable(),
      ...(entry.config.lastConnectedAt ? { lastConnectedAt: entry.config.lastConnectedAt } : {}),
    };
  }
}
