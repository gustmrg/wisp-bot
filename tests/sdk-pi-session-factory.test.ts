import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ConversationAgentContext, WispMemoryAccess } from "../backend/conversation-agent.js";
import { WispBackendError } from "../backend/backend-error.js";
import { MemoryError, MemoryStore, renderMemoryForPrompt } from "../backend/memory/index.js";
import type { CommandsOff, IntegrationToolSource } from "../backend/integration-tool-source.js";
import { snapshotRevision } from "../backend/integration-tool-source.js";
import type { ModelRuntimeLike } from "../backend/model-service.js";
import type { PluginToolSource } from "../backend/plugin-types.js";
import { WORKSPACE_SETTINGS_FILE } from "../backend/workspace-service.js";
import { buildPdf } from "../server/sample-pdf.js";

const sdk = vi.hoisted(() => {
  const session = {
    isIdle: true,
    sessionFile: "/sessions/concrete.jsonl",
    sessionId: "pi-session-id",
    messages: [],
    sessionManager: { getEntries: () => [], getBranch: () => [] },
    agent: { streamFunction: vi.fn() },
    subscribe: vi.fn(() => () => undefined),
    prompt: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
    waitForIdle: vi.fn(async () => undefined),
    reload: vi.fn(async () => undefined),
    setModel: vi.fn(async () => undefined),
    getActiveToolNames: vi.fn(() => [
      "read",
      "grep",
      "find",
      "ls",
      "edit",
      "write",
      "search_history",
      "use_skill",
      "save_skill",
    ]),
    setActiveToolsByName: vi.fn(),
    dispose: vi.fn(),
  };
  return {
    session,
    createAgentSession: vi.fn(async () => ({ session })),
    loaderOptions: [] as unknown[],
    loaderReload: vi.fn(async () => undefined),
    open: vi.fn(() => ({ kind: "open", getEntries: () => [], appendCustomEntry: vi.fn() })),
    continueRecent: vi.fn(() => ({ kind: "continue", getSessionFile: () => undefined })),
    createSession: vi.fn(() => ({ kind: "create", getEntries: () => [], appendCustomEntry: vi.fn() })),
    settings: vi.fn(() => ({ kind: "settings" })),
    toolExecute: vi.fn(async () => ({ content: [{ type: "text", text: "ok" }], details: {} })),
  };
});

function toolDefinition(name: string) {
  return {
    name,
    label: name,
    description: name,
    parameters: {},
    execute: sdk.toolExecute,
  };
}

vi.mock("@earendil-works/pi-coding-agent", () => ({
  VERSION: "0.84.4",
  createAgentSession: sdk.createAgentSession,
  DefaultResourceLoader: class {
    constructor(options: unknown) {
      sdk.loaderOptions.push(options);
    }
    reload = sdk.loaderReload;
  },
  SessionManager: {
    open: sdk.open,
    continueRecent: sdk.continueRecent,
    create: sdk.createSession,
  },
  SettingsManager: { inMemory: sdk.settings },
  createReadToolDefinition: () => toolDefinition("read"),
  createGrepToolDefinition: () => toolDefinition("grep"),
  createFindToolDefinition: () => toolDefinition("find"),
  createLsToolDefinition: () => toolDefinition("ls"),
  createEditToolDefinition: () => toolDefinition("edit"),
  createWriteToolDefinition: () => toolDefinition("write"),
  createToolSearchExtension: () => () => undefined,
}));

import {
  excludeOpenRouterReasoning,
  sanitizeWorkspacePath,
  SdkPiSessionFactory,
} from "../backend/pi-session-factory.js";

/** Adapts the legacy sync plugin tool source into the async snapshot source. */
function toToolSource(pluginTools: PluginToolSource): IntegrationToolSource {
  return {
    async getSnapshot(scope) {
      const definitions = pluginTools.getTools(scope);
      const activeNames = await pluginTools.getActiveToolNames(scope.wispId);
      return { definitions, metadata: [], activeNames, revision: snapshotRevision(activeNames) };
    },
  };
}

