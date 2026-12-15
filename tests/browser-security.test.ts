import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  assertAllowedBrowserUrl,
  BROWSER_DOWNLOAD_DISK_RESERVE_BYTES,
  checkBrowserRequestUrl,
  checkDownloadConstraints,
  classifyBrowserHost,
  classifyBrowserIp,
  MAX_BROWSER_DOWNLOAD_BYTES,
  resolveSafeDownloadDirectory,
  type BrowserDnsLookup,
} from "../backend/browser-driver.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("browser SSRF IP and host classification", () => {
  it("classifies cloud metadata IPs, IPv4-mapped IPv6 forms, and hostnames as metadata", () => {
    for (const ip of [
      "169.254.169.254",
      "169.254.170.2",
      "169.254.169.253",
      "169.254.169.123",
      "100.100.100.200",
      "fd00:ec2::254",
      "fd00:0ec2:0:0:0:0:0:0254",
      "::ffff:169.254.169.254",
      "::ffff:a9fe:a9fe",
      "::ffff:169.254.170.2",
      "64:ff9b::169.254.169.254",
      "::169.254.169.254",
    ]) {
      expect(classifyBrowserIp(ip), ip).toBe("metadata");
      expect(classifyBrowserHost(ip), ip).toBe("metadata");
    }

    for (const host of [
      "metadata.google.internal",
      "METADATA.GOOGLE.INTERNAL.",
      "sub.metadata.google.internal",
      "metadata.goog",
      "0xa9fea9fe",
      "2852039166",
    ]) {
      expect(classifyBrowserHost(host), host).toBe("metadata");
    }
  });

  it("classifies loopback, RFC1918, ULA, link-local, CGNAT/Tailscale, and 0.0.0.0/8 as local", () => {
    for (const ip of [
      "0.0.0.0",
      "0.1.2.3",
      "127.0.0.1",
      "127.255.255.254",
      "::1",
      "::",
      "10.0.0.1",
      "10.255.255.255",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.0.1",
      "192.168.255.254",
      "169.254.1.1",
      "100.64.0.1",
      "100.127.255.254",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "fe80::1%eth0",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:10.0.0.1",
      "::ffff:192.168.1.10",
      "::ffff:100.64.0.5",
      "64:ff9b::127.0.0.1",
    ]) {
      expect(classifyBrowserIp(ip), ip).toBe("local");
      expect(classifyBrowserHost(ip), ip).toBe("local");
    }

    for (const host of [
      "localhost",
      "localhost.",
      "api.localhost",
      "localhost.localdomain",
      "printer.local",
      "router.lan",
      "nas.home.arpa",
      "node.ts.net",
      "intranet",
      "0177.0.0.1",
      "2130706433",
      "127.1",
    ]) {
      expect(classifyBrowserHost(host), host).toBe("local");
    }
  });

  it("classifies public IPs and domains as public", () => {
    for (const ip of [
      "1.1.1.1",
      "8.8.8.8",
      "93.184.216.34",
      "172.15.255.255",
      "172.32.0.1",
      "100.63.255.255",
      "100.128.0.1",
      "2606:2800:220:1:248:1893:25c8:1946",
      "::ffff:8.8.8.8",
    ]) {
      expect(classifyBrowserIp(ip), ip).toBe("public");
      expect(classifyBrowserHost(ip), ip).toBe("public");
    }

    expect(classifyBrowserHost("example.com")).toBe("public");
    expect(classifyBrowserHost("shop.example.com")).toBe("public");
  });

  it("enforces localNetwork opt-in while always blocking cloud metadata in assertAllowedBrowserUrl", () => {
    expect(assertAllowedBrowserUrl("https://example.com/path").href).toBe("https://example.com/path");
    expect(() => assertAllowedBrowserUrl("http://127.0.0.1:4173/")).toThrow(/local or private network/);
    expect(() => assertAllowedBrowserUrl("http://169.254.169.254/latest/meta-data/")).toThrow(/cloud metadata/);

    expect(assertAllowedBrowserUrl("http://127.0.0.1:4173/", { allowLocalNetwork: true }).href).toBe(
      "http://127.0.0.1:4173/",
    );
    expect(assertAllowedBrowserUrl("http://192.168.1.5:8080/", { allowLocalNetwork: true }).href).toBe(
      "http://192.168.1.5:8080/",
    );
    expect(() =>
      assertAllowedBrowserUrl("http://169.254.169.254/latest/meta-data/", { allowLocalNetwork: true }),
    ).toThrow(/cloud metadata/);
    expect(() =>
      assertAllowedBrowserUrl("http://[fd00:ec2::254]/latest/meta-data/", { allowLocalNetwork: true }),
    ).toThrow(/cloud metadata/);
    expect(() => assertAllowedBrowserUrl("http://metadata.google.internal/", { allowLocalNetwork: true })).toThrow(
      /cloud metadata/,
    );
  });

  it("checks all DNS-resolved IPs and rejects if any resolved IP is blocked", async () => {
    const mapLookup =
      (records: Record<string, Array<{ address: string; family: number }>>): BrowserDnsLookup =>
      async (hostname) => {
        const found = records[hostname];
        if (!found) {
          const error = Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
          throw error;
        }
        return found;
      };

    const lookup = mapLookup({
      "public.example": [{ address: "93.184.216.34", family: 4 }],
      "rebind-local.example": [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
      "rebind-imds.example": [
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ],
      "rebind-imds-v6.example": [{ address: "::ffff:169.254.169.254", family: 6 }],
    });

    expect(await checkBrowserRequestUrl("https://public.example/page", { lookup })).toEqual({ allowed: true });
    expect(await checkBrowserRequestUrl("about:blank", { lookup })).toEqual({ allowed: true });
    expect(await checkBrowserRequestUrl("data:text/plain,hi", { lookup })).toEqual({ allowed: true });
    expect(await checkBrowserRequestUrl("file:///etc/passwd", { lookup })).toMatchObject({
      allowed: false,
      abortCode: "blockedbyclient",
    });

    // Multi-record DNS with any private IP is blocked by default, allowed with localNetwork.
    expect(await checkBrowserRequestUrl("https://rebind-local.example/", { lookup })).toMatchObject({
      allowed: false,
      abortCode: "blockedbyclient",
    });
    expect(await checkBrowserRequestUrl("https://rebind-local.example/", { lookup, allowLocalNetwork: true })).toEqual({
      allowed: true,
    });

    // DNS resolving to cloud metadata is blocked EVEN when localNetwork is enabled.
    expect(
      await checkBrowserRequestUrl("https://rebind-imds.example/", { lookup, allowLocalNetwork: true }),
    ).toMatchObject({ allowed: false, abortCode: "blockedbyclient" });
    expect(
      await checkBrowserRequestUrl("https://rebind-imds-v6.example/", { lookup, allowLocalNetwork: true }),
    ).toMatchObject({ allowed: false, abortCode: "blockedbyclient" });

    // Unresolvable hosts fail closed.
    expect(await checkBrowserRequestUrl("https://missing.example/", { lookup })).toMatchObject({
      allowed: false,
      abortCode: "namenotresolved",
    });
  });
});

