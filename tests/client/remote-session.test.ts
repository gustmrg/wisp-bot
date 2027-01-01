import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { StructuredLogger } from "../../backend/structured-logger.js";
import {
  FatalTransportError,
  RemoteSession,
  ServerMovedError,
  TransportError,
  type RemoteSessionPhase,
  type RemoteTransport,
} from "../../client/remote-session.js";
import { adminRequest } from "../../server/admin.js";
import { MasterKeyEncryption } from "../../server/master-key.js";
import { createWispServer, type WispServer } from "../../server/wisp-server.js";
import type { DeviceCredentials } from "../../shared/remote-protocol.js";
import { DEFAULT_WISP_APPEARANCE } from "../../shared/wisp-appearance.js";

const silent = new StructuredLogger({ info: () => undefined, warn: () => undefined });
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

async function startServer(directory: string, port: number, key: Buffer): Promise<WispServer> {
  const server = await createWispServer({
    dataDirectory: directory,
    host: "127.0.0.1",
    port,
    encryption: new MasterKeyEncryption(key),
    logger: silent,
    agentMode: "fake",
    appVersion: "1.0.0",
    allowModelNetwork: false,
  });
  cleanups.push(() => server.close());
  return server;
}

async function setup() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-session-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const key = randomBytes(32);
  // Port 0 lets the OS pick; probing for a free port first races other test files.
  const server = await startServer(directory, 0, key);
  return { directory, port: server.port, key, server };
}

function session(
  baseUrl: string,
  overrides: {
    requestPairingCode?: () => Promise<string>;
    openTransport?: () => Promise<RemoteTransport>;
    backoffMs?: () => number;
    wakeCheck?: { answerMs: number; quietMs: number };
    credentials?: DeviceCredentials;
    pairsByItself?: boolean;
  } = {},
) {
  let stored: DeviceCredentials | undefined = overrides.credentials;
  const phases: Array<[RemoteSessionPhase, string | undefined]> = [];
  const events: Array<[string, unknown]> = [];
  let resets = 0;
  const instance = new RemoteSession({
    serverName: "Test server",
    deviceName: "Test device",
    openTransport: async () =>
      overrides.openTransport
        ? overrides.openTransport()
        : {
            baseUrl,
            closed: new Promise(() => undefined),
            close: () => undefined,
            ...(overrides.requestPairingCode ? { requestPairingCode: overrides.requestPairingCode } : {}),
          },
    credentials: {
      load: () => stored,
      save: async (credentials) => {
        stored = credentials;
      },
    },
    onStatus: (phase, message) => phases.push([phase, message]),
    onEvent: (type, payload) => events.push([type, payload]),
    onReset: () => resets++,
    backoffMs: overrides.backoffMs ?? (() => 50),
    ...(overrides.wakeCheck ? { wakeCheck: overrides.wakeCheck } : {}),
    ...(overrides.pairsByItself ? { pairsByItself: true } : {}),
  });
  cleanups.push(() => instance.stop());
  return {
    instance,
    phases,
    events,
    resets: () => resets,
    credentials: () => stored,
    phase: () => phases.at(-1)?.[0],
  };
}

