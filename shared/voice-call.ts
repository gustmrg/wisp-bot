import type { BackendError } from "./contracts.js";
import { isVoiceLanguage } from "./voice.js";

/**
 * A voice call with one Wisp. The client streams microphone audio and plays
 * the Wisp's speech; the backend owns the speech providers, the turns, and
 * every decision about interrupting the Wisp.
 *
 * Audio is 16-bit little-endian mono PCM: the microphone at
 * CALL_INPUT_SAMPLE_RATE, the Wisp's speech at CALL_OUTPUT_SAMPLE_RATE.
 */
export const CALL_INPUT_SAMPLE_RATE = 16_000;
export const CALL_OUTPUT_SAMPLE_RATE = 24_000;

/**
 * Each frame of the Wisp's speech starts with the reply's generation as a
 * little-endian uint32, so a client drops audio from a reply that was cut.
 */
export const CALL_AUDIO_HEADER_BYTES = 4;

/**
 * The WebSocket a call runs on, under the server's API prefix:
 * `?conversationId=…&language=…`. Text frames carry JSON messages, binary
 * frames audio.
 */
export const CALL_SOCKET_PATH = "/call";

/** At most this much microphone audio in one frame: a second of input. */
export const MAX_CALL_INPUT_FRAME_BYTES = CALL_INPUT_SAMPLE_RATE * 2;

export type CallState = "connecting" | "listening" | "thinking" | "speaking" | "paused" | "ended";

export type CallEndReason = "hangup" | "failed";

/** What the client tells the call, besides microphone audio. */
export type CallClientMessage =
  /** The person pressed the button that stops the Wisp's reply. */
  | { type: "interrupt" }
  /** The first audio of a reply started playing, or all of it finished. */
  | { type: "playback"; generation: number; state: "started" | "idle" };

/** What the call tells the client, besides the Wisp's speech. */
export type CallServerEvent =
  | { type: "state"; state: CallState }
  | { type: "caption"; role: "user"; text: string; final: boolean }
  | { type: "caption"; role: "wisp"; text: string; final?: boolean }
  /**
   * Controls the reply that is playing: `pause` and `resume` hold it while the
   * person may be interrupting, `stop` drops it, and `end` says no more audio
   * follows, so the client reports `idle` once what it has finished playing.
   */
  | { type: "playback"; action: "pause" | "resume" | "stop" | "end"; generation: number }
  /** Something failed but the call goes on, such as one reply that could not be spoken. */
  | { type: "error"; error: BackendError }
  | { type: "ended"; reason: CallEndReason; error?: BackendError };

export function parseCallClientMessage(value: unknown): CallClientMessage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const message = value as Record<string, unknown>;
  if (message.type === "interrupt") return { type: "interrupt" };
  if (
    message.type === "playback" &&
    Number.isSafeInteger(message.generation) &&
    (message.state === "started" || message.state === "idle")
  ) {
    return { type: "playback", generation: message.generation as number, state: message.state };
  }
  return undefined;
}

export interface StartCallRequest {
  conversationId: string;
  language: string;
}

/** What a client's call hears: the call's events, and the Wisp's speech with its generation read off. */
export type CallUpdate = CallServerEvent | { type: "audio"; generation: number; pcm: Uint8Array };

export function parseStartCallRequest(value: unknown): StartCallRequest | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { conversationId, language } = value as Record<string, unknown>;
  if (typeof conversationId !== "string" || !conversationId || conversationId.length > 128) return undefined;
  return isVoiceLanguage(language) ? { conversationId, language } : undefined;
}

/** Microphone audio a client may send: whole 16-bit samples, at most a second of them. */
export function isCallAudio(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array && value.length % 2 === 0 && value.length <= MAX_CALL_INPUT_FRAME_BYTES;
}
