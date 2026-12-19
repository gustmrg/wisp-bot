import type { ConversationAgentEvent } from "../../shared/contracts.js";
import { WispBackendError } from "../backend-error.js";
import type { StructuredLogger } from "../structured-logger.js";
import { CallSession, type CallClient, type SpeechToText, type TextToSpeech } from "./call-session.js";
import { wispCallTurns } from "./call-turns.js";
import { elevenLabsSpeechToText, elevenLabsTextToSpeech } from "./elevenlabs.js";

/**
 * ElevenLabs voices by call language, for a call with no voice chosen for the
 * Wisp or in Settings; any voice speaks every language, these sound native in theirs.
 */
const VOICES: Record<string, string> = { pt: "RGymW84CSmfVugnA5tvA" };
const DEFAULT_VOICE = "JBFqnCBsd6RMkjVDRZzb";
/** Voice message IDs kept until their Wisp reads them; a call that outlives this many is unusual. */
const MAX_VOICE_MESSAGES = 500;

export interface CallSpeech {
  stt: SpeechToText;
  tts: TextToSpeech;
}

export interface CallServiceOptions {
  getApiKey: () => Promise<string | undefined>;
  /** The voice the conversation's Wisp speaks with, chosen in its own settings. */
  getWispVoiceId?: (conversationId: string) => string | undefined;
  /** The voice chosen in Settings, or undefined to pick one by the call's language. */
  getVoiceId?: () => Promise<string | undefined>;
  /** Whether the conversation is a Wisp's own, the only kind a call reaches. */
  isWispConversation: (conversationId: string) => boolean;
  enqueue: (conversationId: string, text: string, options: { id: string }) => Promise<unknown>;
  logger?: Pick<StructuredLogger, "info" | "warn">;
  /** The speech providers for a call; ElevenLabs unless a test replaces them. */
  speech?: (apiKey: string, language: string | undefined, voiceId: string) => CallSpeech;
}

export interface OpenCallRequest {
  conversationId: string;
  /** ISO-639-1 code, or undefined to detect the language. */
  language?: string;
}

/** A running call, driven by the connection that opened it. */
export interface CallHandle {
  receiveAudio(pcm: Uint8Array): void;
  receiveMessage: CallSession["receiveMessage"];
  end(): void;
}

/**
 * Voice calls with Wisps: at most one per conversation, so a call opened on
 * another device takes over and the first one ends.
 */
export class CallService {
  private readonly options: CallServiceOptions;
  private readonly calls = new Map<string, CallSession>();
  private readonly listeners = new Set<(event: ConversationAgentEvent) => void>();
  private readonly voiceMessages = new Set<string>();

  constructor(options: CallServiceOptions) {
    this.options = options;
  }

  async open(request: OpenCallRequest, client: CallClient): Promise<CallHandle> {
    const { conversationId, language } = request;
    if (!this.options.isWispConversation(conversationId)) {
      throw new WispBackendError("unsupported", "Calls are available with one Wisp, not in circles.");
    }
    const apiKey = await this.options.getApiKey();
    if (!apiKey) {
      throw new WispBackendError(
        "configuration_required",
        "Add an ElevenLabs API key in Settings → Voice input to call a Wisp.",
      );
    }
    const voiceId =
      this.options.getWispVoiceId?.(conversationId) ?? (await this.options.getVoiceId?.()) ?? callVoice(language);
    const speech = (this.options.speech ?? elevenLabsSpeech)(apiKey, language, voiceId);
    const forget = (): void => {
      if (this.calls.get(conversationId) === session) this.calls.delete(conversationId);
    };
    const session: CallSession = new CallSession({
      ...speech,
      language,
      client: {
        send: (event) => {
          client.send(event);
          if (event.type === "ended") forget();
        },
        sendAudio: (frame) => client.sendAudio(frame),
      },
      ...(this.options.logger ? { logger: this.options.logger } : {}),
      turns: wispCallTurns({
        conversationId,
        subscribe: (listener) => {
          this.listeners.add(listener);
          return () => this.listeners.delete(listener);
        },
        enqueue: async (target, text, messageId) => {
          this.rememberVoiceMessage(messageId);
          await this.options.enqueue(target, text, { id: messageId });
        },
      }),
    });
    this.calls.get(conversationId)?.end();
    this.calls.set(conversationId, session);
    try {
      await session.start();
    } catch (error) {
      forget();
      throw error;
    }
    this.options.logger?.info("call_started", { conversationId });
    return {
      receiveAudio: (pcm) => session.receiveAudio(pcm),
      receiveMessage: (message) => session.receiveMessage(message),
      end: () => session.end(),
    };
  }

  /** Every agent event, so a call hears the replies to what was said in it. */
  handleAgentEvent(event: ConversationAgentEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  isVoiceMessage(messageId: string): boolean {
    return this.voiceMessages.has(messageId);
  }

  dispose(): void {
    for (const session of this.calls.values()) session.end();
    this.calls.clear();
  }

  private rememberVoiceMessage(messageId: string): void {
    this.voiceMessages.add(messageId);
    if (this.voiceMessages.size <= MAX_VOICE_MESSAGES) return;
    const [oldest] = this.voiceMessages;
    if (oldest) this.voiceMessages.delete(oldest);
  }
}

/** The voice for a call in a language, when none is chosen for the Wisp or in Settings. */
export function callVoice(language: string | undefined): string {
  return (language && VOICES[language]) || DEFAULT_VOICE;
}

function elevenLabsSpeech(apiKey: string, language: string | undefined, voiceId: string): CallSpeech {
  const options = { apiKey, ...(language ? { language } : {}) };
  return {
    stt: elevenLabsSpeechToText(options),
    tts: elevenLabsTextToSpeech({ ...options, voiceId }),
  };
}
