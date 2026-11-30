import { createHash } from "node:crypto";

/** Recommended Playwright version for host browser installs. */
export const PLAYWRIGHT_VERSION = "1.65.1";

/**
 * The browser driver, run directly as a local Node subprocess using host
 * Playwright and Chromium (ADR 052). It reads one JSON request per line on
 * standard input and answers each with one JSON line on standard output.
 *
 * Environment inputs (set by `HostBrowserManager`):
 * - `WISP_BROWSER_PLAYWRIGHT_MODULE`: resolved path to `playwright-core` (or `playwright`)
 * - `WISP_BROWSER_EXECUTABLE`: optional path to host Chromium/Chrome executable
 * - `WISP_BROWSER_DOWNLOAD_DIR`: optional `<workspaceDirectory>/downloads` directory
 * - `WISP_BROWSER_PROFILE_DIR`: optional persistent browser profile directory (outside workspace)
 */
export const BROWSER_DRIVER_SCRIPT = String.raw`"use strict";
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { chromium } = require(process.env.WISP_BROWSER_PLAYWRIGHT_MODULE || "playwright-core");

const NAVIGATION_TIMEOUT = 30000;
const ACTION_TIMEOUT = 10000;
const DOWNLOAD_SETTLE_TIMEOUT = 15000;
const EXECUTABLE_PATH = process.env.WISP_BROWSER_EXECUTABLE || "";
const DOWNLOAD_DIR = process.env.WISP_BROWSER_DOWNLOAD_DIR || "";
const PROFILE_DIR = process.env.WISP_BROWSER_PROFILE_DIR || "";

let browser = null;
let context = null;
let page = null;
const notes = [];
const pendingDownloads = new Set();

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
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
    if (!fs.existsSync(fullPath)) return { name: candidate, fullPath };
  }
  const fallback = stem + "-" + Date.now() + extension;
  return { name: fallback, fullPath: path.join(directory, fallback) };
}

async function current() {
  if (!context) {
    const launchOptions = {
      headless: true,
      ...(EXECUTABLE_PATH ? { executablePath: EXECUTABLE_PATH } : {}),
      args: ["--disable-dev-shm-usage"],
    };
    const contextOptions = {
      acceptDownloads: Boolean(DOWNLOAD_DIR),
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
  target.on("dialog", (dialog) => {
    notes.push("The page showed a " + dialog.type() + " dialog, which was dismissed: " + dialog.message().slice(0, 300));
    dialog.dismiss().catch(() => undefined);
  });
  target.on("download", (download) => {
    const suggested = safeDownloadName(download.suggestedFilename());
    if (!DOWNLOAD_DIR) {
      notes.push("The page started a download (" + suggested + "), which was refused.");
      return;
    }
    const task = (async () => {
      try {
        fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
        const chosen = uniqueDownloadTarget(DOWNLOAD_DIR, suggested);
        await download.saveAs(chosen.fullPath);
        notes.push("Downloaded " + chosen.name + " to downloads/" + chosen.name + ".");
      } catch (error) {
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

async function state(target, withSnapshot) {
  const result = { url: target.url(), title: await target.title().catch(() => ""), notes: notes.splice(0) };
  if (withSnapshot) result.snapshot = await target.ariaSnapshot({ mode: "ai", timeout: ACTION_TIMEOUT });
  return result;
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
    const label = (
      node.getAttribute("aria-label") ||
      node.innerText ||
      node.value ||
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
    return {
      kind,
      label,
      url: location.href,
      form: form
        ? {
            method: (form.getAttribute("method") || "get").toLowerCase(),
            password: Boolean(form.querySelector('input[type="password"]')),
          }
        : null,
    };
  }, undefined, { timeout: ACTION_TIMEOUT });
}

async function handle(request) {
  const target = await current();
  switch (request.action) {
    case "open":
      if (!/^https?:\/\//i.test(request.url || "")) throw new Error("Only http and https addresses can be opened.");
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
    case "select":
      await (await element(target, request.ref)).selectOption(request.values);
      await settle(target);
      return state(await current(), true);
    case "back":
      await target.goBack({ waitUntil: "domcontentloaded" });
      await settle(target);
      return state(await current(), true);
    case "wait":
      await target.waitForTimeout(Math.min(Math.max(Number(request.seconds) || 1, 1), 30) * 1000);
      return state(target, true);
    case "screenshot": {
      const image = await target.screenshot({ type: "jpeg", quality: 70, fullPage: Boolean(request.fullPage) });
      return { ...(await state(target, false)), image: image.toString("base64") };
    }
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
