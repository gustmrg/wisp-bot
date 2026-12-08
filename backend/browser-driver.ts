import { createHash } from "node:crypto";

/** Recommended Playwright version for host browser installs. */
export const PLAYWRIGHT_VERSION = "1.65.1";

/**
 * The browser driver, run directly as a local Node subprocess using host
 * Playwright and Chromium. It reads one JSON request per line on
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
const SCREENSHOT_SETTLE_TIMEOUT = 5000;
const MAX_SCREENSHOT_HEIGHT = 8000;
const MAX_PROBLEMS = 50;
const EXECUTABLE_PATH = process.env.WISP_BROWSER_EXECUTABLE || "";
const DOWNLOAD_DIR = process.env.WISP_BROWSER_DOWNLOAD_DIR || "";
const PROFILE_DIR = process.env.WISP_BROWSER_PROFILE_DIR || "";

let browser = null;
let context = null;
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
            action,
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
