import { describe, expect, it, vi } from "vitest";

import type { SpeechToTextEvent } from "../backend/voice-call/call-session.js";
import {
  elevenLabsSpeechToText,
  elevenLabsTextToSpeech,
  fetchElevenLabsPreview,
  getElevenLabsVoice,
  listElevenLabsVoices,
} from "../backend/voice-call/elevenlabs.js";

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
    expect(url.searchParams.get("commit_strategy")).toBe("turn_prediction");
    expect(url.searchParams.get("vad_threshold")).toBe("0.55");
    expect(url.searchParams.get("vad_silence_threshold_secs")).toBe("2.0");
    expect(url.searchParams.get("min_speech_duration_ms")).toBe("250");
    expect(url.searchParams.get("min_silence_duration_ms")).toBe("250");
    expect(url.searchParams.get("end_of_turn_threshold")).toBe("0.92");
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

  it("says the chosen voice left the account when ElevenLabs cannot find it", async () => {
    const fetch = vi.fn(async () =>
      Response.json({ detail: { status: "voice_not_found", message: "Not found." } }, { status: 404 }),
    );
    const tts = elevenLabsTextToSpeech({
      apiKey: "eleven-key",
      voiceId: "gone",
      fetch: fetch as unknown as typeof globalThis.fetch,
    });

    await expect(tts.stream("Olá!", new AbortController().signal).next()).rejects.toMatchObject({
      code: "configuration_required",
      message: expect.stringContaining("Settings → Voice input → Calls"),
    });
  });
});

const sample = (name: string) => `https://storage.googleapis.com/eleven-public-prod/premade/voices/${name}.mp3`;

describe("ElevenLabs voices", () => {
  it("lists every page of the account's voices that have a sample, by name, and describes each one", async () => {
    const pages: Record<string, unknown> = {
      first: {
        voices: [
          {
            voice_id: "georgeId",
            name: "George",
            category: "premade",
            labels: { accent: "british", gender: "male", age: "middle_aged" },
            preview_url: sample("george"),
            verified_languages: [
              { language: "pt", preview_url: sample("george-pt") },
              { language: "es", preview_url: "https://example.com/george-es.mp3" },
            ],
          },
          { voice_id: "silentId", name: "Silent", preview_url: null },
          { voice_id: "elsewhereId", name: "Elsewhere", preview_url: "https://example.com/sample.mp3" },
          { voice_id: "../bad", name: "Bad", preview_url: sample("bad") },
          { voice_id: "noName", preview_url: sample("none") },
        ],
        has_more: true,
        next_page_token: "page-2",
      },
      "page-2": {
        voices: [{ voice_id: "myClone", name: "Ana", category: "cloned", preview_url: sample("ana") }],
        has_more: false,
      },
    };
    const fetch = vi.fn(async (url: string | URL | Request, _init?: RequestInit) =>
      Response.json(pages[new URL(String(url)).searchParams.get("next_page_token") ?? "first"]),
    );

    const voices = await listElevenLabsVoices({
      apiKey: "eleven-key",
      fetch: fetch as unknown as typeof globalThis.fetch,
    });

    expect(voices).toEqual([
      { id: "myClone", name: "Ana", description: "Cloned", previews: { default: sample("ana"), byLanguage: {} } },
      {
        id: "georgeId",
        name: "George",
        description: "Default · British · Male · Middle aged",
        previews: { default: sample("george"), byLanguage: { pt: sample("george-pt") } },
      },
    ]);
    expect(String(fetch.mock.calls[0]![0])).toBe(
      "https://api.elevenlabs.io/v2/voices?page_size=100&include_total_count=false",
    );
    expect(fetch.mock.calls[0]![1]?.headers).toEqual({ "xi-api-key": "eleven-key" });
  });

  it("reports a rejected key", async () => {
    const fetch = vi.fn(async () => new Response("", { status: 401 }));

    await expect(
      listElevenLabsVoices({ apiKey: "eleven-key", fetch: fetch as unknown as typeof globalThis.fetch }),
    ).rejects.toMatchObject({ code: "configuration_required" });
  });

  it("looks up a voice the account has not saved, and finds none where ElevenLabs has none", async () => {
    const fetch = vi.fn(async (url: string | URL | Request) =>
      String(url).endsWith("/libraryId")
        ? Response.json({ voice_id: "libraryId", name: "Library", preview_url: sample("library") })
        : Response.json({ detail: { status: "voice_not_found" } }, { status: 404 }),
    );
    const options = { apiKey: "eleven-key", fetch: fetch as unknown as typeof globalThis.fetch };

    await expect(getElevenLabsVoice(options, "libraryId")).resolves.toMatchObject({
      id: "libraryId",
      previews: { default: sample("library") },
    });
    expect(String(fetch.mock.calls[0]![0])).toBe("https://api.elevenlabs.io/v1/voices/libraryId");
    await expect(getElevenLabsVoice(options, "missingId")).resolves.toBeUndefined();
  });

  it("downloads samples only from ElevenLabs' storage, without following redirects", async () => {
    const fetch = vi.fn(async () => new Response(new Uint8Array([1, 2, 3])));
    const download = (url: string) => fetchElevenLabsPreview(url, fetch as unknown as typeof globalThis.fetch);

    await expect(download(sample("george"))).resolves.toEqual(new Uint8Array([1, 2, 3]));
    expect(fetch).toHaveBeenCalledWith(sample("george"), expect.objectContaining({ redirect: "error" }));
    for (const url of [
      "https://example.com/eleven-public-prod/x.mp3",
      "http://storage.googleapis.com/eleven-public-prod/x.mp3",
      "https://storage.googleapis.com/someone-else/x.mp3",
    ]) {
      await expect(download(url)).rejects.toMatchObject({ code: "not_found" });
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
