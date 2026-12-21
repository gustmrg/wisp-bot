import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { type FileHandle, mkdir, mkdtemp, open, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** Most background processes one Wisp or circle may have running at once. */
export const MAX_BACKGROUND_PROCESSES = 8;

const MAX_TIMEOUT_SECONDS = 3600;
const KILL_GRACE_MS = 2_000;
const DEFAULT_INITIAL_WAIT_MS = 500;
const DEFAULT_EXITED_RETENTION_MS = 10 * 60_000;
const DEFAULT_MAX_EXITED_PER_SCOPE = 16;
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const INITIAL_LOG_LINES = 20;

const STRIPPED_ENV_KEYS = new Set([
  "CLAUDE_CODE_OAUTH_TOKEN",
  "VITE_DEV_SERVER_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "LINEAR_API_KEY",
  "BRAVE_API_KEY",
  "TAVILY_API_KEY",
  "EXA_API_KEY",
  "FIRECRAWL_API_KEY",
  "DEEPSEEK_API_KEY",
]);
const STRIPPED_ENV_PREFIXES = ["WISP_", "ELECTRON_"];

export interface HostExecOptions {
  onData: (data: Buffer) => void;
  signal?: AbortSignal;
  /** Seconds, as Pi's bash tool takes them. */
  timeout?: number;
  /** The Wisp or circle it runs for; `stopScope` stops it too. */
  scopeKey?: string;
}

export interface HostProcessSummary {
  id: string;
  state: "running" | "exited";
  exitCode: number | null;
  startedAt: number;
  command: string;
}

export interface HostCommandRunnerOptions {
  /** Base environment inherited by commands; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** How long `start` waits for initial output before returning (ms). */
  initialWaitMs?: number;
  /** How long exited background processes and their log files are kept before pruning (ms). */
  exitedRetentionMs?: number;
  /** Maximum exited background processes kept per scope; oldest are pruned first. */
  maxExitedPerScope?: number;
  /** Clock for exited-process retention (ms); defaults to `Date.now`. */
  now?: () => number;
}

interface BackgroundProcessEntry {
  id: string;
  scopeKey: string;
  command: string;
  startedAt: number;
  exitedAt: number | null;
  state: "running" | "exited";
  exitCode: number | null;
  child: ChildProcess;
  logPath: string;
  logStream: WriteStream;
  done: Promise<void>;
  pruneTimer?: ReturnType<typeof setTimeout>;
}

interface ForegroundCommand {
  stop(): void;
  done: Promise<void>;
}

/**
 * Returns the host environment for Wisp commands: keeps the user's native
 * toolchain, PATH, HOME, SSH agent, and locale while stripping Wisp,
 * Electron, and well-known ambient credential/secret variables.
 */
export function hostCommandEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (STRIPPED_ENV_KEYS.has(upper)) continue;
    if (STRIPPED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue;
    env[key] = value;
  }
  return env;
}

/**
 * Runs foreground commands and manages background processes directly on the
 * host. Each Wisp or circle runs in its own working directory and
 * shares background processes within its scopeKey (so circle members can reach
 * each other's dev servers and watchers on localhost).
 */
export class HostCommandRunner {
  private readonly baseEnv?: NodeJS.ProcessEnv;
  private readonly initialWaitMs: number;
  private readonly exitedRetentionMs: number;
  private readonly maxExitedPerScope: number;
  private readonly now: () => number;
  private readonly scopes = new Map<string, Map<string, BackgroundProcessEntry>>();
  private readonly foreground = new Map<string, Set<ForegroundCommand>>();
  private logRootPromise: Promise<string> | null = null;
  private disposed = false;

  constructor(options: HostCommandRunnerOptions = {}) {
    this.baseEnv = options.env;
    this.initialWaitMs = options.initialWaitMs ?? DEFAULT_INITIAL_WAIT_MS;
    this.exitedRetentionMs = options.exitedRetentionMs ?? DEFAULT_EXITED_RETENTION_MS;
    this.maxExitedPerScope = options.maxExitedPerScope ?? DEFAULT_MAX_EXITED_PER_SCOPE;
    this.now = options.now ?? Date.now;
  }

