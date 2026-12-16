import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { EncryptedCredentialStore, type EncryptionService } from "../backend/encrypted-credential-store.js";
import { WispBackendError } from "../backend/backend-error.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

class TestEncryption implements EncryptionService {
  available = true;

  isAvailable(): boolean {
    return this.available;
  }

  encrypt(value: string): Buffer {
    return Buffer.from([...value].reverse().join(""), "utf8");
  }

  decrypt(value: Buffer): string {
    return [...value.toString("utf8")].reverse().join("");
  }
}

async function createStore(encryption = new TestEncryption()): Promise<{
  filePath: string;
  store: EncryptedCredentialStore;
  encryption: TestEncryption;
}> {
  const directory = await mkdtemp(path.join(tmpdir(), "wisp-credentials-"));
  directories.push(directory);
  const filePath = path.join(directory, "credentials.enc.json");
  return { filePath, store: new EncryptedCredentialStore(filePath, encryption), encryption };
}

describe("EncryptedCredentialStore", () => {
  it("round-trips credentials without writing plaintext", async () => {
    const { filePath, store, encryption } = await createStore();
    await store.setApiKey("anthropic", "secret-test-key");

    await expect(store.read("anthropic")).resolves.toEqual({ type: "api_key", key: "secret-test-key" });
    await expect(store.list()).resolves.toEqual([{ providerId: "anthropic", type: "api_key" }]);
    expect(await readFile(filePath, "utf8")).not.toContain("secret-test-key");

    const reloaded = new EncryptedCredentialStore(filePath, encryption);
    await expect(reloaded.read("anthropic")).resolves.toEqual({ type: "api_key", key: "secret-test-key" });
  });

  it("serializes concurrent provider updates", async () => {
    const { store } = await createStore();
    await Promise.all([store.setApiKey("anthropic", "anthropic-key"), store.setApiKey("openai", "openai-key")]);

    await expect(store.list()).resolves.toEqual(
      expect.arrayContaining([
        { providerId: "anthropic", type: "api_key" },
        { providerId: "openai", type: "api_key" },
      ]),
    );
  });

  it("refuses to persist plaintext when encryption is unavailable", async () => {
    const encryption = new TestEncryption();
    encryption.available = false;
    const { store } = await createStore(encryption);

    await expect(store.setApiKey("anthropic", "secret-test-key")).rejects.toEqual(
      expect.objectContaining<WispBackendError>({ code: "secure_storage_unavailable" }),
    );
  });

  it("removes a configured credential", async () => {
    const { store } = await createStore();
    await store.setApiKey("anthropic", "secret-test-key");
    await store.delete("anthropic");
    await expect(store.read("anthropic")).resolves.toBeUndefined();
  });

  it("caches encrypted payload across reads, invalidates on external edits/removal, and never serves stale plaintext on decrypt failure", async () => {
    const readSpy = vi.fn((filePath: string, encoding: BufferEncoding) => readFile(filePath, encoding));
    const { filePath, encryption } = await createStore();
    const store = new EncryptedCredentialStore(filePath, encryption, { readFile: readSpy });

    await store.setApiKey("anthropic", "secret-test-key");
    readSpy.mockClear();

    await expect(store.read("anthropic")).resolves.toEqual({ type: "api_key", key: "secret-test-key" });
    await expect(store.list()).resolves.toEqual([{ providerId: "anthropic", type: "api_key" }]);
    await expect(store.secretValues()).resolves.toEqual(["secret-test-key"]);
    expect(readSpy).not.toHaveBeenCalled();

    // A fresh store reads the encrypted file once and reuses the cached ciphertext across calls.
    const reloaded = new EncryptedCredentialStore(filePath, encryption, { readFile: readSpy });
    await expect(reloaded.read("anthropic")).resolves.toEqual({ type: "api_key", key: "secret-test-key" });
    await expect(reloaded.list()).resolves.toEqual([{ providerId: "anthropic", type: "api_key" }]);
    await expect(reloaded.secretValues()).resolves.toEqual(["secret-test-key"]);
    expect(readSpy).toHaveBeenCalledTimes(1);

    // Keychain/decrypt failures are never masked by cached plaintext.
    const decryptSpy = vi.spyOn(encryption, "decrypt").mockImplementationOnce(() => {
      throw new Error("unreadable keychain");
    });
    await expect(reloaded.read("anthropic")).rejects.toThrow("unreadable keychain");
    expect(decryptSpy).toHaveBeenCalledTimes(1);

    // External update through another store instance changes size/mtime and invalidates the cache.
    await store.setApiKey("openai", "second-secret-key-value");
    await expect(reloaded.read("openai")).resolves.toEqual({ type: "api_key", key: "second-secret-key-value" });
    expect(readSpy).toHaveBeenCalledTimes(2);

    // External removal invalidates the cache cleanly.
    await rm(filePath);
    await expect(reloaded.read("anthropic")).resolves.toBeUndefined();
    await expect(reloaded.list()).resolves.toEqual([]);
  });
});
