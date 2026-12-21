import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { statfs } from "node:fs/promises";
import path from "node:path";

/** Recommended Playwright version for host browser installs. */
export const PLAYWRIGHT_VERSION = "1.65.1";

/** Maximum size allowed for a single browser download (50 MiB). */
export const MAX_BROWSER_DOWNLOAD_BYTES = 50 * 1024 * 1024;

/** Minimum free disk space that must remain on the workspace disk (1 GiB). */
export const BROWSER_DOWNLOAD_DISK_RESERVE_BYTES = 1024 * 1024 * 1024;

export type BrowserHostCategory = "metadata" | "local" | "public";

export type BrowserDnsLookup = (
  hostname: string,
  options: { all: true },
) => Promise<ReadonlyArray<{ address: string; family: number }>>;

export type BrowserRequestCheck =
  | { allowed: true }
  | { allowed: false; reason: string; abortCode: "blockedbyclient" | "namenotresolved" | "failed" };

const CLOUD_METADATA_HOSTS = new Set(["metadata.google.internal", "metadata.goog"]);

const LOCAL_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home", ".home.arpa", ".ts.net"];

function parseIpv4Octets(value: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (!match) return null;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])] as [
    number,
    number,
    number,
    number,
  ];
  if (octets.some((octet) => octet < 0 || octet > 255)) return null;
  // Reject leading zeros (e.g. 0177.0.0.1) here so callers normalize via URL first.
  if ([match[1]!, match[2]!, match[3]!, match[4]!].some((part) => part.length > 1 && part.startsWith("0"))) {
    return null;
  }
  return octets;
}

function classifyIpv4Octets([a, b, c, d]: [number, number, number, number]): BrowserHostCategory {
  // Cloud metadata endpoints (AWS/GCP/Azure/DO IMDS, ECS task metadata, AWS DNS/time, Alibaba IMDS).
  if (
    (a === 169 && b === 254 && c === 169 && d === 254) ||
    (a === 169 && b === 254 && c === 170 && d === 2) ||
    (a === 169 && b === 254 && c === 169 && d === 253) ||
    (a === 169 && b === 254 && c === 169 && d === 123) ||
    (a === 100 && b === 100 && c === 100 && d === 200)
  ) {
    return "metadata";
  }
  // Unspecified, private RFC1918, CGNAT/Tailscale, loopback, link-local, benchmarking, multicast/reserved.
  if (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  ) {
    return "local";
  }
  return "public";
}

