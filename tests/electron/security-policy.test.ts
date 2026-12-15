import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { loadServerArchiveHashes } from "../../electron/connections/server-archives.js";
import { sanitizeSshEnv } from "../../electron/connections/ssh-askpass.js";
import { archiveInstallCommand, installRemoteServer } from "../../electron/connections/ssh-install.js";
import {
  contentSecurityPolicy,
  isAllowedExternalUrl,
  isAllowedPermission,
  isAllowedRendererUrl,
  resolveRendererTarget,
  TRUSTED_DEVELOPMENT_ORIGIN,
} from "../../electron/security-policy.js";
import type { SshConnectionProfile } from "../../shared/connections.js";

const renderer = path.resolve("dist/index.html");

describe("Electron renderer security policy", () => {
  it("uses bundled content in packaged mode even when an environment URL exists", () => {
    expect(resolveRendererTarget(true, `${TRUSTED_DEVELOPMENT_ORIGIN}/`, renderer)).toMatchObject({
      kind: "production",
      filePath: renderer,
    });
  });

  it.each([
    "http://localhost:5173/",
    "http://127.0.0.1:5174/",
    "http://127.0.0.1.example:5173/",
    "http://user@127.0.0.1:5173/",
    "not a url",
  ])("rejects an untrusted development URL: %s", (url) => {
    expect(resolveRendererTarget(false, url, renderer).kind).toBe("production");
  });

  it("accepts only the exact development entry URL", () => {
    expect(resolveRendererTarget(false, `${TRUSTED_DEVELOPMENT_ORIGIN}/`, renderer)).toEqual({
      kind: "development",
      url: `${TRUSTED_DEVELOPMENT_ORIGIN}/`,
      origin: TRUSTED_DEVELOPMENT_ORIGIN,
    });
  });

  it("allows same-origin development navigation and only the production renderer file", () => {
    const development = resolveRendererTarget(false, `${TRUSTED_DEVELOPMENT_ORIGIN}/`, renderer);
    const production = resolveRendererTarget(true, undefined, renderer);
    expect(isAllowedRendererUrl(`${TRUSTED_DEVELOPMENT_ORIGIN}/settings`, development)).toBe(true);
    expect(isAllowedRendererUrl("http://127.0.0.1.example:5173/", development)).toBe(false);
    expect(isAllowedRendererUrl(pathToFileURL(renderer).href, production)).toBe(true);
    expect(isAllowedRendererUrl(pathToFileURL(path.resolve("dist/other.html")).href, production)).toBe(false);
    expect(isAllowedRendererUrl("https://example.com/", production)).toBe(false);
  });

  it.each(["https://example.com/path?q=1", "http://example.com/", "mailto:someone@example.com"])(
    "allows web and mail links to open externally: %s",
    (url) => {
      expect(isAllowedExternalUrl(url)).toBe(true);
    },
  );

  it.each([
    "file:///etc/passwd",
    "smb://attacker.example/share",
    "javascript:alert(1)",
    "vscode://extension/install",
    "ms-msdt:/id",
    "https://bank.example@evil.example/",
    "not a url",
    "",
  ])("refuses to hand other URLs to the OS: %s", (url) => {
    expect(isAllowedExternalUrl(url)).toBe(false);
  });

  it("defaults permissions to deny with narrow clipboard and microphone exceptions", () => {
    const target = resolveRendererTarget(false, `${TRUSTED_DEVELOPMENT_ORIGIN}/`, renderer);
    expect(isAllowedPermission("clipboard-sanitized-write", `${TRUSTED_DEVELOPMENT_ORIGIN}/`, true, target)).toBe(true);
    expect(isAllowedPermission("clipboard-sanitized-write", "https://example.com/", true, target)).toBe(false);
    expect(isAllowedPermission("clipboard-sanitized-write", `${TRUSTED_DEVELOPMENT_ORIGIN}/`, false, target)).toBe(
      false,
    );
    expect(isAllowedPermission("media", `${TRUSTED_DEVELOPMENT_ORIGIN}/`, true, target)).toBe(false);
    expect(isAllowedPermission("media", `${TRUSTED_DEVELOPMENT_ORIGIN}/`, true, target, ["audio"])).toBe(true);
    expect(isAllowedPermission("media", "https://example.com/", true, target, ["audio"])).toBe(false);
    expect(isAllowedPermission("media", `${TRUSTED_DEVELOPMENT_ORIGIN}/`, false, target, ["audio"])).toBe(false);
    expect(isAllowedPermission("media", `${TRUSTED_DEVELOPMENT_ORIGIN}/`, true, target, ["video"])).toBe(false);
    expect(isAllowedPermission("media", `${TRUSTED_DEVELOPMENT_ORIGIN}/`, true, target, ["audio", "video"])).toBe(
      false,
    );
    expect(isAllowedPermission("geolocation", `${TRUSTED_DEVELOPMENT_ORIGIN}/`, true, target)).toBe(false);
    expect(isAllowedPermission("notifications", `${TRUSTED_DEVELOPMENT_ORIGIN}/`, true, target)).toBe(false);
  });

  it("keeps production CSP free of wildcards and development-only websocket access", () => {
    const production = contentSecurityPolicy(false);
    expect(production).toContain("default-src 'none'");
    expect(production).toContain("script-src 'self'");
    expect(production).not.toContain("unsafe-eval");
    expect(production).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(production).not.toContain("ws:");
    expect(production).not.toMatch(/(?:default|script)-src \*/);
    const development = contentSecurityPolicy(true);
    expect(development).toContain("script-src 'self' 'unsafe-inline'");
    expect(development).toContain("ws://127.0.0.1:5173");
  });
});

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("SSH install and askpass security boundaries", () => {
  const validHashes = {
    version: "1.2.3",
    sha256: { x64: "a".repeat(64), arm64: "b".repeat(64) },
  };
  const profile: SshConnectionProfile = {
    id: "box",
    kind: "ssh",
    name: "Box",
    host: "test-host.invalid",
    serverPort: 8787,
  };

  it("enforces HTTPS-only curl and wget flags for HTTPS release URLs and skips them for HTTP fixtures", () => {
    const httpsCmd = archiveInstallCommand("1.2.3", 8787, undefined, validHashes);
    expect(httpsCmd).toContain("curl -fsSL --proto =https --tlsv1.2 --connect-timeout 30");
    expect(httpsCmd).toContain("wget -q --https-only -T 30");

    const httpCmd = archiveInstallCommand("1.2.3", 8787, undefined, validHashes, "http://127.0.0.1:9999/releases");
    expect(httpCmd).not.toContain("--proto =https");
    expect(httpCmd).not.toContain("--https-only");
    expect(httpCmd).toContain("curl -fsSL --connect-timeout 30");
    expect(httpCmd).toContain("wget -q -T 30");
  });

  it("fails closed in packaged mode when server archive hashes are missing or mismatched", async () => {
    await expect(
      installRemoteServer(profile, {
        version: "1.2.3",
        requireServerArchiveHashes: true,
      }),
    ).rejects.toThrow(/missing verified server archive hashes for 1\.2\.3/);

    await expect(
      installRemoteServer(profile, {
        version: "1.2.4",
        archives: validHashes,
        requireServerArchiveHashes: true,
      }),
    ).rejects.toThrow(/carries no server archive for 1\.2\.4/);
  });

  it("returns undefined from loadServerArchiveHashes when the file is missing or mismatched", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "wisp-archives-"));
    tempDirs.push(dir);
    const file = path.join(dir, "server-archives.json");
    expect(await loadServerArchiveHashes(file, "1.2.3")).toBeUndefined();
    await writeFile(file, JSON.stringify(validHashes));
    expect(await loadServerArchiveHashes(file, "1.2.3")).toEqual(validHashes);
    expect(await loadServerArchiveHashes(file, "9.9.9")).toBeUndefined();
  });

  it("strips WISP_* and ELECTRON_* environment variables before passing env to OpenSSH", () => {
    const cleaned = sanitizeSshEnv({
      PATH: "/usr/bin",
      HOME: "/home/alice",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      WISP_DATA_DIR: "/secret/data",
      WISP_MASTER_KEY: "super-secret",
      wisp_agent_mode: "fake",
      ELECTRON_RUN_AS_NODE: "1",
      ELECTRON_NO_ASAR: "1",
      electron_enable_logging: "1",
    });
    expect(cleaned).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/alice",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
    });
  });
});
