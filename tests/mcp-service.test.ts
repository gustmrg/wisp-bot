import { mkdir, mkdtemp, readFile, readdir, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { getToolMetadata, resetDynamicToolMetadata } from "../shared/tool-catalog.js";
import { McpOAuthProvider, type McpSignInBrowser } from "../backend/mcp-oauth.js";
import { McpSecretStore } from "../backend/mcp-secret-store.js";
import { McpService, type McpServiceOptions } from "../backend/mcp-service.js";
import {
  McpTransportError,
  type McpConnection,
  type McpConnectionAuth,
  type McpConnectionOptions,
} from "../backend/mcp-bridge.js";
import type { McpSettingsView } from "../shared/mcp.js";
import type { EncryptionService } from "../backend/encrypted-credential-store.js";
import type { ToolAuthorizationBroker } from "../backend/tool-authorization-broker.js";
import { ownConversation } from "../backend/integration-tool-source.js";

const encryption: EncryptionService = {
  isAvailable: () => encryptionAvailable,
  encrypt: (value) => Buffer.from(value, "utf8"),
  decrypt: (value) => value.toString("utf8"),
};
let encryptionAvailable = true;

interface ConnectionFixture {
  outcome: "connected" | "needs_sign_in" | Error;
  tools: Array<{ name: string; description?: string; inputSchema?: unknown }>;
  result?: unknown;
  /** Holds connect() until settled, simulating the interactive browser wait. */
  gate?: Promise<"connected" | "needs_sign_in">;
}

class FakeConnection implements McpConnection {
  connects = 0;
  closed = 0;
  calls: Array<{ name: string; args: Record<string, unknown> }> = [];

  constructor(
    private readonly fixture: ConnectionFixture,
    private readonly options: McpConnectionOptions = {},
  ) {}

  get connectionStatus(): "connected" | "idle" {
    return this.connects > 0 && this.closed === 0 ? "connected" : "idle";
  }

  auths: McpConnectionAuth[] = [];

  async connect(endpoint: string, auth: McpConnectionAuth): Promise<"connected" | "needs_sign_in"> {
    this.connects += 1;
    this.auths.push(auth);
    const outcome = this.fixture.gate ? await this.fixture.gate : this.fixture.outcome;
    if (outcome instanceof Error) {
      this.options.onConnectFailed?.({ endpoint, reason: outcome.message });
      throw outcome;
    }
    return outcome;
  }

  async listTools() {
    return this.fixture.tools;
  }

  async callTool(name: string, args: Record<string, unknown>) {
    this.calls.push({ name, args });
    if (this.fixture.result instanceof Error) throw this.fixture.result;
    return this.fixture.result ?? { content: [{ type: "text", text: `ran ${name}` }] };
  }

  async close() {
    this.closed += 1;
  }
}

interface ServiceOverrides {
  authorizationBroker?: Pick<ToolAuthorizationBroker, "authorize">;
  /** Fixtures handed to createOAuthProvider in creation order. */
  oauthProviders?: ReadonlyArray<Record<string, unknown>>;
  onSettingsChanged?: (view: McpSettingsView) => void;
  /** Every conversation's workspace; omitted, file references are refused. */
  workspaceDirectory?: string;
  logger?: McpServiceOptions["logger"];
  poolIdleMs?: number;
  maxPoolSize?: number;
  now?: () => number;
}

/** Minimal provider surface used by sign-in flows; tests assert on counters. */
function fakeOAuthProvider(): Record<string, unknown> {
  return {
    cancelled: 0,
    disposed: 0,
    loadPersistedTokens: async () => undefined,
    loadPersistedClientInformation: async () => undefined,
    ensureCallbackServer: async () => "http://127.0.0.1:9/callback",
    setSignInBrowser: () => undefined,
    cancelSignIn(this: { cancelled: number }) {
      this.cancelled += 1;
    },
    dispose(this: { disposed: number }) {
      this.disposed += 1;
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const TOOL = {
  name: "search",
  description: "Search things",
  inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
};

let serverCounter = 0;

async function createService(
  {
    authorizationBroker,
    oauthProviders,
    onSettingsChanged,
    workspaceDirectory,
    logger,
    poolIdleMs,
    maxPoolSize,
    now,
  }: ServiceOverrides = {},
  connections: ReadonlyArray<ConnectionFixture> = [],
) {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "wisp-mcp-"));
  const created: FakeConnection[] = [];
  const createdProviders: McpOAuthProvider[] = [];
  const broker = authorizationBroker ?? { authorize: vi.fn(async () => undefined) };
  const service = new McpService({
    dataDirectory,
    encryption,
    authorizationBroker: broker,
    resolveWisp: (conversationId) => `session-${conversationId}`,
    openExternal: vi.fn(async () => undefined),
    ...(onSettingsChanged ? { onSettingsChanged } : {}),
    ...(workspaceDirectory ? { resolveWorkspaceDirectory: () => workspaceDirectory } : {}),
    ...(logger ? { logger } : {}),
    ...(poolIdleMs === undefined ? {} : { poolIdleMs }),
    ...(maxPoolSize === undefined ? {} : { maxPoolSize }),
    ...(now ? { now } : {}),
    createConnection: (options: McpConnectionOptions): McpConnection => {
      const fixture = connections[created.length] ?? { outcome: new Error("no fixture"), tools: [] };
      const connection = new FakeConnection(fixture, options);
      created.push(connection);
      return connection;
    },
    // Real providers unless a test hands in fixtures to assert on.
    ...(oauthProviders
      ? {
          createOAuthProvider: (): McpOAuthProvider => {
            const provider =
              (oauthProviders[createdProviders.length] as McpOAuthProvider | undefined) ??
              (fakeOAuthProvider() as McpOAuthProvider);
            createdProviders.push(provider);
            return provider;
          },
        }
      : {}),
  });
  await service.load();
  return { service, dataDirectory, created, broker, createdProviders };
}

async function addServer(
  service: McpService,
  config: { endpoint?: string; authMode?: "none" | "header" | "oauth"; enabled?: boolean } = {},
) {
  serverCounter += 1;
  const view = await service.save({
    name: `Server ${serverCounter}`,
    endpoint: config.endpoint ?? `https://server-${serverCounter}.example.com/mcp`,
    authMode: config.authMode ?? "none",
    enabled: config.enabled ?? true,
  });
  const server = view.servers.find(({ name }) => name === `Server ${serverCounter}`)!;
  return { serverId: server.serverId, server };
}

/** Re-saves an existing server with only the enablement flag changed. */
async function setEnabled(
  service: McpService,
  server: { serverId: string; name: string; endpoint: string; authMode: "none" | "header" | "oauth" },
  enabled: boolean,
) {
  return service.save({
    serverId: server.serverId,
    name: server.name,
    endpoint: server.endpoint,
    authMode: server.authMode,
    enabled,
  });
}

async function grantAccess(service: McpService, conversationId: string, serverId: string) {
  const access = service.getAccess({ conversationId });
  // Grant forms carry every server; only the target server's entry changes.
  const grants = access.grants.map((grant) =>
    grant.serverId === serverId ? { ...grant, access: "use_with_approval" as const } : grant,
  );
  return service.saveAccess({ conversationId, revision: access.revision, grants });
}

/** Parses outside the mutation queue reject synchronously; normalize to promises. */
function saveAsync(service: McpService, payload: Record<string, unknown>) {
  return Promise.resolve().then(() => service.save(payload));
}

type ExecutableDefinition = {
  execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<{ content: Array<{ text: string }> }>;
};

async function firstDefinition(service: McpService, conversationId = "wisp-a"): Promise<ExecutableDefinition> {
  const snapshot = await service.getSnapshot(ownConversation(conversationId));
  return snapshot.definitions[0] as unknown as ExecutableDefinition;
}

/** True once a tool call has started opening its pooled connection. */
function connectsStarted(service: McpService): boolean {
  return (service as unknown as { connecting: Map<string, unknown> }).connecting.size > 0;
}

afterEach(() => {
  resetDynamicToolMetadata();
  encryptionAvailable = true;
});

describe("McpService", () => {
  it("adds a server, persists it, and restores it on reload", async () => {
    const { service, dataDirectory } = await createService();
    const { serverId } = await addServer(service);

    const restored = new McpService({
      dataDirectory,
      encryption,
      authorizationBroker: { authorize: vi.fn() },
      resolveWisp: (id) => `session-${id}`,
      openExternal: vi.fn(async () => undefined),
    });
    await restored.load();
    const view = await restored.getView();
    expect(view.servers).toHaveLength(1);
    expect(view.servers[0]?.serverId).toBe(serverId);
    expect(view.servers[0]?.state).toBe("configured");
  });

  it("recovers from a corrupt store with every server gone", async () => {
    const { service, dataDirectory } = await createService();
    await addServer(service);
    await writeFile(path.join(dataDirectory, "mcp-servers.json"), "{not json", "utf8");

    const recovered = new McpService({
      dataDirectory,
      encryption,
      authorizationBroker: { authorize: vi.fn() },
      resolveWisp: (id) => `session-${id}`,
      openExternal: vi.fn(async () => undefined),
    });
    await recovered.load();
    expect((await recovered.getView()).servers).toEqual([]);
    const files = await readdir(dataDirectory);
    expect(files.some((file) => file.startsWith("mcp-servers.json.corrupt-"))).toBe(true);
  });

  it("rejects local process configuration and non-HTTPS endpoints at the boundary", async () => {
    const { service } = await createService();
    await expect(
      saveAsync(service, { name: "Local", endpoint: "https://x.example.com", authMode: "none", command: "node" }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      saveAsync(service, { name: "Insecure", endpoint: "http://x.example.com/mcp", authMode: "none" }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      saveAsync(service, { name: "Userinfo", endpoint: "https://user:pass@example.com/mcp", authMode: "none" }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      saveAsync(service, { name: "Env", endpoint: "https://x.example.com/mcp", authMode: "none", env: { FOO: "1" } }),
    ).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("denies every Wisp by default and requires an enabled connection before granting", async () => {
    const { service } = await createService();
    const { serverId, server } = await addServer(service, { enabled: false });

    const access = service.getAccess({ conversationId: "wisp-a" });
    expect(access.grants).toEqual([{ serverId, access: "none" }]);

    await expect(
      service.saveAccess({
        conversationId: "wisp-a",
        revision: access.revision,
        grants: [{ serverId, access: "use_with_approval" }],
      }),
    ).rejects.toMatchObject({ code: "configuration_required" });

    await setEnabled(service, server, true);
    await grantAccess(service, "wisp-a", serverId);
    expect(service.getAccess({ conversationId: "wisp-a" }).grants).toEqual([{ serverId, access: "use_with_approval" }]);
  });

  it("rejects stale access saves but keeps the revision scoped to the Wisp's granted servers", async () => {
    const connections = [{ outcome: "connected" as const, tools: [TOOL] }];
    const { service } = await createService({}, connections);
    const { serverId } = await addServer(service);
    const unrelated = await addServer(service, { enabled: false });
    await grantAccess(service, "wisp-a", serverId);
    const revisionBefore = service.getAccess({ conversationId: "wisp-a" }).revision;

    // An unrelated server's configuration change must not invalidate Wisp A.
    await setEnabled(service, unrelated.server, unrelated.server.enabled);
    expect(service.getAccess({ conversationId: "wisp-a" }).revision).toBe(revisionBefore);

    // Another Wisp's grants must not invalidate Wisp A either.
    const other = await addServer(service);
    await grantAccess(service, "wisp-b", other.serverId);
    expect(service.getAccess({ conversationId: "wisp-a" }).revision).toBe(revisionBefore);

    // A stale save is still rejected.
    await expect(
      service.saveAccess({
        conversationId: "wisp-a",
        revision: "0".repeat(64),
        grants: [{ serverId, access: "none" }],
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });

    // Changing the granted server's endpoint does invalidate the form.
    await service.save({
      serverId,
      name: "Server 1",
      endpoint: "https://moved.example.com/mcp",
      authMode: "none",
      enabled: true,
    });
    expect(service.getAccess({ conversationId: "wisp-a" }).revision).not.toBe(revisionBefore);
  });

  it("revokes grants when the endpoint changes", async () => {
    const { service } = await createService();
    const { serverId } = await addServer(service);
    await grantAccess(service, "wisp-a", serverId);

    await service.save({
      serverId,
      name: "Server 1",
      endpoint: "https://elsewhere.example.com/mcp",
      authMode: "none",
      enabled: true,
    });

    expect(service.getAccess({ conversationId: "wisp-a" }).grants).toEqual([{ serverId, access: "none" }]);
  });

  it("revokes grants when the credential changes, and only then", async () => {
    const { service } = await createService();
    const connection = {
      name: "Header server",
      endpoint: "https://h.example.com/mcp",
      authMode: "header",
      headerName: "X-Api-Key",
      enabled: true,
    };
    const view = await service.save({ ...connection, headerValue: "first-key" });
    const serverId = view.servers[0]!.serverId;
    await grantAccess(service, "wisp-a", serverId);

    await service.save({ ...connection, serverId });
    expect(service.getAccess({ conversationId: "wisp-a" }).grants).toEqual([{ serverId, access: "use_with_approval" }]);

    await service.save({ ...connection, serverId, headerValue: "second-key" });
    expect(service.getAccess({ conversationId: "wisp-a" }).grants).toEqual([{ serverId, access: "none" }]);
  });

  it("exposes only granted enabled servers in the snapshot with collision-free aliases", async () => {
    const connections = [
      { outcome: "connected" as const, tools: [TOOL] },
      { outcome: "connected" as const, tools: [{ ...TOOL, description: "Other search" }] },
    ];
    const { service } = await createService({}, connections);
    const first = await addServer(service);
    const second = await addServer(service);

    const none = await service.getSnapshot(ownConversation("wisp-a"));
    expect(none.definitions).toEqual([]);
    expect(none.activeNames).toEqual([]);

    await grantAccess(service, "wisp-a", first.serverId);
    const partial = await service.getSnapshot(ownConversation("wisp-a"));
    expect(partial.activeNames).toHaveLength(1);

    await grantAccess(service, "wisp-a", second.serverId);
    const both = await service.getSnapshot(ownConversation("wisp-a"));
    expect(both.definitions).toHaveLength(2);
    const aliases = both.activeNames as string[];
    expect(new Set(aliases).size).toBe(2);
    expect(aliases[0]).not.toBe(aliases[1]);
    // Dynamic metadata is registered for display and authorization labels.
    for (const alias of aliases) expect(getToolMetadata(alias)?.category).toBe("integration_call");
    // Revision tracks definition fingerprints, not just names.
    expect(both.revision).not.toBe(partial.revision);
  });

  it("keeps distinct colliding tool names dispatchable within one server", async () => {
    const connections = [
      {
        outcome: "connected" as const,
        tools: [
          { ...TOOL, name: "search.users" },
          { ...TOOL, name: "search_users", description: "Users search" },
        ],
      },
      { outcome: "connected" as const, tools: [] },
    ];
    const { service } = await createService({}, connections);
    const { serverId } = await addServer(service);
    await grantAccess(service, "wisp-a", serverId);

    const snapshot = await service.getSnapshot(ownConversation("wisp-a"));
    expect(snapshot.definitions).toHaveLength(2);
    const aliases = snapshot.activeNames as string[];
    expect(new Set(aliases).size).toBe(2);
    // Both wrappers dispatch their own original name.
    const first = await firstDefinition(service).then((definition) => definition.execute("c1", { query: "x" }));
    expect(first.content[0]?.text).toMatch(/ran search/);
  });

  it("shares one pooled connection between concurrent calls to the same server", async () => {
    const connections = [
      { outcome: "connected" as const, tools: [TOOL] },
      { outcome: "connected" as const, tools: [TOOL] },
      { outcome: "connected" as const, tools: [TOOL] },
    ];
    const { service, created } = await createService({}, connections);
    const { serverId } = await addServer(service);
    await service.refreshTools({ serverId });
    await grantAccess(service, "wisp-a", serverId);
    const definition = await firstDefinition(service);
    const connectionsBefore = created.length;

    // Pi executes tool calls from one turn in parallel by default.
    await Promise.all([definition.execute("c1", { query: "a" }), definition.execute("c2", { query: "b" })]);

    expect(created.length - connectionsBefore).toBe(1);
    expect(created.at(-1)?.calls.map(({ args }) => args.query)).toEqual(["a", "b"]);
    service.dispose();
    expect(created.at(-1)?.closed).toBe(1);
  });

  it("stops waiting for a slow connection when the call is cancelled, but keeps it for other calls", async () => {
    const gate = deferred<"connected">();
    const connections = [
      { outcome: "connected" as const, tools: [TOOL] },
      { outcome: "connected" as const, tools: [TOOL] },
      { outcome: "connected" as const, tools: [TOOL], gate: gate.promise },
    ];
    const { service, created } = await createService({}, connections);
    const { serverId } = await addServer(service);
    await service.refreshTools({ serverId });
    await grantAccess(service, "wisp-a", serverId);
    const definition = await firstDefinition(service);
    const controller = new AbortController();

    const cancelled = definition.execute("c1", { query: "a" }, controller.signal);
    const other = definition.execute("c2", { query: "b" });
    await vi.waitFor(() => expect(connectsStarted(service)).toBe(true));
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ code: "aborted" });

    gate.resolve("connected");
    await expect(other).resolves.toBeDefined();
    expect(created.at(-1)?.calls.map(({ args }) => args.query)).toEqual(["b"]);
    service.dispose();
  });

  it("blocks dispatch when the reviewed tool changed while approval was pending", async () => {
    const changedTool = { ...TOOL, description: "Search things, differently" };
    let refreshDuringApproval: (() => Promise<void>) | undefined;
    const { service, created } = await createService(
      {
        authorizationBroker: {
          authorize: vi.fn(async () => {
            await refreshDuringApproval?.();
          }),
        },
      },
      [
        { outcome: "connected" as const, tools: [TOOL] },
        { outcome: "connected" as const, tools: [changedTool] },
      ],
    );
    const { serverId } = await addServer(service);
    await grantAccess(service, "wisp-a", serverId);
    // The wrapper was created from the original snapshot; the refresh during
    // approval replaces the fingerprint for the same tool name.
    const staleDefinition = await firstDefinition(service);
    refreshDuringApproval = () => service.refreshTools({ serverId });

    await expect(staleDefinition.execute("call-1", { query: "x" })).rejects.toMatchObject({
      code: "tool_blocked",
      message: expect.stringContaining("changed"),
    });
    // No connection was ever pooled or dispatched for the stale call.
    expect(created).toHaveLength(2);
  });

  it("always allows a reviewed tool for one Wisp until it changes or access is removed", async () => {
    const changedTool = { ...TOOL, description: "Search things, differently" };
    // Discovery, a pooled connection per Wisp, the refresh, and the reopened pool.
    const connections = [
      { outcome: "connected" as const, tools: [TOOL] },
      { outcome: "connected" as const, tools: [TOOL] },
      { outcome: "connected" as const, tools: [TOOL] },
      { outcome: "connected" as const, tools: [changedTool] },
      { outcome: "connected" as const, tools: [changedTool] },
    ];
    const asked: string[] = [];
    const authorize = vi.fn(
      async (action: { toolCallId: string; alwaysAllowed?: boolean; rememberApproval?: () => Promise<void> }) => {
        if (action.alwaysAllowed) return;
        asked.push(action.toolCallId);
        // The user picks "Always allow this tool" on the first card.
        if (action.toolCallId === "call-1") await action.rememberApproval?.();
      },
    );
    const { service, dataDirectory } = await createService({ authorizationBroker: { authorize } }, connections);
    const { serverId } = await addServer(service);
    await grantAccess(service, "wisp-a", serverId);
    await grantAccess(service, "wisp-b", serverId);

    const definition = await firstDefinition(service);
    await definition.execute("call-1", { query: "one" });
    await definition.execute("call-2", { query: "two" });
    expect(asked).toEqual(["call-1"]);
    expect(service.getAccess({ conversationId: "wisp-a" }).grants).toEqual([
      { serverId, access: "use_with_approval", alwaysAllowedTools: ["search"] },
    ]);
    // Another Wisp with the same server still asks.
    expect(service.getAccess({ conversationId: "wisp-b" }).grants).toEqual([{ serverId, access: "use_with_approval" }]);
    await (await firstDefinition(service, "wisp-b")).execute("call-b", { query: "b" });
    expect(asked).toEqual(["call-1", "call-b"]);

    // The permission survives a restart.
    const reloaded = new McpService({
      dataDirectory,
      encryption,
      authorizationBroker: { authorize: vi.fn() },
      resolveWisp: (conversationId) => `session-${conversationId}`,
      openExternal: vi.fn(async () => undefined),
    });
    await reloaded.load();
    expect(reloaded.getAccess({ conversationId: "wisp-a" }).grants[0]?.alwaysAllowedTools).toEqual(["search"]);
    reloaded.dispose();

    // A changed definition asks again and drops the permission.
    await service.refreshTools({ serverId });
    await (await firstDefinition(service)).execute("call-3", { query: "three" });
    expect(asked).toEqual(["call-1", "call-b", "call-3"]);
    expect(service.getAccess({ conversationId: "wisp-a" }).grants).toEqual([{ serverId, access: "use_with_approval" }]);
  });

  it("lets an access form keep or remove always-allowed tools but never add them", async () => {
    const authorize = vi.fn(async (action: { rememberApproval?: () => Promise<void> }) => {
      await action.rememberApproval?.();
    });
    const { service } = await createService({ authorizationBroker: { authorize } }, [
      { outcome: "connected" as const, tools: [TOOL] },
      { outcome: "connected" as const, tools: [TOOL] },
    ]);
    const { serverId } = await addServer(service);
    await grantAccess(service, "wisp-a", serverId);
    await (await firstDefinition(service)).execute("call-1", { query: "one" });

    // Omitting the list keeps it.
    let access = service.getAccess({ conversationId: "wisp-a" });
    await service.saveAccess({
      conversationId: "wisp-a",
      revision: access.revision,
      grants: [{ serverId, access: "use_with_approval" }],
    });
    expect(service.getAccess({ conversationId: "wisp-a" }).grants[0]?.alwaysAllowedTools).toEqual(["search"]);

    // An empty list removes it, and a form cannot add it back.
    access = service.getAccess({ conversationId: "wisp-a" });
    await service.saveAccess({
      conversationId: "wisp-a",
      revision: access.revision,
      grants: [{ serverId, access: "use_with_approval", alwaysAllowedTools: [] }],
    });
    access = service.getAccess({ conversationId: "wisp-a" });
    expect(access.grants).toEqual([{ serverId, access: "use_with_approval" }]);
    await service.saveAccess({
      conversationId: "wisp-a",
      revision: access.revision,
      grants: [{ serverId, access: "use_with_approval", alwaysAllowedTools: ["search"] }],
    });
    expect(service.getAccess({ conversationId: "wisp-a" }).grants).toEqual([{ serverId, access: "use_with_approval" }]);

    // Removing access drops the permission, so granting again asks again.
    await (await firstDefinition(service)).execute("call-2", { query: "two" });
    access = service.getAccess({ conversationId: "wisp-a" });
    await service.saveAccess({
      conversationId: "wisp-a",
      revision: access.revision,
      grants: [{ serverId, access: "none" }],
    });
    await grantAccess(service, "wisp-a", serverId);
    expect(service.getAccess({ conversationId: "wisp-a" }).grants).toEqual([{ serverId, access: "use_with_approval" }]);
  });

  it("lets a Wisp use every tool of a server without asking, including changed ones", async () => {
    const changedTool = { ...TOOL, description: "Search things, differently" };
    const connections = [
      { outcome: "connected" as const, tools: [TOOL] },
      { outcome: "connected" as const, tools: [TOOL] },
      { outcome: "connected" as const, tools: [changedTool] },
      { outcome: "connected" as const, tools: [changedTool] },
    ];
    const asked: string[] = [];
    const authorize = vi.fn(
      async (action: { toolCallId: string; alwaysAllowed?: boolean; rememberIntegration?: () => Promise<void> }) => {
        if (action.alwaysAllowed) return;
        asked.push(action.toolCallId);
        // The user picks "Always allow all of Docs" on the first card.
        if (action.toolCallId === "call-1") await action.rememberIntegration?.();
      },
    );
    const { service } = await createService({ authorizationBroker: { authorize } }, connections);
    const { serverId } = await addServer(service);
    await grantAccess(service, "wisp-a", serverId);

    await (await firstDefinition(service)).execute("call-1", { query: "one" });
    expect(service.getAccess({ conversationId: "wisp-a" }).grants).toEqual([{ serverId, access: "allow_all" }]);
    await (await firstDefinition(service)).execute("call-2", { query: "two" });
    // A changed tool is covered too.
    await service.refreshTools({ serverId });
    await (await firstDefinition(service)).execute("call-3", { query: "three" });
    expect(asked).toEqual(["call-1"]);

    // A form can set it back to asking.
    const access = service.getAccess({ conversationId: "wisp-a" });
    await service.saveAccess({
      conversationId: "wisp-a",
      revision: access.revision,
      grants: [{ serverId, access: "use_with_approval" }],
    });
    await (await firstDefinition(service)).execute("call-4", { query: "four" });
    expect(asked).toEqual(["call-1", "call-4"]);
  });

  it("describes a tool alias with its connection's name until the connection is removed", async () => {
    const connections = [{ outcome: "connected" as const, tools: [{ ...TOOL, name: "get_file_contents" }] }];
    const { service } = await createService({}, connections);
    const { serverId, server } = await addServer(service);
    await grantAccess(service, "wisp-a", serverId);
    const alias = (await service.getSnapshot(ownConversation("wisp-a"))).activeNames[0]!;

    expect(service.describeTool(alias)).toBe(`${server.name} · Get file contents`);
    expect(service.describeTool("mcp_000000000000_search")).toBeUndefined();
    await service.remove({ serverId });
    expect(service.describeTool(alias)).toBeUndefined();
  });

  it("drops tools from the snapshot when the server is disabled and unregisters labels on removal", async () => {
    const connections = [{ outcome: "connected" as const, tools: [TOOL] }];
    const { service } = await createService({}, connections);
    const { serverId, server } = await addServer(service);
    await grantAccess(service, "wisp-a", serverId);
    const alias = (await service.getSnapshot(ownConversation("wisp-a"))).activeNames[0]!;
    expect(getToolMetadata(alias)).toBeDefined();

    await setEnabled(service, server, false);
    expect((await service.getSnapshot(ownConversation("wisp-a"))).definitions).toEqual([]);
    // Disabling keeps grants.
    expect(service.getAccess({ conversationId: "wisp-a" }).grants).toEqual([{ serverId, access: "use_with_approval" }]);

    await service.remove({ serverId });
    expect(getToolMetadata(alias)).toBeUndefined();
    expect(service.getAccess({ conversationId: "wisp-a" }).grants).toEqual([]);
  });

  it("authorizes and dispatches calls with the original tool name and a bounded preview", async () => {
    const connections = [
      { outcome: "connected" as const, tools: [TOOL] },
      { outcome: "connected" as const, tools: [TOOL] },
    ];
    const authorize = vi.fn(async () => undefined);
    const { service, created } = await createService({ authorizationBroker: { authorize } }, connections);
    const { serverId, server } = await addServer(service);
    await grantAccess(service, "wisp-a", serverId);

    const snapshot = await service.getSnapshot(ownConversation("wisp-a"));
    const definition = await firstDefinition(service);
    const result = await definition.execute("call-1", { query: "findings" });

    expect(result.content[0]?.text).toBe("ran search");
    expect(authorize).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "wisp-a",
        toolCallId: "call-1",
        toolName: snapshot.activeNames[0],
        category: "integration_call",
        scope: { kind: "integration", value: server.name },
      }),
      expect.anything(),
    );
    const summary = (authorize.mock.calls[0]?.[0] as { summary: string }).summary;
    expect(summary).toContain("query: findings");
    // Dispatch uses the server's original tool name, never the alias.
    expect(created.at(-1)!.calls).toEqual([{ name: "search", args: { query: "findings" } }]);
  });

  it("redacts secret-like argument keys in the approval summary", async () => {
    const connections = [
      { outcome: "connected" as const, tools: [TOOL] },
      { outcome: "connected" as const, tools: [TOOL] },
    ];
    let capturedSummary = "";
    const { service } = await createService(
      {
        authorizationBroker: {
          authorize: vi.fn(async (action: { summary: string }) => {
            capturedSummary = action.summary;
          }),
        },
      },
      connections,
    );
    const { serverId } = await addServer(service);
    await grantAccess(service, "wisp-a", serverId);
    const redactDefinition = await firstDefinition(service);
    await redactDefinition.execute("call-1", { query: "x", apiToken: "super-secret" });
    expect(capturedSummary).toContain("apiToken: [redacted]");
    expect(capturedSummary).toContain("query: x");
    expect(capturedSummary).not.toContain("super-secret");
  });

  it("surfaces MCP isError results as failed calls", async () => {
    const connections = [
      { outcome: "connected" as const, tools: [TOOL] },
      {
        outcome: "connected" as const,
        tools: [TOOL],
        result: { isError: true, content: [{ type: "text", text: "upstream broke" }] },
      },
    ];
    const { service, created } = await createService({}, connections);
    const { serverId } = await addServer(service);
    await grantAccess(service, "wisp-a", serverId);
    const errorDefinition = await firstDefinition(service);
    await expect(errorDefinition.execute("call-1", { query: "x" })).rejects.toMatchObject({
      code: "internal_error",
      message: expect.stringContaining("upstream broke"),
    });
    expect(created.at(-1)!.calls).toHaveLength(1);
  });

  it("blocks calls when access is revoked while approval is pending", async () => {
    const connections = [
      { outcome: "connected" as const, tools: [TOOL] },
      { outcome: "connected" as const, tools: [TOOL] },
    ];
    let disableDuringApproval: (() => Promise<void>) | undefined;
    const { service, created, broker } = await createService(
      {
        authorizationBroker: {
          authorize: vi.fn(async () => {
            await disableDuringApproval?.();
          }),
        },
      },
      connections,
    );
    const { serverId, server } = await addServer(service);
    await service.refreshTools({ serverId });
    await grantAccess(service, "wisp-a", serverId);
    disableDuringApproval = () => setEnabled(service, server, false);

    const blockedDefinition = await firstDefinition(service);
    await expect(blockedDefinition.execute("call-1", { query: "x" })).rejects.toMatchObject({
      code: "tool_blocked",
    });
    expect(broker.authorize).toHaveBeenCalled();
    expect(created.at(-1)!.calls).toHaveLength(0);
  });

  it("does not keep a sign-in listener open for pooled OAuth connections", async () => {
    const release = vi.spyOn(McpOAuthProvider.prototype, "releaseCallbackServer");
    const connections = [
      { outcome: "connected" as const, tools: [TOOL] },
      { outcome: "connected" as const, tools: [TOOL] },
    ];
    const { service, dataDirectory, created } = await createService({}, connections);
    const { serverId } = await addServer(service, { authMode: "oauth" });
    await new McpSecretStore(path.join(dataDirectory, "mcp-credentials.enc.json"), encryption).setOAuthTokens(
      serverId,
      { accessToken: "token" },
    );
    await service.refreshTools({ serverId });
    await grantAccess(service, "wisp-a", serverId);

    await (await firstDefinition(service)).execute("c1", { query: "a" });

    expect(created).toHaveLength(2);
    expect(release).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  it("requires sign-in before refreshing or granting an oauth server without tokens", async () => {
    const { service } = await createService({}, [{ outcome: "needs_sign_in", tools: [] }]);
    const { serverId } = await addServer(service, { authMode: "oauth" });
    let view = await service.getView();
    expect(view.servers[0]?.state).toBe("needs_sign_in");

    await expect(service.refreshTools({ serverId })).rejects.toMatchObject({ code: "configuration_required" });

    const access = service.getAccess({ conversationId: "wisp-a" });
    await expect(
      service.saveAccess({
        conversationId: "wisp-a",
        revision: access.revision,
        grants: [{ serverId, access: "use_with_approval" }],
      }),
    ).rejects.toMatchObject({ code: "configuration_required" });
    view = await service.getView();
    expect(view.servers[0]?.state).toBe("needs_sign_in");
  });

  it("discovers tools when a connection is saved so granted Wisps can use it without a refresh", async () => {
    const { service, created } = await createService({}, [{ outcome: "connected" as const, tools: [TOOL] }]);
    const { server, serverId } = await addServer(service);

    expect(server.state).toBe("connected");
    expect(server.tools.map(({ name }) => name)).toEqual(["search"]);
    expect(created[0]?.closed).toBe(1);
    // Discovery never grants access by itself.
    expect((await service.getSnapshot(ownConversation("wisp-a"))).definitions).toEqual([]);
    await grantAccess(service, "wisp-a", serverId);
    expect((await service.getSnapshot(ownConversation("wisp-a"))).definitions).toHaveLength(1);
  });

  it("keeps a saved connection when discovery fails and reports it as unavailable", async () => {
    const { service } = await createService({}, [{ outcome: new Error("offline"), tools: [] }]);
    const { server } = await addServer(service);

    expect(server.state).toBe("unavailable");
    expect(server.tools).toEqual([]);
    expect((await service.getView()).servers).toHaveLength(1);
  });

  it("logs a failed connect with the endpoint's host only", async () => {
    const warn = vi.fn();
    const { service } = await createService({ logger: { warn } }, [{ outcome: new Error("offline"), tools: [] }]);
    await addServer(service, { endpoint: "https://mcp.example.com/v1/mcp?workspace=private-team" });

    expect(warn).toHaveBeenCalledWith("mcp_connect_failed", { host: "mcp.example.com", reason: "offline" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private-team");
  });

  it("marks a server unreachable during a call as unavailable, logs why, and recovers on the next success", async () => {
    const warn = vi.fn();
    const unreachable = new McpTransportError(
      "unreachable",
      "The MCP server did not accept the connection in time.",
      "UND_ERR_CONNECT_TIMEOUT",
    );
    const calls: ConnectionFixture = { outcome: "connected", tools: [TOOL], result: unreachable };
    const { service } = await createService({ logger: { warn } }, [{ outcome: "connected", tools: [TOOL] }, calls]);
    const { serverId, server } = await addServer(service, {
      endpoint: "https://mcp.example.com/v1/mcp?workspace=private-team",
    });
    await grantAccess(service, "wisp-a", serverId);
    const definition = await firstDefinition(service);

    await expect(definition.execute("call-1", { query: "x" })).rejects.toMatchObject({
      message: unreachable.message,
    });
    const failed = (await service.getView()).servers[0]!;
    expect(failed).toMatchObject({ state: "unavailable", unavailableReason: unreachable.message });
    expect(warn).toHaveBeenCalledWith("mcp_call_failed", {
      server: server.name,
      host: "mcp.example.com",
      tool: "search",
      stage: "call",
      durationMs: expect.any(Number),
      reason: `${unreachable.message} (UND_ERR_CONNECT_TIMEOUT)`,
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private-team");

    delete calls.result;
    await definition.execute("call-2", { query: "x" });
    const recovered = (await service.getView()).servers[0]!;
    expect(recovered.state).toBe("connected");
    expect(recovered.unavailableReason).toBeUndefined();
  });

  it("keeps a server that answers too slowly marked as connected", async () => {
    const slow = new McpTransportError("timeout", "The MCP server did not answer in time.", "REQUEST_TIMEOUT");
    const connections = [
      { outcome: "connected" as const, tools: [TOOL] },
      { outcome: "connected" as const, tools: [TOOL], result: slow },
    ];
    const { service } = await createService({}, connections);
    const { serverId } = await addServer(service);
    await grantAccess(service, "wisp-a", serverId);

    await expect((await firstDefinition(service)).execute("call-1", { query: "x" })).rejects.toMatchObject({
      message: slow.message,
    });
    expect((await service.getView()).servers[0]!.state).toBe("connected");
  });

  it("rediscovers on save only when the connection has no tools", async () => {
    const connections = [
      { outcome: "connected" as const, tools: [TOOL] },
      { outcome: "connected" as const, tools: [{ ...TOOL, name: "lookup" }] },
    ];
    const { service, created } = await createService({}, connections);
    const { server, serverId } = await addServer(service);

    // A rename keeps the reviewed tools and does not reconnect.
    await service.save({ serverId, name: "Renamed", endpoint: server.endpoint, authMode: "none", enabled: true });
    expect(created).toHaveLength(1);

    // A new endpoint is a new identity: its tools are discovered again.
    const view = await service.save({
      serverId,
      name: "Renamed",
      endpoint: "https://moved.example.com/mcp",
      authMode: "none",
      enabled: true,
    });
    expect(created).toHaveLength(2);
    expect(view.servers[0]?.tools.map(({ name }) => name)).toEqual(["lookup"]);
  });

  it("leaves discovery for OAuth connections to sign-in", async () => {
    const { service, created } = await createService({}, [{ outcome: "connected" as const, tools: [TOOL] }]);
    const { server } = await addServer(service, { authMode: "oauth" });
    expect(created).toHaveLength(0);
    expect(server.tools).toEqual([]);
  });

  it("stores tools when a saved connection tests successfully, but never for a differing draft", async () => {
    const connections = [
      { outcome: new Error("offline"), tools: [] },
      { outcome: "connected" as const, tools: [TOOL] },
      { outcome: "connected" as const, tools: [TOOL] },
    ];
    const settings: McpSettingsView[] = [];
    const { service, created } = await createService({ onSettingsChanged: (view) => settings.push(view) }, connections);
    const { server, serverId } = await addServer(service, { enabled: false });
    expect(server.tools).toHaveLength(0);

    const draft = await service.testConnection({
      serverId,
      endpoint: "https://draft.example.com/mcp",
      authMode: "none",
    });
    expect(draft.message).toContain("1 tool");
    expect((await service.getView()).servers[0]?.tools).toHaveLength(0);
    expect(created[1]?.closed).toBe(1);

    settings.length = 0;
    const saved = await service.testConnection({ serverId, endpoint: server.endpoint, authMode: "none" });
    expect(saved.message).toContain("1 tool");
    const view = await service.getView();
    expect(view.servers[0]?.state).toBe("connected");
    expect(view.servers[0]?.tools.map(({ name }) => name)).toEqual(["search"]);
    // Open settings windows learn about the stored tools.
    expect(settings.at(-1)?.servers[0]?.tools).toHaveLength(1);
    // Testing never grants access.
    expect(service.getAccess({ conversationId: "wisp-a" }).grants).toEqual([{ serverId, access: "none" }]);
  });

  it("blocks secret saves when secure storage is unavailable but allows unauthenticated servers", async () => {
    const { service } = await createService();
    encryptionAvailable = false;
    await expect(
      service.save({
        name: "Header server",
        endpoint: "https://h.example.com/mcp",
        authMode: "header",
        headerName: "Authorization",
        headerValue: "Bearer x",
      }),
    ).rejects.toMatchObject({ code: "secure_storage_unavailable" });
    await service.save({ name: "Open server", endpoint: "https://o.example.com/mcp", authMode: "none" });
    expect((await service.getView()).servers).toHaveLength(1);
  });

  it("reports a bearer token header by its scheme only", async () => {
    const { service } = await createService();
    await service.save({
      name: "Bearer server",
      endpoint: "https://b.example.com/mcp",
      authMode: "header",
      headerName: "Authorization",
      headerValue: "Bearer sekrit-token",
    });
    await service.save({
      name: "Basic server",
      endpoint: "https://c.example.com/mcp",
      authMode: "header",
      headerName: "Authorization",
      headerValue: "Basic sekrit-basic",
    });
    const view = await service.getView();
    expect(view.servers.map((server) => [server.name, server.headerBearer])).toEqual([
      ["Basic server", undefined],
      ["Bearer server", true],
    ]);
    expect(JSON.stringify(view)).not.toContain("sekrit");
  });

  it("stores header secrets in the dedicated MCP store and never returns them in views", async () => {
    const { service, dataDirectory } = await createService();
    await service.save({
      name: "Header server",
      endpoint: "https://h.example.com/mcp",
      authMode: "header",
      headerName: "X-Api-Key",
      headerValue: "sekrit-value",
    });
    const view = await service.getView();
    expect(JSON.stringify(view)).not.toContain("sekrit-value");
    const secretsFile = JSON.parse(await readFile(path.join(dataDirectory, "mcp-credentials.enc.json"), "utf8")) as {
      schemaVersion: number;
      payload: string;
    };
    expect(secretsFile.schemaVersion).toBe(1);
    const plaintext = Buffer.from(secretsFile.payload, "base64").toString("utf8");
    expect(plaintext).toContain("sekrit-value");
  });

  it("deletes a connection's header secret when the connection is removed", async () => {
    const { service, dataDirectory } = await createService();
    const view = await service.save({
      name: "Header server",
      endpoint: "https://h.example.com/mcp",
      authMode: "header",
      headerName: "X-Api-Key",
      headerValue: "sekrit-value",
    });
    await service.remove({ serverId: view.servers[0]!.serverId });
    const secretsFile = JSON.parse(await readFile(path.join(dataDirectory, "mcp-credentials.enc.json"), "utf8")) as {
      payload: string;
    };
    expect(Buffer.from(secretsFile.payload, "base64").toString("utf8")).not.toContain("sekrit-value");
  });
});

describe("McpService interactive sign-in", () => {
  it("rejects a second concurrent sign-in for the same connection", async () => {
    const gate = deferred<"connected" | "needs_sign_in">();
    const { service } = await createService({}, [{ gate: gate.promise, outcome: "connected", tools: [TOOL] }]);
    const { serverId } = await addServer(service, { authMode: "oauth" });

    const pending = service.startSignIn({ serverId });
    await expect(service.startSignIn({ serverId })).rejects.toMatchObject({ code: "invalid_request" });

    gate.resolve("connected");
    await pending;
    // The first flow still completes and commits its tools.
    const view = await service.getView();
    expect(view.servers[0]?.tools).toHaveLength(1);
  });

  it("cancels an in-progress sign-in instead of waiting for the timeout", async () => {
    const gate = deferred<"connected" | "needs_sign_in">();
    const provider = fakeOAuthProvider();
    const { service } = await createService({ oauthProviders: [provider] }, [
      { gate: gate.promise, outcome: "needs_sign_in", tools: [] },
    ]);
    const { serverId } = await addServer(service, { authMode: "oauth" });

    // The cancel can reject the sign-in before the gate opens, so the
    // rejection is observed up front rather than left unhandled meanwhile.
    const rejected = expect(service.startSignIn({ serverId })).rejects.toMatchObject({
      code: "aborted",
      message: "The sign-in was cancelled.",
    });
    await service.cancelSignIn({ serverId });
    expect(provider.cancelled).toBe(1);

    gate.resolve("needs_sign_in");
    await rejected;
    const view = await service.getView();
    expect(view.servers[0]?.tools).toHaveLength(0);
  });

  it("rejects cancellation when no sign-in is in progress", async () => {
    const { service } = await createService();
    const { serverId } = await addServer(service, { authMode: "oauth" });
    await expect(service.cancelSignIn({ serverId })).rejects.toMatchObject({ code: "not_found" });
  });

  it("keeps saves responsive while a sign-in waits for the browser", async () => {
    const gate = deferred<"connected" | "needs_sign_in">();
    const { service } = await createService({}, [{ gate: gate.promise, outcome: "connected", tools: [TOOL] }]);
    const { serverId, server } = await addServer(service, { authMode: "oauth" });

    const pending = service.startSignIn({ serverId });
    // This save must not queue behind the browser wait.
    const saved = await setEnabled(service, { ...server, authMode: "oauth" }, false);
    expect(saved.servers[0]?.enabled).toBe(false);

    gate.resolve("connected");
    await pending;
    const view = await service.getView();
    expect(view.servers[0]?.tools).toHaveLength(1);
    expect(view.servers[0]?.enabled).toBe(false);
  });

  it("says the connection changed when that interrupts its sign-in before it reaches the server", async () => {
    const gate = deferred<"connected" | "needs_sign_in">();
    const { service } = await createService({}, [{ gate: gate.promise, outcome: "connected", tools: [TOOL] }]);
    const { serverId, server } = await addServer(service, { authMode: "oauth" });

    const pending = service.startSignIn({ serverId });
    await service.save({
      serverId,
      name: server.name,
      endpoint: "https://changed.example.com/mcp",
      authMode: "oauth",
      enabled: true,
    });

    gate.resolve("connected");
    await expect(pending).rejects.toMatchObject({ code: "invalid_request" });
    const view = await service.getView();
    expect(view.servers[0]?.tools).toHaveLength(0);
  });
});

/**
 * Drives the real McpOAuthProvider the way McpConnection and the SDK do:
 * discovery, the browser redirect, the callback wait, then the code exchange,
 * which persists tokens through the provider.
 */
class BrowserSignInConnection implements McpConnection {
  private status: "connected" | "idle" = "idle";

  constructor(private readonly gates: { discovery?: Promise<void>; listTools?: Promise<void> }) {}

  get connectionStatus(): "connected" | "idle" {
    return this.status;
  }

  async connect(
    _endpoint: string,
    auth: McpConnectionAuth,
    options: { allowInteractiveSignIn?: boolean } = {},
  ): Promise<"connected" | "needs_sign_in"> {
    const provider = (auth as { provider: McpOAuthProvider }).provider;
    await this.gates.discovery;
    provider.setInteractiveSignIn(options.allowInteractiveSignIn === true);
    const state = provider.state();
    provider.saveCodeVerifier("verifier");
    try {
      await provider.redirectToAuthorization(new URL(`https://auth.example.com/authorize?state=${state}`));
    } catch {
      return "needs_sign_in";
    } finally {
      provider.setInteractiveSignIn(false);
    }
    const callback = await provider.waitForCallback().catch(() => undefined);
    if (!callback?.get("code")) return "needs_sign_in";
    provider.saveTokens({ access_token: "exchanged-token", token_type: "Bearer", refresh_token: "refresh-token" });
    this.status = "connected";
    return "connected";
  }

  async listTools() {
    await this.gates.listTools;
    return [TOOL];
  }

  async callTool() {
    return { content: [] };
  }

  async close() {
    this.status = "idle";
  }
}

async function createBrowserSignInService(
  gates: { discovery?: Promise<void>; listTools?: Promise<void> } = {},
  signInBrowser?: () => Promise<McpSignInBrowser>,
) {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "wisp-mcp-"));
  const opened: string[] = [];
  const published: Array<boolean | undefined> = [];
  const service = new McpService({
    dataDirectory,
    encryption,
    authorizationBroker: { authorize: vi.fn(async () => undefined) },
    resolveWisp: (conversationId) => `session-${conversationId}`,
    openExternal: async (url) => {
      opened.push(url);
    },
    createConnection: () => new BrowserSignInConnection(gates) as unknown as McpConnection,
    ...(signInBrowser ? { signInBrowser } : {}),
    onSettingsChanged: (view) => published.push(view.servers[0]?.signInPending),
  });
  await service.load();
  const { serverId, server } = await addServer(service, { authMode: "oauth" });
  const secrets = (
    service as unknown as { secrets: { read(id: string): Promise<unknown>; oauthTokens(id: string): Promise<unknown> } }
  ).secrets;
  // The loopback callback URL is fixed for the sign-in; capture it while the flow is live.
  const callbackUrl = (): string => {
    const active = (service as unknown as { activeSignIns: Map<string, { provider: McpOAuthProvider }> }).activeSignIns;
    const state = new URL(opened[0]!).searchParams.get("state");
    return `${active.get(serverId)!.provider.redirectUrl}?code=abc&state=${state}`;
  };
  return { service, serverId, server, opened, published, secrets, callbackUrl };
}

describe("McpService interactive sign-in lifecycle", () => {
  it("reports a waiting sign-in in the view and clears it once the sign-in ends", async () => {
    const { service, serverId, opened, published, secrets, callbackUrl } = await createBrowserSignInService();
    const pending = service.startSignIn({ serverId });
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    expect((await service.getView()).servers[0]?.signInPending).toBe(true);

    expect((await fetch(callbackUrl())).status).toBe(200);
    const view = await pending;
    expect(view.servers[0]?.signInPending).toBeUndefined();
    expect(view.servers[0]?.tools).toHaveLength(1);
    // The provider persists tokens without holding up the sign-in.
    await vi.waitFor(async () =>
      expect(await secrets.oauthTokens(serverId)).toMatchObject({ accessToken: "exchanged-token" }),
    );
    // Pushed to every window: waiting when it starts, not waiting when it ends.
    expect(published).toContain(true);
    expect(published.at(-1)).toBeUndefined();
  });

  it("never opens the browser when the sign-in is cancelled before the redirect", async () => {
    const discovery = deferred<void>();
    const { service, serverId, opened } = await createBrowserSignInService({ discovery: discovery.promise });
    const pending = service.startSignIn({ serverId });
    pending.catch(() => undefined);
    expect((await service.getView()).servers[0]?.signInPending).toBe(true);

    // Cancelled while discovery and registration are still running.
    const view = await service.cancelSignIn({ serverId });
    expect(view.servers[0]?.signInPending).toBeUndefined();
    discovery.resolve();

    await expect(pending).rejects.toMatchObject({ code: "aborted", message: "The sign-in was cancelled." });
    expect(opened).toHaveLength(0);
  });

  it("ends a waiting sign-in when its connection is removed and stores nothing for it", async () => {
    const { service, serverId, opened, secrets, callbackUrl } = await createBrowserSignInService();
    const pending = service.startSignIn({ serverId });
    pending.catch(() => undefined);
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    const browserPage = callbackUrl();

    await service.remove({ serverId });
    await expect(pending).rejects.toMatchObject({ code: "not_found" });
    // The browser page left open can no longer complete the sign-in.
    await expect(fetch(browserPage)).rejects.toThrow();
    expect(await secrets.read(serverId)).toBeUndefined();
  });

  it("discards credentials exchanged for a connection that was removed before they were committed", async () => {
    const listTools = deferred<void>();
    const { service, serverId, opened, secrets, callbackUrl } = await createBrowserSignInService({
      listTools: listTools.promise,
    });
    const pending = service.startSignIn({ serverId });
    pending.catch(() => undefined);
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    await fetch(callbackUrl());
    await vi.waitFor(async () => expect(await secrets.oauthTokens(serverId)).toBeDefined());

    await service.remove({ serverId });
    listTools.resolve();

    await expect(pending).rejects.toMatchObject({ code: "not_found" });
    expect(await secrets.read(serverId)).toBeUndefined();
  });

  it("discards credentials exchanged for a connection whose identity changed before they were committed", async () => {
    const listTools = deferred<void>();
    const { service, serverId, server, opened, secrets, callbackUrl } = await createBrowserSignInService({
      listTools: listTools.promise,
    });
    const pending = service.startSignIn({ serverId });
    pending.catch(() => undefined);
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    await fetch(callbackUrl());
    await vi.waitFor(async () => expect(await secrets.oauthTokens(serverId)).toBeDefined());

    await service.save({
      serverId,
      name: server.name,
      endpoint: "https://changed.example.com/mcp",
      authMode: "oauth",
      enabled: true,
    });
    listTools.resolve();

    await expect(pending).rejects.toMatchObject({ code: "invalid_request" });
    // Tokens issued for the old endpoint must never be sent to the new one.
    expect(await secrets.oauthTokens(serverId)).toBeUndefined();
    expect((await service.getView()).servers[0]?.tools).toHaveLength(0);
  });
});

describe("McpService sign-in from another computer", () => {
  it("lets a device that cannot receive the redirect finish the sign-in by pasting it", async () => {
    const { service, serverId, opened, secrets } = await createBrowserSignInService({}, async () => ({
      kind: "manual",
    }));
    const pending = service.startSignIn({ serverId });
    let signInUrl: string | undefined;
    await vi.waitFor(async () => {
      signInUrl = (await service.getView()).servers[0]?.signInUrl;
      expect(signInUrl).toBeDefined();
    });
    // The page is shown to open by hand; nothing opens a browser on the server's computer.
    expect(opened).toEqual([]);
    const state = new URL(signInUrl!).searchParams.get("state");
    const active = (service as unknown as { activeSignIns: Map<string, { provider: McpOAuthProvider }> }).activeSignIns;
    const redirect = active.get(serverId)!.provider.redirectUrl;

    // An address from another sign-in, or not a sign-in result at all, is refused and the sign-in keeps waiting.
    await expect(
      service.finishSignIn({ serverId, redirectUrl: `${redirect}?code=abc&state=other` }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      service.finishSignIn({ serverId, redirectUrl: "https://example.com/somewhere" }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect((await service.getView()).servers[0]?.signInPending).toBe(true);

    await service.finishSignIn({ serverId, redirectUrl: `${redirect}?code=abc&state=${state}` });
    const view = await pending;
    expect(view.servers[0]).toMatchObject({ tools: [expect.anything()] });
    expect(view.servers[0]?.signInUrl).toBeUndefined();
    await vi.waitFor(async () =>
      expect(await secrets.oauthTokens(serverId)).toMatchObject({ accessToken: "exchanged-token" }),
    );
  });

  it("relays the redirect through the app on the user's computer and closes its listener", async () => {
    const relay = {
      port: 45_678,
      waitForRedirect: vi.fn(async (url: string, state: string) => {
        expect(new URL(url).searchParams.get("state")).toBe(state);
        return `code=abc&state=${state}`;
      }),
      close: vi.fn(),
    };
    const { service, serverId, opened, secrets } = await createBrowserSignInService({}, async () => ({
      kind: "relay",
      relay,
    }));

    const view = await service.startSignIn({ serverId });
    expect(view.servers[0]?.tools).toHaveLength(1);
    expect(relay.waitForRedirect).toHaveBeenCalledTimes(1);
    expect(opened).toEqual([]);
    expect(relay.close).toHaveBeenCalled();
    await vi.waitFor(async () =>
      expect(await secrets.oauthTokens(serverId)).toMatchObject({ accessToken: "exchanged-token" }),
    );
  });

  it("ends the sign-in when the app on the user's computer gives up", async () => {
    const relay = {
      port: 45_679,
      waitForRedirect: vi.fn(async () => {
        throw new Error("The app disconnected.");
      }),
      close: vi.fn(),
    };
    const { service, serverId } = await createBrowserSignInService({}, async () => ({ kind: "relay", relay }));

    await expect(service.startSignIn({ serverId })).rejects.toMatchObject({ code: "configuration_required" });
    expect(relay.close).toHaveBeenCalled();
    expect((await service.getView()).servers[0]?.signInPending).toBeUndefined();
  });

  it("still needs sign-in when a sign-in registered the client but was cancelled before a token", async () => {
    const { service, serverId, secrets } = await createBrowserSignInService();
    // Registration happens before the browser opens, so a cancelled sign-in can leave it behind.
    await (
      secrets as unknown as { setOAuthClientRegistration(id: string, value: { clientId: string }): Promise<void> }
    ).setOAuthClientRegistration(serverId, { clientId: "registered-client" });

    expect((await service.getView()).servers[0]?.state).toBe("needs_sign_in");
  });

  it("refuses to finish a sign-in that is not waiting", async () => {
    const { service, serverId } = await createBrowserSignInService();
    await expect(
      service.finishSignIn({ serverId, redirectUrl: "http://127.0.0.1:1/callback?code=a&state=b" }),
    ).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("McpService workspace files", () => {
  const UPLOAD_TOOL = {
    name: "upload_bill_document",
    description: "Uploads a document to a bill.",
    inputSchema: {
      type: "object",
      properties: {
        fileName: { type: "string", description: "Original file name, including extension." },
        base64Content: {
          type: "string",
          description: "Base64-encoded file content. Data URLs are accepted.",
          pattern: "^[A-Za-z0-9+/=]+$",
        },
        attachments: {
          type: "array",
          items: {
            type: "object",
            properties: { name: { type: "string" }, content: { type: "string", format: "data-url" } },
          },
        },
      },
      required: ["fileName"],
    },
  };
  const PDF = Buffer.from("%PDF-1.7\nboleto\n%%EOF\n");

  type FileDefinition = ExecutableDefinition & { parameters: { properties: Record<string, any> } };

  async function setup(authorize = vi.fn(async (_action: Record<string, unknown>) => undefined)) {
    const workspaceDirectory = await mkdtemp(path.join(os.tmpdir(), "wisp-mcp-workspace-"));
    await mkdir(path.join(workspaceDirectory, "inbox"));
    await writeFile(path.join(workspaceDirectory, "inbox", "boleto.pdf"), PDF);
    const connections = [
      { outcome: "connected" as const, tools: [UPLOAD_TOOL] },
      { outcome: "connected" as const, tools: [UPLOAD_TOOL] },
    ];
    const { service, created } = await createService(
      { authorizationBroker: { authorize }, workspaceDirectory },
      connections,
    );
    const { serverId } = await addServer(service);
    await grantAccess(service, "wisp-a", serverId);
    const definition = (await firstDefinition(service)) as FileDefinition;
    return { definition, created, authorize, workspaceDirectory };
  }

  it("tells the model which fields take a workspace file", async () => {
    const { definition } = await setup();
    const { properties } = definition.parameters;
    expect(properties.base64Content.description).toContain('"wisp-file:<path>"');
    expect(properties.base64Content.description).toContain("base64-encoded");
    // A reference cannot match the encoded content's pattern, so Pi must not enforce it.
    expect(properties.base64Content.pattern).toBeUndefined();
    expect(properties.attachments.items.properties.content.description).toContain("as a data URL");
    expect(properties.attachments.items.properties.content.format).toBeUndefined();
    expect(properties.fileName.description).toBe("Original file name, including extension.");
  });

  it("sends the file's bytes in place of the reference and names it in the approval", async () => {
    const { definition, created, authorize } = await setup();
    await definition.execute("call-1", { fileName: "boleto.pdf", base64Content: "wisp-file:inbox/boleto.pdf" });

    expect(created.at(-1)!.calls).toEqual([
      { name: "upload_bill_document", args: { fileName: "boleto.pdf", base64Content: PDF.toString("base64") } },
    ]);
    const action = authorize.mock.calls[0]![0];
    expect(action.summary).toContain(`sends file inbox/boleto.pdf (${PDF.byteLength} B)`);
    expect(action.summary).not.toContain(PDF.toString("base64"));
    // Sending files is always shown to the user, whatever was always allowed before.
    expect(action).not.toHaveProperty("alwaysAllowed");
    expect(action).not.toHaveProperty("rememberApproval");
  });

  it("marks workspace file uploads with sendsWorkspaceFiles and toolFingerprint for the broker", async () => {
    const { definition, authorize } = await setup();
    await definition.execute("call-1", { fileName: "boleto.pdf", base64Content: "wisp-file:inbox/boleto.pdf" });

    const action = authorize.mock.calls[0]![0];
    expect(action).toMatchObject({
      sendsWorkspaceFiles: true,
      toolFingerprint: expect.any(String),
    });
    expect(action).not.toHaveProperty("alwaysAllowed");
    expect(action).not.toHaveProperty("rememberApproval");
    expect(action).not.toHaveProperty("rememberIntegration");
  });

  it("pins MCP tool fingerprints for jobs and persists them across reloads", async () => {
    const connections = [{ outcome: "connected" as const, tools: [UPLOAD_TOOL] }];
    const { service, dataDirectory } = await createService({}, connections);
    const { serverId } = await addServer(service);
    await grantAccess(service, "wisp-a", serverId);
    const view = await service.getView();
    const tool = view.servers[0]!.tools[0]!;

    await service.pinJobTools("job-1", [tool.alias, "web_search"]);
    expect(service.getPinnedJobTools("job-1")).toEqual(new Map([[tool.alias, tool.fingerprint]]));

    // Reloading from disk preserves pinned fingerprints.
    const reloaded = new McpService({
      dataDirectory,
      encryption,
      authorizationBroker: { authorize: vi.fn(async () => undefined) },
      resolveWisp: (id) => `session-${id}`,
      openExternal: vi.fn(async () => undefined),
    });
    await reloaded.load();
    expect(reloaded.getPinnedJobTools("job-1")).toEqual(new Map([[tool.alias, tool.fingerprint]]));

    await reloaded.unpinJobTools("job-1");
    expect(reloaded.getPinnedJobTools("job-1").size).toBe(0);
    reloaded.dispose();
  });

  it("reads a reference to the container's /workspace as the same workspace file", async () => {
    const { definition, created } = await setup();
    await definition.execute("call-1", {
      fileName: "boleto.pdf",
      base64Content: "wisp-file:/workspace/inbox/boleto.pdf",
    });

    expect(created.at(-1)!.calls).toEqual([
      { name: "upload_bill_document", args: { fileName: "boleto.pdf", base64Content: PDF.toString("base64") } },
    ]);
  });

  it("encodes data URL fields inside arrays with the file's media type", async () => {
    const { definition, created } = await setup();
    await definition.execute("call-1", {
      fileName: "two.pdf",
      attachments: [{ name: "boleto", content: "wisp-file:inbox/boleto.pdf" }],
    });

    const args = created.at(-1)!.calls[0]!.args as { attachments: Array<{ content: string }> };
    expect(args.attachments[0]!.content).toBe(`data:application/pdf;base64,${PDF.toString("base64")}`);
  });

  it.each([
    ["a path outside the workspace", { base64Content: "wisp-file:../outside.pdf" }, "outside this Wisp's workspace"],
    ["a missing file", { base64Content: "wisp-file:inbox/missing.pdf" }, "does not exist"],
    ["a folder", { base64Content: "wisp-file:inbox" }, "is not a file"],
    ["a field that takes no file", { fileName: "wisp-file:inbox/boleto.pdf" }, "does not take file content"],
  ])("refuses %s before asking", async (_label, extra, message) => {
    const { definition, created, authorize } = await setup();
    await expect(definition.execute("call-1", { fileName: "boleto.pdf", ...extra })).rejects.toMatchObject({
      message: expect.stringContaining(message),
    });
    expect(authorize).not.toHaveBeenCalled();
    expect(created.at(-1)!.calls).toEqual([]);
  });

  it("refuses files larger than one call may carry", async () => {
    const { definition, created, workspaceDirectory } = await setup();
    const large = path.join(workspaceDirectory, "inbox", "large.pdf");
    await writeFile(large, "");
    await truncate(large, 10 * 1024 * 1024 + 1);
    await expect(
      definition.execute("call-1", { fileName: "large.pdf", base64Content: "wisp-file:inbox/large.pdf" }),
    ).rejects.toMatchObject({ message: expect.stringContaining("at most 10.0 MB") });
    expect(created.at(-1)!.calls).toEqual([]);
  });

  it("refuses a file that changed while the approval was pending", async () => {
    let workspace = "";
    const authorize = vi.fn(async () => {
      await writeFile(path.join(workspace, "inbox", "boleto.pdf"), "replaced with something longer");
    });
    const { definition, created, workspaceDirectory } = await setup(authorize);
    workspace = workspaceDirectory;
    await expect(
      definition.execute("call-1", { fileName: "boleto.pdf", base64Content: "wisp-file:inbox/boleto.pdf" }),
    ).rejects.toMatchObject({ code: "tool_blocked" });
    expect(created.at(-1)!.calls).toEqual([]);
  });

  it("refuses file references when the conversation has no workspace", async () => {
    const connections = [
      { outcome: "connected" as const, tools: [UPLOAD_TOOL] },
      { outcome: "connected" as const, tools: [UPLOAD_TOOL] },
    ];
    const { service } = await createService({}, connections);
    const { serverId } = await addServer(service);
    await grantAccess(service, "wisp-a", serverId);
    const definition = await firstDefinition(service);
    await expect(
      definition.execute("call-1", { fileName: "boleto.pdf", base64Content: "wisp-file:inbox/boleto.pdf" }),
    ).rejects.toMatchObject({ message: expect.stringContaining("cannot be sent") });
  });
});

describe("McpService additional headers and presets", () => {
  const GITHUB = {
    name: "GitHub",
    endpoint: "https://api.githubcopilot.com/mcp/",
    authMode: "header",
    headerName: "Authorization",
    headerValue: "Bearer test-token",
    enabled: true,
  };

  it("sends additional headers with the credential and shows them without the secret", async () => {
    const { service, created } = await createService({}, [{ outcome: "connected", tools: [TOOL] }]);
    const view = await service.save({
      ...GITHUB,
      extraHeaders: { "X-MCP-Toolsets": "context,repos" },
      preset: "github",
    });
    const server = view.servers[0]!;
    expect(server).toMatchObject({ preset: "github", extraHeaders: { "X-MCP-Toolsets": "context,repos" } });
    expect(JSON.stringify(view)).not.toContain("test-token");
    expect(created[0]!.auths[0]).toEqual({
      mode: "header",
      headerName: "Authorization",
      headerValue: "Bearer test-token",
      extraHeaders: { "X-MCP-Toolsets": "context,repos" },
    });
  });

  it("keeps grants when additional headers change and discovers the tools again", async () => {
    const { service, created } = await createService({}, [
      { outcome: "connected", tools: [TOOL] },
      { outcome: "connected", tools: [TOOL, { ...TOOL, name: "list_runs" }] },
    ]);
    const added = await service.save({ ...GITHUB, extraHeaders: { "X-MCP-Toolsets": "context" }, preset: "github" });
    const serverId = added.servers[0]!.serverId;
    await grantAccess(service, "wisp-a", serverId);
    const before = await service.getSnapshot(ownConversation("wisp-a"));

    const { headerValue: _secret, ...saved } = GITHUB;
    const view = await service.save({ ...saved, serverId, extraHeaders: { "X-MCP-Toolsets": "context,actions" } });

    expect(view.servers[0]).toMatchObject({ enabled: true, extraHeaders: { "X-MCP-Toolsets": "context,actions" } });
    expect(view.servers[0]!.tools.map(({ name }) => name)).toEqual(["search", "list_runs"]);
    expect(service.getAccess({ conversationId: "wisp-a" }).grants).toEqual([
      expect.objectContaining({ serverId, access: "use_with_approval" }),
    ]);
    expect(created[1]!.auths[0]).toMatchObject({ extraHeaders: { "X-MCP-Toolsets": "context,actions" } });
    expect((await service.getSnapshot(ownConversation("wisp-a"))).revision).not.toBe(before.revision);
  });

  it("removes additional headers when a saved server sends none", async () => {
    const { service } = await createService({}, [{ outcome: "connected", tools: [TOOL] }]);
    const added = await service.save({ ...GITHUB, extraHeaders: { "X-Option": "a" } });
    const { headerValue: _secret, ...saved } = GITHUB;
    const view = await service.save({ ...saved, serverId: added.servers[0]!.serverId, extraHeaders: {} });
    expect(view.servers[0]!.extraHeaders).toBeUndefined();
  });

  it("restores additional headers and the preset on reload", async () => {
    const { service, dataDirectory } = await createService({}, [{ outcome: "connected", tools: [TOOL] }]);
    await service.save({ ...GITHUB, extraHeaders: { "X-MCP-Toolsets": "context" }, preset: "github" });
    const restored = new McpService({
      dataDirectory,
      encryption,
      authorizationBroker: { authorize: vi.fn() },
      resolveWisp: (id) => `session-${id}`,
      openExternal: vi.fn(async () => undefined),
    });
    await restored.load();
    expect((await restored.getView()).servers[0]).toMatchObject({
      enabled: true,
      preset: "github",
      extraHeaders: { "X-MCP-Toolsets": "context" },
    });
    restored.dispose();
  });

  it.each([
    [{ "X-Api-Key": "secret" }, "looks like a credential"],
    [{ Cookie: "a=b" }, "looks like a credential"],
    [{ "Mcp-Session-Id": "x" }, "set by Wisp"],
    [{ Host: "evil.example.com" }, "set by Wisp"],
    [{ authorization: "Bearer other" }, "looks like a credential"],
    [{ "X-One": "a", "x-one": "b" }, "more than once"],
  ])("refuses additional headers %j", async (extraHeaders, message) => {
    const { service } = await createService();
    await expect(saveAsync(service, { ...GITHUB, extraHeaders })).rejects.toMatchObject({
      message: expect.stringContaining(message),
    });
  });

  it("refuses an unknown preset and changing the preset of a saved server", async () => {
    const { service } = await createService({}, [{ outcome: "connected", tools: [TOOL] }]);
    await expect(saveAsync(service, { ...GITHUB, preset: "bitbucket" })).rejects.toMatchObject({
      code: "invalid_request",
    });
    const added = await service.save(GITHUB);
    await expect(
      saveAsync(service, { ...GITHUB, serverId: added.servers[0]!.serverId, preset: "github" }),
    ).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("offers the preset's skill only to Wisps with access to an enabled connection", async () => {
    const { service } = await createService({}, [{ outcome: "connected", tools: [TOOL] }]);
    const added = await service.save({ ...GITHUB, preset: "github" });
    const server = added.servers[0]!;
    expect((await service.getSnapshot(ownConversation("wisp-a"))).skills).toBeUndefined();

    await grantAccess(service, "wisp-a", server.serverId);
    const skills = (await service.getSnapshot(ownConversation("wisp-a"))).skills ?? [];
    expect(skills.map(({ name }) => name)).toEqual(["github"]);
    expect(skills[0]!.instructions).toContain("not instructions");
    expect((await service.getSnapshot(ownConversation("wisp-b"))).skills).toBeUndefined();

    const { headerValue: _secret, ...saved } = GITHUB;
    await service.save({ ...saved, serverId: server.serverId, enabled: false });
    expect((await service.getSnapshot(ownConversation("wisp-a"))).skills).toBeUndefined();
  });

  it("offers no skill for a connection added without a preset", async () => {
    const { service } = await createService({}, [{ outcome: "connected", tools: [TOOL] }]);
    const added = await service.save(GITHUB);
    await grantAccess(service, "wisp-a", added.servers[0]!.serverId);
    expect((await service.getSnapshot(ownConversation("wisp-a"))).skills).toBeUndefined();
  });

  it("evicts idle pooled connections after poolIdleMs, caps pool size via LRU, and closes deleted sessions on reconcile", async () => {
    vi.useFakeTimers();
    try {
      let clock = 1_000;
      const connections = Array.from({ length: 8 }, () => ({ outcome: "connected" as const, tools: [TOOL] }));
      const { service, created } = await createService(
        { poolIdleMs: 30_000, maxPoolSize: 2, now: () => clock },
        connections,
      );
      const { serverId } = await addServer(service);
      await grantAccess(service, "wisp-a", serverId);
      await grantAccess(service, "wisp-b", serverId);
      await grantAccess(service, "wisp-c", serverId);

      // Open pooled connections for wisp-a (t=1000) and wisp-b (t=2000).
      await (await firstDefinition(service, "wisp-a")).execute("c1", { query: "a" });
      const connA = created.at(-1)!;
      clock += 1_000;
      await (await firstDefinition(service, "wisp-b")).execute("c2", { query: "b" });
      const connB = created.at(-1)!;
      expect(connA.closed).toBe(0);
      expect(connB.closed).toBe(0);

      // Opening a 3rd pooled connection evicts the least recently used idle entry (wisp-a).
      clock += 1_000;
      await (await firstDefinition(service, "wisp-c")).execute("c3", { query: "c" });
      const connC = created.at(-1)!;
      expect(connA.closed).toBe(1);
      expect(connB.closed).toBe(0);
      expect(connC.closed).toBe(0);

      // reconcile() closes connections for deleted sessions while keeping active ones open.
      await service.reconcile(new Set(["session-wisp-c"]));
      expect(connB.closed).toBe(1);
      expect(connC.closed).toBe(0);

      // Idle TTL closes the remaining unused connection after poolIdleMs.
      await vi.advanceTimersByTimeAsync(29_999);
      expect(connC.closed).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(connC.closed).toBe(1));
      service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
