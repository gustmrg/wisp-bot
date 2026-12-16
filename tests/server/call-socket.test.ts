import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";

import { WispBackendError } from "../../backend/backend-error.js";
import type { CallHandle, CallService, OpenCallRequest } from "../../backend/voice-call/call-service.js";
import { type CallSockets, createCallSockets } from "../../server/call-socket.js";
import { HttpError } from "../../server/errors.js";
import type { CallClient } from "../../backend/voice-call/call-session.js";
import type { CallClientMessage, CallServerEvent } from "../../shared/voice-call.js";

const servers: Server[] = [];
const sockets: CallSockets[] = [];

afterEach(async () => {
  for (const callSockets of sockets.splice(0)) callSockets.close();
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

interface OpenedCall {
  request: OpenCallRequest;
  client: CallClient;
  audio: Uint8Array[];
  messages: CallClientMessage[];
  ended: Promise<void>;
}

async function start(open?: (request: OpenCallRequest) => void) {
  const opened: OpenedCall[] = [];
  let notify: (call: OpenedCall) => void = () => {};
  const calls: Pick<CallService, "open"> = {
    async open(request, client) {
      open?.(request);
      let end: () => void = () => {};
      const call: OpenedCall = {
        request,
        client,
        audio: [],
        messages: [],
        ended: new Promise((resolve) => (end = resolve)),
      };
      opened.push(call);
      notify(call);
      const handle: CallHandle = {
        receiveAudio: (pcm) => void call.audio.push(pcm),
        receiveMessage: (message) => void call.messages.push(message),
        end,
      };
      return handle;
    },
  };
  const callSockets = createCallSockets({
    calls,
    authorize: (request) => {
      if (request.headers.authorization !== "Bearer device-token") {
        throw new HttpError(401, "unauthorized", "Pair this device again.");
      }
      return "device-1";
    },
    logger: { warn: () => undefined },
  });
  sockets.push(callSockets);
  const server = createServer();
  server.on("upgrade", (request, socket, head) => {
    if (!callSockets.handleUpgrade(request, socket, head)) socket.destroy();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const nextCall = () => new Promise<OpenedCall>((resolve) => (notify = resolve));
  const connect = (query: string, token = "device-token") =>
    new WebSocket(`ws://127.0.0.1:${port}/api/v1/call?${query}`, {
      headers: { authorization: `Bearer ${token}` },
    });
  return { callSockets, opened, nextCall, connect };
}

function received(socket: WebSocket) {
  const events: CallServerEvent[] = [];
  const frames: Buffer[] = [];
  socket.on("message", (data, isBinary) => {
    if (isBinary) frames.push(data as Buffer);
    else events.push(JSON.parse(String(data)) as CallServerEvent);
  });
  return { events, frames };
}

const closed = (socket: WebSocket) => new Promise<number>((resolve) => socket.once("close", (code) => resolve(code)));

const refusal = (socket: WebSocket) =>
  new Promise<number>((resolve) =>
    socket.once("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0)),
  );

describe("call sockets", () => {
  it("carries microphone audio and call messages in, and the call's events and speech out", async () => {
    const server = await start();
    const opening = server.nextCall();
    const socket = server.connect("conversationId=chat&language=pt");
    const output = received(socket);
    const call = await opening;
    await new Promise((resolve) => socket.once("open", resolve));

    expect(call.request).toEqual({ conversationId: "chat", language: "pt" });
    socket.send(new Uint8Array([1, 2, 3, 4]));
    socket.send(new Uint8Array([1, 2, 3]));
    socket.send(JSON.stringify({ type: "playback", generation: 1, state: "idle" }));
    socket.send(JSON.stringify({ type: "unknown" }));
    socket.send("not json");
    socket.send(JSON.stringify({ type: "interrupt" }));
    call.client.send({ type: "state", state: "speaking" });
    call.client.sendAudio(new Uint8Array([9, 9]));
    const closing = closed(socket);
    call.client.send({ type: "ended", reason: "hangup" });

    expect(await closing).toBe(1000);
    expect(call.audio.map((pcm) => [...pcm])).toEqual([[1, 2, 3, 4]]);
    expect(call.messages).toEqual([{ type: "playback", generation: 1, state: "idle" }, { type: "interrupt" }]);
    expect(output.events).toEqual([
      { type: "state", state: "speaking" },
      { type: "ended", reason: "hangup" },
    ]);
    expect(output.frames.map((frame) => [...frame])).toEqual([[9, 9]]);
  });

  it("ends the call when the socket closes or its device is revoked", async () => {
    const server = await start();
    const first = server.nextCall();
    const hangingUp = server.connect("conversationId=chat");
    await new Promise((resolve) => hangingUp.once("open", resolve));
    const firstCall = await first;
    expect(firstCall.request).toEqual({ conversationId: "chat" });
    hangingUp.close();
    await firstCall.ended;

    const second = server.nextCall();
    const revoked = server.connect("conversationId=chat");
    const secondCall = await second;
    await new Promise((resolve) => revoked.once("open", resolve));
    const closing = closed(revoked);
    server.callSockets.closeDevice("device-1");
    expect(await closing).toBe(1008);
    await secondCall.ended;
  });

  it("refuses unauthenticated and invalid calls before upgrading", async () => {
    const server = await start();

    expect(await refusal(server.connect("conversationId=chat", "stolen"))).toBe(401);
    expect(await refusal(server.connect("language=pt"))).toBe(400);
    expect(await refusal(server.connect("conversationId=chat&language=xx"))).toBe(400);
    expect(server.opened).toHaveLength(0);
  });

  it("reports a call that could not start and closes", async () => {
    const server = await start(() => {
      throw new WispBackendError("unsupported", "Calls are available with one Wisp, not in circles.");
    });
    const socket = server.connect("conversationId=circle");
    const output = received(socket);

    expect(await closed(socket)).toBe(1000);
    expect(output.events).toEqual([
      {
        type: "ended",
        reason: "failed",
        error: { code: "unsupported", message: "Calls are available with one Wisp, not in circles.", retryable: false },
      },
    ]);
  });
});
