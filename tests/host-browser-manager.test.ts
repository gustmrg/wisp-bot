import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { MAX_BROWSER_DOWNLOAD_BYTES, PLAYWRIGHT_VERSION } from "../backend/browser-driver.js";
import {
  BROWSER_DOWNLOADS_DIRECTORY,
  BROWSER_RUNTIME_DIRECTORY,
  browserDriverEnv,
  detectHostBrowser,
  HostBrowserManager,
  type BrowserProcess,
} from "../backend/host-browser-manager.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * Writes a synthetic `playwright-core` package into `moduleDir` so tests can
 * spawn the real `browser-driver.cjs` subprocess without installing Chromium.
 */
async function createFakePlaywright(
  moduleDir: string,
  options: { version?: string; bundledExecutablePath?: string; recordFile?: string; downloadBytes?: number } = {},
): Promise<string> {
  await mkdir(moduleDir, { recursive: true });
  const version = options.version ?? "1.65.1";
  await writeFile(path.join(moduleDir, "package.json"), JSON.stringify({ name: "playwright-core", version }));

  const script = `"use strict";
const fs = require("node:fs");
const recordFile = ${JSON.stringify(options.recordFile ?? "")};
const bundledExe = ${JSON.stringify(options.bundledExecutablePath ?? "")};
const downloadBytes = ${JSON.stringify(options.downloadBytes ?? null)};

function record(event) {
  if (!recordFile) return;
  fs.appendFileSync(recordFile, JSON.stringify(event) + "\\n");
}

function makePage(context) {
  let currentUrl = "about:blank";
  let closed = false;
  let viewport = { width: 1280, height: 800 };
  const listeners = new Map();
  const page = {
    on(event, fn) {
      const list = listeners.get(event) || [];
      list.push(fn);
      listeners.set(event, list);
    },
    emit(event, arg) {
      for (const fn of listeners.get(event) || []) fn(arg);
    },
    isClosed: () => closed,
    url: () => currentUrl,
    title: async () => "Fake Page",
    goto: async (url) => {
      if (url.includes("probe-route=") && context._routeHandler) {
        const probeUrl = new URL(url).searchParams.get("probe-route");
        let outcome = null;
        await context._routeHandler({
          request: () => ({ url: () => probeUrl, method: () => "GET" }),
          abort: async (code) => {
            outcome = { action: "abort", code };
          },
          continue: async () => {
            outcome = { action: "continue" };
          },
        });
        record({ event: "route-probe", probeUrl, outcome });
      }
      currentUrl = url;
      // A broken page reports what a staging site might: errors, and requests that fail.
      if (url.includes("broken")) {
        page.emit("console", { type: () => "warning", text: () => "Deprecated API", location: () => ({}) });
        page.emit("console", {
          type: () => "error",
          text: () => "Failed to load resource: the server responded with a status of 404 (Not Found)",
          location: () => ({ url: "https://example.com/logo.png" }),
        });
        page.emit("console", {
          type: () => "error",
          text: () => "Failed to load chunk",
          location: () => ({ url: "https://example.com/app.js", lineNumber: 12 }),
        });
        page.emit("pageerror", new Error("x is not defined"));
        page.emit("requestfailed", {
          method: () => "GET",
          url: () => "https://api.example.com/items",
          failure: () => ({ errorText: "net::ERR_CONNECTION_REFUSED" }),
        });
        page.emit("response", { status: () => 200, url: () => url, request: () => ({ method: () => "GET" }) });
        page.emit("response", {
          status: () => 404,
          url: () => "https://example.com/logo.png",
          request: () => ({ method: () => "GET" }),
        });
      }
    },
    waitForLoadState: async () => undefined,
    evaluate: async () => (currentUrl.includes("tall") ? 9000 : 1200),
    viewportSize: () => viewport,
    setViewportSize: async (size) => {
      viewport = size;
      record({ event: "viewport", size });
    },
    screenshot: async (options) => {
      record({ event: "screenshot", options });
      return Buffer.from("JPEG");
    },
    // A sign-in page's snapshot shows what its password field holds, as Chromium's does.
    ariaSnapshot: async () =>
      currentUrl.includes("login")
        ? '- textbox "Password" [ref=e2]: hunter2\\n- text: hunter2 is not your username'
        : '- button "Download report" [ref=e1]',
    frames: () => [{ evaluate: async () => (currentUrl.includes("login") ? ["hunter2"] : []) }],
    locator: (selector) => ({
      first: () => ({
        waitFor: async (options) => record({ event: "waitFor", selector, options }),
      }),
      count: async () => (selector === "aria-ref=e1" ? 1 : 0),
      click: async () => {
        page.emit("download", {
          suggestedFilename: () => "../report:2026?.pdf",
          cancel: async () => record({ event: "download.cancel" }),
          delete: async () => record({ event: "download.delete" }),
          saveAs: async (target) => {
            if (typeof downloadBytes === "number") {
              fs.writeFileSync(target, "");
              fs.truncateSync(target, downloadBytes);
            } else {
              fs.writeFileSync(target, "PDF-DATA");
            }
          },
        });
      },
    }),
  };
  context._pages.push(page);
  return page;
}

function makeContext(mode, extra) {
  const listeners = new Map();
  const context = {
    _pages: [],
    _routeHandler: null,
    on(event, fn) {
      const list = listeners.get(event) || [];
      list.push(fn);
      listeners.set(event, list);
    },
    route: async (pattern, handler) => {
      context._routeHandler = handler;
      record({ event: "route.register", pattern });
    },
    pages: () => context._pages,
    newPage: async () => {
      const p = makePage(context);
      for (const fn of listeners.get("page") || []) fn(p);
      return p;
    },
    setDefaultTimeout: () => undefined,
    setDefaultNavigationTimeout: () => undefined,
    close: async () => {
      record({ event: "context.close", mode });
    },
  };
  if (mode === "persistent") {
    makePage(context);
  }
  record({
    event: "start",
    mode,
    ...extra,
    envKeys: Object.keys(process.env)
      .filter(
        (k) =>
          k.startsWith("WISP_") ||
          k === "CLAUDE_CODE_OAUTH_TOKEN" ||
          k === "ANTHROPIC_API_KEY" ||
          k === "SSH_AUTH_SOCK" ||
          k === "CUSTOM_SECRET",
      )
      .sort(),
  });
  return context;
}

module.exports = {
  chromium: {
    executablePath: () => bundledExe,
    launch: async (launchOptions) => ({
      newContext: async (contextOptions) => makeContext("ephemeral", { launchOptions, contextOptions }),
      close: async () => {
        record({ event: "browser.close" });
      },
    }),
    launchPersistentContext: async (profileDir, options) => makeContext("persistent", { profileDir, options }),
  },
};
`;
  await writeFile(path.join(moduleDir, "index.js"), script);
  return moduleDir;
}

