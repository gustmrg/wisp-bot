import { randomUUID } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import {
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  stat,
  statfs,
  unlink,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import ignore, { type Ignore } from "ignore";

import type { TurnItem } from "../shared/contracts.js";
import { isBrowserScreenshotPath } from "../shared/execution.js";
import { rankFilePaths } from "../shared/file-mentions.js";
import {
  MAX_ATTACHMENTS_PER_REQUEST,
  MAX_PROJECT_DIRECTORY_LENGTH,
  MAX_WORKSPACE_PROJECTS,
  WORKSPACE_DISK_RESERVE_BYTES,
  WORKSPACE_INBOX_DIRECTORY,
  WORKSPACE_QUOTA_PRESETS,
  diskReserveMessage,
  unlimitedWorkspaceRoom,
  type AttachWorkspaceFilesResult,
  type BrowserScreenshot,
  type BrowserScreenshotRequest,
  type SearchWorkspaceFilesRequest,
  type WorkspaceAttachment,
  type WorkspaceFileSearch,
  type WorkspaceProject,
  type WorkspaceView,
} from "../shared/workspace.js";
import type { ImportSkillRequest, SkillView } from "../shared/skills.js";
import { WispBackendError } from "./backend-error.js";
import { parseSkillDocument, SkillStore } from "./skill-store.js";
import { resolveWorkspacePath } from "./workspace-path.js";

/** Largest screenshot sent to a client; the browser tool's are far smaller. */
const MAX_SCREENSHOT_BYTES = 20 * 1024 * 1024;

/** Folder inside a Wisp's config directory that holds its skills. */
export const SKILLS_DIRECTORY = "skills";
/** File inside a Wisp's config directory that holds its workspace size. */
export const WORKSPACE_SETTINGS_FILE = "workspace-settings.json";
const MAX_NAME_ATTEMPTS = 100;
/** Most files a workspace's file list holds, so even a huge checkout stays quick to search. */
export const MAX_LISTED_WORKSPACE_FILES = 50_000;
/** Most bytes read from a single `.gitignore` or `.git/info/exclude` file during listing. */
const MAX_IGNORE_FILE_BYTES = 256 * 1024;
/** Folders never listed, ignored by Git or not: a repository's history and installed packages. */
const UNLISTED_DIRECTORIES = new Set([".git", "node_modules"]);
/** How long a workspace's file list is reused for searches. */
const FILE_LIST_LIFETIME_MS = 5_000;
/** Folders read ahead, in parallel, while listing a workspace's files. */
const LIST_READ_AHEAD = 16;
/** The order `localeCompare` gives, without making a collator for each comparison. */
const byName = new Intl.Collator();
/** Files measured at once in a folder. */
const MEASURE_BATCH_SIZE = 64;

export interface TreeMeasurement {
  bytes: number;
  files: number;
  /** Something under the folder could not be read, so the numbers are a lower bound. */
  partial: boolean;
}

/** A regular file met while measuring a folder. */
export interface MeasuredFile {
  /** Absolute path of the file. */
  path: string;
  size: number;
  modifiedAt: Date;
}

/** Ignore rules read in a folder, applying to the paths under it. */
interface IgnoreRules {
  /** The folder, relative to the workspace root; empty for the root. */
  folder: string;
  rules: Ignore;
}

/**
 * Paths of the files in a workspace, relative to its root with forward
 * slashes, folder by folder from the root so the shallowest come first.
 * What Git ignores is left out: each folder's `.gitignore` and a
 * repository's `.git/info/exclude` apply below them, deeper rules winning,
 * as in a workspace holding cloned repositories. Symlinks are not followed,
 * `.git` and `node_modules` are always left out, and the list stops at
 * `MAX_LISTED_WORKSPACE_FILES`.
 */
export async function listWorkspaceFiles(workspaceDirectory: string): Promise<ReadonlyArray<string>> {
  const files: string[] = [];
  const pending: Array<{ folder: string; inherited: ReadonlyArray<IgnoreRules> }> = [{ folder: "", inherited: [] }];
  const read = new Map<number, Promise<FolderRead | null>>();
  for (let index = 0; index < pending.length && files.length < MAX_LISTED_WORKSPACE_FILES; index += 1) {
    // Folders already known are read ahead in parallel; they are still taken in order, so the list does not change.
    for (let ahead = index; ahead < Math.min(pending.length, index + LIST_READ_AHEAD); ahead += 1) {
      if (!read.has(ahead)) read.set(ahead, readFolder(path.join(workspaceDirectory, pending[ahead]!.folder)));
    }
    const folderRead = await read.get(index)!;
    read.delete(index);
    if (!folderRead) continue;
    const { folder, inherited } = pending[index]!;
    const scopes = [...inherited];
    for (const text of folderRead.ignoreFiles) scopes.push({ folder, rules: ignore().add(text) });
    for (const entry of folderRead.entries) {
      const relative = folder ? `${folder}/${entry.name}` : entry.name;
      const isDirectory = entry.isDirectory();
      if (isDirectory ? UNLISTED_DIRECTORIES.has(entry.name) : !entry.isFile()) continue;
      if (isIgnored(relative, isDirectory, scopes)) continue;
      if (isDirectory) pending.push({ folder: relative, inherited: scopes });
      else if (files.length < MAX_LISTED_WORKSPACE_FILES) files.push(relative);
    }
  }
  return files;
}

/** A folder's entries, sorted by name, and the text of the ignore files it holds. */
interface FolderRead {
  entries: Dirent[];
  ignoreFiles: string[];
}

/** Never rejects, so reads started ahead of a list that fills up can be left to settle. */
async function readFolder(directory: string): Promise<FolderRead | null> {
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    // A folder that went away or cannot be read has nothing to offer.
    return null;
  }
  const ruleFiles: string[] = [];
  // The listing already says which ignore files exist, so folders without one cost no extra call.
  if (entries.some((entry) => entry.name === ".gitignore" && entry.isFile())) ruleFiles.push(".gitignore");
  if (entries.some((entry) => entry.name === ".git" && entry.isDirectory())) {
    const gitInfo = await lstat(path.join(directory, ".git", "info")).catch(() => null);
    if (gitInfo && !gitInfo.isSymbolicLink() && gitInfo.isDirectory()) ruleFiles.push(".git/info/exclude");
  }
  const ignoreFiles: string[] = [];
  for (const ruleFile of ruleFiles) {
    const text = await readBoundedRegularFile(path.join(directory, ruleFile), MAX_IGNORE_FILE_BYTES);
    if (text) ignoreFiles.push(text);
  }
  entries.sort((a, b) => byName.compare(a.name, b.name));
  return { entries, ignoreFiles };
}

