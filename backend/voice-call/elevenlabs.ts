import { type CallVoice, isCallVoiceId } from "../../shared/voice.js";
import { CALL_INPUT_SAMPLE_RATE } from "../../shared/voice-call.js";
import { sanitizeBackendError, WispBackendError } from "../backend-error.js";
import type { StructuredLogger } from "../structured-logger.js";
import type { SpeechToText, SpeechToTextEvent, SpeechToTextStream, TextToSpeech } from "./call-session.js";

const API_ORIGIN = "https://api.elevenlabs.io";
const REALTIME_URL = "wss://api.elevenlabs.io/v1/speech-to-text/realtime";
/** Predicts the end of a turn from what was said, so short pauses split fewer sentences than silence alone. */
export const ELEVENLABS_STT_MODEL = "scribe_v3_live";
export const ELEVENLABS_TTS_MODEL = "eleven_flash_v2_5";
/**
 * Conservative VAD and turn-prediction thresholds: ignore ambient noise
 * (fans, typing, breathing) and give natural mid-sentence pauses more room
 * without adding extra billing.
 */
export const ELEVENLABS_STT_VAD_THRESHOLD = "0.55";
export const ELEVENLABS_STT_VAD_SILENCE_THRESHOLD_SECS = "2.0";
export const ELEVENLABS_STT_MIN_SPEECH_DURATION_MS = "250";
export const ELEVENLABS_STT_MIN_SILENCE_DURATION_MS = "250";
export const ELEVENLABS_STT_END_OF_TURN_THRESHOLD = "0.92";
const OPEN_TIMEOUT_MS = 10_000;
const VOICES_TIMEOUT_MS = 15_000;
/** ElevenLabs' largest page of voices; an account rarely has more than a page or two. */
const VOICES_PAGE_SIZE = 100;
const MAX_VOICE_PAGES = 5;
const VOICE_CATEGORIES: Record<string, string> = {
  premade: "Default",
  cloned: "Cloned",
  generated: "Designed",
  professional: "Professional",
};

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
        vad_threshold: ELEVENLABS_STT_VAD_THRESHOLD,
        vad_silence_threshold_secs: ELEVENLABS_STT_VAD_SILENCE_THRESHOLD_SECS,
        min_speech_duration_ms: ELEVENLABS_STT_MIN_SPEECH_DURATION_MS,
        min_silence_duration_ms: ELEVENLABS_STT_MIN_SILENCE_DURATION_MS,
        end_of_turn_threshold: ELEVENLABS_STT_END_OF_TURN_THRESHOLD,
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
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      if (!started) reject(unavailable());
      else fail(new WispBackendError("unavailable", "The call lost its connection to ElevenLabs.", true));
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

/** Where ElevenLabs keeps its recorded voice samples; the server fetches nothing else from a voice's details. */
const PREVIEW_ORIGIN = "https://storage.googleapis.com";
const PREVIEW_PATH_PREFIX = "/eleven-";
/** A sample is a few seconds of MP3; anything larger is not one. */
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;

/** A voice that can be previewed, with the URLs of its recorded samples. */
export interface ElevenLabsVoice extends CallVoice {
  /** Recorded samples: `default`, and one per ISO-639-1 language the voice was verified in. */
  previews: { default?: string; byLanguage: Record<string, string> };
}

/**
 * The voices in the key's account, by name: the defaults, and the ones saved
 * from the library or made there. Voices without a recorded sample are left
 * out, so every voice listed can be heard before it is chosen.
 */
