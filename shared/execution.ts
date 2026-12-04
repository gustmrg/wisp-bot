/** Where a Wisp's commands run: nowhere, or directly on the host. */
export type ExecutionMode = "off" | "host";

export const EXECUTION_MODES: ReadonlyArray<ExecutionMode> = ["off", "host"];

/**
 * Normalizes a saved or incoming execution mode. Legacy `"container"` values
 * migrate to `"host"` so existing Wisps, templates, and older clients keep
 * working without manual edits.
 */
export function normalizeExecutionMode(value: unknown): ExecutionMode | null {
  if (value === "off") return "off";
  if (value === "host" || value === "container") return "host";
  return null;
}

/** Whether a Wisp's execution mode enables running commands. */
export function commandsEnabled(mode: ExecutionMode | string | undefined): boolean {
  return mode === "host" || mode === "container";
}

/** A Wisp's browser closes after this long without being used; its pages and sign-ins go with it. */
export const BROWSER_IDLE_MS = 10 * 60 * 1000;

/** Folder inside a Wisp's workspace receiving browser screenshots. */
export const BROWSER_SCREENSHOTS_DIRECTORY = "screenshots";

/** A screenshot's path relative to the workspace, as the browser tool names it: `screenshots/<name>.jpg`. */
export function isBrowserScreenshotPath(value: string): boolean {
  return /^screenshots\/[A-Za-z0-9][A-Za-z0-9._-]{0,199}\.jpg$/.test(value);
}

/** A container stops after this long without a command and starts again on the next one. */
export const CONTAINER_IDLE_MS = 30 * 60 * 1000;
/** Container folder that holds the Wisp's workspace, the same files its file tools see. */
export const CONTAINER_WORKSPACE = "/workspace";
/** Home folder inside the workspace, so what the Wisp installs persists and counts toward its size. */
export const CONTAINER_HOME = `${CONTAINER_WORKSPACE}/.home`;
/** A circle's package cache, inside its workspace, so its members do not download the same packages. */
export const CONTAINER_CIRCLE_CACHE = `${CONTAINER_WORKSPACE}/.cache`;
export const MAX_CONTAINER_IMAGE_LENGTH = 255;
export const MAX_GIT_TOKEN_LENGTH = 512;

/** Browser runtime availability on the server (host Playwright/Chromium). */
export type ContainerRuntimeStatus =
  | { available: true; name: "host" | "docker" | "podman"; version: string }
  | { available: false; message: string };

export type ContainerState = "absent" | "stopped" | "running";

export interface WispExecutionView {
  mode: ExecutionMode;
  /** Kept for compatibility with older clients; unused for host execution. */
  image: string | null;
  /** Kept for compatibility with older clients; host commands and host browser use the server's network directly. */
  localNetwork: boolean;
  /** Whether the Wisp has a headless browser on the server; it does not need commands. */
  browser: boolean;
  /** Whether the Wisp keeps a persistent browser profile (cookies and sign-ins) across sessions. */
  browserPersistentProfile?: boolean;
  defaultImage: string;
  /** Whether git can use the GitHub plugin's token: the Wisp has access to an enabled GitHub plugin. */
  gitHubPlugin: boolean;
  /** The instance git reaches with the GitLab plugin's token, when the Wisp has access to an enabled GitLab plugin. */
  gitLabInstance: string | null;
  runtime: ContainerRuntimeStatus;
  container: ContainerState;
}

/** What a Wisp being created can be given, before it exists. */
export interface WispSetupView {
  /** The largest workspace size the disk has room for. */
  maxQuotaBytes: number;
  runtime: ContainerRuntimeStatus;
}

export interface SaveWispExecutionRequest {
  conversationId: string;
  mode: ExecutionMode;
  image: string | null;
  localNetwork: boolean;
  /** Left out keeps the current setting. */
  browser?: boolean;
  /** Left out keeps the current setting. */
  browserPersistentProfile?: boolean;
}

/** Whether a circle's members may run commands in its workspace. */
export interface CircleExecutionView {
  commands: boolean;
  /** The members whose own **Run commands** setting is on; only they can run commands here. */
  memberIdsWithCommands: ReadonlyArray<string>;
  runtime: ContainerRuntimeStatus;
}

export interface SaveCircleExecutionRequest {
  conversationId: string;
  commands: boolean;
}

/**
 * An image reference passed to the container program as one argument. It
 * cannot start with a dash, so it is never read as an option.
 */
export function isContainerImage(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_CONTAINER_IMAGE_LENGTH &&
    /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(value) &&
    !value.includes("//")
  );
}

/** A GitLab instance's address the git gateway can be given: HTTPS, without credentials, query, fragment or trailing slash. */
export function isGitUpstream(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    value.length <= 2048 &&
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    !value.endsWith("/")
  );
}

export function isGitToken(value: string): boolean {
  return value.length > 0 && value.length <= MAX_GIT_TOKEN_LENGTH && /^[\x21-\x7e]+$/.test(value);
}

/** Longest description a Wisp can give a command, shown in its usage report. */
export const MAX_COMMAND_DESCRIPTION_LENGTH = 120;

/** How a command ended, kept in its tool result's details under `commandResult`. */
export interface CommandResultDetails {
  exitCode?: number;
  durationMs?: number;
}