function isIgnored(relative: string, isDirectory: boolean, scopes: ReadonlyArray<IgnoreRules>): boolean {
  let ignored = false;
  for (const { folder, rules } of scopes) {
    const inFolder = folder ? relative.slice(folder.length + 1) : relative;
    const result = rules.test(isDirectory ? `${inFolder}/` : inFolder);
    if (result.ignored) ignored = true;
    else if (result.unignored) ignored = false;
  }
  return ignored;
}

/**
 * Reads at most `maxBytes` of UTF-8 from a regular, non-symlink file so a
 * symlinked or oversized ignore file cannot escape the workspace or exhaust RAM.
 */
async function readBoundedRegularFile(filePath: string, maxBytes: number): Promise<string | null> {
  const linkInfo = await lstat(filePath).catch(() => null);
  if (!linkInfo || linkInfo.isSymbolicLink() || !linkInfo.isFile()) return null;
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    const limit = Math.min(info.size, maxBytes);
    if (limit <= 0) return "";
    const buffer = Buffer.allocUnsafe(limit);
    let offset = 0;
    while (offset < limit) {
      const { bytesRead } = await handle.read(buffer, offset, limit - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buffer
      .subarray(0, offset)
      .toString("utf8")
      .replace(/\uFFFD$/u, "");
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Logical size and file count under a folder. Symlinks are neither followed
 * nor counted, and a file hard-linked in several places (as pnpm links its
 * store into node_modules) counts once, where it is first met. A missing
 * folder is empty, but unreadable ones mark the result partial instead of
 * reading as zero. `onFile` sees every file counted.
 */
export async function measureTree(directory: string, onFile?: (file: MeasuredFile) => void): Promise<TreeMeasurement> {
  const total: TreeMeasurement = { bytes: 0, files: 0, partial: false };
  const linked = new Set<string>();
  const pending = [directory];
  while (pending.length) {
    const current = pending.pop()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") total.partial = true;
      continue;
    }
    const files: string[] = [];
    for (const entry of entries) {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(entryPath);
      else if (entry.isFile()) files.push(entryPath);
    }
    // Files are read a batch at a time, which matters on slow disks, and counted in order, so the
    // place a hard-linked file is counted stays the same as reading them one by one.
    for (let start = 0; start < files.length; start += MEASURE_BATCH_SIZE) {
      const batch = files.slice(start, start + MEASURE_BATCH_SIZE);
      const results = await Promise.allSettled(batch.map((file) => lstat(file, { bigint: true })));
      results.forEach((result, index) => {
        if (result.status === "rejected") {
          // A file removed during the scan is gone, not unreadable.
          if ((result.reason as NodeJS.ErrnoException).code !== "ENOENT") total.partial = true;
          return;
        }
        const info = result.value;
        if (info.nlink > 1n) {
          const identity = `${info.dev}:${info.ino}`;
          if (linked.has(identity)) return;
          linked.add(identity);
        }
        const size = Number(info.size);
        total.bytes += size;
        total.files += 1;
        onFile?.({ path: batch[index]!, size, modifiedAt: info.mtime });
      });
    }
  }
  return total;
}

/**
 * Total size of the regular files under a directory, measured like Storage
 * does. Throws when part of it cannot be read, so a quota is never checked
 * against a lower bound.
 */
export async function measureDirectory(directory: string): Promise<number> {
  const { bytes, partial } = await measureTree(directory);
  if (partial) throw new WispBackendError("internal_error", "The workspace could not be fully read.", true);
  return bytes;
}

/**
 * Throws when writing `incomingBytes` into a workspace would leave less than
 * the reserve free on its disk. It asks the operating system once and reads no
 * files, so it costs far less than measuring the workspace.
 */
export async function assertDiskReserve(
  workspaceDirectory: string,
  incomingBytes: number,
  /** How the message ends: what to free space before. */
  before: string,
  measureFreeDisk: (directory: string) => Promise<number> = freeDiskBytes,
): Promise<void> {
  const free = await measureFreeDisk(workspaceDirectory);
  if (free - incomingBytes < WORKSPACE_DISK_RESERVE_BYTES) {
    throw new WispBackendError("invalid_request", diskReserveMessage(free, before));
  }
}

function normalizeForComparison(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Validates and canonicalizes an external project directory path on the server.
 * The folder must already exist, be a real directory, not be the
 * filesystem root, and neither sit inside nor contain Wisp's own data directory.
 */
export async function validateProjectDirectory(rawPath: string, dataDirectory?: string): Promise<string> {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > MAX_PROJECT_DIRECTORY_LENGTH || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new WispBackendError("invalid_request", "Enter a valid folder path on the server.");
  }
  const expanded =
    trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")
      ? path.join(os.homedir(), trimmed.slice(1))
      : trimmed;
  if (!path.isAbsolute(expanded)) {
    throw new WispBackendError("invalid_request", "Enter an absolute folder path on the server.");
  }
  let canonical: string;
  try {
    canonical = await realpath(expanded);
  } catch {
    throw new WispBackendError("invalid_request", "That folder does not exist on the server.");
  }
  const info = await stat(canonical).catch(() => null);
  if (!info?.isDirectory()) {
    throw new WispBackendError("invalid_request", "That path is not a folder.");
  }
  if (path.dirname(canonical) === canonical) {
    throw new WispBackendError("invalid_request", "Choose a specific project folder instead of the filesystem root.");
  }
  if (dataDirectory) {
    const canonicalData = await realpath(dataDirectory).catch(() => path.resolve(dataDirectory));
    const dirCmp = normalizeForComparison(canonical);
    const dataCmp = normalizeForComparison(canonicalData);
    const insideData = dirCmp === dataCmp || dirCmp.startsWith(dataCmp + path.sep);
    const containsData = dataCmp.startsWith(dirCmp + path.sep);
    if (insideData || containsData) {
      throw new WispBackendError("invalid_request", "Choose a project folder outside Wisp's own data directory.");
    }
  }
  return canonical;
}

/**
 * Free space on the disk that holds `directory`, measured at its nearest
 * existing ancestor so a workspace that was never written to still has an answer.
 */
export async function freeDiskBytes(directory: string): Promise<number> {
  let current = directory;
  for (;;) {
    try {
      const { bavail, bsize } = await statfs(current);
      return Number(bavail) * Number(bsize);
    } catch (error) {
      const parent = path.dirname(current);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === current) {
        throw new WispBackendError("internal_error", "The free disk space could not be measured.", true);
      }
      current = parent;
    }
  }
}

export interface WorkspaceDirectories {
  workspaceDirectory: string;
  configDirectory: string;
  projectDirectory?: string | null;
}

/** A conversation's workspace and settings folder: the Wisp's settings, or the circle's. */
export interface ConversationWorkspaceDirectories {
  workspaceDirectory: string;
  settingsDirectory: string;
  projectDirectory?: string | null;
}

export interface WorkspaceServiceOptions {
  /** A Wisp's directories; throws for unknown conversations and circles. */
  resolveDirectories: (conversationId: string) => WorkspaceDirectories;
  /** Opens a local folder in the system file manager. */
  openPath: (directory: string) => Promise<void>;
  /** Asks the user to pick files; resolves with absolute paths, empty when dismissed. */
  selectFiles: () => Promise<ReadonlyArray<string>>;
  /** Asks the user to pick a local folder; resolves with the absolute path, or null when dismissed. */
  selectDirectory?: () => Promise<string | null>;
  /** Any conversation's workspace folders, circles included; throws for unknown conversations. Unset, only Wisps'. */
  resolveWorkspace?: (conversationId: string) => ConversationWorkspaceDirectories;
  /** Persists a conversation's optional bound project directory (`null` reverts to its managed workspace). */
  setProjectDirectory?: (conversationId: string, projectDirectory: string | null) => Promise<void>;
  /** Lists permanently authorized external project directories for a conversation. */
  listProjects?: (conversationId: string) => Promise<ReadonlyArray<WorkspaceProject>>;
  /** Persists an authorized external project directory for a conversation. */
  addProject?: (conversationId: string, project: { name: string; directory: string }) => Promise<WorkspaceProject>;
  /** Removes an authorized external project directory for a conversation. */
  removeProject?: (conversationId: string, projectId: string) => Promise<boolean>;
  /** Called after a conversation's bound project directory or authorized projects change so live agents can reload. */
  onProjectDirectoryChanged?: (conversationId: string) => Promise<void> | void;
  /** Wisp's own data directory, which external project folders must not overlap. */
  dataDirectory?: string;
  /** Free space on the disk holding a folder; defaults to asking the operating system. */
  freeDiskBytes?: (directory: string) => Promise<number>;
  /** Held while files are written into a conversation's workspace; throws while it is being cleaned. */
  acquireWrite?: (conversationId: string) => () => void;
  /** Folder that holds every Wisp's workspace, where a new Wisp's workspace is created. */
  workspaceRoot?: string;
  /** A step of a message in a conversation, stored or still in its running turn. */
  findStep?: (conversationId: string, messageId: string, stepId: string) => Promise<TurnItem | undefined>;
}

/**
 * Owns the user-facing side of each Wisp's or circle's workspace: opening it,
 * binding an optional project folder, reporting disk room, and copying
 * user-picked files into the workspace inbox.
 */
export class WorkspaceService {
  private readonly options: WorkspaceServiceOptions;
  private readonly fileLists = new Map<string, { at: number; files: Promise<ReadonlyArray<string>> }>();

  constructor(options: WorkspaceServiceOptions) {
    this.options = options;
  }

  async getView(conversationId: string): Promise<WorkspaceView> {
    const { workspaceDirectory, projectDirectory } = this.workspace(conversationId);
    const [freeBytes, projects] = await Promise.all([
      this.freeDiskBytes(workspaceDirectory),
      this.options.listProjects ? this.options.listProjects(conversationId) : Promise.resolve([]),
    ]);
    return {
      usedBytes: 0,
      quotaBytes: unlimitedWorkspaceRoom(0, freeBytes),
      maxQuotaBytes: largestQuota(freeBytes),
      unlimited: true,
      freeDiskBytes: freeBytes,
      projectDirectory: projectDirectory ?? null,
      projects,
    };
  }

  private freeDiskBytes(directory: string): Promise<number> {
    return (this.options.freeDiskBytes ?? freeDiskBytes)(directory);
  }

  /** The largest offered preset that fits on the workspace disk; kept for setup compatibility. */
  async newWorkspaceRoom(): Promise<number> {
    const { workspaceRoot } = this.options;
    if (!workspaceRoot)
      throw new WispBackendError("internal_error", "The free disk space could not be measured.", true);
    return largestQuota(await this.freeDiskBytes(workspaceRoot));
  }

  /**
   * Compatibility no-op for older clients: workspaces no longer enforce size
   * quotas and are bounded only by the disk reserve.
   */
  async setQuota(conversationId: string, quotaBytes: number | null): Promise<WorkspaceView> {
    if (quotaBytes !== null && !WORKSPACE_QUOTA_PRESETS.includes(quotaBytes)) {
      throw new WispBackendError("invalid_request", "Choose one of the offered workspace sizes.");
    }
    return this.getView(conversationId);
  }

  /**
   * Binds a Wisp or circle to an existing directory on the server, or clears
   * the binding (`null`) so it uses its managed workspace again.
   */
  async setProjectDirectory(conversationId: string, projectDirectory: string | null): Promise<WorkspaceView> {
    this.workspace(conversationId);
    if (!this.options.setProjectDirectory) {
      throw new WispBackendError("unavailable", "This server does not support project folders.");
    }
    const canonical =
      projectDirectory === null ? null : await validateProjectDirectory(projectDirectory, this.options.dataDirectory);
    await this.options.setProjectDirectory(conversationId, canonical);
    this.fileLists.delete(conversationId);
    await this.options.onProjectDirectoryChanged?.(conversationId);
    return this.getView(conversationId);
  }

  /** Opens a native folder picker on this computer and binds the chosen folder. */
  async pickProjectDirectory(conversationId: string): Promise<WorkspaceView> {
    this.workspace(conversationId);
    if (!this.options.selectDirectory) {
      throw new WispBackendError(
        "unavailable",
        "Folder picking is only available on this computer. Enter the server folder path instead.",
      );
    }
    const chosen = await this.options.selectDirectory();
    if (!chosen) return this.getView(conversationId);
    return this.setProjectDirectory(conversationId, chosen);
  }

  /** Authorizes an additional external project folder alongside the managed workspace. */
  async addProject(conversationId: string, directory: string, name?: string): Promise<WorkspaceView> {
    this.workspace(conversationId);
    if (!this.options.addProject || !this.options.listProjects) {
      throw new WispBackendError("unavailable", "This server does not support authorized project folders.");
    }
    const canonical = await validateProjectDirectory(directory, this.options.dataDirectory);
    const existing = await this.options.listProjects(conversationId);
    if (existing.length >= MAX_WORKSPACE_PROJECTS && !existing.some((entry) => entry.directory === canonical)) {
      throw new WispBackendError(
        "invalid_request",
        `At most ${MAX_WORKSPACE_PROJECTS} project folders can be authorized at once.`,
      );
    }
    const displayName = (name?.trim() || path.basename(canonical) || canonical).slice(0, 80);
    await this.options.addProject(conversationId, { name: displayName, directory: canonical });
    this.fileLists.delete(conversationId);
    await this.options.onProjectDirectoryChanged?.(conversationId);
    return this.getView(conversationId);
  }

  /** Shows a native folder picker on this computer and authorizes the chosen project folder. */
  async pickProject(conversationId: string): Promise<WorkspaceView> {
    this.workspace(conversationId);
    if (!this.options.selectDirectory) {
      throw new WispBackendError(
        "unavailable",
        "Folder picking is only available on this computer. Enter the server folder path instead.",
      );
    }
    const chosen = await this.options.selectDirectory();
    if (!chosen) return this.getView(conversationId);
    return this.addProject(conversationId, chosen);
  }

  /** Revokes authorization for an external project folder without modifying its files on disk. */
  async removeProject(conversationId: string, projectId: string): Promise<WorkspaceView> {
    this.workspace(conversationId);
    if (!this.options.removeProject) {
      throw new WispBackendError("unavailable", "This server does not support authorized project folders.");
    }
    await this.options.removeProject(conversationId, projectId);
    this.fileLists.delete(conversationId);
    await this.options.onProjectDirectoryChanged?.(conversationId);
    return this.getView(conversationId);
  }

  /** Opens an authorized external project folder in the system file manager. */
  async openProjectFolder(conversationId: string, projectId: string): Promise<void> {
    this.workspace(conversationId);
    const projects = this.options.listProjects ? await this.options.listProjects(conversationId) : [];
    const target = projects.find((entry) => entry.id === projectId);
    if (!target) throw new WispBackendError("not_found", "The project folder was not found.");
    await this.options.openPath(target.directory);
  }

  private workspace(conversationId: string): ConversationWorkspaceDirectories {
    if (this.options.resolveWorkspace) return this.options.resolveWorkspace(conversationId);
    const { workspaceDirectory, configDirectory, projectDirectory } = this.options.resolveDirectories(conversationId);
    return { workspaceDirectory, settingsDirectory: configDirectory, projectDirectory: projectDirectory ?? null };
  }

  async openWorkspace(conversationId: string): Promise<void> {
    const { workspaceDirectory, projectDirectory } = this.workspace(conversationId);
    if (!projectDirectory) await mkdir(workspaceDirectory, { recursive: true });
    await this.options.openPath(workspaceDirectory);
  }

  async openSkills(conversationId: string): Promise<void> {
    const { configDirectory } = this.options.resolveDirectories(conversationId);
    const skillsDirectory = path.join(configDirectory, SKILLS_DIRECTORY);
    await mkdir(skillsDirectory, { recursive: true });
    await this.options.openPath(skillsDirectory);
  }

  listSkills(conversationId: string): Promise<ReadonlyArray<SkillView>> {
    return this.skills(conversationId).list();
  }

  async deleteSkill(conversationId: string, name: string): Promise<ReadonlyArray<SkillView>> {
    const skills = this.skills(conversationId);
    await skills.delete(name);
    return skills.list();
  }

  /**
   * Saves a SKILL.md the user picked in settings. The user chose this file
   * themselves, so no approval card is shown, but replacing an existing skill
   * needs an explicit `replace`.
   */
  async importSkill(request: ImportSkillRequest): Promise<ReadonlyArray<SkillView>> {
    const skills = this.skills(request.conversationId);
    const { draft, contents } = parseSkillDocument(request.contents);
    if (!request.replace && (await skills.exists(draft.name))) {
      throw new WispBackendError("already_exists", `A skill named ${draft.name} already exists.`);
    }
    await skills.import(contents);
    return skills.list();
  }

  private skills(conversationId: string): SkillStore {
    const { configDirectory } = this.options.resolveDirectories(conversationId);
    return new SkillStore(path.join(configDirectory, SKILLS_DIRECTORY));
  }

  /**
   * The files in a conversation's workspace best matching what follows an `@` (see
   * `rankFilePaths`). The workspace's file list is kept for a few seconds, so
   * typing a query reads the disk once rather than at every key.
   */
  async searchFiles({ conversationId, query }: SearchWorkspaceFilesRequest): Promise<WorkspaceFileSearch> {
    const now = Date.now();
    // Lists of workspaces no longer searched, or of deleted conversations, are dropped rather than kept for good.
    for (const [id, list] of this.fileLists) if (now - list.at > FILE_LIST_LIFETIME_MS) this.fileLists.delete(id);
    let cached = this.fileLists.get(conversationId);
    if (!cached) {
      const { workspaceDirectory } = this.workspace(conversationId);
      const listAll = async (): Promise<ReadonlyArray<string>> => {
        const projects = this.options.listProjects ? await this.options.listProjects(conversationId) : [];
        const [workspaceFiles, ...projectFileLists] = await Promise.all([
          listWorkspaceFiles(workspaceDirectory),
          ...projects.map(async (project) => {
            const prefix = shortenHomePath(project.directory);
            const files = await listWorkspaceFiles(project.directory).catch(() => []);
            return [prefix, ...files.map((file) => `${prefix}/${file}`)];
          }),
        ]);
        return [...workspaceFiles, ...projectFileLists.flat()];
      };
      cached = { at: now, files: listAll() };
      this.fileLists.set(conversationId, cached);
      // A failed listing is not kept, so the next search tries again.
      cached.files.catch(() => this.fileLists.delete(conversationId));
    }
    const files = await cached.files;
    return { paths: rankFilePaths(files, query), empty: !files.length };
  }

  /**
   * The screenshot a browser step saved. The client names the step, never a
   * path: the path comes from the step the backend recorded, and must still
   * be a screenshot inside the conversation's workspace.
   */
  async readBrowserScreenshot({
    conversationId,
    messageId,
    stepId,
  }: BrowserScreenshotRequest): Promise<BrowserScreenshot> {
    const step = await this.options.findStep?.(conversationId, messageId, stepId);
    const relativePath = step?.type === "browser" ? step.screenshot : undefined;
    if (!relativePath || !isBrowserScreenshotPath(relativePath)) {
      throw new WispBackendError("not_found", "This step has no screenshot.");
    }
    const { workspaceDirectory } = this.workspace(conversationId);
    let file: string;
    try {
      file = (await resolveWorkspacePath(workspaceDirectory, relativePath, false)).canonicalPath;
    } catch {
      throw new WispBackendError("not_found", "The screenshot is no longer in the workspace.");
    }
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_SCREENSHOT_BYTES) {
      throw new WispBackendError("not_found", "The screenshot is no longer in the workspace.");
    }
    return { mimeType: "image/jpeg", data: (await readFile(file)).toString("base64") };
  }

  async attach(conversationId: string): Promise<AttachWorkspaceFilesResult> {
    const { workspaceDirectory } = this.workspace(conversationId);
    const selected = await this.options.selectFiles();
    if (!selected.length) return { files: [], workspace: await this.getView(conversationId) };
    const release = this.options.acquireWrite?.(conversationId);
    try {
      return await this.copyIntoInbox(conversationId, workspaceDirectory, selected);
    } finally {
      release?.();
    }
  }

  private async copyIntoInbox(
    conversationId: string,
    workspaceDirectory: string,
    selected: ReadonlyArray<string>,
  ): Promise<AttachWorkspaceFilesResult> {
    if (selected.length > MAX_ATTACHMENTS_PER_REQUEST) {
      throw new WispBackendError("invalid_request", `Attach at most ${MAX_ATTACHMENTS_PER_REQUEST} files at a time.`);
    }
    const sources: Array<{ source: string; size: number }> = [];
    for (const source of selected) {
      const info = await stat(source).catch(() => null);
      if (!info?.isFile()) {
        throw new WispBackendError("invalid_request", `${path.basename(source)} is not a readable file.`);
      }
      sources.push({ source, size: info.size });
    }
    await assertDiskReserve(
      workspaceDirectory,
      sources.reduce((sum, { size }) => sum + size, 0),
      "before adding more files",
      (directory) => this.freeDiskBytes(directory),
    );

    const inbox = await prepareInbox(workspaceDirectory);
    const files: WorkspaceAttachment[] = [];
    for (const { source, size } of sources) {
      const name = await copyWithUniqueName(source, inbox, safeFileName(path.basename(source)));
      files.push({ name, path: `${WORKSPACE_INBOX_DIRECTORY}/${name}`, size });
    }
    return { files, workspace: await this.getView(conversationId) };
  }

  /**
   * Writes a file sent by a device on another computer into the workspace
   * inbox. The bytes land in a hidden partial file and take their name only
   * once exactly `size` bytes arrived, so a Wisp never reads half a file.
   */
  async receive(
    conversationId: string,
    file: { name: string; size: number },
    content: AsyncIterable<Uint8Array>,
  ): Promise<WorkspaceAttachment> {
    const { workspaceDirectory } = this.workspace(conversationId);
    const release = this.options.acquireWrite?.(conversationId);
    try {
      return await this.writeUpload(workspaceDirectory, file, content);
    } finally {
      release?.();
    }
  }

  private async writeUpload(
    workspaceDirectory: string,
    file: { name: string; size: number },
    content: AsyncIterable<Uint8Array>,
  ): Promise<WorkspaceAttachment> {
    await assertDiskReserve(workspaceDirectory, file.size, "before adding more files", (directory) =>
      this.freeDiskBytes(directory),
    );
    const inbox = await prepareInbox(workspaceDirectory);
    const partial = path.join(inbox, `.upload-${randomUUID()}.partial`);
    const handle = await open(partial, "wx", 0o600);
    try {
      let received = 0;
      try {
        for await (const chunk of content) {
          received += chunk.byteLength;
          if (received > file.size) break;
          await handle.write(chunk);
        }
      } finally {
        await handle.close();
      }
      if (received !== file.size) {
        throw new WispBackendError("invalid_request", `${file.name} did not arrive complete. Try attaching it again.`);
      }
      const name = await linkWithUniqueName(partial, inbox, safeFileName(file.name));
      return { name, path: `${WORKSPACE_INBOX_DIRECTORY}/${name}`, size: file.size };
    } finally {
      await unlink(partial).catch(() => undefined);
    }
  }
}

