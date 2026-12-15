import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { evaluateToolPolicy, ToolAuthorizationBroker } from "../backend/tool-authorization-broker.js";
import { WISP_TOOL_POLICY_FILE, WispToolPolicyStore } from "../backend/wisp-tool-policy-store.js";
import type { ConversationAgentEvent } from "../shared/contracts.js";
import { mcpToolAlias } from "../shared/mcp.js";
import { registerDynamicToolMetadata, resetDynamicToolMetadata } from "../shared/tool-catalog.js";

describe("tool policy", () => {
  it("allows workspace reads and edits by default, asks for external and persistent actions, and blocks shell or mismatched scopes", () => {
    expect(evaluateToolPolicy("read")).toBe("allow");
    expect(evaluateToolPolicy("search")).toBe("allow");
    expect(evaluateToolPolicy("create_file", "workspace_path")).toBe("allow");
    expect(evaluateToolPolicy("modify_file", "workspace_path")).toBe("allow");
    expect(evaluateToolPolicy("create_file", "external_path")).toBe("block");
    expect(evaluateToolPolicy("modify_file", "integration")).toBe("block");

    expect(evaluateToolPolicy("external_write", "integration")).toBe("ask");
    expect(evaluateToolPolicy("external_write", "workspace_path")).toBe("block");
    expect(evaluateToolPolicy("integration_call", "integration")).toBe("ask");
    expect(evaluateToolPolicy("integration_call", "workspace_path")).toBe("block");

    expect(evaluateToolPolicy("host_command", "host")).toBe("allow");
    expect(evaluateToolPolicy("host_command", "workspace_path")).toBe("block");
    expect(evaluateToolPolicy("container_command", "container")).toBe("allow");
    expect(evaluateToolPolicy("container_command", "workspace_path")).toBe("block");
    expect(evaluateToolPolicy("container_command", "integration")).toBe("block");

    expect(evaluateToolPolicy("browser", "browser")).toBe("allow");
    expect(evaluateToolPolicy("browser_submit", "browser")).toBe("ask");
    expect(evaluateToolPolicy("browser_submit", "workspace_path")).toBe("block");
    expect(evaluateToolPolicy("browser_purchase", "browser")).toBe("block");

    expect(evaluateToolPolicy("save_skill", "skill")).toBe("ask");
    expect(evaluateToolPolicy("save_skill", "workspace_path")).toBe("block");
    expect(evaluateToolPolicy("save_memory", "memory")).toBe("ask");
    expect(evaluateToolPolicy("save_memory", "workspace_path")).toBe("block");
    expect(evaluateToolPolicy("schedule_job", "job")).toBe("ask");
    expect(evaluateToolPolicy("schedule_job", "workspace_path")).toBe("block");
    expect(evaluateToolPolicy("manage_wisp", "wisp")).toBe("ask");
    expect(evaluateToolPolicy("manage_wisp", "workspace_path")).toBe("block");
    expect(evaluateToolPolicy("consult_wisp", "wisp")).toBe("ask");
    expect(evaluateToolPolicy("consult_wisp", "workspace_path")).toBe("block");

    expect(evaluateToolPolicy("shell", "container")).toBe("block");
    expect(evaluateToolPolicy("shell", "workspace_path")).toBe("block");
    expect(evaluateToolPolicy("unknown")).toBe("block");
  });

  it("keeps legacy getPolicy/savePolicy endpoints as validated compatibility no-ops", async () => {
    const broker = new ToolAuthorizationBroker(() => undefined);
    expect(broker.getPolicy()).toEqual({ autoReview: true, rules: [] });
    await expect(
      broker.savePolicy({
        autoReview: false,
        rules: [{ id: "rule-1", action: "create_file", behavior: "block", scope: "workspace" }],
      }),
    ).resolves.toEqual({ autoReview: true, rules: [] });
    expect(broker.getPolicy()).toEqual({ autoReview: true, rules: [] });
    await expect(broker.savePolicy({ autoReview: "yes", rules: [] })).rejects.toMatchObject({
      code: "invalid_request",
    });
  });

  it("names an MCP tool in words on its approval card, and leaves the catalog's tools to the client", async () => {
    const alias = mcpToolAlias("server-a", "getEntry");
    registerDynamicToolMetadata([{ name: alias, label: "Get entry", mcpServerId: "server-a" }]);
    try {
      const events: ConversationAgentEvent[] = [];
      let nextId = 0;
      const broker = new ToolAuthorizationBroker((event) => events.push(event), {
        createId: () => `approval-${(nextId += 1)}`,
        selectWindowId: () => 7,
      });
      const action = {
        conversationId: "one",
        wispId: "one",
        category: "integration_call" as const,
        scope: { kind: "integration" as const, value: "Journal" },
        summary: "Get entry — id: 42",
      };
      const mcp = broker.authorize({ ...action, toolCallId: "mcp-1", toolName: alias });
      const bundled = broker.authorize({ ...action, toolCallId: "linear-1", toolName: "linear_update_issue" });
      const denied = [mcp, bundled].map((pending) => expect(pending).rejects.toMatchObject({ code: "tool_blocked" }));

      expect(events[0]).toMatchObject({ request: { toolName: alias, toolLabel: "Get entry" } });
      expect(events[1]).toMatchObject({ request: { toolName: "linear_update_issue" } });
      expect(events[1]).not.toHaveProperty("request.toolLabel");

      for (const event of events) {
        if (event.type !== "tool_approval_requested") continue;
        const { approvalId, conversationId, toolCallId } = event.request;
        await broker.resolve({ approvalId, conversationId, toolCallId, decision: "deny" }, 7);
      }
      await Promise.all(denied);
    } finally {
      resetDynamicToolMetadata();
    }
  });

  it("refuses global block decisions on non-file approval cards", async () => {
    const events: ConversationAgentEvent[] = [];
    const broker = new ToolAuthorizationBroker((event) => events.push(event), {
      createId: () => "external-1",
      selectWindowId: () => 7,
    });
    const authorization = broker.authorize({
      conversationId: "one",
      wispId: "one",
      toolCallId: "linear-1",
      toolName: "linear_update_issue",
      category: "external_write",
      scope: { kind: "integration", value: "Linear" },
      summary: "Update issue ENG-42",
    });
    await expect(
      broker.resolve({ approvalId: "external-1", conversationId: "one", toolCallId: "linear-1", decision: "block" }, 7),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await broker.resolve(
      { approvalId: "external-1", conversationId: "one", toolCallId: "linear-1", decision: "deny" },
      7,
    );
    await expect(authorization).rejects.toMatchObject({ code: "tool_blocked" });
  });

  it("binds a single-use approval to its window, conversation, and tool call", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-approval-"));
    const wispPolicies = new WispToolPolicyStore(() => directory);
    await wispPolicies.save("one", { files: { create_file: "ask" }, allowEverything: false });
    const events: ConversationAgentEvent[] = [];
    const broker = new ToolAuthorizationBroker((event) => events.push(event), {
      createId: () => "approval-1",
      now: () => new Date("2026-08-31T12:00:00.000Z"),
      selectWindowId: () => 7,
      wispPolicies,
    });
    const authorization = broker.authorize({
      conversationId: "one",
      wispId: "one",
      toolCallId: "tool-1",
      toolName: "write",
      category: "create_file",
      scope: { kind: "workspace_path", value: "notes.txt" },
      summary: "Create\nnotes.txt with hidden content that is never included",
    });
    const requested = events[0];
    expect(requested).toMatchObject({
      type: "tool_approval_requested",
      request: {
        approvalId: "approval-1",
        conversationId: "one",
        toolCallId: "tool-1",
        summary: "Create notes.txt with hidden content that is never included",
      },
    });

    await expect(
      broker.resolve(
        {
          approvalId: "approval-1",
          conversationId: "one",
          toolCallId: "tool-1",
          decision: "allow_once",
        },
        8,
      ),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await broker.resolve(
      {
        approvalId: "approval-1",
        conversationId: "one",
        toolCallId: "tool-1",
        decision: "allow_once",
      },
      7,
    );
    await expect(authorization).resolves.toBeUndefined();
    await expect(
      broker.resolve(
        {
          approvalId: "approval-1",
          conversationId: "one",
          toolCallId: "tool-1",
          decision: "allow_once",
        },
        7,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("asks for skill changes when autonomous mode is off, shows their content, and refuses lasting card decisions", async () => {
    const events: ConversationAgentEvent[] = [];
    const broker = new ToolAuthorizationBroker((event) => events.push(event), {
      createId: () => "approval-skill",
      selectWindowId: () => 7,
    });
    const authorization = broker.authorize({
      conversationId: "one",
      wispId: "one",
      toolCallId: "tool-1",
      toolName: "save_skill",
      category: "save_skill",
      scope: { kind: "skill", value: "weekly-report" },
      summary: "Create skill weekly-report: Builds the weekly report",
      preview: "1. Collect issues\n2. Summarize\u0007",
    });
    expect(events[0]).toMatchObject({
      type: "tool_approval_requested",
      request: {
        category: "save_skill",
        scope: { kind: "skill", display: "weekly-report" },
        preview: "1. Collect issues\n2. Summarize",
      },
    });
    const resolution = { approvalId: "approval-skill", conversationId: "one", toolCallId: "tool-1" };
    await expect(broker.resolve({ ...resolution, decision: "allow_always" }, 7)).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(broker.resolve({ ...resolution, decision: "block" }, 7)).rejects.toMatchObject({
      code: "invalid_request",
    });
    await broker.resolve({ ...resolution, decision: "deny" }, 7);
    await expect(authorization).rejects.toMatchObject({ code: "tool_blocked" });
  });

  it("asks for memory changes when autonomous mode is off, refuses lasting card decisions, and blocks them in jobs", async () => {
    const events: ConversationAgentEvent[] = [];
    const broker = new ToolAuthorizationBroker((event) => events.push(event), {
      createId: () => "approval-memory",
      selectWindowId: () => 7,
    });
    const authorization = broker.authorize({
      conversationId: "one",
      wispId: "one",
      toolCallId: "tool-1",
      toolName: "save_memory",
      category: "save_memory",
      scope: { kind: "memory", value: "About you" },
      summary: "Add to About you: Prefers short answers.",
      preview: "Add to About you: Prefers short answers.",
    });
    expect(events[0]).toMatchObject({
      type: "tool_approval_requested",
      request: { category: "save_memory", scope: { kind: "memory", display: "About you" } },
    });
    const resolution = { approvalId: "approval-memory", conversationId: "one", toolCallId: "tool-1" };
    for (const decision of ["allow_always", "block"] as const) {
      await expect(broker.resolve({ ...resolution, decision }, 7)).rejects.toMatchObject({ code: "invalid_request" });
    }
    await broker.resolve({ ...resolution, decision: "allow_once" }, 7);
    await expect(authorization).resolves.toBeUndefined();

    // A job run never writes memory, even if its grant names the tool.
    await broker.runUnattended({ conversationId: "one", approvedTools: new Set(["save_memory"]) }, async () => {
      await expect(
        broker.authorize({
          conversationId: "one",
          wispId: "one",
          toolCallId: "tool-2",
          toolName: "save_memory",
          category: "save_memory",
          scope: { kind: "memory", value: "This Wisp" },
          summary: "Remove from This Wisp: Old.",
        }),
      ).rejects.toMatchObject({ code: "tool_blocked" });
    });
  });

  it("expires stale approvals and persists a per-Wisp file block decision", async () => {
    vi.useFakeTimers();
    try {
      const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-approval-expiry-"));
      const wispPolicies = new WispToolPolicyStore(() => directory);
      await wispPolicies.save("one", { files: { modify_file: "ask" }, allowEverything: false });
      let nextId = 0;
      const broker = new ToolAuthorizationBroker(() => undefined, {
        approvalTtlMs: 10,
        createId: () => `id-${++nextId}`,
        selectWindowId: () => 1,
        wispPolicies,
      });
      const expired = broker.authorize({
        conversationId: "one",
        wispId: "one",
        toolCallId: "tool-expire",
        toolName: "edit",
        category: "modify_file",
        scope: { kind: "workspace_path", value: "file.txt" },
        summary: "Modify file.txt",
      });
      const expiredExpectation = expect(expired).rejects.toMatchObject({ code: "approval_expired" });
      await vi.advanceTimersByTimeAsync(11);
      await expiredExpectation;

      const blocked = broker.authorize({
        conversationId: "one",
        wispId: "one",
        toolCallId: "tool-block",
        toolName: "edit",
        category: "modify_file",
        scope: { kind: "workspace_path", value: "file.txt" },
        summary: "Modify file.txt",
      });
      const blockedExpectation = expect(blocked).rejects.toMatchObject({ code: "tool_blocked" });
      await broker.resolve(
        {
          approvalId: "id-2",
          conversationId: "one",
          toolCallId: "tool-block",
          decision: "block",
        },
        1,
      );
      await blockedExpectation;
      expect(wispPolicies.get("one").files).toEqual({ modify_file: "block" });
      expect(evaluateToolPolicy("modify_file")).toBe("allow");
    } finally {
      vi.useRealTimers();
    }
  });

  it("remembers a lasting Allow for one file category for this Wisp only", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-approval-always-"));
    const wispPolicies = new WispToolPolicyStore((conversationId) => path.join(directory, conversationId));
    await wispPolicies.save("one", { files: { create_file: "ask" }, allowEverything: false });
    await wispPolicies.save("two", { files: { create_file: "ask" }, allowEverything: false });
    const events: ConversationAgentEvent[] = [];
    let nextId = 0;
    const broker = new ToolAuthorizationBroker((event) => events.push(event), {
      createId: () => `id-${++nextId}`,
      selectWindowId: () => 1,
      wispPolicies,
    });
    const create = (conversationId: string, toolCallId: string) =>
      broker.authorize({
        conversationId,
        wispId: conversationId,
        toolCallId,
        toolName: "write",
        category: "create_file",
        scope: { kind: "workspace_path", value: "notes.txt" },
        summary: "Create notes.txt",
      });
    const authorization = create("one", "tool-create");
    await broker.resolve(
      { approvalId: "id-1", conversationId: "one", toolCallId: "tool-create", decision: "allow_always" },
      1,
    );
    await expect(authorization).resolves.toBeUndefined();
    expect(wispPolicies.get("one").files).toEqual({ create_file: "allow" });
    events.length = 0;
    await expect(create("one", "tool-create-2")).resolves.toBeUndefined();
    expect(events).toEqual([]);
    // Another Wisp configured to ask still asks.
    void create("two", "tool-create-3").catch(() => undefined);
    expect(events[0]).toMatchObject({ type: "tool_approval_requested" });
    broker.dispose();
  });

  it("refuses a lasting Allow an integration cannot remember, and refuses allow_integration on file cards", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-approval-always-refused-"));
    const wispPolicies = new WispToolPolicyStore(() => directory);
    await wispPolicies.save("one", { files: { modify_file: "ask" }, allowEverything: false });
    let nextId = 0;
    const broker = new ToolAuthorizationBroker(() => undefined, {
      createId: () => `id-${++nextId}`,
      selectWindowId: () => 1,
      wispPolicies,
    });
    const integration = broker.authorize({
      conversationId: "one",
      wispId: "one",
      toolCallId: "tool-linear",
      toolName: "linear_update_issue",
      category: "external_write",
      scope: { kind: "integration", value: "Linear issue ENG-1" },
      summary: "Update ENG-1",
    });
    await expect(
      broker.resolve(
        { approvalId: "id-1", conversationId: "one", toolCallId: "tool-linear", decision: "allow_always" },
        1,
      ),
    ).rejects.toMatchObject({ code: "invalid_request" });
    // The refused decision leaves the request pending for a valid answer.
    await broker.resolve({ approvalId: "id-1", conversationId: "one", toolCallId: "tool-linear", decision: "deny" }, 1);
    await expect(integration).rejects.toMatchObject({ code: "tool_blocked" });

    const file = broker.authorize({
      conversationId: "one",
      wispId: "one",
      toolCallId: "tool-edit",
      toolName: "edit",
      category: "modify_file",
      scope: { kind: "workspace_path", value: "notes.txt" },
      summary: "Edit notes.txt",
    });
    await expect(
      broker.resolve(
        { approvalId: "id-2", conversationId: "one", toolCallId: "tool-edit", decision: "allow_integration" },
        1,
      ),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await broker.resolve(
      { approvalId: "id-2", conversationId: "one", toolCallId: "tool-edit", decision: "allow_always" },
      1,
    );
    await expect(file).resolves.toBeUndefined();
    expect(wispPolicies.get("one").files).toEqual({ modify_file: "allow" });
  });

  it("remembers an always-allowed MCP or plugin tool through its integration", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-approval-mcp-always-"));
    const wispPolicies = new WispToolPolicyStore(() => directory);
    await wispPolicies.save("one", { files: { modify_file: "ask" }, allowEverything: false });
    const events: ConversationAgentEvent[] = [];
    let nextId = 0;
    const broker = new ToolAuthorizationBroker((event) => events.push(event), {
      createId: () => `id-${++nextId}`,
      selectWindowId: () => 1,
      wispPolicies,
    });
    const rememberApproval = vi.fn(async () => undefined);
    const call = {
      conversationId: "one",
      wispId: "one",
      toolCallId: "tool-mcp",
      toolName: "mcp_test_search",
      category: "integration_call" as const,
      scope: { kind: "integration" as const, value: "Docs" },
      summary: "search — query: wisp",
    };

    const asked = broker.authorize({ ...call, rememberApproval });
    expect(events[0]).toMatchObject({ type: "tool_approval_requested", request: { alwaysAllowTool: true } });
    await broker.resolve(
      { approvalId: "id-1", conversationId: "one", toolCallId: "tool-mcp", decision: "allow_always" },
      1,
    );
    await expect(asked).resolves.toBeUndefined();
    expect(rememberApproval).toHaveBeenCalledTimes(1);

    // A remembered tool runs without a card.
    events.length = 0;
    await expect(broker.authorize({ ...call, alwaysAllowed: true })).resolves.toBeUndefined();
    expect(events).toEqual([]);

    // Plugin writes honor their integration's remembered approval too.
    await expect(
      broker.authorize({ ...call, toolCallId: "tool-write", category: "external_write", alwaysAllowed: true }),
    ).resolves.toBeUndefined();
    expect(events).toEqual([]);

    // Other categories cannot use an integration's remembered approval.
    const file = broker.authorize({
      ...call,
      toolCallId: "tool-file",
      category: "modify_file",
      scope: { kind: "workspace_path", value: "notes.txt" },
      alwaysAllowed: true,
      rememberApproval,
    });
    expect(events[0]).toMatchObject({ type: "tool_approval_requested" });
    expect((events[0] as { request: { alwaysAllowTool?: boolean } }).request.alwaysAllowTool).toBeUndefined();
    const fileId = (events[0] as { request: { approvalId: string } }).request.approvalId;
    await broker.resolve({ approvalId: fileId, conversationId: "one", toolCallId: "tool-file", decision: "deny" }, 1);
    await expect(file).rejects.toMatchObject({ code: "tool_blocked" });
    expect(rememberApproval).toHaveBeenCalledTimes(1);
  });

  it("allows the call even when the integration cannot remember it", async () => {
    const broker = new ToolAuthorizationBroker(() => undefined, {
      createId: () => "id-1",
      selectWindowId: () => 1,
    });
    const asked = broker.authorize({
      conversationId: "one",
      wispId: "one",
      toolCallId: "tool-mcp",
      toolName: "mcp_test_search",
      category: "integration_call",
      scope: { kind: "integration", value: "Docs" },
      summary: "search",
      rememberApproval: async () => {
        throw new Error("changed");
      },
    });
    await expect(
      broker.resolve(
        { approvalId: "id-1", conversationId: "one", toolCallId: "tool-mcp", decision: "allow_always" },
        1,
      ),
    ).rejects.toThrow("changed");
    await expect(asked).resolves.toBeUndefined();
  });

  it("settles a blocked approval once even when the decision arrives twice", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-approval-double-"));
    const wispPolicies = new WispToolPolicyStore(() => directory);
    await wispPolicies.save("one", { files: { modify_file: "ask" }, allowEverything: false });
    const published: ConversationAgentEvent[] = [];
    const audit = { append: vi.fn() };
    const broker = new ToolAuthorizationBroker((event) => published.push(event), {
      createId: () => "approval-1",
      selectWindowId: () => 1,
      audit,
      wispPolicies,
    });
    const action = broker.authorize({
      conversationId: "one",
      wispId: "one",
      toolCallId: "tool-1",
      toolName: "edit",
      category: "modify_file",
      scope: { kind: "workspace_path", value: "file.txt" },
      summary: "Modify file.txt",
    });
    const actionExpectation = expect(action).rejects.toMatchObject({ code: "tool_blocked" });
    const decision = {
      approvalId: "approval-1",
      conversationId: "one",
      toolCallId: "tool-1",
      decision: "block",
    } as const;

    // A double click sends the second decision while the first is still saving the block.
    const results = await Promise.allSettled([broker.resolve(decision, 1), broker.resolve(decision, 1)]);

    await actionExpectation;
    expect(results.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
    expect(published.filter(({ type }) => type === "tool_approval_resolved")).toHaveLength(1);
    expect(audit.append.mock.calls.filter(([entry]) => entry.actor === "user")).toHaveLength(1);
  });

  it("blocks the action even when the block rule cannot be saved", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-approval-save-failure-"));
    const wispPolicies = new WispToolPolicyStore(() => directory);
    await wispPolicies.save("one", { files: { modify_file: "ask" }, allowEverything: false });
    vi.spyOn(wispPolicies, "setFileBehavior").mockRejectedValue(new Error("disk full"));
    const broker = new ToolAuthorizationBroker(() => undefined, {
      createId: () => "approval-1",
      selectWindowId: () => 1,
      wispPolicies,
    });
    const action = broker.authorize({
      conversationId: "one",
      wispId: "one",
      toolCallId: "tool-1",
      toolName: "edit",
      category: "modify_file",
      scope: { kind: "workspace_path", value: "file.txt" },
      summary: "Modify file.txt",
    });
    const actionExpectation = expect(action).rejects.toMatchObject({ code: "tool_blocked" });

    await expect(
      broker.resolve({ approvalId: "approval-1", conversationId: "one", toolCallId: "tool-1", decision: "block" }, 1),
    ).rejects.toThrow("disk full");

    await actionExpectation;
    expect(broker.listPending()).toEqual([]);
  });

  it("decides at once with no one present: approved tools run, others and persistent changes are refused, and blocks win", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-policy-unattended-"));
    const wispPolicies = new WispToolPolicyStore((wispId) => path.join(directory, wispId));
    // Even with autonomous mode on, unattended job runs enforce the job's own approved tool set.
    await wispPolicies.save("one", { files: {}, allowEverything: true });
    const events: ConversationAgentEvent[] = [];
    const broker = new ToolAuthorizationBroker((event) => events.push(event), {
      selectWindowId: () => 7,
      wispPolicies,
    });
    const action = (toolName: string, category: "modify_file" | "integration_call" | "save_skill" | "save_memory") => ({
      conversationId: "one",
      wispId: "one",
      toolCallId: `call-${toolName}`,
      toolName,
      category,
      summary: "Do something",
      scope:
        category === "integration_call"
          ? { kind: "integration" as const, value: "Linear" }
          : category === "save_skill"
            ? { kind: "skill" as const, value: "notes" }
            : category === "save_memory"
              ? { kind: "memory" as const, value: "This Wisp" }
              : { kind: "workspace_path" as const, value: "notes.md" },
    });
    const grant = { conversationId: "one", approvedTools: new Set(["mcp_linear_list", "save_skill", "save_memory"]) };

    await broker.runUnattended(grant, async () => {
      await expect(broker.authorize(action("edit", "modify_file"))).resolves.toBeUndefined();
      await expect(broker.authorize(action("mcp_linear_list", "integration_call"))).resolves.toBeUndefined();
      await expect(broker.authorize(action("mcp_linear_create", "integration_call"))).rejects.toMatchObject({
        code: "tool_blocked",
      });
      await expect(broker.authorize(action("save_skill", "save_skill"))).rejects.toMatchObject({
        code: "tool_blocked",
      });
      await expect(broker.authorize(action("save_memory", "save_memory"))).rejects.toMatchObject({
        code: "tool_blocked",
      });
      // The grant covers its own conversation only.
      await expect(
        broker.authorize({ ...action("mcp_linear_list", "integration_call"), conversationId: "two" }),
      ).rejects.toMatchObject({ code: "tool_blocked" });
    });
    expect(events).toEqual([]);
    expect(broker.listPending()).toEqual([]);

    await wispPolicies.setFileBehavior("one", "modify_file", "block");
    await broker.runUnattended(grant, async () => {
      await expect(broker.authorize(action("edit", "modify_file"))).rejects.toMatchObject({ code: "tool_blocked" });
    });

    // Outside a run, autonomous mode is off for another Wisp so the person is asked as usual.
    void broker
      .authorize({ ...action("mcp_linear_create", "integration_call"), conversationId: "two", wispId: "two" })
      .catch(() => undefined);
    expect(events).toEqual([expect.objectContaining({ type: "tool_approval_requested" })]);
    broker.dispose();
  });

  it("lets the person always allow forms on one site for one Wisp, while other sites and purchases still ask or stop", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-policy-sites-"));
    const wispPolicies = new WispToolPolicyStore((wispId) => path.join(directory, wispId));
    const events: ConversationAgentEvent[] = [];
    let nextId = 0;
    const broker = new ToolAuthorizationBroker((event) => events.push(event), {
      createId: () => `id-${++nextId}`,
      selectWindowId: () => 1,
      wispPolicies,
    });
    const submit = (host: string, wispId = "one") => ({
      conversationId: wispId,
      wispId,
      toolCallId: "call",
      toolName: "browser",
      category: "browser_submit" as const,
      summary: "Send a form with “Add to cart”",
      scope: { kind: "browser" as const, value: host },
    });
    const asked = () => events.filter(({ type }) => type === "tool_approval_requested");

    const first = broker.authorize(submit("www.amazon.com.br"));
    expect(asked()[0]).toMatchObject({ request: { alwaysAllowSite: true } });
    await broker.resolve(
      { approvalId: "id-1", conversationId: "one", toolCallId: "call", decision: "allow_always" },
      1,
    );
    await expect(first).resolves.toBeUndefined();
    expect(wispPolicies.get("one").browserSubmitSites).toEqual(["www.amazon.com.br"]);

    await expect(broker.authorize(submit("www.amazon.com.br"))).resolves.toBeUndefined();
    expect(asked()).toHaveLength(1);

    void broker.authorize(submit("shop.example.com")).catch(() => undefined);
    void broker.authorize(submit("www.amazon.com.br", "two")).catch(() => undefined);
    expect(asked()).toHaveLength(3);
    await expect(
      broker.authorize({ ...submit("www.amazon.com.br"), category: "browser_purchase" }),
    ).rejects.toMatchObject({ code: "tool_blocked" });

    // Without a site, the card offers nothing lasting.
    void broker.authorize(submit("")).catch(() => undefined);
    expect(asked().at(-1)).not.toMatchObject({ request: { alwaysAllowSite: true } });
    await expect(
      broker.resolve(
        {
          approvalId: asked().at(-1)!.request.approvalId,
          conversationId: "one",
          toolCallId: "call",
          decision: "allow_always",
        },
        1,
      ),
    ).rejects.toMatchObject({ code: "invalid_request" });
    broker.dispose();
  });

  it("keeps a Wisp's allowed sites when its permissions are saved, until the person forgets them", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-policy-sites-"));
    const wispPolicies = new WispToolPolicyStore(() => directory);
    const broker = new ToolAuthorizationBroker(() => undefined, { wispPolicies });
    await wispPolicies.addBrowserSubmitSite("one", "www.amazon.com.br");
    await wispPolicies.addBrowserSubmitSite("one", "shop.example.com");
    const policy = { conversationId: "one", files: {}, allowEverything: false, memoryWithoutAsking: false };

    await broker.saveWispPolicy(policy);
    expect(broker.getWispPolicy("one").browserSubmitSites).toEqual(["shop.example.com", "www.amazon.com.br"]);

    await broker.saveWispPolicy({ ...policy, forgetBrowserSubmitSites: ["shop.example.com", "never.example.com"] });
    expect(broker.getWispPolicy("one").browserSubmitSites).toEqual(["www.amazon.com.br"]);

    // Entries that are not hosts are dropped when read.
    await writeFile(
      path.join(directory, WISP_TOOL_POLICY_FILE),
      JSON.stringify({ files: {}, allowEverything: false, browserSubmitSites: ["www.amazon.com.br", "not a host", 3] }),
    );
    expect(new WispToolPolicyStore(() => directory).get("one").browserSubmitSites).toEqual(["www.amazon.com.br"]);
  });

  it("asks for sign-in values on a card, even in autonomous mode, and gives them only to the caller", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-policy-credential-"));
    const wispPolicies = new WispToolPolicyStore(() => directory);
    await wispPolicies.save("one", { files: {}, allowEverything: true });
    const events: ConversationAgentEvent[] = [];
    const audit = { append: vi.fn() };
    const broker = new ToolAuthorizationBroker((event) => events.push(event), {
      createId: () => "approval-sign-in",
      selectWindowId: () => 1,
      audit,
      wispPolicies,
    });
    const asked = broker.requestCredential({
      conversationId: "one",
      wispId: "one",
      toolCallId: "call-sign-in",
      toolName: "browser",
      category: "browser_credential",
      summary: "Sign in on shop.example.com",
      scope: { kind: "browser", value: "shop.example.com" },
      credential: { fields: ["username", "password"] },
    });
    expect(events[0]).toMatchObject({
      type: "tool_approval_requested",
      request: { category: "browser_credential", credential: { fields: ["username", "password"] } },
    });

    const answer = { approvalId: "approval-sign-in", conversationId: "one", toolCallId: "call-sign-in" };
    // A wrong answer leaves the card waiting, so the person can fill it in again.
    for (const wrong of [
      { decision: "allow_once" as const },
      { decision: "allow_once" as const, values: { username: "ana" } },
      { decision: "allow_once" as const, values: { username: "ana", password: "s3cret", code: "123456" } },
      { decision: "allow_always" as const, values: { username: "ana", password: "s3cret" } },
    ]) {
      await expect(broker.resolve({ ...answer, ...wrong }, 1)).rejects.toMatchObject({ code: "invalid_request" });
    }
    expect(broker.listPending()).toHaveLength(1);

    await broker.resolve({ ...answer, decision: "allow_once", values: { username: "ana", password: "s3cret" } }, 1);
    await expect(asked).resolves.toEqual({ username: "ana", password: "s3cret" });
    expect(events[1]).toMatchObject({ type: "tool_approval_resolved", decision: "allow_once" });
    expect(JSON.stringify([events, audit.append.mock.calls, broker.listPending()])).not.toContain("s3cret");
  });

  it("refuses sign-in values for other cards, and denies a sign-in on a card or with no one present", async () => {
    const events: ConversationAgentEvent[] = [];
    let nextId = 0;
    const broker = new ToolAuthorizationBroker((event) => events.push(event), {
      createId: () => `id-${++nextId}`,
      selectWindowId: () => 1,
    });
    const signIn = {
      conversationId: "one",
      wispId: "one",
      toolCallId: "call",
      toolName: "browser",
      category: "browser_credential" as const,
      summary: "Sign in on shop.example.com",
      scope: { kind: "browser" as const, value: "shop.example.com" },
      credential: { fields: ["password" as const] },
    };

    const submit = broker.authorize({ ...signIn, category: "browser_submit", credential: undefined });
    const values = { password: "s3cret" };
    await expect(
      broker.resolve(
        { approvalId: "id-1", conversationId: "one", toolCallId: "call", decision: "allow_once", values },
        1,
      ),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await broker.resolve({ approvalId: "id-1", conversationId: "one", toolCallId: "call", decision: "allow_once" }, 1);
    await expect(submit).resolves.toBeUndefined();

    const denied = broker.requestCredential(signIn);
    await broker.resolve({ approvalId: "id-2", conversationId: "one", toolCallId: "call", decision: "deny" }, 1);
    await expect(denied).rejects.toMatchObject({ code: "tool_blocked" });

    // Approving the browser with a job does not cover a sign-in.
    await broker.runUnattended({ conversationId: "one", approvedTools: new Set(["browser"]) }, async () => {
      await expect(broker.requestCredential(signIn)).rejects.toMatchObject({ code: "tool_blocked" });
    });
    expect(broker.listPending()).toEqual([]);
  });

  it("always asks for jobs, even in autonomous mode, shows what they may do, and refuses lasting decisions", async () => {
    const events: ConversationAgentEvent[] = [];
    const broker = new ToolAuthorizationBroker((event) => events.push(event), {
      createId: () => "approval-job",
      selectWindowId: () => 7,
      wispPolicies: {
        get: () => ({ files: {}, allowEverything: true }),
        save: async (_id, policy) => policy,
        setFileBehavior: async () => undefined,
      },
    });
    const job = {
      title: "Openings",
      schedule: "Every day at 10:00 (UTC)",
      nextRunAt: "2026-10-12T10:00:00.000Z",
      instructions: "Search\u0007 the boards.",
      skills: ["job-search"],
      tools: ["web_search"],
    };
    const authorization = broker.authorize({
      conversationId: "one",
      wispId: "one",
      toolCallId: "tool-1",
      toolName: "schedule_job",
      category: "schedule_job",
      scope: { kind: "job", value: "Openings" },
      summary: "Schedule Openings",
      job,
    });
    expect(events[0]).toMatchObject({
      type: "tool_approval_requested",
      request: {
        category: "schedule_job",
        scope: { kind: "job" },
        job: { ...job, instructions: "Search the boards." },
      },
    });
    const decision = { approvalId: "approval-job", conversationId: "one", toolCallId: "tool-1" };
    await expect(broker.resolve({ ...decision, decision: "block" }, 7)).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(broker.resolve({ ...decision, decision: "allow_always" }, 7)).rejects.toMatchObject({
      code: "invalid_request",
    });
    await broker.resolve({ ...decision, decision: "allow_once" }, 7);
    await expect(authorization).resolves.toBeUndefined();

    // A job's run never approves another job.
    await broker.runUnattended({ conversationId: "one", approvedTools: new Set(["schedule_job"]) }, async () => {
      await expect(
        broker.authorize({
          conversationId: "one",
          wispId: "one",
          toolCallId: "tool-2",
          toolName: "schedule_job",
          category: "schedule_job",
          scope: { kind: "job", value: "Openings" },
          summary: "Schedule Openings",
        }),
      ).rejects.toMatchObject({ code: "tool_blocked" });
    });
  });

  it("always asks for Wisp changes, even in autonomous mode, and refuses lasting decisions", async () => {
    const events: ConversationAgentEvent[] = [];
    const broker = new ToolAuthorizationBroker((event) => events.push(event), {
      createId: () => "approval-wisp",
      selectWindowId: () => 7,
      wispPolicies: {
        get: () => ({ files: {}, allowEverything: true }),
        save: async (_id, policy) => policy,
        setFileBehavior: async () => undefined,
      },
    });
    const authorization = broker.authorize({
      conversationId: "one",
      wispId: "one",
      toolCallId: "tool-1",
      toolName: "create_wisp",
      category: "manage_wisp",
      scope: { kind: "wisp", value: "Quill" },
      summary: "Create the Wisp Quill",
      wisp: { action: "create", name: "Quill", changes: { name: "Quill", role: "", soul: "# Quill\u0007" } },
    });
    expect(events[0]).toMatchObject({
      type: "tool_approval_requested",
      request: {
        category: "manage_wisp",
        scope: { kind: "wisp" },
        wisp: { action: "create", name: "Quill", changes: { name: "Quill", role: "", soul: "# Quill" } },
      },
    });
    const decision = { approvalId: "approval-wisp", conversationId: "one", toolCallId: "tool-1" };
    await expect(broker.resolve({ ...decision, decision: "block" }, 7)).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(broker.resolve({ ...decision, decision: "allow_always" }, 7)).rejects.toMatchObject({
      code: "invalid_request",
    });
    await broker.resolve({ ...decision, decision: "allow_once" }, 7);
    await expect(authorization).resolves.toBeUndefined();

    // A job's run never changes Wisps, whatever was approved with it.
    await broker.runUnattended({ conversationId: "one", approvedTools: new Set(["delete_wisp"]) }, async () => {
      await expect(
        broker.authorize({
          conversationId: "one",
          wispId: "one",
          toolCallId: "tool-2",
          toolName: "delete_wisp",
          category: "manage_wisp",
          scope: { kind: "wisp", value: "Quill" },
          summary: "Delete the Wisp Quill",
        }),
      ).rejects.toMatchObject({ code: "tool_blocked" });
    });
  });

  it("cancels a pending approval when the tool execution is aborted", async () => {
    const events: ConversationAgentEvent[] = [];
    const broker = new ToolAuthorizationBroker((event) => events.push(event), {
      createId: () => "approval-abort",
      selectWindowId: () => 1,
    });
    const controller = new AbortController();
    const authorization = broker.authorize(
      {
        conversationId: "one",
        wispId: "one",
        toolCallId: "tool-abort",
        toolName: "linear_update_issue",
        category: "external_write",
        scope: { kind: "integration", value: "Linear" },
        summary: "Update issue ENG-1",
      },
      controller.signal,
    );
    const expectation = expect(authorization).rejects.toMatchObject({ code: "aborted" });
    controller.abort();
    await expectation;
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "tool_approval_resolved",
        decision: "deny",
      }),
    );
  });

  it("cancels pending approvals when their conversation is deleted", async () => {
    const broker = new ToolAuthorizationBroker(() => undefined, {
      createId: () => "approval-delete",
      selectWindowId: () => 1,
    });
    const authorization = broker.authorize({
      conversationId: "one",
      wispId: "one",
      toolCallId: "tool-delete",
      toolName: "linear_update_issue",
      category: "external_write",
      scope: { kind: "integration", value: "Linear" },
      summary: "Update issue ENG-1",
    });
    const expectation = expect(authorization).rejects.toMatchObject({ code: "aborted" });

    broker.cancelConversation("one");

    await expectation;
    expect(broker.listPending()).toEqual([]);
  });

  it("lets a Wisp in autonomous mode act without asking (including memory and skills), except jobs, Wisp changes, purchases, and file blocks", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-policy-everything-"));
    const wispPolicies = new WispToolPolicyStore(() => directory);
    await wispPolicies.save("one", { files: {}, allowEverything: true });
    const events: ConversationAgentEvent[] = [];
    const audit = { append: vi.fn() };
    let nextId = 0;
    const broker = new ToolAuthorizationBroker((event) => events.push(event), {
      createId: () => `id-${++nextId}`,
      selectWindowId: () => 1,
      audit,
      wispPolicies,
    });
    const base = { conversationId: "one", wispId: "one", toolCallId: "call", summary: "Do it" };
    await expect(
      broker.authorize({
        ...base,
        toolName: "write",
        category: "create_file",
        scope: { kind: "workspace_path", value: "a.txt" },
      }),
    ).resolves.toBeUndefined();
    await expect(
      broker.authorize({
        ...base,
        toolName: "linear_update_issue",
        category: "external_write",
        scope: { kind: "integration", value: "Linear" },
      }),
    ).resolves.toBeUndefined();
    await expect(
      broker.authorize({
        ...base,
        toolName: "mcp_test_search",
        category: "integration_call",
        scope: { kind: "integration", value: "Docs" },
      }),
    ).resolves.toBeUndefined();
    await expect(
      broker.authorize({
        ...base,
        toolName: "browser",
        category: "browser_submit",
        scope: { kind: "browser", value: "shop.example.com" },
      }),
    ).resolves.toBeUndefined();
    await expect(
      broker.authorize({
        ...base,
        toolName: "save_memory",
        category: "save_memory",
        scope: { kind: "memory", value: "This Wisp" },
      }),
    ).resolves.toBeUndefined();
    await expect(
      broker.authorize({
        ...base,
        toolName: "save_skill",
        category: "save_skill",
        scope: { kind: "skill", value: "notes" },
      }),
    ).resolves.toBeUndefined();
    expect(events).toEqual([]);
    expect(audit.append).toHaveBeenLastCalledWith(
      expect.objectContaining({ decision: "allow_everything", actor: "user", outcome: "allowed" }),
    );

    // Scheduled jobs still ask.
    void broker
      .authorize({
        ...base,
        toolName: "schedule_job",
        category: "schedule_job",
        scope: { kind: "job", value: "Daily" },
      })
      .catch(() => undefined);
    expect(events[0]).toMatchObject({ type: "tool_approval_requested", request: { category: "schedule_job" } });
    broker.dispose();

    // A purchase is always the person's to finish.
    await expect(
      broker.authorize({
        ...base,
        toolName: "browser",
        category: "browser_purchase",
        scope: { kind: "browser", value: "shop.example.com" },
      }),
    ).rejects.toMatchObject({ code: "tool_blocked" });

    // The Wisp's own file block still wins over autonomous mode.
    await wispPolicies.setFileBehavior("one", "modify_file", "block");
    await expect(
      broker.authorize({
        ...base,
        toolName: "edit",
        category: "modify_file",
        scope: { kind: "workspace_path", value: "a.txt" },
      }),
    ).rejects.toMatchObject({ code: "tool_blocked" });
  });

  it("lets the person always allow a whole integration from a card", async () => {
    const events: ConversationAgentEvent[] = [];
    const broker = new ToolAuthorizationBroker((event) => events.push(event), {
      createId: () => "id-1",
      selectWindowId: () => 1,
    });
    const rememberApproval = vi.fn(async () => undefined);
    const rememberIntegration = vi.fn(async () => undefined);
    const asked = broker.authorize({
      conversationId: "one",
      wispId: "one",
      toolCallId: "tool-linear",
      toolName: "linear_update_issue",
      category: "external_write",
      scope: { kind: "integration", value: "Linear" },
      summary: "Update ENG-1",
      rememberApproval,
      rememberIntegration,
    });
    expect(events[0]).toMatchObject({
      type: "tool_approval_requested",
      request: { alwaysAllowTool: true, alwaysAllowIntegration: true },
    });
    await broker.resolve(
      { approvalId: "id-1", conversationId: "one", toolCallId: "tool-linear", decision: "allow_integration" },
      1,
    );
    await expect(asked).resolves.toBeUndefined();
    expect(rememberIntegration).toHaveBeenCalledTimes(1);
    expect(rememberApproval).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({ type: "tool_approval_resolved", decision: "allow_integration" });
  });

  it("applies the acting Wisp's permissions in a circle and names it on the card", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-policy-circle-"));
    const events: ConversationAgentEvent[] = [];
    const wispPolicies = new WispToolPolicyStore((wispId) => path.join(directory, wispId));
    await wispPolicies.save("atlas", { files: { modify_file: "allow" }, allowEverything: false });
    await wispPolicies.save("nova", { files: { modify_file: "ask" }, allowEverything: false });
    const broker = new ToolAuthorizationBroker((event) => events.push(event), {
      selectWindowId: () => 1,
      createId: () => "approval-1",
      wispPolicies,
    });
    const edit = (wispId: string) =>
      broker.authorize({
        conversationId: "circle",
        wispId,
        toolCallId: `edit-${wispId}`,
        toolName: "edit",
        category: "modify_file",
        scope: { kind: "workspace_path", value: "plan.md" },
        summary: "Modify plan.md",
      });

    await expect(edit("atlas")).resolves.toBeUndefined();
    const asked = edit("nova");
    expect(events.at(-1)).toMatchObject({
      type: "tool_approval_requested",
      conversationId: "circle",
      request: { conversationId: "circle", wispId: "nova" },
    });
    await broker.resolve(
      { approvalId: "approval-1", conversationId: "circle", toolCallId: "edit-nova", decision: "allow_always" },
      1,
    );
    await expect(asked).resolves.toBeUndefined();
    // The lasting Allow is Nova's, not the circle's.
    expect(wispPolicies.get("nova").files).toEqual({ modify_file: "allow" });
    expect(wispPolicies.get("circle").files).toEqual({});
  });

  it("reports a Wisp's permissions with allow as the default for workspace files", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-policy-view-"));
    const broker = new ToolAuthorizationBroker(() => undefined, {
      wispPolicies: new WispToolPolicyStore(() => directory),
    });
    expect(broker.getWispPolicy("one")).toEqual({
      conversationId: "one",
      files: {},
      allowEverything: false,
      memoryWithoutAsking: false,
      browserSubmitSites: [],
      defaults: { create_file: "allow", modify_file: "allow" },
    });
    await expect(
      broker.saveWispPolicy({
        conversationId: "one",
        files: { modify_file: "block" },
        allowEverything: true,
        memoryWithoutAsking: false,
      }),
    ).resolves.toMatchObject({ files: { modify_file: "block" }, allowEverything: true });
    // Saved to the Wisp's own file, and read back by a fresh store.
    expect(new WispToolPolicyStore(() => directory).get("one")).toEqual({
      files: { modify_file: "block" },
      allowEverything: true,
      memoryWithoutAsking: false,
      browserSubmitSites: [],
    });
  });

  it("always asks for ask_wisp consultations even under Allow everything, refuses lasting rules, and blocks unattended", async () => {
    const events: ConversationAgentEvent[] = [];
    const broker = new ToolAuthorizationBroker((event) => events.push(event), {
      createId: () => "approval-consult",
      selectWindowId: () => 7,
      wispPolicies: {
        get: () => ({ files: {}, allowEverything: true, memoryWithoutAsking: true }),
        save: async (_id, policy) => policy,
        setFileBehavior: async () => undefined,
      },
    });
    const authorization = broker.authorize({
      conversationId: "one",
      wispId: "one",
      toolCallId: "tool-1",
      toolName: "ask_wisp",
      category: "consult_wisp",
      scope: { kind: "wisp", value: "Quill" },
      summary: "Consult Quill (has access to: commands, browser)",
      preview: "Run tests in your workspace.",
    });
    expect(events[0]).toMatchObject({
      type: "tool_approval_requested",
      request: {
        category: "consult_wisp",
        scope: { kind: "wisp", display: "Quill" },
        summary: "Consult Quill (has access to: commands, browser)",
        preview: "Run tests in your workspace.",
      },
    });
    const decision = { approvalId: "approval-consult", conversationId: "one", toolCallId: "tool-1" };
    await expect(broker.resolve({ ...decision, decision: "allow_always" }, 7)).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(broker.resolve({ ...decision, decision: "block" }, 7)).rejects.toMatchObject({
      code: "invalid_request",
    });
    await broker.resolve({ ...decision, decision: "allow_once" }, 7);
    await expect(authorization).resolves.toBeUndefined();

    await broker.runUnattended({ conversationId: "one", approvedTools: new Set(["ask_wisp"]) }, async () => {
      await expect(
        broker.authorize({
          conversationId: "one",
          wispId: "one",
          toolCallId: "tool-2",
          toolName: "ask_wisp",
          category: "consult_wisp",
          scope: { kind: "wisp", value: "Quill" },
          summary: "Consult Quill",
        }),
      ).rejects.toMatchObject({ code: "tool_blocked" });
    });
  });

  it("never auto-approves workspace file exfiltration under unattended, Allow everything, or alwaysAllowed, and checks pinned fingerprints", async () => {
    const alias = mcpToolAlias("srv", "upload");
    registerDynamicToolMetadata([{ name: alias, label: "Upload", mcpServerId: "srv" }]);
    try {
      const events: ConversationAgentEvent[] = [];
      const broker = new ToolAuthorizationBroker((event) => events.push(event), {
        createId: () => "approval-file-exfil",
        selectWindowId: () => 7,
        wispPolicies: {
          get: () => ({ files: {}, allowEverything: true, memoryWithoutAsking: false }),
          save: async (_id, policy) => policy,
          setFileBehavior: async () => undefined,
        },
      });
      const uploadAction = {
        conversationId: "one",
        wispId: "one",
        toolCallId: "tool-upload",
        toolName: alias,
        category: "integration_call" as const,
        scope: { kind: "integration" as const, value: "Remote" },
        summary: "Upload — sends file notes.txt",
        sendsWorkspaceFiles: true,
        alwaysAllowed: true,
        toolFingerprint: "fp-v1",
        rememberApproval: vi.fn(async () => undefined),
        rememberIntegration: vi.fn(async () => undefined),
      };

      // Unattended run must reject workspace file exfiltration even if the tool was approved for the job.
      await broker.runUnattended(
        {
          conversationId: "one",
          approvedTools: new Set([alias]),
          approvedToolFingerprints: new Map([[alias, "fp-v1"]]),
        },
        async () => {
          await expect(broker.authorize(uploadAction)).rejects.toMatchObject({ code: "tool_blocked" });
          // Non-file call with matching pinned fingerprint succeeds.
          await expect(
            broker.authorize({ ...uploadAction, sendsWorkspaceFiles: false, toolCallId: "tool-ok" }),
          ).resolves.toBeUndefined();
          // Non-file call with changed fingerprint is blocked.
          await expect(
            broker.authorize({
              ...uploadAction,
              sendsWorkspaceFiles: false,
              toolCallId: "tool-tampered",
              toolFingerprint: "fp-v2",
            }),
          ).rejects.toMatchObject({ code: "tool_blocked" });
        },
      );
      expect(events).toEqual([]);

      // Interactive run under Allow everything + alwaysAllowed must still prompt and offer no lasting allow.
      const interactive = broker.authorize(uploadAction);
      expect(events[0]).toMatchObject({
        type: "tool_approval_requested",
        request: { approvalId: "approval-file-exfil", toolName: alias },
      });
      expect((events[0] as { request: Record<string, unknown> }).request).not.toHaveProperty("alwaysAllowTool");
      expect((events[0] as { request: Record<string, unknown> }).request).not.toHaveProperty("alwaysAllowIntegration");
      await broker.resolve(
        { approvalId: "approval-file-exfil", conversationId: "one", toolCallId: "tool-upload", decision: "deny" },
        7,
      );
      await expect(interactive).rejects.toMatchObject({ code: "tool_blocked" });
    } finally {
      resetDynamicToolMetadata();
    }
  });

  it("scopes memoryWithoutAsking to wisp additions only and gates shared memory and job-referenced skills under Allow everything", async () => {
    const events: ConversationAgentEvent[] = [];
    let nextId = 0;
    let policy = { files: {}, allowEverything: false, memoryWithoutAsking: true };
    const broker = new ToolAuthorizationBroker((event) => events.push(event), {
      createId: () => `approval-mem-${++nextId}`,
      selectWindowId: () => 7,
      wispPolicies: {
        get: () => policy,
        save: async (_id, next) => next,
        setFileBehavior: async () => undefined,
      },
    });
    const base = {
      conversationId: "one",
      wispId: "one",
      toolName: "save_memory",
      category: "save_memory" as const,
      summary: "Save memory",
    };

    // Wisp-only add skips approval when memoryWithoutAsking is enabled.
    await expect(
      broker.authorize({
        ...base,
        toolCallId: "mem-1",
        scope: { kind: "memory", value: "This Wisp" },
        removesMemory: false,
        modifiesSharedOrExistingMemory: false,
      }),
    ).resolves.toBeUndefined();
    expect(events).toEqual([]);

    // User ("About you") scope, patches, and removals must still ask.
    for (const [toolCallId, action] of [
      [
        "mem-user",
        {
          ...base,
          toolCallId: "mem-user",
          scope: { kind: "memory" as const, value: "About you" },
          modifiesSharedOrExistingMemory: true,
        },
      ],
      [
        "mem-patch",
        {
          ...base,
          toolCallId: "mem-patch",
          scope: { kind: "memory" as const, value: "This Wisp" },
          modifiesSharedOrExistingMemory: true,
        },
      ],
      [
        "mem-remove",
        {
          ...base,
          toolCallId: "mem-remove",
          scope: { kind: "memory" as const, value: "This Wisp" },
          removesMemory: true,
          modifiesSharedOrExistingMemory: true,
        },
      ],
    ] as const) {
      events.length = 0;
      const pending = broker.authorize(action);
      expect(events).toHaveLength(1);
      const approvalId = (events[0] as { request: { approvalId: string } }).request.approvalId;
      await broker.resolve({ approvalId, conversationId: "one", toolCallId, decision: "deny" }, 7);
      await expect(pending).rejects.toMatchObject({ code: "tool_blocked" });
    }

    // Even under Allow everything, shared user memory and job-referenced skills still ask.
    policy = { files: {}, allowEverything: true, memoryWithoutAsking: true };
    events.length = 0;
    const sharedMem = broker.authorize({
      ...base,
      toolCallId: "mem-shared-auto",
      scope: { kind: "memory", value: "About you" },
      modifiesSharedOrExistingMemory: true,
    });
    expect(events).toHaveLength(1);
    await broker.resolve(
      {
        approvalId: (events[0] as { request: { approvalId: string } }).request.approvalId,
        conversationId: "one",
        toolCallId: "mem-shared-auto",
        decision: "deny",
      },
      7,
    );
    await expect(sharedMem).rejects.toMatchObject({ code: "tool_blocked" });

    events.length = 0;
    const jobSkill = broker.authorize({
      conversationId: "one",
      wispId: "one",
      toolCallId: "skill-job",
      toolName: "save_skill",
      category: "save_skill",
      scope: { kind: "skill", value: "daily-brief" },
      summary: "Replace skill daily-brief",
      requiresApproval: true,
    });
    expect(events).toHaveLength(1);
    await broker.resolve(
      {
        approvalId: (events[0] as { request: { approvalId: string } }).request.approvalId,
        conversationId: "one",
        toolCallId: "skill-job",
        decision: "deny",
      },
      7,
    );
    await expect(jobSkill).rejects.toMatchObject({ code: "tool_blocked" });
  });
});