async function waitUntil(probe: () => unknown, what: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const pairCode = async (directory: string) =>
  ((await adminRequest(directory, { command: "pair" })) as { code: string }).code;

describe("RemoteSession", () => {
  it("waits for a pairing code, then connects and reloads once", async () => {
    const { server, directory } = await setup();
    const client = session(server.url);
    client.instance.start(undefined, false);
    await waitUntil(() => client.phase() === "pairing_required", "pairing to be required");
    expect(await client.instance.call("getConversationState", {})).toMatchObject({
      ok: false,
      error: { code: "unavailable", retryable: true },
    });
    client.instance.start(await pairCode(directory));
    await waitUntil(() => client.phase() === "connected", "the connection");
    expect(client.resets()).toBe(1);
    expect(client.credentials()?.serverId).toBe(server.serverId);
    expect(await client.instance.call("getConversationState", {})).toMatchObject({ ok: true });
  });

  it("pairs over the transport when the user asks, and streams events", async () => {
    const { server, directory } = await setup();
    const client = session(server.url, { requestPairingCode: () => pairCode(directory) });
    client.instance.start();
    await waitUntil(() => client.phase() === "connected", "the connection");
    await client.instance.call("saveAiSettings", {
      selection: { providerId: "openrouter", modelId: "openai/gpt-oss-120b" },
      apiKey: "test-key",
    });
    const init = (await client.instance.call("initializeConversations", {})) as {
      ok: true;
      value: { chats: Record<string, unknown> };
    };
    const wispId = Object.keys(init.value.chats)[0]!;
    await client.instance.call("sendMessage", { conversationId: wispId, requestId: "r1", text: "Hi" });
    await waitUntil(
      () =>
        client.events.some(
          ([type, payload]) =>
            type === "agentEvent" && (payload as { type: string }).type === "assistant_message_completed",
        ),
      "the reply",
    );
    expect(client.events.some(([type]) => type === "conversationChanged")).toBe(true);
  });

  it("stops at once while the server does not answer", async () => {
    let requests = 0;
    // A link that accepts requests and never answers them, like a dying tunnel.
    const silentFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        requests++;
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    const client = session("http://127.0.0.1:9", {
      openTransport: async () => ({
        baseUrl: "http://127.0.0.1:9",
        fetch: silentFetch,
        closed: new Promise(() => undefined),
        close: () => undefined,
      }),
    });
    client.instance.start("ABCDE-FGHJK");
    await waitUntil(() => requests > 0, "the pairing request");
    const started = Date.now();
    await client.instance.stop();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("reconnects after the server restarts and asks for a reload", async () => {
    const { server, directory, port, key } = await setup();
    const client = session(server.url, { requestPairingCode: () => pairCode(directory) });
    client.instance.start();
    await waitUntil(() => client.phase() === "connected", "the connection");
    await server.close();
    await waitUntil(() => client.phase() === "reconnecting", "the drop to be noticed");
    expect(await client.instance.call("getConversationState", {})).toMatchObject({
      ok: false,
      error: { code: "unavailable" },
    });
    await startServer(directory, port, key);
    await waitUntil(() => client.phase() === "connected" && client.resets() === 2, "the reconnect and resync");
    expect(await client.instance.call("getConversationState", {})).toMatchObject({ ok: true });
  });

  it("replays what a dropped stream missed without a reload, even before its first event", async () => {
    const { server, directory } = await setup();
    const streams: AbortController[] = [];
    const cursors: Array<string | undefined> = [];
    let holdStream = Promise.resolve();
    const droppable: typeof fetch = async (input, init) => {
      if (!String(input).endsWith("/events")) return fetch(input, init);
      await holdStream;
      const controller = new AbortController();
      streams.push(controller);
      init?.signal?.addEventListener("abort", () => controller.abort(), { once: true });
      cursors.push(new Headers(init?.headers).get("Last-Event-ID") ?? undefined);
      return fetch(input, { ...init, signal: controller.signal });
    };
    const client = session("", {
      openTransport: async () => ({
        baseUrl: server.url,
        fetch: droppable,
        closed: new Promise(() => undefined),
        close: () => undefined,
        requestPairingCode: () => pairCode(directory),
      }),
    });
    const other = session(server.url, { requestPairingCode: () => pairCode(directory) });
    other.instance.start();
    await waitUntil(() => other.phase() === "connected", "the other device");
    client.instance.start();
    await waitUntil(() => client.phase() === "connected", "the connection");
    expect(client.resets()).toBe(1);
    // The cursor comes down the stream just after it opens.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(client.events).toEqual([]);

    let release = (): void => undefined;
    holdStream = new Promise((resolve) => {
      release = resolve;
    });
    streams[0]?.abort();
    await waitUntil(() => client.phase() === "reconnecting", "the drop to be noticed");
    await other.instance.call("saveAiSettings", {
      selection: { providerId: "openrouter", modelId: "openai/gpt-oss-120b" },
      apiKey: "test-key",
    });
    const init = (await other.instance.call("initializeConversations", {})) as {
      ok: true;
      value: { chats: Record<string, unknown> };
    };
    const wispId = Object.keys(init.value.chats)[0]!;
    await other.instance.call("updateWisp", { wispId, changes: { role: "Updated" } });
    release();

    await waitUntil(() => client.events.some(([type]) => type === "wispsChanged"), "the missed event");
    expect(client.phase()).toBe("connected");
    expect(client.resets()).toBe(1);
    expect(cursors[0]).toBeUndefined();
    expect(cursors[1]).toMatch(/:\d+$/);
  });

  it("stops at pairing after the device is revoked, without pairing again by itself", async () => {
    const { server, directory } = await setup();
    let codes = 0;
    const client = session(server.url, {
      requestPairingCode: () => {
        codes++;
        return pairCode(directory);
      },
    });
    client.instance.start();
    await waitUntil(() => client.phase() === "connected", "the connection");
    await adminRequest(directory, { command: "revoke", deviceId: client.credentials()!.deviceId });
    await waitUntil(() => client.phase() === "pairing_required", "pairing to be required");
    expect(client.credentials()).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(codes).toBe(1);
    client.instance.start();
    await waitUntil(() => client.phase() === "connected", "pairing again on request");
    expect(codes).toBe(2);
  });

  it("pairs again by itself when its own server turns away the session it kept, such as an expired one", async () => {
    const { server, directory } = await setup();
    let codes = 0;
    const requestPairingCode = () => {
      codes++;
      return pairCode(directory);
    };
    const first = session(server.url, { requestPairingCode });
    first.instance.start();
    await waitUntil(() => first.phase() === "connected", "the first connection");
    const kept = first.credentials()!;
    await first.instance.stop();
    // While the app was closed, the server stopped accepting the device's session.
    await adminRequest(directory, { command: "revoke", deviceId: kept.deviceId });

    const reopened = session(server.url, { requestPairingCode, credentials: kept, pairsByItself: true });
    reopened.instance.start();

    await waitUntil(() => reopened.phase() === "connected", "pairing again by itself");
    expect(codes).toBe(2);
    expect(reopened.credentials()?.deviceId).not.toBe(kept.deviceId);
    expect(reopened.phases.map(([phase]) => phase)).not.toContain("pairing_required");
  });

  it("stops at pairing when a code it got by itself is turned away, instead of asking again", async () => {
    const { server } = await setup();
    let codes = 0;
    const client = session(server.url, {
      requestPairingCode: async () => {
        codes++;
        return "WRONG-CODE";
      },
      pairsByItself: true,
    });
    client.instance.start();
    await waitUntil(() => client.phase() === "pairing_required", "pairing to be required");
    expect(codes).toBe(1);
  });

  it("refuses a server whose identity differs from the one it paired with", async () => {
    const { server, directory } = await setup();
    // Pairing records the real server ID; the impostor then reports another one.
    const impostor: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (!String(input).endsWith("/api/v1/server")) return response;
      const body = (await response.json()) as { value: { serverId: string } };
      body.value.serverId = "another-server";
      return new Response(JSON.stringify(body), { status: response.status, headers: response.headers });
    };
    const client = session("", {
      openTransport: async () => ({
        baseUrl: server.url,
        fetch: impostor,
        closed: new Promise(() => undefined),
        close: () => undefined,
      }),
    });
    client.instance.start(await pairCode(directory));
    await waitUntil(() => client.phase() === "error", "the mismatch");
    expect(client.phases.at(-1)?.[1]).toMatch(/not the server this device paired with/);
    expect(await client.instance.call("getConversationState", {})).toMatchObject({ ok: false });
  });

  it.each([
    [2, /older Wisp server \(1\.0\.0\).*Update the server/],
    [99, /newer Wisp server \(1\.0\.0\).*Update this app/],
  ])("refuses a server that speaks protocol %i", async (protocolVersion, message) => {
    const { server, directory } = await setup();
    const other: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (!String(input).endsWith("/api/v1/server")) return response;
      const body = (await response.json()) as { value: { protocolVersion: number } };
      body.value.protocolVersion = protocolVersion;
      return new Response(JSON.stringify(body), { status: response.status, headers: response.headers });
    };
    const client = session("", {
      openTransport: async () => ({
        baseUrl: server.url,
        fetch: other,
        closed: new Promise(() => undefined),
        close: () => undefined,
      }),
    });
    client.instance.start(await pairCode(directory));
    await waitUntil(() => client.phase() === "error", "the protocol mismatch");
    expect(client.phases.at(-1)?.[1]).toMatch(message);
    expect(client.phases.some(([phase]) => phase === "connected")).toBe(false);
  });

  it("stops cleanly when stopped while its transport is still opening", async () => {
    const { server } = await setup();
    let close = 0;
    let release!: () => void;
    const opening = new Promise<void>((resolve) => {
      release = resolve;
    });
    const client = session("", {
      openTransport: async () => {
        await opening;
        return { baseUrl: server.url, closed: new Promise(() => undefined), close: () => close++ };
      },
    });
    client.instance.start();
    const stopped = client.instance.stop();
    release();
    await stopped;
    expect(close).toBe(1);
    expect(client.phase()).not.toBe("connected");
  });

  it("reopens the transport at once where the server moved, pairing with the code it already got", async () => {
    const { directory, port } = await setup();
    const code = await pairCode(directory);
    let opened = 0;
    const client = session("", {
      openTransport: async () => {
        opened++;
        return opened === 1
          ? {
              baseUrl: "http://127.0.0.1:9",
              closed: new Promise(() => undefined),
              close: () => undefined,
              requestPairingCode: async () => {
                throw new ServerMovedError("The Wisp server listens on another port.", code);
              },
            }
          : {
              baseUrl: `http://127.0.0.1:${port}`,
              closed: new Promise(() => undefined),
              close: () => undefined,
              requestPairingCode: async () => {
                throw new Error("The code from before is used.");
              },
            };
      },
    });
    client.instance.start(undefined, true);
    await waitUntil(() => client.phase() === "connected", "the connection");
    expect(opened).toBe(2);
    // Moving is not a failed attempt.
    expect(client.phases).toEqual([["connected", undefined]]);
  });

  it("keeps its pairing when something other than a Wisp server answers, even with 401", async () => {
    const other = createHttpServer((_request, response) => {
      response.writeHead(401, { "Content-Type": "text/html" });
      response.end("<h1>Sign in</h1>");
    });
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => other.close(() => resolve())));
    let stored: DeviceCredentials | undefined = {
      deviceId: "d",
      serverId: "s",
      accessToken: "a",
      accessExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      refreshToken: "r",
    };
    const explained: unknown[] = [];
    const phases: RemoteSessionPhase[] = [];
    const paired = new RemoteSession({
      serverName: "Test server",
      deviceName: "Test device",
      openTransport: async () => ({
        baseUrl: `http://127.0.0.1:${(other.address() as AddressInfo).port}`,
        closed: new Promise(() => undefined),
        close: () => undefined,
        explainFailure: (error) => {
          explained.push(error);
          return new FatalTransportError("Another service answers on port 8787.", "wrong_port");
        },
      }),
      credentials: {
        load: () => stored,
        save: async (credentials) => {
          stored = credentials as DeviceCredentials | undefined;
        },
      },
      onStatus: (phase) => phases.push(phase),
      onEvent: () => undefined,
      onReset: () => undefined,
      backoffMs: () => 50,
    });
    cleanups.push(() => paired.stop());
    paired.start();
    await waitUntil(() => phases.includes("error"), "the error");
    expect(explained).toEqual([expect.objectContaining({ code: "not_wisp" })]);
    expect(phases).not.toContain("pairing_required");
    expect(stored).toBeDefined();
  });

  it("reports transport failures that retrying cannot fix and retries on request", async () => {
    let attempts = 0;
    const client = session("", {
      openTransport: async () => {
        attempts++;
        throw new FatalTransportError("Verify the host key first.");
      },
    });
    client.instance.start();
    await waitUntil(() => client.phase() === "error", "the error");
    expect(client.phases.at(-1)).toEqual(["error", "Verify the host key first."]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(attempts).toBe(1);
    client.instance.start();
    await waitUntil(() => attempts === 2, "the retry");
  });

  it("shows the transport's own reason when the server cannot be reached", async () => {
    const port = await freePort();
    // A paired device goes on to reach the server, which nothing answers for.
    let stored: DeviceCredentials | undefined = {
      deviceId: "d",
      serverId: "s",
      accessToken: "a",
      accessExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      refreshToken: "r",
    };
    const phases: Array<[RemoteSessionPhase, string | undefined]> = [];
    const failures: unknown[] = [];
    const retries: number[] = [];
    const paired = new RemoteSession({
      serverName: "Test server",
      deviceName: "Test device",
      openTransport: async () => ({
        baseUrl: `http://127.0.0.1:${port}`,
        closed: new Promise(() => undefined),
        close: () => undefined,
        explainFailure: () => new TransportError("Nothing answers on port 8787.", "not_running", "connect failed"),
      }),
      credentials: {
        load: () => stored,
        save: async (credentials) => {
          stored = credentials as DeviceCredentials | undefined;
        },
      },
      onStatus: (phase, message, failure) => {
        phases.push([phase, message]);
        failures.push(failure);
      },
      onRetry: (attempt) => retries.push(attempt),
      onEvent: () => undefined,
      onReset: () => undefined,
      backoffMs: () => 50,
    });
    cleanups.push(() => paired.stop());
    paired.start(undefined, false);
    await waitUntil(() => phases.length > 0, "a status");
    expect(phases.at(-1)).toEqual(["connecting", "Nothing answers on port 8787."]);
    // The kind of failure and the transport's own output reach the app, and the session says when it retries.
    expect(failures.at(-1)).toEqual({ failure: "not_running", details: "connect failed" });
    await waitUntil(() => retries.length > 1, "a second retry");
    expect(retries.slice(0, 2)).toEqual([1, 2]);
  });
});