async function createFakeExecutable(dir: string, name = "fake-chromium"): Promise<string> {
  const exePath = path.join(dir, name);
  await writeFile(exePath, "#!/bin/sh\nexit 0\n");
  if (process.platform !== "win32") await chmod(exePath, 0o755);
  return exePath;
}

function createRpc(proc: BrowserProcess, onLine: (handler: (line: string) => void) => void) {
  const pending = new Map<number, (reply: { id: number; ok: boolean; result?: unknown; error?: string }) => void>();
  let nextId = 1;
  onLine((line) => {
    const msg = JSON.parse(line) as { id?: number; ok: boolean; result?: unknown; error?: string };
    if (typeof msg.id === "number") {
      const resolve = pending.get(msg.id);
      if (resolve) {
        pending.delete(msg.id);
        resolve(msg as { id: number; ok: boolean; result?: unknown; error?: string });
      }
    }
  });
  return (payload: Record<string, unknown>) =>
    new Promise<{ ok: boolean; result?: unknown; error?: string }>((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      proc.write(`${JSON.stringify({ id, ...payload })}\n`);
    });
}

describe("detectHostBrowser", () => {
  it("builds the Docker image with the Playwright version the driver expects", async () => {
    const dockerfile = await readFile(path.join(process.cwd(), "deploy/docker/Dockerfile"), "utf8");
    expect(dockerfile).toContain(`ARG PLAYWRIGHT_VERSION=${PLAYWRIGHT_VERSION}\n`);
  });

  it("detects Playwright in <dataDir>/browser/node_modules with an explicit Chromium binary", async () => {
    const dataDir = await makeTempDir("wisp-browser-detect-");
    const moduleDir = path.join(dataDir, BROWSER_RUNTIME_DIRECTORY, "node_modules", "playwright-core");
    await createFakePlaywright(moduleDir, { version: "1.65.1" });
    const fakeExe = await createFakeExecutable(dataDir);

    const result = await detectHostBrowser(dataDir, { WISP_BROWSER_EXECUTABLE: fakeExe });
    expect(result).toEqual({
      available: true,
      runtime: {
        playwrightModule: moduleDir,
        version: "1.65.1",
        executablePath: fakeExe,
      },
    });
  });

  it("falls back to Playwright's bundled Chromium when no explicit executable is configured", async () => {
    const dataDir = await makeTempDir("wisp-browser-bundled-");
    const fakeBundled = await createFakeExecutable(dataDir, "bundled-chromium");
    const moduleDir = path.join(dataDir, "custom-pw");
    await createFakePlaywright(moduleDir, { version: "1.99.0", bundledExecutablePath: fakeBundled });

    const result = await detectHostBrowser(dataDir, { WISP_PLAYWRIGHT_PATH: moduleDir });
    expect(result.available).toBe(true);
    if (result.available) {
      expect(result.runtime.playwrightModule).toBe(moduleDir);
      expect(result.runtime.version).toBe("1.99.0");
    }
  });

  it.runIf(process.platform === "linux")("finds Xvfb on PATH so Chromium can run headed", async () => {
    const dataDir = await makeTempDir("wisp-browser-xvfb-");
    const moduleDir = path.join(dataDir, BROWSER_RUNTIME_DIRECTORY, "node_modules", "playwright-core");
    await createFakePlaywright(moduleDir);
    const fakeExe = await createFakeExecutable(dataDir);
    const binDir = path.join(dataDir, "bin");
    await mkdir(binDir);
    const xvfb = await createFakeExecutable(binDir, "Xvfb");

    const result = await detectHostBrowser(dataDir, { WISP_BROWSER_EXECUTABLE: fakeExe, PATH: binDir });
    expect(result).toEqual({
      available: true,
      runtime: { playwrightModule: moduleDir, version: "1.65.1", executablePath: fakeExe, xvfbPath: xvfb },
    });
  });

  it.skipIf(process.platform === "linux")("keeps Chromium headless off Linux even with Xvfb on PATH", async () => {
    const dataDir = await makeTempDir("wisp-browser-no-xvfb-");
    const moduleDir = path.join(dataDir, BROWSER_RUNTIME_DIRECTORY, "node_modules", "playwright-core");
    await createFakePlaywright(moduleDir);
    const fakeExe = await createFakeExecutable(dataDir);
    const binDir = path.join(dataDir, "bin");
    await mkdir(binDir);
    await createFakeExecutable(binDir, "Xvfb");

    const result = await detectHostBrowser(dataDir, { WISP_BROWSER_EXECUTABLE: fakeExe, PATH: binDir });
    expect(result.available).toBe(true);
    if (result.available) expect(result.runtime.xvfbPath).toBeUndefined();
  });

  it("reports a helpful message when Playwright is not installed", async () => {
    const dataDir = await makeTempDir("wisp-browser-missing-");
    const result = await detectHostBrowser(dataDir, {});
    expect(result.available).toBe(false);
    if (!result.available) {
      expect(result.message).toContain("playwright-core");
    }
  });
});

