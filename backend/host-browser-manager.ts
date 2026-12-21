import { execFile, spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

import type { ContainerRuntimeStatus } from "../shared/execution.js";
import { writeFileAtomically } from "./atomic-file.js";
import { WispBackendError } from "./backend-error.js";
import { BROWSER_DRIVER_SCRIPT, PLAYWRIGHT_VERSION } from "./browser-driver.js";

/** Strict allowlist of host environment variables forwarded to the browser driver subprocess. */
const ALLOWED_BROWSER_ENV_KEYS = new Set([
  "HOME",
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "PLAYWRIGHT_BROWSERS_PATH",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
]);

/**
 * Returns the minimal host environment needed by Node and Playwright/Chromium,
 * stripping credentials, tokens, SSH agent sockets, and other ambient host variables.
 */
export function browserDriverEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (ALLOWED_BROWSER_ENV_KEYS.has(key.toUpperCase())) env[key] = value;
  }
  return env;
}

/** Folder inside `dataDirectory` holding the browser driver script and optional local Playwright install. */
export const BROWSER_RUNTIME_DIRECTORY = "browser";
/** Folder inside a Wisp's config directory holding its persistent Chromium profile when enabled. */
export const BROWSER_PROFILE_DIRECTORY = "browser-profile";
/** Folder inside a Wisp's workspace receiving browser downloads. */
export const BROWSER_DOWNLOADS_DIRECTORY = "downloads";

const STARTUP_TIMEOUT_MS = 15_000;
const GRACEFUL_CLOSE_MS = 3_000;
const STATUS_CACHE_MS = 30_000;

/** A running host browser driver subprocess communicating over newline-delimited JSON. */
export interface BrowserProcess {
  write(data: string): void;
  /** Closes stdin so the driver can flush a persistent profile and exit cleanly. */
  close?(): void;
  kill(): void;
  done: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>;
}

export interface HostBrowserSpec {
  storageId: string;
  /** Wisp's workspace or bound project directory; downloads are saved to `<workspaceDirectory>/downloads/`. */
  workspaceDirectory: string;
  /** Optional persistent browser profile directory (outside workspace); undefined uses an ephemeral context. */
  profileDirectory?: string;
  /** Whether localhost and private LAN requests are permitted (cloud metadata remains blocked). */
  allowLocalNetwork?: boolean;
}

export interface DetectedBrowserRuntime {
  playwrightModule: string;
  version: string;
  /** Host Chromium/Chrome binary path, or undefined to let Playwright use its own bundled Chromium. */
  executablePath?: string;
  /** `Xvfb` on a Linux host; when found, Chromium runs headed on a private virtual display. */
  xvfbPath?: string;
}

export type BrowserDetectionResult =
  | { available: true; runtime: DetectedBrowserRuntime }
  | { available: false; message: string };

export interface HostBrowserManagerOptions {
  dataDirectory: string;
  /** Override host Playwright/Chromium detection (for tests or fake mode). */
  detect?: () => Promise<BrowserDetectionResult>;
  /** Override Node executable used to spawn `browser-driver.cjs`. Defaults to `process.execPath`. */
  nodeExecutable?: string;
  /** Override base environment; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Spawns `browser-driver.cjs` directly as a local Node subprocess using host
 * Playwright and Chromium, without Docker or Podman.
 */
export class HostBrowserManager {
  private readonly dataDirectory: string;
  private readonly detectOverride?: () => Promise<BrowserDetectionResult>;
  private readonly nodeExecutable: string;
  private readonly env: NodeJS.ProcessEnv;
  private cached: { at: number; result: BrowserDetectionResult } | undefined;

  constructor(options: HostBrowserManagerOptions) {
    this.dataDirectory = options.dataDirectory;
    this.detectOverride = options.detect;
    this.nodeExecutable = options.nodeExecutable ?? process.execPath;
    this.env = options.env ?? process.env;
  }

  /** Reports whether host Playwright and Chromium are ready to launch. */
  async status(): Promise<ContainerRuntimeStatus> {
    const detected = await this.detect();
    if (!detected.available) return { available: false, message: detected.message };
    return { available: true, name: "host", version: detected.runtime.version };
  }