function parseIpv6Groups(raw: string): number[] | null {
  let value = raw.trim().toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  const zoneIndex = value.indexOf("%");
  if (zoneIndex >= 0) value = value.slice(0, zoneIndex);
  if (!value || !value.includes(":")) return null;

  // Handle embedded IPv4 suffix (e.g. ::ffff:169.254.169.254).
  if (value.includes(".")) {
    const lastColon = value.lastIndexOf(":");
    const octets = parseIpv4Octets(value.slice(lastColon + 1));
    if (!octets) return null;
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    value = `${value.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = value.split("::");
  if (halves.length > 2) return null;

  let parts: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    parts = [...left, ...Array<string>(missing).fill("0"), ...right];
  } else {
    parts = value.split(":");
    if (parts.length !== 8) return null;
  }

  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

function extractEmbeddedIpv4(groups: number[]): [number, number, number, number] {
  return [(groups[6]! >> 8) & 0xff, groups[6]! & 0xff, (groups[7]! >> 8) & 0xff, groups[7]! & 0xff];
}

function classifyIpv6Groups(g: number[]): BrowserHostCategory {
  const zero0to3 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0;
  // IPv4-mapped (::ffff:0:0/96)
  if (zero0to3 && g[4] === 0 && g[5] === 0xffff) {
    return classifyIpv4Octets(extractEmbeddedIpv4(g));
  }
  // IPv4-translated (::ffff:0:0:0/96)
  if (zero0to3 && g[4] === 0xffff && g[5] === 0) {
    return classifyIpv4Octets(extractEmbeddedIpv4(g));
  }
  // NAT64 well-known prefix (64:ff9b::/96)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return classifyIpv4Octets(extractEmbeddedIpv4(g));
  }
  // Deprecated IPv4-compatible (::/96 excluding :: and ::1)
  if (zero0to3 && g[4] === 0 && g[5] === 0 && (g[6] !== 0 || g[7]! > 1)) {
    return classifyIpv4Octets(extractEmbeddedIpv4(g));
  }
  // AWS IPv6 IMDS (fd00:ec2::254)
  if (
    g[0] === 0xfd00 &&
    g[1] === 0x0ec2 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0 &&
    g[6] === 0 &&
    g[7] === 0x0254
  ) {
    return "metadata";
  }
  // Unspecified (::) and loopback (::1)
  if (zero0to3 && g[4] === 0 && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) {
    return "local";
  }
  // Unique local addresses (fc00::/7), link-local (fe80::/10), deprecated site-local (fec0::/10), multicast (ff00::/8).
  if (
    (g[0]! & 0xfe00) === 0xfc00 ||
    (g[0]! & 0xffc0) === 0xfe80 ||
    (g[0]! & 0xffc0) === 0xfec0 ||
    (g[0]! & 0xff00) === 0xff00
  ) {
    return "local";
  }
  return "public";
}

/** Classifies an IPv4 or IPv6 address literal, or returns null if `value` is not an IP literal. */
export function classifyBrowserIp(value: string): BrowserHostCategory | null {
  const trimmed = value.trim().replace(/^\[|\]$/g, "");
  const ipv4 = parseIpv4Octets(trimmed);
  if (ipv4) return classifyIpv4Octets(ipv4);
  const ipv6 = parseIpv6Groups(trimmed);
  if (ipv6) return classifyIpv6Groups(ipv6);
  return null;
}

/** Classifies a URL hostname (domain or IP literal) into cloud metadata, local/private, or public. */
export function classifyBrowserHost(rawHost: string): BrowserHostCategory {
  let host = rawHost.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  host = host.replace(/\.+$/, "");
  if (!host) return "local";

  const directIp = classifyBrowserIp(host);
  if (directIp) return directIp;

  // Normalize non-canonical IPv4 encodings (integer, hex, octal, shortened) via WHATWG URL parsing.
  if (!host.includes(":")) {
    try {
      const normalized = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, "");
      const normalizedIp = classifyBrowserIp(normalized);
      if (normalizedIp) return normalizedIp;
      host = normalized.replace(/\.+$/, "");
    } catch {
      return "local";
    }
  }

  for (const metadataHost of CLOUD_METADATA_HOSTS) {
    if (host === metadataHost || host.endsWith(`.${metadataHost}`)) return "metadata";
  }
  if (
    host === "localhost" ||
    host === "localhost.localdomain" ||
    LOCAL_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    return "local";
  }
  // Single-label hostnames only resolve on the local host or search domain.
  if (!host.includes(".")) return "local";
  return "public";
}

/**
 * Parses and validates a browser navigation URL before opening it.
 * Always blocks cloud metadata hosts/IPs, and blocks loopback/private/link-local
 * ranges unless `allowLocalNetwork` is explicitly enabled.
 */
export function assertAllowedBrowserUrl(rawUrl: string, options?: { allowLocalNetwork?: boolean }): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Give the full address of the page to open, starting with https://.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Only http and https addresses can be opened.");
  }
  const category = classifyBrowserHost(url.hostname);
  if (category === "metadata") {
    throw new Error("This address is blocked because it points to a cloud metadata service.");
  }
  if (category === "local" && !options?.allowLocalNetwork) {
    throw new Error("This address points to a local or private network, which is blocked for this Wisp's browser.");
  }
  return url;
}

/**
 * Checks whether a browser request URL is allowed, resolving DNS for non-IP
 * hostnames and rejecting if ANY resolved IP is blocked.
 */
export async function checkBrowserRequestUrl(
  rawUrl: string,
  options?: { allowLocalNetwork?: boolean; lookup?: BrowserDnsLookup },
): Promise<BrowserRequestCheck> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { allowed: false, reason: "Invalid request address.", abortCode: "blockedbyclient" };
  }
  if (url.protocol === "about:" || url.protocol === "data:" || url.protocol === "blob:") {
    return { allowed: true };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "ws:" && url.protocol !== "wss:") {
    return { allowed: false, reason: "Only http and https requests are allowed.", abortCode: "blockedbyclient" };
  }
  const allowLocalNetwork = Boolean(options?.allowLocalNetwork);
  const hostCategory = classifyBrowserHost(url.hostname);
  if (hostCategory === "metadata") {
    return { allowed: false, reason: "Cloud metadata addresses are blocked.", abortCode: "blockedbyclient" };
  }
  if (hostCategory === "local" && !allowLocalNetwork) {
    return { allowed: false, reason: "Local and private network addresses are blocked.", abortCode: "blockedbyclient" };
  }

  const bareHost = url.hostname.replace(/^\[|\]$/g, "");
  if (classifyBrowserIp(bareHost) !== null) {
    return { allowed: true };
  }

  const lookup: BrowserDnsLookup = options?.lookup ?? ((hostname, opts) => dnsLookup(hostname, opts));
  let records: ReadonlyArray<{ address: string; family: number }>;
  try {
    records = await lookup(bareHost, { all: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    const abortCode = code === "ENOTFOUND" || code === "EAI_NONAME" ? "namenotresolved" : "failed";
    return { allowed: false, reason: "Could not resolve host.", abortCode };
  }
  if (!records.length) {
    return { allowed: false, reason: "Could not resolve host.", abortCode: "namenotresolved" };
  }
  for (const record of records) {
    const ipCategory = classifyBrowserIp(record.address);
    if (ipCategory === null || ipCategory === "metadata") {
      return { allowed: false, reason: "Cloud metadata addresses are blocked.", abortCode: "blockedbyclient" };
    }
    if (ipCategory === "local" && !allowLocalNetwork) {
      return {
        allowed: false,
        reason: "Local and private network addresses are blocked.",
        abortCode: "blockedbyclient",
      };
    }
  }
  return { allowed: true };
}

function isContainedPath(baseDir: string, candidatePath: string): boolean {
  const relative = path.relative(baseDir, candidatePath);
  return !(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative));
}

/**
 * Verifies that `downloadDir` is strictly contained within `workspaceDir` with
 * no symbolic link at `downloads` or any intermediate component, creating real
 * directories as needed.
 */
export function resolveSafeDownloadDirectory(workspaceDir: string, downloadDir: string): string {
  if (!workspaceDir || !downloadDir) {
    throw new Error("downloads are disabled.");
  }
  const workspaceResolved = path.resolve(workspaceDir);
  const downloadResolved = path.resolve(downloadDir);
  if (!isContainedPath(workspaceResolved, downloadResolved) || workspaceResolved === downloadResolved) {
    throw new Error("the downloads folder escapes the workspace.");
  }
  const workspaceReal = realpathSync(workspaceResolved);
  const relative = path.relative(workspaceResolved, downloadResolved);
  const segments = relative.split(path.sep).filter(Boolean);
  let currentDir = workspaceReal;
  for (const segment of segments) {
    currentDir = path.join(currentDir, segment);
    let stat: ReturnType<typeof lstatSync> | null = null;
    try {
      stat = lstatSync(currentDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (!stat) {
      mkdirSync(currentDir);
      stat = lstatSync(currentDir);
    }
    if (stat.isSymbolicLink()) {
      throw new Error("the downloads path contains a symbolic link.");
    }
    if (!stat.isDirectory()) {
      throw new Error("the downloads path is not a directory.");
    }
  }
  const downloadReal = realpathSync(currentDir);
  if (!isContainedPath(workspaceReal, downloadReal) || workspaceReal === downloadReal) {
    throw new Error("the downloads folder escapes the workspace.");
  }
  return downloadReal;
}

/** Checks per-download size cap (50 MiB) and 1 GiB free disk reserve. */
export async function checkDownloadConstraints(
  directory: string,
  sizeBytes: number,
  options?: {
    maxBytes?: number;
    reserveBytes?: number;
    freeDiskBytes?: (dir: string) => Promise<number>;
  },
): Promise<{ allowed: true } | { allowed: false; reason: string }> {
  const maxBytes = options?.maxBytes ?? MAX_BROWSER_DOWNLOAD_BYTES;
  const reserveBytes = options?.reserveBytes ?? BROWSER_DOWNLOAD_DISK_RESERVE_BYTES;
  if (sizeBytes > maxBytes) {
    return { allowed: false, reason: "it exceeds the 50 MiB download size limit" };
  }
  const measureFree =
    options?.freeDiskBytes ??
    (async (dir: string) => {
      const stats = await statfs(dir);
      return Number(stats.bavail) * Number(stats.bsize);
    });
  const free = await measureFree(directory);
  if (free < reserveBytes || free - sizeBytes < reserveBytes) {
    return { allowed: false, reason: "saving it would leave less than 1 GiB of free disk space" };
  }
  return { allowed: true };
}

/**
 * The browser driver, run directly as a local Node subprocess using host
 * Playwright and Chromium. It reads one JSON request per line on
 * standard input and answers each with one JSON line on standard output.
 *
 * Environment inputs (set by `HostBrowserManager`):
 * - `WISP_BROWSER_PLAYWRIGHT_MODULE`: resolved path to `playwright-core` (or `playwright`)
 * - `WISP_BROWSER_EXECUTABLE`: optional path to host Chromium/Chrome executable
 * - `WISP_BROWSER_WORKSPACE_DIR`: Wisp workspace root used to verify download containment
 * - `WISP_BROWSER_DOWNLOAD_DIR`: optional `<workspaceDirectory>/downloads` directory
 * - `WISP_BROWSER_PROFILE_DIR`: optional persistent browser profile directory (outside workspace)
 * - `WISP_BROWSER_ALLOW_LOCAL_NETWORK`: `"1"` to permit loopback/LAN requests (cloud metadata stays blocked)
 * - `WISP_BROWSER_XVFB`: optional path to `Xvfb`; when set, Chromium runs headed on a private virtual display
 */
export const BROWSER_DRIVER_SCRIPT = String.raw`"use strict";
const { spawn } = require("node:child_process");
const dns = require("node:dns").promises;
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { chromium } = require(process.env.WISP_BROWSER_PLAYWRIGHT_MODULE || "playwright-core");

const NAVIGATION_TIMEOUT = 30000;
const ACTION_TIMEOUT = 10000;
const DOWNLOAD_SETTLE_TIMEOUT = 15000;
const SCREENSHOT_SETTLE_TIMEOUT = 5000;
const MAX_SCREENSHOT_HEIGHT = 8000;
const MAX_PROBLEMS = 50;
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const DOWNLOAD_DISK_RESERVE_BYTES = 1024 * 1024 * 1024;
const EXECUTABLE_PATH = process.env.WISP_BROWSER_EXECUTABLE || "";
const WORKSPACE_DIR = process.env.WISP_BROWSER_WORKSPACE_DIR || "";
const DOWNLOAD_DIR = process.env.WISP_BROWSER_DOWNLOAD_DIR || "";
const PROFILE_DIR = process.env.WISP_BROWSER_PROFILE_DIR || "";
const ALLOW_LOCAL_NETWORK = process.env.WISP_BROWSER_ALLOW_LOCAL_NETWORK === "1";
const XVFB_PATH = process.env.WISP_BROWSER_XVFB || "";
const XVFB_STARTUP_TIMEOUT = 10000;

const CLOUD_METADATA_HOSTS = new Set(["metadata.google.internal", "metadata.goog"]);
const LOCAL_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home", ".home.arpa", ".ts.net"];

let browser = null;
let context = null;
let display = null;
let page = null;
const notes = [];
const pendingDownloads = new Set();
/** Console errors and failed requests since the last open, for checking a page. */
const problems = { console: [], requests: [], dropped: 0 };

function clip(text, length) {
  const value = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
  return value.length > length ? value.slice(0, length) + "…" : value;
}

function report(list, entry) {
  if (list.length >= MAX_PROBLEMS) problems.dropped += 1;
  else list.push(entry);
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function parseIpv4Octets(value) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (!match) return null;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if (octets.some((octet) => octet < 0 || octet > 255)) return null;
  if ([match[1], match[2], match[3], match[4]].some((part) => part.length > 1 && part.startsWith("0"))) return null;
  return octets;
}

function classifyIpv4Octets(octets) {
  const [a, b, c, d] = octets;
  if (
    (a === 169 && b === 254 && c === 169 && d === 254) ||
    (a === 169 && b === 254 && c === 170 && d === 2) ||
    (a === 169 && b === 254 && c === 169 && d === 253) ||
    (a === 169 && b === 254 && c === 169 && d === 123) ||
    (a === 100 && b === 100 && c === 100 && d === 200)
  ) {
    return "metadata";
  }
  if (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  ) {
    return "local";
  }
  return "public";
}

function parseIpv6Groups(raw) {
  let value = String(raw || "").trim().toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  const zoneIndex = value.indexOf("%");
  if (zoneIndex >= 0) value = value.slice(0, zoneIndex);
  if (!value || !value.includes(":")) return null;
  if (value.includes(".")) {
    const lastColon = value.lastIndexOf(":");
    const octets = parseIpv4Octets(value.slice(lastColon + 1));
    if (!octets) return null;
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    value = value.slice(0, lastColon + 1) + high + ":" + low;
  }
  const halves = value.split("::");
  if (halves.length > 2) return null;
  let parts;
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    parts = [...left, ...Array(missing).fill("0"), ...right];
  } else {
    parts = value.split(":");
    if (parts.length !== 8) return null;
  }
  const groups = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

function extractEmbeddedIpv4(g) {
  return [(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff];
}

function classifyIpv6Groups(g) {
  const zero0to3 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0;
  if (zero0to3 && g[4] === 0 && g[5] === 0xffff) return classifyIpv4Octets(extractEmbeddedIpv4(g));
  if (zero0to3 && g[4] === 0xffff && g[5] === 0) return classifyIpv4Octets(extractEmbeddedIpv4(g));
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return classifyIpv4Octets(extractEmbeddedIpv4(g));
  }
  if (zero0to3 && g[4] === 0 && g[5] === 0 && (g[6] !== 0 || g[7] > 1)) {
    return classifyIpv4Octets(extractEmbeddedIpv4(g));
  }
  if (
    g[0] === 0xfd00 &&
    g[1] === 0x0ec2 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0 &&
    g[6] === 0 &&
    g[7] === 0x0254
  ) {
    return "metadata";
  }
  if (zero0to3 && g[4] === 0 && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) {
    return "local";
  }
  if (
    (g[0] & 0xfe00) === 0xfc00 ||
    (g[0] & 0xffc0) === 0xfe80 ||
    (g[0] & 0xffc0) === 0xfec0 ||
    (g[0] & 0xff00) === 0xff00
  ) {
    return "local";
  }
  return "public";
}

function classifyIp(value) {
  const trimmed = String(value || "").trim().replace(/^\[|\]$/g, "");
  const ipv4 = parseIpv4Octets(trimmed);
  if (ipv4) return classifyIpv4Octets(ipv4);
  const ipv6 = parseIpv6Groups(trimmed);
  if (ipv6) return classifyIpv6Groups(ipv6);
  return null;
}

function classifyHost(rawHost) {
  let host = String(rawHost || "").trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  host = host.replace(/\.+$/, "");
  if (!host) return "local";
  const directIp = classifyIp(host);
  if (directIp) return directIp;
  if (!host.includes(":")) {
    try {
      const normalized = new URL("http://" + host).hostname.replace(/^\[|\]$/g, "");
      const normalizedIp = classifyIp(normalized);
      if (normalizedIp) return normalizedIp;
      host = normalized.replace(/\.+$/, "");
    } catch {
      return "local";
    }
  }
  for (const metadataHost of CLOUD_METADATA_HOSTS) {
    if (host === metadataHost || host.endsWith("." + metadataHost)) return "metadata";
  }
  if (
    host === "localhost" ||
    host === "localhost.localdomain" ||
    LOCAL_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    return "local";
  }
  if (!host.includes(".")) return "local";
  return "public";
}

function assertAllowedNavigationUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl || "");
  } catch {
    throw new Error("Only http and https addresses can be opened.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http and https addresses can be opened.");
  }
  const category = classifyHost(parsed.hostname);
  if (category === "metadata") {
    throw new Error("This address is blocked because it points to a cloud metadata service.");
  }
  if (category === "local" && !ALLOW_LOCAL_NETWORK) {
    throw new Error("This address points to a local or private network, which is blocked for this Wisp's browser.");
  }
  return parsed;
}

