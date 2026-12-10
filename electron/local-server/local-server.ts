import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomInt } from "node:crypto";
import { rename } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";

import type { StructuredLogger } from "../../backend/structured-logger.js";
import type { AdminCommand } from "../../server/admin.js";

const START_TIMEOUT_MS = 30_000;
// The server gives agents ten seconds to settle before it exits.
const STOP_TIMEOUT_MS = 12_000;
const KILL_TIMEOUT_MS = 2_000;
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
const ADMIN_TIMEOUT_MS = 30_000;
/** The databases a server may report it cannot open, relative to the data directory. */
const SET_ASIDE_FILES = [path.join("backend", "conversations.sqlite"), "server.sqlite"];

export type LocalDataFailure = "data_too_old" | "data_too_new";

/**
 * The server stopped because its data was saved by a version of Wisp Bot this
 * build cannot read. Starting it again fails the same way until the person
 * opens the data with another version or starts fresh.
 */
export class LocalServerDataError extends Error {
  constructor(
    message: string,
    readonly failure: LocalDataFailure,
  ) {
    super(message);
  }
}

/**
 * How other devices reach the server while remote access to this computer is
 * on: besides its own port, it listens on a fixed loopback port that a private
 * HTTPS proxy such as Tailscale Serve forwards to, and serves the browser app.
 */
export interface LocalServerExposure {
  port: number;
  /** The exact HTTPS origin the proxy serves, such as https://laptop.tailnet.ts.net. */
  publicOrigin: string;
}

/** A Wisp server on this computer, reached like any other server. */
export interface LocalServer {
  /** Starts the server unless it is running, and resolves with how to reach and pair with it. */
  ensureRunning(): Promise<RunningLocalServer>;
  /** Lets running Wisps settle, then stops the server. */
  stop(): Promise<void>;
  /**
   * Exposes the server for remote access, or stops exposing it. A running
   * server changes without restarting, so this app stays connected; rejects
   * when it cannot, such as when another program uses the port. Every later
   * start applies it too.
   */
  setExposure(exposure: LocalServerExposure | undefined): Promise<void>;
  /** Runs an administrative command, such as `pair`, `devices`, or `revoke`, on the running server. */
  admin(command: AdminCommand): Promise<unknown>;
  /**
   * After the server stopped with a `LocalServerDataError`, renames the
   * database it could not open, so the next start creates a new one. Rejects
   * when the last start did not fail that way.
   */
  startFresh(): Promise<void>;
}

export interface RunningLocalServer {
  baseUrl: string;
  /** Pairs this app as the server's local device; valid once, for this server process. */
  localPairingCode: string;
  /** Resolves when the server process exits. */
  exited: Promise<void>;
}

export interface ChildProcessLocalServerOptions {
  /** The compiled `server/main.js`. */
  scriptPath: string;
  /** The app's data directory; the backend's stores live in its `backend/` folder. */
  dataDirectory: string;
  agentMode: "pi" | "fake";
  /** The credential key, kept by the app in the system keychain; without it credentials cannot be saved. */
  masterKey?: Buffer;
  /** The browser app's built files, served to other devices while the server is exposed. */
  webRoot?: string;
  logger: Pick<StructuredLogger, "info" | "warn">;
  /** Electron's executable, run as Node. */
  execPath?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Runs `server/main.js` as a child process with Electron's own Node, the way
 * a remote server runs it. The master key and a pairing code travel on stdin,
 * which stays open: when this app exits, even abnormally, stdin closes and
 * the server shuts down.
 */
export class ChildProcessLocalServer implements LocalServer {
  private running: { child: ChildProcessWithoutNullStreams; ready: Promise<RunningLocalServer> } | undefined;
  /** A stop in progress; a start waits for it, since both servers would want the same data directory. */
  private stopping: Promise<void> | undefined;
  private exposure: LocalServerExposure | undefined;
  /** The database the last start could not open, until a start succeeds or it is set aside. */
  private unreadableData: string | undefined;
  private adminRequests = 0;
  private readonly pendingAdmin = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  constructor(private readonly options: ChildProcessLocalServerOptions) {}

  async setExposure(exposure: LocalServerExposure | undefined): Promise<void> {
    this.exposure = exposure;
    const running = this.running;
    if (!running || running.child.exitCode !== null || running.child.signalCode !== null) return;
    await running.ready;
    if (this.running === running) await this.send(running.child, this.exposeCommand());
  }

  private exposeCommand(): AdminCommand {
    const { exposure } = this;
    return exposure
      ? {
          command: "expose",
          port: exposure.port,
          publicOrigin: exposure.publicOrigin,
          ...(this.options.webRoot ? { webRoot: this.options.webRoot } : {}),
        }
      : { command: "expose" };
  }

