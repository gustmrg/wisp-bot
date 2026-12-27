import { randomUUID } from "node:crypto";
import { cp, mkdir, readdir, readFile, rename, stat } from "node:fs/promises";
import path from "node:path";

import { DEFAULT_WISP } from "../shared/default-wisp.js";
import type { SingleWispMigrationNotice, Wisp } from "../shared/conversations.js";
import { ARCHIVE_MANIFEST_FILE, type ArchiveManifest } from "../shared/storage.js";
import { writeFileAtomically } from "./atomic-file.js";
import type { ConversationProjectRecord, ConversationStore } from "./conversation-store.js";
import { exportMemoryMarkdown, type MemoryStore } from "./memory/index.js";
import { SKILLS_DIRECTORY } from "./workspace-service.js";
import type { ConversationRecord, WispRecord } from "./workspace-actions.js";

export const SINGLE_WISP_MIGRATED_KEY = "single_wisp_migrated";
export const SINGLE_WISP_MIGRATION_NOTICE_KEY = "single_wisp_migration_notice";
export const MIGRATED_WISPS_EXPORT_DIR = "migrated-wisps";

const NEW_WISP_PREVIEW = "Ready for the first task.";
const PLUGIN_RANK: Record<string, number> = { none: 0, read: 1, write: 2 };

export interface SingleWispMigrationContext {
  dataDirectory: string;
  workspaceRoot: string;
  configRoot: string;
  sessionRoot: string;
  deletedRoot: string;
  store: ConversationStore;
  memory: MemoryStore;
  wisps: Readonly<Record<string, WispRecord>>;
  conversations: Readonly<Record<string, ConversationRecord>>;
  now: () => Date;
  createId: () => string;
}

export interface SingleWispMigrationOutcome {
  migrated: boolean;
  grantsChanged: boolean;
  notice?: SingleWispMigrationNotice;
  wisps: Record<string, WispRecord>;
  conversations: Record<string, ConversationRecord>;
}

/** Whether a stored Wisp matches the legacy multi-Wisp team-builder Chief. */
export function isLegacyChiefWisp(wisp: Pick<Wisp, "name" | "role" | "soul">): boolean {
  const name = wisp.name.trim().toLowerCase();
  const role = wisp.role.trim().toLowerCase();
  if (name === "chief" && role === "team builder") return true;
  return wisp.soul.includes("build their team of Wisps");
}

/** Parses a persisted migration notice from `meta`, returning undefined when absent or malformed. */
export function parseMigrationNotice(raw: string | undefined): SingleWispMigrationNotice | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed.migratedAt !== "string" ||
      typeof parsed.previousWispCount !== "number" ||
      typeof parsed.previousCircleCount !== "number" ||
      typeof parsed.migratedSkillCount !== "number" ||
      typeof parsed.pausedJobCount !== "number" ||
      typeof parsed.pausedTriggerCount !== "number" ||
      typeof parsed.importedProjectCount !== "number" ||
      typeof parsed.exportDirectory !== "string"
    ) {
      return undefined;
    }
    return {
      migratedAt: parsed.migratedAt,
      previousWispCount: parsed.previousWispCount,
      previousCircleCount: parsed.previousCircleCount,
      migratedSkillCount: parsed.migratedSkillCount,
      pausedJobCount: parsed.pausedJobCount,
      pausedTriggerCount: parsed.pausedTriggerCount,
      importedProjectCount: parsed.importedProjectCount,
      exportDirectory: parsed.exportDirectory,
    };
  } catch {
    return undefined;
  }
}

/**
 * Upgrades an established pre-single-Wisp environment into the single-Wisp
 * architecture idempotently, keeping all legacy SQLite tables intact so
 * `MIN_READER_VERSION` stays unchanged.
 */
