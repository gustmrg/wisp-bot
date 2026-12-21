import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { WispBackendError } from "../backend/backend-error.js";

import { toBackendResult, type HandlerEvent } from "../backend/handlers/guarded-handlers.js";
import type { BackendResult } from "../shared/contracts.js";
import { WISP_IPC_CHANNELS } from "../shared/contracts.js";
import { encodeRemoteJson } from "../shared/remote-codec.js";
import {
  REMOTE_API_PREFIX,
  REMOTE_PROTOCOL_VERSION,
  type DeviceCredentials,
  type HostRequest,
  type HostResponse,
  type WebSession,
  type RemoteEventType,
  type ServerDescriptor,
  type ServerSummary,
  WORKSPACE_UPLOAD_PATH,
} from "../shared/remote-protocol.js";
import type { WorkspaceAttachment } from "../shared/workspace.js";
import type { StructuredLogger } from "../backend/structured-logger.js";
import type { DeviceAuth } from "./device-auth.js";
import { boundedString, HttpError, invalidRequest, unauthorized } from "./errors.js";
import type { EventHub, HubEvent } from "./event-hub.js";
import { readJsonBody, sendCompressibleJson, sendError, sendJson } from "./http-util.js";
import { serveWeb } from "./web-assets.js";

/** Every authenticated device acts for the single owner, so approvals are shared between them. */
export const OWNER_PRINCIPAL_ID = 1;
const OWNER_EVENT: HandlerEvent = { sender: { id: OWNER_PRINCIPAL_ID } };

const DEFAULT_BODY_LIMIT = 2 * 1024 * 1024;
// Base64 of the largest accepted recording (25 MiB) plus the JSON around it.
const AUDIO_BODY_LIMIT = 36 * 1024 * 1024;
/** Maximum size of a single workspace file upload over HTTP (512 MiB). */
export const MAX_WORKSPACE_UPLOAD_BYTES = 512 * 1024 * 1024;
const MAX_EVENT_STREAMS = 64;
const HEARTBEAT_MS = 20_000;
// A client this far behind is dropped; it reconnects and replays or resyncs.
const MAX_STREAM_BACKLOG_BYTES = 8 * 1024 * 1024;

const PUSH_OPERATIONS = new Set([
  "agentEvent",
  "conversationChanged",
  "wispsChanged",
  "mcpSettingsChanged",
  "pluginSettingsChanged",
  "scheduledMessagesChanged",
  "messageQueueChanged",
  "jobsChanged",
  "triggersChanged",
  "whatsappChannelChanged",
  "updateState",
]);

export type OperationListener = (event: HandlerEvent, payload: unknown) => Promise<BackendResult<unknown>>;

/** A file a device sends into a Wisp's workspace, read straight from the request. */
export interface WorkspaceUpload {
  conversationId: string;
  name: string;
  size: number;
  content: AsyncIterable<Uint8Array>;
}

export interface HttpApiOptions {
  auth: DeviceAuth;
  hub: EventHub;
  /** Runtime operations by IPC channel. */
  operations: ReadonlyMap<string, OperationListener>;
  serverId: string;
  version: string;
  /**
   * Host names the Host header may carry, on any port: a tunnel or container
   * can forward a different port. Any other name is refused, which blocks DNS
   * rebinding.
   */
  allowedHostNames: ReadonlySet<string>;
  /** Browser origins allowed to call the API; requests from any other origin are refused. */
  allowedOrigins: ReadonlySet<string>;
  logger: Pick<StructuredLogger, "warn">;
  /** While true (a backup is being written), operations wait for the client to retry. */
  isPaused?: () => boolean;
  /** The exact HTTPS origin a private proxy serves the server at, if any. */
  publicOrigin?: string;
  /** The browser app's files, served on every path outside the API. */
  webRoot?: string;
  /** Stores an uploaded file in a Wisp's workspace; without it, uploads are not offered. */
  uploadWorkspaceFile?: (upload: WorkspaceUpload) => Promise<WorkspaceAttachment>;
  /** Returns lightweight operational state for `GET /api/v1/summary`. */
  getSummary?: () => ServerSummary;
}

