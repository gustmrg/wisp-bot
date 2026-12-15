import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  session,
  shell,
  type IpcMainInvokeEvent,
} from "electron";
import { autoUpdater, DebUpdater, PacmanUpdater, RpmUpdater } from "electron-updater";
import { existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { LaunchAtLoginService } from "./backend/launch-at-login-service.js";

import { WISP_IPC_CHANNELS, WISP_RELEASES_URL, type SystemNotificationTarget } from "../shared/contracts.js";
import type { ConversationStateView } from "../shared/conversations.js";
import { selectAgentMode } from "../backend/agent-mode.js";
import { WispBackendError } from "../backend/backend-error.js";
import { FileLogSink } from "../backend/file-log-sink.js";
import { SafeStorageEncryption } from "./backend/safe-storage-encryption.js";
import { CompositeLogSink, StructuredLogger } from "../backend/structured-logger.js";
import { recordLaunchVersion } from "./backend/launch-version.js";
import { relaunchAfterExit } from "./backend/relaunch-after-exit.js";
import { resolveAutoInstallSupport } from "./backend/update-capability.js";
import { UpdateService } from "./backend/update-service.js";
import { disposeWithin } from "../backend/runtime.js";
import { SshAskpass } from "./connections/ssh-askpass.js";
import { watchDeviceWake } from "./connections/wake-signals.js";
import { createBackend } from "./create-backend.js";
import { loadServerArchiveHashes } from "./connections/server-archives.js";
import { installRemoteServer } from "./connections/ssh-install.js";
import { loadOrCreateLocalMasterKey } from "./local-server/local-credentials.js";
import { ChildProcessLocalServer } from "./local-server/local-server.js";
import { RemoteAccessTray } from "./remote-access-tray.js";
import { createElectronNotificationHost } from "./system-notification-host.js";
import { SystemNotifier } from "./system-notifications.js";
import {
  isAllowedExternalUrl,
  isAllowedPermission,
  isAllowedRendererUrl,
  resolveRendererTarget,
  type RendererTarget,
} from "./security-policy.js";

const productionRendererPath = path.join(__dirname, "../../dist/index.html");
const developmentIconPath = path.join(__dirname, "../../build/icon-mac-dev.png");
// The browser app, served to other devices while remote access to this computer is on.
const webAppPath = path.join(__dirname, "../../dist-web");
const trayIconPath = app.isPackaged
  ? path.join(__dirname, "../../dist/apple-touch-icon.png")
  : path.join(__dirname, "../../build/icons/32x32.png");
const windowBackground = (): string => (nativeTheme.shouldUseDarkColors ? "#0a0a0a" : "#ffffff");
// Agents get this long to settle their last turn on quit before the app exits anyway.
// The local server gives agents ten seconds to settle, then has a few seconds to exit.
const SHUTDOWN_TIMEOUT_MS = 15_000;
let rendererTarget: RendererTarget | undefined;
let fatalErrorHandled = false;
// Set once the backend is ready; opens a window if none is open.
let showWindow: (() => void) | undefined;
// While remote access is on, the app keeps running in the tray with every window closed.
let keepRunningWithoutWindows = false;
// Native notifications and the badge, fed everything pushed to windows.
let notifier: SystemNotifier | undefined;
// A notification clicked while no window was open, for the window it opens.
let pendingNotificationTarget: SystemNotificationTarget | null = null;

// Packaged and unpackaged builds share the package name, so Electron hands both
// the same userData directory and dev work would mutate the installed app's
// data. safeStorage also names its Keychain entry after the app, so renaming
// dev keeps its stored credentials on a separate encryption key.
function isolateDevData(): void {
  if (app.isPackaged) return;
  const override = process.env.WISP_DATA_DIR?.trim();
  app.setPath("userData", override ? path.resolve(override) : path.join(app.getPath("appData"), "wisp-bot-dev"));
  app.setName("wisp-bot-dev");
  if (process.platform === "linux") app.setDesktopName("com.gustavomiranda.wispbot.dev.desktop");
}

isolateDevData();
// Windows shows notifications only for an app with an identity: the installer's, or this executable in development.
if (process.platform === "win32")
  app.setAppUserModelId(app.isPackaged ? "com.gustavomiranda.wispbot" : process.execPath);

// Both instances would share the same userData stores and safeStorage key, so a
// second launch (e.g. from a terminal, which bypasses LaunchServices activation)
// must quit and let the running instance surface instead.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    const window = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed());
    if (!window) {
      // macOS keeps running with every window closed; relaunching should reopen one, like a Dock click.
      showWindow?.();
      return;
    }
    if (window.isMinimized()) window.restore();
    window.focus();
  });
  app.whenReady().then(bootstrap).catch(handleFatalStartupError);
}

