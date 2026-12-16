import type { BackendError, BackendResult } from "../shared/contracts.js";
import { REMOTE_API_PREFIX } from "../shared/remote-protocol.js";
import {
  CALL_AUDIO_HEADER_BYTES,
  CALL_SOCKET_PATH,
  type CallClientMessage,
  type CallServerEvent,
  type CallUpdate,
  type StartCallRequest,
} from "../shared/voice-call.js";

const OPEN = 1;

const CONNECTION_LOST: BackendError = {
  code: "unavailable",
  message: "The call lost its connection to the server.",
  retryable: true,
};

/** The part of a WebSocket a call uses, which the browser's and the `ws` package's both have. */
export interface CallSocket {
  binaryType: string;
  readonly readyState: number;
  send(data: string | Uint8Array): void;
  close(code?: number): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: () => void): void;
}

/** A call as its client drives it. */
export interface CallLink {
  sendAudio(pcm: Uint8Array): void;
  sendMessage(message: CallClientMessage): void;
  /** Hangs up; the link reports the call ended. */
  close(): void;
}

export function callSocketUrl(baseUrl: string, request: StartCallRequest): string {
  const url = new URL(`${REMOTE_API_PREFIX}${CALL_SOCKET_PATH}`, baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.search = new URLSearchParams({ conversationId: request.conversationId, language: request.language }).toString();
  return url.toString();
}

/**
 * Runs a call over its WebSocket: reads the Wisp's speech off its frames and
 * reports exactly one `ended`, also when the connection drops or never opens.
 */
export function linkCall(socket: CallSocket, onUpdate: (update: CallUpdate) => void): CallLink {
  socket.binaryType = "arraybuffer";
  let ended = false;
  const end = (event: Extract<CallServerEvent, { type: "ended" }>): void => {
    if (ended) return;
    ended = true;
    onUpdate(event);
  };
  socket.addEventListener("message", ({ data }) => {
    if (ended) return;
    if (data instanceof ArrayBuffer) {
      if (data.byteLength < CALL_AUDIO_HEADER_BYTES) return;
      const generation = new DataView(data).getUint32(0, true);
      onUpdate({ type: "audio", generation, pcm: new Uint8Array(data, CALL_AUDIO_HEADER_BYTES) });
      return;
    }
    if (typeof data !== "string") return;
    let event: CallServerEvent;
    try {
      event = JSON.parse(data) as CallServerEvent;
    } catch {
      return;
    }
    if (event.type === "ended") end(event);
    else onUpdate(event);
  });
  socket.addEventListener("close", () => end({ type: "ended", reason: "failed", error: CONNECTION_LOST }));
  return {
    sendAudio(pcm) {
      if (!ended && socket.readyState === OPEN) socket.send(pcm);
    },
    sendMessage(message) {
      if (!ended && socket.readyState === OPEN) socket.send(JSON.stringify(message));
    },
    close() {
      end({ type: "ended", reason: "hangup" });
      socket.close(1000);
    },
  };
}

export interface CallClientOptions {
  /** Where the active server takes calls; see `RemoteSession.callSocket`. */
  target: (request: StartCallRequest) => Promise<BackendResult<{ url: string; headers: Record<string, string> }>>;
  connect: (url: string, headers: Record<string, string>) => CallSocket;
  onUpdate: (update: CallUpdate) => void;
}

/** The app's one call at a time; updates of a call it replaced are dropped. */
export interface CallClient {
  start(request: StartCallRequest): Promise<BackendResult<Record<string, never>>>;
  sendAudio(pcm: Uint8Array): void;
  sendMessage(message: CallClientMessage): void;
  end(): void;
}

export function createCallClient(options: CallClientOptions): CallClient {
  let current: CallLink | undefined;
  let starting = 0;
  const replace = (): void => {
    const previous = current;
    current = undefined;
    previous?.close();
  };
  return {
    async start(request) {
      replace();
      const attempt = ++starting;
      const target = await options.target(request);
      if (!target.ok) return target;
      // Another start or an end came first.
      if (attempt !== starting) return { ok: true, value: {} };
      const link: CallLink = linkCall(options.connect(target.value.url, target.value.headers), (update) => {
        if (current !== link) return;
        if (update.type === "ended") current = undefined;
        options.onUpdate(update);
      });
      current = link;
      return { ok: true, value: {} };
    },
    sendAudio: (pcm) => current?.sendAudio(pcm),
    sendMessage: (message) => current?.sendMessage(message),
    end() {
      starting++;
      current?.close();
    },
  };
}