export async function listElevenLabsVoices(
  options: Pick<ElevenLabsOptions, "apiKey" | "fetch">,
): Promise<ElevenLabsVoice[]> {
  const doFetch = options.fetch ?? fetch;
  const signal = AbortSignal.timeout(VOICES_TIMEOUT_MS);
  const voices = new Map<string, ElevenLabsVoice>();
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_VOICE_PAGES; page++) {
    const params = new URLSearchParams({ page_size: String(VOICES_PAGE_SIZE), include_total_count: "false" });
    if (pageToken) params.set("next_page_token", pageToken);
    const response = await request(
      doFetch,
      `${API_ORIGIN}/v2/voices?${params}`,
      { method: "GET", headers: { "xi-api-key": options.apiKey } },
      signal,
    );
    const body = (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    if (!body || !Array.isArray(body.voices)) throw unavailable();
    for (const item of body.voices) {
      const voice = parseVoice(item);
      if (voice) voices.set(voice.id, voice);
    }
    pageToken = body.has_more === true && typeof body.next_page_token === "string" ? body.next_page_token : undefined;
    if (!pageToken) break;
  }
  return [...voices.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * One voice by ID, for a voice the account has not saved, such as the one a
 * call's language picks. Undefined when ElevenLabs has no such voice or no
 * sample of it.
 */
export async function getElevenLabsVoice(
  options: Pick<ElevenLabsOptions, "apiKey" | "fetch">,
  voiceId: string,
): Promise<ElevenLabsVoice | undefined> {
  if (!isCallVoiceId(voiceId)) return undefined;
  const doFetch = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(`${API_ORIGIN}/v1/voices/${voiceId}`, {
      method: "GET",
      headers: { "xi-api-key": options.apiKey },
      signal: AbortSignal.timeout(VOICES_TIMEOUT_MS),
    });
  } catch {
    throw unavailable();
  }
  if (response.status === 401 || response.status === 403) throw rejectedKey();
  if (response.status === 402) throw noCredit();
  if (!response.ok) return undefined;
  return parseVoice(await response.json().catch(() => undefined));
}

/** Downloads a recorded sample, only from where ElevenLabs keeps them. */
export async function fetchElevenLabsPreview(url: string, doFetch: typeof fetch = fetch): Promise<Uint8Array> {
  if (!isPreviewUrl(url)) throw noPreview();
  const signal = AbortSignal.timeout(VOICES_TIMEOUT_MS);
  let response: Response;
  try {
    response = await doFetch(url, { method: "GET", redirect: "error", signal });
  } catch {
    throw unavailable();
  }
  if (!response.ok) throw unavailable();
  const declared = Number(response.headers.get("content-length"));
  if (declared > MAX_PREVIEW_BYTES) throw noPreview();
  const audio = new Uint8Array(await response.arrayBuffer());
  if (audio.length === 0 || audio.length > MAX_PREVIEW_BYTES) throw noPreview();
  return audio;
}

export function noPreview(): WispBackendError {
  return new WispBackendError("not_found", "ElevenLabs has no sample of this voice.");
}

function isPreviewUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.origin === PREVIEW_ORIGIN && url.pathname.startsWith(PREVIEW_PATH_PREFIX) && !url.username;
  } catch {
    return false;
  }
}

function parseVoice(value: unknown): ElevenLabsVoice | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { voice_id: id, name, category, labels, preview_url, verified_languages } = value as Record<string, unknown>;
  if (!isCallVoiceId(id) || typeof name !== "string" || !name.trim()) return undefined;
  const byLanguage: Record<string, string> = {};
  for (const entry of Array.isArray(verified_languages) ? verified_languages : []) {
    const { language, preview_url: url } = (entry ?? {}) as Record<string, unknown>;
    const code = typeof language === "string" ? /^([a-z]{2})(?:[-_]|$)/i.exec(language)?.[1]?.toLowerCase() : undefined;
    if (code && isPreviewUrl(url)) byLanguage[code] ??= url;
  }
  const previews = { ...(isPreviewUrl(preview_url) ? { default: preview_url } : {}), byLanguage };
  if (!previews.default && Object.keys(byLanguage).length === 0) return undefined;
  const traits = labels && typeof labels === "object" ? (labels as Record<string, unknown>) : {};
  const parts = [
    typeof category === "string" ? VOICE_CATEGORIES[category] : undefined,
    ...[traits.accent, traits.gender, traits.age].map((trait) =>
      typeof trait === "string" && trait.trim() ? trait.trim().replaceAll("_", " ") : undefined,
    ),
  ].filter((part): part is string => part !== undefined);
  const description = parts.map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" · ");
  return {
    id,
    name: name.trim().slice(0, 200),
    ...(description ? { description: description.slice(0, 200) } : {}),
    previews,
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
  if ((response.status === 400 || response.status === 404) && (await isVoiceNotFound(response))) {
    throw new WispBackendError(
      "configuration_required",
      "The call's voice is not in your ElevenLabs account. Choose another in the Wisp's Calls settings or in Settings → Voice input → Calls.",
    );
  }
  throw unavailable();
}

async function isVoiceNotFound(response: Response): Promise<boolean> {
  const body = (await response.json().catch(() => undefined)) as { detail?: { status?: unknown } } | undefined;
  return body?.detail?.status === "voice_not_found";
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
