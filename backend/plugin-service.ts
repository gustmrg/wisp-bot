import { readFile, rename } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import {
  CLAUDE_WEB_SEARCH,
  PLUGIN_CATALOG,
  PLUGIN_IDS,
  pluginCatalogEntry,
  WEB_CAPABILITIES,
  type PluginAccess,
  type PluginGrant,
  type PluginId,
  type PluginSettingsView,
  type WebCapability,
  type WebProviders,
  type WispPluginAccessView,
  type WispWebProvider,
  type WispWebProviders,
  type PluginConnectionResult,
} from "../shared/plugins.js";
import { writeFileAtomically } from "./atomic-file.js";
import { WispBackendError } from "./backend-error.js";
import { EncryptedCredentialStore, type EncryptionService } from "./encrypted-credential-store.js";
import type { AgentScope, IntegrationToolSource, IntegrationToolSnapshot } from "./integration-tool-source.js";
import { snapshotRevision } from "./integration-tool-source.js";
import { PLUGIN_ADAPTERS } from "./plugins/index.js";
import { OAuthRedirectReceiver, type SignInBrowser } from "./oauth-redirect.js";
import {
  authorizationUrl,
  createPkce,
  exchangeCode,
  PluginSignInRequiredError,
  refreshTokens,
  revokeToken,
  type PluginOAuthConfig,
} from "./plugin-oauth.js";
import type {
  AvailablePluginTrigger,
  PluginAdapter,
  PluginPollResult,
  PluginToolSource,
  PluginToolSpec,
  PluginTriggerEvent,
  PluginTriggerSpec,
} from "./plugin-types.js";
import {
  MAX_TRIGGER_CURSOR_BYTES,
  MAX_TRIGGER_DEDUPE_KEY_LENGTH,
  MAX_TRIGGER_EVENT_TITLE_LENGTH,
  MAX_TRIGGER_PAYLOAD_BYTES,
  type TriggerPauseReason,
} from "../shared/triggers.js";
import { getToolMetadata } from "../shared/tool-catalog.js";
import {
  invalidPluginRequest,
  parseGrants,
  parsePluginConversation,
  parsePluginId,
  parsePluginRequest,
  parsePluginToolNames,
  parseSavePluginDefaults,
  parseSavePluginSettings,
  parseSaveWispPluginAccess,
  parseTestPluginConnection,
  parseStartPluginSignIn,
  parseFinishPluginSignIn,
  parseWebProviders,
  parseWispWebProviders,
  pluginRecord,
} from "./plugin-validation.js";
import type { ToolAuthorizationBroker } from "./tool-authorization-broker.js";
import { isSharedWebTool } from "./plugins/web.js";

interface PluginToolBinding {
  pluginId: PluginId;
  tool: PluginToolSpec;
}

type AccessMap = Partial<Record<PluginId, PluginAccess>>;
/** Write actions a Wisp runs without asking: every one of the plugin's, or the listed tools. */
type AlwaysAllowed = "all" | string[];
type AlwaysAllowedMap = Partial<Record<PluginId, AlwaysAllowed>>;
interface PluginState {
  schemaVersion: 1;
  revision: string;
  enabled: Record<PluginId, boolean>;
  // Application session IDs prevent a deleted/recreated conversation from inheriting access.
  grants: Record<string, AccessMap>;
  /** Explicit provider per web capability. Sessions without an entry use catalog order among their grants. */
  webProviders: Record<string, WispWebProviders>;
  /** Provider preselected when a Wisp turns a capability on. */
  defaultProviders: Partial<Record<WebCapability, PluginId>>;
  /** Per session; kept only while the session has write access to the plugin. */
  alwaysAllowed: Record<string, AlwaysAllowedMap>;
}

export interface PluginServiceOptions {
  dataDirectory: string;
  encryption: EncryptionService;
  authorizationBroker: Pick<ToolAuthorizationBroker, "authorize">;
  /** The storage ID that keys a Wisp's grants. */
  resolveWisp: (wispId: string) => string;
  adapters?: ReadonlyArray<PluginAdapter>;
  /** Opens the system browser for a sign-in on this computer. */
  openExternal?: (url: string) => Promise<void>;
  /**
   * Where the browser of a plugin sign-in runs, decided for the device that
   * started it; called within that operation. Defaults to this computer.
   */
  signInBrowser?: () => Promise<SignInBrowser>;
  /** Sends OAuth token requests; injected so tests never reach a provider. */
  fetch?: typeof fetch;
  /** Observes settings changes, such as a sign-in starting or ending; secrets never reach the view. */
  onSettingsChanged?: (view: PluginSettingsView) => void;
}

/** An API key, with the instance address of a plugin that connects to one. */
interface PluginApiKeyCredential {
  type: "api_key";
  key?: string;
  endpoint?: string;
}

/** The key and address a plugin's tools run with. */
interface PluginConnection {
  credential: string;
  endpoint?: string;
}

/** A plugin signed in through the browser: tokens plus the user's OAuth client. */
interface PluginOAuthCredential {
  type: "oauth";
  access: string;
  refresh: string;
  expires: number;
  clientId: string;
  clientSecret?: string;
  scope?: string;
  account?: string;
  /** The refresh token was refused; tools stay off until the user signs in again. */
  signInRequired?: boolean;
}

interface ActivePluginSignIn {
  controller: AbortController;
  receiver: OAuthRedirectReceiver;
  /** Set only by an explicit cancel, so its outcome reads as a cancellation. */
  cancelledByUser: boolean;
}

/** Raised when a trigger poll cannot run because its plugin or Wisp grant is no longer usable. */
export class TriggerPollAccessError extends WispBackendError {
  readonly pauseReason: Extract<TriggerPauseReason, "access_revoked" | "plugin_unavailable">;

  constructor(pauseReason: Extract<TriggerPauseReason, "access_revoked" | "plugin_unavailable">, message: string) {
    super("tool_blocked", message);
    this.pauseReason = pauseReason;
  }
}

/** Renew an access token this long before it expires. */
const TOKEN_REFRESH_MARGIN_MS = 60_000;

function defaultState(): PluginState {
  return {
    schemaVersion: 1,
    revision: randomUUID(),
    enabled: {
      "web-search": false,
      linear: false,
      firecrawl: false,
      tavily: false,
      exa: false,
      deepseek: false,
      "google-calendar": false,
      gmail: false,
      "google-drive": false,
      "home-assistant": false,
    },
    grants: {},
    webProviders: {},
    defaultProviders: {},
    alwaysAllowed: {},
  };
}