export interface HttpApi {
  handle(request: IncomingMessage, response: ServerResponse): void;
  /**
   * Asks the device behind the current operation to do something on its
   * screen. Only a local device can: on another computer a server path means
   * nothing. `device` instead asks that device wherever it runs, for requests
   * that carry everything they need, such as an OAuth redirect relay.
   */
  requestHost(
    request: DistributiveOmit<HostRequest, "id">,
    timeoutMs: number,
    unsupported: string,
    options?: { device?: string },
  ): Promise<HostResponse>;
  /** The device behind the current operation; undefined outside an operation. */
  callerDevice(): { deviceId: string; local: boolean } | undefined;
  /**
   * Authenticates a WebSocket upgrade and returns its device. A browser's
   * cookie session must come from the app's own origin, which a browser always
   * sends on a WebSocket, so another site cannot open one with the cookies.
   */
  authorizeUpgrade(request: IncomingMessage): string;
  /** Number of currently open SSE event streams. */
  activeStreamCount(): number;
  /** Ends every open event stream, e.g. on shutdown. */
  closeStreams(): void;
  /**
   * Serves another public origin, and the browser app, alongside the ones the
   * server started with; undefined goes back to those. The desktop app's
   * server uses it while remote access to its computer is on.
   */
  setPublicAccess(access: { publicOrigin: string; webRoot?: string } | undefined): void;
}

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

/** The device whose operation is running, so host requests reach the right screen. */
const caller = new AsyncLocalStorage<{ deviceId: string }>();

