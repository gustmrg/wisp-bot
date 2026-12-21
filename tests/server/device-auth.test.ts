import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { StructuredLogger } from "../../backend/structured-logger.js";
import { DeviceAuth } from "../../server/device-auth.js";
import { HttpError } from "../../server/errors.js";
import { EventHub } from "../../server/event-hub.js";
import { createHttpApi, MAX_WORKSPACE_UPLOAD_BYTES } from "../../server/http-api.js";
import { readJsonBody } from "../../server/http-util.js";
import { ServerStore } from "../../server/server-store.js";
import { serveWeb } from "../../server/web-assets.js";
import { WORKSPACE_UPLOAD_PATH } from "../../shared/remote-protocol.js";

const silent = new StructuredLogger({ info: () => undefined, warn: () => undefined });
const stores: ServerStore[] = [];
const directories: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const store of stores.splice(0)) store.close();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function setup() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-auth-"));
  directories.push(directory);
  let now = Date.parse("2026-10-05T12:00:00.000Z");
  const store = new ServerStore(directory);
  stores.push(store);
  return {
    directory,
    store,
    clock: () => now,
    auth: new DeviceAuth(store, () => now),
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function status(operation: () => unknown): number | undefined {
  try {
    operation();
  } catch (error) {
    if (error instanceof HttpError) return error.status;
    throw error;
  }
  return undefined;
}

describe("ServerStore", () => {
  it("upgrades a version 1 database, keeping its identity and devices", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-store-"));
    directories.push(directory);
    const v1 = new DatabaseSync(path.join(directory, "server.sqlite"));
    v1.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT,
        refresh_hash TEXT NOT NULL UNIQUE, refresh_expires_at INTEGER NOT NULL, previous_refresh_hash TEXT,
        rotated_at INTEGER) STRICT;
      CREATE TABLE pairing_codes (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT;
      INSERT INTO meta VALUES ('schemaVersion', '1'), ('serverId', 'kept-server');
      INSERT INTO devices VALUES ('laptop', 'Laptop', '2026-10-01T00:00:00.000Z', NULL, 'hash', 9999999999999, NULL, NULL);
    `);
    v1.close();
    const store = new ServerStore(directory);
    stores.push(store);
    expect(store.serverId).toBe("kept-server");
    expect(store.getMeta("schemaVersion")).toBe("3");
    expect(new DeviceAuth(store).devices()).toEqual([expect.objectContaining({ id: "laptop", local: false })]);
    expect(store.database.prepare("SELECT transport FROM devices WHERE id = 'laptop'").get()).toEqual({
      transport: "bearer",
    });
    expect(
      store.database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'devices_previous_refresh_hash'")
        .get(),
    ).toEqual({ name: "devices_previous_refresh_hash" });
    const backup = new DatabaseSync(path.join(directory, "server.sqlite.v1.backup"));
    expect(backup.prepare("SELECT value FROM meta WHERE key = 'schemaVersion'").get()?.value).toBe("1");
    backup.close();
  });

  it("upgrades a version 2 database to version 3 with transport column and previous_refresh_hash index", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-store-"));
    directories.push(directory);
    const v2 = new DatabaseSync(path.join(directory, "server.sqlite"));
    v2.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT,
        refresh_hash TEXT NOT NULL UNIQUE, refresh_expires_at INTEGER NOT NULL, previous_refresh_hash TEXT,
        rotated_at INTEGER, local INTEGER NOT NULL DEFAULT 0) STRICT;
      CREATE TABLE pairing_codes (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, local INTEGER NOT NULL DEFAULT 0) STRICT;
      INSERT INTO meta VALUES ('schemaVersion', '2'), ('serverId', 'v2-server');
      INSERT INTO devices VALUES ('phone', 'Phone', '2026-10-01T00:00:00.000Z', NULL, 'hash', 9999999999999, NULL, NULL, 0);
    `);
    v2.close();
    const store = new ServerStore(directory);
    stores.push(store);
    expect(store.serverId).toBe("v2-server");
    expect(store.getMeta("schemaVersion")).toBe("3");
    expect(store.database.prepare("SELECT transport FROM devices WHERE id = 'phone'").get()).toEqual({
      transport: "bearer",
    });
    expect(
      store.database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'devices_previous_refresh_hash'")
        .get(),
    ).toEqual({ name: "devices_previous_refresh_hash" });
  });

  it("refuses a database from a newer server and leaves it in place", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-store-"));
    directories.push(directory);
    const newer = new DatabaseSync(path.join(directory, "server.sqlite"));
    newer.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      INSERT INTO meta VALUES ('schemaVersion', '99'), ('serverId', 'newer-server');
    `);
    newer.close();

    expect(() => new ServerStore(directory)).toThrow("written by a newer Wisp server");
    const reopened = new DatabaseSync(path.join(directory, "server.sqlite"));
    expect(reopened.prepare("SELECT value FROM meta WHERE key = 'schemaVersion'").get()?.value).toBe("99");
    reopened.close();
  });
});

describe("DeviceAuth", () => {
  it("pairs once per code, accepting the code without its dash or case", async () => {
    const { auth, store } = await setup();
    const { code } = auth.createPairingCode();
    expect(code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    const credentials = auth.pair(code.replace("-", "").toLowerCase(), "Laptop");
    expect(credentials.serverId).toBe(store.serverId);
    expect(auth.authenticate(credentials.accessToken)).toBe(credentials.deviceId);
    expect(status(() => auth.pair(code, "Again"))).toBe(401);
    expect(auth.devices()).toEqual([expect.objectContaining({ id: credentials.deviceId, name: "Laptop" })]);
  });

  it("expires pairing codes and access tokens", async () => {
    const { auth, advance } = await setup();
    const expired = auth.createPairingCode().code;
    advance(10 * 60_000);
    expect(status(() => auth.pair(expired, "Late"))).toBe(401);
    const credentials = auth.pair(auth.createPairingCode().code, "Laptop");
    advance(15 * 60_000);
    expect(status(() => auth.authenticate(credentials.accessToken))).toBe(401);
    expect(auth.authenticate(auth.refresh(credentials.refreshToken).accessToken)).toBe(credentials.deviceId);
  });

  it("rate-limits failed pairing attempts", async () => {
    const { auth, advance } = await setup();
    for (let attempt = 0; attempt < 10; attempt++) expect(status(() => auth.pair("WRONG-CODES", "x"))).toBe(401);
    const { code } = auth.createPairingCode();
    expect(status(() => auth.pair(code, "Blocked"))).toBe(429);
    advance(60_001);
    expect(auth.pair(code, "Allowed").deviceId).toBeTruthy();
  });

  it("rotates refresh tokens and lets a lost response be retried briefly", async () => {
    const { auth, advance } = await setup();
    const first = auth.pair(auth.createPairingCode().code, "Phone");
    const second = auth.refresh(first.refreshToken);
    expect(second.refreshToken).not.toBe(first.refreshToken);
    // The response carrying `second` was lost; the client retries with the old token.
    const retried = auth.refresh(first.refreshToken);
    expect(auth.authenticate(retried.accessToken)).toBe(first.deviceId);
    advance(60_001);
    expect(status(() => auth.refresh(first.refreshToken))).toBe(401);
    expect(auth.refresh(retried.refreshToken).deviceId).toBe(first.deviceId);
  });

  it("keeps devices across restarts but requires a refresh for access", async () => {
    const { auth, clock, directory, store } = await setup();
    const credentials = auth.pair(auth.createPairingCode().code, "Desktop");
    store.close();
    stores.splice(stores.indexOf(store), 1);
    const reopened = new ServerStore(directory);
    stores.push(reopened);
    expect(reopened.serverId).toBe(store.serverId);
    const restarted = new DeviceAuth(reopened, clock);
    expect(status(() => restarted.authenticate(credentials.accessToken))).toBe(401);
    expect(restarted.refresh(credentials.refreshToken).deviceId).toBe(credentials.deviceId);
  });

  it("marks only the device paired with the desktop app's code as local", async () => {
    const { auth } = await setup();
    auth.registerLocalPairingCode("LOCALCODEFROMTHEAPPXYZ234");
    const local = auth.pair("LOCALCODEFROMTHEAPPXYZ234", "This computer");
    const remote = auth.pair(auth.createPairingCode().code, "Phone");
    expect(auth.isLocal(local.deviceId)).toBe(true);
    expect(auth.isLocal(remote.deviceId)).toBe(false);
    expect(status(() => auth.pair("LOCALCODEFROMTHEAPPXYZ234", "Again"))).toBe(401);
  });

  it("revokes a device's tokens and notifies listeners", async () => {
    const { auth } = await setup();
    const credentials = auth.pair(auth.createPairingCode().code, "Tablet");
    const revoked: string[] = [];
    auth.onRevoke((id) => revoked.push(id));
    expect(auth.revoke(credentials.deviceId)).toBe(true);
    expect(revoked).toEqual([credentials.deviceId]);
    expect(status(() => auth.authenticate(credentials.accessToken))).toBe(401);
    expect(status(() => auth.refresh(credentials.refreshToken))).toBe(401);
    expect(auth.revoke(credentials.deviceId)).toBe(false);
    expect(auth.devices()).toEqual([]);
  });

  it("isolates web and bearer tokens across authenticate and refresh", async () => {
    const { auth } = await setup();
    const bearer = auth.pair(auth.createPairingCode().code, "Desktop", "bearer");
    const web = auth.pair(auth.createPairingCode().code, "Browser", "web");

    expect(auth.authenticate(bearer.accessToken, "bearer")).toBe(bearer.deviceId);
    expect(status(() => auth.authenticate(bearer.accessToken, "web"))).toBe(401);
    expect(auth.authenticate(web.accessToken, "web")).toBe(web.deviceId);
    expect(status(() => auth.authenticate(web.accessToken, "bearer"))).toBe(401);

    expect(status(() => auth.refresh(bearer.refreshToken, "web"))).toBe(401);
    expect(status(() => auth.refresh(web.refreshToken, "bearer"))).toBe(401);

    const refreshedWeb = auth.refresh(web.refreshToken, "web");
    expect(auth.authenticate(refreshedWeb.accessToken, "web")).toBe(web.deviceId);
    expect(status(() => auth.authenticate(refreshedWeb.accessToken, "bearer"))).toBe(401);

    const refreshedBearer = auth.refresh(bearer.refreshToken, "bearer");
    expect(auth.authenticate(refreshedBearer.accessToken, "bearer")).toBe(bearer.deviceId);
    expect(status(() => auth.authenticate(refreshedBearer.accessToken, "web"))).toBe(401);
  });

  it("rate-limits failed refresh attempts within a 60 second window", async () => {
    const { auth, advance } = await setup();
    const credentials = auth.pair(auth.createPairingCode().code, "Laptop");
    for (let attempt = 0; attempt < 20; attempt++) {
      expect(status(() => auth.refresh(`invalid-token-${attempt}`))).toBe(401);
    }
    expect(status(() => auth.refresh(credentials.refreshToken))).toBe(429);
    advance(60_001);
    expect(auth.refresh(credentials.refreshToken).deviceId).toBe(credentials.deviceId);
  });
});

interface RawReply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function sendRaw(
  port: number,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<RawReply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

describe("HTTP security hardening", () => {
  it("enforces body read timeouts and destroys stalled streams in readJsonBody", async () => {
    const stream = new PassThrough();
    const fakeRequest = Object.assign(stream, { headers: {} }) as unknown as IncomingMessage;
    stream.write('{"partial":');
    await expect(readJsonBody(fakeRequest, 1024, 30)).rejects.toMatchObject({
      status: 408,
      code: "invalid_request",
      retryable: true,
    });
    expect(stream.destroyed).toBe(true);
  });

  it("serves SVG assets with sandbox CSP and X-Frame-Options, and handles vanished files safely", async () => {
    const webRoot = await mkdtemp(path.join(os.tmpdir(), "wisp-web-assets-"));
    directories.push(webRoot);
    await writeFile(path.join(webRoot, "index.html"), "<!doctype html><title>Wisp</title>");
    await writeFile(path.join(webRoot, "favicon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'></svg>");

    const server = createServer((req, res) => {
      void serveWeb(req, res, webRoot, req.url ?? "/", req.method === "HEAD").catch((error: unknown) => {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        res.writeHead(error instanceof HttpError ? error.status : 500);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const { port } = server.address() as AddressInfo;

    const svg = await sendRaw(port, { path: "/favicon.svg" });
    expect(svg.status).toBe(200);
    expect(svg.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
    expect(svg.headers["x-frame-options"]).toBe("DENY");

    const html = await sendRaw(port, { path: "/" });
    expect(html.status).toBe(200);
    expect(html.headers["x-frame-options"]).toBe("DENY");

    // Removing index.html causes a clean 404 without crashing the server with an unhandled stream error.
    await rm(path.join(webRoot, "index.html"));
    const missing = await sendRaw(port, { path: "/missing-route" });
    expect(missing.status).toBe(404);
  });

  it("enforces transport separation, security headers, scoped cookie clearing, upload cap, and hard SSE revocation", async () => {
    const { auth, store } = await setup();
    const webRoot = await mkdtemp(path.join(os.tmpdir(), "wisp-http-api-web-"));
    directories.push(webRoot);
    await mkdir(webRoot, { recursive: true });
    await writeFile(path.join(webRoot, "index.html"), "<!doctype html><title>Wisp</title>");
    await writeFile(path.join(webRoot, "favicon.svg"), "<svg></svg>");

    const hub = new EventHub();
    let uploadCalls = 0;
    const publicOrigin = "https://wisp.example.ts.net";
    const api = createHttpApi({
      auth,
      hub,
      operations: new Map(),
      serverId: store.serverId,
      version: "1.0.0",
      allowedHostNames: new Set(["127.0.0.1", "localhost", "wisp.example.ts.net"]),
      allowedOrigins: new Set([publicOrigin]),
      publicOrigin,
      webRoot,
      uploadWorkspaceFile: async () => {
        uploadCalls++;
        return { name: "ok.txt", path: "inbox/ok.txt", size: 1 };
      },
      logger: silent,
    });
    const server = createServer((req, res) => api.handle(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => {
      api.closeStreams();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const { port } = server.address() as AddressInfo;
    const loopbackOrigin = `http://127.0.0.1:${port}`;

    // HSTS is sent for HTTPS publicOrigin API and web responses, never for plain HTTP loopback.
    const httpHealth = await sendRaw(port, { path: "/health" });
    expect(httpHealth.status).toBe(200);
    expect(httpHealth.headers["x-frame-options"]).toBe("DENY");
    expect(httpHealth.headers["strict-transport-security"]).toBeUndefined();

    const httpsHealth = await sendRaw(port, { path: "/health", headers: { Host: "wisp.example.ts.net" } });
    expect(httpsHealth.status).toBe(200);
    expect(httpsHealth.headers["strict-transport-security"]).toBe("max-age=31536000; includeSubDomains");

    const httpsSvg = await sendRaw(port, { path: "/favicon.svg", headers: { Host: "wisp.example.ts.net" } });
    expect(httpsSvg.status).toBe(200);
    expect(httpsSvg.headers["strict-transport-security"]).toBe("max-age=31536000; includeSubDomains");
    expect(httpsSvg.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
    expect(httpsSvg.headers["x-frame-options"]).toBe("DENY");

    // Pair one bearer device and one web device, and verify cross-transport rejection.
    const bearerPair = await sendRaw(port, {
      method: "POST",
      path: "/api/v1/auth/pair",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: auth.createPairingCode().code, deviceName: "Desktop" }),
    });
    expect(bearerPair.status).toBe(200);
    const bearerCreds = (
      JSON.parse(bearerPair.body) as { value: { deviceId: string; accessToken: string; refreshToken: string } }
    ).value;

    const webPair = await sendRaw(port, {
      method: "POST",
      path: "/api/v1/auth/pair",
      headers: {
        "Content-Type": "application/json",
        Origin: loopbackOrigin,
        "X-Wisp-Request": "1",
      },
      body: JSON.stringify({ code: auth.createPairingCode().code, deviceName: "Browser", mode: "web" }),
    });
    expect(webPair.status).toBe(200);
    const webCookies = (webPair.headers["set-cookie"] as string[]) ?? [];
    const cookieMap = new Map(webCookies.map((c) => c.split(";")[0]!.split("=") as [string, string]));
    const webAccess = cookieMap.get("wisp_access")!;
    const webRefresh = cookieMap.get("wisp_refresh")!;
    const webJar = `wisp_access=${webAccess}; wisp_refresh=${webRefresh}`;

    // Web tokens are refused on Bearer endpoints; bearer tokens are refused on cookie endpoints.
    expect(
      (await sendRaw(port, { path: "/api/v1/server", headers: { Authorization: `Bearer ${webAccess}` } })).status,
    ).toBe(401);
    expect(
      (
        await sendRaw(port, {
          method: "POST",
          path: "/api/v1/auth/refresh",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ refreshToken: webRefresh }),
        })
      ).status,
    ).toBe(401);
    expect(
      (await sendRaw(port, { path: "/api/v1/server", headers: { Cookie: `wisp_access=${bearerCreds.accessToken}` } }))
        .status,
    ).toBe(401);
    expect(
      (
        await sendRaw(port, {
          method: "POST",
          path: "/api/v1/auth/refresh",
          headers: {
            "Content-Type": "application/json",
            Origin: loopbackOrigin,
            "X-Wisp-Request": "1",
            Cookie: `wisp_refresh=${bearerCreds.refreshToken}`,
          },
          body: "{}",
        })
      ).status,
    ).toBe(401);

    // /auth/refresh cookie branch preserves cookies on non-401 (403 CSRF, 429 rate-limited) and clears on 401.
    const csrfRefresh = await sendRaw(port, {
      method: "POST",
      path: "/api/v1/auth/refresh",
      headers: { "Content-Type": "application/json", Cookie: webJar },
      body: "{}",
    });
    expect(csrfRefresh.status).toBe(403);
    expect(csrfRefresh.headers["set-cookie"]).toBeUndefined();

    // Trigger 401 on bad cookie -> cookies ARE cleared.
    const badCookieRefresh = await sendRaw(port, {
      method: "POST",
      path: "/api/v1/auth/refresh",
      headers: {
        "Content-Type": "application/json",
        Origin: loopbackOrigin,
        "X-Wisp-Request": "1",
        Cookie: "wisp_refresh=not-a-valid-token",
      },
      body: "{}",
    });
    expect(badCookieRefresh.status).toBe(401);
    expect((badCookieRefresh.headers["set-cookie"] as string[]).every((c) => c.includes("Max-Age=0"))).toBe(true);

    // Trigger 429 rate limit on refresh -> cookies MUST NOT be cleared.
    for (let i = 0; i < 20; i++) {
      try {
        auth.refresh(`flood-${i}`, "bearer");
      } catch {
        // Expected 401/429
      }
    }
    const rateLimitedRefresh = await sendRaw(port, {
      method: "POST",
      path: "/api/v1/auth/refresh",
      headers: {
        "Content-Type": "application/json",
        Origin: loopbackOrigin,
        "X-Wisp-Request": "1",
        Cookie: webJar,
      },
      body: "{}",
    });
    expect(rateLimitedRefresh.status).toBe(429);
    expect(rateLimitedRefresh.headers["set-cookie"]).toBeUndefined();

    // Workspace upload exceeding MAX_WORKSPACE_UPLOAD_BYTES is rejected with 413 before invoking uploadWorkspaceFile.
    const oversized = await sendRaw(port, {
      method: "POST",
      path: `/api/v1${WORKSPACE_UPLOAD_PATH}?conversationId=atlas&name=huge.bin`,
      headers: {
        Authorization: `Bearer ${bearerCreds.accessToken}`,
        "Content-Length": String(MAX_WORKSPACE_UPLOAD_BYTES + 1),
      },
    });
    expect(oversized.status).toBe(413);
    expect(uploadCalls).toBe(0);

    // Revoking a device hard-destroys its SSE stream immediately and fails pending host requests.
    const sseClosed = new Promise<void>((resolve) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: "/api/v1/events",
          headers: { Authorization: `Bearer ${bearerCreds.accessToken}` },
        },
        (res) => {
          res.on("close", () => resolve());
          res.on("end", () => resolve());
          res.on("error", () => resolve());
          res.resume();
        },
      );
      req.on("error", () => resolve());
      req.end();
    });
    // Wait for stream registration.
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3_000;
      const poll = () => {
        if (api.activeStreamCount() === 1) resolve();
        else if (Date.now() > deadline) reject(new Error("Timed out waiting for SSE stream"));
        else setTimeout(poll, 10);
      };
      poll();
    });
    const pendingHost = api.requestHost({ kind: "openExternal", url: "https://example.com" }, 10_000, "unsupported", {
      device: bearerCreds.deviceId,
    });
    auth.revoke(bearerCreds.deviceId);
    expect(api.activeStreamCount()).toBe(0);
    await expect(pendingHost).resolves.toEqual({ ok: false, message: "The device was revoked." });
    await sseClosed;
  });
});
