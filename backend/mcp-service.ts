import { readFile, rename } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

import type { ToolDefinition } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

import {
  type McpAccess,
  type McpAuthMode,
  type McpConnectionResult,
  type McpConnectionState,
  type McpGrant,
  type McpSettingsView,
  type WispMcpAccessView,
  mcpServerAliasPrefix,
} from "../shared/mcp.js";
import {
  describeMcpAlias,
  registerDynamicToolMetadata,
  unregisterDynamicToolMetadata,
} from "../shared/tool-catalog.js";
import { writeFileAtomically } from "./atomic-file.js";
import { WispBackendError } from "./backend-error.js";
import type { EncryptionService } from "./encrypted-credential-store.js";
import {
  McpConnection,
  McpSessionExpiredError,
  McpTransportError,
  type McpConnectionAuth,
  type McpConnectionOptions,
  type McpSdkTool,
} from "./mcp-bridge.js";
import {
  describeFileArguments,
  expandFileArguments,
  planFileArguments,
  withFileReferenceHints,
} from "./mcp-file-arguments.js";
import { McpOAuthProvider, type McpSignInBrowser } from "./mcp-oauth.js";
import { PLUGIN_SKILLS } from "./plugin-skills/index.js";
import { McpSecretStore } from "./mcp-secret-store.js";
import {
  type AlwaysAllowedTools,
  defaultState,
  type McpServerRecord,
  type McpState,
  normalizeState,
  prunedAlwaysAllowed,
} from "./mcp-state.js";
import {
  buildToolSnapshot,
  convertResult,
  type McpToolRecord,
  summarizeArguments,
  toolInputSchema,
  validateToolArguments,
} from "./mcp-tools.js";
import type {
  AgentScope,
  IntegrationSkill,
  IntegrationToolSnapshot,
  SnapshotToolMetadata,
} from "./integration-tool-source.js";
import {
  invalidMcpRequest,
  parseMcpConversation,
  parseSaveMcpServer,
  parseSaveWispMcpAccess,
  parseTestMcpConnection,
  parseFinishMcpSignIn,
  parseMcpServerRequest,
} from "./mcp-validation.js";
import type { StructuredLogger } from "./structured-logger.js";
import type { ToolAuthorizationBroker } from "./tool-authorization-broker.js";

const DEFAULT_POOL_IDLE_MS = 15 * 60_000;
const DEFAULT_MAX_POOL_SIZE = 64;

export interface McpServiceOptions {
  dataDirectory: string;
  encryption: EncryptionService;
  authorizationBroker: Pick<ToolAuthorizationBroker, "authorize">;
  /** The storage ID that keys a Wisp's grants. */
  resolveWisp: (wispId: string) => string;
  /** The conversation's workspace, where file references are resolved; without it no file can be sent. */
  resolveWorkspaceDirectory?: (conversationId: string) => string;
  openExternal: (url: string) => Promise<void>;
  /**
   * Where the browser of an interactive sign-in runs, decided for the device
   * that started it; called within that operation. Defaults to this computer.
   */
  signInBrowser?: () => Promise<McpSignInBrowser>;
  /** The application version advertised to MCP servers. */
  clientVersion?: string;
  createConnection?: (options: McpConnectionOptions) => McpConnection;
  createOAuthProvider?: (serverId: string) => McpOAuthProvider;
  /** Observes sanitized settings changes; raw secrets never reach the renderer. */
  onSettingsChanged?: (view: McpSettingsView) => void;
  /** Records connections that failed, so a server's log shows why. */
  logger?: Pick<StructuredLogger, "warn">;
  /** How long an unused pooled MCP connection stays open before closing; defaults to 15 minutes. */
  poolIdleMs?: number;
  /** Maximum pooled MCP connections kept open at once; idle least-recently-used entries close first. */
  maxPoolSize?: number;
  /** Clock for pool idle tracking (ms); defaults to `Date.now`. */
  now?: () => number;
}

interface PoolEntry {
  sessionId: string;
  serverId: string;
  connection: McpConnection;
  provider?: McpOAuthProvider;
  generation: number;
  lastUsedAt: number;
  inUse: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

interface ActiveSignIn {
  controller: AbortController;
  provider: McpOAuthProvider;
  /** Set only by an explicit cancel, so its outcome reads as a cancellation. */
  cancelledByUser: boolean;
}

export class McpService {
  private state: McpState = defaultState();
  private readonly filePath: string;
  private readonly jobPinsPath: string;
  /** Pinned MCP tool fingerprints per job ID (tool alias -> reviewed fingerprint). */
  private jobPins: Record<string, Record<string, string>> = {};
  private readonly secrets: McpSecretStore;
  private readonly poolIdleMs: number;
  private readonly maxPoolSize: number;
  private readonly now: () => number;
  private mutation = Promise.resolve();
  private disposed = false;
  private readonly running = new Map<
    AbortController,
    { conversationId: string; sessionId: string; serverId: string }
  >();
  private readonly pool = new Map<string, PoolEntry>();
  // Pi runs a turn's tool calls in parallel; concurrent first calls to a server
  // must share one connect instead of each opening (and leaking) a connection.
  private readonly connecting = new Map<string, Promise<PoolEntry>>();
  /** In-flight interactive sign-ins, keyed by server. */
  private readonly activeSignIns = new Map<string, ActiveSignIn>();

  constructor(private readonly options: McpServiceOptions) {
    this.filePath = path.join(options.dataDirectory, "mcp-servers.json");
    this.jobPinsPath = path.join(options.dataDirectory, "mcp-job-pins.json");
    this.secrets = new McpSecretStore(path.join(options.dataDirectory, "mcp-credentials.enc.json"), options.encryption);
    this.poolIdleMs = options.poolIdleMs ?? DEFAULT_POOL_IDLE_MS;
    this.maxPoolSize = options.maxPoolSize ?? DEFAULT_MAX_POOL_SIZE;
    this.now = options.now ?? Date.now;
  }

  async load(): Promise<void> {
    try {
      const content = await readFile(this.filePath, "utf8");
      if (Buffer.byteLength(content) > 2_000_000) throw invalidMcpRequest();
      this.state = normalizeState(JSON.parse(content));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        await this.loadJobPins();
        return;
      }
      // Recover with every server disabled and every Wisp denied.
      this.state = defaultState();
      await rename(this.filePath, `${this.filePath}.corrupt-${Date.now()}`).catch(() => undefined);
    }
    this.registerSnapshotMetadata();
    await this.loadJobPins();
  }

