import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ClaudeCodeQueryOptions } from "../backend/claude-code/claude-code-launch.js";
import type { ClaudeCodeQuery } from "../backend/claude-code/claude-code-session.js";
import { ClaudeCodeSessionFactory } from "../backend/claude-code/claude-code-session-factory.js";
import type { ClaudeCodeStatusService } from "../backend/claude-code/claude-code-status.js";
import type { ConversationAgentContext } from "../backend/conversation-agent.js";
import type { ClaudeCodeStatusView } from "../shared/claude-code.js";
import { DEFAULT_CONTEXT_POLICY } from "../shared/context-policy.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const READY: ClaudeCodeStatusView = { state: "ready", version: "2.1.303", billing: "subscription", plan: "pro" };

function tool(name: string) {
  return {
    name,
    label: name,
    description: `The ${name} tool.`,
    parameters: { type: "object", properties: {} },
    execute: vi.fn(async () => ({ content: [{ type: "text", text: `${name} done` }], details: {} })),
  };
}

async function setup(
  status: ClaudeCodeStatusView = READY,
  options: {
    webSearch?: () => boolean;
    whenExited?: () => Promise<void>;
    deleteSession?: (sessionId: string, options: { dir: string }) => Promise<void>;
  } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "wisp-claude-code-factory-"));
  directories.push(root);
  const context = {
    conversationId: "c1",
    workspaceDirectory: path.join(root, "workspace"),
    sessionDirectory: root,
    configDirectory: root,
  } as ConversationAgentContext;
  await writeFile(
    path.join(root, "context-settings.json"),
    JSON.stringify({ policy: DEFAULT_CONTEXT_POLICY, memory: "" }),
  );
  const builder = {
    plan: vi.fn(async () => ({
      snapshot: { revision: "rev-7" },
      systemPrompt: () => "You are Lumen, a Wisp.",
      // The plan reads memory itself; the factory appends what it returns.
      runSections: async () => ["## Memory\nPrefers short answers."],
    })),
    tools: vi.fn(
      async (
        _context: unknown,
        _plan: unknown,
        { job, runtimeTools }: { job?: { tools: string[] }; runtimeTools?: () => ReadonlyArray<string> },
      ) => ({
        definitions: [tool("read"), tool("run_command")],
        registryNames: ["read", "run_command"],
        // Like the builder, a run offers only the job's tools.
        getAllowedTools: async () =>
          ["read", ...(runtimeTools?.() ?? [])].filter((name) => !job || job.tools.includes(name)),
      }),
    ),
  };
  const launches: ClaudeCodeQueryOptions[] = [];
  const query: ClaudeCodeQuery = ({ prompt, options }) => {
    launches.push(options);
    const outbox: unknown[] = [];
    let wake: (() => void) | undefined;
    // Like Claude Code, the process ends once its input has ended and the last turn is answered.
    let inputEnded = false;
    void (async () => {
      for await (const _message of prompt) {
        outbox.push(
          {
            type: "rate_limit_event",
            rate_limit_info: {
              status: "allowed",
              unifiedWindows: { five_hour: { utilization: 0.8, resetsAt: 1792471200 } },
            },
          },
          {
            type: "result",
            subtype: "success",
            is_error: false,
            session_id: options.sessionId ?? options.resume,
            usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 },
            total_cost_usd: 0.01,
          },
        );
        wake?.();
      }
      inputEnded = true;
      wake?.();
    })();
    return {
      interrupt: async () => undefined,
      close: () => undefined,
      async *[Symbol.asyncIterator]() {
        while (true) {
          const next = outbox.shift();
          if (next) yield next;
          else if (inputEnded) return;
          else await new Promise<void>((resolve) => (wake = resolve));
        }
      },
    };
  };
  const purgeProject = vi.fn(async () => undefined);
  const statusService = {
    current: () => status,
    refresh: async () => status,
    executable: () => "/usr/local/bin/claude",
    recordPlanUsage: vi.fn(),
  } as unknown as ClaudeCodeStatusService;
  const factory = new ClaudeCodeSessionFactory({
    builder: builder as never,
    status: statusService,
    query,
    environment: { HOME: "/home/person", PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-ant-secret" },
    ...(options.webSearch ? { webSearch: options.webSearch } : {}),
    processes: { spawn: vi.fn(), whenExited: options.whenExited ?? (async () => undefined) } as never,
    purgeProject,
    ...(options.deleteSession ? { deleteSession: options.deleteSession } : {}),
  });
  return { factory, context, launches, root, builder, statusService, purgeProject };
}

