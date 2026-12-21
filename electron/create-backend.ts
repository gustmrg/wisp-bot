import type { IpcMainEvent, IpcMainInvokeEvent } from "electron";
import WebSocket from "ws";

import { WISP_IPC_CHANNELS } from "../shared/contracts.js";
import { WispBackendError } from "../backend/backend-error.js";
import type { EncryptionService } from "../backend/encrypted-credential-store.js";
import {
  registerAuthorizedHandlers,
  registerGuardedHandlers,
  type HandlerEvent,
  type HandlerRouter,
} from "../backend/handlers/guarded-handlers.js";
import { RUNTIME_OPERATIONS } from "../backend/handlers/register-runtime-handlers.js";
import type { StructuredLogger } from "../backend/structured-logger.js";
import { type CallSocket, createCallClient } from "../client/call-link.js";
import type { RemoteTransport } from "../client/remote-session.js";
import type { SshConnectionProfile } from "../shared/connections.js";
import type { ConversationStateView } from "../shared/conversations.js";
import type { HostRequest, HostResponse } from "../shared/remote-protocol.js";
import { isCallAudio, parseCallClientMessage, parseStartCallRequest } from "../shared/voice-call.js";
import type { LaunchAtLoginService } from "./backend/launch-at-login-service.js";
import type { UpdateService } from "./backend/update-service.js";
import { ConnectionManager } from "./connections/connection-manager.js";
import { ConnectionStore, parseRemoteProfile } from "./connections/connection-store.js";
import type { SshAskpass } from "./connections/ssh-askpass.js";
import type { SshInteraction } from "./connections/ssh-auth.js";
import {
  installRemoteServer,
  manualInstallCommand,
  readServerUpdate,
  type InstallOutcome,
  type InstallStep,
} from "./connections/ssh-install.js";
import type { ServerArchiveHashes } from "../shared/server-package.js";
import type { ServerUpdateRecord } from "../shared/server-update.js";
import { testSshConnection } from "./connections/ssh-test.js";
import { openSshTunnel } from "./connections/ssh-tunnel.js";
import { registerLaunchAtLoginHandlers } from "./ipc/register-launch-at-login-handlers.js";
import {
  registerSystemNotificationHandlers,
  type SystemNotificationHandlers,
} from "./ipc/register-system-notification-handlers.js";
import { registerUpdateHandlers } from "./ipc/register-update-handlers.js";
import type { LocalServer } from "./local-server/local-server.js";
import { OAuthRedirectRelay } from "./oauth-redirect-relay.js";
import { RemoteAccessService } from "./local-server/remote-access.js";
import { locateTailscale, Tailscale } from "./local-server/tailscale.js";

/** What the local server may ask the app to do on this computer's screen. */
export interface HostActions {
  openExternal: (url: string) => Promise<void>;
  /** Opens a folder of the local server in the system file manager. */
  openPath: (directory: string) => Promise<void>;
  /** Shows a native multi-file picker; resolves with absolute paths, empty when dismissed. */
  selectFiles: () => Promise<ReadonlyArray<string>>;
  /** Shows a native folder picker; resolves with the absolute path, or null when dismissed. */
  selectDirectory?: () => Promise<string | null>;
}

/** Renderer messages that expect no reply: `ipcMain.on` rather than `ipcMain.handle`. */
export interface MessageRouter {
  on(channel: string, listener: (event: IpcMainEvent, payload: unknown) => void): void;
  removeListener(channel: string, listener: (event: IpcMainEvent, payload: unknown) => void): void;
}