// Defense in depth: lock down navigation, popups, and webview attachment on every WebContents.
app.on("web-contents-created", (_event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event, navigationUrl) => {
    if (!rendererTarget || !isAllowedRendererUrl(navigationUrl, rendererTarget)) event.preventDefault();
  });
  contents.on("will-redirect", (event, navigationUrl) => {
    if (!rendererTarget || !isAllowedRendererUrl(navigationUrl, rendererTarget)) event.preventDefault();
  });
  contents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });
});

async function openExternalUrl(url: string): Promise<void> {
  if (!isAllowedExternalUrl(url)) throw new WispBackendError("invalid_request", "This link cannot be opened.");
  await shell.openExternal(url);
}

function isTrustedIpcSender(event: IpcMainInvokeEvent): boolean {
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return false;

  try {
    return rendererTarget ? isAllowedRendererUrl(event.senderFrame.url, rendererTarget) : false;
  } catch {
    return false;
  }
}

async function createWindow(target: RendererTarget): Promise<void> {
  const window = new BrowserWindow({
    width: 1040,
    height: 760,
    minWidth: 360,
    minHeight: 480,
    backgroundColor: windowBackground(),
    autoHideMenuBar: true,
    ...(!app.isPackaged ? { icon: developmentIconPath } : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, "preload.js"),
      sandbox: true,
      webviewTag: false,
    },
  });

  const syncWindowBackground = (): void => {
    if (!window.isDestroyed()) {
      window.setBackgroundColor(windowBackground());
    }
  };

  // The app never spawns windows; rendered links (target="_blank") open in the system browser instead.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) void openExternalUrl(url).catch(() => undefined);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, navigationUrl) => {
    if (!isAllowedRendererUrl(navigationUrl, target)) event.preventDefault();
  });
  window.webContents.on("will-redirect", (event, navigationUrl) => {
    if (!isAllowedRendererUrl(navigationUrl, target)) event.preventDefault();
  });

  // A taskbar button flashed for an approval stops once the person comes back.
  window.on("focus", () => window.flashFrame(false));
  nativeTheme.on("updated", syncWindowBackground);
  window.once("closed", () => {
    nativeTheme.off("updated", syncWindowBackground);
  });

  try {
    if (target.kind === "development") await window.loadURL(target.url);
    else await window.loadFile(target.filePath);
    // The Windows overlay belongs to a window, so a new one shows the badge again.
    notifier?.reapplyBadge();
  } catch (error) {
    if (!window.isDestroyed()) window.destroy();
    throw error;
  }
}

// These updaters install with pkexec or sudo, which a process started by
// `app.relaunch()` cannot run on Linux (see relaunch-after-exit.ts).
function installsThroughPackageManager(): boolean {
  return autoUpdater instanceof DebUpdater || autoUpdater instanceof RpmUpdater || autoUpdater instanceof PacmanUpdater;
}

function handleFatalStartupError(error: unknown): void {
  if (fatalErrorHandled) return;
  fatalErrorHandled = true;
  const code = error instanceof Error ? error.name : "UnknownError";
  console.error("Wisp startup failed", { code });
  dialog.showErrorBox(
    "Wisp could not start",
    "The application could not load its local interface. Please restart Wisp.",
  );
  app.quit();
}

function broadcast(channel: string, payload: unknown): void {
  notifier?.handlePush(channel, payload);
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(channel, payload);
  }
}