async function checkRequestUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl || "");
  } catch {
    return { allowed: false, reason: "Invalid request address.", abortCode: "blockedbyclient" };
  }
  if (parsed.protocol === "about:" || parsed.protocol === "data:" || parsed.protocol === "blob:") {
    return { allowed: true };
  }
  if (
    parsed.protocol !== "http:" &&
    parsed.protocol !== "https:" &&
    parsed.protocol !== "ws:" &&
    parsed.protocol !== "wss:"
  ) {
    return { allowed: false, reason: "Only http and https requests are allowed.", abortCode: "blockedbyclient" };
  }
  const hostCategory = classifyHost(parsed.hostname);
  if (hostCategory === "metadata") {
    return { allowed: false, reason: "Cloud metadata addresses are blocked.", abortCode: "blockedbyclient" };
  }
  if (hostCategory === "local" && !ALLOW_LOCAL_NETWORK) {
    return { allowed: false, reason: "Local and private network addresses are blocked.", abortCode: "blockedbyclient" };
  }
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, "");
  if (classifyIp(bareHost) !== null) {
    return { allowed: true };
  }
  let records;
  try {
    records = await dns.lookup(bareHost, { all: true });
  } catch (error) {
    const code = error && error.code;
    const abortCode = code === "ENOTFOUND" || code === "EAI_NONAME" ? "namenotresolved" : "failed";
    return { allowed: false, reason: "Could not resolve host.", abortCode };
  }
  if (!records || records.length === 0) {
    return { allowed: false, reason: "Could not resolve host.", abortCode: "namenotresolved" };
  }
  for (const record of records) {
    const ipCategory = classifyIp(record.address);
    if (ipCategory === null || ipCategory === "metadata") {
      return { allowed: false, reason: "Cloud metadata addresses are blocked.", abortCode: "blockedbyclient" };
    }
    if (ipCategory === "local" && !ALLOW_LOCAL_NETWORK) {
      return { allowed: false, reason: "Local and private network addresses are blocked.", abortCode: "blockedbyclient" };
    }
  }
  return { allowed: true };
}

