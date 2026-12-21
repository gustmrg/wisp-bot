import { Worker } from "node:worker_threads";

import type { Message } from "../shared/conversations.js";
import { messageSearchFragments } from "../shared/message-search.js";
import { WispBackendError } from "./backend-error.js";

export const MESSAGE_SEARCH_LIMIT = 50;
const SEARCH_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const SNIPPET_RADIUS = 60;

export interface MessageSearchWorkerOptions {
  /** Maximum time a single search query may run before terminating the worker. */
  timeoutMs?: number;
  /** Idle duration after which the worker thread and read-only DB handle are closed. */
  idleTimeoutMs?: number;
}

/** A stored message the index matched, before normalization. */
export interface RawSearchHit {
  conversationId: string;
  messageId: string;
  seq: number;
  body: string;
}

/** The conversation a history search looks in, and the instants it keeps to (`to` excluded); null for no bound. */
export interface HistoryScope {
  conversationId: string;
  from: string | null;
  to: string | null;
}

// Runs on a worker thread with its own read-only connection (WAL allows
// concurrent readers), so a broad query never blocks the main process or
// streaming replies. Kept as source text so it runs unchanged in Electron,
// packaged builds, and tests without a separately compiled entry point.
// For the app's search, SQLite drives the join from message_search in
// descending rowid order and looks up each matched row by INTEGER PRIMARY KEY,
// stopping at LIMIT. A Wisp's history search keeps to one conversation and
// ranks its matches by relevance instead.
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
let db;
let search;
let history;
function open() {
  const connection = new DatabaseSync(workerData.databasePath, { readOnly: true });
  connection.exec(\`
    PRAGMA busy_timeout = 5000;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -8192;
  \`);
  try {
    connection.exec("PRAGMA mmap_size = 67108864");
  } catch {}
  return connection;
}
parentPort.on("message", ({ id, query, limit, scope }) => {
  try {
    db ??= open();
    const rows = scope
      ? (history ??= db.prepare(\`
          SELECT m.conversation_id AS conversationId, m.id AS messageId, m.seq AS seq, m.body
          FROM message_search
          JOIN messages m ON m.seq = message_search.rowid
          WHERE message_search MATCH ? AND m.conversation_id = ?
            AND (? IS NULL OR m.created_at >= ?)
            AND (? IS NULL OR m.created_at < ?)
          ORDER BY bm25(message_search)
          LIMIT ?
        \`)).all(query, scope.conversationId, scope.from, scope.from, scope.to, scope.to, limit)
      : (search ??= db.prepare(\`
          SELECT m.conversation_id AS conversationId, m.id AS messageId, m.seq AS seq, m.body
          FROM message_search
          JOIN messages m ON m.seq = message_search.rowid
          WHERE message_search MATCH ?
          ORDER BY message_search.rowid DESC
          LIMIT ?
        \`)).all(query, limit);
    const results = rows.map((row) => ({
      conversationId: row.conversationId,
      messageId: row.messageId,
      seq: row.seq,
      body: row.body,
    }));
    parentPort.postMessage({ id, results });
  } catch (error) {
    parentPort.postMessage({ id, error: String((error && error.message) || error) });
  }
});
`;

interface PendingSearch {
  resolve: (hits: ReadonlyArray<RawSearchHit>) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Runs full-text queries against the conversation store on a worker thread. */
export class MessageSearchWorker {
  private readonly databasePath: string;
  private readonly timeoutMs: number;
  private readonly idleTimeoutMs: number;
  private worker: Worker | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private nextId = 0;
  private readonly pending = new Map<number, PendingSearch>();

  constructor(databasePath: string, options: number | MessageSearchWorkerOptions = {}) {
    this.databasePath = databasePath;
    if (typeof options === "number") {
      this.timeoutMs = options;
      this.idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS;
    } else {
      this.timeoutMs = options.timeoutMs ?? SEARCH_TIMEOUT_MS;
      this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    }
  }

  /** Whether a worker thread is currently live. */
  get isActive(): boolean {
    return this.worker !== undefined;
  }

  /** Newest matches first. `query` is user text; it is always matched as a literal phrase. */
  search(query: string, limit = MESSAGE_SEARCH_LIMIT): Promise<ReadonlyArray<RawSearchHit>> {
    return this.run({ query: quotePhrase(query), limit });
  }

  /** One conversation's matches, most relevant first. `match` is an FTS5 query of phrases quoted with `quotePhrase`. */
  searchHistory(match: string, scope: HistoryScope, limit: number): Promise<ReadonlyArray<RawSearchHit>> {
    return this.run({ query: match, limit, scope });
  }

  private run(request: { query: string; limit: number; scope?: HistoryScope }): Promise<ReadonlyArray<RawSearchHit>> {
    this.clearIdleTimer();
    const worker = this.ensureWorker();
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // A stuck query takes its worker with it; the next search starts a fresh one.
        this.stop(new WispBackendError("internal_error", "Message search took too long.", true));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      worker.postMessage({ id, ...request });
    });
  }

  async dispose(): Promise<void> {
    const worker = this.worker;
    this.stop(new WispBackendError("disposed", "Message search has stopped."));
    await worker?.terminate();
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { databasePath: this.databasePath } });
    worker.unref();
    worker.on("message", (response: { id: number; results?: RawSearchHit[]; error?: string }) => {
      const pending = this.pending.get(response.id);
      if (!pending) return;
      this.pending.delete(response.id);
      clearTimeout(pending.timer);
      if (this.pending.size === 0) this.scheduleIdleShutdown();
      if (response.results) pending.resolve(response.results);
      else pending.reject(new WispBackendError("internal_error", "Message search failed.", true));
    });
    const fail = (): void => {
      if (this.worker === worker) this.stop(new WispBackendError("internal_error", "Message search failed.", true));
    };
    worker.on("error", fail);
    worker.on("exit", fail);
    this.worker = worker;
    return worker;
  }

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer();
    if (!this.worker || this.pending.size > 0 || !Number.isFinite(this.idleTimeoutMs) || this.idleTimeoutMs < 0) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.pending.size > 0) return;
      const worker = this.worker;
      this.worker = undefined;
      void worker?.terminate();
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private stop(error: WispBackendError): void {
    this.clearIdleTimer();
    const worker = this.worker;
    this.worker = undefined;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
    void worker?.terminate();
  }
}