  async getView(): Promise<McpSettingsView> {
    let headerConfigured = new Set<string>();
    const headerBearer = new Set<string>();
    let signedIn = new Set<string>();
    let credentialError: string | undefined;
    try {
      for (const server of Object.values(this.state.servers)) {
        const secret = await this.secrets.read(server.serverId).catch(() => undefined);
        if (secret?.type === "header") headerConfigured.add(server.serverId);
        if (secret?.type === "header" && isBearerHeader(secret.headerName, secret.headerValue)) {
          headerBearer.add(server.serverId);
        }
        // A client registration is saved before the browser opens; only a token means signed in.
        if (secret?.type === "oauth" && secret.accessToken !== "") signedIn.add(server.serverId);
      }
    } catch {
      credentialError =
        "Saved MCP credentials are unavailable. Connections stay disabled until secure storage can be read again.";
    }
    return {
      secureStorageAvailable: this.secrets.isSecureStorageAvailable(),
      ...(credentialError ? { credentialError } : {}),
      servers: Object.values(this.state.servers)
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((server) => ({
          serverId: server.serverId,
          name: server.name,
          endpoint: server.endpoint,
          authMode: server.authMode,
          enabled: server.enabled,
          headerConfigured: headerConfigured.has(server.serverId),
          ...(server.headerName ? { headerName: server.headerName } : {}),
          ...(headerBearer.has(server.serverId) ? { headerBearer: true } : {}),
          ...(server.extraHeaders ? { extraHeaders: { ...server.extraHeaders } } : {}),
          ...(server.preset ? { preset: server.preset } : {}),
          ...(this.isSignInPending(server.serverId) ? { signInPending: true } : {}),
          ...this.manualSignIn(server.serverId),
          state: this.connectionState(server, signedIn.has(server.serverId)),
          ...(this.connectionState(server, signedIn.has(server.serverId)) === "unavailable" &&
          server.lastConnection?.message
            ? { unavailableReason: server.lastConnection.message }
            : {}),
          lastDiscoveredAt: server.snapshot?.discoveredAt ?? null,
          tools: (server.snapshot?.tools ?? []).map((tool) => ({
            name: tool.name,
            alias: tool.alias,
            label: tool.label,
            description: tool.description,
            fingerprint: tool.fingerprint,
          })),
        })),
    };
  }

  save(value: unknown): Promise<McpSettingsView> {
    const request = parseSaveMcpServer(value);
    return this.enqueue(async (): Promise<string> => {
      const next = structuredClone(this.state);
      const serverId = request.serverId ?? randomUUID();
      if (request.serverId) {
        const existing = next.servers[request.serverId];
        if (!existing) throw new WispBackendError("not_found", "This MCP connection no longer exists.");
        const identityChanged =
          existing.endpoint !== request.endpoint ||
          existing.authMode !== request.authMode ||
          (existing.headerName ?? undefined) !== request.headerName ||
          request.headerValue !== undefined;
        existing.name = request.name;
        existing.endpoint = request.endpoint;
        existing.authMode = request.authMode;
        existing.enabled = request.enabled;
        if (request.headerName) existing.headerName = request.headerName;
        if (identityChanged) {
          // A different endpoint, mechanism, or credential is a different
          // identity: revoke grants, cancel calls, and drop live clients.
          for (const grants of Object.values(next.grants)) delete grants[request.serverId];
          existing.enabled = false;
          existing.configGeneration += 1;
          delete existing.snapshot;
          delete existing.lastConnection;
          this.cancelServer(request.serverId);
          await this.closeServerClients(request.serverId);
        }
        if (request.extraHeaders !== undefined && !sameHeaders(existing.extraHeaders, request.extraHeaders)) {
          // Options such as toolsets change the tools, not who the server
          // acts as: grants stay, but clients reconnect and tools are
          // discovered again.
          existing.extraHeaders = Object.keys(request.extraHeaders).length ? { ...request.extraHeaders } : undefined;
          if (!identityChanged) {
            existing.configGeneration += 1;
            delete existing.snapshot;
            delete existing.lastConnection;
            this.cancelServer(request.serverId);
            await this.closeServerClients(request.serverId);
          }
        }
        if (request.authMode === "none") {
          existing.headerName = undefined;
          await this.secrets.delete(request.serverId).catch(() => undefined);
        } else if (request.headerValue !== undefined && request.headerName) {
          await this.assertSecureStorage();
          await this.secrets.setHeader(request.serverId, request.headerName, request.headerValue);
        }
      } else {
        if (request.authMode === "header") {
          await this.assertSecureStorage();
          await this.secrets.setHeader(serverId, request.headerName!, request.headerValue!);
        }
        next.servers[serverId] = {
          serverId,
          name: request.name,
          endpoint: request.endpoint,
          authMode: request.authMode,
          enabled: request.enabled,
          configGeneration: 1,
          ...(request.headerName ? { headerName: request.headerName } : {}),
          ...(request.extraHeaders && Object.keys(request.extraHeaders).length
            ? { extraHeaders: { ...request.extraHeaders } }
            : {}),
          ...(request.preset ? { preset: request.preset } : {}),
        };
      }
      await this.commit(next);
      return serverId;
    }).then(async (serverId) => {
      // Discovery runs outside the mutation queue so a slow server never
      // blocks other saves; the save itself already succeeded.
      await this.discoverSavedTools(serverId);
      return this.publishAndView();
    });
  }

  remove(value: unknown): Promise<McpSettingsView> {
    const { serverId } = parseMcpServerRequest(value);
    return this.enqueue(async () => {
      if (!this.state.servers[serverId])
        throw new WispBackendError("not_found", "This MCP connection no longer exists.");
      // Deny first so in-flight calls fail their recheck, then tear down.
      const next = structuredClone(this.state);
      delete next.servers[serverId];
      for (const grants of Object.values(next.grants)) delete grants[serverId];
      await this.commit(next);
      this.cancelServer(serverId);
      await this.closeServerClients(serverId);
      await this.secrets.delete(serverId).catch(() => undefined);
      unregisterDynamicToolMetadata(serverId);
      return this.publishAndView();
    });
  }

  /**
   * Initializes and discovers capabilities without invoking any tool or
   * granting access. Testing a saved connection exactly as saved also stores
   * the discovered tools, so a successful test leaves them available to
   * granted Wisps; a draft that differs from the saved configuration stores
   * nothing.
   */
  async testConnection(value: unknown): Promise<McpConnectionResult> {
    const request = parseTestMcpConnection(value);
    this.assertLive();
    const saved = request.serverId ? this.state.servers[request.serverId] : undefined;
    const testsSavedConfiguration =
      saved !== undefined &&
      saved.endpoint === request.endpoint &&
      saved.authMode === request.authMode &&
      request.headerValue === undefined &&
      (request.headerName === undefined || request.headerName === saved.headerName) &&
      (request.extraHeaders === undefined || sameHeaders(saved.extraHeaders, request.extraHeaders));
    const savedGeneration = saved?.configGeneration;
    const controller = new AbortController();
    this.running.set(controller, { conversationId: "", sessionId: "", serverId: request.serverId ?? "" });
    let connection: McpConnection | null = null;
    let provider: McpOAuthProvider | null = null;
    try {
      const auth = request.serverId
        ? await this.draftAuth(this.state.servers[request.serverId], request)
        : await this.draftAuth(undefined, request);
      if (auth.mode === "oauth" && auth.provider instanceof McpOAuthProvider) provider = auth.provider;
      connection = this.createConnection();
      const outcome = await connection.connect(request.endpoint, auth, { signal: controller.signal });
      if (outcome === "needs_sign_in") {
        return { message: "The server requires sign-in. Save the connection and use Sign in." };
      }
      const tools = await connection.listTools(controller.signal);
      if (testsSavedConfiguration && savedGeneration !== undefined) {
        await this.storeDiscoveredTools(request.serverId!, savedGeneration, tools).catch((error: unknown) => {
          // A server without usable tools still tested successfully.
          if (!(error instanceof WispBackendError && error.code === "invalid_configuration")) throw error;
        });
        await this.publishAndView();
      }
      return { message: `Connected. ${tools.length} tool${tools.length === 1 ? "" : "s"} available.` };
    } catch (error) {
      throw safeMcpError(error, controller.signal);
    } finally {
      this.running.delete(controller);
      await connection?.close();
      provider?.dispose();
    }
  }

