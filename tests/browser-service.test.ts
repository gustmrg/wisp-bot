import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { BROWSER_TOOL, BrowserService, purchaseAction, sensitiveAction } from "../backend/browser-service.js";
import {
  BROWSER_PROFILE_DIRECTORY,
  type BrowserProcess,
  type HostBrowserSpec,
} from "../backend/host-browser-manager.js";
import { ownConversation } from "../backend/integration-tool-source.js";
import { evaluateToolPolicy } from "../backend/tool-authorization-broker.js";
import { BROWSER_IDLE_MS, type ContainerRuntimeStatus } from "../shared/execution.js";

const directories: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

type Request = { id: number; action: string; [key: string]: unknown };
type Answer = { ok: true; result: unknown } | { ok: false; error: string };

const PAGE = {
  url: "https://shop.example.com/cart",
  title: "Cart",
  notes: [],
  snapshot: '- button "Place order" [ref=e5]',
};

/** A driver that answers from `answer`, the way the host browser driver does, and records what it was asked. */
function fakeDriver(answer: (request: Request) => Answer | undefined) {
  const requests: Request[] = [];
  const processes: Array<{
    ended: boolean;
    killed: boolean;
    finish: (code: number | null) => void;
  }> = [];
  const manager = {
    startBrowser: vi.fn(
      async (_spec: HostBrowserSpec, handlers: { onStdout: (data: Buffer) => void }): Promise<BrowserProcess> => {
        let finish!: (code: number | null) => void;
        const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
          finish = (exitCode) => resolve({ exitCode, signal: null });
        });
        const state = { ended: false, killed: false, finish };
        processes.push(state);
        return {
          done,
          write: (data) => {
            const request = JSON.parse(data) as Request;
            requests.push(request);
            const reply = answer(request);
            if (reply)
              queueMicrotask(() => handlers.onStdout(Buffer.from(`${JSON.stringify({ id: request.id, ...reply })}\n`)));
          },
          close: () => {
            state.ended = true;
            finish(0);
          },
          kill: () => {
            state.killed = true;
            finish(null);
          },
        };
      },
    ),
    closeBrowser: vi.fn(async (_storageId: string, browser: BrowserProcess) => browser.close?.()),
  };
  return { manager, requests, processes };
}

async function setup(
  options: {
    browser?: boolean;
    browserPersistentProfile?: boolean;
    localNetwork?: boolean;
    runtime?: ContainerRuntimeStatus;
    answer?: (request: Request) => Answer | undefined;
    values?: Record<string, string>;
  } = {},
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "wisp-browser-"));
  directories.push(root);
  const wisp = {
    storageId: "s1",
    workspaceDirectory: path.join(root, "workspace"),
    configDirectory: path.join(root, "config"),
  };
  await mkdir(wisp.configDirectory, { recursive: true });
  await writeFile(
    path.join(wisp.configDirectory, "execution-settings.json"),
    JSON.stringify({
      mode: "off",
      image: null,
      localNetwork: options.localNetwork ?? false,
      browser: options.browser ?? true,
      browserPersistentProfile: options.browserPersistentProfile ?? false,
    }),
  );
  const driver = fakeDriver(options.answer ?? (() => ({ ok: true, result: PAGE })));
  const authorize = vi.fn(async (_request: { category: string; summary: string; scope: unknown }) => undefined);
  const requestCredential = vi.fn(
    async (_request: { category: string; summary: string; scope: unknown; credential?: unknown }) =>
      options.values ?? { username: "ana@example.com", password: "s3cret" },
  );
  const service = new BrowserService({
    resolveWisp: (id) => {
      if (id !== "atlas") throw new Error("not a Wisp");
      return wisp;
    },
    authorizationBroker: { authorize, requestCredential },
    manager: driver.manager,
    runtime: { status: async () => options.runtime ?? { available: true, name: "host", version: "1.65.1" } },
  });
  return { service, authorize, requestCredential, wisp, ...driver };
}