async function guardLandedUrl(target) {
  const landed = target.url();
  if (!landed || landed === "about:blank" || landed.startsWith("data:") || landed.startsWith("blob:")) return;
  try {
    assertAllowedNavigationUrl(landed);
  } catch (error) {
    await target.goto("about:blank").catch(() => undefined);
    throw error;
  }
}

function isContainedPath(baseDir, candidatePath) {
  const relative = path.relative(baseDir, candidatePath);
  return !(relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative));
}

function resolveSafeDownloadDir() {
  if (!WORKSPACE_DIR || !DOWNLOAD_DIR) {
    throw new Error("downloads are disabled.");
  }
  const workspaceResolved = path.resolve(WORKSPACE_DIR);
  const downloadResolved = path.resolve(DOWNLOAD_DIR);
  if (!isContainedPath(workspaceResolved, downloadResolved) || workspaceResolved === downloadResolved) {
    throw new Error("the downloads folder escapes the workspace.");
  }
  const workspaceReal = fs.realpathSync(workspaceResolved);
  const relative = path.relative(workspaceResolved, downloadResolved);
  const segments = relative.split(path.sep).filter(Boolean);
  let currentDir = workspaceReal;
  for (const segment of segments) {
    currentDir = path.join(currentDir, segment);
    let stat = null;
    try {
      stat = fs.lstatSync(currentDir);
    } catch (error) {
      if (!error || error.code !== "ENOENT") throw error;
    }
    if (!stat) {
      fs.mkdirSync(currentDir);
      stat = fs.lstatSync(currentDir);
    }
    if (stat.isSymbolicLink()) {
      throw new Error("the downloads path contains a symbolic link.");
    }
    if (!stat.isDirectory()) {
      throw new Error("the downloads path is not a directory.");
    }
  }
  const downloadReal = fs.realpathSync(currentDir);
  if (!isContainedPath(workspaceReal, downloadReal) || workspaceReal === downloadReal) {
    throw new Error("the downloads folder escapes the workspace.");
  }
  return downloadReal;
}

