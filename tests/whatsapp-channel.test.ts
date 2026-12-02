import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { registerWhatsAppHandlers } from "../backend/handlers/register-whatsapp-handlers.js";
import type { HandlerListener, HandlerRouter } from "../backend/handlers/guarded-handlers.js";
import type { EncryptionService } from "../backend/encrypted-credential-store.js";
import { StructuredLogger } from "../backend/structured-logger.js";
import { isAllowedWhatsAppSender, isGroupOrBroadcastJid } from "../backend/whatsapp-allowlist.js";
import { EncryptedWhatsAppAuthStore, type WhatsAppAuthCodec } from "../backend/whatsapp-auth-state.js";
import { OutboundIdTracker, SerializedSendQueue, splitWhatsAppMessage } from "../backend/whatsapp-outbound.js";
import { WhatsAppService, type WhatsAppWispTarget } from "../backend/whatsapp-service.js";
import type {
  WhatsAppConnectionUpdate,
  WhatsAppConnectOptions,
  WhatsAppInboundMessage,
  WhatsAppSocketSession,
  WhatsAppTransport,
} from "../backend/whatsapp-transport.js";
import { WISP_IPC_CHANNELS } from "../shared/contracts.js";
import { formatWhatsAppPhone, normalizeWhatsAppPhone, type WhatsAppChannelView } from "../shared/whatsapp.js";

function createTestEncryption(available = true): EncryptionService {
  const prefix = "enc:v1:";
  return {
    isAvailable: () => available,
    encrypt: (value: string) => Buffer.from(`${prefix}${Buffer.from(value, "utf8").toString("base64")}`, "utf8"),
    decrypt: (value: Buffer) => {
      const raw = value.toString("utf8");
      if (!raw.startsWith(prefix)) throw new Error("Invalid ciphertext");
      return Buffer.from(raw.slice(prefix.length), "base64").toString("utf8");
    },
  };
}

function createTestCodec(): WhatsAppAuthCodec {
  return {
    replacer: (_key, value) => {
      if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
        return { __type: "Buffer", data: Buffer.from(value).toString("base64") };
      }
      return value;
    },
    reviver: (_key, value) => {
      if (value && typeof value === "object" && (value as { __type?: unknown }).__type === "Buffer") {
        return Buffer.from((value as { data: string }).data, "base64");
      }
      return value;
    },
    initAuthCreds: () =>
      ({
        noiseKey: { public: Buffer.from("pub-noise"), private: Buffer.from("priv-noise") },
        registrationId: 42,
        advSecretKey: "top-secret-adv-key",
        registered: false,
      }) as ReturnType<WhatsAppAuthCodec["initAuthCreds"]>,
    decodeAppStateSyncKey: (value) => value,
  };
}

interface ControlledSocket {
  options: WhatsAppConnectOptions;
  closed: boolean;
  loggedOut: boolean;
  pairingCodeRequests: string[];
  sentTexts: Array<{ chatId: string; text: string }>;
  typingUpdates: Array<{ chatId: string; active: boolean }>;
  emitConnection: (update: WhatsAppConnectionUpdate) => void;
  emitMessage: (message: WhatsAppInboundMessage) => void;
}

function createControlledTransport(options?: { pairingCode?: string; failPairingCode?: Error }) {
  const connections: ControlledSocket[] = [];
  let outboundCounter = 0;
  const transport: WhatsAppTransport = {
    connect: async (connectOptions: WhatsAppConnectOptions): Promise<WhatsAppSocketSession> => {
      const record: ControlledSocket = {
        options: connectOptions,
        closed: false,
        loggedOut: false,
        pairingCodeRequests: [],
        sentTexts: [],
        typingUpdates: [],
        emitConnection: (update) => connectOptions.onConnectionUpdate(update),
        emitMessage: (message) => connectOptions.onMessage?.(message),
      };
      connections.push(record);
      return {
        requestPairingCode: async (phone) => {
          record.pairingCodeRequests.push(phone);
          if (options?.failPairingCode) throw options.failPairingCode;
          return options?.pairingCode ?? "ABCD-1234";
        },
        sendText: async (chatId, text) => {
          record.sentTexts.push({ chatId, text });
          outboundCounter += 1;
          return { messageId: `out-${outboundCounter}` };
        },
        sendTyping: async (chatId, active) => {
          record.typingUpdates.push({ chatId, active });
        },
        logout: async () => {
          record.loggedOut = true;
        },
        close: async () => {
          record.closed = true;
        },
      };
    },
  };
  return { transport, connections };
}

