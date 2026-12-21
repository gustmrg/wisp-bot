import type { BackendError } from "../../shared/contracts.js";
import {
  CALL_AUDIO_HEADER_BYTES,
  type CallClientMessage,
  type CallEndReason,
  type CallServerEvent,
  type CallState,
} from "../../shared/voice-call.js";
import { sanitizeBackendError } from "../backend-error.js";
import type { StructuredLogger } from "../structured-logger.js";
import { SentenceSplitter } from "./spoken-text.js";

/** Live transcription of the person's microphone. */
export interface SpeechToText {
  open(onEvent: (event: SpeechToTextEvent) => void): Promise<SpeechToTextStream>;
}

export interface SpeechToTextStream {
  /** Microphone audio, 16-bit PCM at CALL_INPUT_SAMPLE_RATE. */
  send(pcm: Uint8Array): void;
  close(): void;
}

export type SpeechToTextEvent =
  /** What the person is saying so far; it changes until it is committed. */
  | { type: "partial"; text: string }
  /** The person finished a turn. The text can be empty. */
  | { type: "committed"; text: string }
  /** The transcription stopped and cannot go on. */
  | { type: "failed"; error: BackendError };

export interface TextToSpeech {
  /** The spoken text as 16-bit PCM at CALL_OUTPUT_SAMPLE_RATE, in chunks of any length. */
  stream(text: string, signal: AbortSignal): AsyncIterable<Uint8Array>;
}

/** Runs the Wisp on what the person said. */
export interface CallTurns {
  /**
   * Streams the Wisp's reply text. An aborted signal means the call no longer
   * speaks this reply; whether the Wisp's work stops too is the turn's choice.
   */
  reply(text: string, signal: AbortSignal): AsyncIterable<string>;
}

export interface CallClient {
  send(event: CallServerEvent): void;
  /** One frame of the Wisp's speech: the generation header, then PCM. */
  sendAudio(frame: Uint8Array): void;
}

export interface CallSessionOptions {
  stt: SpeechToText;
  tts: TextToSpeech;
  turns: CallTurns;
  client: CallClient;
  /** ISO-639-1 code, or undefined when the language is detected. Picks the words for interruptions. */
  language?: string;
  logger?: Pick<StructuredLogger, "info" | "warn">;
  now?: () => number;
}

/**
 * While the Wisp speaks, words from the microphone pause it only when there are
 * two or more meaningful words, or a stop word: single words and short noise
 * bursts in calls through a speaker were mostly the Wisp's own voice or noise.
 */
const INTERRUPT_MIN_WORDS = 2;
const INTERRUPT_MIN_CHARS = 5;
/** A paused reply resumes when nothing new is heard for this long. */
const RESUME_AFTER_MS = 1800;
/** A turn this soon after the Wisp stopped speaking is checked against its reply for echo. */
const ECHO_TAIL_MS = 3500;
/** Most of the words of what was heard are in the reply: the microphone picked up the Wisp. */
const ECHO_WORD_SHARE = 0.6;

const STOP_WORDS: Record<string, ReadonlyArray<string>> = {
  pt: ["para", "pare", "espera", "pera", "calma", "chega"],
  en: ["stop", "wait", "hold", "on", "pause", "enough"],
};

/** Words that acknowledge the Wisp without asking for anything, so it keeps talking. */
const ACKNOWLEDGEMENT_WORDS: Record<string, ReadonlyArray<string>> = {
  pt: [
    ...["sim", "ta", "to", "isso", "uhum", "aham", "hum", "certo", "ok", "entendi", "beleza", "claro", "ah", "e"],
    ...["pode", "fala", "falar", "continua", "segue", "ai", "sei", "legal", "otimo", "verdade", "exato"],
  ],
  en: [
    ...["yes", "yeah", "yep", "ok", "okay", "right", "sure", "uh", "huh", "mhm", "mm", "hmm", "got", "it"],
    ...["go", "on", "ahead", "alright", "cool", "fine", "i", "see", "great", "exactly", "true"],
  ],
};

interface Reply {
  generation: number;
  /** Everything the Wisp wrote so far. */
  text: string;
  /** Sentences sent to TTS so far, to recognize the Wisp's own voice in the microphone. */
  spokenText: string;
  /** Last live caption sent for this reply, so duplicates are skipped and aborts finalize cleanly. */
  lastCaption: string;
  captionFinalized: boolean;
  abort: AbortController;
  committedAt: number;
  audioSent: boolean;
  /** No more audio follows. */
  ended: boolean;
  pausedAt?: number;
  /** The client finished playing it, or it was stopped. */
  doneAt?: number;
}

