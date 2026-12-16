import { describe, expect, it, vi } from "vitest";

import type { SpeechToTextEvent } from "../backend/voice-call/call-session.js";
import { elevenLabsSpeechToText, elevenLabsTextToSpeech } from "../backend/voice-call/elevenlabs.js";

class FakeSocket extends EventTarget {
  readyState: number = WebSocket.CONNECTING;
  readonly sent: string[] = [];
  closed = false;

  constructor(readonly url: string) {
    super();
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = WebSocket.CLOSED;
    this.dispatchEvent(new Event("close"));
  }

  receive(message: Record<string, unknown>): void {
    if (message.message_type === "session_started") this.readyState = WebSocket.OPEN;
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }
}

function createStt(tokenResponse: () => Response = () => Response.json({ token: "single-use" })) {
  const sockets: FakeSocket[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => tokenResponse());
  const stt = elevenLabsSpeechToText({
    apiKey: "eleven-key",
    language: "pt",
    fetch: fetch as unknown as typeof globalThis.fetch,
    connect: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      queueMicrotask(() => socket.receive({ message_type: "session_started" }));
      return socket as unknown as WebSocket;
    },
  });
  return { stt, sockets, fetch };
}

describe("ElevenLabs speech-to-text", () => {
  it("opens Scribe with a single-use token and streams the microphone as base64 PCM", async () => {
    const { stt, sockets, fetch } = createStt();
    const events: SpeechToTextEvent[] = [];

    const stream = await stt.open((event) => events.push(event));
    stream.send(new Uint8Array([1, 2, 3, 4]));
    sockets[0]!.receive({ message_type: "partial_transcript", text: "Oi, tá" });
    sockets[0]!.receive({ message_type: "committed_transcript", text: "Oi, tá me ouvindo?" });

    const [tokenUrl, init] = fetch.mock.calls[0]!;
    expect(tokenUrl).toBe("https://api.elevenlabs.io/v1/single-use-token/realtime_scribe");
    expect(init?.headers).toEqual({ "xi-api-key": "eleven-key" });
    const url = new URL(sockets[0]!.url);
    expect(url.searchParams.get("token")).toBe("single-use");
    expect(url.searchParams.get("language_code")).toBe("pt");
    expect(url.searchParams.get("audio_format")).toBe("pcm_16000");
    expect(url.href).not.toContain("eleven-key");
    expect(JSON.parse(sockets[0]!.sent[0]!)).toEqual({
      message_type: "input_audio_chunk",
      audio_base_64: "AQIDBA==",
      commit: false,
      sample_rate: 16000,
    });
    expect(events).toEqual([
      { type: "partial", text: "Oi, tá" },
      { type: "committed", text: "Oi, tá me ouvindo?" },
    ]);
  });

  it("reports a lost connection, but not one it closed itself", async () => {
    const { stt, sockets } = createStt();
    const events: SpeechToTextEvent[] = [];
    const first = await stt.open((event) => events.push(event));
    first.close();
    expect(events).toEqual([]);

    await stt.open((event) => events.push(event));
    sockets[1]!.close();

    expect(events).toEqual([
      {
        type: "failed",
        error: { code: "unavailable", message: "The call lost its connection to ElevenLabs.", retryable: true },
      },
    ]);
  });

  it("asks for a new key when ElevenLabs rejects it", async () => {
    const { stt } = createStt(() => new Response("unauthorized", { status: 401 }));

    await expect(stt.open(() => {})).rejects.toMatchObject({ code: "configuration_required" });
  });
});

describe("ElevenLabs text-to-speech", () => {
  it("streams Flash speech as 24 kHz PCM in the call's language", async () => {
    const fetch = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2]));
              controller.enqueue(new Uint8Array([3, 4]));
              controller.close();
            },
          }),
        ),
    );
    const tts = elevenLabsTextToSpeech({
      apiKey: "eleven-key",
      voiceId: "voice/1",
      language: "pt",
      fetch: fetch as unknown as typeof globalThis.fetch,
    });

    const chunks: number[][] = [];
    for await (const chunk of tts.stream("Olá!", new AbortController().signal)) chunks.push([...chunk]);

    expect(chunks).toEqual([
      [1, 2],
      [3, 4],
    ]);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.elevenlabs.io/v1/text-to-speech/voice%2F1/stream?output_format=pcm_24000");
    expect(JSON.parse(String(init?.body))).toEqual({
      text: "Olá!",
      model_id: "eleven_flash_v2_5",
      language_code: "pt",
    });
  });
});