  /** Launches `browser-driver.cjs` for a Wisp and resolves once the driver announces `{ ready: true }`. */
  async startBrowser(
    spec: HostBrowserSpec,
    handlers: { onStdout: (data: Buffer) => void },
    signal?: AbortSignal,
  ): Promise<BrowserProcess> {
    if (signal?.aborted) throw new WispBackendError("aborted", "The browser action was cancelled.");
    const detected = await this.detect();
    if (!detected.available) throw new WispBackendError("unavailable", detected.message);

    const driverPath = await this.ensureDriverScript();
    const env: NodeJS.ProcessEnv = {
      ...browserDriverEnv(this.env),
      WISP_BROWSER_PLAYWRIGHT_MODULE: detected.runtime.playwrightModule,
      WISP_BROWSER_WORKSPACE_DIR: spec.workspaceDirectory,
      WISP_BROWSER_DOWNLOAD_DIR: path.join(spec.workspaceDirectory, BROWSER_DOWNLOADS_DIRECTORY),
      WISP_BROWSER_ALLOW_LOCAL_NETWORK: spec.allowLocalNetwork ? "1" : "0",
      ...(detected.runtime.executablePath ? { WISP_BROWSER_EXECUTABLE: detected.runtime.executablePath } : {}),
      ...(detected.runtime.xvfbPath ? { WISP_BROWSER_XVFB: detected.runtime.xvfbPath } : {}),
      ...(spec.profileDirectory ? { WISP_BROWSER_PROFILE_DIR: spec.profileDirectory } : {}),
      ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
    };

    const child = spawn(this.nodeExecutable, [driverPath], {
      cwd: spec.workspaceDirectory,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    return await waitForDriverReady(child, handlers.onStdout, signal);
  }

  /** Gracefully closes a browser subprocess (flushing persistent profiles), then force-kills if stuck. */
  async closeBrowser(_storageId: string, proc: BrowserProcess): Promise<void> {
    proc.close?.();
    const timed = new Promise<"timeout">((resolve) => {
      const timer = setTimeout(() => resolve("timeout"), GRACEFUL_CLOSE_MS);
      timer.unref();
    });
    const outcome = await Promise.race([proc.done.then(() => "exited" as const), timed]);
    if (outcome === "timeout") {
      proc.kill();
      await proc.done.catch(() => undefined);
    }
  }

  private async detect(): Promise<BrowserDetectionResult> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < STATUS_CACHE_MS) return this.cached.result;
    const result = this.detectOverride
      ? await this.detectOverride()
      : await detectHostBrowser(this.dataDirectory, this.env);
    this.cached = { at: now, result };
    return result;
  }

  private async ensureDriverScript(): Promise<string> {
    const directory = path.join(this.dataDirectory, BROWSER_RUNTIME_DIRECTORY);
    const driverPath = path.join(directory, "browser-driver.cjs");
    const existing = await readFile(driverPath, "utf8").catch(() => null);
    if (existing !== BROWSER_DRIVER_SCRIPT) {
      await mkdir(directory, { recursive: true });
      await writeFileAtomically(driverPath, BROWSER_DRIVER_SCRIPT);
    }
    return driverPath;
  }
}

function waitForDriverReady(
  child: ChildProcess,
  onStdout: (data: Buffer) => void,
  signal: AbortSignal | undefined,
): Promise<BrowserProcess> {
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderr.length < 2000) stderr += chunk.toString("utf8");
  });

  const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    let settled = false;
    const finish = (exitCode: number | null, exitSignal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      resolve({ exitCode, signal: exitSignal });
    };
    child.once("close", (code, exitSignal) => finish(code, exitSignal));
    child.once("error", () => finish(null, null));
  });

  const proc: BrowserProcess = {
    write: (data) => {
      if (child.stdin && !child.stdin.destroyed) child.stdin.write(data);
    },
    close: () => {
      try {
        child.stdin?.end();
      } catch {
        // Ignore already-closed stdin.
      }
    },
    kill: () => {
      try {
        child.stdin?.end();
      } catch {
        // Ignore already-closed stdin.
      }
      killProcessTree(child);
    },
    done,
  };

  return new Promise<BrowserProcess>((resolve, reject) => {
    let ready = false;
    let buffer = "";

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error) => {
      if (ready) return;
      ready = true;
      cleanup();
      killProcessTree(child);
      reject(error);
    };
    const onAbort = () => fail(new WispBackendError("aborted", "The browser action was cancelled."));
    const timer = setTimeout(() => {
      fail(new WispBackendError("unavailable", "The browser driver did not start in time.", true));
    }, STARTUP_TIMEOUT_MS);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });

    child.once("error", (error) => {
      fail(new WispBackendError("unavailable", `Could not start the browser driver: ${error.message}`));
    });
    child.once("close", () => {
      const detail = stderr.trim().split("\n")[0];
      fail(
        new WispBackendError(
          "unavailable",
          detail ? `The browser driver exited early: ${detail}` : "The browser driver exited before becoming ready.",
        ),
      );
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (ready) {
        onStdout(chunk);
        return;
      }
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const line = buffer.slice(0, newline);
      const rest = buffer.slice(newline + 1);
      try {
        const parsed = JSON.parse(line) as { ready?: unknown };
        if (parsed.ready === true) {
          ready = true;
          cleanup();
          resolve(proc);
          if (rest.length > 0) onStdout(Buffer.from(rest, "utf8"));
        }
      } catch {
        // Ignore non-JSON preamble until the ready marker arrives.
      }
    });
  });
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => undefined);
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  }
}