describe("ClaudeCodeSessionFactory", () => {
  it("refuses to start while Claude Code cannot run", async () => {
    const { factory, context } = await setup({ state: "missing" });

    expect(() => factory.resolveModel({ providerId: "claude-code", modelId: "sonnet" })).toThrow(
      "Claude Code is not installed on the server's computer.",
    );
    await expect(factory.create(context, { providerId: "claude-code", modelId: "sonnet" })).rejects.toMatchObject({
      code: "configuration_required",
    });
  });

  it("runs the person's claude with the Wisp's prompt, memory, and only its granted tools", async () => {
    const { factory, context, launches } = await setup();
    const session = await factory.create(context, {
      providerId: "claude-code",
      modelId: "opus",
      thinkingLevel: "high",
    });
    expect(session.toolRevision).toBe("rev-7");
    expect(session.getActiveToolNames()).toEqual(["read"]);

    await session.prompt("Hello");

    const options = launches[0]!;
    expect(options).toMatchObject({
      cwd: context.workspaceDirectory,
      pathToClaudeCodeExecutable: "/usr/local/bin/claude",
      model: "opus",
      effort: "high",
      systemPrompt: { append: "You are Lumen, a Wisp.\n\n## Memory\nPrefers short answers." },
    });
    expect(options.env).toEqual({ HOME: "/home/person", PATH: "/usr/bin", ENABLE_CLAUDEAI_MCP_SERVERS: "false" });
    const client = new Client({ name: "test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await (options.mcpServers.wisp!.instance as McpServer).connect(serverTransport);
    await client.connect(clientTransport);
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(["read"]);
    await client.close();
    await expect(options.canUseTool("WebFetch", {}, { signal: new AbortController().signal })).resolves.toMatchObject({
      behavior: "deny",
    });
    session.dispose();
  });

  it("offers Claude Code's WebSearch as the Wisp's web_search while it is the Wisp's search provider", async () => {
    let chosen = true;
    const { factory, context, launches, root } = await setup(READY, { webSearch: () => chosen });
    const session = await factory.create(context, { providerId: "claude-code", modelId: "sonnet" });
    expect(session.getActiveToolNames()).toEqual(["read", "web_search"]);

    await session.prompt("Search for news");
    const options = launches[0]!;
    expect(options.tools).toEqual(["WebSearch"]);
    const signal = new AbortController().signal;
    await expect(options.canUseTool("WebSearch", { query: "news" }, { signal })).resolves.toEqual({
      behavior: "allow",
      updatedInput: { query: "news" },
    });
    chosen = false;
    await expect(options.canUseTool("WebSearch", { query: "news" }, { signal })).resolves.toMatchObject({
      behavior: "deny",
    });
    session.dispose();

    chosen = true;
    const job = {
      runId: "run-1",
      runDirectory: path.join(root, "jobs"),
      tools: ["read"],
      skills: [],
      runTools: [],
      memory: false,
    };
    const run = await factory.createJobSession(context, { providerId: "claude-code", modelId: "haiku" }, job);
    await run.prompt("Report.", new AbortController().signal);
    run.dispose();
    // A job without web_search does not search.
    expect(launches[1]!.tools).toEqual([]);
  });

  it("records each turn's usage for the session report, a plan's turns at no cost, and the plan's usage", async () => {
    const { factory, context, root, statusService } = await setup();
    const session = await factory.create(context, { providerId: "claude-code", modelId: "sonnet" });
    await session.prompt("Hello");
    session.dispose();

    await vi.waitFor(async () => {
      const lines = (await readFile(path.join(root, "claude-code-usage.jsonl"), "utf8")).trim().split("\n");
      expect(lines.map((line) => JSON.parse(line))).toEqual([
        expect.objectContaining({
          type: "message",
          message: expect.objectContaining({
            role: "assistant",
            provider: "claude-code",
            model: "sonnet",
            billing: "plan",
            usage: expect.objectContaining({
              input: 10,
              output: 5,
              cacheRead: 100,
              totalTokens: 115,
              cost: { total: 0 },
            }),
          }),
        }),
      ]);
    });
    expect(statusService.recordPlanUsage).toHaveBeenCalledWith({
      status: "allowed",
      windows: { five_hour: { utilization: 0.8, resetsAt: 1792471200 } },
    });
  });

  it("purges what Claude Code keeps for a deleted Wisp's workspace once its processes exited", async () => {
    let exit!: () => void;
    const exited = new Promise<void>((resolve) => (exit = resolve));
    const { factory, context, root, purgeProject } = await setup(READY, { whenExited: () => exited });
    expect(await factory.usedClaudeCode(root)).toBe(false);
    const session = await factory.create(context, { providerId: "claude-code", modelId: "sonnet" });
    await session.prompt("Hello");
    session.dispose();
    expect(await factory.usedClaudeCode(root)).toBe(true);

    const purged = factory.purge(context.workspaceDirectory);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(purgeProject).not.toHaveBeenCalled();
    exit();
    await purged;

    expect(purgeProject).toHaveBeenCalledWith("/usr/local/bin/claude", context.workspaceDirectory, {
      HOME: "/home/person",
      PATH: "/usr/bin",
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    });
  });

  it("remembers the sessions a new topic replaced, restores one after a restart, and deletes only the ones asked for", async () => {
    const deleteSession = vi.fn(async (sessionId: string) => {
      if (sessionId.startsWith("0")) throw new Error("Session not found");
    });
    const { factory, context, root, launches } = await setup(READY, { deleteSession });
    expect(await factory.sessionIds(root)).toEqual([]);
    const session = await factory.create(context, { providerId: "claude-code", modelId: "sonnet" });
    await session.prompt("Hello");
    const [first] = await factory.sessionIds(root);
    expect(first).toMatch(/^[0-9a-f-]{36}$/);

    await session.manageContext!({ action: "new_topic" });
    await session.prompt("Something else");
    session.dispose();
    const ids = await factory.sessionIds(root);
    expect(ids).toHaveLength(2);
    expect(ids).toContain(first);

    const { restorable } = JSON.parse(await readFile(path.join(root, "claude-code-session.json"), "utf8")) as {
      restorable: { sessionId: string; at: string };
    };
    expect(restorable.sessionId).toBe(first);
    const restarted = await factory.create(context, { providerId: "claude-code", modelId: "sonnet" });
    await restarted.manageContext!({ action: "restore", at: restorable.at });
    await restarted.prompt("Back to it");
    restarted.dispose();
    expect(launches.at(-1)).toMatchObject({ resume: first });

    await factory.deleteSessions(context.workspaceDirectory, ["00000000-0000-0000-0000-000000000000", ...ids]);
    expect(deleteSession.mock.calls).toEqual([
      ["00000000-0000-0000-0000-000000000000", { dir: context.workspaceDirectory }],
      ...ids.map((id) => [id, { dir: context.workspaceDirectory }]),
    ]);
  });

  it("saves a new session once it answered, and resumes it later", async () => {
    const { factory, context, launches, root } = await setup();
    const first = await factory.create(context, { providerId: "claude-code", modelId: "sonnet" });
    await expect(readFile(path.join(root, "claude-code-session.json"), "utf8")).rejects.toThrow();

    await first.prompt("Hello");
    first.dispose();
    const saved = JSON.parse(await readFile(path.join(root, "claude-code-session.json"), "utf8")) as {
      sessionId: string;
    };
    expect(saved.sessionId).toBe(launches[0]!.sessionId);

    const second = await factory.create(context, { providerId: "claude-code", modelId: "sonnet" });
    await second.prompt("Again");
    second.dispose();
    expect(launches[1]).toMatchObject({ resume: saved.sessionId });
    expect(launches[1]!.sessionId).toBeUndefined();
  });

  it("runs a job with the job's plan and tools in a process that keeps no session", async () => {
    const { factory, context, launches, root, builder } = await setup();
    const job = {
      runId: "run-1",
      runDirectory: path.join(root, "jobs"),
      tools: ["read"],
      skills: [],
      runTools: [],
      memory: false,
    };

    const run = await factory.createJobSession(context, { providerId: "claude-code", modelId: "haiku" }, job);
    expect(launches).toHaveLength(0);
    await run.prompt("Report.", new AbortController().signal);
    run.dispose();

    expect(builder.plan).toHaveBeenCalledWith(context, job);
    expect(builder.tools).toHaveBeenCalledWith(context, expect.anything(), expect.objectContaining({ job }));
    expect(launches[0]).toMatchObject({ model: "haiku", persistSession: false });
    expect(launches[0]!.sessionId).toBeUndefined();
    await expect(readFile(path.join(root, "claude-code-session.json"), "utf8")).rejects.toThrow();
  });

  it("runs an ask_wisp consultation in a process that keeps no session", async () => {
    const { factory, context, launches, root, builder } = await setup();
    const consultation = {
      runId: "consult-1",
      runDirectory: path.join(root, "consultations"),
      callerName: "Chief",
    };

    const run = await factory.createConsultationSession(
      context,
      { providerId: "claude-code", modelId: "sonnet" },
      consultation,
    );
    await run.prompt("Question.", new AbortController().signal);
    run.dispose();

    expect(builder.plan).toHaveBeenCalledWith(context, undefined, { consultation });
    expect(builder.tools).toHaveBeenCalledWith(context, expect.anything(), expect.objectContaining({ consultation }));
    expect(launches[0]).toMatchObject({ model: "sonnet", persistSession: false });
    expect(launches[0]!.sessionId).toBeUndefined();
    await expect(readFile(path.join(root, "claude-code-session.json"), "utf8")).rejects.toThrow();
  });
});