/**
 * One call with a Wisp: hears the person through live transcription, runs a
 * turn for each thing they say, and speaks the reply a sentence at a time.
 *
 * When the person talks over the Wisp, its reply pauses instead of stopping.
 * What they said decides: an acknowledgement, the Wisp's own echo, or silence
 * resumes it; a stop word stops it; anything else stops it and starts a turn.
 */
export class CallSession {
  private readonly options: CallSessionOptions;
  private readonly now: () => number;
  private readonly stopWords: ReadonlySet<string>;
  private readonly acknowledgements: ReadonlySet<string>;
  private stream: SpeechToTextStream | undefined;
  private reply: Reply | undefined;
  private generation = 0;
  private resumeTimer: ReturnType<typeof setTimeout> | undefined;
  private state: CallState = "connecting";
  private ended = false;
  private userCaptionOpen = false;
  private lastUserPartial = "";

  constructor(options: CallSessionOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.stopWords = wordsFor(STOP_WORDS, options.language);
    this.acknowledgements = wordsFor(ACKNOWLEDGEMENT_WORDS, options.language);
  }

  /** Opens the transcription; the call is listening once this resolves. */
  async start(): Promise<void> {
    this.setState("connecting");
    const stream = await this.options.stt.open((event) => this.onTranscription(event));
    if (this.ended) {
      stream.close();
      return;
    }
    this.stream = stream;
    this.setState("listening");
  }

  receiveAudio(pcm: Uint8Array): void {
    if (!this.ended) this.stream?.send(pcm);
  }

  receiveMessage(message: CallClientMessage): void {
    if (this.ended) return;
    if (message.type === "interrupt") {
      this.log("call_interrupted", { by: "button" });
      this.stopReply();
      this.setState("listening");
      return;
    }
    const reply = this.reply;
    if (!reply || message.generation !== reply.generation || reply.doneAt !== undefined) return;
    if (message.state === "started") {
      this.log("call_reply_playing", { generation: reply.generation, afterTurnMs: this.now() - reply.committedAt });
    } else if (reply.ended) {
      reply.doneAt = this.now();
      this.setState("listening");
    }
  }

  end(reason: CallEndReason = "hangup", error?: BackendError): void {
    if (this.ended) return;
    this.stopReply();
    this.ended = true;
    this.stream?.close();
    this.state = "ended";
    this.options.client.send({ type: "ended", reason, ...(error ? { error } : {}) });
  }

  private onTranscription(event: SpeechToTextEvent): void {
    if (this.ended) return;
    if (event.type === "failed") this.end("failed", event.error);
    else if (event.type === "partial") this.onPartial(event.text);
    else this.onCommitted(event.text);
  }

  private onPartial(rawText: string): void {
    const text = cleanTranscript(rawText);
    const heard = words(text);
    if (heard.length === 0) return;

    const reply = this.reply;
    const active = reply !== undefined && reply.doneAt === undefined;
    const recent = reply?.doneAt !== undefined && this.now() - reply.doneAt < ECHO_TAIL_MS;
    if ((active || recent) && echoes(heard, spokenSource(reply))) return;

    if (reply?.audioSent && reply.doneAt === undefined) {
      if (reply.pausedAt !== undefined) {
        const changed = text !== this.lastUserPartial;
        this.emitUserPartial(text);
        // Only extend the wait while the transcript is actually progressing.
        if (changed) this.armResume();
        return;
      }
      const hasStopWord = heard.some((word) => this.stopWords.has(word));
      const asked = reply.ended && /\?\s*$/.test(reply.text);
      const onlyAcknowledgement = !asked && heard.every((word) => this.acknowledgements.has(word));
      const enoughSpeech = heard.length >= INTERRUPT_MIN_WORDS && heard.join("").length >= INTERRUPT_MIN_CHARS;
      if (!hasStopWord && (onlyAcknowledgement || !enoughSpeech)) return;
      this.emitUserPartial(text);
      reply.pausedAt = this.now();
      this.options.client.send({ type: "playback", action: "pause", generation: reply.generation });
      this.setState("paused");
      this.armResume();
      return;
    }

    this.emitUserPartial(text);
  }

