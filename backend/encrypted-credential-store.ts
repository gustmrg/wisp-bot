import { readFile, stat } from "node:fs/promises";

import type { CreateModelRuntimeOptions } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

import { WispBackendError } from "./backend-error.js";
import { writeFileAtomically } from "./atomic-file.js";

type CredentialStore = NonNullable<CreateModelRuntimeOptions["credentials"]>;
type Credential = Exclude<Awaited<ReturnType<CredentialStore["read"]>>, undefined>;
type CredentialInfo = Awaited<ReturnType<CredentialStore["list"]>>[number];
type AuthOperationOptions = Parameters<CredentialStore["read"]>[1];

export interface EncryptionService {
  isAvailable(): boolean;
  encrypt(value: string): Buffer;
  decrypt(value: Buffer): string;
}

interface EncryptedCredentialFile {
  schemaVersion: 1;
  payload: string;
}

type CredentialMap = Record<string, Credential>;

function throwIfAborted(options?: AuthOperationOptions): void {
  options?.signal?.throwIfAborted();
}

function isCredential(value: unknown): value is Credential {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.type === "api_key") {
    return (
      (candidate.key === undefined || typeof candidate.key === "string") &&
      (candidate.env === undefined || (candidate.env !== null && typeof candidate.env === "object"))
    );
  }
  return (
    candidate.type === "oauth" &&
    typeof candidate.access === "string" &&
    typeof candidate.refresh === "string" &&
    typeof candidate.expires === "number"
  );
}

function normalizeCredentials(value: unknown): CredentialMap {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, Credential] => isCredential(entry[1])),
  );
}

interface CredentialCacheEntry {
  /** Parsed ciphertext bytes from disk; decrypted on read so plaintext never lingers in memory. */
  payload: Buffer;
  mtimeMs: number;
  size: number;
}

export interface EncryptedCredentialStoreOptions {
  readFile?: (filePath: string, encoding: BufferEncoding) => Promise<string>;
}

export class EncryptedCredentialStore implements CredentialStore {
  private readonly filePath: string;
  private readonly encryption: EncryptionService;
  private readonly readTextFile: (filePath: string, encoding: BufferEncoding) => Promise<string>;
  private operationChain: Promise<void> = Promise.resolve();
  /** Encrypted payload keyed to the file's mtime and size so external edits still invalidate it. */
  private cache: CredentialCacheEntry | null = null;

  constructor(filePath: string, encryption: EncryptionService, options?: EncryptedCredentialStoreOptions) {
    this.filePath = filePath;
    this.encryption = encryption;
    this.readTextFile = options?.readFile ?? readFile;
  }

  isSecureStorageAvailable(): boolean {
    return this.encryption.isAvailable();
  }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    throwIfAborted(options);
    const credential = (await this.readAll())[providerId];
    return credential ? structuredClone(credential) : undefined;
  }

  /** Inspect a single decrypted snapshot without caching plaintext between requests. */
  async inspect(visit: (providerId: string, credential: Readonly<Credential>) => void): Promise<void> {
    for (const [providerId, credential] of Object.entries(await this.readAll())) visit(providerId, credential);
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    throwIfAborted(options);
    return Object.entries(await this.readAll()).map(([providerId, credential]) => ({
      providerId,
      type: credential.type,
    }));
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.enqueue(async () => {
      throwIfAborted(options);
      const credentials = { ...(await this.readAll()) };
      const current = credentials[providerId];
      const next = await fn(current ? structuredClone(current) : undefined);
      throwIfAborted(options);
      if (next === undefined) return current ? structuredClone(current) : undefined;
      credentials[providerId] = next;
      await this.writeAll(credentials);
      return structuredClone(next);
    });
  }

  delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    return this.enqueue(async () => {
      throwIfAborted(options);
      const credentials = { ...(await this.readAll()) };
      if (!(providerId in credentials)) return;
      delete credentials[providerId];
      await this.writeAll(credentials);
    });
  }

  /** Every saved key and token, so the runtime events log can mask them; empty when none can be read. */
  async secretValues(): Promise<string[]> {
    const credentials = await this.readAll().catch(() => ({}) as CredentialMap);
    return Object.values(credentials).flatMap((credential) =>
      credential.type === "api_key" ? [credential.key ?? ""] : [credential.access, credential.refresh],
    );
  }

  async setApiKey(providerId: string, apiKey: string): Promise<void> {
    await this.modify(providerId, async () => ({ type: "api_key", key: apiKey }));
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationChain.then(operation, operation);
    this.operationChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async readAll(): Promise<CredentialMap> {
    let info: { mtimeMs: number; size: number };
    try {
      info = await stat(this.filePath);
    } catch (error) {
      this.cache = null;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    let payload: Buffer;
    if (this.cache && this.cache.mtimeMs === info.mtimeMs && this.cache.size === info.size) {
      payload = this.cache.payload;
    } else {
      try {
        const file = JSON.parse(await this.readTextFile(this.filePath, "utf8")) as Partial<EncryptedCredentialFile>;
        if (file.schemaVersion !== 1 || typeof file.payload !== "string") {
          throw new Error("Unsupported credential file.");
        }
        payload = Buffer.from(file.payload, "base64");
        this.cache = { payload, mtimeMs: info.mtimeMs, size: info.size };
      } catch (error) {
        this.cache = null;
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
        throw error;
      }
    }
    this.assertEncryptionAvailable();
    const plaintext = this.encryption.decrypt(payload);
    return normalizeCredentials(JSON.parse(plaintext));
  }

  private async writeAll(credentials: CredentialMap): Promise<void> {
    this.assertEncryptionAvailable();
    const encrypted = this.encryption.encrypt(JSON.stringify(credentials));
    const file: EncryptedCredentialFile = { schemaVersion: 1, payload: encrypted.toString("base64") };
    await writeFileAtomically(this.filePath, `${JSON.stringify(file, null, 2)}\n`);
    const info = await stat(this.filePath).catch(() => null);
    this.cache = info ? { payload: encrypted, mtimeMs: info.mtimeMs, size: info.size } : null;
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
