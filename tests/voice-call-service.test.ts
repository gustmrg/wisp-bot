import { describe, expect, it } from "vitest";

import { CallService, callVoice } from "../backend/voice-call/call-service.js";
import { wispCallTurns } from "../backend/voice-call/call-turns.js";
import { FAKE_CALL_UTTERANCE, fakeCallSpeech } from "../backend/voice-call/fake-call-speech.js";
import type { ConversationAgentEvent } from "../shared/contracts.js";
import type { CallServerEvent } from "../shared/voice-call.js";

function createTurns() {
  const listeners = new Set<(event: ConversationAgentEvent) => void>();
  const enqueued: Array<{ conversationId: string; text: string; id: string }> = [];
  let queued: () => void = () => {};
  const turns = wispCallTurns({
    conversationId: "chat",
    createId: () => "said-1",
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    enqueue: async (conversationId, text, id) => {
      enqueued.push({ conversationId, text, id });
      queued();
    },
  });
  const emit = (event: ConversationAgentEvent) => {
    for (const listener of listeners) listener(event);
  };
  /** Collects the reply once the message is queued, emitting the events the Wisp would. */
  async function reply(events: ConversationAgentEvent[]) {
    const signal = new AbortController().signal;
    const ready = new Promise<void>((resolve) => (queued = resolve));
    const deltas: string[] = [];
    const reading = (async () => {
      for await (const delta of turns.reply("Oi", signal)) deltas.push(delta);
    })();
    await ready;
    for (const event of events) emit(event);
    await reading;
    return { deltas, listeners: listeners.size };
  }
  return { reply, enqueued, listeners };
}

const delta = (requestId: string, text: string, conversationId = "chat"): ConversationAgentEvent => ({
  type: "assistant_text_delta",
  conversationId,
  requestId,
  messageId: `${requestId}:assistant`,
  delta: text,
});
const status = (value: "working" | "idle"): ConversationAgentEvent => ({
  type: "conversation_status",
  conversationId: "chat",
  status: value,
});

describe("wispCallTurns", () => {
  it("queues what was said and streams only its own reply until the Wisp goes idle", async () => {
    const turns = createTurns();

    const result = await turns.reply([
      status("idle"),
      delta("other", "Not this. "),
      delta("said-1", "Olá", "elsewhere"),
      status("working"),
      delta("said-1", "Olá! "),
      delta("said-1", "Tudo certo."),
      status("idle"),
    ]);

    expect(turns.enqueued).toEqual([{ conversationId: "chat", text: "Oi", id: "said-1" }]);
    expect(result).toEqual({ deltas: ["Olá! ", "Tudo certo."], listeners: 0 });
  });

  it("ends when the running turn moves on to a later message", async () => {
    const turns = createTurns();

    const result = await turns.reply([
      delta("said-1", "Vou ver. "),
      { type: "follow_up_taken", conversationId: "chat", requestId: "said-1", followUpId: "typed-2" },
      delta("typed-2", "Not this."),
    ]);

    expect(result.deltas).toEqual(["Vou ver. "]);
  });

  it("fails with the error the Wisp reported for the message", async () => {
    const turns = createTurns();

    await expect(
      turns.reply([
        {
          type: "conversation_error",
          conversationId: "chat",
          requestId: "said-1",
          error: { code: "configuration_required", message: "Choose a model.", retryable: false },
        },
      ]),
    ).rejects.toMatchObject({ code: "configuration_required", message: "Choose a model." });
    expect(turns.listeners.size).toBe(0);
  });
});

