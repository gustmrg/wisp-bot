import type { ConnectionFailure } from "../shared/connections.js";
import type { BackendResult } from "../shared/contracts.js";
import {
  REMOTE_PROTOCOL_VERSION,
  type HostRequest,
  type HostResponse,
  type RemoteEventType,
  type ServerDescriptor,
} from "../shared/remote-protocol.js";
import {
  MAX_ATTACHMENTS_PER_REQUEST,
  diskReserveMessage,
  formatBytes,
  type AttachWorkspaceFilesOptions,
  type AttachWorkspaceFilesResult,
  type WorkspaceAttachment,
  type WorkspaceView,
} from "../shared/workspace.js";
import { RemoteClient, RemoteError, type CredentialStore } from "./remote-client.js";
import type { StartCallRequest } from "../shared/voice-call.js";

/** A path to the server, such as an SSH tunnel or a direct HTTPS origin. */
export interface RemoteTransport {
  baseUrl: string;
  fetch?: typeof fetch;
  /** Resolves when the path is gone (the tunnel exited); a direct origin never closes. */
  closed: Promise<void>;
  close(): void;
  /** Asks the server for a pairing code over an already authenticated channel, such as SSH. */
  requestPairingCode?(signal?: AbortSignal): Promise<string>;
  /**
   * A clearer reason for the last failure to reach the server, when the
   * transport knows one. A `ServerMovedError` reopens the transport right away.
   */
  explainFailure?(error: unknown): TransportError | undefined | Promise<TransportError | undefined>;
}

/**
 * A failure to reach the server that may pass, such as a host that is off.
 * `failure` says what kind it is, and `details` holds what the transport
 * reported, such as OpenSSH's output.
 */
export class TransportError extends Error {
  override name = "TransportError";

  constructor(
    message: string,
    readonly failure?: ConnectionFailure,
    readonly details?: string,
  ) {
    super(message);
  }
}

/** A transport failure that retrying cannot fix, such as an untrusted host key. */
export class FatalTransportError extends TransportError {
  override name = "FatalTransportError";
}

/**
 * The transport reached the host, but the server listens somewhere else, such
 * as another port. The session reopens the transport at once, and keeps a
 * pairing code the transport already got.
 */
export class ServerMovedError extends TransportError {
  override name = "ServerMovedError";

  constructor(
    message: string,
    readonly pairingCode?: string,
  ) {
    super(message);
  }
}

export type RemoteSessionPhase = "connecting" | "pairing_required" | "connected" | "reconnecting" | "error";

/** What a session is doing while it connects: opening the transport, pairing, describing the server, or opening its events. */
export type RemoteSessionStage = "transport" | "pair" | "server" | "events";

/** What kind of failure a status reports, when it reports one. */
export interface RemoteSessionFailure {
  failure?: ConnectionFailure;
  details?: string;
}

export interface RemoteSessionOptions {
  /** Shown in messages, e.g. "Home server". */
  serverName: string;
  deviceName: string;
  openTransport(signal: AbortSignal): Promise<RemoteTransport>;
  credentials: CredentialStore;
  /** Authenticate with HttpOnly cookies, as the browser app does. */
  cookies?: boolean;
  onStatus(phase: RemoteSessionPhase, message?: string, failure?: RemoteSessionFailure): void;
  /**
   * The transport's pairing codes need no person, as with the desktop app's
   * own server: when the server turns away the session this device kept, such
   * as one that expired while the app was closed, it pairs again by itself.
   */
  pairsByItself?: boolean;
  /** Called as each attempt to connect moves on. */
  onStage?(stage: RemoteSessionStage): void;
  /** Called when attempt `attempt` (from 1) failed and the next one starts in `delayMs`. */
  onRetry?(attempt: number, delayMs: number): void;
  /** Called with the server's description on every connection, before its status. */
  onServer?(server: ServerDescriptor): void;
  onEvent(type: Exclude<RemoteEventType, "resync" | "hostRequest">, payload: unknown): void;
  /** Does what the server asked on this computer's screen; without it, every request is refused. */
  onHostRequest?(request: HostRequest): Promise<HostResponse>;
  /** Everything the client holds must be reloaded: first connection, or events were missed. */
  onReset(): void;
  /** Delay before reconnect attempt `attempt` (from 0). */
  backoffMs?: (attempt: number) => number;
  /**
   * How a `check` decides: how long the server has to answer, and how long the
   * event stream may then stay silent. The server sends a keep-alive every 20
   * seconds, so the default allows one more.
   */
  wakeCheck?: { answerMs: number; quietMs: number };
}

