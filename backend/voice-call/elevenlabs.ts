import { CALL_INPUT_SAMPLE_RATE } from "../../shared/voice-call.js";
import { sanitizeBackendError, WispBackendError } from "../backend-error.js";
import type { StructuredLogger } from "../structured-logger.js";
import type { SpeechToText, SpeechToTextEvent, SpeechToTextStream, TextToSpeech } from "./call-session.js";

const API_ORIGIN = "https://api.elevenlabs.io";
const REALTIME_URL = "wss://api.elevenlabs.io/v1/speech-to-text/realtime";
/** Predicts the end of a turn from what was said, so short pauses split fewer sentences than silence alone. */
export const ELEVENLABS_STT_MODEL = "scribe_v3_live";
export const ELEVENLABS_TTS_MODEL = "eleven_flash_v2_5";
const OPEN_TIMEOUT_MS = 10_000;

/** Errors after which the transcription cannot go on, by Scribe message type. */
const FATAL_MESSAGES: Record<string, () => WispBackendError> = {
  auth_error: () => rejectedKey(),
  quota_exceeded: () => noCredit(),
  unaccepted_terms: () =>
    new WispBackendError("configuration_required", "Accept ElevenLabs' terms for speech-to-text in your account."),
};

export interface ElevenLabsOptions {
  apiKey: string;
  /** ISO-639-1 code; undefined lets ElevenLabs detect the language. */
  language?: string;
  fetch?: typeof fetch;
  logger?: Pick<StructuredLogger, "warn">;
}

/**
 * Scribe Realtime. The socket opens with a single-use token, so the API key
 * travels only in a request header, never in a URL.
 */
export function elevenLabsSpeechToText(
  options: ElevenLabsOptions & { connect?: (url: string) => WebSocket },
): SpeechToText {
  const doFetch = options.fetch ?? fetch;
  const connect = options.connect ?? ((url: string) => new WebSocket(url));
  return {
    async open(onEvent) {
      const response = await request(
        doFetch,
        `${API_ORIGIN}/v1/single-use-token/realtime_scribe`,
        { method: "POST", headers: { "xi-api-key": options.apiKey } },
        AbortSignal.timeout(OPEN_TIMEOUT_MS),
      );
      const { token } = (await response.json()) as { token?: unknown };
      if (typeof token !== "string") throw unavailable();
      const params = new URLSearchParams({
        model_id: ELEVENLABS_STT_MODEL,
        audio_format: `pcm_${CALL_INPUT_SAMPLE_RATE}`,
        commit_strategy: "turn_prediction",
        token,
      });
      if (options.language) params.set("language_code", options.language);
      return openRealtime(connect(`${REALTIME_URL}?${params}`), onEvent, options.logger);
    },
  };
}

function openRealtime(
  socket: WebSocket,
  onEvent: (event: SpeechToTextEvent) => void,
  logger: Pick<StructuredLogger, "warn"> | undefined,
): Promise<SpeechToTextStream> {
  let closing = false;
  let failed = false;
  const fail = (error: WispBackendError): void => {
    if (failed || closing) return;
    failed = true;
    onEvent({ type: "failed", error: sanitizeBackendError(error) });
    socket.close();
  };
  const stream: SpeechToTextStream = {
    send(pcm) {
      if (socket.readyState !== WebSocket.OPEN) return;
      socket.send(
        JSON.stringify({
          message_type: "input_audio_chunk",
          audio_base_64: Buffer.from(pcm).toString("base64"),
          commit: false,
          sample_rate: CALL_INPUT_SAMPLE_RATE,
        }),
      );
    },
    close() {
      closing = true;
      socket.close();
    },
  };
  return new Promise((resolve, reject) => {
    let started = false;
    const timer = setTimeout(() => {
      socket.close();
      reject(unavailable());
    }, OPEN_TIMEOUT_MS);
    socket.addEventListener("message", (message) => {
      const event = parseMessage(message.data);
      if (!event) return;
      const type = event.message_type;
      if (type === "session_started" && !started) {
        started = true;
        clearTimeout(timer);
        resolve(stream);
        return;
      }
      const fatal = typeof type === "string" ? FATAL_MESSAGES[type] : undefined;
      if (fatal) {
        clearTimeout(timer);
        if (started) fail(fatal());
        else reject(fatal());
        return;
      }
      const text = typeof event.text === "string" ? event.text : "";
      if (type === "partial_transcript") onEvent({ type: "partial", text });
      else if (type === "committed_transcript") onEvent({ type: "committed", text });
      else if (typeof event.error === "string") logger?.warn("call_transcription_warning", { type });
    });
    socket.addEventListener("close", () => {
      clearTimeout(timer);
      if (!started) reject(unavailable());
      else fail(new WispBackendError("unavailable", "The call lost its connection to ElevenLabs.", true));
    });
  });
}

/** Flash, streamed as 24 kHz PCM. */
export function elevenLabsTextToSpeech(options: ElevenLabsOptions & { voiceId: string }): TextToSpeech {
  const doFetch = options.fetch ?? fetch;
  return {
    async *stream(text, signal) {
      const response = await request(
        doFetch,
        `${API_ORIGIN}/v1/text-to-speech/${encodeURIComponent(options.voiceId)}/stream?output_format=pcm_24000`,
        {
          method: "POST",
          headers: { "xi-api-key": options.apiKey, "content-type": "application/json" },
          body: JSON.stringify({
            text,
            model_id: ELEVENLABS_TTS_MODEL,
            ...(options.language ? { language_code: options.language } : {}),
          }),
        },
        signal,
      );
      if (!response.body) throw unavailable();
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) yield chunk;
    },
  };
}

async function request(doFetch: typeof fetch, url: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
  let response: Response;
  try {
    response = await doFetch(url, { ...init, signal });
  } catch (error) {
    if (signal.aborted && !(error instanceof Error && error.name === "TimeoutError")) throw error;
    throw unavailable();
  }
  if (response.ok) return response;
  if (response.status === 401 || response.status === 403) throw rejectedKey();
  if (response.status === 402) throw noCredit();
  throw unavailable();
}

function parseMessage(data: unknown): Record<string, unknown> | undefined {
  if (typeof data !== "string") return undefined;
  try {
    const value: unknown = JSON.parse(data);
    return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function rejectedKey(): WispBackendError {
  return new WispBackendError(
    "configuration_required",
    "ElevenLabs rejected the API key. Update it in Settings → Voice input.",
  );
}

function noCredit(): WispBackendError {
  return new WispBackendError("configuration_required", "ElevenLabs has no credit left for this API key.");
}

function unavailable(): WispBackendError {
  return new WispBackendError("unavailable", "ElevenLabs is unavailable. Try again in a moment.", true);
}