async function freeDiskBytes(directory) {
  if (typeof fs.promises.statfs !== "function") return Number.POSITIVE_INFINITY;
  const stats = await fs.promises.statfs(directory);
  return Number(stats.bavail) * Number(stats.bsize);
}

async function cancelDownload(download) {
  if (download && typeof download.cancel === "function") {
    await download.cancel().catch(() => undefined);
  }
  if (download && typeof download.delete === "function") {
    await download.delete().catch(() => undefined);
  }
}

function pathExistsLstat(filePath) {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch (error) {
    if (error && error.code === "ENOENT") return false;
    return true;
  }
}

function safeDownloadName(name) {
  const cleaned = String(name || "")
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, "_")
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "")
    .slice(0, 180);
  return cleaned || "download";
}

function uniqueDownloadTarget(directory, name) {
  const extension = path.extname(name);
  const stem = name.slice(0, name.length - extension.length) || name;
  for (let attempt = 1; attempt <= 100; attempt += 1) {
    const candidate = attempt === 1 ? name : stem + " (" + attempt + ")" + extension;
    const fullPath = path.join(directory, candidate);
    if (!pathExistsLstat(fullPath)) return { name: candidate, fullPath };
  }
  const fallback = stem + "-" + Date.now() + extension;
  const fallbackPath = path.join(directory, fallback);
  if (pathExistsLstat(fallbackPath)) throw new Error("could not choose a free download filename.");
  return { name: fallback, fullPath: fallbackPath };
}

