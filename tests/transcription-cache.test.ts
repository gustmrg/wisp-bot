import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { hashContent, TranscriptionCache, type TranscriptionKey } from "../backend/transcription-cache.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function cacheDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-transcriptions-"));
  directories.push(directory);
  return path.join(directory, "transcription-cache");
}

const key: TranscriptionKey = {
  contentHash: hashContent(Buffer.from("scan")),
  providerId: "openai",
  modelId: "vision",
  page: 2,
  promptVersion: 1,
};

describe("TranscriptionCache", () => {
  it("returns a saved transcription only for the same file, model, page, and prompt", async () => {
    const cache = new TranscriptionCache(await cacheDirectory());
    await expect(cache.get(key)).resolves.toBeNull();

    await cache.set(key, "Invoice 42");

    await expect(cache.get(key)).resolves.toBe("Invoice 42");
    await expect(cache.get({ ...key, page: 3 })).resolves.toBeNull();
    await expect(cache.get({ ...key, modelId: "other" })).resolves.toBeNull();
    await expect(cache.get({ ...key, promptVersion: 2 })).resolves.toBeNull();
    await expect(cache.get({ ...key, contentHash: hashContent(Buffer.from("changed")) })).resolves.toBeNull();
    await expect(cache.get({ ...key, page: undefined })).resolves.toBeNull();
  });

  it("removes entries unused for 30 days when it writes", async () => {
    const directory = await cacheDirectory();
    let now = Date.parse("2026-10-01T00:00:00Z");
    const cache = new TranscriptionCache(directory, () => now);
    await cache.set(key, "old");
    now += 31 * 86_400_000;

    await cache.set({ ...key, page: 3 }, "new");

    await expect(cache.get(key)).resolves.toBeNull();
    await expect(cache.get({ ...key, page: 3 })).resolves.toBe("new");
  });

  it("removes the least recently used entries above 20 MB", async () => {
    const directory = await cacheDirectory();
    const cache = new TranscriptionCache(directory);
    await cache.set(key, "keep");
    // Two large entries written earlier than the kept one; the oldest goes first.
    const large = JSON.stringify({ text: "x".repeat(11 * 1024 * 1024) });
    const older = new Date(Date.now() - 2 * 3_600_000);
    const old = new Date(Date.now() - 3_600_000);
    await writeFile(path.join(directory, "older.json"), large);
    await utimes(path.join(directory, "older.json"), older, older);
    await writeFile(path.join(directory, "old.json"), large);
    await utimes(path.join(directory, "old.json"), old, old);

    await cache.set({ ...key, page: 9 }, "newest");

    const names = await readdir(directory);
    expect(names).not.toContain("older.json");
    expect(names).toContain("old.json");
    await expect(cache.get(key)).resolves.toBe("keep");
  });

  it("maintains an in-memory index across repeated writes and refreshes entry recency on reads", async () => {
    const directory = await cacheDirectory();
    let now = Date.parse("2026-10-01T00:00:00Z");
    const cache = new TranscriptionCache(directory, () => now);
    const firstKey = { ...key, page: 1 };
    const secondKey = { ...key, page: 2 };
    const thirdKey = { ...key, page: 3 };

    await cache.set(firstKey, "first");
    now += 10 * 86_400_000;
    await cache.set(secondKey, "second");

    // Reading firstKey refreshes its age in the in-memory index too.
    now += 15 * 86_400_000;
    await expect(cache.get(firstKey)).resolves.toBe("first");

    // 25 days later: secondKey is 40 days old (expired), firstKey is 25 days old (kept).
    now += 25 * 86_400_000;
    await cache.set(thirdKey, "third");

    await expect(cache.get(firstKey)).resolves.toBe("first");
    await expect(cache.get(secondKey)).resolves.toBeNull();
    await expect(cache.get(thirdKey)).resolves.toBe("third");
  });
});
