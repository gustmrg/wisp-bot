const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
/** Most bytes a workspace may hold, counting agent-written files and attachments, until its Wisp is given another size. */
export const WORKSPACE_QUOTA_BYTES = 512 * MIB;
/** Below this, packages installed by a Wisp's commands quickly fill its workspace. */
export const COMMAND_WORKSPACE_QUOTA_BYTES = 2 * GIB;
/** The sizes a Wisp's workspace can be given, smallest first; it can also be given none (`null`). */
export const WORKSPACE_QUOTA_PRESETS: ReadonlyArray<number> = [
  64 * MIB,
  128 * MIB,
  256 * MIB,
  WORKSPACE_QUOTA_BYTES,
  GIB,
  COMMAND_WORKSPACE_QUOTA_BYTES,
  10 * GIB,
  50 * GIB,
  100 * GIB,
];
/**
 * Free space a workspace without a size leaves on its disk: new files stop
 * there, so the conversations, sessions and settings beside it can still be saved.
 */
export const WORKSPACE_DISK_RESERVE_BYTES = GIB;
/** At this share of its size, a workspace is shown as nearly full. */
export const WORKSPACE_NEARLY_FULL_PERCENT = 90;
/** Most files a single attach request copies into the workspace. */
export const MAX_ATTACHMENTS_PER_REQUEST = 20;
/** Workspace folder, relative to its root, that receives attached files. */
export const WORKSPACE_INBOX_DIRECTORY = "inbox";

/** Maximum character length for a server project directory path. */
export const MAX_PROJECT_DIRECTORY_LENGTH = 1024;
/** Maximum character length for an authorized project directory's display name. */
export const MAX_PROJECT_NAME_LENGTH = 80;
/** Most external project directories one Wisp can keep authorized at once. */
export const MAX_WORKSPACE_PROJECTS = 50;

/** An external directory on the server explicitly authorized for the Wisp to work in. */
export interface WorkspaceProject {
  id: string;
  name: string;
  directory: string;
  createdAt: string;
}

export interface WorkspaceView {
  usedBytes: number;
  /**
   * Kept for compatibility with older clients; workspaces have no size quota
   * and report what the disk leaves above the reserve.
   */
  quotaBytes: number;
  /** Kept for compatibility with older clients. */
  maxQuotaBytes: number;
  /** Always true: workspaces have no size quota. */
  unlimited: boolean;
  /** Free space on the disk holding the workspace; absent when it could not be measured. */
  freeDiskBytes?: number;
  /** Absolute directory on the server when bound to a real project folder, or null for the managed workspace. */
  projectDirectory?: string | null;
  /** External project folders authorized alongside the managed workspace. */
  projects?: ReadonlyArray<WorkspaceProject>;
}

export interface SetWorkspaceQuotaRequest {
  conversationId: string;
  /** One of `WORKSPACE_QUOTA_PRESETS`, or `null` for no size. */
  quotaBytes: number | null;
}

export interface SetWorkspaceProjectDirectoryRequest {
  conversationId: string;
  /** Absolute path (or `~/...`) to an existing directory on the server, or `null` to use the managed workspace. */
  projectDirectory: string | null;
}

export interface AddWorkspaceProjectRequest {
  conversationId: string;
  /** Absolute path (or `~/...`) to an existing directory on the server. */
  directory: string;
  /** Optional display name; defaults to the folder's basename. */
  name?: string;
}

export interface RemoveWorkspaceProjectRequest {
  conversationId: string;
  projectId: string;
}

export interface OpenWorkspaceProjectFolderRequest {
  conversationId: string;
  projectId: string;
}

/**
 * What a workspace without a size can hold now: what it holds, plus its disk's
 * free space above the reserve. Checking new files against it is checking the reserve.
 */
export function unlimitedWorkspaceRoom(usedBytes: number, freeDiskBytes: number): number {
  return usedBytes + Math.max(0, freeDiskBytes - WORKSPACE_DISK_RESERVE_BYTES);
}

/** Why new files are refused in a workspace without a size; `before` says what to free space before. */
export function diskReserveMessage(freeDiskBytes: number, before: string): string {
  return `This workspace has no size limit, but its disk is almost full (${formatBytes(freeDiskBytes)} free; Wisp keeps ${formatBytes(WORKSPACE_DISK_RESERVE_BYTES)} free for conversations and settings). Free some space on the disk ${before}.`;
}

/** How a workspace's usage is shown. */
export interface WorkspaceUsage {
  /** Share of its size in use, rounded, above 100 past its size; null for a workspace without a size. */
  share: number | null;
  /** `share` capped at 100, for a usage bar. */
  percent: number | null;
  /** Close enough to its limit that the person should free space. */
  nearlyFull: boolean;
  /** New files are refused: past its size, or its disk down to the reserve. */
  full: boolean;
}