  ensureRunning(): Promise<RunningLocalServer> {
    if (this.stopping) return this.stopping.then(() => this.ensureRunning());
    if (this.running && this.running.child.exitCode === null && this.running.child.signalCode === null) {
      return this.running.ready;
    }
    const { options } = this;
    const child = spawn(
      options.execPath ?? process.execPath,
      [
        options.scriptPath,
        "--data-dir",
        options.dataDirectory,
        "--port",
        "0",
        "--agent-mode",
        options.agentMode,
        "--bootstrap-stdin",
      ],
      {
        env: { ...(options.env ?? process.env), ELECTRON_RUN_AS_NODE: "1" },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
    });
    const kill = (): void => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };
    process.once("exit", kill);
    void exited.then(() => process.off("exit", kill));

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    let dataFailure: LocalDataFailure | undefined;
    const localPairingCode = Array.from({ length: 26 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
    child.stdin.on("error", () => undefined);
    child.stdin.write(
      `${JSON.stringify({ localPairingCode, ...(options.masterKey ? { masterKey: options.masterKey.toString("base64") } : {}) })}\n`,
    );

    const ready = new Promise<RunningLocalServer>((resolve, reject) => {
      const timer = setTimeout(() => {
        kill();
        reject(new Error("Wisps on this computer took too long to start."));
      }, START_TIMEOUT_MS);
      const lines = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
      lines.on("line", (line) => {
        let event: AdminResponse & { event?: string; port?: number };
        try {
          event = JSON.parse(line) as typeof event;
        } catch {
          return;
        }
        if (event?.event === "admin_response") {
          this.settleAdmin(event);
          return;
        }
        if (event?.event === "server_failed") {
          const failed = event as { failure?: unknown; file?: unknown };
          const file = typeof failed.file === "string" ? this.dataFile(failed.file) : undefined;
          if ((failed.failure === "data_too_old" || failed.failure === "data_too_new") && file) {
            dataFailure = failed.failure;
            this.unreadableData = file;
          }
          return;
        }
        if (event?.event === "server_started" && typeof event.port === "number") {
          clearTimeout(timer);
          this.unreadableData = undefined;
          const running = { baseUrl: `http://127.0.0.1:${event.port}`, localPairingCode, exited };
          if (!this.exposure) {
            resolve(running);
            return;
          }
          // A server that restarted is exposed again before anyone uses it. Without the
          // port it still serves this app; remote access then reports why.
          this.send(child, this.exposeCommand()).then(
            () => resolve(running),
            (error: Error) => {
              options.logger.warn("local_server_expose_failed", { message: error.message });
              resolve(running);
            },
          );
        }
      });
      void exited.then(() => {
        clearTimeout(timer);
        const reason = stderr
          .trim()
          .split("\n")
          .pop()
          ?.replace(/^Wisp server could not start: /, "");
        const message = reason
          ? `Wisps on this computer could not start: ${reason}`
          : "Wisps on this computer stopped.";
        reject(dataFailure ? new LocalServerDataError(message, dataFailure) : new Error(message));
      });
    });
    void exited.then(() => {
      for (const [id, pending] of this.pendingAdmin) {
        this.pendingAdmin.delete(id);
        pending.reject(new Error("Wisps on this computer stopped."));
      }
      if (child.exitCode !== 0)
        options.logger.warn("local_server_exited", { code: child.exitCode, signal: child.signalCode });
    });
    this.running = { child, ready };
    return ready;
  }

  async startFresh(): Promise<void> {
    const file = this.unreadableData;
    if (!file) throw new Error("Wisps on this computer have no data to set aside.");
    await this.stop();
    const setAside = `${file}.set-aside-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    await rename(file, setAside);
    // SQLite finds a database's write-ahead log by name, so the companions move with it.
    for (const suffix of ["-wal", "-shm"]) {
      await rename(`${file}${suffix}`, `${setAside}${suffix}`).catch(() => undefined);
    }
    this.unreadableData = undefined;
    this.options.logger.info("local_data_set_aside", { file: path.basename(file) });
  }

  /** The reported database's full path, when it is one the server may report. */
  private dataFile(reported: string): string | undefined {
    const relative = path.relative(this.options.dataDirectory, reported);
    return SET_ASIDE_FILES.includes(relative) ? path.join(this.options.dataDirectory, relative) : undefined;
  }

  async admin(command: AdminCommand): Promise<unknown> {
    const running = this.running;
    if (!running) throw new Error("Wisps on this computer are not running.");
    await running.ready;
    return this.send(running.child, command);
  }

  private send(child: ChildProcessWithoutNullStreams, command: AdminCommand): Promise<unknown> {
    const id = ++this.adminRequests;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAdmin.delete(id);
        reject(new Error("Wisps on this computer did not answer."));
      }, ADMIN_TIMEOUT_MS);
      this.pendingAdmin.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      child.stdin.write(`${JSON.stringify({ id, command })}\n`);
    });
  }

  private settleAdmin(response: AdminResponse): void {
    const pending = typeof response.id === "number" ? this.pendingAdmin.get(response.id) : undefined;
    if (!pending) return;
    this.pendingAdmin.delete(response.id as number);
    if (response.ok) pending.resolve(response.value);
    else pending.reject(new Error(typeof response.error === "string" ? response.error : "The command failed."));
  }

  async stop(): Promise<void> {
    const running = this.running;
    this.running = undefined;
    if (!running || running.child.exitCode !== null || running.child.signalCode !== null) return;
    const stopping = this.stopChild(running.child);
    this.stopping = stopping;
    try {
      await stopping;
    } finally {
      if (this.stopping === stopping) this.stopping = undefined;
    }
  }

  private async stopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    // Closing stdin asks the server to shut down cleanly.
    child.stdin.end();
    if (await settles(exited, STOP_TIMEOUT_MS)) return;
    child.kill("SIGTERM");
    if (await settles(exited, KILL_TIMEOUT_MS)) return;
    child.kill("SIGKILL");
    await exited;
  }
}

/** An answer to an administrative command, on its own stdout line. */
interface AdminResponse {
  id?: unknown;
  ok?: boolean;
  value?: unknown;
  error?: unknown;
}

async function settles(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([promise.then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