  /** Re-discovers the reviewed tool set for a saved server. */
  async refreshTools(value: unknown): Promise<McpSettingsView> {
    const { serverId } = parseMcpServerRequest(value);
    return this.enqueue(async () => {
      const server = this.state.servers[serverId];
      if (!server) throw new WispBackendError("not_found", "This MCP connection no longer exists.");
      const controller = new AbortController();
      this.running.set(controller, { conversationId: "", sessionId: "", serverId });
      let connection: McpConnection | null = null;
      let provider: McpOAuthProvider | null = null;
      try {
        const auth = await this.serverAuth(server);
        if (auth.mode === "oauth" && auth.provider instanceof McpOAuthProvider) provider = auth.provider;
        connection = this.createConnection();
        const outcome = await connection.connect(server.endpoint, auth, { signal: controller.signal });
        if (outcome === "needs_sign_in") {
          await this.noteConnection(server, "unavailable", "Sign in to this connection.");
          throw new WispBackendError("configuration_required", "Sign in to this connection before refreshing tools.");
        }
        const tools = await connection.listTools(controller.signal);
        await this.applySnapshot(server, tools);
      } catch (error) {
        if (!(error instanceof WispBackendError) || error.code !== "configuration_required") {
          await this.noteConnection(server, "unavailable");
        }
        throw safeMcpError(error, controller.signal);
      } finally {
        this.running.delete(controller);
        await connection?.close();
        provider?.dispose();
      }
      return this.publishAndView();
    });
  }

  /**
   * Runs the interactive OAuth sign-in flow, then discovers tools. The browser
   * wait happens outside the mutation queue — it can take minutes of human
   * time, and holding the queue would block saves, removals, and grants. Only
   * the state commit re-enters the queue, re-checking that the connection was
   * not removed or reconfigured while sign-in was in flight.
   */
  async startSignIn(value: unknown): Promise<McpSettingsView> {
    const { serverId } = parseMcpServerRequest(value);
    this.assertLive();
    const server = this.state.servers[serverId];
    if (!server) throw new WispBackendError("not_found", "This MCP connection no longer exists.");
    if (server.authMode !== "oauth") {
      throw new WispBackendError("invalid_request", "This connection does not use sign-in.");
    }
    if (this.activeSignIns.has(serverId)) {
      throw new WispBackendError("invalid_request", "A sign-in for this connection is already in progress.");
    }
    const endpoint = server.endpoint;
    const generation = server.configGeneration;
    const provider = this.createOAuthProvider(serverId);
    const controller = new AbortController();
    const signIn: ActiveSignIn = { controller, provider, cancelledByUser: false };
    // Registered like any other server operation, so removing the connection,
    // changing its identity, or shutting down aborts the sign-in too. An abort
    // stops the provider: a pending browser wait ends, a browser that has not
    // opened yet never does, and nothing more is written to the secret store.
    controller.signal.addEventListener("abort", () => provider.cancelSignIn(), { once: true });
    this.running.set(controller, { conversationId: "", sessionId: "", serverId });
    this.activeSignIns.set(serverId, signIn);
    let connection: McpConnection | null = null;
    try {
      // Every window learns a sign-in is waiting and can offer to cancel it.
      await this.publishAndView();
      const browser = (await this.options.signInBrowser?.()) ?? { kind: "local" };
      // A manual sign-in shows its page in every window once the URL exists.
      provider.setSignInBrowser(browser, () => void this.publishAndView().catch(() => undefined));
      controller.signal.throwIfAborted();
      await provider.loadPersistedTokens();
      await provider.loadPersistedClientInformation();
      await provider.ensureCallbackServer();
      controller.signal.throwIfAborted();
      connection = this.createConnection();
      // The signal is not passed on: the provider already refuses the redirect
      // and ends the browser wait on abort, and the reconnect that follows a
      // completed exchange must not be cut short after credentials were stored.
      const outcome = await connection.connect(
        endpoint,
        { mode: "oauth", provider, ...(server.extraHeaders ? { extraHeaders: server.extraHeaders } : {}) },
        {
          allowInteractiveSignIn: true,
        },
      );
      if (outcome === "needs_sign_in") {
        this.signInTarget(serverId, generation);
        throw new WispBackendError("configuration_required", "Sign-in did not complete. Try again.");
      }
      // The exchange has completed, so a cancel arriving from here on is too
      // late to undo; removal and identity changes are re-checked at commit.
      // The view reads the tokens from the secret store, so they must be there first.
      await provider.writesSettled();
      const tools = await connection.listTools();
      await connection.close();
      connection = null;
      await this.enqueue(async () => {
        let current: McpServerRecord;
        try {
          current = this.signInTarget(serverId, generation);
        } catch (error) {
          // The exchange already stored credentials for a connection that is
          // now gone or has a different identity; they must not outlive it.
          await this.discardSignInCredentials(serverId);
          throw error;
        }
        current.snapshot = { discoveredAt: new Date().toISOString(), tools: buildToolSnapshot(tools, serverId) };
        current.lastConnection = { state: "connected", at: new Date().toISOString() };
        await this.commit(this.state);
        this.registerSnapshotMetadata();
      });
    } catch (error) {
      throw await this.signInFailure(error, signIn, serverId, generation);
    } finally {
      this.running.delete(controller);
      this.activeSignIns.delete(serverId);
      provider.dispose();
      await connection?.close();
      // However the sign-in ended, no window should keep showing it as waiting.
      await this.publishAndView().catch(() => undefined);
    }
    return this.getView();
  }

  /**
   * Cancels an in-progress interactive sign-in. Never touches the mutation
   * queue: it must stay responsive while a sign-in occupies the browser wait.
   */
  async cancelSignIn(value: unknown): Promise<McpSettingsView> {
    const { serverId } = parseMcpServerRequest(value);
    const signIn = this.activeSignIns.get(serverId);
    if (!signIn) {
      throw new WispBackendError("not_found", "No sign-in is in progress for this connection.");
    }
    signIn.cancelledByUser = true;
    signIn.controller.abort();
    return this.getView();
  }

  /**
   * Completes a waiting sign-in with the address its browser was redirected
   * to, for devices that cannot receive the redirect. Like cancel, it never
   * waits on the mutation queue; the waiting sign-in commits the result.
   */
  async finishSignIn(value: unknown): Promise<McpSettingsView> {
    const { serverId, redirectUrl } = parseFinishMcpSignIn(value);
    const signIn = this.activeSignIns.get(serverId);
    if (!signIn) {
      throw new WispBackendError("not_found", "No sign-in is in progress for this connection.");
    }
    signIn.provider.finishWithRedirect(redirectUrl);
    return this.getView();
  }

  /**
   * Non-secret display names of configured MCP servers by ID, for Wisp
   * inspection. Never exposes endpoints, headers, or credentials.
   */
  getServerNames(): ReadonlyMap<string, string> {
    return new Map(Object.values(this.state.servers).map(({ serverId, name }) => [serverId, name]));
  }