describe("HostBrowserManager", () => {
  it("runs browser-driver.cjs directly on the host, strips secrets, saves unique downloads, and closes cleanly", async () => {
    const root = await makeTempDir("wisp-host-browser-");
    const dataDir = path.join(root, "data");
    const workspace = path.join(root, "workspace");
    await mkdir(workspace, { recursive: true });
    const recordFile = path.join(root, "events.jsonl");
    const moduleDir = await createFakePlaywright(path.join(root, "pw"), { recordFile });
    const fakeExe = await createFakeExecutable(root);

    const manager = new HostBrowserManager({
      dataDirectory: dataDir,
      env: {
        ...process.env,
        WISP_SECRET_TOKEN: "must-be-stripped",
        CLAUDE_CODE_OAUTH_TOKEN: "must-be-stripped",
        ANTHROPIC_API_KEY: "must-be-stripped",
        SSH_AUTH_SOCK: "/tmp/must-be-stripped.sock",
        CUSTOM_SECRET: "must-be-stripped",
      },
      detect: async () => ({
        available: true,
        runtime: { playwrightModule: moduleDir, version: "1.65.1", executablePath: fakeExe },
      }),
    });

    await expect(manager.status()).resolves.toEqual({ available: true, name: "host", version: "1.65.1" });

    let lineHandler: (line: string) => void = () => undefined;
    let buffer = "";
    const proc = await manager.startBrowser(
      { storageId: "s1", workspaceDirectory: workspace },
      {
        onStdout: (chunk) => {
          buffer += chunk.toString("utf8");
          for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (line) lineHandler(line);
          }
        },
      },
    );

    const call = createRpc(proc, (fn) => {
      lineHandler = fn;
    });

    const opened = await call({ action: "open", url: "https://example.com" });
    expect(opened.ok).toBe(true);

    // Trigger two downloads with the same dirty filename to verify sanitization and uniqueness.
    const first = await call({ action: "click", ref: "e1" });
    expect(first.ok).toBe(true);
    const firstResult = first.result as { notes: string[] };
    expect(firstResult.notes[0]).toContain("Downloaded _report_2026_.pdf to downloads/_report_2026_.pdf.");

    const second = await call({ action: "click", ref: "e1" });
    expect(second.ok).toBe(true);
    const secondResult = second.result as { notes: string[] };
    expect(secondResult.notes[0]).toContain("Downloaded _report_2026_ (2).pdf to downloads/_report_2026_ (2).pdf.");

    const downloadsDir = path.join(workspace, BROWSER_DOWNLOADS_DIRECTORY);
    expect(await readFile(path.join(downloadsDir, "_report_2026_.pdf"), "utf8")).toBe("PDF-DATA");
    expect(await readFile(path.join(downloadsDir, "_report_2026_ (2).pdf"), "utf8")).toBe("PDF-DATA");

    const login = await call({ action: "open", url: "https://example.com/login" });
    const snapshot = (login.result as { snapshot: string }).snapshot;
    expect(snapshot).toContain('textbox "Password" [ref=e2]: [hidden]');
    expect(snapshot).not.toContain("hunter2");

    await manager.closeBrowser("s1", proc);
    expect(await proc.done).toEqual({ exitCode: 0, signal: null });

    const events = (await readFile(recordFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events[0]).toMatchObject({
      event: "start",
      mode: "ephemeral",
      launchOptions: expect.objectContaining({ headless: true, executablePath: fakeExe }),
      contextOptions: expect.objectContaining({ acceptDownloads: true }),
    });
    // Secret host env vars must not leak into the browser driver subprocess.
    const envKeys = events[0]!.envKeys as string[];
    expect(envKeys).not.toContain("WISP_SECRET_TOKEN");
    expect(envKeys).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(envKeys).not.toContain("ANTHROPIC_API_KEY");
    expect(envKeys).not.toContain("SSH_AUTH_SOCK");
    expect(envKeys).not.toContain("CUSTOM_SECRET");
    expect(envKeys).toContain("WISP_BROWSER_PLAYWRIGHT_MODULE");
    expect(envKeys).toContain("WISP_BROWSER_WORKSPACE_DIR");
    expect(envKeys).toContain("WISP_BROWSER_DOWNLOAD_DIR");
    expect(envKeys).toContain("WISP_BROWSER_ALLOW_LOCAL_NETWORK");
    expect(events.at(-1)).toEqual({ event: "browser.close" });
  });

  it("uses launchPersistentContext when profileDirectory is provided and flushes on close", async () => {
    const root = await makeTempDir("wisp-host-browser-profile-");
    const dataDir = path.join(root, "data");
    const workspace = path.join(root, "workspace");
    const profileDir = path.join(root, "config", "browser-profile");
    await mkdir(workspace, { recursive: true });
    const recordFile = path.join(root, "events.jsonl");
    const moduleDir = await createFakePlaywright(path.join(root, "pw"), { recordFile });

    const manager = new HostBrowserManager({
      dataDirectory: dataDir,
      detect: async () => ({
        available: true,
        runtime: { playwrightModule: moduleDir, version: "1.65.1" },
      }),
    });

    let lineHandler: (line: string) => void = () => undefined;
    let buffer = "";
    const proc = await manager.startBrowser(
      { storageId: "s2", workspaceDirectory: workspace, profileDirectory: profileDir },
      {
        onStdout: (chunk) => {
          buffer += chunk.toString("utf8");
          for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (line) lineHandler(line);
          }
        },
      },
    );

    const call = createRpc(proc, (fn) => {
      lineHandler = fn;
    });

    const opened = await call({ action: "open", url: "https://example.com" });
    expect(opened.ok).toBe(true);

    await manager.closeBrowser("s2", proc);
    expect(await proc.done).toEqual({ exitCode: 0, signal: null });

    const events = (await readFile(recordFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events[0]).toMatchObject({
      event: "start",
      mode: "persistent",
      profileDir,
    });
    expect(events.at(-1)).toEqual({ event: "context.close", mode: "persistent" });
  });

  it("reports console errors and failed requests since the last open, and settles and sizes the page for screenshots", async () => {
    const root = await makeTempDir("wisp-host-browser-check-");
    const workspace = path.join(root, "workspace");
    await mkdir(workspace, { recursive: true });
    const recordFile = path.join(root, "events.jsonl");
    const moduleDir = await createFakePlaywright(path.join(root, "pw"), { recordFile });
    const manager = new HostBrowserManager({
      dataDirectory: path.join(root, "data"),
      detect: async () => ({ available: true, runtime: { playwrightModule: moduleDir, version: "1.65.1" } }),
    });
    let lineHandler: (line: string) => void = () => undefined;
    let buffer = "";
    const proc = await manager.startBrowser(
      { storageId: "s3", workspaceDirectory: workspace },
      {
        onStdout: (chunk) => {
          buffer += chunk.toString("utf8");
          for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (line) lineHandler(line);
          }
        },
      },
    );
    const call = createRpc(proc, (fn) => {
      lineHandler = fn;
    });

    const opened = await call({ action: "open", url: "https://example.com/broken-tall" });
    expect(opened.result).toMatchObject({ consoleErrors: 2, failedRequests: 2 });
    const problems = await call({ action: "errors" });
    expect(problems.result).toMatchObject({
      console: ["Failed to load chunk (https://example.com/app.js:12)", "Uncaught x is not defined"],
      requests: [
        "GET https://api.example.com/items: net::ERR_CONNECTION_REFUSED",
        "GET https://example.com/logo.png: HTTP 404",
      ],
      dropped: 0,
    });

    const waited = await call({ action: "wait", selector: "#app main", seconds: 15 });
    expect(waited.ok).toBe(true);

    const shot = await call({ action: "screenshot", fullPage: true, width: 390 });
    expect(shot.result).toMatchObject({
      image: Buffer.from("JPEG").toString("base64"),
      notes: ["The page is 9000 pixels tall; the screenshot shows its top 8000."],
    });

    // Opening another page starts the count again.
    const clean = await call({ action: "open", url: "https://example.com/fine" });
    expect(clean.result).toMatchObject({ consoleErrors: 0, failedRequests: 0 });

    await manager.closeBrowser("s3", proc);
    const events = (await readFile(recordFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events).toContainEqual({
      event: "waitFor",
      selector: "#app main",
      options: { state: "visible", timeout: 15_000 },
    });
    expect(events).toContainEqual({ event: "viewport", size: { width: 390, height: 800 } });
    expect(events).toContainEqual({
      event: "screenshot",
      options: { type: "jpeg", quality: 80, fullPage: true, clip: { x: 0, y: 0, width: 390, height: 8000 } },
    });
  });

  it("registers context.route SSRF filtering and blocks symlink/oversized downloads in the real driver", async () => {
    const root = await makeTempDir("wisp-host-browser-sec-");
    const workspace = path.join(root, "workspace");
    const outside = path.join(root, "outside");
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });
    const recordFile = path.join(root, "events.jsonl");
    const moduleDir = await createFakePlaywright(path.join(root, "pw"), {
      recordFile,
      downloadBytes: MAX_BROWSER_DOWNLOAD_BYTES + 1,
    });
    const manager = new HostBrowserManager({
      dataDirectory: path.join(root, "data"),
      detect: async () => ({ available: true, runtime: { playwrightModule: moduleDir, version: "1.65.1" } }),
    });

    let lineHandler: (line: string) => void = () => undefined;
    let buffer = "";
    const proc = await manager.startBrowser(
      { storageId: "s4", workspaceDirectory: workspace },
      {
        onStdout: (chunk) => {
          buffer += chunk.toString("utf8");
          for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (line) lineHandler(line);
          }
        },
      },
    );
    const call = createRpc(proc, (fn) => {
      lineHandler = fn;
    });

    // Driver rejects IMDS and localhost on open.
    expect(await call({ action: "open", url: "http://169.254.169.254/latest/meta-data/" })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/cloud metadata/),
    });
    expect(await call({ action: "open", url: "http://127.0.0.1:4173/" })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/local or private network/),
    });

    // Context route handler blocks SSRF targets and allows public IPs.
    await call({ action: "open", url: "https://example.com/?probe-route=http://169.254.169.254/latest/meta-data/" });
    await call({ action: "open", url: "https://example.com/?probe-route=http://127.0.0.1:4173/api" });
    await call({ action: "open", url: "https://example.com/?probe-route=https://93.184.216.34/" });

    // Symlinked downloads directory is refused without writing outside the workspace.
    const downloadsLink = path.join(workspace, BROWSER_DOWNLOADS_DIRECTORY);
    await symlink(outside, downloadsLink, process.platform === "win32" ? "junction" : "dir");
    const symlinkAttempt = await call({ action: "click", ref: "e1" });
    expect(symlinkAttempt.ok).toBe(true);
    expect((symlinkAttempt.result as { notes: string[] }).notes[0]).toMatch(/symbolic link/);
    await rm(downloadsLink, { recursive: true, force: true });

    // Oversized download (> 50 MiB) is cancelled and unlinked.
    const oversized = await call({ action: "click", ref: "e1" });
    expect(oversized.ok).toBe(true);
    expect((oversized.result as { notes: string[] }).notes[0]).toMatch(/50 MiB/);
    await expect(readFile(path.join(workspace, BROWSER_DOWNLOADS_DIRECTORY, "_report_2026_.pdf"))).rejects.toThrow();

    await manager.closeBrowser("s4", proc);
    const events = (await readFile(recordFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events).toContainEqual({ event: "route.register", pattern: "**/*" });
    expect(events).toContainEqual({
      event: "route-probe",
      probeUrl: "http://169.254.169.254/latest/meta-data/",
      outcome: { action: "abort", code: "blockedbyclient" },
    });
    expect(events).toContainEqual({
      event: "route-probe",
      probeUrl: "http://127.0.0.1:4173/api",
      outcome: { action: "abort", code: "blockedbyclient" },
    });
    expect(events).toContainEqual({
      event: "route-probe",
      probeUrl: "https://93.184.216.34/",
      outcome: { action: "continue" },
    });
  });
});