/** Electron-specific capabilities, injected so the desktop backend can be composed and tested without Electron. */
export interface BackendHost {
  ipcMain: HandlerRouter & MessageRouter;
  authorizeSender: (event: IpcMainInvokeEvent | IpcMainEvent) => boolean;
  /** Sends a push channel payload to every open renderer window. */
  broadcast: (channel: string, payload: unknown) => void;
  openReleasesPage: () => Promise<void>;
  hostActions: HostActions;
  /** The Wisp server on this computer. */
  localServer: LocalServer;
  /** Whether the local server can serve the browser app to other devices, for remote access. */
  webAppAvailable?: boolean;
  /** Checks that a remote access address reaches this computer; tests substitute a fake. */
  fetch?: typeof fetch;
  /** Sets up Tailscale Serve for remote access; tests substitute a fake, never the real CLI. */
  tailscale?: Pick<Tailscale, "detect" | "serve" | "unserve">;
  /** Encrypts pairing credentials; the system keychain in the app. */
  encryption: EncryptionService;
  logger: StructuredLogger;
  updateService: UpdateService;
  launchAtLoginService: LaunchAtLoginService;
  /** Where connection profiles and encrypted pairing credentials are kept. */
  connectionsDirectory: string;
  /** How this computer introduces itself when pairing with a server. */
  deviceName: string;
  /** The version of this app; the server it installs on another machine is the same version. */
  appVersion: string;
  /** The hashes of this version's server archives; without them, servers cannot be installed. */
  serverArchives?: ServerArchiveHashes;
  /**
   * Starts the helper that lets OpenSSH ask the person for a password, a key
   * passphrase, or to trust a host key. Without one, SSH runs in BatchMode.
   */
  startSshAskpass?: () => Promise<SshAskpass | undefined>;
  /** Calls back when this computer wakes or changes network, until the returned function is called. */
  watchWake?: (onWake: () => void) => () => void;
  /** Installs the server over SSH, naming the run `updateId` on the server; tests substitute a fake. */
  installServer?: (
    profile: SshConnectionProfile,
    onProgress: (message: string, step: InstallStep) => void,
    signal: AbortSignal,
    interaction: SshInteraction | undefined,
    updateId: string,
  ) => Promise<InstallOutcome>;
  /** Reads how a setup run ended on a server over SSH; tests substitute a fake. */
  readServerUpdate?: (
    profile: SshConnectionProfile,
    updateId: string,
    interaction: SshInteraction | undefined,
  ) => Promise<ServerUpdateRecord | undefined>;
  testSshConnection?: typeof testSshConnection;
  /** Native notifications and the badge, configured by the renderer. */
  systemNotifications?: SystemNotificationHandlers;
  /** Opens an SSH tunnel to a server; tests substitute a fake. */
  openSshTunnel?: (
    profile: SshConnectionProfile,
    signal: AbortSignal,
    interaction: SshInteraction | undefined,
    onServerPort: (port: number) => Promise<void>,
  ) => Promise<RemoteTransport>;
}

export interface Backend {
  /** Removes IPC handlers, disconnects, and stops the local server after its Wisps settle. */
  dispose(): Promise<void>;
  /** Whether remote access to this computer is on: the app then keeps running with every window closed. */
  remoteAccess: Pick<RemoteAccessService, "enabled" | "subscribe">;
  /** The active connection's conversations, or undefined while it has none to give. */
  loadConversationState(): Promise<ConversationStateView | undefined>;
}

/**
 * Exposes the active Wisp server to renderer windows over IPC. The app is
 * always a client: on this computer it starts a server as a child process,
 * started only while it is the chosen connection, and reaches it like a server
 * over SSH or HTTPS.
 */