export function workspaceUsage(
  workspace: Pick<WorkspaceView, "usedBytes" | "quotaBytes" | "unlimited" | "freeDiskBytes">,
): WorkspaceUsage {
  if (workspace.unlimited) {
    const full = workspace.freeDiskBytes !== undefined && workspace.freeDiskBytes <= WORKSPACE_DISK_RESERVE_BYTES;
    return { share: null, percent: null, nearlyFull: full, full };
  }
  const share = workspace.quotaBytes > 0 ? Math.round((workspace.usedBytes / workspace.quotaBytes) * 100) : 100;
  return {
    share,
    percent: Math.min(100, share),
    nearlyFull: share >= WORKSPACE_NEARLY_FULL_PERCENT,
    full: workspace.usedBytes >= workspace.quotaBytes,
  };
}

export interface WorkspaceAttachment {
  name: string;
  /** Path relative to the workspace root, with forward slashes. */
  path: string;
  size: number;
}

export interface AttachWorkspaceFilesRequest {
  conversationId: string;
  /**
   * Files dropped on the composer, sent instead of opening the file picker. They travel
   * as bytes, so the page never names a file on the computer.
   */
  files?: ReadonlyArray<{ name: string; content: Uint8Array<ArrayBuffer> }>;
}

export interface AttachWorkspaceFilesResult {
  /** Empty when the user dismissed the file picker. */
  files: ReadonlyArray<WorkspaceAttachment>;
  workspace: WorkspaceView;
}

/** Where a device sending chosen files to a server is; a computer copying files itself reports nothing. */
export type AttachWorkspaceFilesProgress =
  | { phase: "checking"; count: number }
  | { phase: "sending"; name: string; index: number; count: number };

export interface AttachWorkspaceFilesOptions {
  /** Stops sending; files already in the workspace stay there. */
  signal?: AbortSignal;
  onProgress?: (progress: AttachWorkspaceFilesProgress) => void;
}

export interface SearchWorkspaceFilesRequest {
  conversationId: string;
  /** What follows the `@` being typed; empty lists the shallowest files. */
  query: string;
}

/** A screenshot shown with a browser step, named by the step rather than by its path. */
export interface BrowserScreenshotRequest {
  conversationId: string;
  /** The message holding the step. */
  messageId: string;
  /** The browser step's ID. */
  stepId: string;
}

export interface BrowserScreenshot {
  mimeType: "image/jpeg";
  /** The image, base64-encoded. */
  data: string;
}

export interface WorkspaceFileSearch {
  /** The best matching paths, relative to the workspace root with forward slashes. */
  paths: ReadonlyArray<string>;
  /** The workspace has no files at all, as opposed to none matching. */
  empty: boolean;
}

/** The message text sent to a Wisp: what the user typed, followed by where its attachments landed. */
export function messageWithAttachments(
  text: string,
  attachments: ReadonlyArray<Pick<WorkspaceAttachment, "path">>,
): string {
  if (!attachments.length) return text;
  const list = attachments.map((file) => `- \`${file.path}\``).join("\n");
  return `${text ? `${text}\n\n` : ""}Attached to the workspace:\n${list}`;
}

/** A message as people read it: what was typed, or the attached files' names when nothing was. */
export function messagePreview(message: string): string {
  const { text, attachments } = splitMessageAttachments(message);
  return text || attachments.map(({ name }) => name).join(", ");
}

const ATTACHMENT_HEADING = "Attached to the workspace:";
const ATTACHMENT_LINE = /^- `(.+)`$/;

/**
 * Splits a sent message back into what the user typed and the files listed by
 * `messageWithAttachments`, so the list can be shown as files again. A message
 * that does not end with such a list comes back whole, with no files.
 */
export function splitMessageAttachments(message: string): {
  text: string;
  attachments: ReadonlyArray<Pick<WorkspaceAttachment, "name" | "path">>;
} {
  const start = message.endsWith(ATTACHMENT_HEADING) ? -1 : message.lastIndexOf(`${ATTACHMENT_HEADING}\n`);
  if (start < 0 || (start > 0 && !message.slice(0, start).endsWith("\n\n"))) return { text: message, attachments: [] };
  const attachments: Array<Pick<WorkspaceAttachment, "name" | "path">> = [];
  for (const line of message.slice(start + ATTACHMENT_HEADING.length + 1).split("\n")) {
    const path = ATTACHMENT_LINE.exec(line)?.[1];
    if (!path) return { text: message, attachments: [] };
    attachments.push({ name: path.slice(path.lastIndexOf("/") + 1), path });
  }
  return { text: message.slice(0, Math.max(0, start - 2)), attachments };
}

/** Image types the read tool sends to models that accept images. */
const IMAGE_ATTACHMENT_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp"]);

export function isImageAttachment(name: string): boolean {
  return IMAGE_ATTACHMENT_EXTENSIONS.has(name.slice(name.lastIndexOf(".")).toLowerCase());
}

/**
 * What a model without image input misses in these attachments: images
 * entirely, and the scanned pages of PDFs (their text layer is still read).
 */
export function attachmentsNeedingVision(attachments: ReadonlyArray<Pick<WorkspaceAttachment, "name">>): {
  images: number;
  pdfs: number;
} {
  let images = 0;
  let pdfs = 0;
  for (const { name } of attachments) {
    if (isImageAttachment(name)) images += 1;
    else if (name.toLowerCase().endsWith(".pdf")) pdfs += 1;
  }
  return { images, pdfs };
}

/** Binary units: the labels match the 1024 base used by the workspace quota. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}
