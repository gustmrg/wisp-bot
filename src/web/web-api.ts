import { type CallSocket, createCallClient } from "../../client/call-link";
import type { StoredSession } from "../../client/remote-client";
import { RemoteSession } from "../../client/remote-session";
import { advance, connectSteps, createProgress, fail, failedAttempt } from "../../shared/connection-progress";
import type {
  ConnectionEventMessage,
  ConnectionOperationRequest,
  ConnectionProgress,
  ConnectionRetry,
  ConnectionsView,
  ConnectionStatus,
} from "../../shared/connections";
import type { BackendResult, WispApi } from "../../shared/contracts";
import { isRuntimeOperation, RUNTIME_OPERATIONS } from "../../shared/runtime-operations";
import type { CallUpdate } from "../../shared/voice-call";
import type { AttachWorkspaceFilesOptions, AttachWorkspaceFilesRequest } from "../../shared/workspace";

/** The browser app's single connection: the server that served it. */
export const WEB_CONNECTION_ID = "server";
const SESSION_KEY = "wisp.session";

export interface WebApiOptions {
  /** The server's origin, which is also this page's. */
  origin: string;
  /** Keeps which device this browser is; the session tokens themselves stay in HttpOnly cookies. */
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  deviceName: string;
  appVersion: string;
  /** A code from a pairing link (`#pair=`), used once this browser is named; ignored when already paired. */
  pairingCode?: string;
  fetch?: typeof fetch;
  /** Asks the person for files to attach; resolves empty when dismissed. Defaults to the browser's file picker. */
  pickFiles?: (signal?: AbortSignal) => Promise<ReadonlyArray<File>>;
  /** Calls back when the device wakes or changes network, so the connection checks it still works. */
  watchWake?: (onWake: () => void) => void;
}

type Listener<T> = (value: T) => void;

/**
 * `WispApi` for the browser app. Every Wisp operation goes to the server that
 * served the page, and its events arrive on one stream; actions that belong
 * to the desktop app (updates, launch at login, choosing servers) report that
 * they are unavailable.
 */
