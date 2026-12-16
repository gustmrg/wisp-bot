import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CallSession,
  type CallTurns,
  type SpeechToTextEvent,
  type TextToSpeech,
} from "../backend/voice-call/call-session.js";
import type { CallServerEvent } from "../shared/voice-call.js";

type Waiter = { match: (event: CallServerEvent) => boolean; resolve: () => void };

function createCall(options: { replies?: Record<string, string>; tts?: TextToSpeech; language?: string } = {}) {
  let emit: (event: SpeechToTextEvent) => void = () => {};
  const stream = { sent: [] as Uint8Array[], closed: false };
  const events: CallServerEvent[] = [];
  const frames: Uint8Array[] = [];
  const waiters: Waiter[] = [];
  const asked: string[] = [];
  const signals: AbortSignal[] = [];
  const turns: CallTurns = {
    async *reply(text, signal) {
      asked.push(text);
      signals.push(signal);
      const reply = options.replies?.[text] ?? "Olá! Tudo certo por aqui.";
      for (const word of reply.split(/(?<= )/)) yield word;
    },
  };
  const spoken: string[] = [];
  const tts: TextToSpeech = options.tts ?? {
    async *stream(text) {
      spoken.push(text);
      yield new Uint8Array([1, 2, 3, 4]);
    },
  };
  const session = new CallSession({
    stt: {
      async open(onEvent) {
        emit = onEvent;
        return {
          send: (pcm) => void stream.sent.push(pcm),
          close: () => void (stream.closed = true),
        };
      },
    },
    tts,
    turns,
    language: options.language ?? "pt",
    client: {
      send(event) {
        events.push(event);
        for (const waiter of [...waiters]) {
          if (!waiter.match(event)) continue;
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve();
        }
      },
      sendAudio: (frame) => void frames.push(frame),
    },
  });
  const next = (match: (event: CallServerEvent) => boolean): Promise<void> =>
    new Promise((resolve) => waiters.push({ match, resolve }));
  const playback = (action: string, generation = 1) =>
    next((event) => event.type === "playback" && event.action === action && event.generation === generation);
  /** The person says something, and the call commits it once they are done. */
  const say = (text: string) => {
    emit({ type: "partial", text });
    emit({ type: "committed", text });
  };
  const states = () => events.flatMap((event) => (event.type === "state" ? [event.state] : []));
  const actions = () =>
    events.flatMap((event) => (event.type === "playback" ? [`${event.action}:${event.generation}`] : []));
  return {
    session,
    stream,
    events,
    frames,
    asked,
    signals,
    spoken,
    emit: (event: SpeechToTextEvent) => emit(event),
    say,
    playback,
    next,
    states,
    actions,
  };
}

