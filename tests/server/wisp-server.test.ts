import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";

import { FileLogSink } from "../../backend/file-log-sink.js";
import { StructuredLogger } from "../../backend/structured-logger.js";
import { adminRequest } from "../../server/admin.js";
import { runCli } from "../../server/cli.js";
import { MasterKeyEncryption } from "../../server/master-key.js";
import { createWispServer, type WispServer, type WispServerOptions } from "../../server/wisp-server.js";
import type { BackendResult } from "../../shared/contracts.js";
import type { Chat, TextMessage, Wisp } from "../../shared/conversations.js";
import { MAX_TRIGGER_INTERVAL_MS, type TriggersView, type WebhookSecret } from "../../shared/triggers.js";
import { decodeRemoteJson, encodeRemoteJson } from "../../shared/remote-codec.js";
import type { DeviceCredentials, ServerDescriptor, ServerSummary } from "../../shared/remote-protocol.js";
import type { CallServerEvent } from "../../shared/voice-call.js";
import { DEFAULT_WISP_APPEARANCE } from "../../shared/wisp-appearance.js";

const silent = new StructuredLogger({ info: () => undefined, warn: () => undefined });
const directories: string[] = [];
const servers: WispServer[] = [];
const streams: AbortController[] = [];

afterEach(async () => {
  for (const stream of streams.splice(0)) stream.abort();
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const atlas: Wisp = { id: "atlas", name: "Atlas", role: "Research", soul: "", appearance: DEFAULT_WISP_APPEARANCE };

interface Harness {
  server: WispServer;
  directory: string;
  key: Buffer;
  advance(ms: number): void;
}

async function start(
  existing?: Pick<Harness, "directory" | "key">,
  options: Partial<Pick<WispServerOptions, "publicOrigin" | "webRoot" | "webhooks">> = {},
): Promise<Harness> {
  const directory = existing?.directory ?? (await mkdtemp(path.join(os.tmpdir(), "wisp-server-")));
  if (!existing) directories.push(directory);
  const key = existing?.key ?? randomBytes(32);
  let offset = 0;
  const server = await createWispServer({
    dataDirectory: directory,
    host: "127.0.0.1",
    port: 0,
    encryption: new MasterKeyEncryption(key),
    logger: silent,
    agentMode: "fake",
    appVersion: "1.2.3",
    allowModelNetwork: false,
    now: () => Date.now() + offset,
    ...options,
  });
  servers.push(server);
  return {
    server,
    directory,
    key,
    advance: (ms) => {
      offset += ms;
    },
  };
}

async function pair({ server, directory }: Harness, deviceName = "Test device"): Promise<DeviceCredentials> {
  const { code } = (await adminRequest(directory, { command: "pair" })) as { code: string };
  const response = await post(server, "/api/v1/auth/pair", { code, deviceName });
  expect(response.status).toBe(200);
  return (response.body as { value: DeviceCredentials }).value;
}

async function post(server: WispServer, route: string, body: unknown, accessToken?: string) {
  const response = await fetch(`${server.url}${route}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    },
    body: encodeRemoteJson(body),
  });
  return { status: response.status, body: decodeRemoteJson(await response.text()) };
}

async function rpc<T = unknown>(
  server: WispServer,
  credentials: DeviceCredentials,
  operation: string,
  payload?: unknown,
): Promise<BackendResult<T>> {
  const response = await post(server, `/api/v1/rpc/${operation}`, payload ?? {}, credentials.accessToken);
  expect(response.status).toBe(200);
  return response.body as BackendResult<T>;
}

interface StreamEvent {
  id?: string;
  type: string;
  data: unknown;
}

/** Opens the event stream and collects parsed events until the test ends. */
async function openEvents(server: WispServer, credentials: DeviceCredentials, lastEventId?: string) {
  const controller = new AbortController();
  streams.push(controller);
  const response = await fetch(`${server.url}/api/v1/events`, {
    headers: {
      Authorization: `Bearer ${credentials.accessToken}`,
      ...(lastEventId ? { "Last-Event-ID": lastEventId } : {}),
    },
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  const events: StreamEvent[] = [];
  let ended = false;
  void (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf("\n\n");
          const fields = new Map<string, string>();
          for (const line of block.split("\n")) {
            const separator = line.indexOf(": ");
            if (separator > 0) fields.set(line.slice(0, separator), line.slice(separator + 2));
          }
          const type = fields.get("event");
          if (type) {
            events.push({ id: fields.get("id"), type, data: decodeRemoteJson(fields.get("data") ?? "null") });
          }
        }
      }
    } catch {
      // Aborted by the test.
    }
    ended = true;
  })();
  return {
    events,
    ended: () => ended,
    waitFor: (predicate: (event: StreamEvent) => boolean) =>
      waitUntil(() => events.find(predicate), "a matching server event"),
  };
}

async function waitUntil<T>(probe: () => T | undefined | false, what: string, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function rawRequest(server: WispServer, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(`${server.url}/health`, { headers }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
    request.end();
  });
}

async function setUpWisp(server: WispServer, credentials: DeviceCredentials): Promise<string> {
  expect(
    await rpc(server, credentials, "saveAiSettings", {
      selection: { providerId: "openrouter", modelId: "openai/gpt-oss-120b" },
      apiKey: "test-key",
    }),
  ).toMatchObject({ ok: true });
  const initialized = await rpc<{ chats: Record<string, unknown> }>(server, credentials, "initializeConversations");
  expect(initialized).toMatchObject({ ok: true });
  return initialized.ok ? Object.keys(initialized.value.chats)[0]! : "";
}

describe("Wisp server", () => {
  it("starts when a log line created its folders first", async () => {
    // A warning logged before the server starts, such as a missing master key, creates backend/logs.
    const directory = path.join(await mkdtemp(path.join(os.tmpdir(), "wisp-logs-first-")), "data");
    directories.push(path.dirname(directory));
    const sink = new FileLogSink(path.join(directory, "backend", "logs"));
    sink.warn("early warning");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const server = await createWispServer({
      dataDirectory: directory,
      host: "127.0.0.1",
      port: 0,
      encryption: new MasterKeyEncryption(),
      logger: silent,
      agentMode: "fake",
      appVersion: "1.0.0",
      allowModelNetwork: false,
    });
    servers.push(server);
    expect((await fetch(`${server.url}/health`)).status).toBe(200);
  });

  it("answers health checks but requires a paired device for the API", async () => {
    const { server } = await start();
    expect((await fetch(`${server.url}/health`)).status).toBe(200);
    expect((await post(server, "/api/v1/rpc/getConversationState", {})).status).toBe(401);
    expect((await post(server, "/api/v1/rpc/getConversationState", {}, "made-up-token")).status).toBe(401);
    expect((await fetch(`${server.url}/api/v1/events`)).status).toBe(401);
    expect((await post(server, "/api/v1/auth/pair", { code: "WRONG-CODES", deviceName: "x" })).status).toBe(401);
  });

  it("refuses foreign host names and browser origins", async () => {
    const { server } = await start();
    expect(await rawRequest(server, { Host: "attacker.example:80" })).toBe(403);
    expect(await rawRequest(server, { Origin: "https://attacker.example" })).toBe(403);
    expect(await rawRequest(server, { Host: `localhost:${server.port}` })).toBe(200);
    // A tunnel forwards from another local port.
    expect(await rawRequest(server, { Host: "127.0.0.1:40001" })).toBe(200);
    expect(await rawRequest(server, { Host: "[::1]:9" })).toBe(200);
    expect(await rawRequest(server, { Host: "127.0.0.1.attacker.example:80" })).toBe(403);
  });

  it("describes itself to paired devices with only the operations it serves", async () => {
    const harness = await start();
    const credentials = await pair(harness);
    expect(credentials.serverId).toBe(harness.server.serverId);
    const response = await fetch(`${harness.server.url}/api/v1/server`, {
      headers: { Authorization: `Bearer ${credentials.accessToken}` },
    });
    const descriptor = ((await response.json()) as { value: ServerDescriptor }).value;
    expect(descriptor).toMatchObject({ protocolVersion: 2, serverId: harness.server.serverId, version: "1.2.3" });
    expect(descriptor.operations).toEqual(
      expect.arrayContaining([
        "initializeConversations",
        "updateWisp",
        "sendMessage",
        "getMcpSettings",
        "transcribeAudio",
        "listSkills",
      ]),
    );
    for (const desktopOnly of ["checkForUpdates", "getLaunchAtLoginState", "openReleasesPage", "agentEvent"]) {
      expect(descriptor.operations).not.toContain(desktopOnly);
      expect((await post(harness.server, `/api/v1/rpc/${desktopOnly}`, {}, credentials.accessToken)).status).toBe(404);
    }
  });

  it("runs a conversation and streams its events to every connected device", async () => {
    const harness = await start();
    const laptop = await pair(harness, "Laptop");
    const phone = await pair(harness, "Phone");
    const wispId = await setUpWisp(harness.server, laptop);
    const laptopEvents = await openEvents(harness.server, laptop);
    const phoneEvents = await openEvents(harness.server, phone);

    expect(await rpc(harness.server, laptop, "startConversation", { conversationId: wispId })).toEqual({
      ok: true,
      value: {},
    });
    expect(
      await rpc(harness.server, laptop, "sendMessage", { conversationId: wispId, requestId: "request-1", text: "Hi" }),
    ).toEqual({ ok: true, value: {} });

    for (const stream of [laptopEvents, phoneEvents]) {
      await stream.waitFor(
        (event) =>
          event.type === "agentEvent" && (event.data as { type: string }).type === "assistant_message_completed",
      );
      await stream.waitFor((event) => event.type === "conversationChanged");
    }
    const page = await rpc<{ messages: Array<{ type: string }> }>(harness.server, phone, "getConversationMessages", {
      conversationId: wispId,
      page: "latest",
    });
    expect(page.ok && page.value.messages.some((message) => message.type === "incoming")).toBe(true);
    // Retrying a request whose answer was lost never runs it twice.
    expect(
      await rpc(harness.server, laptop, "sendMessage", { conversationId: wispId, requestId: "request-1", text: "Hi" }),
    ).toMatchObject({
      ok: false,
      error: { code: "invalid_request", message: expect.stringMatching(/already been accepted/) },
    });
  });

  it("receives webhooks on a port of their own, and hands a secret only to who created it", async () => {
    const harness = await start(undefined, { webhooks: { host: "127.0.0.1", port: 0 } });
    const { server } = harness;
    const laptop = await pair(harness, "Laptop");
    const wispId = await setUpWisp(server, laptop);
    const phoneEvents = await openEvents(server, await pair(harness, "Phone"));
    const { id: triggerId } = await server.runtime.triggers.create({
      conversationId: wispId,
      title: "Form replies",
      pluginId: "webhook",
      triggerId: "webhook_received",
      config: {},
      configSummary: "",
      intervalMs: MAX_TRIGGER_INTERVAL_MS,
      instructions: "Draft an answer.",
      skills: [],
      tools: [],
    });

    const off = await rpc<TriggersView>(server, laptop, "getTriggers");
    expect(off).toMatchObject({ ok: true, value: { webhookReceiver: { enabled: false, managed: false } } });
    const on = await rpc<TriggersView>(server, laptop, "setWebhookReceiver", { enabled: true });
    const baseUrl = on.ok ? on.value.webhookReceiver!.baseUrl : "";
    const created = await rpc<WebhookSecret>(server, laptop, "rotateWebhookSecret", { triggerId });
    const secret = created.ok ? created.value.secret : "";
    expect(secret).toHaveLength(43);

    const deliver = (origin: string) =>
      fetch(`${origin}${triggerId}`, { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body: "Hi" });
    expect((await deliver(`${server.url}/hooks/`)).status).toBe(404);
    expect((await deliver(baseUrl)).status).toBe(202);
    await phoneEvents.waitFor(
      (event) => event.type === "agentEvent" && (event.data as { type: string }).type === "trigger_message_delivered",
    );
    await phoneEvents.waitFor(
      (event) =>
        event.type === "triggersChanged" && (event.data as TriggersView).triggers[0]?.lastRun?.status === "delivered",
    );
    const read = [
      phoneEvents.events,
      await rpc(server, laptop, "getTriggers"),
      await rpc(server, laptop, "getTriggerRuns", { triggerId }),
      await rpc(server, laptop, "getConversationMessages", { conversationId: wispId, page: "latest" }),
    ];
    expect(JSON.stringify(read)).not.toContain(secret);

    await expect(start(undefined, { webhooks: { host: "0.0.0.0", port: 0, enabled: true } })).rejects.toThrow(
      "listens on loopback only",
    );
  });

  it("calls a Wisp over a WebSocket and keeps what was said in its conversation", async () => {
    const harness = await start();
    const credentials = await pair(harness);
    const wispId = await setUpWisp(harness.server, credentials);
    expect(await rpc(harness.server, credentials, "saveCallCredential", { apiKey: "test-key" })).toMatchObject({
      ok: true,
      value: { calls: { credentialConfigured: true } },
    });
    await rpc(harness.server, credentials, "startConversation", { conversationId: wispId });

    const socket = new WebSocket(`${harness.server.url.replace("http", "ws")}/api/v1/call?conversationId=${wispId}`, {
      headers: { Authorization: `Bearer ${credentials.accessToken}` },
    });
    const events: CallServerEvent[] = [];
    const frames: Buffer[] = [];
    socket.on("message", (data, isBinary) => {
      if (isBinary) frames.push(data as Buffer);
      else events.push(JSON.parse(String(data)) as CallServerEvent);
    });
    await waitUntil(() => events.some((event) => event.type === "state" && event.state === "listening"), "listening");
    // The fake hears the person after a second of microphone audio.
    socket.send(new Uint8Array(16_000));
    socket.send(new Uint8Array(16_000));
    await waitUntil(
      () => events.some((event) => event.type === "playback" && event.action === "end"),
      "the reply to finish",
    );

    expect(events).toContainEqual({ type: "caption", role: "user", text: "Hello from a fake call.", final: true });
    expect(events).toContainEqual({
      type: "caption",
      role: "wisp",
      text: "Fake response to: Hello from a fake call.",
      final: true,
    });
    expect(frames.length).toBeGreaterThan(0);
    expect(frames[0]!.readUInt32LE(0)).toBe(1);
    const page = await rpc<{ messages: TextMessage[] }>(harness.server, credentials, "getConversationMessages", {
      conversationId: wispId,
      page: "latest",
    });
    expect(page.ok && page.value.messages.find((message) => message.type === "outgoing")).toMatchObject({
      text: "Hello from a fake call.",
      voice: true,
    });
    const closed = new Promise((resolve) => socket.once("close", resolve));
    socket.close();
    await closed;
  });

  it("keeps a pin and a conversation marked unread on the server for every device", async () => {
    const harness = await start();
    const laptop = await pair(harness, "Laptop");
    const phone = await pair(harness, "Phone");
    const wispId = await setUpWisp(harness.server, laptop);

    expect(
      await rpc(harness.server, phone, "updateConversation", {
        conversationId: wispId,
        changes: { kind: "wisp", pinned: true },
      }),
    ).toMatchObject({ ok: true });
    expect(await rpc(harness.server, phone, "markConversationUnread", { conversationId: wispId })).toMatchObject({
      ok: true,
      value: { chat: { id: wispId, unread: true, pinned: true } },
    });

    expect(await rpc(harness.server, laptop, "getConversationState")).toMatchObject({
      ok: true,
      value: { chats: { [wispId]: { unread: true, pinned: true } } },
    });
  });

  it("replays missed events after a reconnect and asks stale clients to resync", async () => {
    const harness = await start();
    const credentials = await pair(harness);
    const wispId = await setUpWisp(harness.server, credentials);
    const first = await openEvents(harness.server, credentials);
    await rpc(harness.server, credentials, "updateWisp", { wispId, changes: { name: "A" } });
    await rpc(harness.server, credentials, "markConversationRead", { conversationId: wispId });
    await rpc(harness.server, credentials, "sendMessage", { conversationId: wispId, requestId: "r1", text: "Hi" });
    const seen = await first.waitFor((event) => event.type === "agentEvent");

    const resumed = await openEvents(harness.server, credentials, seen.id);
    const replayed = await resumed.waitFor((event) => event.type === "conversationChanged");
    expect(resumed.events[0]?.id).not.toBe(seen.id);
    expect(replayed).toBeTruthy();

    const stale = await openEvents(harness.server, credentials, "another-boot:12");
    const resync = await stale.waitFor((event) => event.type === "resync");
    expect(stale.events[0]).toBe(resync);
    expect(resync.id).toMatch(/:\d+$/);
  });

  it("tells a stream without a cursor where it starts, and not one that has a cursor", async () => {
    const harness = await start();
    const credentials = await pair(harness);
    const firstBlocks = async (lastEventId?: string): Promise<string> => {
      const controller = new AbortController();
      streams.push(controller);
      const response = await fetch(`${harness.server.url}/api/v1/events`, {
        headers: {
          Authorization: `Bearer ${credentials.accessToken}`,
          ...(lastEventId ? { "Last-Event-ID": lastEventId } : {}),
        },
        signal: controller.signal,
      });
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      const { value } = await reader.read();
      // Both blocks are written together; give a split read a moment to catch up.
      const more = await Promise.race([
        reader.read(),
        new Promise<{ value?: undefined }>((resolve) => setTimeout(() => resolve({}), 100)),
      ]);
      return new TextDecoder().decode(value) + new TextDecoder().decode(more.value);
    };

    const fresh = await firstBlocks();
    const cursor = fresh.match(/^id: (\S+:\d+)$/m)?.[1];
    expect(cursor).toBeDefined();
    expect(fresh).not.toContain("event:");
    expect(await firstBlocks(cursor)).not.toContain("id:");
  });

  it("keeps an event stream open when the access token expires, and refreshes for new requests", async () => {
    const harness = await start();
    const credentials = await pair(harness);
    const wispId = await setUpWisp(harness.server, credentials);
    const stream = await openEvents(harness.server, credentials);
    harness.advance(16 * 60_000);
    expect((await post(harness.server, "/api/v1/rpc/getConversationState", {}, credentials.accessToken)).status).toBe(
      401,
    );
    const refreshed = (
      (await post(harness.server, "/api/v1/auth/refresh", { refreshToken: credentials.refreshToken })).body as {
        value: DeviceCredentials;
      }
    ).value;
    await rpc(harness.server, refreshed, "sendMessage", { conversationId: wispId, requestId: "r1", text: "Hi" });
    await stream.waitFor((event) => event.type === "agentEvent");
    expect(stream.ended()).toBe(false);
  });

  it("ends a revoked device's stream and rejects its tokens", async () => {
    const harness = await start();
    const credentials = await pair(harness);
    const stream = await openEvents(harness.server, credentials);
    await adminRequest(harness.directory, { command: "revoke", deviceId: credentials.deviceId });
    await waitUntil(() => stream.ended(), "the stream to end");
    expect((await post(harness.server, "/api/v1/rpc/getConversationState", {}, credentials.accessToken)).status).toBe(
      401,
    );
    expect(
      (await post(harness.server, "/api/v1/auth/refresh", { refreshToken: credentials.refreshToken })).status,
    ).toBe(401);
    await expect(adminRequest(harness.directory, { command: "revoke", deviceId: "unknown" })).rejects.toThrow(
      /No paired device/,
    );
  });

  it("carries recorded audio and reports what a server host cannot do", async () => {
    const harness = await start();
    const credentials = await pair(harness);
    const wispId = await setUpWisp(harness.server, credentials);
    await rpc(harness.server, credentials, "saveVoiceCredential", { providerId: "groq", apiKey: "test-key" });
    expect(
      await rpc(harness.server, credentials, "transcribeAudio", {
        providerId: "groq",
        modelId: "whisper-large-v3-turbo",
        language: "auto",
        mimeType: "audio/webm",
        audio: new Uint8Array([1, 2, 3]),
      }),
    ).toEqual({
      ok: true,
      value: { text: "This is a fake transcription.", providerId: "groq", modelId: "whisper-large-v3-turbo" },
    });
    expect(await rpc(harness.server, credentials, "removeVoiceCredential", { providerId: "groq" })).toMatchObject({
      ok: true,
      value: { providers: expect.arrayContaining([{ id: "groq", name: "Groq", credentialConfigured: false }]) },
    });
    expect(await rpc(harness.server, credentials, "openWorkspaceFolder", { conversationId: wispId })).toMatchObject({
      ok: false,
      error: { code: "unsupported" },
    });
    const tooLarge = await post(
      harness.server,
      "/api/v1/rpc/appendConversationMessage",
      { text: "x".repeat(3 * 1024 * 1024) },
      credentials.accessToken,
    );
    expect(tooLarge.status).toBe(413);
  });

  it("owns its data directory exclusively and keeps state across restarts", async () => {
    const first = await start();
    const credentials = await pair(first);
    const wispId = await setUpWisp(first.server, credentials);
    await expect(start({ directory: first.directory, key: first.key })).rejects.toThrow(/already using/);
    await first.server.close();

    const second = await start({ directory: first.directory, key: first.key });
    expect(second.server.serverId).toBe(first.server.serverId);
    expect((await post(second.server, "/api/v1/rpc/getConversationState", {}, credentials.accessToken)).status).toBe(
      401,
    );
    const refreshed = (
      (await post(second.server, "/api/v1/auth/refresh", { refreshToken: credentials.refreshToken })).body as {
        value: DeviceCredentials;
      }
    ).value;
    const state = await rpc<{ chats: Record<string, Chat> }>(second.server, refreshed, "getConversationState");
    expect(state.ok && Object.keys(state.value.chats)).toEqual([wispId]);
    expect(await rpc(second.server, refreshed, "getAiSettings")).toMatchObject({
      ok: true,
      value: { selection: { providerId: "openrouter" } },
    });
  });

  it("serves the administrative CLI over the owner-only socket", async () => {
    const harness = await start();
    const output: string[] = [];
    const cli = (...args: string[]) =>
      runCli([...args, "--data-dir", harness.directory, "--json"], (text) => output.push(text));
    await cli("pair");
    const { code } = JSON.parse(output.pop()!) as { code: string };
    await post(harness.server, "/api/v1/auth/pair", { code, deviceName: "From CLI" });
    await cli("devices");
    expect(JSON.parse(output.pop()!)).toEqual([expect.objectContaining({ name: "From CLI" })]);
    await cli("status");
    expect(JSON.parse(output.pop()!)).toMatchObject({ serverId: harness.server.serverId, devices: 1, web: false });
    await expect(
      runCli(["status", "--data-dir", path.join(harness.directory, "missing")], () => undefined),
    ).rejects.toThrow(/No Wisp server is running/);
  });

  it("prints pair and devices for people in a terminal, and JSON when asked", async () => {
    const harness = await start(undefined, { publicOrigin: "https://wisp.example.ts.net", webRoot: os.tmpdir() });
    const output: string[] = [];
    const cli = (...args: string[]) =>
      runCli([...args, "--data-dir", harness.directory], (text) => output.push(text), { terminal: true });
    await cli("devices");
    expect(output.pop()).toBe("No paired devices. Run `wispctl pair` to pair one.\n");
    await cli("pair");
    const text = output.pop()!;
    expect(text).toMatch(/^Pairing code: [A-Z0-9]{5}-[A-Z0-9]{5}\nValid for 10 minutes \(until .+\)\.\n\n/);
    const code = /Pairing code: (\S+)/.exec(text)![1]!;
    expect(text).toContain("Scan this with your phone to pair:");
    expect(text).toContain(`Or open https://wisp.example.ts.net/#pair=${code} on your phone or browser to pair,`);
    await post(harness.server, "/api/v1/auth/pair", { code, deviceName: "Phone" });
    await cli("devices");
    expect(output.pop()).toMatch(/^1 paired device:\n\nPhone\n {2}ID: \S+\n {2}Paired .+, last seen /);
    await cli("pair", "--no-qr");
    expect(output.pop()).not.toContain("Scan this");
    await cli("pair", "--json");
    expect(JSON.parse(output.pop()!)).toEqual({ code: expect.any(String), expiresAt: expect.any(String) });
    await cli("status");
    const statusText = output.pop()!;
    expect(statusText).toContain("Wisp server 1.2.3 (running)");
    expect(statusText).toContain(`Server ID: ${harness.server.serverId}`);
    expect(statusText).toContain(`Port: ${harness.server.port}`);
    expect(statusText).toContain("Paired devices: 1");
    expect(statusText).toContain("Working Wisps: 0");
    expect(statusText).toContain("Pending approvals: 0");
    expect(statusText).toContain("Unread conversations: 0");
    expect(statusText).toContain("Browser app: enabled");
    expect(statusText).toContain("Public origin: https://wisp.example.ts.net");
    await cli("status", "--json");
    expect(JSON.parse(output.pop()!)).toMatchObject({
      serverId: harness.server.serverId,
      version: "1.2.3",
      port: harness.server.port,
      devices: 1,
      web: true,
      publicOrigin: "https://wisp.example.ts.net",
      startedAt: expect.any(String),
      uptimeSeconds: expect.any(Number),
      workingWisps: 0,
      pendingApprovals: 0,
      unreadConversations: 0,
      activeEventStreams: 0,
      memoryRssBytes: expect.any(Number),
    });
  });

  it("serves authenticated /api/v1/summary with live operational telemetry", async () => {
    const harness = await start();
    expect((await fetch(`${harness.server.url}/api/v1/summary`)).status).toBe(401);
    expect(
      (await fetch(`${harness.server.url}/api/v1/summary`, { headers: { Authorization: "Bearer bad-token" } })).status,
    ).toBe(401);

    const credentials = await pair(harness, "Monitor");
    const wispId = await setUpWisp(harness.server, credentials);

    const readSummary = async (): Promise<ServerSummary> => {
      const response = await fetch(`${harness.server.url}/api/v1/summary`, {
        headers: { Authorization: `Bearer ${credentials.accessToken}` },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { ok: true; value: ServerSummary };
      expect(body.ok).toBe(true);
      return body.value;
    };

    const initial = await readSummary();
    expect(initial).toMatchObject({
      serverId: harness.server.serverId,
      version: "1.2.3",
      startedAt: expect.any(String),
      workingWisps: 0,
      pendingApprovals: 0,
      unreadConversations: 0,
      activeEventStreams: 0,
    });
    expect(initial.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(initial)).not.toContain("test-key");

    // Uptime follows the server clock, and active streams + unread + pending approvals update live.
    harness.advance(65_000);
    const stream = await openEvents(harness.server, credentials);
    await rpc(harness.server, credentials, "markConversationUnread", { conversationId: wispId });

    const abortApproval = new AbortController();
    const pendingApproval = harness.server.runtime.toolAuthorization
      .authorize(
        {
          conversationId: wispId,
          wispId,
          toolCallId: "tc-1",
          toolName: "linear_update_issue",
          category: "external_write",
          summary: "Update issue ENG-1",
          scope: { kind: "integration", value: "Linear" },
        },
        abortApproval.signal,
      )
      .catch(() => undefined);

    const active = await readSummary();
    expect(active).toMatchObject({
      unreadConversations: 1,
      pendingApprovals: 1,
      activeEventStreams: 1,
    });
    expect(active.uptimeSeconds).toBeGreaterThanOrEqual(initial.uptimeSeconds + 65);

    abortApproval.abort();
    await pendingApproval;
    await rpc(harness.server, credentials, "markConversationRead", { conversationId: wispId });

    // Working Wisp count rises during a turn and drops to 0 when the turn finishes.
    await rpc(harness.server, credentials, "sendMessage", { conversationId: wispId, requestId: "sum-1", text: "Hi" });
    await waitUntil(
      () => harness.server.runtime.registry.statuses()[wispId] === "working",
      "wisp to enter working status",
    );
    expect((await readSummary()).workingWisps).toBe(1);
    await stream.waitFor(
      (event) => event.type === "agentEvent" && (event.data as { type: string }).type === "assistant_message_completed",
    );
    await waitUntil(() => harness.server.runtime.registry.statuses()[wispId] !== "working", "wisp to become idle");
    expect((await readSummary()).workingWisps).toBe(0);

    // Browser session cookie also authenticates GET /api/v1/summary.
    const { code } = (await adminRequest(harness.directory, { command: "pair" })) as { code: string };
    const origin = `http://127.0.0.1:${harness.server.port}`;
    const webPair = await fetch(`${harness.server.url}/api/v1/auth/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin, "X-Wisp-Request": "1" },
      body: JSON.stringify({ code, deviceName: "Browser", mode: "web" }),
    });
    expect(webPair.status).toBe(200);
    const cookie = webPair.headers
      .getSetCookie()
      .map((entry) => entry.split(";")[0])
      .join("; ");
    const cookieSummary = await fetch(`${harness.server.url}/api/v1/summary`, { headers: { Cookie: cookie } });
    expect(cookieSummary.status).toBe(200);
    expect(((await cookieSummary.json()) as { value: ServerSummary }).value.serverId).toBe(harness.server.serverId);

    // Revoked device is rejected.
    await adminRequest(harness.directory, { command: "revoke", deviceId: credentials.deviceId });
    expect(
      (
        await fetch(`${harness.server.url}/api/v1/summary`, {
          headers: { Authorization: `Bearer ${credentials.accessToken}` },
        })
      ).status,
    ).toBe(401);
  });
});