const defaultBackoff = (attempt: number): number =>
  Math.min(30_000, 1_000 * 2 ** attempt) * (0.8 + Math.random() * 0.4);

const DEFAULT_WAKE_CHECK = { answerMs: 5_000, quietMs: 25_000 };

/**
 * Keeps one device connected to a Wisp server: opens the transport, pairs when
 * needed, follows the event stream, and reconnects with backoff. Calls made
 * while disconnected fail fast with `unavailable` instead of waiting.
 */
export class RemoteSession {
  private readonly controller = new AbortController();
  private client: RemoteClient | undefined;
  private transport: RemoteTransport | undefined;
  private cursor: string | undefined;
  private connected = false;
  private everConnected = false;
  private pairingCode: string | undefined;
  // Reopened once after the server moved, until connected: a server that keeps moving waits like any failure.
  private moved = false;
  private deviceName: string | undefined;
  // Pairing over SSH happens only on a user's request: never silently after this device was revoked.
  private autoPair = false;
  private running: Promise<void> | undefined;
  private wake: (() => void) | undefined;
  private attempt = 0;
  // What the loop is waiting for: the next retry, or the person (pairing, a fatal error).
  private waitingFor: "retry" | "user" | undefined;
  // The open event stream, which a check may end so the loop reopens it.
  private stream: AbortController | undefined;
  // Why a check ended the stream, reported as the drop.
  private interrupted: RemoteSessionFailure | undefined;
  // Counts what arrived on the stream, keep-alives included.
  private activity = 0;
  private checking = false;

  constructor(private readonly options: RemoteSessionOptions) {}

  /**
   * Starts, or retries now. `autoPair` lets it ask the transport for a pairing
   * code when the device has none: pass true only for a user's request.
   */
  start(pairingCode?: string, autoPair = true, deviceName?: string): void {
    if (pairingCode !== undefined) this.pairingCode = pairingCode.trim();
    if (deviceName?.trim()) this.deviceName = deviceName.trim();
    this.autoPair = autoPair;
    if (this.controller.signal.aborted) return;
    if (this.running) {
      this.wake?.();
      return;
    }
    this.running = this.run().finally(() => {
      this.running = undefined;
    });
  }

  /**
   * Call when the device wakes from sleep or its network changes: a stream
   * can look open while nothing reaches it, and a retry may be waiting out a
   * long delay. A waiting retry runs now. A connected session asks the server
   * once: no answer replaces the transport, and a stream that stays silent
   * after an answer is reopened from its cursor. A healthy connection is left
   * alone, and only the event stream is ever repeated.
   */
  check(): void {
    if (this.controller.signal.aborted) return;
    if (this.waitingFor === "retry") {
      this.attempt = 0;
      this.wake?.();
      return;
    }
    const client = this.client;
    const stream = this.stream;
    if (!this.connected || !client || !stream || this.checking) return;
    this.checking = true;
    void this.probe(client, stream).finally(() => {
      this.checking = false;
    });
  }

  private async probe(client: RemoteClient, stream: AbortController): Promise<void> {
    const { answerMs, quietMs } = this.options.wakeCheck ?? DEFAULT_WAKE_CHECK;
    const activity = this.activity;
    try {
      await client.describe(answerMs);
    } catch (error) {
      // Any answer, even an error, shows the transport works; only silence replaces it.
      if (!(error instanceof RemoteError) || error.code !== "network" || this.stream !== stream) return;
      this.transport?.close();
      this.transport = undefined;
      this.interrupted = failureOf(error) ?? { failure: "unreachable" };
      stream.abort();
      return;
    }
    await waitFor(quietMs, stream.signal);
    if (this.stream !== stream || this.activity !== activity) return;
    this.interrupted = {};
    stream.abort();
  }

  /** Disconnects; the server keeps running every Wisp. */
  async stop(): Promise<void> {
    this.controller.abort();
    this.wake?.();
    this.transport?.close();
    await this.running;
  }