export function createWebWispApi(options: WebApiOptions): WispApi {
  const host = new URL(options.origin).host;
  const listeners = {
    agentEvent: new Set<Listener<unknown>>(),
    conversationChanged: new Set<Listener<unknown>>(),
    wispsChanged: new Set<Listener<unknown>>(),
    mcpSettingsChanged: new Set<Listener<unknown>>(),
    pluginSettingsChanged: new Set<Listener<unknown>>(),
    scheduledMessagesChanged: new Set<Listener<unknown>>(),
    messageQueueChanged: new Set<Listener<unknown>>(),
    jobsChanged: new Set<Listener<unknown>>(),
    triggersChanged: new Set<Listener<unknown>>(),
    whatsappChannelChanged: new Set<Listener<unknown>>(),
    connections: new Set<Listener<ConnectionsView>>(),
    connectionEvent: new Set<Listener<ConnectionEventMessage>>(),
    call: new Set<Listener<CallUpdate>>(),
  };
  let status: ConnectionStatus = { profileId: WEB_CONNECTION_ID, phase: "connecting", epoch: 0 };
  let linkCode: string | undefined;
  const loadSession = (): StoredSession | undefined => {
    try {
      const stored = options.storage.getItem(SESSION_KEY);
      return stored ? (JSON.parse(stored) as StoredSession) : undefined;
    } catch {
      return undefined;
    }
  };
  // The steps of the current attempt, and the attempts that failed, as the desktop app reports them.
  const steps = (): ConnectionProgress => createProgress("connect", connectSteps("url", Boolean(loadSession())));
  let progress: ConnectionProgress | undefined = steps();
  let retrying: ConnectionRetry | undefined;
  const view = (): ConnectionsView => ({
    activeId: WEB_CONNECTION_ID,
    profiles: [{ id: WEB_CONNECTION_ID, kind: "url", name: host, url: options.origin, paired: Boolean(loadSession()) }],
    status: {
      ...status,
      ...(progress ? { progress: structuredClone(progress) } : {}),
      ...(retrying ? { retry: structuredClone(retrying) } : {}),
    },
    secureStorageAvailable: true,
    canManage: false,
    deviceName: options.deviceName,
    ...(linkCode && status.phase === "pairing_required" ? { pairingLink: { deviceName: options.deviceName } } : {}),
  });
  const publish = (): void => {
    const current = view();
    for (const listener of listeners.connections) listener(current);
  };
  const session = new RemoteSession({
    serverName: host,
    deviceName: options.deviceName,
    cookies: true,
    openTransport: async () => ({
      baseUrl: options.origin,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      closed: new Promise(() => undefined),
      close: () => undefined,
    }),
    credentials: {
      load: loadSession,
      save: async (value) => {
        if (value) options.storage.setItem(SESSION_KEY, JSON.stringify(value));
        else options.storage.removeItem(SESSION_KEY);
      },
    },
    onStatus: (phase, message, failure) => {
      const now = Date.now();
      if (phase === "connected") {
        progress = undefined;
        retrying = undefined;
      } else if (phase === "connecting" || phase === "reconnecting" || phase === "error") {
        if (progress) progress = fail(progress, failure?.failure, { now });
        if (phase === "error") retrying = undefined;
        else if (status.phase === "connected") retrying = { since: now, attempt: 0, failures: [] };
        else if (message) retrying = failedAttempt(retrying, message, now);
      }
      // Only this device's own network can be at fault here: say what to check.
      const explained =
        message && failure?.failure === "unreachable"
          ? `${message} Check that this device is online and can reach ${host}, for example over your VPN or Tailscale.`
          : message;
      status = {
        profileId: WEB_CONNECTION_ID,
        phase,
        epoch: status.epoch,
        ...(explained ? { message: explained } : {}),
        ...(failure?.failure ? { failure: failure.failure } : {}),
        ...(failure?.details ? { details: failure.details } : {}),
      };
      publish();
    },
    onStage: (stage) => {
      if (stage === "transport") {
        // Each attempt starts its steps over.
        progress = steps();
        if (retrying) retrying = { ...retrying, nextAttemptAt: undefined };
        const first = progress.steps[0];
        if (first) progress = advance(progress, first.id);
      } else if (progress) {
        if (stage === "pair") progress = advance(progress, "pair", undefined, "server");
        else progress = advance(progress, stage === "server" ? "server" : "load");
      }
      publish();
    },
    onRetry: (_attempt, delayMs) => {
      const now = Date.now();
      retrying = {
        since: retrying?.since ?? now,
        attempt: retrying?.attempt ?? 0,
        failures: retrying?.failures ?? [],
        nextAttemptAt: now + delayMs,
      };
      publish();
    },
    onEvent: (type, payload) => {
      for (const listener of listeners[type]) listener(payload);
      const scoped: ConnectionEventMessage = { connectionId: WEB_CONNECTION_ID, type, payload };
      for (const listener of listeners.connectionEvent) listener(scoped);
    },
    onReset: () => {
      status = { ...status, epoch: status.epoch + 1 };
      publish();
    },
  });
  if (options.pairingCode && !loadSession()) linkCode = options.pairingCode;
  session.start(undefined, false);
  options.watchWake?.(() => session.check());

  const ok = <T>(value: T): BackendResult<T> => ({ ok: true, value });
  const desktopOnly = async (): Promise<BackendResult<never>> => ({
    ok: false,
    error: { code: "unsupported", message: "This is available in the Wisp desktop app.", retryable: false },
  });
  const subscribe =
    <T>(set: Set<Listener<T>>) =>
    (listener: Listener<T>): (() => void) => {
      set.add(listener);
      return () => {
        set.delete(listener);
      };
    };

  // The page opens the call itself: the server's origin is its own, so the browser sends the session cookie.
  const calls = createCallClient({
    target: (request) => session.callSocket(request),
    connect: (url) => new WebSocket(url) as CallSocket,
    onUpdate: (update) => {
      for (const listener of listeners.call) listener(update);
    },
  });

  const api: Record<string, unknown> = {
    startCall: calls.start,
    sendCallAudio: calls.sendAudio,
    sendCallMessage: calls.sendMessage,
    endCall: calls.end,
    subscribeToCall: subscribe(listeners.call),
    subscribeToAgentEvents: subscribe(listeners.agentEvent),
    subscribeToConversationChanges: subscribe(listeners.conversationChanged),
    subscribeToWisps: subscribe(listeners.wispsChanged),
    subscribeToMcpSettings: subscribe(listeners.mcpSettingsChanged),
    subscribeToPluginSettings: subscribe(listeners.pluginSettingsChanged),
    subscribeToScheduledMessages: subscribe(listeners.scheduledMessagesChanged),
    subscribeToMessageQueue: subscribe(listeners.messageQueueChanged),
    subscribeToJobs: subscribe(listeners.jobsChanged),
    subscribeToTriggers: subscribe(listeners.triggersChanged),
    subscribeToWhatsAppChannels: subscribe(listeners.whatsappChannelChanged),
    subscribeToConnections: subscribe(listeners.connections),
    subscribeToConnectionEvents: subscribe(listeners.connectionEvent),
    getLaunchAtLoginState: async () =>
      ok({ supported: false, enabled: false, reason: "Launch at login is part of the Wisp desktop app." }),
    setLaunchAtLogin: desktopOnly,
    getUpdateState: async () => ok({ phase: "up-to-date", currentVersion: options.appVersion }),
    checkForUpdates: desktopOnly,
    downloadUpdate: desktopOnly,
    installUpdate: desktopOnly,
    openReleasesPage: desktopOnly,
    subscribeToUpdateState: () => () => undefined,
    getConnections: async () => ok(view()),
    saveConnection: desktopOnly,
    testSshConnection: desktopOnly,
    // Removing the only connection signs this browser out.
    removeConnection: async () => {
      await session.signOut();
      return ok(view());
    },
    activateConnection: async (request: { pairingCode?: string; deviceName?: string }) => {
      // A link's code is tried once; if the server refuses it, the person enters one by hand.
      const code = request.pairingCode ?? linkCode;
      linkCode = undefined;
      session.start(code, true, request.deviceName);
      return ok(view());
    },
    installServer: desktopOnly,
    // Remote access exposes Wisps on a desktop computer; a server's devices are managed with wispctl.
    getRemoteAccess: desktopOnly,
    saveRemoteAccess: desktopOnly,
    pairRemoteDevice: desktopOnly,
    revokeRemoteDevice: desktopOnly,
    cancelServerInstall: desktopOnly,
    cancelConnection: desktopOnly,
    startFresh: desktopOnly,
    answerSshPrompt: desktopOnly,
    connectEnvironment: desktopOnly,
    invokeConnectionOperation: async (request: ConnectionOperationRequest) => {
      if (request?.connectionId !== WEB_CONNECTION_ID) {
        return {
          ok: false,
          error: { code: "not_found", message: "That connection no longer exists.", retryable: false },
        } as BackendResult<never>;
      }
      if (!isRuntimeOperation(request.operation)) {
        return {
          ok: false,
          error: { code: "invalid_request", message: "The requested operation is not allowed.", retryable: false },
        } as BackendResult<never>;
      }
      if (request.operation === "attachWorkspaceFiles") {
        return (api.attachWorkspaceFiles as (payload: unknown) => Promise<BackendResult<unknown>>)(request.payload);
      }
      return session.call(request.operation, request.payload);
    },
    retryConnection: async () => {
      session.start();
      return ok(view());
    },
  };
  for (const operation of RUNTIME_OPERATIONS) {
    api[operation] = (payload?: unknown) => session.call(operation, payload);
  }
  // The server has no screen here: the browser picks the files and sends them.
  const pickFiles = options.pickFiles ?? pickFilesWithInput;
  api.attachWorkspaceFiles = async (request: AttachWorkspaceFilesRequest, attach: AttachWorkspaceFilesOptions = {}) =>
    session.attachFiles(
      request.conversationId,
      request.files
        ? request.files.map(({ name, content }) => ({ name, content: new Blob([content]) }))
        : (await pickFiles(attach.signal)).map((file) => ({ name: file.name, content: file })),
      attach,
    );
  return api as unknown as WispApi;
}