  /** Runs a foreground command directly on the host in `cwd`, streaming stdout and stderr. */
  async exec(command: string, cwd: string, options: HostExecOptions): Promise<{ exitCode: number }> {
    if (options.signal?.aborted) throw new Error("aborted");
    const timeoutMs = resolveTimeoutMs(options.timeout);
    await mkdir(cwd, { recursive: true });
    const env = hostCommandEnv(this.baseEnv);
    const child = spawnHostShell(command, cwd, env);
    let stopCommand: (reason: "turned-off") => void = () => undefined;

    const result = new Promise<{ exitCode: number }>((resolve, reject) => {
      let stopped: "aborted" | "timeout" | "turned-off" | undefined;
      let settled = false;

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        fn();
      };

      const stop = (reason: "aborted" | "timeout" | "turned-off") => {
        if (stopped) return;
        stopped = reason;
        void killProcessTree(child);
      };
      stopCommand = stop;

      const onAbort = () => stop("aborted");
      options.signal?.addEventListener("abort", onAbort, { once: true });
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => stop("timeout"), timeoutMs);
      timer?.unref();

      child.stdout?.on("data", (chunk: Buffer) => options.onData(chunk));
      child.stderr?.on("data", (chunk: Buffer) => options.onData(chunk));

      child.on("error", (error) => {
        finish(() => reject(error));
      });

      child.on("close", (code) => {
        // Reap any stray descendants left in the foreground process group.
        if (process.platform !== "win32" && child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // Process group already exited.
          }
        }
        finish(() => {
          if (stopped === "aborted" || options.signal?.aborted) reject(new Error("aborted"));
          else if (stopped === "timeout") reject(new Error(`timeout:${options.timeout}`));
          else if (stopped === "turned-off")
            reject(new Error("The command was stopped because commands were turned off."));
          else resolve({ exitCode: code ?? 1 });
        });
      });
    });
    if (options.scopeKey !== undefined) this.track(options.scopeKey, () => stopCommand("turned-off"), result);
    return result;
  }

  /** Keeps a foreground command with its scope until it ends, so turning commands off leaves none running. */
  private track(scopeKey: string, stop: () => void, result: Promise<unknown>): void {
    const commands = this.foreground.get(scopeKey) ?? new Set<ForegroundCommand>();
    this.foreground.set(scopeKey, commands);
    const command: ForegroundCommand = { stop, done: result.then(noop, noop) };
    commands.add(command);
    void command.done.then(() => {
      commands.delete(command);
      if (commands.size === 0 && this.foreground.get(scopeKey) === commands) this.foreground.delete(scopeKey);
    });
  }

  /** Starts a long-running background process for `scopeKey` in `cwd`. */
  async start(
    scopeKey: string,
    cwd: string,
    command: string,
    signal?: AbortSignal,
  ): Promise<{ id: string; output: string }> {
    if (this.disposed) throw new Error("The Wisp server is shutting down.");
    if (signal?.aborted) throw new Error("aborted");
    const entries = this.scopeEntries(scopeKey);
    const running = [...entries.values()].filter((entry) => entry.state === "running").length;
    if (running >= MAX_BACKGROUND_PROCESSES) {
      throw new Error(
        `${MAX_BACKGROUND_PROCESSES} background processes are already running. Stop one with action=kill first.`,
      );
    }
    await mkdir(cwd, { recursive: true });
    const logRoot = await this.ensureLogRoot();
    const id = randomUUID().replace(/-/g, "").slice(0, 8);
    const logPath = path.join(logRoot, `${id}.log`);
    const logStream = createWriteStream(logPath, { flags: "w", mode: 0o600 });
    const env = hostCommandEnv(this.baseEnv);
    const child = spawnHostShell(command, cwd, env);

    let written = 0;
    let truncatedNoticeWritten = false;
    const appendChunk = (chunk: Buffer) => {
      if (written < MAX_LOG_BYTES) {
        const remaining = MAX_LOG_BYTES - written;
        const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
        logStream.write(slice);
        written += slice.length;
      } else if (!truncatedNoticeWritten) {
        truncatedNoticeWritten = true;
        logStream.write("\n[output limit reached]\n");
      }
    };
    child.stdout?.on("data", appendChunk);
    child.stderr?.on("data", appendChunk);

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const entry: BackgroundProcessEntry = {
      id,
      scopeKey,
      command,
      startedAt: Math.floor(this.now() / 1000),
      exitedAt: null,
      state: "running",
      exitCode: null,
      child,
      logPath,
      logStream,
      done,
    };
    entries.set(id, entry);

    const markExited = (code: number | null) => {
      if (entry.state === "exited") return;
      entry.state = "exited";
      entry.exitCode = code ?? 1;
      entry.exitedAt = this.now();
      logStream.end(() => {
        resolveDone();
        this.scheduleExitedPrune(entry);
        void this.pruneExited(scopeKey);
      });
    };
    child.on("error", () => markExited(1));
    child.on("close", (code) => markExited(code));

    await waitBriefly(entry.done, this.initialWaitMs, signal);
    const output = await readTailLines(logPath, INITIAL_LOG_LINES);
    return { id, output };
  }

  /** Lists every background process recorded for `scopeKey`. */
  list(scopeKey: string): HostProcessSummary[] {
    void this.pruneExpiredInScope(scopeKey);
    const entries = this.scopes.get(scopeKey);
    if (!entries) return [];
    return [...entries.values()].map(({ id, state, exitCode, startedAt, command }) => ({
      id,
      state,
      exitCode,
      startedAt,
      command,
    }));
  }

  /** Reads the last `lines` lines of output for a process, or null when the id is unknown. */
  async log(scopeKey: string, id: string, lines: number): Promise<string | null> {
    await this.pruneExpiredInScope(scopeKey);
    const entry = this.scopes.get(scopeKey)?.get(id);
    if (!entry) return null;
    return readTailLines(entry.logPath, lines);
  }

  /** Waits up to `timeoutSeconds` for a process to exit and returns its state and recent output. */
  async wait(
    scopeKey: string,
    id: string,
    timeoutSeconds: number,
    lines: number,
    signal?: AbortSignal,
  ): Promise<{ state: "running" | "exited"; exitCode: number | null; output: string } | null> {
    const entry = this.scopes.get(scopeKey)?.get(id);
    if (!entry) return null;
    if (entry.state === "running") {
      await waitBriefly(entry.done, timeoutSeconds * 1_000, signal);
    }
    const output = await readTailLines(entry.logPath, lines);
    return { state: entry.state, exitCode: entry.exitCode, output };
  }

  /** Stops a background process and its process group, returning false when the id is unknown. */
  async kill(scopeKey: string, id: string): Promise<boolean> {
    const entry = this.scopes.get(scopeKey)?.get(id);
    if (!entry) return false;
    if (entry.state === "running") {
      await killProcessTree(entry.child);
      await waitBriefly(entry.done, KILL_GRACE_MS);
    }
    return true;
  }

  /** Stops every foreground command and background process for `scopeKey` and removes its log files. */
  async stopScope(scopeKey: string): Promise<void> {
    const commands = this.foreground.get(scopeKey) ?? new Set<ForegroundCommand>();
    const entries = this.scopes.get(scopeKey) ?? new Map<string, BackgroundProcessEntry>();
    this.foreground.delete(scopeKey);
    this.scopes.delete(scopeKey);
    await Promise.all([
      ...[...commands].map(async (command) => {
        command.stop();
        await waitBriefly(command.done, KILL_GRACE_MS);
      }),
      ...[...entries.values()].map(async (entry) => {
        if (entry.pruneTimer !== undefined) {
          clearTimeout(entry.pruneTimer);
          entry.pruneTimer = undefined;
        }
        if (entry.state === "running") {
          await killProcessTree(entry.child);
          await waitBriefly(entry.done, KILL_GRACE_MS);
        }
        await rm(entry.logPath, { force: true }).catch(() => undefined);
      }),
    ]);
  }

  /** Stops scopes whose Wisp or circle no longer exists or turned commands off. */
  async reconcile(activeScopes: ReadonlySet<string>): Promise<void> {
    const stale = this.scopeKeys().filter((key) => !activeScopes.has(key));
    await Promise.all(stale.map((key) => this.stopScope(key)));
  }

  /** Stops every command and background process and removes the temporary log directory. */
  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all(this.scopeKeys().map((key) => this.stopScope(key)));
    if (this.logRootPromise) {
      const dir = await this.logRootPromise.catch(() => null);
      this.logRootPromise = null;
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private scopeKeys(): string[] {
    return [...new Set([...this.scopes.keys(), ...this.foreground.keys()])];
  }

  private scopeEntries(scopeKey: string): Map<string, BackgroundProcessEntry> {
    let entries = this.scopes.get(scopeKey);
    if (!entries) {
      entries = new Map();
      this.scopes.set(scopeKey, entries);
    }
    return entries;
  }

  private ensureLogRoot(): Promise<string> {
    if (!this.logRootPromise) {
      this.logRootPromise = mkdtemp(path.join(os.tmpdir(), "wisp-proc-"));
    }
    return this.logRootPromise;
  }

  private scheduleExitedPrune(entry: BackgroundProcessEntry): void {
    if (this.disposed || !Number.isFinite(this.exitedRetentionMs) || this.exitedRetentionMs <= 0) return;
    if (entry.pruneTimer !== undefined) clearTimeout(entry.pruneTimer);
    entry.pruneTimer = setTimeout(() => {
      entry.pruneTimer = undefined;
      void this.pruneEntry(entry);
    }, this.exitedRetentionMs);
    entry.pruneTimer.unref?.();
  }

  private async pruneEntry(entry: BackgroundProcessEntry): Promise<void> {
    if (entry.pruneTimer !== undefined) {
      clearTimeout(entry.pruneTimer);
      entry.pruneTimer = undefined;
    }
    const entries = this.scopes.get(entry.scopeKey);
    if (entries?.get(entry.id) === entry) {
      entries.delete(entry.id);
      if (entries.size === 0) this.scopes.delete(entry.scopeKey);
    }
    await rm(entry.logPath, { force: true }).catch(() => undefined);
  }

  private async pruneExpiredInScope(scopeKey: string): Promise<void> {
    const entries = this.scopes.get(scopeKey);
    if (!entries || !Number.isFinite(this.exitedRetentionMs) || this.exitedRetentionMs <= 0) return;
    const cutoff = this.now() - this.exitedRetentionMs;
    const expired = [...entries.values()].filter(
      (entry) => entry.state === "exited" && entry.exitedAt !== null && entry.exitedAt <= cutoff,
    );
    await Promise.all(expired.map((entry) => this.pruneEntry(entry)));
  }

  private async pruneExited(scopeKey: string): Promise<void> {
    await this.pruneExpiredInScope(scopeKey);
    const entries = this.scopes.get(scopeKey);
    if (!entries || this.maxExitedPerScope < 0) return;
    const exited = [...entries.values()]
      .filter((entry) => entry.state === "exited" && entry.exitedAt !== null)
      .sort((left, right) => (left.exitedAt ?? 0) - (right.exitedAt ?? 0));
    const excess = exited.length - this.maxExitedPerScope;
    if (excess <= 0) return;
    await Promise.all(exited.slice(0, excess).map((entry) => this.pruneEntry(entry)));
  }
}