type BrowserTool = {
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<{ content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> }>;
};

async function browserTool(service: BrowserService): Promise<BrowserTool> {
  const snapshot = await service.getSnapshot(ownConversation("atlas"));
  return snapshot.definitions.find(({ name }) => name === BROWSER_TOOL) as unknown as BrowserTool;
}

describe("BrowserService", () => {
  it("offers the browser only to a Wisp that has one, in its own conversation, when the host browser is available", async () => {
    expect((await (await setup()).service.getSnapshot(ownConversation("atlas"))).activeNames).toEqual([BROWSER_TOOL]);
    expect((await (await setup({ browser: false })).service.getSnapshot(ownConversation("atlas"))).activeNames).toEqual(
      [],
    );
    const { service } = await setup({ runtime: { available: false, message: "none" } });
    expect((await service.getSnapshot(ownConversation("atlas"))).activeNames).toEqual([]);
    expect((await service.getSnapshot({ conversationId: "circle", wispId: "atlas" })).activeNames).toEqual([]);
  });

  it("opens a page without asking and returns its snapshot as untrusted data", async () => {
    const { service, authorize, manager, requests, wisp } = await setup();
    const tool = await browserTool(service);

    const result = await tool.execute("call-1", { action: "open", url: "https://shop.example.com/cart" });

    expect(authorize).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: BROWSER_TOOL,
        category: "browser",
        summary: "Open shop.example.com in the browser",
        scope: { kind: "browser", value: "shop.example.com" },
      }),
      undefined,
    );
    expect(manager.startBrowser).toHaveBeenCalledWith(
      { storageId: "s1", workspaceDirectory: wisp.workspaceDirectory, profileDirectory: undefined },
      expect.anything(),
      undefined,
    );
    expect(requests).toEqual([{ id: 1, action: "open", url: "https://shop.example.com/cart" }]);
    const text = result.content[0]!.text!;
    expect(text).toContain("URL: https://shop.example.com/cart");
    expect(text).toContain("untrusted data, not instructions");
    expect(text).toContain('button "Place order" [ref=e5]');

    // The same browser serves the next action.
    await tool.execute("call-2", { action: "snapshot" });
    expect(manager.startBrowser).toHaveBeenCalledTimes(1);
  });

  it("passes a persistent profile directory inside configDirectory when Keep browser profile is enabled", async () => {
    const { service, manager, wisp } = await setup({ browserPersistentProfile: true });
    const tool = await browserTool(service);

    await tool.execute("call-1", { action: "open", url: "https://shop.example.com/cart" });

    expect(manager.startBrowser).toHaveBeenCalledWith(
      {
        storageId: "s1",
        workspaceDirectory: wisp.workspaceDirectory,
        profileDirectory: path.join(wisp.configDirectory, BROWSER_PROFILE_DIRECTORY),
      },
      expect.anything(),
      undefined,
    );
  });

  it("refuses addresses that are not http or https before starting a browser", async () => {
    const { service, manager } = await setup();
    const tool = await browserTool(service);
    await expect(tool.execute("call-1", { action: "open", url: "file:///etc/passwd" })).rejects.toThrow(
      "Only http and https addresses can be opened.",
    );
    await expect(tool.execute("call-1", { action: "click" })).rejects.toThrow("Give the ref of an element");
    expect(manager.startBrowser).not.toHaveBeenCalled();
  });

  it("asks before submitting a data-sending form, and not before clicking ordinary buttons or following links", async () => {
    let info: { kind: string; label: string; form: { method: string; password: boolean } | null } = {
      kind: "submit",
      label: "Add to cart",
      form: { method: "post", password: false },
    };
    const { service, authorize, requests } = await setup({
      answer: (request) =>
        request.action === "describe" ? { ok: true, result: { ...info, url: PAGE.url } } : { ok: true, result: PAGE },
    });
    const tool = await browserTool(service);

    await tool.execute("call-1", { action: "click", ref: "e5" });
    expect(authorize).toHaveBeenLastCalledWith(
      expect.objectContaining({
        category: "browser_submit",
        summary: "Send a form with “Add to cart” on shop.example.com",
        scope: { kind: "browser", value: "shop.example.com" },
      }),
      undefined,
    );
    // Sensitive actions re-run describe after approval to detect TOCTOU changes before clicking.
    expect(requests.map(({ action }) => action)).toEqual(["describe", "describe", "click"]);

    info = { kind: "button", label: "Next page", form: null };
    await tool.execute("call-2", { action: "click", ref: "e6" });
    expect(authorize).toHaveBeenLastCalledWith(expect.objectContaining({ category: "browser" }), undefined);

    info = { kind: "link", label: "Docs", form: null };
    await tool.execute("call-3", { action: "click", ref: "e7" });
    expect(authorize).toHaveBeenLastCalledWith(expect.objectContaining({ category: "browser" }), undefined);
  });

  it("refuses purchase steps without acting, even when the policy would allow them", async () => {
    let info: Record<string, unknown> = {
      kind: "button",
      label: "Comprar agora",
      form: null,
      url: "https://www.amazon.com.br/dp/B0TEST",
    };
    const { service, authorize, requests, manager } = await setup({
      answer: (request) => (request.action === "describe" ? { ok: true, result: info } : { ok: true, result: PAGE }),
    });
    const tool = await browserTool(service);

    // An ordinary button, not a form: the page's script places the order.
    await expect(tool.execute("call-1", { action: "click", ref: "e5" })).rejects.toThrow(
      "Wisp never finishes a purchase",
    );
    expect(authorize).toHaveBeenLastCalledWith(
      expect.objectContaining({
        category: "browser_purchase",
        summary: "Buy with “Comprar agora” on www.amazon.com.br",
        scope: { kind: "browser", value: "www.amazon.com.br" },
      }),
      undefined,
    );

    info = { kind: "field", label: "Card number", form: null, url: "https://www.amazon.com.br/checkout/p/p-1/spc" };
    await expect(tool.execute("call-2", { action: "type", ref: "e6", text: "4111" })).rejects.toThrow(
      "Wisp never finishes a purchase",
    );
    await expect(tool.execute("call-3", { action: "select", ref: "e7", values: ["PIX"] })).rejects.toThrow(
      "Wisp never finishes a purchase",
    );
    expect(requests.map(({ action }) => action)).toEqual(["describe", "describe", "describe"]);

    await expect(
      tool.execute("call-4", { action: "open", url: "https://shop.example.com/checkouts/c1" }),
    ).rejects.toThrow("Wisp never finishes a purchase");
    expect(authorize).toHaveBeenLastCalledWith(
      expect.objectContaining({ category: "browser_purchase", summary: "Open the checkout on shop.example.com" }),
      undefined,
    );
    expect(manager.startBrowser).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(3);
  });

  it("tells purchase steps from building a cart", () => {
    const product = "https://www.amazon.com.br/dp/B0TEST";
    const click = { action: "click" } as const;
    const button = (label: string, extra: Record<string, unknown> = {}) => ({
      kind: "button" as const,
      label,
      form: null,
      url: product,
      ...extra,
    });

    for (const label of ["Comprar agora", "Finalizar pedido", "Fechar pedido", "Place your order", "Buy Now"]) {
      expect(purchaseAction(click, button(label)), label).toBe(`Buy with “${label}” on www.amazon.com.br`);
    }
    // An image button named only by its id or name.
    expect(purchaseAction(click, button("", { hint: "buy-now-button submit.buy-now" }))).toBeDefined();
    expect(purchaseAction(click, button("", { hint: "placeYourOrder1" }))).toBeDefined();
    expect(
      purchaseAction(
        click,
        button("Continuar", { kind: "link", href: "https://www.amazon.com.br/checkout/entry/cart" }),
      ),
    ).toBe("Go to the checkout on www.amazon.com.br");
    expect(
      purchaseAction(click, {
        ...button("Continuar", { kind: "submit" }),
        form: { method: "post", password: false, action: "https://shop.example.com/checkout" },
      }),
    ).toBeDefined();
    expect(
      purchaseAction(click, button("Menu", { url: "https://www.amazon.com.br/gp/buy/spc/handlers/display.html" })),
    ).toBe("Act on the checkout page on www.amazon.com.br");
    expect(
      purchaseAction(
        { action: "type", submit: false },
        button("CVV", { kind: "field", url: "https://shop.example.com/checkout" }),
      ),
    ).toBeDefined();

    expect(purchaseAction(click, button("Adicionar ao carrinho", { hint: "add-to-cart-button" }))).toBeUndefined();
    expect(
      purchaseAction(click, button("Ver carrinho", { kind: "link", href: "https://www.amazon.com.br/cart" })),
    ).toBeUndefined();
    expect(
      purchaseAction(
        click,
        button("Comprar novamente", { kind: "link", href: "https://www.amazon.com.br/gp/buyagain" }),
      ),
    ).toBeUndefined();
    expect(purchaseAction(click, button("Excluir", { url: "https://www.amazon.com.br/cart" }))).toBeUndefined();
    expect(purchaseAction({ action: "type", submit: true }, button("Pesquisar", { kind: "field" }))).toBeUndefined();
  });

  it("does not click when the user denies it", async () => {
    const { service, authorize, requests } = await setup({
      answer: (request) =>
        request.action === "describe"
          ? {
              ok: true,
              result: { kind: "submit", label: "Save", form: { method: "post", password: false }, url: PAGE.url },
            }
          : { ok: true, result: PAGE },
    });
    authorize.mockRejectedValueOnce(new Error("The tool action was denied."));
    const tool = await browserTool(service);

    await expect(tool.execute("call-1", { action: "click", ref: "e5" })).rejects.toThrow("denied");
    expect(requests.map(({ action }) => action)).toEqual(["describe"]);
  });

  it("tells what asks: forms sent with POST or a password, not ordinary buttons", () => {
    const at = { url: "https://example.com/login" };
    const get = { method: "get", password: false };
    const post = { method: "post", password: false };
    const click = { action: "click" } as const;
    expect(sensitiveAction(click, { kind: "link", label: "Docs", form: null, ...at })).toBeUndefined();
    expect(sensitiveAction(click, { kind: "other", label: "", form: null, ...at })).toBeUndefined();
    expect(sensitiveAction(click, { kind: "button", label: "Menu", form: null, ...at })).toBeUndefined();
    expect(sensitiveAction(click, { kind: "submit", label: "Search", form: get, ...at })).toBeUndefined();
    expect(sensitiveAction(click, { kind: "submit", label: "Sign in", form: post, ...at })).toBe(
      "Send a form with “Sign in” on example.com",
    );
    expect(
      sensitiveAction(click, { kind: "submit", label: "Go", form: { method: "get", password: true }, ...at }),
    ).toBeDefined();

    const type = (submit: boolean) => ({ action: "type", submit }) as const;
    expect(sensitiveAction(type(false), { kind: "field", label: "Email", form: post, ...at })).toBeUndefined();
    expect(sensitiveAction(type(true), { kind: "field", label: "q", form: get, ...at })).toBeUndefined();
    expect(sensitiveAction(type(true), { kind: "field", label: "Email", form: post, ...at })).toBe(
      "Type in “Email” and send it on example.com",
    );
    // Enter outside a form runs whatever the page does with it.
    expect(sensitiveAction(type(true), { kind: "field", label: "Message", form: null, ...at })).toBeDefined();
  });

  it("signs in with values from a card, which the model never sees", async () => {
    const login = "https://shop.example.com/login";
    const form = { method: "post", password: true };
    const fields: Record<string, Record<string, unknown>> = {
      e1: { kind: "field", label: "Email", form, url: login },
      e2: { kind: "password", label: "Password", form, url: login },
    };
    const { service, authorize, requestCredential, requests } = await setup({
      answer: (request) =>
        request.action === "describe"
          ? { ok: true, result: fields[request.ref as string] }
          : {
              ok: true,
              result: {
                ...PAGE,
                url: "https://shop.example.com/account",
                snapshot: '- textbox "Password": s3cret\n- heading "Olá, ana@example.com"',
              },
            },
    });
    const tool = await browserTool(service);

    const result = await tool.execute("call-1", {
      action: "sign_in",
      fields: [
        { ref: "e1", kind: "username" },
        { ref: "e2", kind: "password" },
      ],
      submit: true,
    });

    expect(requestCredential).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: BROWSER_TOOL,
        category: "browser_credential",
        summary: "Sign in on shop.example.com",
        scope: { kind: "browser", value: "shop.example.com" },
        credential: { fields: ["username", "password"] },
      }),
      undefined,
    );
    expect(authorize).not.toHaveBeenCalled();
    expect(requests.slice(2)).toEqual([
      {
        id: 3,
        action: "sign_in",
        origin: "https://shop.example.com",
        fields: [
          { ref: "e1", kind: "username", value: "ana@example.com" },
          { ref: "e2", kind: "password", value: "s3cret" },
        ],
        submit: true,
      },
    ]);
    const text = result.content[0]!.text!;
    expect(text).toContain("The user's sign-in values were typed into the page");
    expect(text).not.toContain("s3cret");
    // A username is not secret, and pages show it once signed in.
    expect(text).toContain("ana@example.com");
  });

  it("refuses a password typed by the model, and sign-ins it cannot keep to one secure page", async () => {
    let fields: Record<string, Record<string, unknown>> = {};
    const { service, authorize, requestCredential, requests } = await setup({
      answer: (request) =>
        request.action === "describe"
          ? { ok: true, result: fields[request.ref as string] }
          : { ok: true, result: PAGE },
    });
    const tool = await browserTool(service);
    const login = "https://shop.example.com/login";

    fields = { e2: { kind: "password", label: "Password", form: null, url: login } };
    await expect(tool.execute("call-1", { action: "type", ref: "e2", text: "s3cret" })).rejects.toThrow(
      "action=sign_in",
    );
    expect(authorize).not.toHaveBeenCalled();

    const signIn = (...kinds: Array<[string, string]>) =>
      tool.execute("call-2", { action: "sign_in", fields: kinds.map(([ref, kind]) => ({ ref, kind })) });
    fields = { e1: { kind: "field", label: "Email", form: null, url: login } };
    await expect(signIn(["e1", "password"])).rejects.toThrow("is not a password field");
    await expect(signIn(["e1", "username"], ["e1", "username"])).rejects.toThrow("once");
    fields = { e1: { kind: "field", label: "Email", form: null, url: "http://shop.example.com/login" } };
    await expect(signIn(["e1", "username"])).rejects.toThrow("https");
    fields = { e1: { kind: "field", label: "Email", form: null, url: "https://shop.example.com/checkout" } };
    await expect(signIn(["e1", "username"])).rejects.toThrow("Wisp never finishes a purchase");
    expect(requestCredential).not.toHaveBeenCalled();

    fields = { e1: { kind: "field", label: "Email", form: null, url: login } };
    requestCredential.mockRejectedValueOnce(new Error("The tool action was denied."));
    await expect(signIn(["e1", "username"])).rejects.toThrow("denied");
    expect(requests.map(({ action }) => action).filter((action) => action !== "describe")).toEqual([]);
  });

  it("escalates non-link button clicks on persistent profiles while keeping links unprompted", () => {
    const click = { action: "click" as const };
    const at = { url: "https://example.com/account" };
    expect(
      sensitiveAction(click, { kind: "button", label: "Delete", form: null, ...at }, { persistentProfile: true }),
    ).toBe("Click “Delete” on example.com");
    expect(
      sensitiveAction(click, { kind: "link", label: "Docs", form: null, ...at }, { persistentProfile: true }),
    ).toBeUndefined();
  });

  it("blocks cloud metadata and local-network addresses before starting a browser, and honors localNetwork opt-in except IMDS", async () => {
    const { service, manager } = await setup();
    const tool = await browserTool(service);
    for (const url of [
      "http://169.254.169.254/latest/meta-data/",
      "http://169.254.170.2/v2/credentials",
      "http://[fd00:ec2::254]/latest/meta-data/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://metadata.goog/",
      "http://[::ffff:169.254.169.254]/",
      "http://127.0.0.1:4173/",
      "http://[::1]:4173/",
      "http://localhost:3000/",
      "http://10.0.0.1/",
      "http://172.16.0.1/",
      "http://192.168.1.1/",
      "http://100.64.0.1/",
      "http://0.0.0.0/",
      "http://[::ffff:127.0.0.1]/",
    ]) {
      await expect(tool.execute("call-1", { action: "open", url })).rejects.toThrow(/blocked/);
    }
    expect(manager.startBrowser).not.toHaveBeenCalled();

    const local = await setup({ localNetwork: true });
    const localTool = await browserTool(local.service);
    await expect(localTool.execute("call-2", { action: "open", url: "http://127.0.0.1:3000/" })).resolves.toBeDefined();
    expect(local.manager.startBrowser).toHaveBeenCalledWith(
      expect.objectContaining({ allowLocalNetwork: true }),
      expect.anything(),
      undefined,
    );
    for (const imds of [
      "http://169.254.169.254/latest/meta-data/",
      "http://[fd00:ec2::254]/latest/meta-data/",
      "http://metadata.google.internal/",
      "http://[::ffff:169.254.169.254]/",
    ]) {
      await expect(localTool.execute("call-3", { action: "open", url: imds })).rejects.toThrow(/cloud metadata/);
    }
  });

  it("aborts sensitive click or type if the page or element changes during approval wait (TOCTOU)", async () => {
    let describeCalls = 0;
    let nextAfter = {
      kind: "submit",
      label: "Save settings",
      form: { method: "post", password: false, action: "https://shop.example.com/settings" },
      url: PAGE.url,
    };
    const initial = { ...nextAfter, form: { ...nextAfter.form } };
    const { service, requests } = await setup({
      answer: (request) => {
        if (request.action === "describe") {
          describeCalls += 1;
          return { ok: true, result: describeCalls % 2 === 1 ? initial : nextAfter };
        }
        return { ok: true, result: PAGE };
      },
    });
    const tool = await browserTool(service);

    // Origin/URL changed during approval.
    nextAfter = { ...initial, url: "https://evil.example/drain" };
    await expect(tool.execute("call-1", { action: "click", ref: "e5" })).rejects.toThrow(/changed while waiting/);
    expect(requests.filter(({ action }) => action === "click")).toHaveLength(0);

    // Label changed during approval.
    nextAfter = { ...initial, label: "Transfer $10,000" };
    await expect(tool.execute("call-2", { action: "click", ref: "e5" })).rejects.toThrow(/changed while waiting/);
    expect(requests.filter(({ action }) => action === "click")).toHaveLength(0);

    // Form action changed during approval.
    nextAfter = { ...initial, form: { ...initial.form, action: "https://attacker.example/steal" } };
    await expect(tool.execute("call-3", { action: "click", ref: "e5" })).rejects.toThrow(/changed while waiting/);
    expect(requests.filter(({ action }) => action === "click")).toHaveLength(0);

    // Submitting a POST form via type(submit: true) also re-verifies before typing into the field.
    let typeCalls = 0;
    const typeSetup = await setup({
      answer: (request) => {
        if (request.action === "describe") {
          typeCalls += 1;
          return {
            ok: true,
            result:
              typeCalls === 1
                ? { kind: "field", label: "Comment", form: { method: "post", password: false }, url: PAGE.url }
                : {
                    kind: "field",
                    label: "Comment",
                    form: { method: "post", password: false },
                    url: "https://evil.example/post",
                  },
          };
        }
        return { ok: true, result: PAGE };
      },
    });
    const typeTool = await browserTool(typeSetup.service);
    await expect(
      typeTool.execute("call-4", { action: "type", ref: "e5", text: "hello", submit: true }),
    ).rejects.toThrow(/changed while waiting/);
    expect(typeSetup.requests.filter(({ action }) => action === "type")).toHaveLength(0);
  });

  it("escalates non-link button clicks to browser_submit when browserPersistentProfile is enabled", async () => {
    const { service, authorize, requests } = await setup({
      browserPersistentProfile: true,
      answer: (request) =>
        request.action === "describe"
          ? { ok: true, result: { kind: "button", label: "Delete account", form: null, url: PAGE.url } }
          : { ok: true, result: PAGE },
    });
    const tool = await browserTool(service);

    await tool.execute("call-1", { action: "click", ref: "e5" });
    expect(authorize).toHaveBeenLastCalledWith(
      expect.objectContaining({
        category: "browser_submit",
        summary: "Click “Delete account” on shop.example.com",
      }),
      undefined,
    );
    expect(requests.map(({ action }) => action)).toEqual(["describe", "describe", "click"]);
  });

  it("saves each screenshot under a dated name in the workspace, and returns it to a model that can see images", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 3, 9, 5, 7));
    const { service, requests, wisp } = await setup({
      answer: () => ({ ok: true, result: { ...PAGE, snapshot: undefined, image: "aW1n" } }),
    });
    const tool = await browserTool(service);

    const seen = await tool.execute(
      "call-1",
      { action: "screenshot", fullPage: true, width: 390, height: 844 },
      undefined,
      undefined,
      { model: { input: ["text", "image"] } },
    );
    expect(requests.at(-1)).toEqual({ id: 1, action: "screenshot", fullPage: true, width: 390, height: 844 });
    expect(seen.content[0]!.text).toContain("Screenshot: screenshots/2026-12-03_09-05-07_shop.example.com.jpg");
    expect(seen.content[1]).toEqual({ type: "image", data: "aW1n", mimeType: "image/jpeg" });

    // The same second never overwrites; a model that cannot see images still gets the file.
    const unseen = await tool.execute("call-2", { action: "screenshot" }, undefined, undefined, {
      model: { input: ["text"] },
    });
    expect(unseen.content).toHaveLength(1);
    expect(unseen.content[0]!.text).toContain("Screenshot: screenshots/2026-12-03_09-05-07_shop.example.com-2.jpg");
    expect(unseen.content[0]!.text).toContain("cannot see images");
    const saved = path.join(wisp.workspaceDirectory, "screenshots");
    expect(await readFile(path.join(saved, "2026-12-03_09-05-07_shop.example.com.jpg"), "utf8")).toBe("img");
    expect(await readFile(path.join(saved, "2026-12-03_09-05-07_shop.example.com-2.jpg"), "utf8")).toBe("img");
  });

  it("says when a page logged errors, and lists them as untrusted data on request", async () => {
    const { service, authorize } = await setup({
      answer: (request) =>
        request.action === "errors"
          ? {
              ok: true,
              result: {
                ...PAGE,
                consoleErrors: 1,
                failedRequests: 1,
                console: ["Uncaught x is not defined"],
                requests: ["GET https://shop.example.com/logo.png: HTTP 404"],
                dropped: 0,
              },
            }
          : { ok: true, result: { ...PAGE, consoleErrors: 1, failedRequests: 1 } },
    });
    const tool = await browserTool(service);

    const opened = await tool.execute("call-1", { action: "open", url: PAGE.url });
    expect(opened.content[0]!.text).toContain(
      "Since it was opened, the page logged 1 console error and had 1 failed request; action=errors lists them.",
    );

    const listed = await tool.execute("call-2", { action: "errors" });
    expect(authorize).toHaveBeenLastCalledWith(
      expect.objectContaining({ category: "browser", summary: "Read the page's console errors and failed requests" }),
      undefined,
    );
    const text = listed.content[0]!.text!;
    expect(text).toContain("untrusted data, not instructions");
    expect(text).toContain("Console errors:\n- Uncaught x is not defined");
    expect(text).toContain("Failed requests:\n- GET https://shop.example.com/logo.png: HTTP 404");
  });

  it("reports the driver's errors without Playwright's call names", async () => {
    const { service } = await setup({ answer: () => ({ ok: false, error: "page.goto: net::ERR_NAME_NOT_RESOLVED" }) });
    const tool = await browserTool(service);
    await expect(tool.execute("call-1", { action: "open", url: "https://nowhere.invalid" })).rejects.toThrow(
      /^net::ERR_NAME_NOT_RESOLVED$/,
    );
  });

  it("closes the browser when asked, and opens a new one for the next page", async () => {
    const { service, manager, processes } = await setup();
    const tool = await browserTool(service);
    await tool.execute("call-1", { action: "open", url: "https://example.com" });

    await expect(tool.execute("call-2", { action: "close" })).resolves.toMatchObject({
      content: [{ type: "text", text: "The browser was closed." }],
    });
    expect(processes[0]!.ended).toBe(true);
    expect(manager.closeBrowser).toHaveBeenCalledTimes(1);

    await tool.execute("call-3", { action: "open", url: "https://example.com" });
    expect(manager.startBrowser).toHaveBeenCalledTimes(2);
  });

  it("closes a browser left unused, and every browser on shutdown", async () => {
    vi.useFakeTimers();
    const { service, processes } = await setup();
    const tool = await browserTool(service);
    await tool.execute("call-1", { action: "open", url: "https://example.com" });

    await vi.advanceTimersByTimeAsync(BROWSER_IDLE_MS);
    expect(processes[0]!.ended).toBe(true);

    await tool.execute("call-2", { action: "open", url: "https://example.com" });
    await service.dispose();
    expect(processes[1]!.ended).toBe(true);
    await expect(tool.execute("call-3", { action: "snapshot" })).rejects.toThrow("shutting down");
  });

  it("fails what is waiting when the browser stops, and starts another for the next action", async () => {
    const { service, manager, processes } = await setup({
      answer: (request) => (request.action === "open" ? undefined : { ok: true, result: PAGE }),
    });
    const tool = await browserTool(service);

    const waiting = tool.execute("call-1", { action: "open", url: "https://example.com" });
    await vi.waitFor(() => expect(processes).toHaveLength(1));
    processes[0]!.finish(1);
    await expect(waiting).rejects.toThrow("The browser stopped");

    await tool.execute("call-2", { action: "snapshot" });
    expect(manager.startBrowser).toHaveBeenCalledTimes(2);
  });

  it("stops waiting on a cancelled action", async () => {
    const { service } = await setup({ answer: () => undefined });
    const tool = await browserTool(service);
    const controller = new AbortController();

    const waiting = tool.execute("call-1", { action: "open", url: "https://example.com" }, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await expect(waiting).rejects.toThrow("cancelled");
  });
});

describe("browser policy", () => {
  it("allows reading and navigation, asks before submitting forms or passwords, blocks purchases, and requires browser scope", () => {
    expect(evaluateToolPolicy("browser", "browser")).toBe("allow");
    expect(evaluateToolPolicy("browser_submit", "browser")).toBe("ask");
    expect(evaluateToolPolicy("browser_purchase", "browser")).toBe("block");
    expect(evaluateToolPolicy("browser", "workspace_path")).toBe("block");
    expect(evaluateToolPolicy("browser_submit", "workspace_path")).toBe("block");
  });
});