/** A call where the Wisp is in the middle of its first reply. */
async function speakingCall(replies?: Record<string, string>) {
  const call = createCall({ replies });
  await call.session.start();
  const ended = call.playback("end");
  call.say("Oi");
  await ended;
  return call;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("CallSession", () => {
  it("speaks the reply a sentence at a time and listens again once it finished playing", async () => {
    const call = await speakingCall();

    expect(call.asked).toEqual(["Oi"]);
    expect(call.spoken).toEqual(["Olá!", "Tudo certo por aqui."]);
    expect(call.events).toContainEqual({ type: "caption", role: "user", text: "Oi", final: true });
    expect(call.frames).toHaveLength(2);
    const frame = call.frames[0]!;
    expect(new DataView(frame.buffer).getUint32(0, true)).toBe(1);
    expect([...frame.subarray(4)]).toEqual([1, 2, 3, 4]);

    call.session.receiveMessage({ type: "playback", generation: 1, state: "idle" });
    expect(call.states()).toEqual(["listening", "thinking", "speaking", "listening"]);
  });

  it("pauses for two words over the reply and resumes when they only acknowledged it", async () => {
    const call = await speakingCall();

    call.emit({ type: "partial", text: "Sim, tá." });
    call.emit({ type: "committed", text: "Sim, tá." });

    expect(call.actions()).toEqual(["end:1", "pause:1", "resume:1"]);
    expect(call.asked).toEqual(["Oi"]);
  });

  it("does not pause for a single word or for its own voice", async () => {
    const call = await speakingCall();

    call.emit({ type: "partial", text: "Alô." });
    call.emit({ type: "partial", text: "Tudo certo, olá" });
    call.emit({ type: "committed", text: "Olá! Tudo certo por aqui." });

    expect(call.actions()).toEqual(["end:1"]);
    expect(call.asked).toEqual(["Oi"]);
  });

  it("stops without a new turn when the person only says a stop word", async () => {
    const call = await speakingCall();

    call.say("Para.");

    expect(call.actions()).toEqual(["end:1", "pause:1", "stop:1"]);
    expect(call.asked).toEqual(["Oi"]);
    expect(call.states().at(-1)).toBe("listening");
  });

  it("drops the reply and asks the Wisp when the person says something new", async () => {
    const call = await speakingCall();

    const second = call.playback("end", 2);
    call.say("Espera, muda de assunto.");
    await second;

    expect(call.actions()).toEqual(["end:1", "pause:1", "stop:1", "end:2"]);
    expect(call.asked).toEqual(["Oi", "Espera, muda de assunto."]);
    expect(call.signals[0]?.aborted).toBe(true);
    expect(new DataView(call.frames.at(-1)!.buffer).getUint32(0, true)).toBe(2);
  });

  it("takes a short answer to the Wisp's question as a new turn", async () => {
    const call = await speakingCall({ Oi: "Quer que eu te lembre?" });

    call.say("Sim.");

    expect(call.asked).toEqual(["Oi", "Sim."]);
  });

  it("resumes a paused reply when nothing is said for a moment", async () => {
    const call = await speakingCall();
    vi.useFakeTimers();

    call.emit({ type: "partial", text: "Hum, deixa eu" });
    vi.advanceTimersByTime(1499);
    expect(call.actions()).toEqual(["end:1", "pause:1"]);
    vi.advanceTimersByTime(1);

    expect(call.actions()).toEqual(["end:1", "pause:1", "resume:1"]);
  });

  it("stops the reply when the person presses the button", async () => {
    const call = await speakingCall();

    call.session.receiveMessage({ type: "interrupt" });

    expect(call.actions()).toEqual(["end:1", "stop:1"]);
    expect(call.states().at(-1)).toBe("listening");
  });

  it("keeps 16-bit samples whole when speech arrives split mid-sample", async () => {
    const call = createCall({
      tts: {
        async *stream() {
          yield new Uint8Array([1, 2, 3]);
          yield new Uint8Array([4, 5, 6]);
        },
      },
      replies: { Oi: "Olá." },
    });
    await call.session.start();
    const ended = call.playback("end");
    call.say("Oi");
    await ended;

    expect(call.frames.map((frame) => [...frame.subarray(4)])).toEqual([
      [1, 2],
      [3, 4, 5, 6],
    ]);
  });

  it("reports a reply that could not be spoken and keeps listening", async () => {
    const call = createCall({
      tts: {
        stream() {
          return {
            [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error("socket hang up")) }),
          };
        },
      },
    });
    await call.session.start();
    const listening = call.next((event) => event.type === "state" && event.state === "listening");
    call.say("Oi");
    await listening;

    expect(call.events).toContainEqual({
      type: "error",
      error: { code: "internal_error", message: "The backend could not complete the request.", retryable: true },
    });
  });

  it("ends the call when the transcription fails", async () => {
    const call = await speakingCall();
    const error = { code: "unavailable" as const, message: "Lost.", retryable: true };

    call.emit({ type: "failed", error });

    expect(call.events.at(-1)).toEqual({ type: "ended", reason: "failed", error });
    expect(call.actions()).toEqual(["end:1", "stop:1"]);
    expect(call.stream.closed).toBe(true);
  });
});