  async call(operation: string, payload: unknown): Promise<BackendResult<unknown>> {
    const client = this.client;
    if (!client || !this.connected) return this.unavailable();
    try {
      return await client.call(operation, payload);
    } catch (error) {
      return this.failureOf(error, "This server does not offer that action.");
    }
  }

  /**
   * Sends files from this device into a Wisp's workspace inbox, one request
   * per file, and answers like `attachWorkspaceFiles` does for a local picker.
   */
  async attachFiles(
    conversationId: string,
    files: ReadonlyArray<{ name: string; content: Blob }>,
    { signal, onProgress }: AttachWorkspaceFilesOptions = {},
  ): Promise<BackendResult<AttachWorkspaceFilesResult>> {
    if (files.length) onProgress?.({ phase: "checking", count: files.length });
    const before = (await this.call("getWorkspace", { conversationId })) as BackendResult<WorkspaceView>;
    if (!before.ok || !files.length)
      return before.ok ? { ok: true, value: { files: [], workspace: before.value } } : before;
    if (files.length > MAX_ATTACHMENTS_PER_REQUEST) {
      return invalid(`Attach at most ${MAX_ATTACHMENTS_PER_REQUEST} files at a time.`);
    }
    // Checked here too, so a full workspace fails before any bytes are sent. Without a size,
    // `quotaBytes` is what the disk leaves above the reserve, so the same check applies.
    const { usedBytes, quotaBytes, unlimited, freeDiskBytes } = before.value;
    if (usedBytes + files.reduce((sum, file) => sum + file.content.size, 0) > quotaBytes) {
      return invalid(
        unlimited
          ? diskReserveMessage(freeDiskBytes ?? 0, "before adding more files")
          : `This Wisp's workspace is full (${formatBytes(usedBytes)} of ${formatBytes(quotaBytes)} used). Free some space before adding more files.`,
      );
    }
    const client = this.client;
    if (!client || !this.connected) return this.unavailable();
    const attached: WorkspaceAttachment[] = [];
    for (const [index, file] of files.entries()) {
      if (signal?.aborted) return cancelled();
      onProgress?.({ phase: "sending", name: file.name, index, count: files.length });
      let result: BackendResult<WorkspaceAttachment>;
      try {
        result = await client.uploadWorkspaceFile(conversationId, file.name, file.content, signal);
      } catch (error) {
        if (signal?.aborted) return cancelled();
        // Names the file that failed; the ones before it are already in the workspace.
        if (error instanceof RemoteError && error.code === "network") {
          return {
            ok: false,
            error: { code: "unavailable", message: `${file.name} was not attached. ${error.message}`, retryable: true },
          };
        }
        return this.failureOf(error, "This server cannot receive files. Update it to attach files from this device.");
      }
      if (!result.ok) return result;
      attached.push(result.value);
    }
    // Measuring the workspace again can take long on a large one; what was added is known.
    const added = attached.reduce((sum, file) => sum + file.size, 0);
    return { ok: true, value: { files: attached, workspace: { ...before.value, usedBytes: usedBytes + added } } };
  }

  /** Where to open a call on this server; see `RemoteClient.callSocket`. */
  async callSocket(
    request: StartCallRequest,
  ): Promise<BackendResult<{ url: string; headers: Record<string, string> }>> {
    const client = this.client;
    if (!client || !this.connected) return this.unavailable();
    try {
      return { ok: true, value: await client.callSocket(request) };
    } catch (error) {
      return this.failureOf(error, "This server cannot take calls. Update it to call a Wisp.");
    }
  }

  /** The result for a request the server never answered with an operation result. */
  private failureOf(error: unknown, notOffered: string): BackendResult<never> {
    if (error instanceof RemoteError && error.code === "unauthorized") this.requirePairing();
    if (error instanceof RemoteError && error.code === "not_found") {
      return { ok: false, error: { code: "unsupported", message: notOffered, retryable: false } };
    }
    if (error instanceof RemoteError && error.code !== "network") {
      return { ok: false, error: { code: "unavailable", message: error.message, retryable: false } };
    }
    return this.unavailable();
  }

  private unavailable(): BackendResult<never> {
    return {
      ok: false,
      error: {
        code: "unavailable",
        message: `${this.options.serverName} cannot be reached right now. Wisps on it keep working.`,
        retryable: true,
      },
    };
  }

