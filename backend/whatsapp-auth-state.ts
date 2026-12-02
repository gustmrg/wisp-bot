import { mkdir, readFile, rm, stat, unlink } from "node:fs/promises";
import path from "node:path";

import type {
  AuthenticationCreds,
  AuthenticationState,
  SignalDataSet,
  SignalDataTypeMap,
} from "@whiskeysockets/baileys" with { "resolution-mode": "import" };

import { normalizeWhatsAppPhone } from "../shared/whatsapp.js";
import { writeFileAtomically } from "./atomic-file.js";
import { WispBackendError } from "./backend-error.js";
import type { EncryptionService } from "./encrypted-credential-store.js";

const WHATSAPP_DIRECTORY = "whatsapp";
const AUTH_DIRECTORY = "auth";
const CONFIG_FILE = "config.json";
const CREDS_KEY = "creds";

interface EncryptedAuthRecord {
  schemaVersion: 1;
  payload: string;
}

export interface PersistedWhatsAppConfig {
  schemaVersion: 1;
  enabled: boolean;
  allowedUsers: string[];
  phoneNumber?: string;
  accountName?: string;
  lastConnectedAt?: string;
}

export interface WhatsAppAuthCodec {
  replacer: (key: string, value: unknown) => unknown;
  reviver: (key: string, value: unknown) => unknown;
  initAuthCreds: () => AuthenticationCreds;
  decodeAppStateSyncKey: (value: unknown) => unknown;
}

let defaultCodecPromise: Promise<WhatsAppAuthCodec> | undefined;

async function loadBaileysCodec(): Promise<WhatsAppAuthCodec> {
  if (!defaultCodecPromise) {
    defaultCodecPromise = import("@whiskeysockets/baileys").then((baileys) => ({
      replacer: baileys.BufferJSON.replacer,
      reviver: baileys.BufferJSON.reviver,
      initAuthCreds: baileys.initAuthCreds,
      decodeAppStateSyncKey: (value) =>
        baileys.proto.Message.AppStateSyncKeyData.fromObject(value as Record<string, unknown>),
    }));
  }
  return defaultCodecPromise;
}

function safeAuthFileName(key: string): string {
  return `${key.replace(/[^a-zA-Z0-9._-]/g, "_")}.enc.json`;
}

function defaultConfig(): PersistedWhatsAppConfig {
  return { schemaVersion: 1, enabled: false, allowedUsers: [] };
}

function normalizeConfig(value: unknown): PersistedWhatsAppConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return defaultConfig();
  const record = value as Record<string, unknown>;
  const rawAllowed = Array.isArray(record.allowedUsers) ? record.allowedUsers : [];
  const allowedUsers = Array.from(
    new Set(
      rawAllowed
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => normalizeWhatsAppPhone(entry))
        .filter((entry): entry is string => entry !== null),
    ),
  );
  const phoneNumber =
    typeof record.phoneNumber === "string" ? (normalizeWhatsAppPhone(record.phoneNumber) ?? undefined) : undefined;
  const accountName =
    typeof record.accountName === "string" && record.accountName.trim() ? record.accountName.trim() : undefined;
  const lastConnectedAt =
    typeof record.lastConnectedAt === "string" && record.lastConnectedAt.trim()
      ? record.lastConnectedAt.trim()
      : undefined;
  return {
    schemaVersion: 1,
    enabled: record.enabled === true,
    allowedUsers,
    ...(phoneNumber ? { phoneNumber } : {}),
    ...(accountName ? { accountName } : {}),
    ...(lastConnectedAt ? { lastConnectedAt } : {}),
  };
}

/**
 * Per-Wisp WhatsApp config and AES-256-GCM encrypted Baileys auth state (ADR 053).
 * Lives under `<wispConfigDirectory>/whatsapp/` outside the Wisp workspace.
 */
export class EncryptedWhatsAppAuthStore {
  readonly rootDirectory: string;
  readonly authDirectory: string;
  private readonly configPath: string;
  private readonly encryption: EncryptionService;
  private readonly codecLoader: () => Promise<WhatsAppAuthCodec>;
  private readonly fileChains = new Map<string, Promise<void>>();

  constructor(
    wispConfigDirectory: string,
    encryption: EncryptionService,
    codecLoader: () => Promise<WhatsAppAuthCodec> = loadBaileysCodec,
  ) {
    this.rootDirectory = path.join(wispConfigDirectory, WHATSAPP_DIRECTORY);
    this.authDirectory = path.join(this.rootDirectory, AUTH_DIRECTORY);
    this.configPath = path.join(this.rootDirectory, CONFIG_FILE);
    this.encryption = encryption;
    this.codecLoader = codecLoader;
  }

  isSecureStorageAvailable(): boolean {
    return this.encryption.isAvailable();
  }

  async readConfig(): Promise<PersistedWhatsAppConfig> {
    try {
      const parsed = JSON.parse(await readFile(this.configPath, "utf8")) as unknown;
      return normalizeConfig(parsed);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaultConfig();
      throw error;
    }
  }

  async writeConfig(config: PersistedWhatsAppConfig): Promise<void> {
    await this.enqueueFile(this.configPath, async () => {
      await writeFileAtomically(this.configPath, `${JSON.stringify(normalizeConfig(config), null, 2)}\n`);
    });
  }