/**
 * Transports to a real server whose link can fail the ways sleep and network
 * changes make it fail: refusing everything (`offline`), a tunnel that no
 * longer carries anything (`kill`), or an event stream that stays open while
 * nothing arrives (`freeze`).
 */
function flakyLink(baseUrl: string, directory: string) {
  const link = { offline: false, opened: 0, closed: 0, streams: 0 };
  type Stream = { controller: AbortController; frozen: boolean };
  let current = { dead: false, streams: [] as Stream[] };
  const openTransport = async (): Promise<RemoteTransport> => {
    link.opened++;
    const transport = { dead: false, streams: [] as Stream[] };
    current = transport;
    const linkFetch: typeof fetch = async (input, init) => {
      if (link.offline) throw new TypeError("fetch failed");
      if (transport.dead) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        });
      }
      if (!String(input).endsWith("/events")) return fetch(input, init);
      link.streams++;
      const stream: Stream = { controller: new AbortController(), frozen: false };
      transport.streams.push(stream);
      init?.signal?.addEventListener("abort", () => stream.controller.abort(), { once: true });
      const response = await fetch(input, { ...init, signal: stream.controller.signal });
      const reader = response.body!.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) return controller.close();
            if (!stream.frozen) return controller.enqueue(value);
          }
        },
        cancel: (reason) => reader.cancel(reason),
      });
      return new Response(body, { status: response.status, headers: response.headers });
    };
    return {
      baseUrl,
      fetch: linkFetch,
      closed: new Promise(() => undefined),
      close: () => {
        link.closed++;
      },
      requestPairingCode: () => pairCode(directory),
    };
  };
  const freeze = (): void => {
    for (const stream of current.streams) stream.frozen = true;
  };
  return {
    link,
    openTransport,
    freeze,
    kill: () => {
      current.dead = true;
      freeze();
    },
    drop: () => {
      for (const stream of current.streams) stream.controller.abort();
    },
  };
}