function createService(
  options: { kind?: "wisp" | "circle"; apiKey?: string; voiceId?: string; wispVoiceId?: string } = {},
) {
  const enqueued: Array<{ conversationId: string; text: string; id: string }> = [];
  const voices: string[] = [];
  const service: CallService = new CallService({
    getApiKey: async () => ("apiKey" in options ? options.apiKey : "test-key"),
    getWispVoiceId: () => options.wispVoiceId,
    getVoiceId: async () => options.voiceId,
    isWispConversation: () => (options.kind ?? "wisp") === "wisp",
    speech: (_apiKey, _language, voiceId) => {
      voices.push(voiceId);
      return fakeCallSpeech();
    },
    enqueue: async (conversationId, text, { id }) => {
      enqueued.push({ conversationId, text, id });
      queueMicrotask(() => {
        service.handleAgentEvent(status("working"));
        service.handleAgentEvent(delta(id, "Hi there."));
        service.handleAgentEvent(status("idle"));
      });
    },
  });
  return { service, enqueued, voices };
}

function createClient() {
  const events: CallServerEvent[] = [];
  const frames: Uint8Array[] = [];
  const waiters: Array<{ match: (event: CallServerEvent) => boolean; resolve: () => void }> = [];
  return {
    events,
    frames,
    client: {
      send(event: CallServerEvent) {
        events.push(event);
        for (const waiter of [...waiters]) {
          if (!waiter.match(event)) continue;
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve();
        }
      },
      sendAudio: (frame: Uint8Array) => void frames.push(frame),
    },
    next: (match: (event: CallServerEvent) => boolean) =>
      new Promise<void>((resolve) => waiters.push({ match, resolve })),
  };
}

describe("CallService", () => {
  it("sends what the person said to the Wisp as a voice message and speaks its reply", async () => {
    const { service, enqueued } = createService();
    const call = createClient();
    const handle = await service.open({ conversationId: "chat" }, call.client);

    const finished = call.next((event) => event.type === "playback" && event.action === "end");
    handle.receiveAudio(new Uint8Array(32_000));
    await finished;

    expect(enqueued).toEqual([{ conversationId: "chat", text: FAKE_CALL_UTTERANCE, id: expect.any(String) }]);
    expect(service.isVoiceMessage(enqueued[0]!.id)).toBe(true);
    expect(service.isVoiceMessage("typed")).toBe(false);
    expect(call.events).toContainEqual({ type: "caption", role: "wisp", text: "Hi there.", final: true });
    expect(call.frames).toHaveLength(1);
    handle.end();
  });

  it("refuses circles and calls without an ElevenLabs key", async () => {
    await expect(
      createService({ kind: "circle" }).service.open({ conversationId: "chat" }, createClient().client),
    ).rejects.toMatchObject({ code: "unsupported" });
    await expect(
      createService({ apiKey: undefined }).service.open({ conversationId: "chat" }, createClient().client),
    ).rejects.toMatchObject({ code: "configuration_required" });
  });

  it("speaks with the Wisp's voice, else the one chosen in Settings, else one that suits the call's language", async () => {
    const chosen = createService({ voiceId: "chosenVoice" });
    (await chosen.service.open({ conversationId: "chat", language: "pt" }, createClient().client)).end();
    expect(chosen.voices).toEqual(["chosenVoice"]);

    // The Wisp's own voice comes before the one chosen in Settings.
    const own = createService({ voiceId: "chosenVoice", wispVoiceId: "wispVoice" });
    (await own.service.open({ conversationId: "chat", language: "pt" }, createClient().client)).end();
    expect(own.voices).toEqual(["wispVoice"]);

    const automatic = createService();
    (await automatic.service.open({ conversationId: "chat", language: "pt" }, createClient().client)).end();
    (await automatic.service.open({ conversationId: "chat", language: "en" }, createClient().client)).end();
    expect(automatic.voices).toEqual([callVoice("pt"), callVoice(undefined)]);
    expect(callVoice("pt")).not.toBe(callVoice(undefined));
  });

  it("ends the earlier call when the conversation is called again", async () => {
    const { service } = createService();
    const first = createClient();
    await service.open({ conversationId: "chat" }, first.client);

    const second = await service.open({ conversationId: "chat" }, createClient().client);

    expect(first.events).toContainEqual({ type: "ended", reason: "hangup" });
    second.end();
  });
});