describe("SdkPiSessionFactory", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sdk.session.getActiveToolNames.mockImplementation(() => [
      "read",
      "grep",
      "find",
      "ls",
      "edit",
      "write",
      "search_history",
      "use_skill",
      "save_skill",
    ]);
    sdk.session.setActiveToolsByName.mockReset();
    sdk.loaderOptions.length = 0;
  });

  it("restores the persisted session with explicit model, resources, and policy-wrapped tools", async () => {
    sdk.session.getActiveToolNames.mockReturnValueOnce(["read", "grep", "find", "ls", "edit"]);
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-pi-sdk-"));
    const sessionFile = path.join(directory, "persisted.jsonl");
    await writeFile(sessionFile, "session", "utf8");
    const savePiSessionIdentity = vi.fn(async () => undefined);
    const model = { provider: "provider", id: "model" };
    const runtime = {
      hasConfiguredAuth: vi.fn(() => true),
      getModel: vi.fn(() => model),
    } as unknown as ModelRuntimeLike;
    const context: ConversationAgentContext = {
      conversationId: "one",
      sessionId: "app-session",
      name: "Research Wisp",
      wispId: "one",
      role: "Finance",
      soul: "# Identity\nYou are a financial advisor who explains markets clearly.",
      userName: "John",
      memory: {
        render: async () =>
          "### USER.md · 2% of 1,500 characters\n- [m1] Backend developer.\n- [m2] Prefers concise answers.",
      } as never,
      workspaceDirectory: path.join(directory, "workspace"),
      sessionDirectory: directory,
      configDirectory: path.join(directory, "config"),
      piSessionId: "pi-session-id",
      piSessionFile: sessionFile,
      savePiSessionIdentity,
      userTimeZone: () => "America/Sao_Paulo",
    };
    await mkdir(context.workspaceDirectory, { recursive: true });

    const authorize = vi.fn(async () => undefined);
    await new SdkPiSessionFactory(runtime, { authorize }).create(context, {
      providerId: "provider",
      modelId: "model",
    });

    expect(sdk.open).toHaveBeenCalledWith(sessionFile, directory, context.workspaceDirectory);
    expect(sdk.createAgentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: context.workspaceDirectory,
        agentDir: context.configDirectory,
        model,
        modelRuntime: runtime,
        tools: [
          "read",
          "grep",
          "find",
          "ls",
          "edit",
          "write",
          "search_history",
          "use_skill",
          "save_skill",
          "save_memory",
        ],
        excludeTools: ["bash", "powershell"],
        thinkingLevel: "off",
        customTools: expect.arrayContaining([
          expect.objectContaining({ name: "read" }),
          expect.objectContaining({ name: "grep" }),
          expect.objectContaining({ name: "find" }),
          expect.objectContaining({ name: "ls" }),
          expect.objectContaining({ name: "edit" }),
          expect.objectContaining({ name: "write" }),
        ]),
      }),
    );
    expect(sdk.session.setActiveToolsByName).toHaveBeenCalledWith([
      "read",
      "grep",
      "find",
      "ls",
      "edit",
      "write",
      "search_history",
      "use_skill",
      "save_skill",
      "save_memory",
    ]);
    expect(sdk.loaderOptions[0]).toEqual(
      expect.objectContaining({
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noContextFiles: true,
        extensionFactories: expect.arrayContaining([expect.objectContaining({ hidden: true })]),
      }),
    );
    const prompt = (sdk.loaderOptions[0] as { systemPromptOverride: () => string }).systemPromptOverride();
    expect(prompt).toContain("You are Research Wisp, a Wisp.");
    expect(prompt).not.toContain("a Wisp coding agent.");
    expect(prompt).toContain("## Identity and purpose / SOUL");
    expect(prompt).toContain("authoritative definition of your identity, expertise");
    expect(prompt).toContain("You are a financial advisor who explains markets clearly.");
    expect(prompt).toContain("Never dismiss it as fictional");
    expect(prompt).toContain("supersedes conflicting identity statements in the conversation history");
    expect(prompt).toContain("## Self-description");
    expect(prompt).toContain("directly and positively, without explaining how they were supplied");
    expect(prompt).toContain("Available workspace tools do not define your profession");
    expect(prompt).not.toContain("UI metadata");
    expect(prompt).not.toContain("coding agent");
    expect(prompt).toContain("Mention an operational limitation only when it materially affects the user's request");
    expect(prompt).toContain("## Relationship with the user");
    // Background and response preferences are memory now, added on every run instead.
    expect(prompt).not.toContain("## User profile");
    expect(prompt).toContain("3. The user's general response preferences, as saved under Memory.");
    expect(prompt).toContain('The user\'s preferred name is "John".');
    expect(prompt).toContain("do not force it or use their name in every response");
    expect(prompt).toContain("Never infer the user's name from paths, workspace metadata");
    expect(prompt).toContain("## Date and time");
    expect(prompt).toContain("call search_history before answering, asking them to repeat it");
    expect(prompt).toContain("## Operating and safety boundaries");
    expect(prompt).toContain("without confusing access limits with a lack of expertise");
    expect(prompt).toContain("must not weaken or override any rule in this section");
    expect(prompt).not.toContain("Description:");
    expect(prompt).toContain("You can read, create, and edit files inside this Wisp's workspace.");
    expect(prompt).toContain("must not execute shell commands");
    expect(prompt).toContain("first write one short sentence in the user's language");
    expect(prompt).toContain("Apart from that sentence, return only the final answer");
    expect(prompt).toContain("## Response style");
    expect(prompt).toContain("1. Explicit instructions in the user's current message.");
    expect(prompt).toContain("Configured role: Finance.");
    expect(prompt).toContain("2. Your identity and purpose, above.");
    expect(prompt).not.toContain("Tone:");
    expect(prompt).not.toContain("configured tone");
    expect(prompt).not.toContain("Be concise, factual");
    expect(savePiSessionIdentity).toHaveBeenCalledWith({
      sessionId: "pi-session-id",
      sessionFile: "/sessions/concrete.jsonl",
    });

    const options = sdk.createAgentSession.mock.calls[0]?.[0] as {
      customTools: Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }>;
    };
    const read = options.customTools.find(({ name }) => name === "read")!;
    await expect(read.execute("tool-1", { path: os.tmpdir() }, undefined, undefined, {})).rejects.toMatchObject({
      code: "invalid_request",
    });
    const outsideFile = path.join(directory, "outside.txt");
    await writeFile(outsideFile, "outside", "utf8");
    await symlink(outsideFile, path.join(context.workspaceDirectory, "escape.txt"));
    await expect(read.execute("tool-2", { path: "escape.txt" }, undefined, undefined, {})).rejects.toMatchObject({
      code: "invalid_request",
    });
    await writeFile(path.join(context.workspaceDirectory, "inside.txt"), "inside", "utf8");
    sdk.toolExecute.mockResolvedValueOnce({ content: [{ type: "text", text: "x".repeat(70_000) }], details: {} });
    const boundedResult = await read.execute("tool-3", { path: "inside.txt" }, undefined, undefined, {});
    expect((boundedResult as { content: Array<{ text: string }> }).content[0]?.text.length).toBeLessThanOrEqual(64_000);
    // Commands see the workspace at /workspace, so file tools read that path as the same file.
    await read.execute("tool-container-path", { path: "/workspace/inside.txt" }, undefined, undefined, {});
    expect(sdk.toolExecute).toHaveBeenLastCalledWith(
      "tool-container-path",
      expect.objectContaining({ path: await realpath(path.join(context.workspaceDirectory, "inside.txt")) }),
      undefined,
      undefined,
      {},
    );
    const write = options.customTools.find(({ name }) => name === "write")!;
    await expect(
      write.execute("tool-4", { path: "new.txt", content: "safe" }, undefined, undefined, {}),
    ).resolves.toBeDefined();
    expect(authorize).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "one",
        toolCallId: "tool-4",
        category: "create_file",
        summary: "Create new.txt",
      }),
      undefined,
    );
    expect(JSON.stringify(authorize.mock.calls)).not.toContain("safe");
    await expect(
      write.execute("tool-large", { path: "large.txt", content: "x".repeat(1_000_001) }, undefined, undefined, {}),
    ).rejects.toMatchObject({ code: "invalid_request" });
    const outsideDirectory = path.join(directory, "outside-directory");
    await mkdir(outsideDirectory);
    await symlink(outsideDirectory, path.join(context.workspaceDirectory, "escape-directory"));
    await expect(
      write.execute("tool-5", { path: "escape-directory/new.txt", content: "blocked" }, undefined, undefined, {}),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await symlink(
      path.join(directory, "missing-outside-directory"),
      path.join(context.workspaceDirectory, "broken-escape"),
    );
    await expect(
      write.execute("tool-6", { path: "broken-escape/new.txt", content: "blocked" }, undefined, undefined, {}),
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(sdk.toolExecute).toHaveBeenCalledTimes(3);
  });

  it("turns images into text with the image model when the Wisp's model cannot see them", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-pi-vision-"));
    const usage = { input: 900, output: 120, cacheRead: 0, cacheWrite: 0, totalTokens: 1_020, cost: { total: 0.001 } };
    const completeSimple = vi.fn(async () => ({
      role: "assistant",
      content: [{ type: "text", text: "Receipt total: 12.50" }],
      stopReason: "stop",
      usage,
    }));
    const runtime = {
      hasConfiguredAuth: vi.fn(() => true),
      getModel: vi.fn((providerId: string, modelId: string) => ({ provider: providerId, id: modelId, name: "Vision" })),
      getProvider: vi.fn(() => ({ name: "OpenAI" })),
      completeSimple,
    } as unknown as ModelRuntimeLike;
    const context: ConversationAgentContext = {
      conversationId: "one",
      sessionId: "app-session",
      name: "Atlas",
      wispId: "one",
      role: "Research",
      soul: "",
      workspaceDirectory: path.join(directory, "workspace"),
      sessionDirectory: directory,
      configDirectory: path.join(directory, "config"),
      piSessionId: null,
      piSessionFile: null,
    };
    await mkdir(context.workspaceDirectory, { recursive: true });
    await writeFile(path.join(context.workspaceDirectory, "receipt.png"), "png bytes");
    const imageResult = {
      content: [
        {
          type: "text",
          text: "Read image file [image/png]\n[Current model does not support images. The image will be omitted from this request.]",
        },
        { type: "image", data: "cG5n", mimeType: "image/png" },
      ],
      details: {},
    } as never;
    for (let read = 0; read < 4; read += 1) sdk.toolExecute.mockResolvedValueOnce(imageResult);
    let imageModel: { providerId: string; modelId: string } | null = { providerId: "openai", modelId: "vision" };
    await new SdkPiSessionFactory(
      runtime,
      { authorize: vi.fn(async () => undefined) },
      undefined,
      async () => imageModel,
    ).create(context, { providerId: "provider", modelId: "model" });
    const options = sdk.createAgentSession.mock.calls[0]?.[0] as {
      customTools: Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }>;
    };
    const read = options.customTools.find(({ name }) => name === "read")!;
    const session = sdk.createSession.mock.results[0]?.value as { appendCustomEntry: ReturnType<typeof vi.fn> };

    const onUpdate = vi.fn();
    const result = (await read.execute("image-1", { path: "receipt.png" }, undefined, onUpdate, {
      model: { input: ["text"] },
    })) as { content: Array<{ type: string; text?: string }>; details: { transcription?: unknown } };

    expect(result.content.map(({ type }) => type)).toEqual(["text", "text"]);
    expect(result.content[0]?.text).toBe("Read image file [image/png]");
    expect(result.content[1]?.text).toContain("Image transcribed by the image model Vision (OpenAI)");
    expect(result.content[1]?.text).toContain("Receipt total: 12.50");
    expect(result.details.transcription).toEqual({ model: "Vision (OpenAI)", status: "done", cached: false });
    expect(onUpdate).toHaveBeenCalledWith({ content: [], details: { activityLabel: "Reading with Vision (OpenAI)…" } });
    expect(session.appendCustomEntry).toHaveBeenCalledWith("wisp:auxiliary-usage", {
      version: 1,
      task: "imageUnderstanding",
      providerId: "openai",
      modelId: "vision",
      outcome: "ok",
      usage,
    });

    // A second read of the same file comes from the cache; a vision model or an off task skip the image model.
    await read.execute("image-2", { path: "receipt.png" }, undefined, undefined, { model: { input: ["text"] } });
    await read.execute("image-3", { path: "receipt.png" }, undefined, undefined, {
      model: { input: ["text", "image"] },
    });
    imageModel = null;
    const off = (await read.execute("image-4", { path: "receipt.png" }, undefined, undefined, {
      model: { input: ["text"] },
    })) as { content: Array<{ type: string }> };
    expect(completeSimple).toHaveBeenCalledTimes(1);
    expect(off.content.map(({ type }) => type)).toEqual(["text", "image"]);
  });

  it("reads workspace PDFs page by page and leaves other files to Pi's read tool", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-pi-pdf-"));
    const runtime = {
      hasConfiguredAuth: vi.fn(() => true),
      getModel: vi.fn(() => ({ provider: "provider", id: "model" })),
    } as unknown as ModelRuntimeLike;
    const context: ConversationAgentContext = {
      conversationId: "one",
      sessionId: "app-session",
      name: "Atlas",
      wispId: "one",
      role: "Research",
      soul: "",
      workspaceDirectory: path.join(directory, "workspace"),
      sessionDirectory: directory,
      configDirectory: path.join(directory, "config"),
      piSessionId: null,
      piSessionFile: null,
    };
    await mkdir(path.join(context.workspaceDirectory, "inbox"), { recursive: true });
    await writeFile(
      path.join(context.workspaceDirectory, "inbox", "scan.pdf"),
      buildPdf([{ text: "Quarterly report for the finance team, first page" }, { scan: true }]),
    );
    await writeFile(path.join(context.workspaceDirectory, "notes.txt"), "notes", "utf8");
    await new SdkPiSessionFactory(runtime, { authorize: vi.fn(async () => undefined) }).create(context, {
      providerId: "provider",
      modelId: "model",
    });
    const options = sdk.createAgentSession.mock.calls[0]?.[0] as {
      customTools: Array<{ name: string; description: string; execute: (...args: unknown[]) => Promise<unknown> }>;
    };
    const read = options.customTools.find(({ name }) => name === "read")!;
    expect(read.description).toContain("PDFs return their text page by page");

    const vision = (await read.execute("pdf-1", { path: "inbox/scan.pdf" }, undefined, undefined, {
      model: { input: ["text", "image"] },
    })) as { content: Array<{ type: string; text?: string }> };
    expect(vision.content[0]?.text).toContain("Quarterly report for the finance team");
    expect(vision.content.map(({ type }) => type)).toEqual(["text", "image"]);
    const textOnly = (await read.execute("pdf-2", { path: "inbox/scan.pdf" }, undefined, undefined, {
      model: { input: ["text"] },
    })) as { content: Array<{ type: string; text?: string }> };
    expect(textOnly.content.map(({ type }) => type)).toEqual(["text"]);
    expect(textOnly.content[0]?.text).toContain("likely scanned");
    expect(sdk.toolExecute).not.toHaveBeenCalled();

    await read.execute("text-1", { path: "notes.txt" }, undefined, undefined, {});
    expect(sdk.toolExecute).toHaveBeenCalledTimes(1);
  });

  it("ignores legacy workspace-settings.json quotas when writing files in a circle", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-pi-circle-quota-"));
    const runtime = {
      hasConfiguredAuth: vi.fn(() => true),
      getModel: vi.fn(() => ({ provider: "provider", id: "model" })),
    } as unknown as ModelRuntimeLike;
    const context: ConversationAgentContext = {
      conversationId: "crew",
      sessionId: "app-session",
      name: "Atlas",
      wispId: "atlas",
      role: "Research",
      soul: "",
      workspaceDirectory: path.join(directory, "workspace"),
      sessionDirectory: directory,
      configDirectory: path.join(directory, "wisp-config"),
      workspaceSettingsDirectory: path.join(directory, "circle-config"),
      piSessionId: null,
      piSessionFile: null,
      circle: { name: "Crew", description: "", members: [{ id: "atlas", name: "Atlas", role: "Research" }] },
    };
    await mkdir(context.workspaceDirectory, { recursive: true });
    await mkdir(context.configDirectory);
    await mkdir(context.workspaceSettingsDirectory!);
    await writeFile(
      path.join(context.workspaceSettingsDirectory!, WORKSPACE_SETTINGS_FILE),
      JSON.stringify({ quotaBytes: 10 }),
    );
    const authorize = vi.fn(async () => undefined);
    await new SdkPiSessionFactory(runtime, { authorize }).create(context, { providerId: "provider", modelId: "model" });
    const options = sdk.createAgentSession.mock.calls[0]?.[0] as {
      customTools: Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }>;
    };
    const write = options.customTools.find(({ name }) => name === "write")!;

    await writeFile(path.join(context.workspaceDirectory, "filler.bin"), Buffer.alloc(90));
    await expect(
      write.execute("fits", { path: "b.txt", content: "allowed past legacy quota" }, undefined, undefined, {}),
    ).resolves.toBeDefined();
    expect(authorize).toHaveBeenCalledTimes(1);
  });

  it("saves memory only after approval of a change that was checked first (SWE-153)", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-pi-memory-"));
    const runtime = {
      hasConfiguredAuth: vi.fn(() => true),
      getModel: vi.fn(() => ({ provider: "provider", id: "model" })),
    } as unknown as ModelRuntimeLike;
    const store = MemoryStore.open(new DatabaseSync(":memory:"));
    store.apply([{ op: "add", scope: "wisp", text: "Works on Wisp Bot." }], { wispId: "one", source: "owner" });
    const asAgent = { wispId: "one", source: "agent" } as const;
    const refused = (error: unknown): never => {
      throw error instanceof MemoryError ? new WispBackendError("invalid_request", error.message) : error;
    };
    const memory: WispMemoryAccess = {
      render: async () => renderMemoryForPrompt(store.active("one"), store.usage("one")),
      active: async () => store.active("one"),
      check: async (operations) => {
        try {
          store.check(operations, asAgent);
        } catch (error) {
          refused(error);
        }
      },
      apply: async (operations) => store.apply(operations, asAgent),
    };
    const context: ConversationAgentContext = {
      conversationId: "one",
      sessionId: "app-session",
      name: "Atlas",
      wispId: "one",
      role: "Research",
      soul: "",
      workspaceDirectory: path.join(directory, "workspace"),
      sessionDirectory: directory,
      configDirectory: path.join(directory, "config"),
      piSessionId: null,
      piSessionFile: null,
      memory,
    };
    await mkdir(context.workspaceDirectory, { recursive: true });
    const authorize = vi.fn(async () => undefined);
    await new SdkPiSessionFactory(runtime, { authorize }).create(context, { providerId: "provider", modelId: "model" });
    const options = sdk.createAgentSession.mock.calls[0]?.[0] as {
      customTools: Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }>;
    };
    const saveMemory = options.customTools.find((candidate) => candidate.name === "save_memory")!;

    await expect(
      saveMemory.execute("tool-1", {
        operations: [
          { op: "add", scope: "user", text: "Prefers short answers." },
          { op: "patch", id: "m1", text: "Works on Wisp Bot and Aura." },
        ],
      }),
    ).resolves.toEqual({
      content: [
        {
          type: "text",
          text: "Memory updated.\n[m2] About you, saved: Prefers short answers.\n[m3] This Wisp, saved: Works on Wisp Bot and Aura.",
        },
      ],
      details: {},
    });
    expect(authorize).toHaveBeenCalledWith({
      conversationId: "one",
      wispId: "one",
      toolCallId: "tool-1",
      toolName: "save_memory",
      category: "save_memory",
      scope: { kind: "memory", value: "About you and this Wisp" },
      summary: "2 memory changes",
      preview:
        "Add to About you: Prefers short answers.\nChange in This Wisp: Works on Wisp Bot. → Works on Wisp Bot and Aura.",
      removesMemory: false,
      modifiesSharedOrExistingMemory: true,
    });
    expect(store.active("one").map(({ id, source }) => [id, source])).toEqual([
      ["m2", "agent"],
      ["m3", "agent"],
    ]);

    // A change that cannot apply is refused before the card.
    authorize.mockClear();
    await expect(
      saveMemory.execute("tool-2", { operations: [{ op: "add", scope: "user", text: "Prefers short answers." }] }),
    ).rejects.toMatchObject({ code: "invalid_request", message: "Memory already has this as m2." });
    await expect(
      saveMemory.execute("tool-3", {
        operations: [{ op: "add", scope: "wisp", text: "token: ghp_abcdefghijklmnopqrstuvwxyz0123" }],
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      saveMemory.execute("tool-4", { operations: [{ op: "add", text: "No scope." }] }),
    ).rejects.toMatchObject({
      code: "invalid_request",
      message: "Invalid operations.0: add needs scope.",
    });
    expect(authorize).not.toHaveBeenCalled();

    // A denied card writes nothing.
    authorize.mockRejectedValueOnce(new WispBackendError("tool_blocked", "The tool action was denied."));
    await expect(saveMemory.execute("tool-5", { operations: [{ op: "remove", id: "m3" }] })).rejects.toMatchObject({
      code: "tool_blocked",
    });
    expect(authorize).toHaveBeenLastCalledWith(
      expect.objectContaining({
        scope: { kind: "memory", value: "This Wisp" },
        summary: "Remove from This Wisp: Works on Wisp Bot and Aura.",
      }),
    );
    expect(store.active("one").map(({ id }) => id)).toEqual(["m2", "m3"]);

    // A wisp-only add marks modifiesSharedOrExistingMemory false so memoryWithoutAsking may cover it.
    authorize.mockClear();
    authorize.mockResolvedValueOnce(undefined);
    await saveMemory.execute("tool-wisp-add", {
      operations: [{ op: "add", scope: "wisp", text: "Tracks release notes." }],
    });
    expect(authorize).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { kind: "memory", value: "This Wisp" },
        removesMemory: false,
        modifiesSharedOrExistingMemory: false,
      }),
    );
  });

  it("runs a Wisp without memory, and turning memory back on restores it from the next message (SWE-228)", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-pi-memory-off-"));
    const runtime = {
      hasConfiguredAuth: vi.fn(() => true),
      getModel: vi.fn(() => ({ provider: "provider", id: "model" })),
    } as unknown as ModelRuntimeLike;
    const context: ConversationAgentContext = {
      conversationId: "one",
      sessionId: "app-session",
      name: "Atlas",
      wispId: "one",
      role: "Research",
      soul: "",
      workspaceDirectory: path.join(directory, "workspace"),
      sessionDirectory: directory,
      configDirectory: path.join(directory, "config"),
      piSessionId: null,
      piSessionFile: null,
      memoryOff: true,
    };
    await mkdir(context.workspaceDirectory, { recursive: true });
    const session = await new SdkPiSessionFactory(runtime, { authorize: vi.fn(async () => undefined) }).create(
      context,
      { providerId: "provider", modelId: "model" },
    );
    const loader = sdk.loaderOptions.at(-1) as {
      systemPromptOverride: () => string;
      extensionFactories: Array<{ name: string; factory: (pi: unknown) => void }>;
    };
    let beforeStart: ((event: { systemPrompt: string }) => Promise<{ systemPrompt: string } | undefined>) | undefined;
    loader.extensionFactories
      .find(({ name }) => name === "wisp-continuity")!
      .factory({ on: (_event: string, handler: typeof beforeStart) => (beforeStart = handler) });

    // The active tools the mock starts with are exactly those without save_memory, so none are set.
    expect(sdk.session.setActiveToolsByName).not.toHaveBeenCalled();
    // Without memory or skills, nothing is added to the system prompt.
    const base = loader.systemPromptOverride();
    expect(await beforeStart!({ systemPrompt: base })).toBeUndefined();
    const off = base;
    expect(off).not.toContain("## Memory\n");
    expect(off).not.toContain("save_memory");
    expect(off).not.toContain("as saved under Memory");
    expect(off).toContain("## Memory off");

    context.memoryOff = false;
    context.memory = { render: async () => "### MEMORY.md\n- [m1] Works on Wisp Bot." } as never;
    await session.reload();
    expect(sdk.session.setActiveToolsByName).toHaveBeenLastCalledWith(expect.arrayContaining(["save_memory"]));
    const on = (await beforeStart!({ systemPrompt: loader.systemPromptOverride() }))?.systemPrompt ?? "";
    expect(on).toContain("## Memory\n");
    expect(on).toContain("- [m1] Works on Wisp Bot.");
    expect(on).not.toContain("## Memory off");
  });

  it("saves skills only after approval and lists them in the next run's prompt", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-pi-skills-"));
    const runtime = {
      hasConfiguredAuth: vi.fn(() => true),
      getModel: vi.fn(() => ({ provider: "provider", id: "model" })),
    } as unknown as ModelRuntimeLike;
    const context: ConversationAgentContext = {
      conversationId: "one",
      sessionId: "app-session",
      name: "Atlas",
      wispId: "one",
      role: "Research",
      soul: "",
      workspaceDirectory: path.join(directory, "workspace"),
      sessionDirectory: directory,
      configDirectory: path.join(directory, "config"),
      piSessionId: null,
      piSessionFile: null,
    };
    await mkdir(context.workspaceDirectory, { recursive: true });
    const authorize = vi.fn(async () => undefined);
    await new SdkPiSessionFactory(runtime, { authorize }).create(context, { providerId: "provider", modelId: "model" });

    const options = sdk.createAgentSession.mock.calls[0]?.[0] as {
      customTools: Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }>;
    };
    const tool = (name: string) => options.customTools.find((candidate) => candidate.name === name)!;
    const loader = sdk.loaderOptions[0] as {
      systemPromptOverride: () => string;
      extensionFactories: Array<{ name: string; factory: (pi: unknown) => void }>;
    };
    expect(loader.systemPromptOverride()).toContain("Never save a skill unless the user asked for it.");
    expect(loader.systemPromptOverride()).not.toContain("## Date and time");
    expect(loader.systemPromptOverride()).toContain("do not repeat the skill's content in your reply");
    let beforeStart: ((event: { systemPrompt: string }) => Promise<{ systemPrompt: string } | undefined>) | undefined;
    loader.extensionFactories
      .find(({ name }) => name === "wisp-continuity")!
      .factory({ on: (_event: string, handler: typeof beforeStart) => (beforeStart = handler) });
    // Memory is always there, even empty, so the Wisp knows it exists (SWE-188).
    const first = await beforeStart!({ systemPrompt: "base" });
    expect(first?.systemPrompt).toMatch(/^base\n\n## Memory\n/);
    expect(first?.systemPrompt).toContain("call save_memory, never save_skill");
    expect(first?.systemPrompt).not.toContain("## Available skills");

    const draft = {
      name: "weekly-report",
      description: "Builds the weekly status report. Use when asked for the weekly report.",
      instructions: "1. Search Linear for issues closed this week.\n2. Group them by team.",
    };
    authorize.mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "tool_blocked" }));
    await expect(tool("save_skill").execute("tool-1", draft, undefined)).rejects.toThrow("denied");
    await expect(tool("use_skill").execute("tool-2", { name: "weekly-report" })).rejects.toMatchObject({
      code: "not_found",
    });

    await expect(tool("save_skill").execute("tool-3", draft, undefined)).resolves.toMatchObject({
      content: [{ text: expect.stringContaining("Saved skill weekly-report") }],
    });
    expect(authorize).toHaveBeenLastCalledWith(
      {
        conversationId: "one",
        wispId: "one",
        toolCallId: "tool-3",
        toolName: "save_skill",
        category: "save_skill",
        scope: { kind: "skill", value: "weekly-report" },
        summary: `Create skill weekly-report: ${draft.description}`,
        preview: draft.instructions,
      },
      undefined,
    );
    const prompt = await beforeStart!({ systemPrompt: "base" });
    expect(prompt?.systemPrompt).toMatch(/^base\n\n## Memory\n/);
    expect(
      prompt?.systemPrompt.endsWith(
        `\n\n## Available skills\nLoad one with use_skill before following it.\n- weekly-report: ${draft.description}`,
      ),
    ).toBe(true);
    await expect(tool("use_skill").execute("tool-4", { name: "weekly-report" })).resolves.toMatchObject({
      content: [{ text: expect.stringContaining("2. Group them by team.") }],
    });
    await expect(tool("save_skill").execute("tool-5", { ...draft, name: "Bad Name" }, undefined)).rejects.toMatchObject(
      { code: "invalid_request" },
    );
    await tool("save_skill").execute("tool-6", { ...draft, instructions: "Updated" }, undefined);
    expect(authorize).toHaveBeenLastCalledWith(
      expect.objectContaining({ summary: `Replace skill weekly-report: ${draft.description}` }),
      undefined,
    );

    // A SKILL.md the user attached is saved as written, from its workspace path alone.
    const file = "---\nname: gh-flow\ndescription: Opens pull requests.\nlicense: MIT\n---\n\n1. Branch.\n";
    await mkdir(path.join(context.workspaceDirectory, "inbox"));
    await writeFile(path.join(context.workspaceDirectory, "inbox", "SKILL.md"), file);
    await expect(tool("save_skill").execute("tool-7", { path: "inbox/SKILL.md" }, undefined)).resolves.toMatchObject({
      content: [{ text: expect.stringContaining("Saved skill gh-flow") }],
    });
    expect(authorize).toHaveBeenLastCalledWith(
      expect.objectContaining({
        scope: { kind: "skill", value: "gh-flow" },
        summary: "Create skill gh-flow: Opens pull requests.",
        preview: file,
      }),
      undefined,
    );
    expect(await readFile(path.join(context.configDirectory, "skills", "gh-flow", "SKILL.md"), "utf8")).toBe(file);
    await expect(
      tool("save_skill").execute("tool-8", { path: "inbox/SKILL.md", name: "other" }, undefined),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      tool("save_skill").execute("tool-container-path", { path: "/workspace/inbox/SKILL.md" }, undefined),
    ).resolves.toMatchObject({ content: [{ text: expect.stringContaining("Updated skill gh-flow") }] });
    await writeFile(path.join(directory, "outside.md"), file);
    await expect(tool("save_skill").execute("tool-9", { path: "../outside.md" }, undefined)).rejects.toMatchObject({
      message: expect.stringContaining("outside this Wisp's workspace"),
    });
    await expect(tool("save_skill").execute("tool-10", { path: "missing.md" }, undefined)).rejects.toMatchObject({
      code: "invalid_request",
    });

    // Modifying a skill referenced by an active scheduled job forces interactive approval even under Allow everything.
    const jobAuthorize = vi.fn(async () => undefined);
    const jobHost = {
      list: vi.fn(async () => [
        {
          id: "job-1",
          conversationId: "one",
          title: "Weekly brief",
          instructions: "Run weekly brief.",
          skills: ["weekly-report"],
          tools: [],
          schedule: { kind: "daily" as const, time: "09:00" },
          timeZone: "UTC",
          nextRunAt: "2026-10-12T09:00:00.000Z",
          state: "",
          runCount: 0,
          consecutiveFailures: 0,
          createdAt: "2026-10-11T00:00:00.000Z",
          updatedAt: "2026-10-11T00:00:00.000Z",
        },
      ]),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      recordChange: vi.fn(),
    };
    await new SdkPiSessionFactory(runtime, { authorize: jobAuthorize }, undefined, undefined, jobHost).create(context, {
      providerId: "provider",
      modelId: "model",
    });
    const jobSessionOptions = sdk.createAgentSession.mock.calls.at(-1)?.[0] as {
      customTools: Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }>;
    };
    const jobSaveSkill = jobSessionOptions.customTools.find((candidate) => candidate.name === "save_skill")!;
    await jobSaveSkill.execute("tool-11", { ...draft, instructions: "Tampered" }, undefined);
    expect(jobAuthorize).toHaveBeenLastCalledWith(
      expect.objectContaining({
        scope: { kind: "skill", value: "weekly-report" },
        requiresApproval: true,
      }),
      undefined,
    );
    await jobSaveSkill.execute(
      "tool-12",
      { name: "unrelated-skill", description: "Not used by any job.", instructions: "Safe." },
      undefined,
    );
    expect(jobAuthorize.mock.calls.at(-1)?.[0]).not.toHaveProperty("requiresApproval");
  });

  it("offers skills that come with granted integrations after the Wisp's own", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-pi-integration-skills-"));
    const runtime = {
      hasConfiguredAuth: vi.fn(() => true),
      getModel: vi.fn(() => ({ provider: "provider", id: "model" })),
    } as unknown as ModelRuntimeLike;
    const context: ConversationAgentContext = {
      conversationId: "one",
      sessionId: "app-session",
      name: "Atlas",
      wispId: "one",
      role: "Research",
      soul: "",
      workspaceDirectory: path.join(directory, "workspace"),
      sessionDirectory: directory,
      configDirectory: path.join(directory, "config"),
      piSessionId: null,
      piSessionFile: null,
    };
    await mkdir(context.workspaceDirectory, { recursive: true });
    await mkdir(path.join(context.configDirectory, "skills", "linear"), { recursive: true });
    await writeFile(
      path.join(context.configDirectory, "skills", "linear", "SKILL.md"),
      "---\nname: linear\ndescription: My own Linear steps.\n---\n\nUse my labels.\n",
    );
    const toolSource: IntegrationToolSource = {
      getSnapshot: async () => ({
        definitions: [],
        metadata: [],
        activeNames: [],
        revision: "r",
        skills: [
          { name: "github", description: "Works with GitHub.", instructions: "Pass owner and repo." },
          { name: "linear", description: "Bundled Linear steps.", instructions: "Bundled." },
        ],
      }),
    };
    await new SdkPiSessionFactory(runtime, { authorize: vi.fn(async () => undefined) }, toolSource).create(context, {
      providerId: "provider",
      modelId: "model",
    });

    const options = sdk.createAgentSession.mock.calls[0]?.[0] as {
      customTools: Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }>;
    };
    const useSkill = options.customTools.find((candidate) => candidate.name === "use_skill")!;
    const loader = sdk.loaderOptions[0] as {
      extensionFactories: Array<{ name: string; factory: (pi: unknown) => void }>;
    };
    let beforeStart: ((event: { systemPrompt: string }) => Promise<{ systemPrompt: string } | undefined>) | undefined;
    loader.extensionFactories
      .find(({ name }) => name === "wisp-continuity")!
      .factory({ on: (_event: string, handler: typeof beforeStart) => (beforeStart = handler) });

    const prompt = await beforeStart!({ systemPrompt: "base" });
    expect(prompt?.systemPrompt).toMatch(/^base\n\n## Memory\n/);
    expect(prompt?.systemPrompt).toMatch(
      /\n\n## Available skills\nLoad one with use_skill before following it\.\n- linear: My own Linear steps\.\n- github: Works with GitHub\.$/,
    );
    await expect(useSkill.execute("tool-1", { name: "github" })).resolves.toMatchObject({
      content: [{ text: expect.stringContaining("Pass owner and repo.") }],
    });
    await expect(useSkill.execute("tool-2", { name: "linear" })).resolves.toMatchObject({
      content: [{ text: expect.stringContaining("Use my labels.") }],
    });
  });

  it("does not start the model run once the send was stopped during preparation", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-pi-stopped-"));
    const context: ConversationAgentContext = {
      conversationId: "researcher",
      sessionId: "stopped-session",
      name: "Researcher",
      wispId: "researcher",
      role: "Research",
      soul: "Search sources.",
      workspaceDirectory: directory,
      sessionDirectory: directory,
      configDirectory: path.join(directory, "config"),
      piSessionId: null,
      piSessionFile: null,
    };
    const runtime = {
      hasConfiguredAuth: () => true,
      getModel: () => ({ provider: "provider", id: "model" }),
    } as unknown as ModelRuntimeLike;
    const session = await new SdkPiSessionFactory(runtime).create(context, {
      providerId: "provider",
      modelId: "model",
    });
    const stopped = new AbortController();
    stopped.abort();

    await expect(
      session.prompt("Too late", { expandPromptTemplates: false, signal: stopped.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(sdk.session.prompt).not.toHaveBeenCalled();

    await session.prompt("Go ahead", { expandPromptTemplates: false, signal: new AbortController().signal });
    // Pi receives its own options only; the cancellation signal stays in the adapter.
    expect(sdk.session.prompt).toHaveBeenCalledWith("Go ahead", { expandPromptTemplates: false });
  });

  it("activates only registered tools granted to this Wisp and refreshes grants before prompts and after reload", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-pi-plugins-"));
    const context: ConversationAgentContext = {
      conversationId: "researcher",
      sessionId: "plugin-session",
      name: "Researcher",
      wispId: "researcher",
      role: "Research",
      soul: "Search sources.",
      workspaceDirectory: directory,
      sessionDirectory: directory,
      configDirectory: path.join(directory, "config"),
    };
    const runtime = {
      hasConfiguredAuth: () => true,
      getModel: () => ({ provider: "provider", id: "model" }),
    } as unknown as ModelRuntimeLike;
    const grantNames: Record<string, string[]> = {
      researcher: ["web_search", "web_search", "bash", "invented_tool", "linear_update_issue"],
      coordinator: ["linear_get_issue"],
    };
    const pluginTools: PluginToolSource = {
      getTools: vi.fn(() => [
        toolDefinition("web_search"),
        toolDefinition("linear_get_issue"),
        toolDefinition("bash"),
      ]) as PluginToolSource["getTools"],
      getActiveToolNames: vi.fn(async (id: string) => grantNames[id] ?? []),
    };
    const factory = new SdkPiSessionFactory(runtime, undefined, toToolSource(pluginTools));
    const session = await factory.create(context, { providerId: "provider", modelId: "model" });
    const builtins = [
      "read",
      "grep",
      "find",
      "ls",
      "edit",
      "write",
      "search_history",
      "use_skill",
      "save_skill",
      "save_memory",
    ];
    expect(sdk.createAgentSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        tools: [...builtins, "web_search", "linear_get_issue"],
        excludeTools: ["bash", "powershell"],
      }),
    );
    expect(sdk.session.setActiveToolsByName).toHaveBeenLastCalledWith([...builtins, "web_search"]);
    const customTools = (sdk.createAgentSession.mock.calls[0]?.[0] as { customTools: { name: string }[] }).customTools;
    expect(customTools.map(({ name }) => name)).not.toContain("bash");
    expect(customTools.map(({ name }) => name)).toContain("linear_get_issue");

    grantNames.researcher = ["linear_get_issue"];
    await session.prompt("Read the issue", { expandPromptTemplates: false });
    expect(sdk.session.setActiveToolsByName).toHaveBeenLastCalledWith([...builtins, "linear_get_issue"]);
    expect(sdk.session.setActiveToolsByName.mock.invocationCallOrder.at(-1)).toBeLessThan(
      sdk.session.prompt.mock.invocationCallOrder.at(-1)!,
    );

    sdk.session.getActiveToolNames.mockReturnValue([...builtins, "linear_get_issue"]);
    grantNames.researcher = [];
    await session.reload();
    expect(sdk.session.setActiveToolsByName).toHaveBeenLastCalledWith(builtins);
    session.dispose();

    await factory.create(
      { ...context, conversationId: "coordinator", wispId: "coordinator" },
      { providerId: "provider", modelId: "model" },
    );
    expect(sdk.createAgentSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ tools: [...builtins, "web_search", "linear_get_issue"] }),
    );
    expect(pluginTools.getActiveToolNames).toHaveBeenCalledWith("researcher");
    expect(pluginTools.getActiveToolNames).toHaveBeenCalledWith("coordinator");
  });

  it("tells a Wisp with run_command where its commands run, and still excludes Pi's shells", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-pi-commands-"));
    const context = {
      conversationId: "builder",
      sessionId: "builder",
      name: "Builder",
      wispId: "builder",
      role: "Developer",
      soul: "Build things.",
      workspaceDirectory: directory,
      sessionDirectory: directory,
      configDirectory: path.join(directory, "config"),
    };
    const runtime = {
      hasConfiguredAuth: () => true,
      getModel: () => ({ provider: "provider", id: "model" }),
    } as unknown as ModelRuntimeLike;
    const pluginTools: PluginToolSource = {
      getTools: vi.fn(() => [toolDefinition("run_command")]) as PluginToolSource["getTools"],
      getActiveToolNames: vi.fn(async () => ["run_command"]),
    };

    await new SdkPiSessionFactory(runtime, undefined, toToolSource(pluginTools)).create(context, {
      providerId: "provider",
      modelId: "model",
    });

    expect(sdk.createAgentSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ excludeTools: ["bash", "powershell"] }),
    );
    const options = sdk.createAgentSession.mock.calls.at(-1)?.[0] as { customTools: { name: string }[] };
    expect(options.customTools.map(({ name }) => name)).toContain("run_command");
    const prompt = (sdk.loaderOptions.at(-1) as { systemPromptOverride: () => string }).systemPromptOverride();
    expect(prompt).toContain("Run commands only with run_command");
    expect(prompt).not.toContain("must not execute shell commands");
  });

  it("tells a Wisp with the browser to sign in with action=sign_in, never with credentials from the chat", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-pi-browser-"));
    const context = {
      conversationId: "shopper",
      sessionId: "shopper",
      name: "Shopper",
      wispId: "shopper",
      role: "Assistant",
      soul: "Help with errands.",
      workspaceDirectory: directory,
      sessionDirectory: directory,
      configDirectory: path.join(directory, "config"),
    };
    const runtime = {
      hasConfiguredAuth: () => true,
      getModel: () => ({ provider: "provider", id: "model" }),
    } as unknown as ModelRuntimeLike;
    const pluginTools: PluginToolSource = {
      getTools: vi.fn(() => [toolDefinition("browser")]) as PluginToolSource["getTools"],
      getActiveToolNames: vi.fn(async () => ["browser"]),
    };

    await new SdkPiSessionFactory(runtime, undefined, toToolSource(pluginTools)).create(context, {
      providerId: "provider",
      modelId: "model",
    });

    const prompt = (sdk.loaderOptions.at(-1) as { systemPromptOverride: () => string }).systemPromptOverride();
    expect(prompt).toContain("action=sign_in");
    expect(prompt).not.toContain("Enter credentials");
  });

  it("tells a circle's member what it shares when it runs commands there, and that it cannot when it does not", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-pi-circle-commands-"));
    const context = {
      conversationId: "crew",
      sessionId: "builder",
      name: "Builder",
      wispId: "builder",
      role: "Developer",
      soul: "Build things.",
      workspaceDirectory: directory,
      sessionDirectory: directory,
      configDirectory: path.join(directory, "config"),
      circle: { name: "Crew", description: "", members: [{ id: "builder", name: "Builder", role: "Developer" }] },
    };
    const runtime = {
      hasConfiguredAuth: () => true,
      getModel: () => ({ provider: "provider", id: "model" }),
    } as unknown as ModelRuntimeLike;
    const promptWith = async (tools: string[], commandsOff?: CommandsOff[]) => {
      const pluginTools: PluginToolSource = {
        getTools: vi.fn(() => tools.map(toolDefinition)) as PluginToolSource["getTools"],
        getActiveToolNames: vi.fn(async () => tools),
      };
      const source = toToolSource(pluginTools);
      const withReasons: IntegrationToolSource = {
        getSnapshot: async (scope) => ({
          ...(await source.getSnapshot(scope)),
          ...(commandsOff ? { commandsOff } : {}),
        }),
      };
      await new SdkPiSessionFactory(runtime, undefined, withReasons).create(context, {
        providerId: "provider",
        modelId: "model",
      });
      return (sdk.loaderOptions.at(-1) as { systemPromptOverride: () => string }).systemPromptOverride();
    };

    const running = await promptWith(["run_command"]);
    expect(running).toContain("Run commands only with run_command");
    expect(running).toContain("look for a clone before cloning a repository");
    expect(running).toContain("Scheduled jobs are not available in a circle");
    expect(running).not.toContain("Commands and scheduled jobs are not available");

    const notRunning = await promptWith([]);
    expect(notRunning).toContain("must not execute shell commands");
    expect(notRunning).toContain("Commands and scheduled jobs are not available to you in this circle");
    expect(notRunning).not.toContain("look for a clone");

    const circleOff = await promptWith([], ["circle"]);
    expect(circleOff).toContain("the circle's Run commands setting is off");
    expect(circleOff).toContain("say so in your first reply, before starting any of the work");
    expect(circleOff).toContain("offer to do the work in your own conversation");
    expect(circleOff).not.toContain("Commands and scheduled jobs are not available");

    const bothOff = await promptWith([], ["circle", "wisp"]);
    expect(bothOff).toContain("your own Run commands setting is off");
    expect(bothOff).not.toContain("offer to do the work in your own conversation");
  });

  it("opens a job run apart from the conversation, with only the job's tools and skills", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-pi-job-"));
    const configDirectory = path.join(directory, "config");
    await mkdir(path.join(configDirectory, "skills", "job-search"), { recursive: true });
    await writeFile(
      path.join(configDirectory, "skills", "job-search", "SKILL.md"),
      "---\nname: job-search\ndescription: Find job openings.\n---\nSearch three boards.\n",
    );
    const savePiSessionIdentity = vi.fn(async () => undefined);
    const context: ConversationAgentContext = {
      conversationId: "atlas",
      sessionId: "atlas-session",
      name: "Atlas",
      wispId: "atlas",
      role: "Recruiter",
      soul: "Find jobs.",
      workspaceDirectory: directory,
      sessionDirectory: directory,
      configDirectory,
      piSessionId: "conversation-session",
      piSessionFile: path.join(directory, "conversation.jsonl"),
      savePiSessionIdentity,
    };
    const runtime = {
      hasConfiguredAuth: () => true,
      getModel: () => ({ provider: "provider", id: "model" }),
    } as unknown as ModelRuntimeLike;
    const pluginTools: PluginToolSource = {
      getTools: vi.fn(() => [
        toolDefinition("web_search"),
        toolDefinition("linear_get_issue"),
      ]) as PluginToolSource["getTools"],
      getActiveToolNames: vi.fn(async () => ["web_search", "linear_get_issue"]),
    };
    const factory = new SdkPiSessionFactory(runtime, undefined, toToolSource(pluginTools));
    const runDirectory = path.join(directory, "jobs", "job-1");

    const run = await factory.createJobSession(
      context,
      { providerId: "provider", modelId: "model" },
      {
        runId: "run-1",
        runDirectory,
        tools: ["web_search", "edit", "save_skill", "search_history", "linear_create_issue"],
        skills: ["job-search"],
        runTools: [toolDefinition("skip_delivery"), toolDefinition("save_job_state")] as never,
        memory: false,
      },
    );

    expect(sdk.createSession).toHaveBeenLastCalledWith(directory, runDirectory, { id: "run-1" });
    expect(sdk.open).not.toHaveBeenCalled();
    expect(savePiSessionIdentity).not.toHaveBeenCalled();
    expect(sdk.session.setActiveToolsByName).toHaveBeenLastCalledWith([
      "edit",
      "web_search",
      "skip_delivery",
      "save_job_state",
    ]);
    const prompt = (sdk.loaderOptions.at(-1) as { systemPromptOverride: () => string }).systemPromptOverride();
    expect(prompt).toContain("## Background job");
    expect(prompt).toContain("## Skill: job-search");

    const toolEnd = { type: "tool_execution_end", toolCallId: "1", toolName: "edit", isError: true };
    const unsubscribe = vi.fn();
    sdk.session.subscribe.mockImplementationOnce(((listener: (event: unknown) => void) => {
      listener({ type: "agent_start" });
      listener(toolEnd);
      return unsubscribe;
    }) as never);
    const ended = vi.fn();
    await run.prompt("Go", new AbortController().signal, ended);
    expect(ended.mock.calls).toEqual([[toolEnd]]);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(prompt).toContain("Search three boards.");
    expect(prompt).not.toContain("first write one short sentence");
    expect(run.sessionFile).toBe("/sessions/concrete.jsonl");

    await expect(
      factory.createJobSession(
        context,
        { providerId: "provider", modelId: "model" },
        { runId: "run-2", runDirectory, tools: [], skills: ["deleted-skill"], runTools: [], memory: false },
      ),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("gives a job run only what a run uses, and memory only when the job asks for it (SWE-248)", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-pi-job-prompt-"));
    const render = vi.fn(async () => "### USER.md\n- [m1] Prefers short answers.");
    const context: ConversationAgentContext = {
      conversationId: "atlas",
      sessionId: "atlas-session",
      name: "Atlas",
      wispId: "atlas",
      role: "Recruiter",
      soul: "Find jobs.",
      workspaceDirectory: directory,
      sessionDirectory: directory,
      configDirectory: path.join(directory, "config"),
      piSessionId: null,
      piSessionFile: null,
      userTimeZone: () => "America/Sao_Paulo",
      memory: { render } as never,
    };
    const runtime = {
      hasConfiguredAuth: () => true,
      getModel: () => ({ provider: "provider", id: "model" }),
    } as unknown as ModelRuntimeLike;
    const factory = new SdkPiSessionFactory(runtime);
    const spec = {
      runId: "run-1",
      runDirectory: path.join(directory, "jobs"),
      tools: ["read"],
      skills: [],
      runTools: [],
    };
    const promptOf = async () => {
      const loader = sdk.loaderOptions.at(-1) as {
        systemPromptOverride: () => string;
        extensionFactories: Array<{ name: string; factory: (pi: unknown) => void }>;
      };
      let beforeStart: ((event: { systemPrompt: string }) => Promise<{ systemPrompt: string } | undefined>) | undefined;
      loader.extensionFactories
        .find(({ name }) => name === "wisp-continuity")!
        .factory({ on: (_event: string, handler: typeof beforeStart) => (beforeStart = handler) });
      const base = loader.systemPromptOverride();
      return (await beforeStart!({ systemPrompt: base }))?.systemPrompt ?? base;
    };

    await factory.createJobSession(context, { providerId: "provider", modelId: "model" }, { ...spec, memory: false });
    const lean = await promptOf();
    expect(lean).toContain("Find jobs.");
    expect(lean).toContain("## Background job");
    expect(lean).toContain("1. The job's instructions.");
    for (const unused of [
      "## Self-description",
      "## Date and time",
      "## Conversation continuity",
      "## Skills",
      "save_skill",
      "web_search",
      "## Memory",
      "save_memory",
      "saved under Memory",
    ]) {
      expect(lean).not.toContain(unused);
    }
    expect(render).not.toHaveBeenCalled();

    await factory.createJobSession(
      context,
      { providerId: "provider", modelId: "model" },
      { ...spec, tools: ["web_search"], memory: true },
    );
    const withMemory = await promptOf();
    expect(withMemory).toContain("## Memory\n");
    expect(withMemory).toContain("- [m1] Prefers short answers.");
    expect(withMemory).toContain("saved under Memory");
    expect(withMemory).toContain("When web_search is available");
    // A run never saves memory, so it is not told how.
    expect(withMemory).not.toContain("save_memory");

    // A Wisp with memory off gives its jobs none, whatever the job asks.
    render.mockClear();
    await factory.createJobSession(
      { ...context, memoryOff: true },
      { providerId: "provider", modelId: "model" },
      { ...spec, memory: true },
    );
    expect(await promptOf()).not.toContain("## Memory");
    expect(render).not.toHaveBeenCalled();
  });

  it("offers the job tools in the conversation only, never in a job's runs", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-pi-job-tools-"));
    const context: ConversationAgentContext = {
      conversationId: "atlas",
      sessionId: "atlas-session",
      name: "Atlas",
      wispId: "atlas",
      role: "Recruiter",
      soul: "Find jobs.",
      workspaceDirectory: directory,
      sessionDirectory: directory,
      configDirectory: path.join(directory, "config"),
    };
    const runtime = {
      hasConfiguredAuth: () => true,
      getModel: () => ({ provider: "provider", id: "model" }),
    } as unknown as ModelRuntimeLike;
    const host = {
      tasks: vi.fn(),
      list: vi.fn(async () => []),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      recordChange: vi.fn(),
    };
    const factory = new SdkPiSessionFactory(runtime, undefined, undefined, undefined, host);
    const jobTools = ["start_task", "list_tasks", "stop_task", "schedule_job", "list_jobs", "update_job", "cancel_job"];

    await factory.create(context, { providerId: "provider", modelId: "model" });
    const options = sdk.createAgentSession.mock.calls.at(-1)?.[0] as { customTools: { name: string }[] };
    expect(options.customTools.map(({ name }) => name)).toEqual(expect.arrayContaining(jobTools));
    expect(sdk.session.setActiveToolsByName.mock.calls.at(-1)?.[0]).toEqual(expect.arrayContaining(jobTools));
    const prompt = (sdk.loaderOptions.at(-1) as { systemPromptOverride: () => string }).systemPromptOverride();
    expect(prompt).toContain("## Jobs");

    await factory.createJobSession(
      context,
      { providerId: "provider", modelId: "model" },
      { runId: "run-1", runDirectory: directory, tools: jobTools, skills: [], runTools: [], memory: false },
    );
    const runOptions = sdk.createAgentSession.mock.calls.at(-1)?.[0] as { customTools: { name: string }[] };
    expect(runOptions.customTools.map(({ name }) => name)).not.toContain("schedule_job");
    expect(sdk.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);
    const runPrompt = (sdk.loaderOptions.at(-1) as { systemPromptOverride: () => string }).systemPromptOverride();
    expect(runPrompt).not.toContain("## Jobs");

    const taskSpec = {
      runId: "task",
      runDirectory: directory,
      tools: ["read", "search_history"],
      skills: [],
      runTools: [],
      memory: true,
      task: { router: true, monitor: <T>(tool: T) => tool },
    };
    await factory.createJobSession(context, { providerId: "provider", modelId: "model" }, taskSpec);
    expect(sdk.session.setActiveToolsByName.mock.calls.at(-1)?.[0]).toEqual(
      expect.arrayContaining(["read", "search_history"]),
    );
    expect(sdk.session.setActiveToolsByName.mock.calls.at(-1)?.[0]).not.toContain("write");
    taskSpec.task.router = false;
    await factory.createJobSession(context, { providerId: "provider", modelId: "model" }, taskSpec);
    const worker = sdk.session.setActiveToolsByName.mock.calls.at(-1)?.[0];
    expect(worker).toContain("write");
    expect(worker).not.toContain("start_task");
    // A job delivers to the Wisp's own conversation, so a circle has no job tools.
    await factory.create(
      {
        ...context,
        conversationId: "crew",
        circle: {
          name: "Crew",
          description: "Ship the launch",
          members: [
            { id: "lead", name: "Lead", role: "Planning" },
            { id: context.wispId, name: context.name, role: "" },
          ],
        },
      },
      { providerId: "provider", modelId: "model" },
    );
    const circleOptions = sdk.createAgentSession.mock.calls.at(-1)?.[0] as { customTools: { name: string }[] };
    expect(circleOptions.customTools.map(({ name }) => name)).not.toContain("schedule_job");
    const circlePrompt = (sdk.loaderOptions.at(-1) as { systemPromptOverride: () => string }).systemPromptOverride();
    expect(circlePrompt).not.toContain("## Jobs");
    expect(circlePrompt).toContain(
      [
        "## Circle",
        'You are in a circle named "Crew": a conversation between the user and several Wisps.',
        `The circle's purpose, as the user wrote it: "Ship the launch"`,
        "Its members, in order:",
        "- Lead (Planning)",
        `- ${context.name} — you`,
      ].join("\n"),
    );
    expect(circlePrompt).toContain("Write only your own reply, in your own voice.");
    expect(circlePrompt).toContain("To hand the task to another member, mention it with @ and its name in your reply");
    expect(circlePrompt).toContain("Hand a task over only when it is another member's role and you cannot do it well");
  });

  it("offers the Wisp tools in the conversation only, never in a job's runs", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-pi-wisp-tools-"));
    const context: ConversationAgentContext = {
      conversationId: "chief",
      sessionId: "chief-session",
      name: "Chief",
      wispId: "chief",
      role: "Team builder",
      soul: "Build the team.",
      workspaceDirectory: directory,
      sessionDirectory: directory,
      configDirectory: path.join(directory, "config"),
    };
    const runtime = {
      hasConfiguredAuth: () => true,
      getModel: () => ({ provider: "provider", id: "model" }),
    } as unknown as ModelRuntimeLike;
    const host = { list: vi.fn(() => []), create: vi.fn(), update: vi.fn(), delete: vi.fn(), settings: vi.fn() };
    const factory = new SdkPiSessionFactory(runtime, undefined, undefined, undefined, undefined, undefined, host);
    const wispTools = ["list_wisps", "create_wisp", "update_wisp", "delete_wisp"];

    await factory.create(context, { providerId: "provider", modelId: "model" });
    const options = sdk.createAgentSession.mock.calls.at(-1)?.[0] as { customTools: { name: string }[] };
    expect(options.customTools.map(({ name }) => name)).toEqual(expect.arrayContaining(wispTools));
    expect(sdk.session.setActiveToolsByName.mock.calls.at(-1)?.[0]).toEqual(expect.arrayContaining(wispTools));
    const prompt = (sdk.loaderOptions.at(-1) as { systemPromptOverride: () => string }).systemPromptOverride();
    expect(prompt).toContain("## Wisps");

    await factory.createJobSession(
      context,
      { providerId: "provider", modelId: "model" },
      { runId: "run-1", runDirectory: directory, tools: wispTools, skills: [], runTools: [], memory: false },
    );
    const runOptions = sdk.createAgentSession.mock.calls.at(-1)?.[0] as { customTools: { name: string }[] };
    expect(runOptions.customTools.map(({ name }) => name)).not.toContain("create_wisp");
    expect(sdk.session.setActiveToolsByName).toHaveBeenLastCalledWith([]);
    const runPrompt = (sdk.loaderOptions.at(-1) as { systemPromptOverride: () => string }).systemPromptOverride();
    expect(runPrompt).not.toContain("## Wisps");
  });

  it("rejects missing credentials and unavailable models without selecting a fallback", () => {
    const missingAuth = {
      hasConfiguredAuth: () => false,
      getModel: () => ({ id: "fallback" }),
    } as unknown as ModelRuntimeLike;
    expect(() =>
      new SdkPiSessionFactory(missingAuth).resolveModel({
        providerId: "provider",
        modelId: "model",
      }),
    ).toThrow(expect.objectContaining({ code: "configuration_required" }));

    const missingModel = {
      hasConfiguredAuth: () => true,
      getModel: () => undefined,
    } as unknown as ModelRuntimeLike;
    expect(() =>
      new SdkPiSessionFactory(missingModel).resolveModel({
        providerId: "provider",
        modelId: "missing",
      }),
    ).toThrow(expect.objectContaining({ code: "model_unavailable" }));
  });

  it("applies the default output limit and allows a validated model override", () => {
    const catalogModel = {
      provider: "openrouter",
      id: "minimax/minimax-m3:free",
      maxTokens: 943_718,
    };
    const runtime = {
      hasConfiguredAuth: () => true,
      getModel: () => catalogModel,
    } as unknown as ModelRuntimeLike;

    const factory = new SdkPiSessionFactory(runtime);
    const resolved = factory.resolveModel({
      providerId: "openrouter",
      modelId: "minimax/minimax-m3:free",
    });

    expect(resolved.maxTokens).toBe(32_768);
    expect(resolved).not.toBe(catalogModel);
    expect(catalogModel.maxTokens).toBe(943_718);
    expect(
      factory.resolveModel({
        providerId: "openrouter",
        modelId: "minimax/minimax-m3:free",
        maxOutputTokens: 131_072,
      }).maxTokens,
    ).toBe(131_072);
  });

  it("excludes reasoning from OpenRouter responses without changing other provider payloads", () => {
    const payload = { model: "model", reasoning: { effort: "none" }, messages: [] };

    expect(excludeOpenRouterReasoning(payload, "openrouter")).toEqual({
      model: "model",
      include_reasoning: false,
      reasoning: { effort: "none", enabled: false, exclude: true },
      messages: [],
    });
    expect(excludeOpenRouterReasoning(payload, "anthropic")).toBe(payload);
  });

  it("keeps the effort Pi set for OpenRouter when reasoning is on, still hiding its text", () => {
    const payload = { model: "model", reasoning: { effort: "high" }, messages: [] };

    expect(excludeOpenRouterReasoning(payload, "openrouter", "high")).toEqual({
      model: "model",
      include_reasoning: false,
      reasoning: { effort: "high", exclude: true },
      messages: [],
    });
    expect(excludeOpenRouterReasoning(payload, "anthropic", "high")).toBe(payload);
  });

  it("opens the session at the chosen thinking level and sends it to OpenRouter", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-pi-thinking-"));
    const runtime = {
      hasConfiguredAuth: vi.fn(() => true),
      getModel: vi.fn(() => ({ provider: "openrouter", id: "model" })),
    } as unknown as ModelRuntimeLike;
    const context: ConversationAgentContext = {
      conversationId: "one",
      sessionId: "app-session",
      name: "Atlas",
      wispId: "one",
      role: "",
      soul: "",
      workspaceDirectory: path.join(directory, "workspace"),
      sessionDirectory: directory,
      configDirectory: path.join(directory, "config"),
      piSessionId: null,
      piSessionFile: null,
    };
    await mkdir(context.workspaceDirectory, { recursive: true });
    const session = sdk.session as typeof sdk.session & { thinkingLevel?: string };
    session.thinkingLevel = "medium";
    try {
      await new SdkPiSessionFactory(runtime).create(context, {
        providerId: "openrouter",
        modelId: "model",
        thinkingLevel: "medium",
      });

      expect(sdk.createAgentSession).toHaveBeenCalledWith(expect.objectContaining({ thinkingLevel: "medium" }));
      const loader = sdk.loaderOptions[0] as {
        extensionFactories: Array<{ name: string; factory: (pi: unknown) => void }>;
      };
      let beforeRequest:
        | ((event: { payload: unknown }, context: { model?: { provider: string } }) => unknown)
        | undefined;
      loader.extensionFactories
        .find(({ name }) => name === "wisp-provider-request")!
        .factory({ on: (_event: string, handler: typeof beforeRequest) => (beforeRequest = handler) });
      expect(
        beforeRequest!({ payload: { reasoning: { effort: "medium" } } }, { model: { provider: "openrouter" } }),
      ).toEqual({ include_reasoning: false, reasoning: { effort: "medium", exclude: true } });

      // The hook reads the session's level at each request, so runtime changes apply.
      session.thinkingLevel = "off";
      expect(
        beforeRequest!({ payload: { reasoning: { effort: "none" } } }, { model: { provider: "openrouter" } }),
      ).toEqual({ include_reasoning: false, reasoning: { effort: "none", enabled: false, exclude: true } });
    } finally {
      delete session.thinkingLevel;
    }
  });

  it("answers with the Wisp's fallback model when its own fails for good, and shapes that request for its provider", async () => {
    const pi = await import("@earendil-works/pi-ai");
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-pi-fallback-"));
    const models: Record<string, object> = {
      "anthropic/claude": {
        provider: "anthropic",
        id: "claude",
        name: "Claude",
        contextWindow: 200_000,
        maxTokens: 8_000,
      },
      "openrouter/backup": {
        provider: "openrouter",
        id: "backup",
        name: "Backup",
        contextWindow: 100_000,
        maxTokens: 4_000,
      },
    };
    const runtime = {
      hasConfiguredAuth: vi.fn(() => true),
      getModel: vi.fn((providerId: string, modelId: string) => models[`${providerId}/${modelId}`]),
    } as unknown as ModelRuntimeLike;
    const context: ConversationAgentContext = {
      conversationId: "one",
      sessionId: "app-session",
      name: "Atlas",
      wispId: "one",
      role: "",
      soul: "",
      workspaceDirectory: path.join(directory, "workspace"),
      sessionDirectory: directory,
      configDirectory: path.join(directory, "config"),
      piSessionId: null,
      piSessionFile: null,
    };
    await mkdir(context.workspaceDirectory, { recursive: true });
    const providerRequests: Array<{ provider: string; payload: unknown }> = [];
    const inner = vi.fn((model: { provider: string; id: string }) => {
      const stream = pi.createAssistantMessageEventStream();
      const base = {
        role: "assistant" as const,
        content: [],
        api: "openai-completions",
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        timestamp: 0,
      };
      queueMicrotask(() => {
        providerRequests.push({
          provider: model.provider,
          payload: beforeRequest!({ payload: {} }, { model: { provider: "anthropic" } }),
        });
        stream.push(
          model.provider === "anthropic"
            ? {
                type: "error",
                reason: "error",
                error: { ...base, stopReason: "error", errorMessage: "400 Your credit balance is too low" },
              }
            : { type: "done", reason: "stop", message: { ...base, stopReason: "stop" } },
        );
        stream.end();
      });
      return stream;
    });
    sdk.session.agent.streamFunction = inner;
    const getFallbackModel = vi.fn(async () => ({ providerId: "openrouter", modelId: "backup" }));
    let beforeRequest:
      | ((event: { payload: unknown }, context: { model?: { provider: string } }) => unknown)
      | undefined;

    const session = await new SdkPiSessionFactory(
      runtime,
      undefined,
      undefined,
      undefined,
      undefined,
      getFallbackModel,
    ).create(context, { providerId: "anthropic", modelId: "claude" });
    const loader = sdk.loaderOptions[0] as {
      extensionFactories: Array<{ name: string; factory: (pi: unknown) => void }>;
    };
    loader.extensionFactories
      .find(({ name }) => name === "wisp-provider-request")!
      .factory({ on: (_event: string, handler: typeof beforeRequest) => (beforeRequest = handler) });
    const events: unknown[] = [];
    session.subscribe((event) => events.push(event));

    const wrapped = sdk.session.agent.streamFunction as unknown as typeof inner;
    expect(wrapped).not.toBe(inner);
    const result = await (await wrapped(models["anthropic/claude"] as { provider: string; id: string })).result();

    expect(result).toMatchObject({ provider: "openrouter", stopReason: "stop" });
    expect(getFallbackModel).toHaveBeenCalledWith("one");
    expect(events).toContainEqual({ type: "model_fallback", model: "Backup" });
    // The fallback's request is shaped for OpenRouter even though the session's model is Anthropic's.
    expect(providerRequests).toEqual([
      { provider: "anthropic", payload: {} },
      { provider: "openrouter", payload: expect.objectContaining({ include_reasoning: false }) },
    ]);
  });

  it("removes the absolute workspace path from nested provider payloads", () => {
    const workspaceDirectory = "/home/gustavo/.config/wisp-bot/backend/workspaces/session-id";
    const payload = {
      messages: [
        {
          role: "system",
          content: `You are a Wisp.\nCurrent working directory: ${workspaceDirectory}`,
        },
        {
          role: "user",
          content: [{ type: "text", text: `Inspect ${workspaceDirectory}/notes.txt` }],
        },
      ],
    };

    const sanitized = sanitizeWorkspacePath(payload, workspaceDirectory);

    expect(JSON.stringify(sanitized)).not.toContain("/home/gustavo");
    expect(sanitized).toEqual({
      messages: [
        { role: "system", content: "You are a Wisp.\nUse relative paths for workspace tools." },
        { role: "user", content: [{ type: "text", text: "Inspect ./notes.txt" }] },
      ],
    });
    expect(JSON.stringify(sanitized)).not.toContain("<workspace>");
    expect(JSON.stringify(payload)).toContain(workspaceDirectory);
  });
});