  /**
   * Pins the current reviewed fingerprints of every MCP tool approved for a
   * scheduled job, so an unattended run refuses tools whose server definitions
   * changed after approval. When `preserveExisting` is true, already-pinned
   * tools keep their original approved fingerprints while removed tools are
   * dropped and newly added tools are pinned.
   */
  pinJobTools(
    jobId: string,
    aliases: ReadonlyArray<string>,
    options: { preserveExisting?: boolean } = {},
  ): Promise<void> {
    return this.enqueue(async () => {
      const currentByAlias = new Map<string, string>();
      for (const server of Object.values(this.state.servers)) {
        for (const tool of server.snapshot?.tools ?? []) {
          currentByAlias.set(tool.alias, tool.fingerprint);
        }
      }
      const existing = options.preserveExisting ? (this.jobPins[jobId] ?? {}) : {};
      const nextPins: Record<string, string> = {};
      for (const alias of aliases) {
        if (options.preserveExisting && existing[alias]) {
          nextPins[alias] = existing[alias]!;
        } else {
          const fingerprint = currentByAlias.get(alias);
          if (fingerprint) nextPins[alias] = fingerprint;
        }
      }
      if (Object.keys(nextPins).length === 0) {
        if (!(jobId in this.jobPins)) return;
        const updated = { ...this.jobPins };
        delete updated[jobId];
        await this.commitJobPins(updated);
        return;
      }
      await this.commitJobPins({ ...this.jobPins, [jobId]: nextPins });
    });
  }

  /** Removes pinned MCP tool fingerprints for a deleted scheduled job. */
  unpinJobTools(jobId: string): Promise<void> {
    return this.enqueue(async () => {
      if (!(jobId in this.jobPins)) return;
      const updated = { ...this.jobPins };
      delete updated[jobId];
      await this.commitJobPins(updated);
    });
  }

  /** Pinned MCP tool fingerprints for a scheduled job, if any. */
  getPinnedJobTools(jobId: string): ReadonlyMap<string, string> {
    return new Map(Object.entries(this.jobPins[jobId] ?? {}));
  }

  getAccess(value: unknown): WispMcpAccessView {
    const { conversationId } = parseMcpConversation(value);
    const sessionId = this.options.resolveWisp(conversationId);
    return {
      conversationId,
      revision: this.accessRevision(sessionId),
      grants: Object.values(this.state.servers)
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((server): McpGrant => {
          const alwaysAllowedTools = Object.keys(this.state.alwaysAllowed[sessionId]?.[server.serverId] ?? {}).sort();
          return {
            serverId: server.serverId,
            access: this.access(sessionId, server.serverId),
            ...(alwaysAllowedTools.length ? { alwaysAllowedTools } : {}),
          };
        }),
    };
  }

  saveAccess(value: unknown): Promise<WispMcpAccessView> {
    const request = parseSaveWispMcpAccess(value);
    return this.enqueue(async () => {
      const sessionId = this.options.resolveWisp(request.conversationId);
      this.assertAccessRevision(request.conversationId, sessionId, request.revision);
      const grants: Record<string, McpAccess> = Object.fromEntries(
        request.grants.map(({ serverId, access }) => [serverId, access]),
      );
      const increases = request.grants.filter(({ serverId, access }) => this.access(sessionId, serverId) !== access);
      for (const { serverId } of increases) {
        if (grants[serverId] === "none") continue;
        const server = this.state.servers[serverId];
        if (!server || !server.enabled) {
          throw new WispBackendError("configuration_required", "Enable the connection before granting access.");
        }
        if (server.authMode === "oauth" && !(await this.secrets.hasOAuthTokens(serverId))) {
          throw new WispBackendError("configuration_required", "Sign in to the connection before granting access.");
        }
      }
      this.assertAccessRevision(request.conversationId, sessionId, request.revision);
      // Calls in progress stop when access is revoked, not when it only stops asking.
      const revokedServers = Object.keys(this.state.servers).filter(
        (serverId) => this.access(sessionId, serverId) !== "none" && (grants[serverId] ?? "none") === "none",
      );
      const next = structuredClone(this.state);
      next.grants[sessionId] = grants;
      // A saved form can only remove always-allowed tools; adding one takes an approval card.
      const current = this.state.alwaysAllowed[sessionId] ?? {};
      const alwaysAllowed: Record<string, AlwaysAllowedTools> = {};
      for (const { serverId, alwaysAllowedTools } of request.grants) {
        const tools = current[serverId];
        if (!tools) continue;
        alwaysAllowed[serverId] = alwaysAllowedTools
          ? Object.fromEntries(Object.entries(tools).filter(([name]) => alwaysAllowedTools.includes(name)))
          : tools;
      }
      next.alwaysAllowed[sessionId] = alwaysAllowed;
      await this.commit(next);
      for (const [controller, running] of this.running) {
        if (running.sessionId === sessionId && revokedServers.includes(running.serverId)) controller.abort();
      }
      for (const serverId of revokedServers) {
        const key = `${sessionId}:${serverId}`;
        const existing = this.pool.get(key);
        if (existing) await this.closePoolEntry(key, existing);
      }
      return this.getAccess({ conversationId: request.conversationId });
    });
  }

  /** Trusted snapshot for the Pi session; only granted, enabled servers appear. */
  async getSnapshot(scope: AgentScope): Promise<IntegrationToolSnapshot> {
    this.assertLive();
    const sessionId = this.options.resolveWisp(scope.wispId);
    const definitions: ToolDefinition[] = [];
    const metadata: SnapshotToolMetadata[] = [];
    const activeNames: string[] = [];
    const fingerprints: string[] = [];
    const skills = new Map<string, IntegrationSkill>();
    for (const server of Object.values(this.state.servers)) {
      if (!server.enabled || this.access(sessionId, server.serverId) === "none" || !server.snapshot) continue;
      const skill = server.preset ? PLUGIN_SKILLS[server.preset] : undefined;
      if (skill) skills.set(skill.name, skill);
      fingerprints.push(
        server.serverId,
        String(server.configGeneration),
        ...server.snapshot.tools.map(({ fingerprint }) => fingerprint),
      );
      for (const tool of server.snapshot.tools) {
        definitions.push(this.wrapTool(scope, sessionId, server.serverId, server.name, tool));
        metadata.push({
          name: tool.alias,
          label: tool.label,
          activityLabel: `Calling ${tool.label}…`,
          category: "integration_call",
          mcpServerId: server.serverId,
          sourceName: tool.name,
          group: server.name,
        });
        activeNames.push(tool.alias);
      }
    }
    return {
      definitions,
      metadata,
      activeNames,
      ...(skills.size ? { skills: [...skills.values()] } : {}),
      revision: createHash("sha256")
        .update(JSON.stringify([sessionId, fingerprints]))
        .digest("hex"),
    };
  }

  /**
   * A readable name for a tool alias, with the name of the connection it
   * belongs to ("GitHub · Get file contents"). Undefined when no connection
   * has the alias's prefix, for example after it was removed.
   */
  describeTool(alias: string): string | undefined {
    const server = Object.values(this.state.servers).find(({ serverId }) =>
      alias.startsWith(`${mcpServerAliasPrefix(serverId)}_`),
    );
    if (!server) return undefined;
    const tool = server.snapshot?.tools.find((candidate) => candidate.alias === alias);
    const label = tool ? humanizeToolName(tool.label) : describeMcpAlias(alias)?.label;
    return label ? `${server.name} · ${label}` : server.name;
  }