  async hasSavedCredentials(): Promise<boolean> {
    const credsPath = path.join(this.authDirectory, safeAuthFileName(CREDS_KEY));
    try {
      const info = await stat(credsPath);
      return info.isFile();
    } catch {
      return false;
    }
  }

  /** Reads an encrypted `lid-mapping-<mappingKey>` entry for sender allowlist resolution without loading Baileys. */
  async lookupLidMapping(mappingKey: string): Promise<string | null> {
    const filePath = path.join(this.authDirectory, safeAuthFileName(`lid-mapping-${mappingKey}`));
    const value = await this.enqueueFile(filePath, async () => {
      try {
        const raw = JSON.parse(await readFile(filePath, "utf8")) as Partial<EncryptedAuthRecord>;
        if (raw.schemaVersion !== 1 || typeof raw.payload !== "string") return null;
        if (!this.encryption.isAvailable()) return null;
        return JSON.parse(this.encryption.decrypt(Buffer.from(raw.payload, "base64"))) as unknown;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    });
    return typeof value === "string" && value.trim() ? value.trim() : null;
  }

  /** Loads or initializes a Baileys `AuthenticationState` backed by encrypted per-key files. */
  async loadAuthState(): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
    this.assertEncryptionAvailable();
    const codec = await this.codecLoader();
    await mkdir(this.authDirectory, { recursive: true, mode: 0o700 });
    const creds = ((await this.readEncrypted(CREDS_KEY, codec)) as AuthenticationCreds | null) ?? codec.initAuthCreds();
    const state: AuthenticationState = {
      creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(
          type: T,
          ids: string[],
        ): Promise<{ [id: string]: SignalDataTypeMap[T] }> => {
          const result: Record<string, SignalDataTypeMap[T]> = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = await this.readEncrypted(`${type}-${id}`, codec);
              if (type === "app-state-sync-key" && value) {
                value = codec.decodeAppStateSyncKey(value);
              }
              if (value !== null) {
                result[id] = value as SignalDataTypeMap[T];
              }
            }),
          );
          return result;
        },
        set: async (data: SignalDataSet): Promise<void> => {
          const tasks: Array<Promise<void>> = [];
          for (const category of Object.keys(data) as Array<keyof SignalDataSet>) {
            const entries = data[category];
            if (!entries) continue;
            for (const [id, value] of Object.entries(entries)) {
              const key = `${category}-${id}`;
              tasks.push(value ? this.writeEncrypted(key, value, codec) : this.deleteEncrypted(key));
            }
          }
          await Promise.all(tasks);
        },
        clear: async (): Promise<void> => {
          await this.clearAuth();
        },
      },
    };
    return {
      state,
      saveCreds: () => this.writeEncrypted(CREDS_KEY, creds, codec),
    };
  }

  /** Deletes only the encrypted Baileys auth directory, keeping config/allowlist intact. */
  async clearAuth(): Promise<void> {
    await Promise.allSettled(Array.from(this.fileChains.values()));
    await rm(this.authDirectory, { recursive: true, force: true });
  }

  /** Deletes all WhatsApp config and encrypted auth state for this Wisp. */
  async clearAll(): Promise<void> {
    await Promise.allSettled(Array.from(this.fileChains.values()));
    await rm(this.rootDirectory, { recursive: true, force: true });
  }

  private async readEncrypted(key: string, codec: WhatsAppAuthCodec): Promise<unknown | null> {
    const filePath = path.join(this.authDirectory, safeAuthFileName(key));
    return this.enqueueFile(filePath, async () => {
      try {
        const raw = JSON.parse(await readFile(filePath, "utf8")) as Partial<EncryptedAuthRecord>;
        if (raw.schemaVersion !== 1 || typeof raw.payload !== "string") {
          throw new Error("Unsupported WhatsApp auth record.");
        }
        this.assertEncryptionAvailable();
        const plaintext = this.encryption.decrypt(Buffer.from(raw.payload, "base64"));
        return JSON.parse(plaintext, codec.reviver);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    });
  }

  private async writeEncrypted(key: string, data: unknown, codec: WhatsAppAuthCodec): Promise<void> {
    const filePath = path.join(this.authDirectory, safeAuthFileName(key));
    await this.enqueueFile(filePath, async () => {
      this.assertEncryptionAvailable();
      const json = JSON.stringify(data, codec.replacer);
      const payload = this.encryption.encrypt(json).toString("base64");
      const record: EncryptedAuthRecord = { schemaVersion: 1, payload };
      await writeFileAtomically(filePath, `${JSON.stringify(record)}\n`);
    });
  }

  private async deleteEncrypted(key: string): Promise<void> {
    const filePath = path.join(this.authDirectory, safeAuthFileName(key));
    await this.enqueueFile(filePath, async () => {
      try {
        await unlink(filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    });
  }

  private enqueueFile<T>(filePath: string, operation: () => Promise<T>): Promise<T> {
    const current = this.fileChains.get(filePath) ?? Promise.resolve();
    const result = current.then(operation, operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.fileChains.set(filePath, tail);
    void tail.finally(() => {
      if (this.fileChains.get(filePath) === tail) {
        this.fileChains.delete(filePath);
      }
    });
    return result;
  }

  private assertEncryptionAvailable(): void {
    if (!this.encryption.isAvailable()) {
      throw new WispBackendError(
        "secure_storage_unavailable",
        "Secure credential storage is unavailable on this device.",
      );
    }
  }
}
