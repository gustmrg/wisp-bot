import { type IncomingMessage, STATUS_CODES } from "node:http";
import type { Duplex } from "node:stream";

import { type RawData, type WebSocket, WebSocketServer } from "ws";

import { sanitizeBackendError } from "../backend/backend-error.js";
import type { StructuredLogger } from "../backend/structured-logger.js";
import type { CallHandle, CallService } from "../backend/voice-call/call-service.js";
import { REMOTE_API_PREFIX } from "../shared/remote-protocol.js";
import { isVoiceLanguage } from "../shared/voice.js";
import {
  CALL_SOCKET_PATH,
  type CallServerEvent,
  MAX_CALL_INPUT_FRAME_BYTES,
  parseCallClientMessage,
} from "../shared/voice-call.js";
import { boundedString, HttpError } from "./errors.js";

/** Keeps a quiet call (a muted microphone) open through proxies and the server's idle timeout. */
const PING_INTERVAL_MS = 20_000;
const MAX_TEXT_FRAME_BYTES = 4096;

export interface CallSocketsOptions {
  calls: Pick<CallService, "open">;
  /** Authenticates the upgrade and returns its device; see `HttpApi.authorizeUpgrade`. */
  authorize: (request: IncomingMessage) => string;
  logger: Pick<StructuredLogger, "warn">;
}

export interface CallSockets {
  /** Takes an HTTP upgrade; false when it is not for a call, so another handler may take it. */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  /** Ends the calls of a device whose access was revoked. */
  closeDevice(deviceId: string): void;
  close(): void;
}

/** Each call runs on a WebSocket of its own: microphone audio in, the Wisp's speech and the call's events out. */
export function createCallSockets(options: CallSocketsOptions): CallSockets {
  const server = new WebSocketServer({ noServer: true, maxPayload: MAX_CALL_INPUT_FRAME_BYTES });
  const devices = new Map<WebSocket, string>();

  const run = async (socket: WebSocket, conversationId: string, language: string | undefined): Promise<void> => {
    const send = (event: CallServerEvent): void => {
      if (socket.readyState !== socket.OPEN) return;
      socket.send(JSON.stringify(event));
      if (event.type === "ended") socket.close(1000);
    };
    let alive = true;
    socket.on("pong", () => {
      alive = true;
    });
    const ping = setInterval(() => {
      if (!alive) {
        socket.terminate();
        return;
      }
      alive = false;
      socket.ping();
    }, PING_INTERVAL_MS);
    let handle: CallHandle | undefined;
    let closed = false;
    socket.on("error", () => {
      options.logger.warn("call_socket_error", {});
    });
    socket.once("close", () => {
      closed = true;
      clearInterval(ping);
      devices.delete(socket);
      handle?.end();
    });
    socket.on("message", (data: RawData, isBinary: boolean) => {
      if (!handle) return;
      const bytes = bytesOf(data);
      if (isBinary) {
        if (bytes.length % 2 === 0) handle.receiveAudio(bytes);
        return;
      }
      if (bytes.length > MAX_TEXT_FRAME_BYTES) return;
      let message: unknown;
      try {
        message = JSON.parse(Buffer.from(bytes).toString("utf8"));
      } catch {
        return;
      }
      const parsed = parseCallClientMessage(message);
      if (parsed) handle.receiveMessage(parsed);
    });
    try {
      const opened = await options.calls.open(
        { conversationId, ...(language ? { language } : {}) },
        { send, sendAudio: (frame) => socket.readyState === socket.OPEN && socket.send(frame) },
      );
      if (closed) opened.end();
      else handle = opened;
    } catch (error) {
      send({ type: "ended", reason: "failed", error: sanitizeBackendError(error) });
    }
  };

  return {
    handleUpgrade(request, socket, head) {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname !== `${REMOTE_API_PREFIX}${CALL_SOCKET_PATH}`) return false;
      let deviceId: string;
      let conversationId: string;
      let language: string | undefined;
      try {
        deviceId = options.authorize(request);
        conversationId = boundedString(url.searchParams.get("conversationId") ?? undefined, 128);
        const requested = url.searchParams.get("language") ?? "auto";
        if (!isVoiceLanguage(requested)) throw new HttpError(400, "invalid_request", "The call language is invalid.");
        language = requested === "auto" ? undefined : requested;
      } catch (error) {
        refuse(socket, error instanceof HttpError ? error : new HttpError(400, "invalid_request", "Invalid call."));
        return true;
      }
      server.handleUpgrade(request, socket, head, (webSocket) => {
        devices.set(webSocket, deviceId);
        run(webSocket, conversationId, language).catch(() => {
          options.logger.warn("call_socket_failed", {});
          webSocket.terminate();
        });
      });
      return true;
    },
    closeDevice(deviceId) {
      for (const [socket, owner] of devices) if (owner === deviceId) socket.close(1008);
    },
    close() {
      for (const socket of devices.keys()) socket.close(1001);
      server.close();
    },
  };
}

function refuse(socket: Duplex, error: HttpError): void {
  const body = JSON.stringify({ ok: false, error: { code: error.code, message: error.message, retryable: false } });
  socket.end(
    `HTTP/1.1 ${error.status} ${STATUS_CODES[error.status] ?? "Error"}\r\n` +
      `Content-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
}

function bytesOf(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}