/** Wraps user text as one FTS5 phrase so operators such as OR, NEAR, or * are matched literally. */
export function quotePhrase(query: string): string {
  return `"${query.trim().replaceAll('"', '""')}"`;
}

/**
 * A short excerpt of the fragment that contains `query`, compared the way the
 * index compares (case- and accent-insensitively), with ellipses where cut.
 */
export function buildSnippet(message: Message, query: string): string {
  const fragments = messageSearchFragments(message).filter((fragment) => fragment.trim());
  for (const fragment of fragments) {
    const range = matchRange(fragment, [query]);
    if (range) return excerpt(fragment, Math.max(0, range[0] - SNIPPET_RADIUS), range[1] + SNIPPET_RADIUS);
  }
  // The index and this comparison fold a few characters differently; fall back to the opening text.
  const first = fragments[0] ?? "";
  return excerpt(first, 0, SNIPPET_RADIUS * 2);
}

/** An excerpt of `text` around the earliest of `words` it contains, compared as the index compares; its opening text when it contains none. */
export function excerptAround(text: string, words: ReadonlyArray<string>, radius: number): string {
  const range = matchRange(text, words);
  return range ? excerpt(text, Math.max(0, range[0] - radius), range[1] + radius) : excerpt(text, 0, radius * 2);
}

/** Where the earliest of `needles` starts and ends in `text`, case- and accent-insensitively. */
function matchRange(text: string, needles: ReadonlyArray<string>): [number, number] | undefined {
  const { folded, origin } = fold(text);
  let found: [number, number] | undefined;
  for (const needle of needles) {
    const target = fold(needle.trim()).folded;
    const at = target ? folded.indexOf(target) : -1;
    if (at === -1 || (found && at >= found[0])) continue;
    found = [at, at + target.length];
  }
  if (!found) return undefined;
  const start = origin ? origin[found[0]]! : found[0];
  const last = origin ? origin[found[1] - 1]! : found[1] - 1;
  return [start, last + (text.codePointAt(last)! > 0xffff ? 2 : 1)];
}

function excerpt(text: string, from: number, until: number): string {
  const to = Math.min(text.length, until);
  const body = text.slice(from, to).replace(/\s+/g, " ").trim();
  return `${from > 0 ? "…" : ""}${body}${to < text.length ? "…" : ""}`;
}

/**
 * Case- and accent-folded text, with the original index of each folded unit;
 * `origin` is undefined when every unit kept its index. ASCII needs only
 * lowercasing, so it is folded a run at a time and only other characters pay
 * for normalization.
 */
function fold(text: string): { folded: string; origin: number[] | undefined } {
  if (!NON_ASCII.test(text)) return { folded: text.toLowerCase(), origin: undefined };
  const pieces: string[] = [];
  const origin: number[] = [];
  const foldedChars = new Map<string, string>();
  let index = 0;
  while (index < text.length) {
    ASCII_RUN.lastIndex = index;
    const run = ASCII_RUN.exec(text)?.[0];
    if (run) {
      pieces.push(run.toLowerCase());
      for (let unit = 0; unit < run.length; unit += 1) origin.push(index + unit);
      index += run.length;
      continue;
    }
    const char = String.fromCodePoint(text.codePointAt(index)!);
    let piece = foldedChars.get(char);
    if (piece === undefined) {
      piece = char
        .normalize("NFD")
        .replace(/\p{Mn}/gu, "")
        .toLowerCase();
      foldedChars.set(char, piece);
    }
    for (let unit = 0; unit < piece.length; unit += 1) origin.push(index);
    pieces.push(piece);
    index += char.length;
  }
  return { folded: pieces.join(""), origin };
}

const NON_ASCII = /[^\0-\x7f]/;
const ASCII_RUN = /[\0-\x7f]+/y;
