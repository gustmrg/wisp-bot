import { createHash } from "node:crypto";
import { readdir, readFile, rm, stat, utimes } from "node:fs/promises";
import path from "node:path";

import { writeFileAtomically } from "./atomic-file.js";

/** Kept in each Wisp's configuration directory, out of its workspace and of backups. */
export const TRANSCRIPTION_CACHE_DIRECTORY = "transcription-cache";
const MAX_IDLE_MS = 30 * 86_400_000;
const MAX_CACHE_BYTES = 20 * 1024 * 1024;

export interface TranscriptionKey {
  /** SHA-256 of the file's bytes. */
  contentHash: string;
  providerId: string;
  modelId: string;
  /** PDF page number; absent for image files. */
  page?: number;
  /** Version of the transcription prompt, so a changed prompt misses the cache. */
  promptVersion: number;
}

export function hashContent(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Transcriptions of images and scanned pages, so reading a file again does not
 * call the provider again. A changed file, model, or prompt makes a new key;
 * old entries age out. Each write removes entries unused for 30 days, then the
 * oldest until the cache is under 20 MB. A read refreshes an entry's age.
 */
export class TranscriptionCache {
  private readonly directory: string;
  private readonly now: () => number;
  /** Lightweight metadata index so writes avoid `readdir` + `stat` on every cached file. */
  private index: Map<string, { size: number; usedAt: number }> | null = null;
  private totalBytes = 0;
  private minUsedAt = Number.POSITIVE_INFINITY;
  private indexedDirMtimeMs: number | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(directory: string, now: () => number = Date.now) {
    this.directory = directory;
    this.now = now;
  }

  async get(key: TranscriptionKey): Promise<string | null> {
    const file = this.fileFor(key);
    try {
      const entry = JSON.parse(await readFile(file, "utf8")) as { text?: unknown };
      if (typeof entry.text !== "string") return null;
      const usedAt = this.now();
      const time = new Date(usedAt);
      await utimes(file, time, time).catch(() => undefined);
      const indexed = this.index?.get(path.basename(file));
      if (indexed) indexed.usedAt = usedAt;
      return entry.text;
    } catch {
      return null;
    }
  }

  async set(key: TranscriptionKey, text: string): Promise<void> {
    const run = this.writeQueue.then(() => this.writeEntry(key, text));
    this.writeQueue = run.catch(() => undefined);
    return run;
  }

  private async writeEntry(key: TranscriptionKey, text: string): Promise<void> {
    await this.ensureIndexCurrent();
    const file = this.fileFor(key);
    const name = path.basename(file);
    const payload = JSON.stringify({ text });
    await writeFileAtomically(file, payload, { durable: false });
    const usedAt = this.now();
    const time = new Date(usedAt);
    await utimes(file, time, time).catch(() => undefined);
    const size = Buffer.byteLength(payload);
    this.recordEntry(name, size, usedAt);
    await this.evict();
    this.indexedDirMtimeMs = (await stat(this.directory).catch(() => null))?.mtimeMs ?? null;
  }

  private fileFor(key: TranscriptionKey): string {
    const name = createHash("sha256")
      .update(JSON.stringify([key.promptVersion, key.providerId, key.modelId, key.contentHash, key.page ?? null]))
      .digest("hex");
    return path.join(this.directory, `${name}.json`);
  }

  private async ensureIndexCurrent(): Promise<void> {
    const dirInfo = await stat(this.directory).catch(() => null);
    if (!dirInfo) {
      this.index = new Map();
      this.totalBytes = 0;
      this.minUsedAt = Number.POSITIVE_INFINITY;
      this.indexedDirMtimeMs = null;
      return;
    }
    if (this.index !== null && this.indexedDirMtimeMs === dirInfo.mtimeMs) return;
    const names = new Set(
      (await readdir(this.directory).catch(() => [] as string[])).filter((name) => name.endsWith(".json")),
    );
    const next = new Map<string, { size: number; usedAt: number }>();
    const toStat: string[] = [];
    for (const name of names) {
      const existing = this.index?.get(name);
      if (existing) next.set(name, existing);
      else toStat.push(name);
    }
    const scanned = await Promise.all(
      toStat.map(async (name) => {
        const info = await stat(path.join(this.directory, name)).catch(() => null);
        return info ? ([name, { size: info.size, usedAt: info.mtimeMs }] as const) : null;
      }),
    );
    for (const entry of scanned) {
      if (entry) next.set(entry[0], entry[1]);
    }
    this.index = next;
    this.recomputeSummary();
  }

  private recordEntry(name: string, size: number, usedAt: number): void {
    if (!this.index) this.index = new Map();
    const previous = this.index.get(name);
    if (previous) this.totalBytes -= previous.size;
    this.index.set(name, { size, usedAt });
    this.totalBytes += size;
    if (usedAt < this.minUsedAt) this.minUsedAt = usedAt;
  }

  private recomputeSummary(): void {
    let total = 0;
    let oldest = Number.POSITIVE_INFINITY;
    for (const entry of this.index?.values() ?? []) {
      total += entry.size;
      if (entry.usedAt < oldest) oldest = entry.usedAt;
    }
    this.totalBytes = total;
    this.minUsedAt = oldest;
  }

  private async evict(): Promise<void> {
    if (!this.index || this.index.size === 0) return;
    const cutoff = this.now() - MAX_IDLE_MS;
    if (this.minUsedAt >= cutoff && this.totalBytes <= MAX_CACHE_BYTES) return;
    const entries = [...this.index.entries()].sort(([, left], [, right]) => left.usedAt - right.usedAt);
    let evicted = false;
    for (const [name, entry] of entries) {
      if (entry.usedAt >= cutoff && this.totalBytes <= MAX_CACHE_BYTES) break;
      await rm(path.join(this.directory, name), { force: true });
      this.index.delete(name);
      this.totalBytes -= entry.size;
      evicted = true;
    }
    if (evicted || this.minUsedAt < cutoff) this.recomputeSummary();
  }
}
