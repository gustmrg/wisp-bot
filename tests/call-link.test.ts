import { describe, expect, it } from "vitest";

import { type CallSocket, callSocketUrl, createCallClient, linkCall } from "../client/call-link.js";
import type { CallUpdate } from "../shared/voice-call.js";

class FakeSocket implements CallSocket {
  binaryType = "blob";
  readyState = 1;
  readonly sent: Array<string | Uint8Array> = [];
  closedWith: number | undefined;
  private readonly listeners = new Map<string, Array<(event: { data: unknown }) => void>>();

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(code?: number): void {
    this.closedWith = code;
    this.readyState = 3;
  }

  addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  emit(type: "message" | "close", data?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ data });
  }
}

function audioFrame(generation: number, samples: number[]): ArrayBuffer {
  const frame = new DataView(new ArrayBuffer(4 + samples.length));
  frame.setUint32(0, generation, true);
  samples.forEach((sample, index) => frame.setUint8(4 + index, sample));
  return frame.buffer;
}

describe("linkCall", () => {
  it("reads the generation off the Wisp's speech and passes the call's events on", () => {
    const socket = new FakeSocket();
    const updates: CallUpdate[] = [];
    const link = linkCall(socket, (update) => updates.push(update));

    socket.emit("message", JSON.stringify({ type: "state", state: "speaking" }));
    socket.emit("message", audioFrame(3, [1, 2, 3, 4]));
    socket.emit("message", "not json");
    link.sendAudio(new Uint8Array([5, 6]));
    link.sendMessage({ type: "interrupt" });

    expect(socket.binaryType).toBe("arraybuffer");
    expect(updates.map((update) => (update.type === "audio" ? { ...update, pcm: [...update.pcm] } : update))).toEqual([
      { type: "state", state: "speaking" },
      { type: "audio", generation: 3, pcm: [1, 2, 3, 4] },
    ]);
    expect(socket.sent).toEqual([new Uint8Array([5, 6]), JSON.stringify({ type: "interrupt" })]);
  });

  it("reports one end: the server's, a dropped connection's, or the hang-up's", () => {
    const ended = (act: (socket: FakeSocket, link: ReturnType<typeof linkCall>) => void) => {
      const socket = new FakeSocket();
      const updates: CallUpdate[] = [];
      const link = linkCall(socket, (update) => updates.push(update));
      act(socket, link);
      socket.emit("close");
      return { updates, socket };
    };

    expect(
      ended((socket) => socket.emit("message", JSON.stringify({ type: "ended", reason: "hangup" }))).updates,
    ).toEqual([{ type: "ended", reason: "hangup" }]);
    expect(ended(() => undefined).updates).toEqual([
      { type: "ended", reason: "failed", error: expect.objectContaining({ code: "unavailable", retryable: true }) },
    ]);
    const hungUp = ended((_socket, link) => link.close());
    expect(hungUp.updates).toEqual([{ type: "ended", reason: "hangup" }]);
    expect(hungUp.socket.closedWith).toBe(1000);
  });
});

describe("createCallClient", () => {
  it("opens the call where the server says, and drops what a replaced call still sends", async () => {
    const sockets: Array<{ url: string; headers: Record<string, string>; socket: FakeSocket }> = [];
    const updates: CallUpdate[] = [];
    const client = createCallClient({
      target: async (request) => ({
        ok: true,
        value: { url: callSocketUrl("https://wisp.example", request), headers: { Authorization: "Bearer token" } },
      }),
      connect: (url, headers) => {
        const socket = new FakeSocket();
        sockets.push({ url, headers, socket });
        return socket;
      },
      onUpdate: (update) => updates.push(update),
    });

    await client.start({ conversationId: "atlas", language: "pt" });
    await client.start({ conversationId: "atlas", language: "auto" });
    sockets[0]!.socket.emit("message", JSON.stringify({ type: "state", state: "listening" }));
    sockets[1]!.socket.emit("message", JSON.stringify({ type: "state", state: "thinking" }));
    client.end();
    client.sendAudio(new Uint8Array([1, 2]));

    expect(sockets.map(({ url, headers }) => ({ url, headers }))).toEqual([
      {
        url: "wss://wisp.example/api/v1/call?conversationId=atlas&language=pt",
        headers: { Authorization: "Bearer token" },
      },
      {
        url: "wss://wisp.example/api/v1/call?conversationId=atlas&language=auto",
        headers: { Authorization: "Bearer token" },
      },
    ]);
    expect(sockets[0]!.socket.closedWith).toBe(1000);
    expect(updates).toEqual([
      { type: "state", state: "thinking" },
      { type: "ended", reason: "hangup" },
    ]);
    expect(sockets[1]!.socket.sent).toEqual([]);
  });

  it("answers the server's refusal without opening a socket", async () => {
    let connected = false;
    const client = createCallClient({
      target: async () => ({
        ok: false,
        error: { code: "unavailable", message: "Atlas's server cannot be reached right now.", retryable: true },
      }),
      connect: () => {
        connected = true;
        return new FakeSocket();
      },
      onUpdate: () => undefined,
    });

    expect(await client.start({ conversationId: "atlas", language: "auto" })).toMatchObject({ ok: false });
    expect(connected).toBe(false);
  });
});
