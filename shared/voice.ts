/**
 * Cloud speech-to-text providers. Each one serves the OpenAI-compatible
 * `/audio/transcriptions` endpoint, and its id matches the model runtime's
 * provider id, so a key saved for chat models also works for voice input.
 */
export const VOICE_PROVIDERS = [
  {
    id: "groq",
    name: "Groq",
    endpoint: "https://api.groq.com/openai/v1/audio/transcriptions",
    models: [
      { id: "whisper-large-v3-turbo", name: "Whisper Large v3 Turbo" },
      { id: "whisper-large-v3", name: "Whisper Large v3" },
    ],
  },
  {
    id: "openai",
    name: "OpenAI",
    endpoint: "https://api.openai.com/v1/audio/transcriptions",
    models: [
      { id: "gpt-4o-mini-transcribe", name: "GPT-4o mini Transcribe" },
      { id: "gpt-4o-transcribe", name: "GPT-4o Transcribe" },
      { id: "whisper-1", name: "Whisper" },
    ],
  },
  {
    id: "mistral",
    name: "Mistral",
    endpoint: "https://api.mistral.ai/v1/audio/transcriptions",
    models: [{ id: "voxtral-mini-latest", name: "Voxtral Mini Transcribe" }],
  },
] as const;

export type VoiceProviderId = (typeof VOICE_PROVIDERS)[number]["id"];

export const DEFAULT_VOICE_PROVIDER: VoiceProviderId = "groq";

/** ISO-639-1 codes every provider accepts; "auto" lets the provider detect the language. */
export const VOICE_LANGUAGES = [
  { value: "auto", label: "Auto-detect" },
  { value: "en", label: "English" },
  { value: "pt", label: "Português" },
  { value: "es", label: "Español" },
  { value: "fr", label: "Français" },
  { value: "de", label: "Deutsch" },
  { value: "it", label: "Italiano" },
  { value: "nl", label: "Nederlands" },
  { value: "ja", label: "日本語" },
  { value: "zh", label: "中文" },
] as const;

export type VoiceLanguage = (typeof VOICE_LANGUAGES)[number]["value"];

/** Groq's free tier rejects larger uploads; recordings stop well before this. */
export const MAX_VOICE_AUDIO_BYTES = 25 * 1024 * 1024;
export const MAX_VOICE_RECORDING_SECONDS = 5 * 60;
export const VOICE_AUDIO_MIME_TYPES = ["audio/webm", "audio/ogg", "audio/mp4", "audio/wav"] as const;

export type VoiceAudioMimeType = (typeof VOICE_AUDIO_MIME_TYPES)[number];

/**
 * Where a provider's key for voice input is saved: shared with the provider's
 * chat models, or kept for voice input alone while the models use a
 * subscription sign-in.
 */
export type VoiceCredentialSource = "shared" | "voice";

export interface VoiceProviderStatus {
  id: VoiceProviderId;
  name: string;
  credentialConfigured: boolean;
  /** Present when a key is configured. */
  credentialSource?: VoiceCredentialSource;
}

export interface VoiceSettingsView {
  secureStorageAvailable: boolean;
  providers: ReadonlyArray<VoiceProviderStatus>;
  /** Voice calls speak through ElevenLabs, with a key of their own. */
  calls: {
    credentialConfigured: boolean;
    /** The ElevenLabs voice calls speak with; absent, the call's language picks one. */
    voiceId?: string;
  };
}

export interface SaveCallCredentialRequest {
  apiKey: string;
}

/** A voice in the environment's ElevenLabs account that a call can speak with. */
export interface CallVoice {
  id: string;
  name: string;
  /** Such as its accent, gender, and age, or where it came from. */
  description?: string;
}

export interface SaveCallVoiceRequest {
  /** Null lets the call's language pick the voice. */
  voiceId: string | null;
}

export interface PreviewCallVoiceRequest {
  /** Null previews the voice the call's language picks. */
  voiceId: string | null;
  /** The call's language on this device: it picks the automatic voice and, when the voice has one, the sample's language. */
  language: VoiceLanguage;
}

/** ElevenLabs' recorded sample of a voice, as an encoded audio file such as MP3. */
export interface CallVoicePreview {
  audio: Uint8Array;
}

/** ElevenLabs voice IDs are short and alphanumeric; anything else never reaches its URL. */
export function isCallVoiceId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9]{1,64}$/.test(value);
}

export interface SaveVoiceCredentialRequest {
  providerId: VoiceProviderId;
  apiKey: string;
}

export interface RemoveVoiceCredentialRequest {
  providerId: VoiceProviderId;
}

/** How many fallback models a recording can go to after its provider (SWE-253), as with the AI model's fallback. */
export const MAX_VOICE_FALLBACKS = 1;

/** A speech-to-text provider and one of its models. */
export interface VoiceModelChoice {
  providerId: VoiceProviderId;
  modelId: string;
}

export interface TranscribeAudioRequest {
  providerId: VoiceProviderId;
  modelId: string;
  /**
   * Tried in order when the provider before cannot transcribe for a reason
   * another provider may not share, such as a timeout or a rejected key.
   */
  fallbacks?: ReadonlyArray<VoiceModelChoice>;
  language: VoiceLanguage;
  /** The container type without codec parameters. */
  mimeType: VoiceAudioMimeType;
  audio: Uint8Array;
}

export interface TranscriptionResult {
  text: string;
  /** The provider and model that transcribed it: the one asked for, or a backup. */
  providerId?: VoiceProviderId;
  modelId?: string;
}

export function voiceProvider(id: string): (typeof VOICE_PROVIDERS)[number] | undefined {
  return VOICE_PROVIDERS.find((provider) => provider.id === id);
}

export function isVoiceProviderId(value: unknown): value is VoiceProviderId {
  return typeof value === "string" && voiceProvider(value) !== undefined;
}

export function isVoiceModel(providerId: VoiceProviderId, modelId: unknown): modelId is string {
  return voiceProvider(providerId)?.models.some((model) => model.id === modelId) ?? false;
}

export function defaultVoiceModel(providerId: VoiceProviderId): string {
  return voiceProvider(providerId)?.models[0]?.id ?? VOICE_PROVIDERS[0].models[0].id;
}

export function isVoiceLanguage(value: unknown): value is VoiceLanguage {
  return VOICE_LANGUAGES.some((language) => language.value === value);
}