const tempDirectories: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wisp-whatsapp-test-"));
  tempDirectories.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirectories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("WhatsApp phone normalization and allowlist", () => {
  it("normalizes international phone numbers and rejects invalid values", () => {
    expect(normalizeWhatsAppPhone("+55 (11) 99999-1234")).toBe("5511999991234");
    expect(normalizeWhatsAppPhone("5511999991234:12@s.whatsapp.net")).toBe("5511999991234");
    expect(normalizeWhatsAppPhone("123")).toBeNull();
    expect(normalizeWhatsAppPhone("alice@s.whatsapp.net")).toBeNull();
    expect(formatWhatsAppPhone("5511999991234")).toBe("+5511999991234");
  });

  it("denies every sender when the allowlist is empty (fail-closed)", async () => {
    expect(
      await isAllowedWhatsAppSender({
        senderId: "5511999991234@s.whatsapp.net",
        allowedUsers: [],
      }),
    ).toBe(false);
  });

  it("matches direct phone JIDs, multi-device LID mappings, and alternate JIDs", async () => {
    const lidMap = new Map<string, string>([
      ["123456789012345_reverse", "5511999991234"],
      ["5511999991234", "123456789012345"],
    ]);
    const lookup = (key: string) => lidMap.get(key) ?? null;

    expect(
      await isAllowedWhatsAppSender({
        senderId: "123456789012345@lid",
        allowedUsers: ["5511999991234"],
        lookupLidMapping: lookup,
      }),
    ).toBe(true);

    expect(
      await isAllowedWhatsAppSender({
        senderId: "999999999999999@lid",
        senderAltId: "5511999991234@s.whatsapp.net",
        allowedUsers: ["5511999991234"],
      }),
    ).toBe(true);

    expect(
      await isAllowedWhatsAppSender({
        senderId: "5511888880000@s.whatsapp.net",
        allowedUsers: ["5511999991234"],
        lookupLidMapping: lookup,
      }),
    ).toBe(false);
  });

  it("identifies group and broadcast JIDs", () => {
    expect(isGroupOrBroadcastJid("120363012345678901@g.us")).toBe(true);
    expect(isGroupOrBroadcastJid("status@broadcast")).toBe(true);
    expect(isGroupOrBroadcastJid("5511999991234@s.whatsapp.net")).toBe(false);
  });
});

describe("WhatsApp outbound primitives", () => {
  it("evicts oldest message IDs in FIFO order when cap is exceeded", () => {
    const tracker = new OutboundIdTracker(2);
    tracker.remember("m1");
    tracker.remember("m2");
    tracker.remember("m3");
    expect(tracker.has("m1")).toBe(false);
    expect(tracker.has("m2")).toBe(true);
    expect(tracker.has("m3")).toBe(true);
    expect(tracker.size()).toBe(2);
  });

  it("serializes sends and times out hung calls without blocking the next send", async () => {
    const queue = new SerializedSendQueue(30);
    const order: string[] = [];

    const first = queue.enqueue(async () => {
      order.push("start-1");
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push("end-1");
      return "ok-1";
    });
    const hung = queue.enqueue(
      () =>
        new Promise<string>(() => {
          order.push("start-hung");
        }),
      25,
    );
    const afterHung = queue.enqueue(async () => {
      order.push("start-3");
      return "ok-3";
    });

    await expect(first).resolves.toBe("ok-1");
    await expect(hung).rejects.toThrow("timed out");
    await expect(afterHung).resolves.toBe("ok-3");
    expect(order).toEqual(["start-1", "end-1", "start-hung", "start-3"]);
  });

  it("splits long replies on newline and word boundaries", () => {
    const chunks = splitWhatsAppMessage("alpha beta\ngamma delta epsilon", 12);
    expect(chunks).toEqual(["alpha beta", "gamma delta", "epsilon"]);
  });
});