function spawnHostShell(command: string, cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  if (process.platform === "win32") {
    return spawn(command, {
      cwd,
      env,
      shell: true,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  return spawn("bash", ["-c", command], {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function killProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid) return Promise.resolve();
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
        resolve();
      });
      killer.on("close", () => resolve());
    });
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(grace);
      child.off("close", done);
      resolve();
    };
    const grace = setTimeout(() => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Process group already exited.
      }
      done();
    }, KILL_GRACE_MS);
    grace.unref();
    child.once("close", done);
  });
}

function noop(): void {}

async function waitBriefly(done: Promise<void>, ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error("aborted");
  if (ms <= 0) return;
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(resolve, ms);
      timer.unref();
      void done.then(resolve);
      if (signal) {
        onAbort = () => reject(new Error("aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** How much of a log is read at a time from its end, looking for the lines asked for. */
const TAIL_CHUNK_BYTES = 64 * 1024;

/**
 * The last `lines` lines of a log, read from its end: a log can hold up to
 * `MAX_LOG_BYTES`, and callers want only a screenful of it.
 */
export async function readTailLines(filePath: string, lines: number): Promise<string> {
  let handle: FileHandle;
  try {
    handle = await open(filePath, "r");
  } catch {
    return "";
  }
  try {
    let start = (await handle.stat()).size;
    const chunks: Buffer[] = [];
    let newlines = 0;
    // One newline more than the lines wanted marks where the first of them starts.
    while (start > 0 && newlines <= lines) {
      const length = Math.min(TAIL_CHUNK_BYTES, start);
      start -= length;
      const chunk = Buffer.alloc(length);
      const { bytesRead } = await handle.read(chunk, 0, length, start);
      const part = chunk.subarray(0, bytesRead);
      chunks.unshift(part);
      for (let index = part.indexOf(10); index !== -1; index = part.indexOf(10, index + 1)) newlines += 1;
    }
    let content = Buffer.concat(chunks).toString("utf8");
    // Text before the first newline may be a line, or a character, cut in two.
    if (start > 0) content = content.slice(content.indexOf("\n") + 1);
    const split = content.replace(/\r\n/g, "\n").split("\n");
    if (split.length > 0 && split[split.length - 1] === "") split.pop();
    return split.slice(-lines).join("\n").trim();
  } catch {
    return "";
  } finally {
    await handle.close();
  }
}

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
  if (timeout === undefined || !Number.isFinite(timeout) || timeout <= 0) return undefined;
  return Math.min(timeout, MAX_TIMEOUT_SECONDS) * 1_000;
}