export async function createBackend(host: BackendHost): Promise<Backend> {
  const { ipcMain, authorizeSender, broadcast } = host;
  const store = new ConnectionStore(host.connectionsDirectory, host.encryption);
  await store.load();
  let askpassPromise: Promise<SshAskpass | undefined> | undefined;
  let disposed = false;
  /** Starts the SSH askpass helper lazily on the first interactive SSH operation. */
  const getSshInteraction = async (): Promise<SshInteraction | undefined> => {
    if (disposed || !host.startSshAskpass) return undefined;
    askpassPromise ??= host.startSshAskpass().catch((error: Error) => {
      host.logger.warn("ssh_askpass_unavailable", { message: error.message });
      return undefined;
    });
    const askpass = await askpassPromise;
    if (disposed || !askpass) return undefined;
    return {
      askpass,
      ask: (prompt, signal) => manager.askSsh(prompt, signal),
      logger: host.logger,
    };
  };
  const closeAskpass = async (): Promise<void> => {
    disposed = true;
    const pending = askpassPromise;
    if (!pending) return;
    const askpass = await pending;
    await askpass?.close();
  };
  // Receives OAuth redirects here for a server on another computer.
  const oauthRelay = new OAuthRedirectRelay({ openExternal: host.hostActions.openExternal });
  const openTunnel =
    host.openSshTunnel ??
    ((profile, signal, sshInteraction, onServerPort) =>
      openSshTunnel(profile, { signal, interaction: sshInteraction, onServerPort }));
  const install =
    host.installServer ??
    ((profile, onProgress, signal, sshInteraction, updateId) =>
      installRemoteServer(profile, {
        version: host.appVersion,
        onProgress,
        signal,
        interaction: sshInteraction,
        updateId,
        ...(host.serverArchives ? { archives: host.serverArchives } : {}),
      }));
  const readUpdate =
    host.readServerUpdate ??
    ((profile, updateId, sshInteraction) => readServerUpdate(profile, updateId, { interaction: sshInteraction }));
  const manager = new ConnectionManager({
    store,
    localServer: host.localServer,
    onHostRequest: (request) => runHostAction(host.hostActions, oauthRelay, request),
    selectFiles: () => host.hostActions.selectFiles(),
    onSessionClosed: () => oauthRelay.closeAll(),
    openSshTunnel: async (profile, signal, onServerPort, options) => {
      const sshInteraction = options?.interactive === false ? undefined : await getSshInteraction();
      return openTunnel(profile, signal, sshInteraction, onServerPort);
    },
    installServer: async (profile, onProgress, signal, updateId) =>
      install(profile, onProgress, signal, await getSshInteraction(), updateId),
    readServerUpdate: async (profile, updateId) => readUpdate(profile, updateId, await getSshInteraction()),
    appVersion: host.appVersion,
    ...(host.serverArchives
      ? { serverInstallCommand: manualInstallCommand(host.appVersion, host.serverArchives) }
      : {}),
    deviceName: host.deviceName,
    broadcast,
    logger: host.logger,
  });
  const remoteAccess = new RemoteAccessService({
    directory: host.connectionsDirectory,
    localServer: host.localServer,
    webAppAvailable: host.webAppAvailable ?? false,
    apply: (exposure) => manager.setLocalExposure(exposure),
    fetch: host.fetch ?? fetch,
    tailscale: host.tailscale ?? new Tailscale({ locate: () => locateTailscale() }),
  });
  await remoteAccess.load();
  await manager.setLocalExposure(remoteAccess.exposure());
  const unsubscribeUpdateState = host.updateService.subscribe((state) =>
    broadcast(WISP_IPC_CHANNELS.updateState, state),
  );
  // Handlers registered on ipcMain only ever receive Electron invoke events.
  const authorize = (event: HandlerEvent): boolean => authorizeSender(event as IpcMainInvokeEvent);
  const sshTestController = new AbortController();
  let testingSsh = false;
  // Calls go straight to the active server, so its key and the audio never pass through this process's backend.
  const calls = createCallClient({
    target: (request) => manager.callSocket(request),
    connect: (url, headers) => new WebSocket(url, { headers }) as unknown as CallSocket,
    onUpdate: (update) => broadcast(WISP_IPC_CHANNELS.callUpdate, update),
  });
  const handlers = [
    registerLaunchAtLoginHandlers(ipcMain, host.launchAtLoginService, authorize),
    registerUpdateHandlers(ipcMain, host.updateService, authorize, host.openReleasesPage),
    ...(host.systemNotifications
      ? [registerSystemNotificationHandlers(ipcMain, host.systemNotifications, authorize)]
      : []),
    registerAuthorizedHandlers(ipcMain, authorize, [
      ...RUNTIME_OPERATIONS.map((operation) => {
        const channel = WISP_IPC_CHANNELS[operation];
        return [channel, (payload: unknown) => manager.dispatch(channel, payload)] as const;
      }),
      [
        WISP_IPC_CHANNELS.invokeConnectionOperation,
        (payload: unknown) => {
          const request =
            payload && typeof payload === "object" && !Array.isArray(payload)
              ? (payload as { connectionId?: unknown; operation?: unknown; payload?: unknown })
              : {};
          return manager.dispatchTo(request.connectionId, request.operation, request.payload);
        },
      ] as const,
    ]),
    registerGuardedHandlers(ipcMain, authorize, [
      [WISP_IPC_CHANNELS.getConnections, () => manager.view()],
      [
        WISP_IPC_CHANNELS.testSshConnection,
        async (payload) => {
          const profile = parseRemoteProfile(payload, "test");
          if (profile.kind !== "ssh")
            throw new WispBackendError("invalid_request", "Choose an SSH connection to test.");
          if (testingSsh) throw new WispBackendError("invalid_request", "An SSH test is already running.");
          testingSsh = true;
          try {
            return await (host.testSshConnection ?? testSshConnection)(profile, { signal: sshTestController.signal });
          } finally {
            testingSsh = false;
          }
        },
      ],
      [WISP_IPC_CHANNELS.saveConnection, (payload) => manager.save(payload)],
      [WISP_IPC_CHANNELS.removeConnection, (payload) => manager.remove(connectionId(payload))],
      [
        WISP_IPC_CHANNELS.activateConnection,
        (payload) => {
          const pairingCode = (payload as { pairingCode?: unknown } | null)?.pairingCode;
          if (pairingCode !== undefined && (typeof pairingCode !== "string" || pairingCode.length > 64)) {
            throw new WispBackendError("invalid_request", "The pairing code is invalid.");
          }
          return manager.activate(connectionId(payload), pairingCode);
        },
      ],
      [WISP_IPC_CHANNELS.retryConnection, () => manager.retry()],
      [WISP_IPC_CHANNELS.startFresh, () => manager.startFresh()],
      [WISP_IPC_CHANNELS.installServer, (payload) => manager.installServer(connectionId(payload))],
      [WISP_IPC_CHANNELS.cancelServerInstall, () => manager.cancelInstall()],
      [WISP_IPC_CHANNELS.cancelConnection, () => manager.cancel()],
      [WISP_IPC_CHANNELS.answerSshPrompt, (payload) => manager.answerSshPrompt(payload)],
      [WISP_IPC_CHANNELS.connectEnvironment, (payload) => manager.connectEnvironment(connectionId(payload))],
      [WISP_IPC_CHANNELS.getRemoteAccess, () => remoteAccess.view()],
      [WISP_IPC_CHANNELS.saveRemoteAccess, (payload) => remoteAccess.save(payload)],
      [WISP_IPC_CHANNELS.pairRemoteDevice, () => remoteAccess.pair()],
      [WISP_IPC_CHANNELS.revokeRemoteDevice, (payload) => remoteAccess.revoke(payload)],
      [
        WISP_IPC_CHANNELS.startCall,
        async (payload) => {
          const request = parseStartCallRequest(payload);
          if (!request) throw new WispBackendError("invalid_request", "The call request is invalid.");
          const started = await calls.start(request);
          if (!started.ok) {
            throw new WispBackendError(started.error.code, started.error.message, started.error.retryable);
          }
          return started.value;
        },
      ],
      [
        WISP_IPC_CHANNELS.sendCallMessage,
        (payload) => {
          const message = parseCallClientMessage(payload);
          if (message) calls.sendMessage(message);
        },
      ],
      [WISP_IPC_CHANNELS.endCall, () => calls.end()],
    ]),
    // A call sends a frame of microphone audio many times a second; a reply to each would only add a round trip.
    registerMessageListener(
      ipcMain,
      authorizeSender,
      WISP_IPC_CHANNELS.sendCallAudio,
      (payload) => {
        if (isCallAudio(payload)) calls.sendAudio(payload);
      },
      host.logger,
    ),
  ];
  try {
    await manager.start();
  } catch (error) {
    for (const registration of handlers) registration.dispose();
    unsubscribeUpdateState();
    await closeAskpass();
    throw error;
  }
  const stopWatchingWake = host.watchWake?.(() => manager.checkConnection());

  return {
    remoteAccess,
    loadConversationState: async () => {
      const result = await manager.dispatch(WISP_IPC_CHANNELS.getConversationState, undefined);
      return result.ok ? (result.value as ConversationStateView) : undefined;
    },
    dispose: async () => {
      disposed = true;
      // Stop accepting renderer requests before the backend winds down.
      for (const registration of handlers) registration.dispose();
      calls.end();
      unsubscribeUpdateState();
      stopWatchingWake?.();
      sshTestController.abort();
      await manager.dispose();
      oauthRelay.closeAll();
      await closeAskpass();
    },
  };
}