describe("EncryptedWhatsAppAuthStore", () => {
  it("encrypts creds and Signal keys on disk without writing plaintext secrets", async () => {
    const dir = await createTempDir();
    const store = new EncryptedWhatsAppAuthStore(dir, createTestEncryption(true), async () => createTestCodec());

    const { state, saveCreds } = await store.loadAuthState();
    await saveCreds();
    await state.keys.set({
      "lid-mapping": { "987654321_reverse": "5511999991234" },
      session: { "5511999991234.0": Buffer.from("signal-session-secret") },
    });

    expect(await store.hasSavedCredentials()).toBe(true);
    const files = await readdir(store.authDirectory);
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const file of files) {
      const raw = await readFile(path.join(store.authDirectory, file), "utf8");
      expect(raw).not.toContain("top-secret-adv-key");
      expect(raw).not.toContain("signal-session-secret");
      expect(raw).not.toContain("5511999991234");
    }

    expect(await store.lookupLidMapping("987654321_reverse")).toBe("5511999991234");
    const reloaded = await store.loadAuthState();
    expect(reloaded.state.creds.advSecretKey).toBe("top-secret-adv-key");
    const sessions = await reloaded.state.keys.get("session", ["5511999991234.0"]);
    expect(Buffer.from(sessions["5511999991234.0"]!).toString("utf8")).toBe("signal-session-secret");

    await store.writeConfig({ schemaVersion: 1, enabled: true, allowedUsers: ["5511999991234"] });
    await store.clearAuth();
    expect(await store.hasSavedCredentials()).toBe(false);
    expect((await store.readConfig()).allowedUsers).toEqual(["5511999991234"]);
  });

  it("refuses to persist WhatsApp auth state when secure storage is unavailable", async () => {
    const dir = await createTempDir();
    const store = new EncryptedWhatsAppAuthStore(dir, createTestEncryption(false), async () => createTestCodec());
    await expect(store.loadAuthState()).rejects.toThrow("Secure credential storage is unavailable");
  });
});