  private onCommitted(rawText: string): void {
    const text = cleanTranscript(rawText);
    const heard = words(text);
    const reply = this.reply;
    const active = reply !== undefined && reply.doneAt === undefined;
    if (heard.length === 0) {
      this.clearUserCaption();
      this.resume("silence");
      return;
    }
    const recent = reply?.doneAt !== undefined && this.now() - reply.doneAt < ECHO_TAIL_MS;
    if ((active || recent) && echoes(heard, spokenSource(reply))) {
      this.clearUserCaption();
      this.resume("echo");
      return;
    }
    // After a reply that ends in a question, a "yes" answers it, even while its last words still play.
    const asked = active && reply.ended && /\?\s*$/.test(reply.text);
    if (active && !asked && heard.every((word) => this.acknowledgements.has(word))) {
      this.userCaptionOpen = false;
      this.lastUserPartial = "";
      this.options.client.send({ type: "caption", role: "user", text, final: true });
      this.resume("acknowledgement");
      return;
    }
    this.userCaptionOpen = false;
    this.lastUserPartial = "";
    this.options.client.send({ type: "caption", role: "user", text, final: true });
    if (active && heard.every((word) => this.stopWords.has(word))) {
      this.log("call_interrupted", { by: "stop_word" });
      this.stopReply();
      this.setState("listening");
      return;
    }
    if (active && reply.audioSent) this.log("call_interrupted", { by: "speech" });
    this.startReply(text);
  }

  private startReply(text: string): void {
    this.stopReply();
    const reply: Reply = {
      generation: ++this.generation,
      text: "",
      spokenText: "",
      lastCaption: "",
      captionFinalized: false,
      abort: new AbortController(),
      committedAt: this.now(),
      audioSent: false,
      ended: false,
    };
    this.reply = reply;
    this.setState("thinking");
    void this.speak(reply, text);
  }