  /** Ends this device's access to the server; it must pair again to come back. */
  async signOut(): Promise<void> {
    const client = this.client;
    if (client && this.connected) await client.signOut().catch(() => undefined);
    await this.options.credentials.save(undefined);
    this.cursor = undefined;
    this.requirePairing("Signed out. Enter a pairing code from `wispctl pair` to use this server again.");
  }

  private async answer(client: RemoteClient, request: HostRequest): Promise<void> {
    let response: HostResponse;
    try {
      response = this.options.onHostRequest
        ? await this.options.onHostRequest(request)
        : { ok: false, message: "This app cannot do that." };
    } catch (error) {
      response = { ok: false, message: error instanceof Error ? error.message : "The app could not do that." };
    }
    // The server times the request out if this answer is lost.
    await client.answerHostRequest(request.id, response).catch(() => undefined);
  }

  private requirePairing(message = "This device needs to be paired with the server again."): void {
    this.connected = false;
    this.autoPair = false;
    this.options.onStatus("pairing_required", message);
  }

  private async run(): Promise<void> {
    const signal = this.controller.signal;
    this.attempt = 0;
    while (!signal.aborted) {
      let waitForUser = false;
      let pairedNow = false;
      try {
        this.options.onStage?.("transport");
        if (!this.transport) {
          const opened = await this.options.openTransport(signal);
          // Stopped while the transport was opening: nothing else may start.
          if (signal.aborted) {
            opened.close();
            break;
          }
          this.transport = opened;
          // A tunnel that exits is reopened on the next attempt.
          void opened.closed.then(() => {
            if (this.transport === opened) this.transport = undefined;
          });
        }
        const transport = this.transport;
        const client = new RemoteClient({
          baseUrl: transport.baseUrl,
          credentials: this.options.credentials,
          signal,
          ...(this.options.cookies ? { cookies: true } : {}),
          ...(transport.fetch ? { fetch: transport.fetch } : {}),
        });
        this.client = client;
        if (!this.options.credentials.load()) {
          this.options.onStage?.("pair");
          const code =
            this.pairingCode ||
            (this.autoPair || this.options.pairsByItself ? await transport.requestPairingCode?.(signal) : undefined);
          this.pairingCode = undefined;
          if (!code) {
            this.requirePairing("Enter a pairing code from `wispctl pair` on the server.");
            waitForUser = true;
          } else {
            pairedNow = true;
            await client.pair(code, this.deviceName ?? this.options.deviceName);
            // Paired again: nothing from before can be replayed.
            this.cursor = undefined;
          }
        }
        if (!waitForUser) {
          const pinned = this.options.credentials.load()?.serverId;
          this.options.onStage?.("server");
          const server = await client.describe();
          if (pinned && server.serverId !== pinned) {
            throw new FatalTransportError(
              "This is not the server this device paired with. Remove the connection and add it again.",
              "wrong_server",
            );
          }
          this.options.onServer?.(server);
          const mismatch = protocolMismatch(this.options.serverName, server);
          if (mismatch) throw new FatalTransportError(mismatch, "version");
          if (signal.aborted) break;
          this.options.onStage?.("events");
          const stream = new AbortController();
          const stopStream = (): void => stream.abort();
          signal.addEventListener("abort", stopStream, { once: true });
          this.stream = stream;
          this.interrupted = undefined;
          try {
            await this.followEvents(client, stream.signal);
          } finally {
            this.stream = undefined;
            signal.removeEventListener("abort", stopStream);
            stream.abort();
          }
          const interrupted = this.interrupted;
          this.interrupted = undefined;
          if (interrupted && !signal.aborted) {
            // A check found the stream dead: reopen it now, from its cursor.
            this.disconnected("The connection to the server was interrupted. Reconnecting…", interrupted);
            continue;
          }
          // The server ended the stream: it is shutting down or revoked this device.
          this.disconnected("The server closed the connection. Reconnecting…");
        }
      } catch (error) {
        if (signal.aborted) break;
        this.connected = false;
        if (error instanceof FatalTransportError) {
          this.options.onStatus("error", error.message, failureOf(error));
          waitForUser = true;
        } else if (error instanceof RemoteError && error.code === "unauthorized") {
          if (this.options.pairsByItself && !pairedNow) {
            // A fresh code is at hand; only one the server just refused stops here.
            await this.options.credentials.save(undefined);
            continue;
          }
          this.requirePairing(
            this.everConnected
              ? undefined
              : "The pairing code has expired, was already used, or is wrong. Get a new one with `wispctl pair`.",
          );
          waitForUser = true;
        } else {
          const explained = (await this.transport?.explainFailure?.(error)) ?? error;
          if (signal.aborted) break;
          if (explained instanceof ServerMovedError && !this.moved) {
            this.moved = true;
            if (explained.pairingCode) this.pairingCode = explained.pairingCode;
            this.transport?.close();
            this.transport = undefined;
            continue;
          }
          if (explained instanceof FatalTransportError) {
            this.options.onStatus("error", explained.message, failureOf(explained));
            waitForUser = true;
          } else {
            this.disconnected(
              explained instanceof Error ? explained.message : "The server cannot be reached.",
              failureOf(explained),
            );
          }
        }
      }
      if (signal.aborted) break;
      if (waitForUser) {
        this.waitingFor = "user";
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
        this.wake = undefined;
        this.waitingFor = undefined;
        this.attempt = 0;
        continue;
      }
      const delay = (this.options.backoffMs ?? defaultBackoff)(this.attempt++);
      this.options.onRetry?.(this.attempt, delay);
      this.waitingFor = "retry";
      await this.sleep(delay);
      this.waitingFor = undefined;
    }
    this.connected = false;
    this.transport?.close();
    this.transport = undefined;
  }