export async function runSingleWispMigration(context: SingleWispMigrationContext): Promise<SingleWispMigrationOutcome> {
  const { store } = context;
  const currentWisps = { ...context.wisps };
  const currentConversations = { ...context.conversations };
  if (!store.isEstablished()) {
    return { migrated: false, grantsChanged: false, wisps: currentWisps, conversations: currentConversations };
  }
  if (store.getMeta(SINGLE_WISP_MIGRATED_KEY) === "1") {
    return {
      migrated: false,
      grantsChanged: false,
      notice: parseMigrationNotice(store.getMeta(SINGLE_WISP_MIGRATION_NOTICE_KEY)),
      wisps: currentWisps,
      conversations: currentConversations,
    };
  }

  const wispRecords = Object.values(currentWisps);
  const conversationRecords = Object.values(currentConversations);
  const circles = conversationRecords.filter(({ chat }) => chat.kind === "circle");
  const nowIso = context.now().toISOString();

  // An established store with nothing in it yet (e.g. before onboarding finishes): mark migrated.
  if (wispRecords.length === 0 && circles.length === 0) {
    store.transaction(() => {
      store.setMeta(SINGLE_WISP_MIGRATED_KEY, "1");
    });
    return { migrated: false, grantsChanged: false, wisps: currentWisps, conversations: currentConversations };
  }

  // Case 1: Single customized non-Chief Wisp and no circles — promote in place without losing history.
  if (wispRecords.length === 1 && circles.length === 0 && !isLegacyChiefWisp(wispRecords[0]!.wisp)) {
    const only = wispRecords[0]!;
    const legacyDirs = store.readAllLegacyProjectDirectories();
    const projects = buildProjectRecords(only.wisp.id, legacyDirs, nowIso, context.createId);
    store.transaction(() => {
      for (const project of projects) store.putConversationProject(project);
      store.setMeta(SINGLE_WISP_MIGRATED_KEY, "1");
    });
    return { migrated: true, grantsChanged: false, wisps: currentWisps, conversations: currentConversations };
  }

  // Case 2: Multiple Wisps, circles, or only Chief — create a clean generalist Wisp and migrate modular assets.
  const newWispId = context.createId();
  const newStorageId = context.createId();
  const newSessionId = context.createId();
  const newWispRecord: WispRecord = {
    wisp: {
      id: newWispId,
      name: DEFAULT_WISP.name,
      role: DEFAULT_WISP.role,
      soul: DEFAULT_WISP.soul,
      appearance: { ...DEFAULT_WISP.appearance },
      ...(DEFAULT_WISP.color ? { color: DEFAULT_WISP.color } : {}),
    },
    storageId: newStorageId,
    modelOverride: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const newConversationRecord: ConversationRecord = {
    chat: {
      id: newWispId,
      kind: "wisp",
      wispId: newWispId,
      notifyOnUpdatesEnabled: true,
      preview: NEW_WISP_PREVIEW,
      lastActivityAt: nowIso,
    },
    storageId: newStorageId,
    sessions: {
      [newWispId]: { sessionId: newSessionId, piSessionId: null, piSessionFile: null },
    },
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const newWorkspaceDir = path.join(context.workspaceRoot, newStorageId);
  const newConfigDir = path.join(context.configRoot, newStorageId);
  const newSessionDir = path.join(context.sessionRoot, newSessionId);
  await Promise.all([
    mkdir(newWorkspaceDir, { recursive: true }),
    mkdir(newConfigDir, { recursive: true }),
    mkdir(newSessionDir, { recursive: true }),
  ]);

  // 1. Export each previous Wisp's SOUL.md and active wisp-scoped MEMORY.md into migrated-wisps/<slug>/.
  const slugs = assignUniqueSlugs(wispRecords);
  await exportLegacyWispReferences(wispRecords, slugs, newWorkspaceDir, context.memory);

  // 2. Copy all skills from previous Wisps into the new Wisp's skills directory (prefixing on name collision).
  const migratedSkillCount = await migrateSkills(wispRecords, slugs, context.configRoot, newConfigDir);

  // 3. Import all bound external project folders from previous Wisps and circles.
  const legacyDirs = store.readAllLegacyProjectDirectories();
  const importedProjects = buildProjectRecords(newWispId, legacyDirs, nowIso, context.createId);

  // 4. Conservatively union plugin and MCP grants from previous Wisps (never inheriting auto-approve).
  const oldStorageIds = wispRecords.map((record) => record.storageId);
  const pluginsChanged = await mergePluginGrants(context.dataDirectory, oldStorageIds, newStorageId);
  const mcpChanged = await mergeMcpGrants(context.dataDirectory, oldStorageIds, newStorageId);

  // 5. Commit SQLite state atomically: insert new Wisp, import projects, reassign jobs/triggers as paused, delete old rows.
  const originNames = new Map<string, string>(wispRecords.map((record) => [record.wisp.id, record.wisp.name]));
  let pausedJobCount = 0;
  let pausedTriggerCount = 0;
  let notice: SingleWispMigrationNotice | undefined;
  store.transaction(() => {
    store.putWisp(newWispRecord);
    store.putConversation(newConversationRecord);
    for (const project of importedProjects) store.putConversationProject(project);
    pausedJobCount = store.reassignJobsToConversation(newWispId, originNames, nowIso);
    pausedTriggerCount = store.reassignTriggersToConversation(newWispId, originNames, nowIso);
    store.deleteLegacyMultiWispData(newWispId);
    store.setInitialized(true);
    notice = {
      migratedAt: nowIso,
      previousWispCount: wispRecords.length,
      previousCircleCount: circles.length,
      migratedSkillCount,
      pausedJobCount,
      pausedTriggerCount,
      importedProjectCount: importedProjects.length,
      exportDirectory: MIGRATED_WISPS_EXPORT_DIR,
    };
    store.setMeta(SINGLE_WISP_MIGRATED_KEY, "1");
    store.setMeta(SINGLE_WISP_MIGRATION_NOTICE_KEY, JSON.stringify(notice));
  });

  // 6. Archive previous managed workspace folders safely (never deleting external project folders).
  await archiveLegacyWorkspaces(conversationRecords, wispRecords, context.workspaceRoot, context.deletedRoot, nowIso);

  return {
    migrated: true,
    grantsChanged: pluginsChanged || mcpChanged,
    notice,
    wisps: { [newWispId]: newWispRecord },
    conversations: { [newWispId]: newConversationRecord },
  };
}

function slugify(value: string): string {
  const cleaned = value
    .normalize("NFKD")
    .replace(/[^\p{ASCII}]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || "wisp";
}

function assignUniqueSlugs(records: ReadonlyArray<WispRecord>): Map<string, string> {
  const used = new Set<string>();
  const map = new Map<string, string>();
  for (const record of records) {
    const base = slugify(record.wisp.name);
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
    used.add(candidate);
    map.set(record.wisp.id, candidate);
  }
  return map;
}

function buildProjectRecords(
  targetConversationId: string,
  legacyDirs: ReadonlyArray<{ conversationId: string; projectDirectory: string }>,
  createdAt: string,
  createId: () => string,
): ConversationProjectRecord[] {
  const seen = new Set<string>();
  const results: ConversationProjectRecord[] = [];
  for (const entry of legacyDirs) {
    const trimmed = entry.projectDirectory.trim();
    if (!trimmed) continue;
    const normalized = path.resolve(trimmed);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    const name = path.basename(normalized) || normalized;
    results.push({
      id: createId(),
      conversationId: targetConversationId,
      name: name.slice(0, 80),
      directory: normalized,
      createdAt,
    });
  }
  return results;
}

async function exportLegacyWispReferences(
  records: ReadonlyArray<WispRecord>,
  slugs: ReadonlyMap<string, string>,
  newWorkspaceDir: string,
  memory: MemoryStore,
): Promise<void> {
  const exportRoot = path.join(newWorkspaceDir, MIGRATED_WISPS_EXPORT_DIR);
  for (const record of records) {
    const slug = slugs.get(record.wisp.id) ?? "wisp";
    const soul = record.wisp.soul.trim();
    const activeMemory = memory.active(record.wisp.id).filter((entry) => entry.scope === "wisp");
    if (!soul && activeMemory.length === 0) continue;
    const targetDir = path.join(exportRoot, slug);
    await mkdir(targetDir, { recursive: true });
    if (soul) {
      const header = `# ${record.wisp.name}${record.wisp.role ? ` (${record.wisp.role})` : ""}\n\n`;
      await writeFileAtomically(path.join(targetDir, "SOUL.md"), `${header}${soul}\n`);
    }
    if (activeMemory.length > 0) {
      await writeFileAtomically(path.join(targetDir, "MEMORY.md"), exportMemoryMarkdown("wisp", activeMemory));
    }
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function migrateSkills(
  records: ReadonlyArray<WispRecord>,
  slugs: ReadonlyMap<string, string>,
  configRoot: string,
  newConfigDir: string,
): Promise<number> {
  const targetSkillsDir = path.join(newConfigDir, SKILLS_DIRECTORY);
  const taken = new Set<string>();
  let copied = 0;

  for (const record of records) {
    const sourceSkillsDir = path.join(configRoot, record.storageId, SKILLS_DIRECTORY);
    if (!(await pathExists(sourceSkillsDir))) continue;
    let entries;
    try {
      entries = await readdir(sourceSkillsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const slug = slugs.get(record.wisp.id) ?? "wisp";
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skillFile = path.join(sourceSkillsDir, entry.name, "SKILL.md");
      if (!(await pathExists(skillFile))) continue;
      await mkdir(targetSkillsDir, { recursive: true });
      let targetName = entry.name;
      if (taken.has(targetName) || (await pathExists(path.join(targetSkillsDir, targetName)))) {
        const prefixed = `${slug}-${entry.name}`.slice(0, 64);
        targetName = prefixed;
        let index = 2;
        while (taken.has(targetName) || (await pathExists(path.join(targetSkillsDir, targetName)))) {
          targetName = `${prefixed.slice(0, 58)}-${index}`;
          index += 1;
        }
      }
      await cp(path.join(sourceSkillsDir, entry.name), path.join(targetSkillsDir, targetName), { recursive: true });
      taken.add(targetName);
      copied += 1;
    }
  }
  return copied;
}

async function mergePluginGrants(
  dataDirectory: string,
  oldStorageIds: ReadonlyArray<string>,
  newStorageId: string,
): Promise<boolean> {
  const filePath = path.join(dataDirectory, "plugins.json");
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>;
  } catch {
    return false;
  }
  const grants = (raw.grants && typeof raw.grants === "object" ? raw.grants : {}) as Record<
    string,
    Record<string, string>
  >;
  const webProviders = (raw.webProviders && typeof raw.webProviders === "object" ? raw.webProviders : {}) as Record<
    string,
    Record<string, unknown>
  >;
  const alwaysAllowed = (raw.alwaysAllowed && typeof raw.alwaysAllowed === "object" ? raw.alwaysAllowed : {}) as Record<
    string,
    unknown
  >;

  const mergedGrants: Record<string, string> = {};
  const mergedWeb: Record<string, unknown> = {};
  let touched = false;

  for (const oldId of oldStorageIds) {
    const oldGrant = grants[oldId];
    if (oldGrant && typeof oldGrant === "object") {
      touched = true;
      for (const [pluginId, access] of Object.entries(oldGrant)) {
        const currentRank = PLUGIN_RANK[mergedGrants[pluginId] ?? "none"] ?? 0;
        const incomingRank = PLUGIN_RANK[access] ?? 0;
        if (incomingRank > currentRank) mergedGrants[pluginId] = access;
      }
      delete grants[oldId];
    }
    const oldWeb = webProviders[oldId];
    if (oldWeb && typeof oldWeb === "object") {
      touched = true;
      for (const [capability, provider] of Object.entries(oldWeb)) {
        if (provider != null && mergedWeb[capability] === undefined) mergedWeb[capability] = provider;
      }
      delete webProviders[oldId];
    }
    if (oldId in alwaysAllowed) {
      touched = true;
      delete alwaysAllowed[oldId];
    }
  }

  if (!touched) return false;
  if (Object.keys(mergedGrants).length > 0) grants[newStorageId] = mergedGrants;
  if (Object.keys(mergedWeb).length > 0) webProviders[newStorageId] = mergedWeb;
  // Never auto-inherit alwaysAllowed (Write without asking) across a migration.
  delete alwaysAllowed[newStorageId];

  const next = {
    ...raw,
    revision: randomUUID(),
    grants,
    webProviders,
    alwaysAllowed,
  };
  await writeFileAtomically(filePath, JSON.stringify(next, null, 2));
  return true;
}

async function mergeMcpGrants(
  dataDirectory: string,
  oldStorageIds: ReadonlyArray<string>,
  newStorageId: string,
): Promise<boolean> {
  const filePath = path.join(dataDirectory, "mcp-servers.json");
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>;
  } catch {
    return false;
  }
  const grants = (raw.grants && typeof raw.grants === "object" ? raw.grants : {}) as Record<
    string,
    Record<string, string>
  >;
  const alwaysAllowed = (raw.alwaysAllowed && typeof raw.alwaysAllowed === "object" ? raw.alwaysAllowed : {}) as Record<
    string,
    unknown
  >;

  const mergedGrants: Record<string, string> = {};
  let touched = false;

  for (const oldId of oldStorageIds) {
    const oldGrant = grants[oldId];
    if (oldGrant && typeof oldGrant === "object") {
      touched = true;
      for (const [serverId, access] of Object.entries(oldGrant)) {
        // Conservatively downgrade allow_all to use (requires approval) on migration.
        if (access === "use" || access === "allow_all") mergedGrants[serverId] = "use";
      }
      delete grants[oldId];
    }
    if (oldId in alwaysAllowed) {
      touched = true;
      delete alwaysAllowed[oldId];
    }
  }

  if (!touched) return false;
  if (Object.keys(mergedGrants).length > 0) grants[newStorageId] = mergedGrants;
  delete alwaysAllowed[newStorageId];

  const next = {
    ...raw,
    revision: randomUUID(),
    grants,
    alwaysAllowed,
  };
  await writeFileAtomically(filePath, JSON.stringify(next, null, 2));
  return true;
}

async function archiveLegacyWorkspaces(
  conversations: ReadonlyArray<ConversationRecord>,
  wisps: ReadonlyArray<WispRecord>,
  workspaceRoot: string,
  deletedRoot: string,
  deletedAt: string,
): Promise<void> {
  const wispNames = new Map(wisps.map((record) => [record.wisp.id, record.wisp.name]));
  const stamp = deletedAt.replace(/[:.]/g, "-");

  for (const record of conversations) {
    const sourceWorkspace = path.join(workspaceRoot, record.storageId);
    if (!(await pathExists(sourceWorkspace))) continue;
    // Skip empty workspace folders so we don't clutter deleted-conversations with empty dirs.
    try {
      const entries = await readdir(sourceWorkspace);
      if (entries.length === 0) continue;
    } catch {
      continue;
    }
    const name =
      record.chat.kind === "wisp" ? (wispNames.get(record.chat.wispId) ?? "Wisp") : record.chat.name || "Circle";
    const archiveDir = path.join(deletedRoot, `${stamp}-${slugify(name)}-${record.storageId.slice(0, 8)}`);
    await mkdir(archiveDir, { recursive: true });
    await rename(sourceWorkspace, path.join(archiveDir, "workspace"));
    const manifest: ArchiveManifest = {
      name,
      kind: record.chat.kind,
      archivedAt: deletedAt,
    };
    await writeFileAtomically(path.join(archiveDir, ARCHIVE_MANIFEST_FILE), JSON.stringify(manifest));
  }
}