describe("WhatsAppService", () => {
  async function createHarness(options?: {
    secureStorageAvailable?: boolean;
    pairingCode?: string;
    failPairingCode?: Error;
    onAuthorizedMessage?: (conversationId: string, message: WhatsAppInboundMessage) => void;
  }) {
    const root = await createTempDir();
    const wispA: WhatsAppWispTarget = {
      conversationId: "wisp-a",
      wispId: "wisp-a",
      configDirectory: path.join(root, "wisp-a"),
    };
    const wispB: WhatsAppWispTarget = {
      conversationId: "wisp-b",
      wispId: "wisp-b",
      configDirectory: path.join(root, "wisp-b"),
    };
    const targets = new Map<string, WhatsAppWispTarget>([
      [wispA.conversationId, wispA],
      [wispB.conversationId, wispB],
    ]);
    const events: WhatsAppChannelView[] = [];
    const { transport, connections } = createControlledTransport({
      ...(options?.pairingCode ? { pairingCode: options.pairingCode } : {}),
      ...(options?.failPairingCode ? { failPairingCode: options.failPairingCode } : {}),
    });
    const service = new WhatsAppService({
      encryption: createTestEncryption(options?.secureStorageAvailable ?? true),
      logger: new StructuredLogger({ info: () => undefined, warn: () => undefined }),
      transport,
      resolveWisp: (id) => targets.get(id),
      listWisps: () => Array.from(targets.values()),
      onChanged: (view) => events.push(view),
      ...(options?.onAuthorizedMessage ? { onAuthorizedMessage: options.onAuthorizedMessage } : {}),
      reconnectDelayMs: () => 15,
      chunkDelayMs: 0,
    });
    return { service, connections, events, targets, wispA, wispB };
  }

  it("runs QR pairing, handles 515 restartRequired, connects, and disconnects cleanly", async () => {
    const { service, connections, events } = await createHarness();
    await service.saveAllowlist({ conversationId: "wisp-a", allowedUsers: ["+55 11 99999-1111"] });

    const started = await service.startPairing({ conversationId: "wisp-a", method: "qr" });
    expect(started.phase).toBe("pairing");
    expect(connections).toHaveLength(1);

    connections[0]!.emitConnection({ qr: "qr-payload-1" });
    expect((await service.getChannel("wisp-a")).pairing).toEqual({ method: "qr", qr: "qr-payload-1" });

    // Baileys post-scan handshake restart (status 515) reconnects cleanly without wiping credentials.
    connections[0]!.emitConnection({ connection: "close", restartRequired: true, disconnectStatusCode: 515 });
    await vi.waitFor(() => expect(connections).toHaveLength(2));

    connections[1]!.emitConnection({
      connection: "open",
      phoneNumber: "5511988880000",
      accountName: "Atlas Bot",
    });
    await vi.waitFor(async () => expect((await service.getChannel("wisp-a")).phase).toBe("connected"));

    const connected = await service.getChannel("wisp-a");
    expect(connected.phoneNumber).toBe("5511988880000");
    expect(connected.accountName).toBe("Atlas Bot");
    expect(connected.pairing).toBeUndefined();
    expect(connected.allowedUsers).toEqual(["5511999991111"]);

    const disconnected = await service.disconnect("wisp-a");
    expect(disconnected.phase).toBe("disconnected");
    expect(disconnected.phoneNumber).toBeUndefined();
    expect(disconnected.allowedUsers).toEqual(["5511999991111"]);
    expect(connections[1]!.loggedOut).toBe(true);
    expect(connections[1]!.closed).toBe(true);
    expect(events.some((event) => event.phase === "connected")).toBe(true);
    await service.dispose();
  });

  it("pairs with an 8-digit phone code and cancels pairing cleanly", async () => {
    const { service, connections } = await createHarness({ pairingCode: "1234-5678" });

    await expect(
      service.startPairing({ conversationId: "wisp-a", method: "pairing_code", phoneNumber: "bad" }),
    ).rejects.toThrow("phone number");

    const pairing = await service.startPairing({
      conversationId: "wisp-a",
      method: "pairing_code",
      phoneNumber: "+55 11 98888-7777",
    });
    expect(pairing.phase).toBe("pairing");
    expect(pairing.pairing).toEqual({
      method: "pairing_code",
      pairingCode: "1234-5678",
      phoneNumber: "5511988887777",
    });
    expect(connections[0]!.pairingCodeRequests).toEqual(["5511988887777"]);

    const canceled = await service.cancelPairing("wisp-a");
    expect(canceled.phase).toBe("disconnected");
    expect(canceled.pairing).toBeUndefined();
    expect(connections[0]!.closed).toBe(true);
    await service.dispose();
  });

  it("reconnects on transient drop and stops with logged_out on 401", async () => {
    const { service, connections } = await createHarness();
    await service.startPairing({ conversationId: "wisp-a", method: "qr" });
    connections[0]!.emitConnection({ connection: "open", phoneNumber: "5511900001111" });
    await vi.waitFor(async () => expect((await service.getChannel("wisp-a")).phase).toBe("connected"));

    connections[0]!.emitConnection({ connection: "close", disconnectReason: "network_drop" });
    await vi.waitFor(async () => expect((await service.getChannel("wisp-a")).phase).toBe("reconnecting"));
    await vi.waitFor(() => expect(connections).toHaveLength(2));

    connections[1]!.emitConnection({ connection: "open", phoneNumber: "5511900001111" });
    await vi.waitFor(async () => expect((await service.getChannel("wisp-a")).phase).toBe("connected"));

    connections[1]!.emitConnection({ connection: "close", loggedOut: true, disconnectStatusCode: 401 });
    await vi.waitFor(async () => expect((await service.getChannel("wisp-a")).phase).toBe("logged_out"));
    expect((await service.getChannel("wisp-a")).message).toContain("signed this device out");
    await service.dispose();
  });

  it("enforces fail-closed allowlist, drops fromMe and groups, and keeps two Wisps isolated", async () => {
    const received: Array<{ conversationId: string; messageId: string }> = [];
    const { service, connections, targets } = await createHarness({
      onAuthorizedMessage: (conversationId, message) => {
        received.push({ conversationId, messageId: message.messageId });
      },
    });

    await service.startPairing({ conversationId: "wisp-a", method: "qr" });
    await service.startPairing({ conversationId: "wisp-b", method: "qr" });
    connections[0]!.emitConnection({ connection: "open", phoneNumber: "5511900000001" });
    connections[1]!.emitConnection({ connection: "open", phoneNumber: "5511900000002" });
    await vi.waitFor(async () => expect((await service.getChannel("wisp-b")).phase).toBe("connected"));

    // Empty allowlist on wisp-a drops everything.
    connections[0]!.emitMessage({
      messageId: "m-unallowed",
      chatId: "5511977771111@s.whatsapp.net",
      senderId: "5511977771111@s.whatsapp.net",
      fromMe: false,
      isGroup: false,
      text: "hello",
      timestampMs: Date.now(),
    });

    await service.saveAllowlist({ conversationId: "wisp-a", allowedUsers: ["+55 11 97777-1111"] });

    // Own/echo messages and group chats are always dropped in bot mode.
    connections[0]!.emitMessage({
      messageId: "m-echo",
      chatId: "5511977771111@s.whatsapp.net",
      senderId: "5511977771111@s.whatsapp.net",
      fromMe: true,
      isGroup: false,
      text: "bot reply",
      timestampMs: Date.now(),
    });
    connections[0]!.emitMessage({
      messageId: "m-group",
      chatId: "120363012345@g.us",
      senderId: "5511977771111@s.whatsapp.net",
      fromMe: false,
      isGroup: true,
      text: "in group",
      timestampMs: Date.now(),
    });
    // Authorized DM arriving as opaque LID with remoteJidAlt passes on wisp-a, not wisp-b.
    connections[0]!.emitMessage({
      messageId: "m-ok",
      chatId: "111222333444@lid",
      senderId: "111222333444@lid",
      senderAltId: "5511977771111@s.whatsapp.net",
      fromMe: false,
      isGroup: false,
      text: "hi atlas",
      timestampMs: Date.now(),
    });
    connections[1]!.emitMessage({
      messageId: "m-other-wisp",
      chatId: "5511977771111@s.whatsapp.net",
      senderId: "5511977771111@s.whatsapp.net",
      fromMe: false,
      isGroup: false,
      text: "hi forge",
      timestampMs: Date.now(),
    });

    await vi.waitFor(() => expect(received).toEqual([{ conversationId: "wisp-a", messageId: "m-ok" }]));

    // Removing wisp-a tears down only wisp-a and leaves wisp-b connected.
    targets.delete("wisp-a");
    await service.reconcile(new Set(["wisp-b"]));
    expect(connections[0]!.closed).toBe(true);
    expect(connections[1]!.closed).toBe(false);
    expect((await service.getChannel("wisp-b")).phase).toBe("connected");

    await service.dispose();
    expect(connections[1]!.closed).toBe(true);
  });

  it("validates requests and authorization in guarded handlers", async () => {
    const { service } = await createHarness();
    const listeners = new Map<string, HandlerListener>();
    const router: HandlerRouter = {
      handle: (channel, listener) => void listeners.set(channel, listener),
      removeHandler: (channel) => void listeners.delete(channel),
    };
    const registration = registerWhatsAppHandlers(router, service, (event) => event.sender.id === 1);

    const unauthorized = await listeners.get(WISP_IPC_CHANNELS.getWispWhatsApp)!(
      { sender: { id: 2 } },
      { conversationId: "wisp-a" },
    );
    expect(unauthorized.ok).toBe(false);

    const okGet = await listeners.get(WISP_IPC_CHANNELS.getWispWhatsApp)!(
      { sender: { id: 1 } },
      { conversationId: "wisp-a" },
    );
    expect(okGet.ok).toBe(true);

    const invalidMethod = await listeners.get(WISP_IPC_CHANNELS.startWispWhatsAppPairing)!(
      { sender: { id: 1 } },
      { conversationId: "wisp-a", method: "self-chat" },
    );
    expect(invalidMethod.ok).toBe(false);

    registration.dispose();
    await service.dispose();
  });

  it("auto-reconnects enabled Wisps with saved encrypted credentials on activate", async () => {
    const root = await createTempDir();
    const wispA: WhatsAppWispTarget = {
      conversationId: "wisp-a",
      wispId: "wisp-a",
      configDirectory: path.join(root, "wisp-a"),
    };
    const wispB: WhatsAppWispTarget = {
      conversationId: "wisp-b",
      wispId: "wisp-b",
      configDirectory: path.join(root, "wisp-b"),
    };
    const encryption = createTestEncryption(true);
    const storeA = new EncryptedWhatsAppAuthStore(wispA.configDirectory, encryption, async () => createTestCodec());
    const { saveCreds } = await storeA.loadAuthState();
    await saveCreds();
    await storeA.writeConfig({ schemaVersion: 1, enabled: true, allowedUsers: ["5511999990001"] });

    const { transport, connections } = createControlledTransport();
    const service = new WhatsAppService({
      encryption,
      logger: new StructuredLogger({ info: () => undefined, warn: () => undefined }),
      transport,
      resolveWisp: (id) => (id === "wisp-a" ? wispA : id === "wisp-b" ? wispB : undefined),
      listWisps: () => [wispA, wispB],
    });

    await service.activate();
    await vi.waitFor(() => expect(connections).toHaveLength(1));
    expect(connections[0]!.options.wispId).toBe("wisp-a");

    connections[0]!.emitConnection({ connection: "open", phoneNumber: "5511988881111" });
    await vi.waitFor(async () => expect((await service.getChannel("wisp-a")).phase).toBe("connected"));
    expect((await service.getChannel("wisp-b")).phase).toBe("disconnected");

    await service.dispose();
    expect(await storeA.hasSavedCredentials()).toBe(true);
  });

  it("chunks long outbound replies, ignores duplicate inbound IDs, and skips sends when disconnected", async () => {
    const received: string[] = [];
    const { service, connections } = await createHarness({
      onAuthorizedMessage: (_conversationId, message) => {
        received.push(message.messageId);
      },
    });
    await service.saveAllowlist({ conversationId: "wisp-a", allowedUsers: ["5511977771111"] });

    // Sending while disconnected is a safe no-op.
    await service.sendText("wisp-a", "5511977771111@s.whatsapp.net", "ignored");

    await service.startPairing({ conversationId: "wisp-a", method: "qr" });
    connections[0]!.emitConnection({ connection: "open", phoneNumber: "5511900000001" });
    await vi.waitFor(async () => expect((await service.getChannel("wisp-a")).phase).toBe("connected"));

    const longReply = `${"a".repeat(3000)}\n${"b".repeat(3000)}`;
    await service.sendText("wisp-a", "5511977771111@s.whatsapp.net", longReply);
    expect(connections[0]!.sentTexts).toHaveLength(2);
    expect(connections[0]!.sentTexts[0]!.text).toBe("a".repeat(3000));
    expect(connections[0]!.sentTexts[1]!.text).toBe("b".repeat(3000));

    // Redelivering the same inbound messageId is deduplicated.
    const dm: WhatsAppInboundMessage = {
      messageId: "dup-1",
      chatId: "5511977771111@s.whatsapp.net",
      senderId: "5511977771111@s.whatsapp.net",
      fromMe: false,
      isGroup: false,
      text: "hello twice",
      timestampMs: Date.now(),
    };
    connections[0]!.emitMessage(dm);
    connections[0]!.emitMessage(dm);
    await vi.waitFor(() => expect(received).toEqual(["dup-1"]));

    await service.dispose();
  });
});