/** The largest offered size a workspace can grow into with `roomBytes` of disk, never below the smallest. */
export function largestQuota(roomBytes: number): number {
  return WORKSPACE_QUOTA_PRESETS.filter((preset) => preset <= roomBytes).at(-1) ?? WORKSPACE_QUOTA_PRESETS[0]!;
}

/** The workspace folder that receives attachments, created on first use. */
async function prepareInbox(workspaceDirectory: string): Promise<string> {
  const inbox = path.join(workspaceDirectory, WORKSPACE_INBOX_DIRECTORY);
  await mkdir(inbox, { recursive: true });
  if (!(await lstat(inbox)).isDirectory()) {
    throw new WispBackendError("invalid_request", "The workspace inbox is not a folder.");
  }
  return inbox;
}

/** A single path segment safe on every platform, keeping the original name where possible. */
export function safeFileName(name: string): string {
  const cleaned = name
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, "_")
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "")
    .slice(0, 180);
  return cleaned || "attachment";
}

function copyWithUniqueName(source: string, directory: string, name: string): Promise<string> {
  // COPYFILE_EXCL never replaces an existing file, so concurrent copies cannot clobber each other.
  return placeWithUniqueName(
    directory,
    name,
    (target) => copyFile(source, target, constants.COPYFILE_EXCL),
    `Could not copy ${path.basename(source)} into the workspace.`,
  );
}

function linkWithUniqueName(partial: string, directory: string, name: string): Promise<string> {
  // Unlike a rename, a hard link never replaces an existing file.
  return placeWithUniqueName(
    directory,
    name,
    (target) => link(partial, target),
    `Could not save ${name} in the workspace.`,
  );
}

async function placeWithUniqueName(
  directory: string,
  name: string,
  place: (target: string) => Promise<void>,
  failure: string,
): Promise<string> {
  const extension = path.extname(name);
  const stem = name.slice(0, name.length - extension.length) || name;
  for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt += 1) {
    const candidate = attempt === 1 ? name : `${stem} (${attempt})${extension}`;
    try {
      await place(path.join(directory, candidate));
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new WispBackendError("invalid_request", failure);
    }
  }
  throw new WispBackendError("invalid_request", `Could not find a free name for ${name} in the workspace.`);
}

function shortenHomePath(directory: string): string {
  const home = os.homedir();
  const normalized = directory.replaceAll("\\", "/");
  const normalizedHome = home.replaceAll("\\", "/").replace(/\/+$/, "");
  if (normalized === normalizedHome) return "~";
  if (normalized.startsWith(`${normalizedHome}/`)) return `~${normalized.slice(normalizedHome.length)}`;
  return normalized;
}