describe("browser download containment and resource limits", () => {
  it("allows real download directories inside workspace and refuses escapes, symlinks, and non-directories", async () => {
    const root = await makeTempDir("wisp-dl-safe-");
    const workspace = path.join(root, "workspace");
    const outside = path.join(root, "outside");
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });

    const okDir = resolveSafeDownloadDirectory(workspace, path.join(workspace, "downloads"));
    expect(path.basename(okDir)).toBe("downloads");

    expect(() => resolveSafeDownloadDirectory(workspace, outside)).toThrow(/escapes the workspace/);
    expect(() => resolveSafeDownloadDirectory(workspace, workspace)).toThrow(/escapes the workspace/);

    // Symlinked downloads folder is refused.
    await rm(path.join(workspace, "downloads"), { recursive: true, force: true });
    await symlink(outside, path.join(workspace, "downloads"), process.platform === "win32" ? "junction" : "dir");
    expect(() => resolveSafeDownloadDirectory(workspace, path.join(workspace, "downloads"))).toThrow(/symbolic link/);

    // Regular file at downloads path is refused.
    await rm(path.join(workspace, "downloads"), { recursive: true, force: true });
    await writeFile(path.join(workspace, "downloads"), "not a dir");
    expect(() => resolveSafeDownloadDirectory(workspace, path.join(workspace, "downloads"))).toThrow(/not a directory/);
  });

  it("enforces the 50 MiB per-download cap and 1 GiB free disk reserve", async () => {
    const okFree = async () => 5 * BROWSER_DOWNLOAD_DISK_RESERVE_BYTES;
    const lowFree = async () => BROWSER_DOWNLOAD_DISK_RESERVE_BYTES - 1;
    const tightFree = async () => BROWSER_DOWNLOAD_DISK_RESERVE_BYTES + 1024;

    expect(await checkDownloadConstraints(".", MAX_BROWSER_DOWNLOAD_BYTES, { freeDiskBytes: okFree })).toEqual({
      allowed: true,
    });
    expect(await checkDownloadConstraints(".", MAX_BROWSER_DOWNLOAD_BYTES + 1, { freeDiskBytes: okFree })).toEqual({
      allowed: false,
      reason: expect.stringMatching(/50 MiB/),
    });
    expect(await checkDownloadConstraints(".", 1024, { freeDiskBytes: lowFree })).toEqual({
      allowed: false,
      reason: expect.stringMatching(/1 GiB/),
    });
    expect(await checkDownloadConstraints(".", 2048, { freeDiskBytes: tightFree })).toEqual({
      allowed: false,
      reason: expect.stringMatching(/1 GiB/),
    });
  });
});