// The fake Xvfb is a shell script, so these run where /bin/sh does.
describe.skipIf(process.platform === "win32")("HostBrowserManager with Xvfb", () => {
  async function startWithXvfb(xvfbScript: string) {
    const root = await makeTempDir("wisp-host-browser-xvfb-");
    const workspace = path.join(root, "workspace");
    await mkdir(workspace, { recursive: true });
    const recordFile = path.join(root, "events.jsonl");
    const pidFile = path.join(root, "xvfb.pid");
    const moduleDir = await createFakePlaywright(path.join(root, "pw"), { recordFile });
    const xvfbPath = path.join(root, "Xvfb");
    await writeFile(xvfbPath, xvfbScript.replace("PID_FILE", pidFile));
    await chmod(xvfbPath, 0o755);

    const manager = new HostBrowserManager({
      dataDirectory: path.join(root, "data"),
      detect: async () => ({ available: true, runtime: { playwrightModule: moduleDir, version: "1.65.1", xvfbPath } }),
    });
    let lineHandler: (line: string) => void = () => undefined;
    let buffer = "";
    const proc = await manager.startBrowser(
      { storageId: "x1", workspaceDirectory: workspace },
      {
        onStdout: (chunk) => {
          buffer += chunk.toString("utf8");
          for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (line) lineHandler(line);
          }
        },
      },
    );
    const call = createRpc(proc, (fn) => {
      lineHandler = fn;
    });
    return { manager, proc, call, recordFile, pidFile };
  }

  function isRunning(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  it("runs Chromium headed on the display Xvfb reports and stops Xvfb with the driver", async () => {
    const { manager, proc, call, recordFile, pidFile } = await startWithXvfb(
      '#!/bin/sh\necho "$$" > "PID_FILE"\necho 42 >&3\nexec sleep 60\n',
    );

    const opened = await call({ action: "open", url: "https://example.com" });
    expect(opened.ok).toBe(true);
    const xvfbPid = Number((await readFile(pidFile, "utf8")).trim());
    expect(isRunning(xvfbPid)).toBe(true);

    const events = (await readFile(recordFile, "utf8"))
      .trim()
      .split("\n")
      .map(
        (line) => JSON.parse(line) as { event: string; launchOptions?: { headless: boolean; env?: NodeJS.ProcessEnv } },
      );
    expect(events[0]?.launchOptions?.headless).toBe(false);
    expect(events[0]?.launchOptions?.env?.DISPLAY).toBe(":42");

    await manager.closeBrowser("x1", proc);
    expect(await proc.done).toEqual({ exitCode: 0, signal: null });
    await vi.waitFor(() => expect(isRunning(xvfbPid)).toBe(false));
  });

  it("fails the browser action when Xvfb exits before reporting a display", async () => {
    const { manager, proc, call, recordFile } = await startWithXvfb("#!/bin/sh\nexit 1\n");

    const opened = await call({ action: "open", url: "https://example.com" });
    expect(opened).toMatchObject({ ok: false, error: "Xvfb exited before its display was ready." });
    await expect(readFile(recordFile, "utf8")).rejects.toThrow();

    await manager.closeBrowser("x1", proc);
  });
});

describe("browserDriverEnv", () => {
  it("forwards only the minimal Node and Chromium allowlist and strips ambient secrets", () => {
    const env = browserDriverEnv({
      Path: "C:\\Windows\\System32",
      HOME: "/home/wisp",
      USERPROFILE: "C:\\Users\\wisp",
      PLAYWRIGHT_BROWSERS_PATH: "/opt/pw",
      HTTPS_PROXY: "http://proxy.example:8080",
      SSH_AUTH_SOCK: "/tmp/ssh.sock",
      ANTHROPIC_API_KEY: "sk-ant",
      OPENAI_API_KEY: "sk-openai",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      GITHUB_TOKEN: "ghp_secret",
      WISP_SECRET: "wisp-secret",
      ELECTRON_RUN_AS_NODE: "1",
      RANDOM_TOKEN: "nope",
    });
    expect(env).toEqual({
      Path: "C:\\Windows\\System32",
      HOME: "/home/wisp",
      USERPROFILE: "C:\\Users\\wisp",
      PLAYWRIGHT_BROWSERS_PATH: "/opt/pw",
      HTTPS_PROXY: "http://proxy.example:8080",
    });
  });
});