  /** Follows the event stream until it ends or `signal` ends it. */
  private async followEvents(client: RemoteClient, signal: AbortSignal): Promise<void> {
    await client.streamEvents(
      this.cursor,
      {
        onOpen: () => {
          this.attempt = 0;
          this.moved = false;
          this.connected = true;
          this.options.onStatus("connected");
          if (!this.everConnected || this.cursor === undefined) {
            this.everConnected = true;
            this.options.onReset();
          }
        },
        onEvent: (id, type, payload) => {
          if (id) this.cursor = id;
          if (type === "resync") this.options.onReset();
          else if (type === "hostRequest") void this.answer(client, payload as HostRequest);
          else this.options.onEvent(type, payload);
        },
        onCursor: (id) => {
          this.cursor = id;
        },
        onActivity: () => {
          this.activity++;
        },
      },
      signal,
    );
  }

  private disconnected(message: string, failure?: RemoteSessionFailure): void {
    this.connected = false;
    this.options.onStatus(this.everConnected ? "reconnecting" : "connecting", message, failure);
  }

  /** Waits, or returns early when stopped or restarted. */
  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      function done(): void {
        clearTimeout(timer);
        resolve();
      }
      this.wake = done;
    }).then(() => {
      this.wake = undefined;
    });
  }
}

/** Resolves after `ms`, or as soon as `signal` ends. */
function waitFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}

function failureOf(error: unknown): RemoteSessionFailure | undefined {
  // Nothing answered: the server is off, or this device cannot reach it.
  if (error instanceof RemoteError && error.code === "network") return { failure: "unreachable" };
  if (!(error instanceof TransportError) || (!error.failure && !error.details)) return undefined;
  return { ...(error.failure ? { failure: error.failure } : {}), ...(error.details ? { details: error.details } : {}) };
}

/** Why this app cannot talk to the server, when their protocols differ. */
function protocolMismatch(serverName: string, server: ServerDescriptor): string | undefined {
  if (server.protocolVersion === REMOTE_PROTOCOL_VERSION) return undefined;
  // Servers too old to report a protocol are older still.
  return !(server.protocolVersion > REMOTE_PROTOCOL_VERSION)
    ? `${serverName} runs an older Wisp server (${server.version}) that this app cannot use. Update the server to connect.`
    : `${serverName} runs a newer Wisp server (${server.version}) than this app understands. Update this app to connect.`;
}

function cancelled(): BackendResult<never> {
  return { ok: false, error: { code: "aborted", message: "Attaching was cancelled.", retryable: false } };
}

function invalid(message: string): BackendResult<never> {
  return { ok: false, error: { code: "invalid_request", message, retryable: false } };
}