/**
 * Opens the browser's file picker. It must run inside the click that asked
 * for it, before any `await`, or browsers refuse to show the picker. Some
 * mobile browsers never say the picker was dismissed, so `signal` also ends
 * the wait with no files.
 */
function pickFilesWithInput(signal?: AbortSignal): Promise<ReadonlyArray<File>> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.hidden = true;
    // Safari on iOS may not report the choice from an input outside the page.
    document.body.append(input);
    const finish = (files: ReadonlyArray<File>) => {
      input.remove();
      resolve(files);
    };
    input.addEventListener("change", () => finish([...(input.files ?? [])]), { once: true });
    input.addEventListener("cancel", () => finish([]), { once: true });
    signal?.addEventListener("abort", () => finish([]), { once: true });
    input.click();
  });
}

/**
 * Takes the pairing code from a link such as `https://server/#pair=ABCDE-FGHJK`
 * and removes it from the address and history, so it is not bookmarked, shared,
 * or reused. Browsers never send the fragment to the server.
 */
export function takePairingCode(
  location: Pick<Location, "hash" | "pathname" | "search">,
  history: Pick<History, "replaceState" | "state">,
): string | undefined {
  const fragment = new URLSearchParams(location.hash.replace(/^#/, ""));
  if (!fragment.has("pair")) return undefined;
  const code = fragment.get("pair")?.trim() ?? "";
  fragment.delete("pair");
  const rest = fragment.toString();
  history.replaceState(history.state, "", `${location.pathname}${location.search}${rest ? `#${rest}` : ""}`);
  return /^[A-Za-z0-9-]{1,64}$/.test(code) ? code : undefined;
}

/** A readable name for this browser, shown in `wispctl devices`. */
export function browserDeviceName(userAgent: string): string {
  const browser = /Edg\//.test(userAgent)
    ? "Edge"
    : /Firefox\//.test(userAgent)
      ? "Firefox"
      : /Chrome\//.test(userAgent)
        ? "Chrome"
        : /Safari\//.test(userAgent)
          ? "Safari"
          : "Browser";
  const device = /iPhone/.test(userAgent)
    ? "iPhone"
    : /iPad/.test(userAgent)
      ? "iPad"
      : /Android/.test(userAgent)
        ? "Android"
        : /Mac OS X/.test(userAgent)
          ? "Mac"
          : /Windows/.test(userAgent)
            ? "Windows"
            : /Linux/.test(userAgent)
              ? "Linux"
              : "a device";
  return `${browser} on ${device}`;
}