// Some sites block headless Chromium, so when Xvfb is available the browser runs
// headed on a display of its own. Xvfb stays in this process's group, so the
// manager's group kill stops it too.
function startVirtualDisplay() {
  return new Promise((resolve, reject) => {
    const child = spawn(XVFB_PATH, ["-displayfd", "3", "-nolisten", "tcp", "-screen", "0", "1366x900x24"], {
      stdio: ["ignore", "ignore", "ignore", "pipe"],
    });
    let settled = false;
    let output = "";
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        child.kill("SIGKILL");
        reject(error);
      } else {
        resolve(result);
      }
    };
    const timer = setTimeout(() => finish(new Error("the virtual display did not start in time.")), XVFB_STARTUP_TIMEOUT);
    child.once("error", (error) => finish(new Error("could not start Xvfb: " + error.message)));
    child.once("exit", () => {
      if (display && display.child === child) display = null;
      finish(new Error("Xvfb exited before its display was ready."));
    });
    child.stdio[3].on("data", (chunk) => {
      output += chunk.toString("utf8");
      const newline = output.indexOf("\n");
      if (newline !== -1) finish(null, { child, name: ":" + output.slice(0, newline).trim() });
    });
  });
}

process.on("exit", () => {
  if (display) display.child.kill("SIGKILL");
});

async function current() {
  if (!context) {
    if (XVFB_PATH && !display) display = await startVirtualDisplay();
    const launchOptions = {
      headless: !display,
      ...(display ? { env: { ...process.env, DISPLAY: display.name } } : {}),
      ...(EXECUTABLE_PATH ? { executablePath: EXECUTABLE_PATH } : {}),
      args: ["--disable-dev-shm-usage"],
    };
    const contextOptions = {
      acceptDownloads: Boolean(DOWNLOAD_DIR && WORKSPACE_DIR),
      viewport: { width: 1280, height: 800 },
    };
    if (PROFILE_DIR) {
      fs.mkdirSync(PROFILE_DIR, { recursive: true });
      context = await chromium.launchPersistentContext(PROFILE_DIR, { ...launchOptions, ...contextOptions });
    } else {
      browser = await chromium.launch(launchOptions);
      context = await browser.newContext(contextOptions);
    }
    context.setDefaultTimeout(ACTION_TIMEOUT);
    context.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT);
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = request.url();
      const check = await checkRequestUrl(url);
      if (!check.allowed) {
        report(problems.requests, request.method() + " " + clip(url, 300) + ": " + check.reason);
        await route.abort(check.abortCode || "blockedbyclient").catch(() => undefined);
        return;
      }
      await route.continue().catch(() => undefined);
    });
    for (const existing of context.pages()) watch(existing);
    context.on("page", (opened) => {
      page = opened;
      watch(opened);
    });
  }
  if (!page || page.isClosed()) {
    page = context.pages().filter((open) => !open.isClosed()).at(-1) || (await context.newPage());
  }
  return page;
}

function watch(target) {
  target.on("console", (message) => {
    // Chromium logs each failed request again as a console error; the requests list already has it.
    if (message.type() !== "error" || /^Failed to load resource:/.test(message.text())) return;
    const location = message.location ? message.location() : null;
    const where = location && location.url ? " (" + clip(location.url, 300) + ":" + (location.lineNumber || 0) + ")" : "";
    report(problems.console, clip(message.text(), 500) + where);
  });
  target.on("pageerror", (error) => {
    report(problems.console, "Uncaught " + clip((error && error.message) || error, 500));
  });
  target.on("requestfailed", (request) => {
    const failure = request.failure();
    report(
      problems.requests,
      request.method() + " " + clip(request.url(), 300) + ": " + clip((failure && failure.errorText) || "failed", 200),
    );
  });
  target.on("response", (response) => {
    if (response.status() < 400) return;
    report(
      problems.requests,
      response.request().method() + " " + clip(response.url(), 300) + ": HTTP " + response.status(),
    );
  });
  target.on("dialog", (dialog) => {
    notes.push("The page showed a " + dialog.type() + " dialog, which was dismissed: " + dialog.message().slice(0, 300));
    dialog.dismiss().catch(() => undefined);
  });
  target.on("download", (download) => {
    const suggested = safeDownloadName(download.suggestedFilename());
    if (!DOWNLOAD_DIR || !WORKSPACE_DIR) {
      notes.push("The page started a download (" + suggested + "), which was refused.");
      cancelDownload(download).catch(() => undefined);
      return;
    }
    const task = (async () => {
      try {
        const downloadReal = resolveSafeDownloadDir();
        const freeBefore = await freeDiskBytes(downloadReal);
        if (freeBefore < DOWNLOAD_DISK_RESERVE_BYTES) {
          await cancelDownload(download);
          notes.push("Download of " + suggested + " was refused because less than 1 GiB of disk space is free.");
          return;
        }
        if (typeof download.path === "function") {
          const tempPath = await download.path().catch(() => null);
          if (tempPath) {
            const tempStat = fs.statSync(tempPath);
            if (tempStat.size > MAX_DOWNLOAD_BYTES) {
              await cancelDownload(download);
              notes.push("Download of " + suggested + " was cancelled because it exceeds the 50 MiB limit.");
              return;
            }
            if (freeBefore - tempStat.size < DOWNLOAD_DISK_RESERVE_BYTES) {
              await cancelDownload(download);
              notes.push("Download of " + suggested + " was refused because saving it would leave less than 1 GiB free.");
              return;
            }
          }
        }
        const safeDir = resolveSafeDownloadDir();
        const chosen = uniqueDownloadTarget(safeDir, suggested);
        await download.saveAs(chosen.fullPath);
        const savedStat = fs.lstatSync(chosen.fullPath);
        if (savedStat.isSymbolicLink() || !savedStat.isFile()) {
          try {
            fs.unlinkSync(chosen.fullPath);
          } catch {}
          notes.push("Download of " + suggested + " was refused because the target is not a regular file.");
          return;
        }
        const savedReal = fs.realpathSync(chosen.fullPath);
        if (!isContainedPath(safeDir, savedReal)) {
          try {
            fs.unlinkSync(chosen.fullPath);
          } catch {}
          notes.push("Download of " + suggested + " was refused because it escaped the downloads folder.");
          return;
        }
        if (savedStat.size > MAX_DOWNLOAD_BYTES) {
          try {
            fs.unlinkSync(chosen.fullPath);
          } catch {}
          await cancelDownload(download);
          notes.push("Download of " + suggested + " was cancelled because it exceeds the 50 MiB limit.");
          return;
        }
        const freeAfter = await freeDiskBytes(safeDir);
        if (freeAfter < DOWNLOAD_DISK_RESERVE_BYTES) {
          try {
            fs.unlinkSync(chosen.fullPath);
          } catch {}
          await cancelDownload(download);
          notes.push("Download of " + suggested + " was cancelled because disk space fell below the 1 GiB reserve.");
          return;
        }
        notes.push("Downloaded " + chosen.name + " to downloads/" + chosen.name + ".");
      } catch (error) {
        await cancelDownload(download);
        notes.push("Download of " + suggested + " failed: " + String((error && error.message) || error).slice(0, 200));
      }
    })();
    pendingDownloads.add(task);
    task.finally(() => pendingDownloads.delete(task));
  });
}