  private async speak(reply: Reply, text: string): Promise<void> {
    const { signal } = reply.abort;
    const splitter = new SentenceSplitter();
    const emittedSentences: string[] = [];
    const queue: string[] = [];
    let producerDone = false;
    let stopProducer = false;
    let producerError: unknown;
    let wakeConsumer: (() => void) | undefined;
    const wake = (): void => {
      const resolve = wakeConsumer;
      wakeConsumer = undefined;
      resolve?.();
    };
    const emitCaption = (final: boolean): void => {
      if (signal.aborted || this.ended || reply.captionFinalized) return;
      const preview = final ? "" : splitter.preview();
      const caption = [...emittedSentences, ...(preview ? [preview] : [])].join(" ").trim();
      if (!caption) return;
      if (!final && caption === reply.lastCaption) return;
      reply.lastCaption = caption;
      if (final) reply.captionFinalized = true;
      this.options.client.send({ type: "caption", role: "wisp", text: caption, final });
    };

    const produce = (async () => {
      try {
        for await (const delta of this.options.turns.reply(text, signal)) {
          if (signal.aborted || stopProducer) return;
          reply.text += delta;
          for (const sentence of splitter.push(delta)) {
            emittedSentences.push(sentence);
            queue.push(sentence);
            wake();
          }
          emitCaption(false);
        }
        if (signal.aborted || stopProducer) return;
        for (const sentence of splitter.flush()) {
          emittedSentences.push(sentence);
          queue.push(sentence);
          wake();
        }
        emitCaption(true);
      } catch (error) {
        producerError = error;
      } finally {
        producerDone = true;
        wake();
      }
    })();

    const onAbort = (): void => wake();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        if (signal.aborted) return;
        const sentence = queue.shift();
        if (sentence !== undefined) {
          await this.say(reply, sentence);
          continue;
        }
        if (producerDone) break;
        await new Promise<void>((resolve) => {
          wakeConsumer = resolve;
        });
      }
      await produce;
      if (producerError !== undefined) throw producerError;
    } catch (error) {
      stopProducer = true;
      if (signal.aborted) return;
      emitCaption(true);
      this.options.logger?.warn("call_reply_failed", { generation: reply.generation });
      this.options.client.send({ type: "error", error: sanitizeBackendError(error) });
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
    if (signal.aborted || this.reply !== reply) return;
    reply.ended = true;
    if (reply.audioSent) {
      this.options.client.send({ type: "playback", action: "end", generation: reply.generation });
    } else {
      reply.doneAt = this.now();
      this.setState("listening");
    }
  }

  private async say(reply: Reply, sentence: string): Promise<void> {
    const { signal } = reply.abort;
    if (signal.aborted) return;
    reply.spokenText = reply.spokenText ? `${reply.spokenText} ${sentence}` : sentence;
    let carry: Uint8Array | undefined;
    for await (const chunk of this.options.tts.stream(sentence, signal)) {
      if (signal.aborted) return;
      // A 16-bit sample can be split across chunks; its first byte waits for the next one.
      const bytes = carry ? concat(carry, chunk) : chunk;
      const even = bytes.length - (bytes.length % 2);
      carry = even < bytes.length ? bytes.slice(even) : undefined;
      if (even === 0) continue;
      const frame = new Uint8Array(CALL_AUDIO_HEADER_BYTES + even);
      new DataView(frame.buffer).setUint32(0, reply.generation, true);
      frame.set(bytes.subarray(0, even), CALL_AUDIO_HEADER_BYTES);
      if (!reply.audioSent) {
        reply.audioSent = true;
        this.log("call_reply_audio", { generation: reply.generation, afterTurnMs: this.now() - reply.committedAt });
        if (reply.pausedAt === undefined) this.setState("speaking");
      }
      this.options.client.sendAudio(frame);
    }
  }

  private emitUserPartial(text: string): void {
    this.userCaptionOpen = true;
    this.lastUserPartial = text;
    this.options.client.send({ type: "caption", role: "user", text, final: false });
  }

  private clearUserCaption(): void {
    if (!this.userCaptionOpen) return;
    this.userCaptionOpen = false;
    this.lastUserPartial = "";
    this.options.client.send({ type: "caption", role: "user", text: "", final: true });
  }

  private resume(reason: string): void {
    clearTimeout(this.resumeTimer);
    if (reason === "timeout") this.clearUserCaption();
    const reply = this.reply;
    if (reply?.pausedAt === undefined || reply.doneAt !== undefined) return;
    this.log("call_resumed", { reason, pausedMs: this.now() - reply.pausedAt });
    reply.pausedAt = undefined;
    this.options.client.send({ type: "playback", action: "resume", generation: reply.generation });
    this.setState("speaking");
  }

  private armResume(): void {
    clearTimeout(this.resumeTimer);
    this.resumeTimer = setTimeout(() => this.resume("timeout"), RESUME_AFTER_MS);
  }

  private stopReply(): void {
    clearTimeout(this.resumeTimer);
    const reply = this.reply;
    if (!reply || reply.doneAt !== undefined) return;
    reply.abort.abort();
    reply.doneAt = this.now();
    reply.pausedAt = undefined;
    if (reply.lastCaption && !reply.captionFinalized) {
      reply.captionFinalized = true;
      this.options.client.send({ type: "caption", role: "wisp", text: reply.lastCaption, final: true });
    }
    if (reply.audioSent) this.options.client.send({ type: "playback", action: "stop", generation: reply.generation });
  }

  private setState(state: CallState): void {
    if (this.ended || state === this.state) return;
    this.state = state;
    this.options.client.send({ type: "state", state });
  }

  private log(event: string, fields: Record<string, unknown>): void {
    this.options.logger?.info(event, fields);
  }
}

function spokenSource(reply: Reply | undefined): string {
  if (!reply) return "";
  return reply.spokenText || reply.text;
}

/**
 * Removes parenthesized and bracketed audio-event tags Scribe emits for
 * non-speech sounds (e.g. "(keyboard clicking)", "[laughter]", "(respiração)").
 */
export function cleanTranscript(text: string): string {
  return text
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function wordsFor(byLanguage: Record<string, ReadonlyArray<string>>, language: string | undefined): Set<string> {
  const chosen = language ? byLanguage[language] : undefined;
  return new Set(chosen ?? Object.values(byLanguage).flat());
}

/** Lowercase words without accents or punctuation, so "Tá." and "ta" match. */
export function words(text: string): string[] {
  return text
    .toLocaleLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

function echoes(heard: ReadonlyArray<string>, reply: string): boolean {
  if (heard.length === 0) return true;
  const said = new Set(words(reply));
  return heard.filter((word) => said.has(word)).length / heard.length >= ECHO_WORD_SHARE;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const joined = new Uint8Array(a.length + b.length);
  joined.set(a);
  joined.set(b, a.length);
  return joined;
}