export function createHttpApi(options: HttpApiOptions): HttpApi {
  const { auth, hub, logger } = options;
  const streams = new Map<ServerResponse, { deviceId: string; cleanup: (reason?: string) => void }>();
  const hostRequests = new Map<string, { deviceId: string; resolve: (response: HostResponse) => void }>();
  const channelsByOperation = new Map<string, string>();
  for (const [operation, channel] of Object.entries(WISP_IPC_CHANNELS)) {
    if (!PUSH_OPERATIONS.has(operation) && options.operations.has(channel)) {
      channelsByOperation.set(operation, channel);
    }
  }
  const descriptor: ServerDescriptor = {
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    serverId: options.serverId,
    bootId: hub.bootId,
    version: options.version,
    operations: [...channelsByOperation.keys()].sort(),
  };
  const failHostRequests = (deviceId: string, message: string): void => {
    for (const [id, pending] of hostRequests) {
      if (pending.deviceId !== deviceId) continue;
      hostRequests.delete(id);
      pending.resolve({ ok: false, message });
    }
  };
  auth.onRevoke((deviceId) => {
    for (const [response, stream] of [...streams]) {
      if (stream.deviceId !== deviceId) continue;
      stream.cleanup("The device was revoked.");
      response.destroy();
    }
    failHostRequests(deviceId, "The device was revoked.");
  });
  let publicOrigin = options.publicOrigin;
  /** Parsed once per change rather than on each of the several checks a request makes. */
  let publicHostname = hostnameOfOrigin(publicOrigin);
  let webRoot = options.webRoot;
  let publicAccess: URL | undefined;

  /** The origin the browser sees for this request: the public HTTPS origin, or a loopback address. */
  const ownOrigin = (request: IncomingMessage): string => {
    const host = request.headers.host ?? "";
    if (publicOrigin && hostNameOf(host) === publicHostname) return publicOrigin;
    return `http://${host}`;
  };

  /**
   * Browser sessions use HttpOnly cookies, so the page's scripts never hold a
   * token. A cookie-authenticated change must come from the app's own origin
   * and carry a header a cross-site form cannot set.
   */
  const assertSameOriginRequest = (request: IncomingMessage): void => {
    if (request.headers.origin !== ownOrigin(request) || request.headers["x-wisp-request"] !== "1") {
      throw new HttpError(403, "forbidden", "This request must come from the Wisp app.");
    }
  };

  const authenticate = (request: IncomingMessage): string => {
    const header = request.headers.authorization;
    if (header?.startsWith("Bearer ")) return auth.authenticate(header.slice("Bearer ".length), "bearer");
    const token = cookiesOf(request).get(ACCESS_COOKIE);
    if (!token) throw unauthorized();
    if (request.method !== "GET" && request.method !== "HEAD") assertSameOriginRequest(request);
    return auth.authenticate(token, "web");
  };

  const setSessionCookies = (
    request: IncomingMessage,
    response: ServerResponse,
    credentials: DeviceCredentials | undefined,
  ): void => {
    const secure = ownOrigin(request).startsWith("https:") ? "; Secure" : "";
    const attributes = `HttpOnly; SameSite=Strict${secure}`;
    response.setHeader("Set-Cookie", [
      `${ACCESS_COOKIE}=${credentials?.accessToken ?? ""}; Path=${REMOTE_API_PREFIX}; Max-Age=${credentials ? 900 : 0}; ${attributes}`,
      `${REFRESH_COOKIE}=${credentials?.refreshToken ?? ""}; Path=${REMOTE_API_PREFIX}/auth; Max-Age=${credentials ? 30 * 86_400 : 0}; ${attributes}`,
    ]);
  };

  const checkCaller = (request: IncomingMessage): void => {
    const hostName = hostNameOf(request.headers.host);
    if (!options.allowedHostNames.has(hostName) && hostName !== publicAccess?.hostname) {
      throw new HttpError(403, "forbidden", "This host name is not served here.");
    }
    const origin = request.headers.origin;
    if (
      origin !== undefined &&
      !options.allowedOrigins.has(origin) &&
      origin !== publicAccess?.origin &&
      origin !== ownOrigin(request)
    ) {
      throw new HttpError(403, "forbidden", "This origin may not call the Wisp server.");
    }
  };

  const route = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (ownOrigin(request).startsWith("https:")) {
      response.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    checkCaller(request);
    const { pathname, searchParams } = new URL(request.url ?? "/", "http://localhost");
    const method = request.method ?? "GET";
    if (pathname === "/health" && method === "GET") {
      // The server ID lets the desktop app check that a proxy's address reaches this server.
      sendJson(response, 200, { ok: true, value: { status: "ok", serverId: options.serverId } });
      return;
    }
    if (!pathname.startsWith(`${REMOTE_API_PREFIX}/`)) {
      if (webRoot && (method === "GET" || method === "HEAD")) {
        await serveWeb(request, response, webRoot, pathname, method === "HEAD");
        return;
      }
      throw new HttpError(404, "not_found", "Not found.");
    }
    const path = pathname.slice(REMOTE_API_PREFIX.length);

    if (path === "/auth/pair" && method === "POST") {
      const body = asRecord(await readJsonBody(request, DEFAULT_BODY_LIMIT));
      const web = body.mode === "web";
      if (web) assertSameOriginRequest(request);
      const credentials = auth.pair(
        boundedString(body.code, 64),
        boundedString(body.deviceName, 128),
        web ? "web" : "bearer",
      );
      if (!web) {
        sendJson(response, 200, { ok: true, value: credentials });
        return;
      }
      setSessionCookies(request, response, credentials);
      sendJson(response, 200, { ok: true, value: webSessionOf(credentials) });
      return;
    }
    if (path === "/auth/refresh" && method === "POST") {
      const body = asRecord((await readJsonBody(request, DEFAULT_BODY_LIMIT)) ?? {});
      if (body.refreshToken !== undefined) {
        sendJson(response, 200, { ok: true, value: auth.refresh(boundedString(body.refreshToken, 128), "bearer") });
        return;
      }
      assertSameOriginRequest(request);
      const token = cookiesOf(request).get(REFRESH_COOKIE);
      try {
        if (!token) throw unauthorized();
        const credentials = auth.refresh(token, "web");
        setSessionCookies(request, response, credentials);
        sendJson(response, 200, { ok: true, value: webSessionOf(credentials) });
      } catch (error) {
        if (error instanceof HttpError && error.status === 401) {
          setSessionCookies(request, response, undefined);
        }
        throw error;
      }
      return;
    }

    const deviceId = authenticate(request);
    if (path === "/server" && method === "GET") {
      sendJson(response, 200, { ok: true, value: descriptor });
      return;
    }
    if (path === "/summary" && method === "GET" && options.getSummary) {
      sendJson(response, 200, { ok: true, value: options.getSummary() });
      return;
    }
    if (path === "/auth/logout" && method === "POST") {
      auth.revoke(deviceId);
      setSessionCookies(request, response, undefined);
      sendJson(response, 200, { ok: true, value: {} });
      return;
    }
    if (path === "/events" && method === "GET") {
      const lastEventId = request.headers["last-event-id"];
      const cursor = (Array.isArray(lastEventId) ? lastEventId[0] : lastEventId) ?? searchParams.get("after");
      openEventStream(request, response, deviceId, cursor ?? undefined);
      return;
    }
    if (path.startsWith("/rpc/") && method === "POST") {
      if (options.isPaused?.()) {
        throw new HttpError(503, "unavailable", "The server is writing a backup. Try again in a moment.", true);
      }
      const operation = path.slice("/rpc/".length);
      const channel = channelsByOperation.get(operation);
      const listener = channel ? options.operations.get(channel) : undefined;
      if (!listener) throw new HttpError(404, "not_found", "This server does not offer that operation.");
      const limit = operation === "transcribeAudio" ? AUDIO_BODY_LIMIT : DEFAULT_BODY_LIMIT;
      const payload = await readJsonBody(request, limit);
      await sendCompressibleJson(
        request,
        response,
        200,
        await caller.run({ deviceId }, () => listener(OWNER_EVENT, payload)),
      );
      return;
    }
    if (path === WORKSPACE_UPLOAD_PATH && method === "POST" && options.uploadWorkspaceFile) {
      if (options.isPaused?.()) {
        throw new HttpError(503, "unavailable", "The server is writing a backup. Try again in a moment.", true);
      }
      const upload = options.uploadWorkspaceFile;
      const declared = request.headers["content-length"];
      const size = Number(declared);
      if (declared === undefined || !Number.isSafeInteger(size) || size < 0) {
        throw new HttpError(411, "invalid_request", "An upload must declare its size.");
      }
      if (size > MAX_WORKSPACE_UPLOAD_BYTES) {
        if (!request.complete) response.setHeader("Connection", "close");
        throw new HttpError(413, "payload_too_large", "The uploaded file is too large.");
      }
      const conversationId = boundedString(searchParams.get("conversationId") ?? undefined, 128);
      const name = boundedString(searchParams.get("name") ?? undefined, 255);
      const result = await toBackendResult(() => upload({ conversationId, name, size, content: request }));
      // Refused before the body was read (a full workspace): end the connection instead of reading it all.
      if (!request.complete) response.setHeader("Connection", "close");
      sendJson(response, 200, result);
      return;
    }
    if (path.startsWith("/host-requests/") && method === "POST") {
      const id = path.slice("/host-requests/".length);
      const pending = hostRequests.get(id);
      // Only the device that was asked may answer.
      if (!pending || pending.deviceId !== deviceId) throw new HttpError(404, "not_found", "No such host request.");
      const body = asRecord(await readJsonBody(request, DEFAULT_BODY_LIMIT));
      hostRequests.delete(id);
      pending.resolve(parseHostResponse(body));
      sendJson(response, 200, { ok: true, value: {} });
      return;
    }
    throw new HttpError(404, "not_found", "Not found.");
  };

  const openEventStream = (
    request: IncomingMessage,
    response: ServerResponse,
    deviceId: string,
    cursor: string | undefined,
  ): void => {
    if (streams.size >= MAX_EVENT_STREAMS) {
      throw new HttpError(503, "unavailable", "Too many event streams are open.", true);
    }
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Accel-Buffering": "no",
    });
    const write = (text: string): void => {
      if (response.writableEnded) return;
      response.write(text);
      if (response.writableLength > MAX_STREAM_BACKLOG_BYTES) response.destroy();
    };
    const writeEvent = (event: HubEvent): void => write(event.sseFrame);
    const writeResync = (): void => {
      const type: RemoteEventType = "resync";
      // Carries the current cursor so the client resumes from here after reloading.
      write(`id: ${hub.cursor}\nevent: ${type}\ndata: {}\n\n`);
    };
    // The stream is authorized once; only revocation ends it. Access token
    // expiry does not: the client refreshes for its next request instead.
    const subscription = hub.subscribe(cursor, writeEvent);
    const heartbeat = setInterval(() => write(": keep-alive\n\n"), HEARTBEAT_MS);
    let cleaned = false;
    const cleanup = (reason = "The app disconnected."): void => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      subscription.unsubscribe();
      streams.delete(response);
      response.off("close", onClose);
      request.off("close", onClose);
      // Nothing can answer this device's requests once its last stream is gone.
      if (![...streams.values()].some((stream) => stream.deviceId === deviceId)) {
        failHostRequests(deviceId, reason);
      }
    };
    const onClose = (): void => cleanup();
    streams.set(response, { deviceId, cleanup });
    write("retry: 2000\n\n");
    // Without this, a client has no cursor until the first event, and a drop before then would make it reload.
    if (cursor === undefined) write(`id: ${hub.cursor}\n\n`);
    if (subscription.resync) writeResync();
    for (const event of subscription.replay) writeEvent(event);
    response.once("close", onClose);
    request.once("close", onClose);
  };

  return {
    authorizeUpgrade(request) {
      checkCaller(request);
      const header = request.headers.authorization;
      if (header?.startsWith("Bearer ")) return auth.authenticate(header.slice("Bearer ".length), "bearer");
      const token = cookiesOf(request).get(ACCESS_COOKIE);
      if (!token) throw unauthorized();
      if (request.headers.origin !== ownOrigin(request)) {
        throw new HttpError(403, "forbidden", "This request must come from the Wisp app.");
      }
      return auth.authenticate(token, "web");
    },
    callerDevice() {
      const deviceId = caller.getStore()?.deviceId;
      return deviceId ? { deviceId, local: auth.isLocal(deviceId) } : undefined;
    },
    activeStreamCount() {
      return streams.size;
    },
    async requestHost(request, timeoutMs, unsupported, requestOptions) {
      const deviceId = requestOptions?.device ?? caller.getStore()?.deviceId;
      if (!deviceId || (!requestOptions?.device && !auth.isLocal(deviceId))) {
        throw new WispBackendError("unsupported", unsupported);
      }
      const targets = [...streams].filter(([, stream]) => stream.deviceId === deviceId).map(([response]) => response);
      if (targets.length === 0) {
        throw new WispBackendError("unavailable", "Wisp is not connected to the app on this computer.", true);
      }
      const id = randomUUID();
      const answer = new Promise<HostResponse>((resolve) => {
        hostRequests.set(id, { deviceId, resolve });
      });
      const timer = setTimeout(() => {
        hostRequests.get(id)?.resolve({ ok: false, message: "The app did not answer in time." });
        hostRequests.delete(id);
      }, timeoutMs);
      const event = { ...request, id } as HostRequest;
      const frame = `event: hostRequest\ndata: ${encodeRemoteJson(event)}\n\n`;
      for (const response of targets) {
        if (!response.writableEnded) response.write(frame);
      }
      try {
        return await answer;
      } finally {
        clearTimeout(timer);
      }
    },
    handle(request, response) {
      route(request, response).catch((error: unknown) => {
        if (response.headersSent || response.destroyed) {
          response.destroy();
          return;
        }
        if (!(error instanceof HttpError)) {
          logger.warn("http_request_failed", { name: error instanceof Error ? error.name : "unknown" });
        }
        sendError(
          response,
          error instanceof HttpError
            ? error
            : new HttpError(500, "internal_error", "The server could not complete the request."),
        );
      });
    },
    closeStreams() {
      for (const [response, stream] of [...streams]) {
        stream.cleanup();
        response.end();
      }
      streams.clear();
    },
    setPublicAccess(access) {
      publicAccess = access ? new URL(access.publicOrigin) : undefined;
      publicOrigin = access?.publicOrigin ?? options.publicOrigin;
      publicHostname = hostnameOfOrigin(publicOrigin);
      webRoot = access?.webRoot ?? options.webRoot;
    },
  };
}