const wispChanges = (client: ReturnType<typeof session>): number =>
  client.events.filter(([type]) => type === "wispsChanged").length;

const updateWispRole = (client: ReturnType<typeof session>, wispId: string, role: string) =>
  client.instance.call("updateWisp", { wispId, changes: { role } });

describe("RemoteSession after the device wakes", () => {
  it("retries at once instead of waiting out the delay", async () => {
    const { server, directory } = await setup();
    const { link, openTransport, drop } = flakyLink(server.url, directory);
    let delay = 50;
    const client = session("", { openTransport, backoffMs: () => delay });
    client.instance.start();
    await waitUntil(() => client.phase() === "connected", "the connection");

    // The network goes away while the device sleeps; the next retry is far off.
    delay = 600_000;
    link.offline = true;
    drop();
    await waitUntil(() => client.phase() === "reconnecting", "the drop to be noticed");
    link.offline = false;
    client.instance.check();

    await waitUntil(() => client.phase() === "connected", "the reconnect");
    expect(client.resets()).toBe(1);
  });

  it("leaves a live stream alone, and reopens a silent one from its cursor without a reload", async () => {
    const { server, directory } = await setup();
    const { link, openTransport, freeze } = flakyLink(server.url, directory);
    const client = session("", { openTransport, wakeCheck: { answerMs: 2_000, quietMs: 500 } });
    const other = session(server.url, { requestPairingCode: () => pairCode(directory) });
    other.instance.start();
    await waitUntil(() => other.phase() === "connected", "the other device");
    await other.instance.call("saveAiSettings", {
      selection: { providerId: "openrouter", modelId: "openai/gpt-oss-120b" },
      apiKey: "test-key",
    });
    const init = (await other.instance.call("initializeConversations", {})) as {
      ok: true;
      value: { chats: Record<string, unknown> };
    };
    const wispId = Object.keys(init.value.chats)[0]!;
    client.instance.start();
    await waitUntil(() => client.phase() === "connected", "the connection");

    // An event arrives while it checks: the stream is alive and stays.
    client.instance.check();
    await updateWispRole(other, wispId, "First");
    await waitUntil(() => wispChanges(client) === 1, "the event");
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(link.streams).toBe(1);

    // The stream looks open, but nothing reaches this device anymore.
    freeze();
    await updateWispRole(other, wispId, "Second");
    client.instance.check();
    await waitUntil(() => wispChanges(client) === 2, "the missed event");
    expect(link.streams).toBe(2);
    // The server answered, so the transport stays; the cursor replays what was missed.
    expect(link.closed).toBe(0);
    expect(client.phase()).toBe("connected");
    expect(client.resets()).toBe(1);
  });

  it("replaces a transport the server no longer answers through", async () => {
    const { server, directory } = await setup();
    const { link, openTransport, kill } = flakyLink(server.url, directory);
    const client = session("", { openTransport, wakeCheck: { answerMs: 200, quietMs: 60_000 } });
    client.instance.start();
    await waitUntil(() => client.phase() === "connected", "the connection");

    kill();
    client.instance.check();

    await waitUntil(() => link.opened === 2 && client.phase() === "connected", "a new transport");
    expect(link.closed).toBe(1);
    expect(client.resets()).toBe(1);
  });
});