async function runHostAction(
  actions: HostActions,
  relay: OAuthRedirectRelay,
  request: HostRequest,
): Promise<HostResponse> {
  switch (request.kind) {
    case "openPath":
      await actions.openPath(request.path);
      return { ok: true };
    case "openExternal":
      await actions.openExternal(request.url);
      return { ok: true };
    case "selectFiles":
      return { ok: true, value: await actions.selectFiles() };
    case "selectDirectory": {
      if (!actions.selectDirectory) return { ok: false, message: "Folder picking is not available on this device." };
      const chosen = await actions.selectDirectory();
      return { ok: true, value: chosen ? [chosen] : [] };
    }
    case "oauthListen":
      return { ok: true, value: await relay.listen() };
    case "oauthRedirect":
      return { ok: true, value: [await relay.redirect(request.listenerId, request.url, request.state)] };
    case "oauthClose":
      relay.close(request.listenerId);
      return { ok: true };
  }
}

function connectionId(payload: unknown): string {
  const id = (payload as { id?: unknown } | null)?.id;
  if (typeof id !== "string" || id.length === 0 || id.length > 64) {
    throw new WispBackendError("invalid_request", "The connection is invalid.");
  }
  return id;
}

/**
 * Listens for a renderer message that expects no reply, from trusted senders
 * only. A failure is logged: nothing waits for it, and a throw here would
 * reach the main process's uncaught exception handler.
 */
function registerMessageListener(
  router: MessageRouter,
  authorizeSender: (event: IpcMainEvent) => boolean,
  channel: string,
  listener: (payload: unknown) => void,
  logger: StructuredLogger,
): { dispose: () => void } {
  const onMessage = (event: IpcMainEvent, payload: unknown): void => {
    if (!authorizeSender(event)) return;
    try {
      listener(payload);
    } catch (error) {
      logger.warn("ipc_message_failed", { channel, message: error instanceof Error ? error.message : String(error) });
    }
  };
  router.on(channel, onMessage);
  return { dispose: () => router.removeListener(channel, onMessage) };
}