/** Lets a page finish what an action started, without waiting on pages that never go quiet. */
async function settle(target) {
  await target.waitForLoadState("domcontentloaded", { timeout: NAVIGATION_TIMEOUT }).catch(() => undefined);
  await target.waitForLoadState("networkidle", { timeout: 2000 }).catch(() => undefined);
  if (pendingDownloads.size > 0) {
    await Promise.race([
      Promise.allSettled([...pendingDownloads]),
      new Promise((resolve) => setTimeout(resolve, DOWNLOAD_SETTLE_TIMEOUT)),
    ]);
  }
}

/**
 * Before a screenshot: web fonts loaded and the network quiet, so a page that
 * renders after it loads (a single-page app) is captured drawn, not blank.
 */
async function ready(target) {
  await settle(target);
  await target
    .evaluate(
      (timeout) =>
        Promise.race([
          document.fonts ? document.fonts.ready.then(() => undefined) : undefined,
          new Promise((resolve) => setTimeout(resolve, timeout)),
        ]),
      SCREENSHOT_SETTLE_TIMEOUT,
    )
    .catch(() => undefined);
  await target.waitForLoadState("networkidle", { timeout: SCREENSHOT_SETTLE_TIMEOUT }).catch(() => undefined);
}

async function screenshot(target, request) {
  if (request.width || request.height) {
    const size = target.viewportSize() || { width: 1280, height: 800 };
    await target.setViewportSize({ width: request.width || size.width, height: request.height || size.height });
  }
  await ready(target);
  await guardLandedUrl(target);
  const options = { type: "jpeg", quality: 80, fullPage: Boolean(request.fullPage) };
  if (request.fullPage) {
    const height = await target
      .evaluate(() => Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0))
      .catch(() => 0);
    if (height > MAX_SCREENSHOT_HEIGHT) {
      const width = (target.viewportSize() || { width: 1280 }).width;
      options.clip = { x: 0, y: 0, width, height: MAX_SCREENSHOT_HEIGHT };
      notes.push("The page is " + height + " pixels tall; the screenshot shows its top " + MAX_SCREENSHOT_HEIGHT + ".");
    }
  }
  const image = await target.screenshot(options);
  return { ...(await state(target, false)), image: image.toString("base64") };
}

async function state(target, withSnapshot) {
  await guardLandedUrl(target);
  const result = {
    url: target.url(),
    title: await target.title().catch(() => ""),
    notes: notes.splice(0),
    consoleErrors: problems.console.length,
    failedRequests: problems.requests.length,
  };
  if (withSnapshot) {
    const snapshot = await target.ariaSnapshot({ mode: "ai", timeout: ACTION_TIMEOUT });
    result.snapshot = (await passwordValues(target)).reduce((text, value) => text.split(value).join("[hidden]"), snapshot);
  }
  return result;
}

/** What password fields hold, in every frame: the accessibility snapshot shows a field's value in plain text. */
async function passwordValues(target) {
  const values = [];
  for (const frame of target.frames()) {
    const found = await frame
      .evaluate(() => [...document.querySelectorAll('input[type="password"]')].map((field) => field.value))
      .catch(() => []);
    values.push(...found.filter(Boolean));
  }
  // Longest first, so a value inside another is not hidden in pieces.
  return values.sort((left, right) => right.length - left.length);
}

/** Fails at once for a ref the page no longer has, rather than when the action times out. */
async function element(target, ref) {
  const locator = target.locator("aria-ref=" + ref);
  if ((await locator.count().catch(() => 0)) === 0) {
    throw new Error("No element has the ref " + ref + " on this page. Take a new snapshot and use its refs.");
  }
  return locator;
}