  /** The saved keys and tokens of every connection, which the runtime events log masks. */
  secretValues(): Promise<string[]> {
    return this.secrets.secretValues();
  }

  /** Aborts in-flight calls and closes every pooled MCP connection belonging to one Wisp session. */
  async closeSession(sessionId: string): Promise<void> {
    for (const [controller, running] of this.running) {
      if (running.sessionId === sessionId) controller.abort();
    }
    const closing: Promise<void>[] = [];
    for (const [key, entry] of this.pool) {
      if (entry.sessionId === sessionId) closing.push(this.closePoolEntry(key, entry));
    }
    await Promise.all(closing);
  }

  /** Closes pooled connections of Wisps that no longer exist so deleted Wisps never leak transports. */
  async reconcile(activeSessionIds: ReadonlySet<string>): Promise<void> {
    const stale = new Set<string>();
    for (const entry of this.pool.values()) {
      if (!activeSessionIds.has(entry.sessionId)) stale.add(entry.sessionId);
    }
    for (const running of this.running.values()) {
      if (running.sessionId && !activeSessionIds.has(running.sessionId)) stale.add(running.sessionId);
    }
    await Promise.all([...stale].map((sessionId) => this.closeSession(sessionId)));
  }

  dispose(): void {
    this.disposed = true;
    for (const controller of this.running.keys()) controller.abort();
    for (const { provider } of this.activeSignIns.values()) provider.dispose();
    for (const [key, entry] of this.pool) {
      if (entry.idleTimer !== undefined) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
      }
      entry.provider?.dispose();
      void entry.connection.close();
      this.pool.delete(key);
    }
  }

  private wrapTool(
    scope: AgentScope,
    sessionId: string,
    serverId: string,
    serverName: string,
    tool: McpToolRecord,
  ): ToolDefinition {
    return {
      name: tool.alias,
      label: tool.label,
      description: tool.description,
      parameters: withFileReferenceHints(toolInputSchema(tool.inputSchema)),
      execute: async (toolCallId: string, params: unknown, signal?: AbortSignal) => ({
        content: [
          {
            type: "text",
            text: await this.executeTool(scope, sessionId, serverId, serverName, tool, toolCallId, params, signal),
          },
        ],
        details: {},
      }),
    } as ToolDefinition;
  }

  /**
   * Authorization and dispatch path: check, approve, recheck, then call once.
   * Grants are the Wisp's; files and the approval card are the conversation's.
   */
  private async executeTool(
    { conversationId, wispId }: AgentScope,
    sessionId: string,
    serverId: string,
    serverName: string,
    tool: McpToolRecord,
    toolCallId: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<string> {
    this.assertLive();
    const controller = new AbortController();
    const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    this.running.set(controller, { conversationId, sessionId, serverId });
    let dispatched = false;
    let startedAt: number | undefined;
    // The reviewed definition, captured before the approval wait.
    const reviewedGeneration = this.state.servers[serverId]?.configGeneration;
    const reviewedFingerprint = tool.fingerprint;
    try {
      combinedSignal.throwIfAborted();
      this.assertToolAccess(wispId, sessionId, serverId);
      // Verify the tool definition still matches the reviewed snapshot before asking or running.
      this.assertToolUnchanged(serverId, reviewedGeneration, reviewedFingerprint);
      const args = validateToolArguments(tool, structuredClone(input));
      const workspaceDirectory = this.options.resolveWorkspaceDirectory?.(conversationId);
      const files = await planFileArguments(tool.inputSchema, args, workspaceDirectory);
      const fileSummary = files.length ? `${describeFileArguments(files)} — ` : "";
      // Host-generated labels and the immutable snapshot define what is approved.
      await this.options.authorizationBroker.authorize(
        {
          conversationId,
          wispId,
          toolCallId,
          toolName: tool.alias,
          category: "integration_call",
          scope: { kind: "integration", value: serverName },
          summary: `${tool.label} — ${fileSummary}${summarizeArguments(args)}`,
          toolFingerprint: reviewedFingerprint,
          // A call that sends workspace files is always shown interactively and never auto-approved.
          ...(files.length
            ? { sendsWorkspaceFiles: true }
            : {
                alwaysAllowed:
                  this.access(sessionId, serverId) === "allow_all" || this.isAlwaysAllowed(sessionId, serverId, tool),
                rememberApproval: () =>
                  this.alwaysAllowTool(wispId, sessionId, serverId, tool.name, reviewedGeneration, reviewedFingerprint),
                rememberIntegration: () => this.alwaysAllowServer(wispId, sessionId, serverId, reviewedGeneration),
              }),
        },
        combinedSignal,
      );
      combinedSignal.throwIfAborted();
      // Recheck after the approval wait: grants and enablement may have
      // changed while the user was reviewing.
      this.assertToolAccess(wispId, sessionId, serverId);
      // A tool that was replaced, changed, or removed while the approval was
      // pending must never receive the approved dispatch.
      this.assertToolUnchanged(serverId, reviewedGeneration, reviewedFingerprint);
      if (files.length) await expandFileArguments(files, workspaceDirectory!);
      startedAt = Date.now();
      let lease = await this.acquirePooledConnection(sessionId, serverId, combinedSignal);
      let result: Awaited<ReturnType<McpConnection["callTool"]>>;
      try {
        dispatched = true;
        result = await lease.connection.callTool(tool.name, args, { signal: combinedSignal }).catch(async (error) => {
          if (!(error instanceof McpSessionExpiredError)) throw error;
          lease.release();
          lease = await this.acquirePooledConnection(sessionId, serverId, combinedSignal);
          return lease.connection.callTool(tool.name, args, { signal: combinedSignal });
        });
      } finally {
        lease.release();
      }
      const converted = convertResult(result);
      combinedSignal.throwIfAborted();
      await this.noteConnection(this.state.servers[serverId], "connected");
      return converted;
    } catch (error) {
      if (dispatched && combinedSignal.aborted && !(error instanceof WispBackendError)) {
        throw new WispBackendError(
          "aborted",
          "The MCP tool call was interrupted; the change may already have been applied.",
        );
      }
      const failedToConnect = error instanceof WispBackendError && error.code === "internal_error" && !dispatched;
      if (startedAt !== undefined && (failedToConnect || error instanceof McpTransportError)) {
        const server = this.state.servers[serverId];
        this.options.logger?.warn("mcp_call_failed", {
          server: serverName,
          host: server ? hostOf(server.endpoint) : "unknown",
          tool: tool.name,
          stage: dispatched ? "call" : "connect",
          durationMs: Date.now() - startedAt,
          reason: error instanceof McpTransportError ? `${error.message} (${error.detail})` : (error as Error).message,
        });
        // A slow answer says nothing about whether the server is reachable.
        if (failedToConnect || (error as McpTransportError).kind !== "timeout") {
          await this.noteConnection(server, "unavailable", (error as Error).message).catch(() => undefined);
        }
      }
      throw safeMcpError(error, combinedSignal);
    } finally {
      this.running.delete(controller);
    }
  }

  private isAlwaysAllowed(sessionId: string, serverId: string, tool: McpToolRecord): boolean {
    return this.state.alwaysAllowed[sessionId]?.[serverId]?.[tool.name] === tool.fingerprint;
  }

  /**
   * Remembers the reviewed definition of one tool for one Wisp. Refused when
   * access, the connection, or the tool changed since the approval card showed it.
   */
  private alwaysAllowTool(
    wispId: string,
    sessionId: string,
    serverId: string,
    toolName: string,
    generation: number | undefined,
    fingerprint: string,
  ): Promise<void> {
    return this.enqueue(async () => {
      this.assertToolAccess(wispId, sessionId, serverId);
      this.assertToolUnchanged(serverId, generation, fingerprint);
      const next = structuredClone(this.state);
      const wisp = (next.alwaysAllowed[sessionId] ??= {});
      wisp[serverId] = { ...wisp[serverId], [toolName]: fingerprint };
      await this.commit(next);
    });
  }

  /**
   * Lets this Wisp call every tool of one server without asking, including
   * tools added or changed later. Refused when access or the connection
   * changed since the approval card showed it.
   */
  private alwaysAllowServer(
    wispId: string,
    sessionId: string,
    serverId: string,
    generation: number | undefined,
  ): Promise<void> {
    return this.enqueue(async () => {
      this.assertToolAccess(wispId, sessionId, serverId);
      if (this.state.servers[serverId]?.configGeneration !== generation) {
        throw new WispBackendError("invalid_request", "This connection changed. Review the tool again.");
      }
      const next = structuredClone(this.state);
      (next.grants[sessionId] ??= {})[serverId] = "allow_all";
      await this.commit(next);
    });
  }

  private async acquirePooledConnection(
    sessionId: string,
    serverId: string,
    signal: AbortSignal,
  ): Promise<{ connection: McpConnection; release: () => void }> {
    const key = `${sessionId}:${serverId}`;
    const entry = await untilAborted(this.pooledConnection(sessionId, serverId), signal);
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    entry.inUse += 1;
    entry.lastUsedAt = this.now();
    let released = false;
    return {
      connection: entry.connection,
      release: () => {
        if (released) return;
        released = true;
        entry.inUse = Math.max(0, entry.inUse - 1);
        entry.lastUsedAt = this.now();
        if (entry.inUse === 0 && this.pool.get(key) === entry) {
          this.schedulePoolIdle(key, entry);
        }
      },
    };
  }

  private pooledConnection(sessionId: string, serverId: string): Promise<PoolEntry> {
    const key = `${sessionId}:${serverId}`;
    const inFlight = this.connecting.get(key);
    if (inFlight) return inFlight;
    const connecting = this.openPooledConnection(key, sessionId, serverId).finally(() => this.connecting.delete(key));
    this.connecting.set(key, connecting);
    return connecting;
  }

  private async openPooledConnection(key: string, sessionId: string, serverId: string): Promise<PoolEntry> {
    const server = this.state.servers[serverId];
    if (!server) throw new WispBackendError("tool_blocked", "This MCP connection was removed.");
    const existing = this.pool.get(key);
    if (existing) {
      if (existing.generation !== server.configGeneration) {
        await this.closePoolEntry(key, existing);
      } else if (existing.connection.connectionStatus === "connected") {
        existing.lastUsedAt = this.now();
        return existing;
      } else if (existing.connection.connectionStatus === "needs_sign_in") {
        throw new WispBackendError("configuration_required", "Sign in to this connection before use.");
      }
    }
    const auth = await this.serverAuth(server);
    // The OAuth provider owns a loopback callback server; release it on every path that does not pool it.
    const provider = auth.mode === "oauth" && auth.provider instanceof McpOAuthProvider ? auth.provider : undefined;
    const connection = this.createConnection();
    const discard = async (): Promise<void> => {
      provider?.dispose();
      await connection.close();
    };
    let outcome: Awaited<ReturnType<McpConnection["connect"]>>;
    try {
      outcome = await connection.connect(server.endpoint, auth);
    } catch (error) {
      await discard();
      throw error;
    }
    if (outcome === "needs_sign_in" || this.disposed) {
      await discard();
      this.assertLive();
      throw new WispBackendError("configuration_required", "Sign in to this connection before use.");
    }
    // The listener was only needed so the redirect URL existed during connect.
    provider?.releaseCallbackServer();
    await this.evictLruIfFull(key);
    const entry: PoolEntry = {
      sessionId,
      serverId,
      connection,
      generation: server.configGeneration,
      lastUsedAt: this.now(),
      inUse: 0,
      ...(provider ? { provider } : {}),
    };
    this.pool.set(key, entry);
    this.schedulePoolIdle(key, entry);
    return entry;
  }

  private schedulePoolIdle(key: string, entry: PoolEntry): void {
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    if (this.disposed || entry.inUse > 0 || !Number.isFinite(this.poolIdleMs) || this.poolIdleMs <= 0) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      if (this.pool.get(key) === entry && entry.inUse === 0) {
        void this.closePoolEntry(key, entry).catch(() => undefined);
      }
    }, this.poolIdleMs);
    entry.idleTimer.unref?.();
  }

  private async evictLruIfFull(incomingKey: string): Promise<void> {
    if (this.pool.has(incomingKey) || this.maxPoolSize <= 0) return;
    while (this.pool.size >= this.maxPoolSize) {
      let oldestKey: string | undefined;
      let oldestEntry: PoolEntry | undefined;
      for (const [key, entry] of this.pool) {
        if (entry.inUse > 0) continue;
        if (!oldestEntry || entry.lastUsedAt < oldestEntry.lastUsedAt) {
          oldestKey = key;
          oldestEntry = entry;
        }
      }
      if (!oldestKey || !oldestEntry) break;
      await this.closePoolEntry(oldestKey, oldestEntry);
    }
  }

  private async serverAuth(server: McpServerRecord): Promise<McpConnectionAuth> {
    const auth = await this.savedAuth(server);
    return server.extraHeaders ? { ...auth, extraHeaders: server.extraHeaders } : auth;
  }

  private async savedAuth(server: McpServerRecord): Promise<McpConnectionAuth> {
    if (server.authMode === "none") return { mode: "none" };
    if (server.authMode === "header") {
      const secret = await this.secrets.read(server.serverId);
      if (secret?.type !== "header") {
        throw new WispBackendError("configuration_required", "This connection has no saved header value.");
      }
      return { mode: "header", headerName: server.headerName ?? secret.headerName, headerValue: secret.headerValue };
    }
    const provider = this.createOAuthProvider(server.serverId);
    await provider.loadPersistedTokens();
    await provider.loadPersistedClientInformation();
    // The SDK reads clientMetadata (which includes the callback redirect URI)
    // during discovery/registration, before any redirect happens.
    await provider.ensureCallbackServer();
    return { mode: "oauth", provider };
  }

  private async draftAuth(
    server: McpServerRecord | undefined,
    request: {
      authMode: McpAuthMode;
      headerName?: string;
      headerValue?: string;
      extraHeaders?: Readonly<Record<string, string>>;
    },
  ): Promise<McpConnectionAuth> {
    const auth = await this.draftCredentials(server, request);
    const extraHeaders = request.extraHeaders ?? server?.extraHeaders;
    return extraHeaders && Object.keys(extraHeaders).length ? { ...auth, extraHeaders } : auth;
  }

  private async draftCredentials(
    server: McpServerRecord | undefined,
    request: { authMode: McpAuthMode; headerName?: string; headerValue?: string },
  ): Promise<McpConnectionAuth> {
    if (request.authMode === "none") return { mode: "none" };
    if (request.authMode === "header") {
      if (request.headerValue !== undefined && request.headerName) {
        return { mode: "header", headerName: request.headerName, headerValue: request.headerValue };
      }
      const secret = server ? await this.secrets.read(server.serverId) : undefined;
      if (secret?.type === "header") {
        return {
          mode: "header",
          headerName: request.headerName ?? server?.headerName ?? secret.headerName,
          headerValue: secret.headerValue,
        };
      }
      throw new WispBackendError("configuration_required", "Enter a header value to test this connection.");
    }
    if (!server) throw new WispBackendError("invalid_request", "Save the connection before testing sign-in.");
    const provider = this.createOAuthProvider(server.serverId);
    await provider.loadPersistedTokens();
    await provider.loadPersistedClientInformation();
    // The SDK reads clientMetadata (which includes the callback redirect URI)
    // during discovery/registration, before any redirect happens.
    await provider.ensureCallbackServer();
    return { mode: "oauth", provider };
  }

  /** Stores a discovered tool set; callers hold the mutation queue. */
  private async applySnapshot(server: McpServerRecord, tools: ReadonlyArray<McpSdkTool>): Promise<void> {
    const snapshot = buildToolSnapshot(tools, server.serverId);
    server.snapshot = { discoveredAt: new Date().toISOString(), tools: snapshot };
    server.lastConnection = { state: "connected", at: new Date().toISOString() };
    await this.commit(this.state);
    this.registerSnapshotMetadata();
    // A changed tool set replaces the reviewed definitions for granted Wisps.
    await this.closeServerClients(server.serverId);
  }

  /**
   * Stores tools discovered outside the mutation queue, unless the connection
   * was removed or re-identified while discovery was in flight.
   */
  private storeDiscoveredTools(serverId: string, generation: number, tools: ReadonlyArray<McpSdkTool>): Promise<void> {
    return this.enqueue(async () => {
      const server = this.state.servers[serverId];
      if (!server || server.configGeneration !== generation) return;
      await this.applySnapshot(server, tools);
    });
  }

  /**
   * Discovers tools for a just-saved connection that has none yet, so granted
   * Wisps can use it without a separate refresh. OAuth connections discover
   * during sign-in instead. Failures never undo the save; they surface as the
   * connection's health.
   */
  private async discoverSavedTools(serverId: string): Promise<void> {
    const server = this.state.servers[serverId];
    if (!server || server.snapshot || server.authMode === "oauth" || this.disposed) return;
    const generation = server.configGeneration;
    const controller = new AbortController();
    this.running.set(controller, { conversationId: "", sessionId: "", serverId });
    let connection: McpConnection | null = null;
    try {
      const auth = await this.serverAuth(server);
      connection = this.createConnection();
      const outcome = await connection.connect(server.endpoint, auth, { signal: controller.signal });
      if (outcome === "needs_sign_in") {
        throw new WispBackendError("configuration_required", "The server requires sign-in.");
      }
      const tools = await connection.listTools(controller.signal);
      await this.storeDiscoveredTools(serverId, generation, tools);
    } catch (error) {
      const current = this.state.servers[serverId];
      if (!this.disposed && !controller.signal.aborted && current?.configGeneration === generation) {
        await this.noteConnection(current, "unavailable", safeMcpError(error).message).catch(() => undefined);
      }
    } finally {
      this.running.delete(controller);
      await connection?.close();
    }
  }

  private async noteConnection(
    server: McpServerRecord | undefined,
    state: "connected" | "unavailable",
    message?: string,
  ): Promise<void> {
    if (!server) return;
    // Health state is kept in memory only: persisting it would rotate the
    // revision on every call and invalidate open access forms everywhere.
    server.lastConnection = {
      state,
      at: new Date().toISOString(),
      ...(state === "unavailable" ? { message: message ?? "The connection failed." } : {}),
    };
    this.options.onSettingsChanged?.(await this.getView());
  }

  private connectionState(server: McpServerRecord, signedIn: boolean): McpConnectionState {
    if (server.authMode === "oauth" && !signedIn) return "needs_sign_in";
    if (server.lastConnection?.state === "unavailable") return "unavailable";
    if (server.lastConnection?.state === "connected") return "connected";
    return "configured";
  }

  private registerSnapshotMetadata(): void {
    for (const server of Object.values(this.state.servers)) {
      if (!server.snapshot) continue;
      registerDynamicToolMetadata(
        server.snapshot.tools.map((tool) => ({
          name: tool.alias,
          label: tool.label,
          activityLabel: `Calling ${tool.label}…`,
          mcpServerId: server.serverId,
          sourceName: tool.name,
        })),
      );
    }
  }

  private assertToolAccess(wispId: string, sessionId: string, serverId: string): void {
    if (this.options.resolveWisp(wispId) !== sessionId) {
      throw new WispBackendError("tool_blocked", "This Wisp no longer exists.");
    }
    const server = this.state.servers[serverId];
    if (!server || !server.enabled || this.access(sessionId, serverId) === "none") {
      throw new WispBackendError("tool_blocked", "This Wisp does not have access to this connection.");
    }
  }

  private assertToolUnchanged(serverId: string, generation: number | undefined, fingerprint: string): void {
    const server = this.state.servers[serverId];
    if (
      !server ||
      server.configGeneration !== generation ||
      !server.snapshot?.tools.some((tool) => tool.fingerprint === fingerprint)
    ) {
      throw new WispBackendError("tool_blocked", "This tool changed before it could run. Ask the Wisp to try again.");
    }
  }

  private access(sessionId: string, serverId: string): McpAccess {
    return this.state.grants[sessionId]?.[serverId] ?? "none";
  }

  /**
   * Revision scoped to this Wisp plus the servers it is granted: unrelated
   * servers or other Wisps' grants never invalidate this Wisp's form.
   */
  private accessRevision(sessionId: string): string {
    const grants = this.state.grants[sessionId] ?? {};
    const alwaysAllowed = this.state.alwaysAllowed[sessionId] ?? {};
    const entries = Object.entries(grants)
      .filter(([, access]) => access !== "none")
      .map(([serverId, access]) => {
        const server = this.state.servers[serverId];
        return [
          serverId,
          access,
          server?.enabled ?? null,
          server?.configGeneration ?? null,
          server?.authMode ?? null,
          (server?.snapshot?.tools ?? []).map(({ fingerprint }) => fingerprint).sort(),
          Object.keys(alwaysAllowed[serverId] ?? {}).sort(),
        ];
      })
      .sort(([a], [b]) => String(a).localeCompare(String(b)));
    // Only this Wisp's grants and its granted servers' configuration define
    // the form: unrelated servers or other Wisps must not invalidate it.
    return createHash("sha256")
      .update(JSON.stringify([sessionId, entries]))
      .digest("hex");
  }

  private assertAccessRevision(conversationId: string, sessionId: string, revision: string): void {
    if (this.options.resolveWisp(conversationId) !== sessionId || revision !== this.accessRevision(sessionId)) {
      throw new WispBackendError("invalid_request", "MCP access has changed. Reload access settings before saving.");
    }
  }

  /** A cancelled sign-in is no longer waiting, even while its flow unwinds. */
  /** The page of a waiting manual sign-in, for windows that must open it by hand. */
  private manualSignIn(serverId: string): { signInUrl?: string } {
    const url = this.isSignInPending(serverId) ? this.activeSignIns.get(serverId)?.provider.manualSignInUrl : undefined;
    return url ? { signInUrl: url } : {};
  }

  private isSignInPending(serverId: string): boolean {
    const signIn = this.activeSignIns.get(serverId);
    return signIn !== undefined && !signIn.controller.signal.aborted;
  }

  /** The connection a sign-in started for, unless it was removed or re-identified since. */
  private signInTarget(serverId: string, generation: number): McpServerRecord {
    const current = this.state.servers[serverId];
    if (!current) throw new WispBackendError("not_found", "This MCP connection no longer exists.");
    if (current.configGeneration !== generation) {
      throw new WispBackendError(
        "invalid_request",
        "This connection changed during sign-in. Review it and sign in again.",
      );
    }
    return current;
  }

  private async signInFailure(
    error: unknown,
    signIn: ActiveSignIn,
    serverId: string,
    generation: number,
  ): Promise<WispBackendError> {
    if (signIn.cancelledByUser) return new WispBackendError("aborted", "The sign-in was cancelled.");
    if (signIn.controller.signal.aborted) {
      // Aborted by a removal, an identity change, or shutdown. Let that
      // mutation land first so the failure names it, not a bare cancellation.
      const reason = await this.enqueue(async () => this.signInTarget(serverId, generation)).then(
        () => undefined,
        (rejection: unknown) => rejection,
      );
      if (reason instanceof WispBackendError) return reason;
    }
    return safeMcpError(error, signIn.controller.signal);
  }

  private async discardSignInCredentials(serverId: string): Promise<void> {
    const discard = this.state.servers[serverId]
      ? this.secrets.clearOAuthTokens(serverId)
      : this.secrets.delete(serverId);
    await discard.catch(() => undefined);
  }

  private cancelServer(serverId: string): void {
    for (const [controller, running] of this.running) {
      if (running.serverId === serverId) controller.abort();
    }
  }

  private async closeServerClients(serverId: string): Promise<void> {
    for (const [key, entry] of this.pool) {
      if (key.endsWith(`:${serverId}`)) {
        await this.closePoolEntry(key, entry);
      }
    }
  }

  private async closePoolEntry(key: string, entry: PoolEntry): Promise<void> {
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    if (this.pool.get(key) === entry) this.pool.delete(key);
    entry.provider?.dispose();
    await entry.connection.close();
  }

  private createConnection(): McpConnection {
    const options: McpConnectionOptions = {
      clientVersion: this.options.clientVersion,
      onClosed: () => {
        void this.publishAndView();
      },
      onConnectFailed: ({ endpoint, reason }) =>
        this.options.logger?.warn("mcp_connect_failed", { host: hostOf(endpoint), reason }),
    };
    if (this.options.createConnection) return this.options.createConnection(options);
    return new McpConnection(options);
  }

  private createOAuthProvider(serverId: string): McpOAuthProvider {
    if (this.options.createOAuthProvider) return this.options.createOAuthProvider(serverId);
    return new McpOAuthProvider({ serverId, secrets: this.secrets, openExternal: this.options.openExternal });
  }

  private async publishAndView(): Promise<McpSettingsView> {
    const view = await this.getView();
    this.options.onSettingsChanged?.(view);
    return view;
  }

  private async loadJobPins(): Promise<void> {
    try {
      const content = await readFile(this.jobPinsPath, "utf8");
      if (Buffer.byteLength(content) > 1_000_000) return;
      const parsed: unknown = JSON.parse(content);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      const loaded: Record<string, Record<string, string>> = {};
      for (const [jobId, entries] of Object.entries(parsed as Record<string, unknown>)) {
        if (!entries || typeof entries !== "object" || Array.isArray(entries)) continue;
        const pins: Record<string, string> = {};
        for (const [alias, fingerprint] of Object.entries(entries as Record<string, unknown>)) {
          if (typeof fingerprint === "string" && fingerprint) pins[alias] = fingerprint;
        }
        if (Object.keys(pins).length > 0) loaded[jobId] = pins;
      }
      this.jobPins = loaded;
    } catch {
      this.jobPins = {};
    }
  }

  private async commitJobPins(next: Record<string, Record<string, string>>): Promise<void> {
    const json = JSON.stringify(next);
    if (Buffer.byteLength(json) > 1_000_000) throw invalidMcpRequest();
    await writeFileAtomically(this.jobPinsPath, `${json}\n`);
    this.jobPins = next;
  }

  private async commit(next: McpState): Promise<void> {
    const committed = { ...next, alwaysAllowed: prunedAlwaysAllowed(next), revision: randomUUID() };
    const json = JSON.stringify(committed);
    if (Buffer.byteLength(json) > 2_000_000) throw invalidMcpRequest();
    await writeFileAtomically(this.filePath, `${json}\n`);
    this.state = committed;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutation.then(() => {
      this.assertLive();
      return operation();
    });
    this.mutation = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private assertLive(): void {
    if (this.disposed) throw new WispBackendError("disposed", "The MCP service has stopped.");
  }

  private async assertSecureStorage(): Promise<void> {
    if (!this.secrets.isSecureStorageAvailable()) {
      throw new WispBackendError(
        "secure_storage_unavailable",
        "Secure credential storage is unavailable on this device.",
      );
    }
  }
}