function hostnameOfOrigin(origin: string | undefined): string | undefined {
  return origin ? new URL(origin).hostname : undefined;
}

const ACCESS_COOKIE = "wisp_access";
const REFRESH_COOKIE = "wisp_refresh";

function cookiesOf(request: IncomingMessage): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator > 0) cookies.set(part.slice(0, separator).trim(), part.slice(separator + 1).trim());
  }
  return cookies;
}

/** What a browser learns about its session; the tokens stay in HttpOnly cookies. */
function webSessionOf(credentials: DeviceCredentials): WebSession {
  return {
    deviceId: credentials.deviceId,
    serverId: credentials.serverId,
    accessExpiresAt: credentials.accessExpiresAt,
  };
}

function parseHostResponse(body: Record<string, unknown>): HostResponse {
  if (body.ok === false) {
    return { ok: false, message: typeof body.message === "string" ? body.message.slice(0, 500) : "The app failed." };
  }
  const value = body.value;
  if (value === undefined) return { ok: true };
  if (
    !Array.isArray(value) ||
    value.length > 100 ||
    !value.every((item) => typeof item === "string" && item.length < 16_384)
  ) {
    throw invalidRequest();
  }
  return { ok: true, value: value as string[] };
}

function hostNameOf(host: string | undefined): string {
  try {
    return host ? new URL(`http://${host}`).hostname : "";
  } catch {
    return "";
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidRequest();
  return value as Record<string, unknown>;
}