/** Detects host `playwright-core` (or `playwright`) and Chromium without Docker. */
export async function detectHostBrowser(
  dataDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<BrowserDetectionResult> {
  const browserDir = path.join(dataDirectory, BROWSER_RUNTIME_DIRECTORY);
  const resolved = await resolvePlaywrightModule(browserDir, env);
  if (!resolved) {
    return {
      available: false,
      message: `Install playwright-core and Chromium on the server to use the browser (e.g. npm --prefix "${browserDir}" install playwright-core@${PLAYWRIGHT_VERSION} && npx --prefix "${browserDir}" playwright-core install chromium).`,
    };
  }
  const xvfbPath = await findXvfb(env);
  const display = xvfbPath ? { xvfbPath } : {};
  const executablePath = await findChromiumExecutable(env);
  if (executablePath) {
    return {
      available: true,
      runtime: { playwrightModule: resolved.modulePath, version: resolved.version, executablePath, ...display },
    };
  }
  // Check whether Playwright's own bundled Chromium is already installed.
  const bundled = await probePlaywrightChromium(resolved.modulePath);
  if (bundled) {
    return {
      available: true,
      runtime: { playwrightModule: resolved.modulePath, version: resolved.version, ...display },
    };
  }
  return {
    available: false,
    message: `Playwright ${resolved.version} is installed, but no Chromium browser was found. Install Chromium on the server (or run npx playwright-core install chromium).`,
  };
}

async function resolvePlaywrightModule(
  browserDir: string,
  env: NodeJS.ProcessEnv,
): Promise<{ modulePath: string; version: string } | null> {
  const candidates: string[] = [];
  if (env.WISP_PLAYWRIGHT_PATH?.trim()) candidates.push(env.WISP_PLAYWRIGHT_PATH.trim());
  candidates.push(
    path.join(browserDir, "node_modules", "playwright-core"),
    path.join(browserDir, "node_modules", "playwright"),
  );
  const req = createRequire(path.join(process.cwd(), "package.json"));
  for (const name of ["playwright-core", "playwright"]) {
    try {
      const resolved = req.resolve(name);
      candidates.push(path.dirname(resolved));
    } catch {
      // Not installed in local node_modules.
    }
  }
  for (const candidate of candidates) {
    const pkgPath = await locatePackageJson(candidate);
    if (!pkgPath) continue;
    try {
      const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as { version?: unknown };
      const version = typeof pkg.version === "string" ? pkg.version : "unknown";
      return { modulePath: path.dirname(pkgPath), version };
    } catch {
      continue;
    }
  }
  return null;
}

async function locatePackageJson(target: string): Promise<string | null> {
  const direct = path.join(target, "package.json");
  if (await fileReadable(direct)) return direct;
  // Handle direct file path (e.g. index.js) by checking its parent folder.
  const parent = path.join(path.dirname(target), "package.json");
  if (await fileReadable(parent)) return parent;
  return null;
}

async function findChromiumExecutable(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const explicit = env.WISP_BROWSER_EXECUTABLE?.trim();
  if (explicit && (await fileExecutable(explicit))) return explicit;

  const systemCandidates: string[] =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        ]
      : process.platform === "win32"
        ? [
            ...(env.PROGRAMFILES ? [path.join(env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe")] : []),
            ...(env["PROGRAMFILES(X86)"]
              ? [
                  path.join(env["PROGRAMFILES(X86)"], "Google", "Chrome", "Application", "chrome.exe"),
                  path.join(env["PROGRAMFILES(X86)"], "Microsoft", "Edge", "Application", "msedge.exe"),
                ]
              : []),
            ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe")] : []),
          ]
        : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"];

  for (const candidate of systemCandidates) {
    if (await fileExecutable(candidate)) return candidate;
  }

  // Search PATH for chromium / google-chrome binaries on POSIX.
  if (process.platform !== "win32" && env.PATH) {
    const names = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"];
    for (const dir of env.PATH.split(path.delimiter)) {
      if (!dir) continue;
      for (const name of names) {
        const candidate = path.join(dir, name);
        if (await fileExecutable(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

async function findXvfb(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (process.platform !== "linux" || !env.PATH) return undefined;
  for (const dir of env.PATH.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "Xvfb");
    if (await fileExecutable(candidate)) return candidate;
  }
  return undefined;
}

async function probePlaywrightChromium(modulePath: string): Promise<boolean> {
  try {
    const req = createRequire(path.join(process.cwd(), "package.json"));
    const mod = req(modulePath) as { chromium?: { executablePath?: () => string } };
    const exe = mod?.chromium?.executablePath?.();
    return Boolean(exe && (await fileExecutable(exe)));
  } catch {
    return false;
  }
}

async function fileReadable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function fileExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, process.platform === "win32" ? constants.R_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