/** What an element is, so the server can tell a link from a button that sends a form before acting on it. */
async function describe(target, ref) {
  return (await element(target, ref)).evaluate((inner) => {
    const node = inner.closest("button, input, select, textarea, [role='button'], a[href]") || inner;
    const tag = node.tagName.toLowerCase();
    const type = (node.getAttribute("type") || "").toLowerCase();
    const role = (node.getAttribute("role") || "").toLowerCase();
    const form = node.form || node.closest("form");
    const link = node.closest("a[href]");
    const labelledBy = (node.getAttribute("aria-labelledby") || "")
      .split(/\s+/)
      .map((id) => (id && document.getElementById(id) ? document.getElementById(id).innerText : ""))
      .join(" ");
    const label = (
      node.getAttribute("aria-label") ||
      labelledBy.trim() ||
      node.innerText ||
      (type === "password" ? "" : node.value) ||
      node.getAttribute("title") ||
      node.getAttribute("placeholder") ||
      node.getAttribute("name") ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 100);
    let kind = "other";
    if (tag === "input" && type === "password") kind = "password";
    else if (
      (tag === "button" && type !== "button" && type !== "reset" && form) ||
      (tag === "input" && (type === "submit" || type === "image"))
    )
      kind = "submit";
    else if (tag === "button" || role === "button" || (tag === "input" && (type === "button" || type === "reset")))
      kind = "button";
    else if (node.closest("a[href]")) kind = "link";
    else if (tag === "input" || tag === "textarea" || tag === "select" || node.isContentEditable) kind = "field";
    // form.action is shadowed by a field named "action", so the attribute is read instead.
    let action = "";
    try {
      action = form ? new URL(form.getAttribute("action") || "", location.href).href : "";
    } catch {}
    return {
      kind,
      label,
      hint: [node.id, node.getAttribute("name")].filter(Boolean).join(" ").slice(0, 200),
      ...(link ? { href: link.href } : {}),
      url: location.href,
      form: form
        ? {
            method: (form.getAttribute("method") || "get").toLowerCase(),
            password: Boolean(form.querySelector('input[type="password"]')),
            action: action.slice(0, 500),
          }
        : null,
    };
  }, undefined, { timeout: ACTION_TIMEOUT });
}

async function handle(request) {
  const target = await current();
  switch (request.action) {
    case "open":
      assertAllowedNavigationUrl(request.url);
      problems.console = [];
      problems.requests = [];
      problems.dropped = 0;
      await target.goto(request.url, { waitUntil: "domcontentloaded" });
      await settle(target);
      return state(await current(), true);
    case "snapshot":
      return state(target, true);
    case "describe":
      return describe(target, request.ref);
    case "click":
      await (await element(target, request.ref)).click();
      await settle(await current());
      return state(await current(), true);
    case "type": {
      const field = await element(target, request.ref);
      await field.fill(request.text);
      if (request.submit) {
        await field.press("Enter");
        await settle(await current());
      }
      return state(await current(), true);
    }
    case "sign_in": {
      // The server checked these fields before the user filled in the card; the page may have moved on since.
      if (new URL(target.url()).origin !== request.origin) {
        throw new Error("The page is no longer the one the sign-in was for. Open it again and take a new snapshot.");
      }
      let last = null;
      for (const field of request.fields) {
        const locator = await element(target, field.ref);
        const password = await locator.evaluate(
          (node) => node.tagName.toLowerCase() === "input" && (node.getAttribute("type") || "").toLowerCase() === "password",
        );
        if (password !== (field.kind === "password")) {
          throw new Error("The sign-in fields changed. Take a new snapshot and try again.");
        }
        await locator.fill(field.value);
        last = locator;
      }
      if (request.submit && last) {
        await last.press("Enter");
        await settle(await current());
      }
      return state(await current(), true);
    }
    case "select":
      await (await element(target, request.ref)).selectOption(request.values);
      await settle(target);
      return state(await current(), true);
    case "back":
      await target.goBack({ waitUntil: "domcontentloaded" });
      await settle(target);
      return state(await current(), true);
    case "wait": {
      const timeout = Math.min(Math.max(Number(request.seconds) || 1, 1), 30) * 1000;
      if (request.selector) {
        await target.locator(request.selector).first().waitFor({ state: "visible", timeout });
        await settle(target);
      } else {
        await target.waitForTimeout(timeout);
      }
      return state(target, true);
    }
    case "screenshot":
      return screenshot(target, request);
    case "errors":
      return {
        ...(await state(target, false)),
        console: problems.console.slice(),
        requests: problems.requests.slice(),
        dropped: problems.dropped,
      };
    default:
      throw new Error("Unknown browser action.");
  }
}

let queue = Promise.resolve();
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  queue = queue.then(() =>
    handle(request).then(
      (result) => send({ id: request.id, ok: true, result }),
      (error) => send({ id: request.id, ok: false, error: String((error && error.message) || error).split("\n")[0] }),
    ),
  );
});
input.on("close", () => {
  queue
    .then(() => (browser ? browser.close() : context ? context.close() : undefined))
    .catch(() => undefined)
    .finally(() => process.exit(0));
});
send({ ready: true });
`;

export const BROWSER_DRIVER_SCRIPT_HASH = createHash("sha256").update(BROWSER_DRIVER_SCRIPT).digest("hex").slice(0, 12);