/** A bearer token, which the settings form edits without the header name or scheme. */
function isBearerHeader(headerName: string, headerValue: string): boolean {
  return headerName.toLowerCase() === "authorization" && /^bearer\s/i.test(headerValue);
}

/** Header sets compare by name and value; an empty set equals none. */
function sameHeaders(
  saved: Readonly<Record<string, string>> | undefined,
  requested: Readonly<Record<string, string>>,
): boolean {
  const a = Object.entries(saved ?? {}).sort(([x], [y]) => x.localeCompare(y));
  const b = Object.entries(requested).sort(([x], [y]) => x.localeCompare(y));
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Stops one call waiting for a pooled connect when that call is cancelled.
 * The connect is shared with other calls, so it goes on for them.
 */
function untilAborted<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  const cancelled = () => new WispBackendError("aborted", "The MCP request was cancelled.");
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(cancelled());
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function safeMcpError(error: unknown, signal?: AbortSignal): WispBackendError {
  if (error instanceof WispBackendError) return error;
  if (signal?.aborted) return new WispBackendError("aborted", "The MCP request was cancelled.");
  return new WispBackendError("internal_error", "The MCP server could not complete the request.", true);
}

/** `get_file_contents` → `Get file contents`. */
function humanizeToolName(name: string): string {
  return name
    .replaceAll(/[_.-]+/g, " ")
    .trim()
    .replace(/^./, (character) => character.toUpperCase());
}

/** The endpoint's host only: its path or query may carry details that do not belong in a log. */
function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return "unknown";
  }
}
