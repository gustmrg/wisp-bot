import { readFile } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

type Listener = (event: Record<string, unknown>) => void;

/** Runs the real service worker against an in-memory cache and a network that is down. */
async function startOffline(assets: string[] = [], network?: Promise<Response>) {
  const source = await readFile(path.join(process.cwd(), "web/public/sw.js"), "utf8");
  const listeners = new Map<string, Listener>();
  const added: string[] = [];
  const stored = new Map<string, Response>();
  const cache = {
    addAll: async (urls: string[]) => {
      added.push(...urls);
      for (const url of urls) stored.set(url, new Response(url));
    },
    put: async (url: string, response: Response) => stored.set(url, response),
  };
  const previous = {
    match: async (url: string) => (url === "/assets/shared.js" ? new Response("previous build") : undefined),
  };
  const self = {
    location: { origin: "https://wisp.invalid" },
    addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
    skipWaiting: async () => undefined,
  };
  vm.runInNewContext(source.replace("const ASSETS = [];", `const ASSETS = ${JSON.stringify(assets)};`), {
    self,
    URL,
    Response,
    Promise,
    setTimeout,
    caches: {
      keys: async () => ["wisp-shell-old"],
      open: async (name: string) => (name === "wisp-shell-old" ? previous : cache),
      match: async (request: string | { url: string }) =>
        stored.get(typeof request === "string" ? request : new URL(request.url).pathname),
    },
    fetch: () => network ?? Promise.reject(new Error("The network is down.")),
  });
  let installed: Promise<unknown> = Promise.resolve();
  listeners.get("install")!({ waitUntil: (work: Promise<unknown>) => (installed = work) });
  await installed;

  return {
    added,
    stored,
    navigate() {
      let answer!: Promise<Response>;
      let refresh!: Promise<unknown>;
      listeners.get("fetch")!({
        request: { method: "GET", mode: "navigate", url: "https://wisp.invalid/" },
        respondWith: (response: Promise<Response>) => (answer = response),
        waitUntil: (work: Promise<unknown>) => (refresh = work),
      });
      return { answer, refresh };
    },
    /** What the worker answers for a page's file, or undefined when it leaves it to the network. */
    async fetchFile(pathname: string): Promise<Response | undefined> {
      let answer: Promise<Response> | undefined;
      listeners.get("fetch")!({
        request: { method: "GET", mode: "no-cors", url: `https://wisp.invalid${pathname}` },
        respondWith: (response: Promise<Response>) => (answer = response),
      });
      return answer;
    },
  };
}

describe("web service worker", () => {
  it("reuses unchanged hashed assets while fetching the new shell and missing chunks", async () => {
    const worker = await startOffline(["/assets/shared.js", "/assets/new.js"]);
    expect(worker.added).not.toContain("/assets/shared.js");
    expect(worker.added).toEqual(expect.arrayContaining(["/", "/manifest.webmanifest", "/assets/new.js"]));
    expect(await (await worker.fetchFile("/assets/shared.js"))?.text()).toBe("previous build");
  });

  it("opens the cached app within a second and keeps a late network update", async () => {
    vi.useFakeTimers();
    try {
      const network = Promise.withResolvers<Response>();
      const worker = await startOffline([], network.promise);
      const { answer, refresh } = worker.navigate();
      await vi.advanceTimersByTimeAsync(1000);
      network.resolve(new Response("updated"));
      expect(await (await answer).text()).toBe("/");
      await refresh;
      expect(await worker.stored.get("/")?.text()).toBe("updated");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the splash's icon with no network", async () => {
    const worker = await startOffline();
    expect(worker.added).toContain("/apple-touch-icon.png");
    const response = await worker.fetchFile("/apple-touch-icon.png");
    expect(await response?.text()).toBe("/apple-touch-icon.png");
  });

  it("leaves API responses out of the cache", async () => {
    const worker = await startOffline();
    expect(await worker.fetchFile("/api/conversations")).toBeUndefined();
  });
});