export class PluginService implements PluginToolSource, IntegrationToolSource {
  private state = defaultState();
  private readonly filePath: string;
  private readonly credentials: EncryptedCredentialStore;
  private readonly adapters: ReadonlyArray<PluginAdapter>;
  private mutation = Promise.resolve();
  private disposed = false;
  private readonly running = new Map<AbortController, { pluginId: PluginId; sessionId?: string }>();
  private readonly activeSignIns = new Map<PluginId, ActivePluginSignIn>();
  /** One token renewal per plugin at a time; every caller waits on it. */
  private readonly refreshing = new Map<PluginId, Promise<string>>();
  /** Bumped when a plugin's connection is removed, so a sign-in in flight cannot restore it. */
  private readonly generations = new Map<PluginId, number>();

  constructor(private readonly options: PluginServiceOptions) {
    this.filePath = path.join(options.dataDirectory, "plugins.json");
    this.credentials = new EncryptedCredentialStore(
      path.join(options.dataDirectory, "plugin-credentials.enc.json"),
      options.encryption,
    );
    this.adapters = options.adapters ?? PLUGIN_ADAPTERS;
  }

  async load(): Promise<void> {
    try {
      const content = await readFile(this.filePath, "utf8");
      if (Buffer.byteLength(content) > 2_000_000) throw invalidPluginRequest();
      const raw = pluginRecord(JSON.parse(content), [
        "schemaVersion",
        "revision",
        "enabled",
        "grants",
        "webProviders",
        "defaultProviders",
        "alwaysAllowed",
      ]);
      if (raw.schemaVersion !== 1) throw invalidPluginRequest();
      if (
        raw.revision !== undefined &&
        (typeof raw.revision !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(raw.revision))
      )
        throw invalidPluginRequest();
      const enabled = pluginRecord(raw.enabled, PLUGIN_IDS);
      const grants = pluginRecord(raw.grants);
      const normalized = defaultState();
      // Older settings have no revision. A fresh token invalidates any old form.
      if (typeof raw.revision === "string") normalized.revision = raw.revision;
      for (const id of PLUGIN_IDS) {
        // Plugins added after the original schema start disabled in older settings.
        if (enabled[id] === undefined && id !== "web-search" && id !== "linear") continue;
        if (typeof enabled[id] !== "boolean") throw invalidPluginRequest();
        normalized.enabled[id] = enabled[id] === true;
      }
      for (const [sessionId, value] of Object.entries(grants)) {
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(sessionId)) throw invalidPluginRequest();
        const entries = parseGrants(
          Object.entries(pluginRecord(value, PLUGIN_IDS)).map(([pluginId, access]) => ({ pluginId, access })),
        );
        Object.defineProperty(normalized.grants, sessionId, {
          value: Object.fromEntries(entries.map(({ pluginId, access }) => [pluginId, access])),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      // Both fields are optional: settings saved before explicit provider choices fall back to catalog order.
      for (const [sessionId, value] of Object.entries(pluginRecord(raw.webProviders ?? {}))) {
        if (!Object.hasOwn(normalized.grants, sessionId)) throw invalidPluginRequest();
        Object.defineProperty(normalized.webProviders, sessionId, {
          value: parseWispWebProviders(value),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      const defaults = parseWebProviders(raw.defaultProviders ?? {});
      for (const { id } of WEB_CAPABILITIES) if (defaults[id]) normalized.defaultProviders[id] = defaults[id];
      // Settings saved before always-allowed actions existed have none.
      for (const [sessionId, value] of Object.entries(pluginRecord(raw.alwaysAllowed ?? {}))) {
        if (!Object.hasOwn(normalized.grants, sessionId)) continue;
        const entries: AlwaysAllowedMap = {};
        for (const [pluginId, allowed] of Object.entries(pluginRecord(value, PLUGIN_IDS))) {
          entries[pluginId as PluginId] =
            allowed === "all" ? "all" : parsePluginToolNames(pluginId as PluginId, allowed);
        }
        setOwn(normalized.alwaysAllowed, sessionId, entries);
      }
      normalized.alwaysAllowed = prunedAlwaysAllowed(normalized);
      this.state = normalized;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      // Recover with every plugin disabled and every Wisp denied.
      this.state = defaultState();
      await rename(this.filePath, `${this.filePath}.corrupt-${Date.now()}`).catch(() => undefined);
    }
  }

  async getView(): Promise<PluginSettingsView> {
    let configured = new Set<string>();
    const signIns = new Map<string, PluginOAuthCredential>();
    const endpoints = new Map<string, string>();
    let credentialError: string | undefined;
    try {
      const listed = await this.credentials.list();
      configured = new Set(listed.map(({ providerId }) => providerId));
      for (const { providerId, type } of listed) {
        if (type === "api_key" && PLUGIN_CATALOG.some(({ id, serverAddress }) => id === providerId && serverAddress)) {
          const { endpoint } = ((await this.credentials.read(providerId)) ?? {}) as PluginApiKeyCredential;
          if (endpoint) endpoints.set(providerId, endpoint);
        }
        if (type !== "oauth") continue;
        const credential = await this.readOAuth(providerId as PluginId);
        if (credential) signIns.set(providerId, credential);
      }
    } catch {
      credentialError =
        "Saved plugin credentials are unavailable. Plugin access is disabled until secure storage can be read again.";
    }
    const available = (pluginId: PluginId) => this.state.enabled[pluginId] && configured.has(pluginId);
    const defaultProviders = { search: null, read: null } as WebProviders;
    for (const { id: capability } of WEB_CAPABILITIES) {
      const chosen = this.state.defaultProviders[capability];
      defaultProviders[capability] =
        chosen && available(chosen)
          ? chosen
          : (PLUGIN_CATALOG.find(({ id, capabilities }) => capabilities.includes(capability) && available(id))?.id ??
            null);
    }
    return {
      secureStorageAvailable: this.credentials.isSecureStorageAvailable(),
      ...(credentialError ? { credentialError } : {}),
      plugins: PLUGIN_CATALOG.map((plugin) => {
        const signedIn = signIns.get(plugin.id);
        const signIn = this.activeSignIns.get(plugin.id);
        const signInUrl = signIn?.receiver.manualSignInUrl;
        return {
          ...plugin,
          enabled: this.state.enabled[plugin.id],
          configured: configured.has(plugin.id),
          ...(endpoints.has(plugin.id) ? { endpoint: endpoints.get(plugin.id) } : {}),
          ...(signedIn?.account ? { account: signedIn.account } : {}),
          ...(signedIn?.signInRequired ? { needsSignIn: true } : {}),
          ...(signIn && !signIn.controller.signal.aborted ? { signInPending: true } : {}),
          ...(signInUrl ? { signInUrl } : {}),
        };
      }),
      defaultProviders,
    };
  }

  saveDefaults(value: unknown): Promise<PluginSettingsView> {
    const { defaultProviders } = parseSavePluginDefaults(value);
    return this.enqueue(async () => {
      const configured = new Set((await this.credentials.list()).map(({ providerId }) => providerId));
      const next = structuredClone(this.state);
      next.defaultProviders = {};
      for (const { id: capability } of WEB_CAPABILITIES) {
        const pluginId = defaultProviders[capability];
        if (!pluginId) continue;
        if (!this.state.enabled[pluginId] || !configured.has(pluginId))
          throw new WispBackendError(
            "configuration_required",
            "Connect and enable the plugin before making it the default.",
          );
        next.defaultProviders[capability] = pluginId;
      }
      await this.commit(next);
      return this.getView();
    });
  }

  save(value: unknown): Promise<PluginSettingsView> {
    const request = parseSavePluginSettings(value);
    return this.enqueue(async () => {
      const { pluginId, apiKey, endpoint, enabled } = request;
      if (apiKey && this.adapter(pluginId).oauth)
        throw new WispBackendError("invalid_request", "This plugin signs in through the browser.");
      const credential = enabled || apiKey ? await this.credentials.read(pluginId) : undefined;
      const existing = credential?.type === "api_key" ? (credential as PluginApiKeyCredential) : undefined;
      if (enabled && !apiKey && !credential)
        throw new WispBackendError(
          "configuration_required",
          this.adapter(pluginId).oauth
            ? "Connect this plugin before enabling it."
            : "Add an API key before enabling this plugin.",
        );
      if (apiKey && (apiKey !== existing?.key || endpoint !== existing?.endpoint)) {
        if (!this.credentials.isSecureStorageAvailable())
          throw new WispBackendError(
            "secure_storage_unavailable",
            "Secure credential storage is unavailable on this device.",
          );
        // A different key or server may identify a different account. Revoke old grants before changing it.
        await this.commit(this.withoutPluginAccess(pluginId));
        this.cancelPlugin(pluginId);
        const next: PluginApiKeyCredential = { type: "api_key", key: apiKey, ...(endpoint ? { endpoint } : {}) };
        await this.credentials.modify(pluginId, async () => ({ ...next }));
      }
      const next = structuredClone(this.state);
      const enabledChanged = next.enabled[pluginId] !== enabled;
      next.enabled[pluginId] = enabled;
      await this.commit(next);
      if (enabledChanged) this.cancelPlugin(pluginId);
      return this.publishAndView();
    });
  }

  remove(value: unknown): Promise<PluginSettingsView> {
    const { pluginId } = parsePluginRequest(value);
    // A sign-in in flight must not restore the connection being removed.
    this.generations.set(pluginId, this.generation(pluginId) + 1);
    this.activeSignIns.get(pluginId)?.controller.abort();
    return this.enqueue(async () => {
      await this.commit(this.withoutPluginAccess(pluginId));
      this.cancelPlugin(pluginId);
      const signedIn = await this.readOAuth(pluginId).catch(() => undefined);
      await this.credentials.delete(pluginId);
      const oauth = this.adapters.find(({ id }) => id === pluginId)?.oauth;
      if (signedIn && oauth) void revokeToken(this.fetch, oauth, signedIn.refresh || signedIn.access);
      return this.publishAndView();
    });
  }

  /**
   * Signs a plugin in through the browser with the user's OAuth client and
   * stores its tokens. The browser runs where the device that asked is (see
   * SignInBrowser), and the wait happens outside the mutation queue: it can
   * take minutes of human time. Signing in with another client or account
   * revokes every Wisp's access, as replacing an API key does.
   */
  async startSignIn(value: unknown): Promise<PluginSettingsView> {
    const request = parseStartPluginSignIn(value);
    const { pluginId } = request;
    this.assertLive();
    const oauth = this.adapter(pluginId).oauth;
    if (!oauth) throw new WispBackendError("invalid_request", "This plugin uses an API key, not a sign-in.");
    if (this.activeSignIns.has(pluginId))
      throw new WispBackendError("invalid_request", "A sign-in for this plugin is already in progress.");
    if (!this.credentials.isSecureStorageAvailable())
      throw new WispBackendError(
        "secure_storage_unavailable",
        "Secure credential storage is unavailable on this device.",
      );
    const saved = await this.readOAuth(pluginId);
    const client = request.clientId
      ? { clientId: request.clientId, ...(request.clientSecret ? { clientSecret: request.clientSecret } : {}) }
      : saved
        ? { clientId: saved.clientId, ...(saved.clientSecret ? { clientSecret: saved.clientSecret } : {}) }
        : undefined;
    if (!client) throw new WispBackendError("configuration_required", "Enter the OAuth client ID and secret.");
    const name = pluginCatalogName(pluginId);
    const generation = this.generation(pluginId);
    const controller = new AbortController();
    const receiver = new OAuthRedirectReceiver({
      openExternal:
        this.options.openExternal ??
        (async () => {
          throw new WispBackendError("unsupported", "This device cannot open a browser.");
        }),
    });
    const signIn: ActivePluginSignIn = { controller, receiver, cancelledByUser: false };
    // An abort ends the browser wait at once: a cancel, a removal, or shutdown.
    controller.signal.addEventListener("abort", () => receiver.cancel(), { once: true });
    this.activeSignIns.set(pluginId, signIn);
    try {
      this.publish();
      const browser = (await this.options.signInBrowser?.()) ?? { kind: "local" };
      receiver.setBrowser(browser, () => this.publish());
      controller.signal.throwIfAborted();
      const redirectUri = await receiver.ensureListening();
      const pkce = createPkce();
      await receiver.open(authorizationUrl(oauth, client, redirectUri, pkce));
      const params = await receiver.wait();
      const failure = params.get("error");
      if (failure) {
        throw new WispBackendError(
          "configuration_required",
          failure === "access_denied"
            ? `${name} was not allowed. Connect again and allow access.`
            : `${name} could not sign in. Check the OAuth client and try again.`,
        );
      }
      const code = params.get("code");
      if (!code) throw new WispBackendError("configuration_required", "The sign-in returned no authorization code.");
      const tokens = await exchangeCode(
        this.fetch,
        oauth,
        client,
        { code, redirectUri, verifier: pkce.verifier },
        controller.signal,
      );
      const account = await oauth.account?.(tokens.access, this.fetch, controller.signal).catch(() => undefined);
      await this.enqueue(async () => {
        if (controller.signal.aborted || this.generation(pluginId) !== generation)
          throw new WispBackendError("aborted", "The sign-in was cancelled.");
        const current = await this.readOAuth(pluginId);
        // Another client or account may reach other data: revoke grants before storing it.
        const sameIdentity =
          current !== undefined &&
          current.clientId === client.clientId &&
          account !== undefined &&
          current.account === account;
        const next = sameIdentity ? structuredClone(this.state) : this.withoutPluginAccess(pluginId);
        next.enabled[pluginId] = true;
        await this.commit(next);
        if (!sameIdentity) this.cancelPlugin(pluginId);
        const credential: PluginOAuthCredential = {
          type: "oauth",
          ...tokens,
          ...client,
          ...(account ? { account } : {}),
        };
        // Stored as an OAuth credential; its client and account ride along as extra fields.
        await this.credentials.modify(pluginId, async () => ({ ...credential }));
      });
    } catch (error) {
      if (signIn.cancelledByUser) throw new WispBackendError("aborted", "The sign-in was cancelled.");
      if (error instanceof WispBackendError) throw error;
      throw safePluginError(error, controller.signal);
    } finally {
      this.activeSignIns.delete(pluginId);
      receiver.dispose();
      this.publish();
    }
    return this.getView();
  }

  /** Cancels a waiting sign-in; never waits on the mutation queue. */
  async cancelSignIn(value: unknown): Promise<PluginSettingsView> {
    const { pluginId } = parsePluginRequest(value);
    const signIn = this.activeSignIns.get(pluginId);
    if (!signIn) throw new WispBackendError("not_found", "No sign-in is in progress for this plugin.");
    signIn.cancelledByUser = true;
    signIn.controller.abort();
    return this.getView();
  }

  /** Completes a waiting sign-in with the address its browser was redirected to. */
  async finishSignIn(value: unknown): Promise<PluginSettingsView> {
    const { pluginId, redirectUrl } = parseFinishPluginSignIn(value);
    const signIn = this.activeSignIns.get(pluginId);
    if (!signIn) throw new WispBackendError("not_found", "No sign-in is in progress for this plugin.");
    signIn.receiver.finishWithRedirect(redirectUrl);
    return this.getView();
  }

  async testConnection(value: unknown): Promise<PluginConnectionResult> {
    const request = parseTestPluginConnection(value);
    this.assertLive();
    const controller = new AbortController();
    this.running.set(controller, { pluginId: request.pluginId });
    try {
      if (request.apiKey && this.adapter(request.pluginId).oauth)
        throw new WispBackendError("invalid_request", "This plugin signs in through the browser.");
      const connection = request.apiKey
        ? { credential: request.apiKey, ...(request.endpoint ? { endpoint: request.endpoint } : {}) }
        : await this.connectionFor(request.pluginId);
      if (!connection)
        throw new WispBackendError(
          "configuration_required",
          this.adapter(request.pluginId).oauth
            ? "Connect this plugin to test it."
            : "Add an API key to test this plugin.",
        );
      controller.signal.throwIfAborted();
      return {
        message: await this.adapter(request.pluginId).testConnection(
          connection.credential,
          controller.signal,
          ...endpointArgument(connection),
        ),
      };
    } catch (error) {
      throw safePluginError(error, controller.signal);
    } finally {
      this.running.delete(controller);
    }
  }

  getAccess(value: unknown): WispPluginAccessView {
    const { conversationId } = parsePluginConversation(value);
    const sessionId = this.options.resolveWisp(conversationId);
    const webProviders: WispWebProviders = {
      search: this.webProvider(sessionId, "search"),
      read: this.webProvider(sessionId, "read") as PluginId | null,
    };
    return {
      conversationId,
      revision: this.accessRevision(sessionId),
      grants: PLUGIN_IDS.map((pluginId): PluginGrant => {
        const access = this.access(sessionId, pluginId);
        const allowed = this.alwaysAllowed(sessionId, pluginId);
        return {
          pluginId,
          access,
          ...(allowed === "all" ? { alwaysAllowAll: true } : {}),
          ...(Array.isArray(allowed) && allowed.length ? { alwaysAllowedTools: [...allowed].sort() } : {}),
        };
      }),
      webProviders,
    };
  }

  saveAccess(value: unknown): Promise<WispPluginAccessView> {
    const request = parseSaveWispPluginAccess(value);
    return this.enqueue(async () => {
      const sessionId = this.options.resolveWisp(request.conversationId);
      this.assertAccessRevision(request.conversationId, sessionId, request.revision);
      const grants: AccessMap = Object.fromEntries(request.grants.map(({ pluginId, access }) => [pluginId, access]));
      const increases = request.grants.filter(
        ({ pluginId, access }) => accessRank(access) > accessRank(this.access(sessionId, pluginId)),
      );
      if (increases.length) {
        const configured = await this.readyPlugins();
        if (increases.some(({ pluginId }) => !this.state.enabled[pluginId] || !configured.has(pluginId)))
          throw new WispBackendError(
            "configuration_required",
            "Configure and enable the plugin before granting access.",
          );
      }
      this.assertAccessRevision(request.conversationId, sessionId, request.revision);
      const changedPlugins = PLUGIN_IDS.filter(
        (pluginId) => this.access(sessionId, pluginId) !== (grants[pluginId] ?? "none"),
      );
      const next = structuredClone(this.state);
      Object.defineProperty(next.grants, sessionId, {
        value: grants,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      if (request.webProviders) {
        // A provider replaced for a capability stops its in-flight calls, like a revoked grant.
        for (const { id } of WEB_CAPABILITIES) {
          const previous = this.webProvider(sessionId, id);
          if (previous && previous !== CLAUDE_WEB_SEARCH && previous !== request.webProviders[id]) {
            changedPlugins.push(previous);
          }
        }
        Object.defineProperty(next.webProviders, sessionId, {
          value: request.webProviders,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else delete next.webProviders[sessionId];
      // A saved form can turn "all" on or off, but can only remove listed tools; adding one takes an approval card.
      const alwaysAllowed: AlwaysAllowedMap = {};
      for (const { pluginId, alwaysAllowAll, alwaysAllowedTools } of request.grants) {
        const current = this.alwaysAllowed(sessionId, pluginId);
        if (alwaysAllowAll) alwaysAllowed[pluginId] = "all";
        else if (Array.isArray(current))
          alwaysAllowed[pluginId] = alwaysAllowedTools
            ? current.filter((name) => alwaysAllowedTools.includes(name))
            : current;
      }
      setOwn(next.alwaysAllowed, sessionId, alwaysAllowed);
      next.alwaysAllowed = prunedAlwaysAllowed(next);
      await this.commit(next);
      for (const [controller, running] of this.running)
        if (running.sessionId === sessionId && changedPlugins.includes(running.pluginId)) controller.abort();
      return this.getAccess({ conversationId: request.conversationId });
    });
  }

  /** The bundled tools, run for the Wisp and with approval cards in the conversation `scope` names. */
  getTools(scope: AgentScope): ToolDefinition[] {
    const { wispId } = scope;
    const sessionId = this.options.resolveWisp(wispId);
    const bindings = new Map<string, PluginToolBinding>();
    for (const adapter of this.adapters) {
      for (const tool of adapter.tools) {
        if (bindings.has(tool.name)) {
          if (!isSharedWebTool(tool.name)) throw new Error(`Plugin tool name collision: ${tool.name}`);
          continue;
        }
        bindings.set(tool.name, { pluginId: adapter.id, tool });
      }
    }
    return [...bindings.values()].map(
      ({ pluginId, tool }): ToolDefinition => ({
        name: tool.name,
        label: tool.label,
        description: tool.description,
        parameters: tool.parameters,
        execute: async (toolCallId, params, signal) => {
          let binding = { pluginId, tool };
          if (isSharedWebTool(tool.name)) {
            signal?.throwIfAborted();
            this.assertLive();
            if (this.options.resolveWisp(wispId) !== sessionId)
              throw new WispBackendError("tool_blocked", "This Wisp no longer has access to the plugin.");
            const active = (await this.getActiveBindings(wispId)).find(
              ({ tool: candidate }) => candidate.name === tool.name,
            );
            signal?.throwIfAborted();
            if (!active) throw new WispBackendError("tool_blocked", "No connected web plugin is granted to this Wisp.");
            binding = active;
          }
          return {
            content: [
              {
                type: "text",
                text: await this.execute(scope, sessionId, binding.pluginId, binding.tool, toolCallId, params, signal),
              },
            ],
            details: {},
          };
        },
      }),
    );
  }

  /** Snapshot adapter: bundled definitions are static; only the active set varies. */
  async getSnapshot(scope: AgentScope): Promise<IntegrationToolSnapshot> {
    this.assertLive();
    const definitions = this.getTools(scope);
    const bindings = await this.getActiveBindings(scope.wispId);
    const activeNames = [...new Set(bindings.map(({ tool }) => tool.name))];
    return {
      definitions,
      metadata: definitions.flatMap(({ name }) => {
        const catalogMetadata = getToolMetadata(name);
        const pluginName = PLUGIN_CATALOG.find(({ id }) => id === catalogMetadata?.pluginId)?.name;
        return catalogMetadata?.pluginId || catalogMetadata?.pluginIds
          ? [
              {
                name,
                label: catalogMetadata.label,
                activityLabel: catalogMetadata.activityLabel,
                category: catalogMetadata.category,
                // Shared web tools have several providers and stay declared, so they have no group.
                ...(pluginName ? { group: pluginName } : {}),
              },
            ]
          : [];
      }),
      activeNames,
      // Choosing Claude Code's search changes what a Claude Code session offers, so it rebuilds.
      revision: snapshotRevision([
        ...bindings.map(({ pluginId, tool }) => `${pluginId}:${tool.name}`),
        ...(this.searchesWithClaude(scope.wispId) ? [`${CLAUDE_WEB_SEARCH}:web_search`] : []),
      ]),
    };
  }

  async getActiveToolNames(wispId: string): Promise<string[]> {
    return [...new Set((await this.getActiveBindings(wispId)).map(({ tool }) => tool.name))];
  }

  private async getActiveBindings(wispId: string): Promise<PluginToolBinding[]> {
    this.assertLive();
    const sessionId = this.options.resolveWisp(wispId);
    if (
      !this.adapters.some((adapter) => this.state.enabled[adapter.id] && this.access(sessionId, adapter.id) !== "none")
    )
      return [];
    let configured: Set<string>;
    try {
      configured = await this.readyPlugins();
    } catch {
      // Optional integrations must not prevent the Wisp's built-in tools from starting.
      configured = new Set();
    }
    this.assertLive();
    if (this.options.resolveWisp(wispId) !== sessionId) return [];
    const usable = (pluginId: PluginId) =>
      this.state.enabled[pluginId] && configured.has(pluginId) && this.access(sessionId, pluginId) !== "none";
    // Each shared web tool is backed by exactly one provider: the Wisp's choice, or the
    // first usable granted provider in catalog order for settings saved before choices existed.
    const webTools = new Map<string, PluginId>();
    const explicit = this.explicitWebProviders(sessionId);
    for (const { id, toolName } of WEB_CAPABILITIES) {
      const provider = explicit
        ? explicit[id]
        : this.adapters.find((adapter) => usable(adapter.id) && adapter.tools.some(({ name }) => name === toolName))
            ?.id;
      if (provider && provider !== CLAUDE_WEB_SEARCH && usable(provider)) webTools.set(toolName, provider);
    }
    return this.adapters.flatMap((adapter) => {
      if (!usable(adapter.id)) return [];
      const access = this.access(sessionId, adapter.id);
      return adapter.tools
        .filter((tool) => access === "write" || (access === "read" && tool.access === "read"))
        .filter((tool) => !isSharedWebTool(tool.name) || webTools.get(tool.name) === adapter.id)
        .map((tool) => ({ pluginId: adapter.id, tool }));
    });
  }

  /** The saved keys and tokens of every connection, which the runtime events log masks. */
  secretValues(): Promise<string[]> {
    return this.credentials.secretValues();
  }

  /**
   * Polling triggers offered by plugins that are enabled, configured, and
   * granted (`read` or `write`) to this Wisp.
   */
  async listAvailableTriggers(wispId: string): Promise<AvailablePluginTrigger[]> {
    const sessionId = this.options.resolveWisp(wispId);
    const configured = await this.readyPlugins();
    return this.adapters.flatMap((adapter) => {
      if (!adapter.triggers?.length) return [];
      if (!this.state.enabled[adapter.id] || !configured.has(adapter.id)) return [];
      if (this.access(sessionId, adapter.id) === "none") return [];
      const pluginName = pluginCatalogName(adapter.id);
      return adapter.triggers.map((trigger) => ({
        id: trigger.id,
        pluginId: adapter.id,
        pluginName,
        label: trigger.label,
        description: trigger.description,
        defaultIntervalMs: trigger.defaultIntervalMs,
        minIntervalMs: trigger.minIntervalMs,
        parameters: trigger.parameters,
      }));
    });
  }

  /**
   * Validates a trigger specification and its config for a Wisp, returning the
   * normalized config, secret-free summary, and plugin/trigger display metadata.
   */
  async validateTriggerForWisp(
    wispId: string,
    pluginId: PluginId,
    triggerId: string,
    rawConfig: unknown,
  ): Promise<{
    spec: PluginTriggerSpec;
    pluginName: string;
    config: Record<string, unknown>;
    configSummary: string;
  }> {
    const sessionId = this.options.resolveWisp(wispId);
    const spec = this.findTriggerSpec(pluginId, triggerId);
    if (!spec) {
      throw new WispBackendError("invalid_request", `Unknown trigger ${JSON.stringify(triggerId)} for ${pluginId}.`);
    }
    const configured = await this.readyPlugins();
    if (!this.state.enabled[pluginId] || !configured.has(pluginId)) {
      throw new WispBackendError(
        "configuration_required",
        `${pluginCatalogName(pluginId)} must be configured and enabled before creating a trigger.`,
      );
    }
    if (this.access(sessionId, pluginId) === "none") {
      throw new WispBackendError("tool_blocked", `This Wisp does not have access to ${pluginCatalogName(pluginId)}.`);
    }
    const config = spec.parseConfig(rawConfig ?? {});
    const configSummary = spec.summarizeConfig(config);
    return { spec, pluginName: pluginCatalogName(pluginId), config, configSummary };
  }

  /**
   * Executes one deterministic poll for a trigger inside the plugin credential
   * boundary. Credentials never leave `PluginService`, and OAuth tokens refresh
   * automatically through `connectionFor`.
   */
  async pollTrigger(request: {
    wispId: string;
    pluginId: PluginId;
    triggerId: string;
    config: Record<string, unknown>;
    cursor?: string;
    isBootstrap: boolean;
    signal?: AbortSignal;
  }): Promise<PluginPollResult> {
    this.assertLive();
    const spec = this.findTriggerSpec(request.pluginId, request.triggerId);
    if (!spec) {
      throw new TriggerPollAccessError(
        "plugin_unavailable",
        `The trigger "${request.triggerId}" is no longer available.`,
      );
    }
    const sessionId = this.options.resolveWisp(request.wispId);
    this.assertTriggerAccess(request.wispId, sessionId, request.pluginId);
    const controller = new AbortController();
    const combinedSignal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;
    this.running.set(controller, { pluginId: request.pluginId, sessionId });
    try {
      combinedSignal.throwIfAborted();
      let connection: PluginConnection | undefined;
      try {
        connection = await this.connectionFor(request.pluginId);
      } catch (error) {
        if (error instanceof PluginSignInRequiredError) {
          throw new TriggerPollAccessError(
            "plugin_unavailable",
            `${pluginCatalogName(request.pluginId)} sign-in expired. Reconnect it in Settings → Plugins.`,
          );
        }
        throw error;
      }
      combinedSignal.throwIfAborted();
      this.assertTriggerAccess(request.wispId, sessionId, request.pluginId);
      if (!connection) {
        throw new TriggerPollAccessError(
          "plugin_unavailable",
          `${pluginCatalogName(request.pluginId)} is not connected.`,
        );
      }
      const result = await spec.poll({
        credential: connection.credential,
        ...(connection.endpoint ? { endpoint: connection.endpoint } : {}),
        config: structuredClone(request.config),
        ...(request.cursor !== undefined ? { cursor: request.cursor } : {}),
        isBootstrap: request.isBootstrap,
        signal: combinedSignal,
      });
      combinedSignal.throwIfAborted();
      return sanitizePollResult(result);
    } catch (error) {
      if (error instanceof TriggerPollAccessError) throw error;
      throw safePluginError(error, combinedSignal);
    } finally {
      this.running.delete(controller);
    }
  }

  private findTriggerSpec(pluginId: PluginId, triggerId: string): PluginTriggerSpec | undefined {
    return this.adapters
      .find((adapter) => adapter.id === pluginId)
      ?.triggers?.find((trigger) => trigger.id === triggerId);
  }

  private assertTriggerAccess(wispId: string, sessionId: string, pluginId: PluginId): void {
    if (this.options.resolveWisp(wispId) !== sessionId) {
      throw new TriggerPollAccessError("access_revoked", "This Wisp no longer exists.");
    }
    if (!this.state.enabled[pluginId]) {
      throw new TriggerPollAccessError("plugin_unavailable", `${pluginCatalogName(pluginId)} is disabled.`);
    }
    if (this.access(sessionId, pluginId) === "none") {
      throw new TriggerPollAccessError(
        "access_revoked",
        `This Wisp no longer has access to ${pluginCatalogName(pluginId)}.`,
      );
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const controller of this.running.keys()) controller.abort();
    for (const signIn of this.activeSignIns.values()) signIn.controller.abort();
  }

  private async execute(
    scope: AgentScope,
    sessionId: string,
    pluginId: PluginId,
    tool: PluginToolSpec,
    toolCallId: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<string> {
    this.assertLive();
    const controller = new AbortController();
    const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    this.running.set(controller, { pluginId, sessionId });
    let dispatched = false;
    try {
      combinedSignal.throwIfAborted();
      this.assertAccess(scope.wispId, sessionId, pluginId, tool.access);
      const params = structuredClone(input);
      if (tool.access === "write") {
        const allowed = this.alwaysAllowed(sessionId, pluginId);
        await this.options.authorizationBroker.authorize(
          {
            conversationId: scope.conversationId,
            wispId: scope.wispId,
            toolCallId,
            toolName: tool.name,
            category: "external_write",
            scope: { kind: "integration", value: PLUGIN_CATALOG.find(({ id }) => id === pluginId)!.name },
            summary: tool.summarize(params),
            alwaysAllowed: allowed === "all" || (Array.isArray(allowed) && allowed.includes(tool.name)),
            rememberApproval: () => this.alwaysAllow(scope.wispId, sessionId, pluginId, tool.name),
            rememberIntegration: () => this.alwaysAllow(scope.wispId, sessionId, pluginId, "all"),
          },
          combinedSignal,
        );
      }
      const connection = await this.connectionFor(pluginId);
      combinedSignal.throwIfAborted();
      this.assertAccess(scope.wispId, sessionId, pluginId, tool.access);
      if (!connection) throw new WispBackendError("configuration_required", "This plugin is not connected.");
      dispatched = true;
      const result = await tool.execute(connection.credential, params, combinedSignal, ...endpointArgument(connection));
      combinedSignal.throwIfAborted();
      return Buffer.byteLength(result) <= 64_000
        ? result
        : `${Buffer.from(result).subarray(0, 63_900).toString("utf8")}\n[Result truncated]`;
    } catch (error) {
      if (!(error instanceof WispBackendError) && dispatched && tool.access === "write" && combinedSignal.aborted) {
        throw new WispBackendError(
          "aborted",
          `The plugin action was interrupted. Check ${pluginCatalogName(pluginId)} before repeating it; the change may already have been applied.`,
        );
      }
      throw safePluginError(error, combinedSignal);
    } finally {
      this.running.delete(controller);
    }
  }

  private assertAccess(wispId: string, sessionId: string, pluginId: PluginId, required: "read" | "write"): void {
    if (this.options.resolveWisp(wispId) !== sessionId)
      throw new WispBackendError("tool_blocked", "This Wisp no longer has access to the plugin.");
    const access = this.access(sessionId, pluginId);
    if (!this.state.enabled[pluginId] || access === "none" || (required === "write" && access !== "write"))
      throw new WispBackendError("tool_blocked", "This Wisp does not have access to this plugin action.");
  }

  private access(sessionId: string, pluginId: PluginId): PluginAccess {
    return Object.hasOwn(this.state.grants, sessionId) ? (this.state.grants[sessionId]?.[pluginId] ?? "none") : "none";
  }

  private alwaysAllowed(sessionId: string, pluginId: PluginId): AlwaysAllowed | undefined {
    return Object.hasOwn(this.state.alwaysAllowed, sessionId)
      ? this.state.alwaysAllowed[sessionId]?.[pluginId]
      : undefined;
  }

  /** Lets this Wisp run one write tool, or all of them, without asking; refused once write access is gone. */
  private alwaysAllow(wispId: string, sessionId: string, pluginId: PluginId, tool: string): Promise<void> {
    return this.enqueue(async () => {
      this.assertAccess(wispId, sessionId, pluginId, "write");
      const current = this.alwaysAllowed(sessionId, pluginId);
      if (current === "all") return;
      const next = structuredClone(this.state);
      const entries = { ...(next.alwaysAllowed[sessionId] ?? {}) };
      entries[pluginId] = tool === "all" ? "all" : [...new Set([...(current ?? []), tool])];
      setOwn(next.alwaysAllowed, sessionId, entries);
      await this.commit(next);
    });
  }

  /**
   * Whether the Wisp searches with Claude Code's own web search,
   * which its Claude Code sessions offer in place of a plugin's web_search.
   */
  searchesWithClaude(wispId: string): boolean {
    return this.explicitWebProviders(this.options.resolveWisp(wispId))?.search === CLAUDE_WEB_SEARCH;
  }

  private explicitWebProviders(sessionId: string): WispWebProviders | undefined {
    return Object.hasOwn(this.state.webProviders, sessionId) ? this.state.webProviders[sessionId] : undefined;
  }

  /** Provider shown for a capability; legacy sessions report the first granted provider in catalog order. */
  private webProvider(sessionId: string, capability: WebCapability): WispWebProvider | null {
    const explicit = this.explicitWebProviders(sessionId);
    if (explicit) return explicit[capability];
    const granted = PLUGIN_CATALOG.filter(
      ({ id, capabilities }) => capabilities.includes(capability) && this.access(sessionId, id) !== "none",
    );
    return (granted.find(({ id }) => this.state.enabled[id]) ?? granted[0])?.id ?? null;
  }

  private accessRevision(sessionId: string): string {
    return createHash("sha256")
      .update(JSON.stringify([this.state.revision, sessionId]))
      .digest("hex");
  }

  private assertAccessRevision(conversationId: string, sessionId: string, revision: string): void {
    if (this.options.resolveWisp(conversationId) !== sessionId || revision !== this.accessRevision(sessionId))
      throw new WispBackendError("invalid_request", "Plugin access has changed. Reload access settings before saving.");
  }

  /**
   * The API key, or a current access token for a plugin that signs in,
   * renewed shortly before it expires. A refused renewal marks the plugin as
   * needing sign-in and turns its tools off until the user signs in again.
   */
  private async connectionFor(pluginId: PluginId): Promise<PluginConnection | undefined> {
    const credential = await this.credentials.read(pluginId);
    if (!credential) return undefined;
    if (credential.type === "api_key") {
      const { key, endpoint } = credential as PluginApiKeyCredential;
      // A plugin that connects to an instance cannot run without its address.
      if (!key || (pluginCatalogEntry(pluginId).serverAddress && !endpoint)) return undefined;
      return { credential: key, ...(endpoint ? { endpoint } : {}) };
    }
    const access = await this.accessTokenFor(pluginId, credential);
    return access ? { credential: access } : undefined;
  }

  private async accessTokenFor(pluginId: PluginId, credential: { type: string }): Promise<string | undefined> {
    const oauth = this.adapters.find(({ id }) => id === pluginId)?.oauth;
    const signedIn = asOAuthCredential(credential);
    if (!oauth || !signedIn) return undefined;
    if (signedIn.signInRequired) throw new PluginSignInRequiredError(pluginCatalogName(pluginId));
    if (signedIn.expires - TOKEN_REFRESH_MARGIN_MS > Date.now()) return signedIn.access;
    let renewal = this.refreshing.get(pluginId);
    if (!renewal) {
      renewal = this.renew(pluginId, oauth, signedIn).finally(() => this.refreshing.delete(pluginId));
      this.refreshing.set(pluginId, renewal);
    }
    return renewal;
  }

  private async renew(pluginId: PluginId, oauth: PluginOAuthConfig, signedIn: PluginOAuthCredential): Promise<string> {
    const name = pluginCatalogName(pluginId);
    const client = {
      clientId: signedIn.clientId,
      ...(signedIn.clientSecret ? { clientSecret: signedIn.clientSecret } : {}),
    };
    // Not tied to the Wisp that asked: other calls wait on the same renewal.
    const sameSignIn = (current: PluginOAuthCredential | undefined) =>
      current?.refresh === signedIn.refresh && current.clientId === signedIn.clientId;
    try {
      const tokens = await refreshTokens(
        this.fetch,
        oauth,
        client,
        signedIn.refresh,
        name,
        AbortSignal.timeout(30_000),
      );
      await this.credentials.modify(pluginId, async (current) => {
        const stored = current ? asOAuthCredential(current) : undefined;
        // A newer sign-in or a removal while renewing wins.
        return stored && sameSignIn(stored) ? { ...stored, ...tokens } : undefined;
      });
      return tokens.access;
    } catch (error) {
      if (error instanceof PluginSignInRequiredError) {
        await this.credentials
          .modify(pluginId, async (current) => {
            const stored = current ? asOAuthCredential(current) : undefined;
            return stored && sameSignIn(stored) ? { ...stored, signInRequired: true } : undefined;
          })
          .catch(() => undefined);
        this.publish();
      }
      throw error;
    }
  }

  private async readOAuth(pluginId: PluginId): Promise<PluginOAuthCredential | undefined> {
    const credential = await this.credentials.read(pluginId);
    return credential ? asOAuthCredential(credential) : undefined;
  }

  /** Plugins whose credential works: an API key, or a sign-in that does not need renewing by the user. */
  private async readyPlugins(): Promise<Set<string>> {
    const ready = new Set<string>();
    for (const { providerId, type } of await this.credentials.list()) {
      if (type !== "oauth") {
        ready.add(providerId);
        continue;
      }
      const signedIn = await this.readOAuth(providerId as PluginId);
      if (signedIn && !signedIn.signInRequired) ready.add(providerId);
    }
    return ready;
  }

  private generation(pluginId: PluginId): number {
    return this.generations.get(pluginId) ?? 0;
  }

  private get fetch(): typeof fetch {
    return this.options.fetch ?? globalThis.fetch;
  }

  private publish(): void {
    if (!this.options.onSettingsChanged) return;
    void this.getView()
      .then((view) => this.options.onSettingsChanged?.(view))
      .catch(() => undefined);
  }

  private async publishAndView(): Promise<PluginSettingsView> {
    const view = await this.getView();
    this.options.onSettingsChanged?.(view);
    return view;
  }

  private adapter(pluginId: PluginId): PluginAdapter {
    const adapter = this.adapters.find(({ id }) => id === parsePluginId(pluginId));
    if (!adapter) throw invalidPluginRequest();
    return adapter;
  }

  private withoutPluginAccess(pluginId: PluginId): PluginState {
    const next = structuredClone(this.state);
    next.enabled[pluginId] = false;
    for (const grants of Object.values(next.grants)) delete grants[pluginId];
    for (const allowed of Object.values(next.alwaysAllowed)) delete allowed[pluginId];
    for (const providers of Object.values(next.webProviders))
      for (const { id } of WEB_CAPABILITIES) if (providers[id] === pluginId) providers[id] = null;
    for (const { id } of WEB_CAPABILITIES) if (next.defaultProviders[id] === pluginId) delete next.defaultProviders[id];
    return next;
  }

  private cancelPlugin(pluginId: PluginId): void {
    for (const [controller, running] of this.running) if (running.pluginId === pluginId) controller.abort();
  }

  private async commit(next: PluginState): Promise<void> {
    const committed = { ...next, revision: randomUUID() };
    const json = JSON.stringify(committed);
    if (Buffer.byteLength(json) > 2_000_000) throw invalidPluginRequest();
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
    if (this.disposed) throw new WispBackendError("disposed", "The plugin service has stopped.");
  }
}

/** Sets an own property, so a session ID can never reach the prototype. */
function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Keeps always-allowed actions only where the session still has write access to the plugin. */
function prunedAlwaysAllowed(state: PluginState): PluginState["alwaysAllowed"] {
  const pruned: PluginState["alwaysAllowed"] = {};
  for (const [sessionId, entries] of Object.entries(state.alwaysAllowed)) {
    const kept = Object.entries(entries).filter(
      ([pluginId, allowed]) =>
        Object.hasOwn(state.grants, sessionId) &&
        state.grants[sessionId]?.[pluginId as PluginId] === "write" &&
        (allowed === "all" || allowed.length > 0),
    );
    if (kept.length) setOwn(pruned, sessionId, Object.fromEntries(kept) as AlwaysAllowedMap);
  }
  return pruned;
}

/** The address argument, passed only to plugins that connect to a server. */
function endpointArgument({ endpoint }: PluginConnection): [] | [string] {
  return endpoint ? [endpoint] : [];
}

function pluginCatalogName(pluginId: PluginId): string {
  return PLUGIN_CATALOG.find(({ id }) => id === pluginId)?.name ?? pluginId;
}

/** The stored shape of a plugin sign-in; other OAuth shapes are not this service's. */
function asOAuthCredential(credential: { type: string }): PluginOAuthCredential | undefined {
  if (credential.type !== "oauth" || typeof (credential as { clientId?: unknown }).clientId !== "string")
    return undefined;
  return credential as PluginOAuthCredential;
}

function accessRank(access: PluginAccess): number {
  return access === "write" ? 2 : access === "read" ? 1 : 0;
}

function safePluginError(error: unknown, signal: AbortSignal): WispBackendError {
  if (error instanceof WispBackendError) return error;
  if (signal.aborted) return new WispBackendError("aborted", "The plugin action was cancelled.");
  return new WispBackendError("internal_error", "The plugin could not complete the request.", true);
}

/** Strips non-whitespace ASCII control characters from external event strings. */
function stripControlChars(value: string): string {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code !== 0x7f)) {
      result += value[index]!;
    }
  }
  return result;
}

function sanitizeEventPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, "utf8") <= MAX_TRIGGER_PAYLOAD_BYTES) {
    return JSON.parse(stripControlChars(serialized)) as Record<string, unknown>;
  }
  const truncated = stripControlChars(serialized).slice(0, MAX_TRIGGER_PAYLOAD_BYTES - 128);
  return { truncated: true, preview: truncated };
}

function sanitizePollResult(result: PluginPollResult): PluginPollResult {
  const cursor =
    result.cursor !== undefined && Buffer.byteLength(result.cursor, "utf8") <= MAX_TRIGGER_CURSOR_BYTES
      ? result.cursor
      : undefined;
  const events: PluginTriggerEvent[] = [];
  for (const event of result.events) {
    const dedupeKey = stripControlChars(event.dedupeKey).trim().slice(0, MAX_TRIGGER_DEDUPE_KEY_LENGTH);
    const title = stripControlChars(event.title)
      .replaceAll(/\s+/g, " ")
      .trim()
      .slice(0, MAX_TRIGGER_EVENT_TITLE_LENGTH);
    if (!dedupeKey || !title) continue;
    events.push({
      dedupeKey,
      title,
      ...(event.occurredAt ? { occurredAt: event.occurredAt } : {}),
      payload: sanitizeEventPayload(event.payload),
    });
  }
  return {
    events,
    ...(cursor !== undefined ? { cursor } : {}),
    ...(result.notModified ? { notModified: true } : {}),
  };
}