/** Shows the app on the conversation a clicked notification is about, opening a window if none is open. */
function openNotificationTarget(target: SystemNotificationTarget): void {
  const window = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed());
  if (!window) {
    pendingNotificationTarget = target;
    showWindow?.();
    return;
  }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  window.webContents.send(WISP_IPC_CHANNELS.openNotificationTarget, target);
}

async function bootstrap(): Promise<void> {
  if (!app.isPackaged && process.platform === "darwin" && app.dock) {
    // Amber recolor of build/icon-mac.png so a dev run is distinguishable from
    // the installed (blue) app when both are in the Dock.
    const devIcon = nativeImage.createFromPath(developmentIconPath);
    if (!devIcon.isEmpty()) app.dock.setIcon(devIcon);
  }
  const target = resolveRendererTarget(app.isPackaged, process.env.VITE_DEV_SERVER_URL, productionRendererPath);
  rendererTarget = target;
  session.defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    const requestingUrl = details.requestingUrl ?? requestingOrigin;
    return (
      webContents !== null &&
      BrowserWindow.fromWebContents(webContents) !== null &&
      isAllowedPermission(
        permission,
        requestingUrl,
        details.isMainFrame,
        target,
        details.mediaType ? [details.mediaType] : [],
      )
    );
  });
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(
      BrowserWindow.fromWebContents(webContents) !== null &&
        isAllowedPermission(
          permission,
          details.requestingUrl,
          details.isMainFrame,
          target,
          "mediaTypes" in details ? (details.mediaTypes ?? []) : [],
        ),
    );
  });
  nativeTheme.themeSource = "system";
  const userData = app.getPath("userData");
  // The local server writes its own logs under backend/logs.
  const logger = new StructuredLogger(new CompositeLogSink([console, new FileLogSink(path.join(userData, "logs"))]));
  autoUpdater.channel = app.getVersion().includes("-beta.") ? "beta" : "latest";
  const autoInstallSupported = app.isPackaged
    ? await resolveAutoInstallSupport(process.platform, process.execPath)
    : false;
  // Only installed releases update, so dev builds never announce one.
  const updatedFrom = app.isPackaged
    ? await recordLaunchVersion(path.join(userData, "last-launch-version"), app.getVersion()).catch((error: Error) => {
        logger.warn("launch_version_record_failed", { message: error.message });
        return undefined;
      })
    : undefined;
  const keychain = new SafeStorageEncryption();
  const masterKey = await loadOrCreateLocalMasterKey(userData, keychain);
  let loadConversationState = async (): Promise<ConversationStateView | undefined> => undefined;
  const systemNotifier = new SystemNotifier(
    createElectronNotificationHost({
      iconPath: trayIconPath,
      open: openNotificationTarget,
      loadState: () => loadConversationState(),
    }),
  );
  notifier = systemNotifier;
  const webAppAvailable = existsSync(path.join(webAppPath, "index.html"));
  // Written by the release next to the build; a development build installs servers from npm.
  const serverArchives = await loadServerArchiveHashes(
    path.join(__dirname, "../server-archives.json"),
    app.getVersion(),
  );
  if (app.isPackaged && !serverArchives) {
    logger.warn("server_archive_hashes_missing", { version: app.getVersion() });
  }
  const backend = await createBackend({
    launchAtLoginService: new LaunchAtLoginService({
      platform: process.platform,
      packaged: app.isPackaged,
      home: app.getPath("home"),
      execPath: process.execPath,
      env: process.env,
    }),
    ipcMain,
    authorizeSender: isTrustedIpcSender,
    broadcast,
    openReleasesPage: () => openExternalUrl(WISP_RELEASES_URL),
    hostActions: {
      openExternal: openExternalUrl,
      openPath: async (directory) => {
        let info: Awaited<ReturnType<typeof lstat>>;
        try {
          info = await lstat(directory);
        } catch {
          throw new WispBackendError("invalid_request", "The folder does not exist.");
        }
        if (!info.isDirectory()) {
          throw new WispBackendError("invalid_request", "Only folders can be opened.");
        }
        const failure = await shell.openPath(directory);
        if (failure) throw new WispBackendError("internal_error", "The folder could not be opened.");
      },
      selectFiles: async () => {
        const options: Electron.OpenDialogOptions = {
          title: "Attach files",
          properties: ["openFile", "multiSelections"],
        };
        const window = BrowserWindow.getFocusedWindow();
        const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
        return result.canceled ? [] : result.filePaths;
      },
      selectDirectory: async () => {
        const options: Electron.OpenDialogOptions = {
          title: "Choose project folder",
          properties: ["openDirectory"],
        };
        const window = BrowserWindow.getFocusedWindow();
        const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
    },
    localServer: new ChildProcessLocalServer({
      scriptPath: path.join(__dirname, "../server/main.js"),
      dataDirectory: userData,
      agentMode: selectAgentMode(app.isPackaged, process.env.WISP_AGENT_MODE),
      ...(masterKey ? { masterKey } : {}),
      ...(webAppAvailable ? { webRoot: webAppPath } : {}),
      logger,
    }),
    webAppAvailable,
    encryption: keychain,
    logger,
    updateService: new UpdateService(
      autoUpdater,
      app.getVersion(),
      app.isPackaged,
      autoInstallSupported,
      logger,
      updatedFrom,
      installsThroughPackageManager()
        ? () => relaunchAfterExit(process.pid, process.execPath, process.argv.slice(1))
        : undefined,
    ),
    connectionsDirectory: userData,
    deviceName: `Wisp on ${hostname()}`,
    appVersion: app.getVersion(),
    ...(serverArchives ? { serverArchives } : {}),
    ...(app.isPackaged
      ? {
          installServer: (profile, onProgress, signal, interaction, updateId) =>
            installRemoteServer(profile, {
              version: app.getVersion(),
              onProgress,
              signal,
              ...(interaction ? { interaction } : {}),
              updateId,
              ...(serverArchives ? { archives: serverArchives } : {}),
              requireServerArchiveHashes: true,
            }),
        }
      : {}),
    // The helper is a shell script; on Windows, SSH keeps running in BatchMode.
    startSshAskpass: async () => (process.platform === "win32" ? undefined : SshAskpass.start()),
    watchWake: watchDeviceWake,
    systemNotifications: {
      notifier: systemNotifier,
      takeTarget: () => {
        const target = pendingNotificationTarget;
        pendingNotificationTarget = null;
        return target;
      },
    },
  });
  loadConversationState = () => backend.loadConversationState();
  void systemNotifier.refresh();
  let backendDisposed = false;
  let backendDisposing = false;
  app.on("before-quit", (event) => {
    if (backendDisposed) return;
    event.preventDefault();
    if (backendDisposing) return;
    backendDisposing = true;
    void disposeWithin(() => backend.dispose(), SHUTDOWN_TIMEOUT_MS).then((completed) => {
      if (!completed) logger.warn("shutdown_timeout", { timeoutMs: SHUTDOWN_TIMEOUT_MS });
      backendDisposed = true;
      app.quit();
    });
  });
  await createWindow(target);

  showWindow = () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow(target).catch(handleFatalStartupError);
  };
  app.on("activate", () => showWindow?.());

  const tray = new RemoteAccessTray({
    iconPath: trayIconPath,
    openWindow: () => {
      const window = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed());
      if (!window) {
        showWindow?.();
        return;
      }
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    },
    quit: () => app.quit(),
  });
  const applyRemoteAccess = (enabled: boolean): void => {
    keepRunningWithoutWindows = enabled;
    tray.setVisible(enabled);
  };
  applyRemoteAccess(backend.remoteAccess.enabled);
  backend.remoteAccess.subscribe(applyRemoteAccess);
}

// A termination signal (logout, `kill`) quits like the menu does, so agents
// settle and SSH tunnels close instead of being left running.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => app.quit());
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" && !keepRunningWithoutWindows) {
    app.quit();
  }
});
