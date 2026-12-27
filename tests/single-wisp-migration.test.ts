import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { ConversationRepository } from "../backend/conversation-repository.js";
import { ConversationStore } from "../backend/conversation-store.js";
import { MemoryStore } from "../backend/memory/index.js";
import {
  MIGRATED_WISPS_EXPORT_DIR,
  SINGLE_WISP_MIGRATED_KEY,
  SINGLE_WISP_MIGRATION_NOTICE_KEY,
} from "../backend/single-wisp-migration.js";
import { WISP_CONFIG_DIRECTORY } from "../backend/storage-layout.js";
import type { ConversationRecord, WispRecord } from "../backend/workspace-actions.js";
import { DEFAULT_WISP } from "../shared/default-wisp.js";
import type { Job } from "../shared/jobs.js";
import type { Trigger } from "../shared/triggers.js";
import { DEFAULT_WISP_APPEARANCE } from "../shared/wisp-appearance.js";

async function scratchDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "wisp-v25-migration-"));
}

function makeWisp(id: string, name: string, overrides: Partial<WispRecord["wisp"]> = {}): WispRecord {
  return {
    wisp: {
      id,
      name,
      role: "",
      soul: `Soul of ${name}`,
      appearance: DEFAULT_WISP_APPEARANCE,
      ...overrides,
    },
    storageId: `${id}-storage`,
    modelOverride: null,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
  };
}

function makeConversation(id: string, projectDirectory?: string): ConversationRecord {
  return {
    chat: {
      id,
      kind: "wisp",
      wispId: id,
      notifyOnUpdatesEnabled: true,
      preview: "Hello",
      lastActivityAt: "2026-09-01T00:00:00.000Z",
    },
    storageId: `${id}-storage`,
    sessions: { [id]: { sessionId: `${id}-session`, piSessionId: null, piSessionFile: null } },
    ...(projectDirectory ? { projectDirectory } : {}),
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
  };
}

function makeCircle(id: string, memberIds: string[], projectDirectory?: string): ConversationRecord {
  return {
    chat: {
      id,
      kind: "circle",
      name: "Core Team",
      label: "core",
      description: "Shared circle",
      memberIds,
      notifyOnUpdatesEnabled: true,
      preview: "Circle chat",
    },
    storageId: `${id}-storage`,
    sessions: {},
    ...(projectDirectory ? { projectDirectory } : {}),
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
  };
}

function makeJob(id: string, conversationId: string, title: string): Job {
  return {
    id,
    conversationId,
    title,
    instructions: "Do work.",
    skills: [],
    tools: [],
    schedule: { kind: "daily", time: "09:00" },
    timeZone: "UTC",
    nextRunAt: "2026-10-01T10:00:00.000Z",
    state: "",
    runCount: 0,
    consecutiveFailures: 0,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
  };
}

function makeTrigger(id: string, conversationId: string, title: string): Trigger {
  return {
    id,
    conversationId,
    title,
    pluginId: "webhook",
    triggerId: "webhook_received",
    config: {},
    configSummary: "Webhook",
    intervalMs: 300_000,
    instructions: "Handle webhook.",
    skills: [],
    tools: [],
    bootstrapped: true,
    state: "",
    consecutivePollFailures: 0,
    consecutiveRunFailures: 0,
    runCount: 0,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
  };
}

function readMeta(dbFile: string): Record<string, string> {
  const db = new DatabaseSync(dbFile);
  try {
    const rows = db.prepare("SELECT key, value FROM meta").all() as Array<{ key: string; value: string }>;
    return Object.fromEntries(rows.map((row) => [row.key, row.value]));
  } finally {
    db.close();
  }
}

function listTables(dbFile: string): string[] {
  const db = new DatabaseSync(dbFile);
  try {
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{
      name: string;
    }>;
    return rows.map((row) => row.name);
  } finally {
    db.close();
  }
}

describe("v25 single-Wisp migration", () => {
  it("promotes a single customized non-Chief Wisp in place, keeping history and importing its project directory", async () => {
    const dir = await scratchDir();
    const dbFile = path.join(dir, "conversations.sqlite");
    const projectDir = path.join(dir, "my-repo");
    await mkdir(projectDir, { recursive: true });

    const store = ConversationStore.open(dbFile);
    store.transaction(() => {
      store.replaceAll({
        initialized: true,
        wisps: { atlas: makeWisp("atlas", "Atlas", { role: "Coder" }) },
        conversations: { atlas: makeConversation("atlas", projectDir) },
      });
      store.putMessages("atlas", [{ id: "m1", type: "outgoing", text: "Hello Atlas", status: "complete" }]);
    });
    store.close();
    // Downgrade meta marker to v24 so upgrade runs directly from v24 -> v25.
    const rawDb = new DatabaseSync(dbFile);
    rawDb.exec("UPDATE meta SET value = '24' WHERE key = 'store_version'");
    rawDb.close();

    const repo = new ConversationRepository({ dataDirectory: dir });
    await repo.load();

    expect(Object.keys(repo.readWisps())).toEqual(["atlas"]);
    expect(repo.getMigrationNotice()).toBeUndefined();
    const page = await repo.getMessagePage({ conversationId: "atlas", page: "latest" });
    expect(page.messages).toHaveLength(1);
    const projects = await repo.listProjects("atlas");
    expect(projects).toHaveLength(1);
    expect(projects[0]!.directory).toBe(path.resolve(projectDir));

    const meta = readMeta(dbFile);
    expect(meta.store_version).toBe("25");
    expect(meta.min_reader_version).toBe("12");
    expect(meta[SINGLE_WISP_MIGRATED_KEY]).toBe("1");
    await repo.close();
  });

  it("migrates multi-Wisp + Circle v24 environment cleanly: exports souls/memory, copies colliding skills, pauses jobs/triggers, unions grants conservatively, archives workspaces, and keeps legacy tables", async () => {
    const dir = await scratchDir();
    const dbFile = path.join(dir, "conversations.sqlite");
    const repoA = path.join(dir, "project-a");
    const repoB = path.join(dir, "project-b");
    await Promise.all([mkdir(repoA, { recursive: true }), mkdir(repoB, { recursive: true })]);

    const dev = makeWisp("dev", "Dev", { role: "Engineer", soul: "Writes TypeScript." });
    const ops = makeWisp("ops", "Ops", { role: "SRE", soul: "Monitors servers." });
    const store = ConversationStore.open(dbFile);
    store.transaction(() => {
      store.replaceAll({
        initialized: true,
        wisps: { dev, ops },
        conversations: {
          dev: makeConversation("dev", repoA),
          ops: makeConversation("ops"),
          team: makeCircle("team", ["dev", "ops"], repoB),
        },
      });
      store.putJob(makeJob("job-1", "dev", "Daily lint"));
      store.putTrigger(makeTrigger("trig-1", "ops", "Alert hook"));
    });
    store.close();

    // Seed wisp-scoped memory for Dev in the same SQLite database.
    const memDb = new DatabaseSync(dbFile);
    const memory = MemoryStore.open(memDb);
    memory.apply([{ op: "add", scope: "wisp", text: "Prefers strict TypeScript." }], {
      wispId: "dev",
      source: "owner",
    });
    memDb.close();

    // Seed colliding skills for Dev and Ops.
    const devSkill = path.join(dir, WISP_CONFIG_DIRECTORY, dev.storageId, "skills", "deploy");
    const opsSkill = path.join(dir, WISP_CONFIG_DIRECTORY, ops.storageId, "skills", "deploy");
    await Promise.all([mkdir(devSkill, { recursive: true }), mkdir(opsSkill, { recursive: true })]);
    await writeFile(path.join(devSkill, "SKILL.md"), "---\nname: deploy\ndescription: Dev deploy\n---\nDev steps");
    await writeFile(path.join(opsSkill, "SKILL.md"), "---\nname: deploy\ndescription: Ops deploy\n---\nOps steps");

    // Seed managed workspace files for Dev.
    const devWorkspace = path.join(dir, "workspaces", dev.storageId);
    await mkdir(devWorkspace, { recursive: true });
    await writeFile(path.join(devWorkspace, "notes.txt"), "old dev notes");

    // Seed plugins.json & mcp-servers.json with alwaysAllowed/allow_all to verify conservative union.
    await writeFile(
      path.join(dir, "plugins.json"),
      JSON.stringify({
        schemaVersion: 1,
        revision: "rev-1",
        enabled: { linear: true, gmail: true },
        grants: {
          [dev.storageId]: { linear: "write", gmail: "read" },
          [ops.storageId]: { linear: "read" },
        },
        webProviders: {},
        defaultProviders: {},
        alwaysAllowed: { [dev.storageId]: { linear: "all" } },
      }),
    );
    await writeFile(
      path.join(dir, "mcp-servers.json"),
      JSON.stringify({
        schemaVersion: 2,
        revision: "rev-2",
        servers: {},
        grants: {
          [dev.storageId]: { github: "allow_all" },
          [ops.storageId]: { jira: "use" },
        },
        alwaysAllowed: { [dev.storageId]: { github: { create_issue: "fp-1" } } },
      }),
    );

    // Simulate v18 database jumping straight to v25.
    const rawDb = new DatabaseSync(dbFile);
    rawDb.exec("UPDATE meta SET value = '18' WHERE key = 'store_version'");
    rawDb.close();

    const repo = new ConversationRepository({ dataDirectory: dir });
    await repo.load();

    // Only one fresh generalist Wisp remains.
    const wisps = Object.values(repo.readWisps());
    expect(wisps).toHaveLength(1);
    const single = wisps[0]!;
    expect(single.name).toBe(DEFAULT_WISP.name);
    expect(Object.keys(repo.readChats())).toEqual([single.id]);

    // Migration notice is populated and persists until dismissed.
    const notice = repo.getMigrationNotice();
    expect(notice).toMatchObject({
      previousWispCount: 2,
      previousCircleCount: 1,
      migratedSkillCount: 2,
      pausedJobCount: 1,
      pausedTriggerCount: 1,
      importedProjectCount: 2,
      exportDirectory: MIGRATED_WISPS_EXPORT_DIR,
    });

    // Projects imported from both Wisp and Circle.
    const projects = await repo.listProjects(single.id);
    expect(projects.map((p) => p.directory).sort()).toEqual([path.resolve(repoA), path.resolve(repoB)].sort());

    // Jobs and triggers reassigned and paused.
    const jobs = await repo.readJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ conversationId: single.id, title: "[Dev] Daily lint" });
    expect(jobs[0]!.paused?.reason).toBe("person");

    const triggers = await repo.readTriggers();
    expect(triggers).toHaveLength(1);
    expect(triggers[0]).toMatchObject({ conversationId: single.id, title: "[Ops] Alert hook" });
    expect(triggers[0]!.paused?.reason).toBe("person");

    // Skills copied with collision resolution.
    const newStorageId = repo.getWispStorageId(single.id);
    const skillDirs = (await readdir(path.join(dir, WISP_CONFIG_DIRECTORY, newStorageId, "skills"))).sort();
    expect(skillDirs).toEqual(["deploy", "ops-deploy"]);

    // SOUL.md and MEMORY.md exported into migrated-wisps/.
    const exportRoot = path.join(repo.getWorkspaceDirectory(single.id), MIGRATED_WISPS_EXPORT_DIR);
    expect(await readFile(path.join(exportRoot, "dev", "SOUL.md"), "utf8")).toContain("Writes TypeScript.");
    expect(await readFile(path.join(exportRoot, "dev", "MEMORY.md"), "utf8")).toContain("Prefers strict TypeScript.");
    expect(await readFile(path.join(exportRoot, "ops", "SOUL.md"), "utf8")).toContain("Monitors servers.");

    // Plugin and MCP grants conservatively unioned without auto-approve.
    expect(repo.didMigrateSingleWispGrants()).toBe(true);
    const pluginsJson = JSON.parse(await readFile(path.join(dir, "plugins.json"), "utf8"));
    expect(pluginsJson.grants).toEqual({ [newStorageId]: { linear: "write", gmail: "read" } });
    expect(pluginsJson.alwaysAllowed).toEqual({});

    const mcpJson = JSON.parse(await readFile(path.join(dir, "mcp-servers.json"), "utf8"));
    expect(mcpJson.grants).toEqual({ [newStorageId]: { github: "use", jira: "use" } });
    expect(mcpJson.alwaysAllowed).toEqual({});

    // Old managed workspace archived (not deleted).
    const archived = await readdir(path.join(dir, "deleted-conversations"));
    expect(archived).toHaveLength(1);
    expect(
      await readFile(path.join(dir, "deleted-conversations", archived[0]!, "workspace", "notes.txt"), "utf8"),
    ).toBe("old dev notes");

    // Backup file created, legacy tables kept intact, MIN_READER_VERSION stays 12.
    await expect(stat(`${dbFile}.v18.backup`)).resolves.toBeTruthy();
    const tables = listTables(dbFile);
    expect(tables).toContain("circle_members");
    expect(tables).toContain("circle_responders");
    expect(tables).toContain("conversation_project_directories");
    expect(tables).toContain("conversation_projects");
    const meta = readMeta(dbFile);
    expect(meta.store_version).toBe("25");
    expect(meta.min_reader_version).toBe("12");

    // Dismissing notice removes it cleanly.
    await repo.dismissMigrationNotice();
    expect(repo.getMigrationNotice()).toBeUndefined();
    expect(readMeta(dbFile)[SINGLE_WISP_MIGRATION_NOTICE_KEY]).toBeUndefined();

    // Reopening is idempotent and does not re-migrate.
    await repo.close();
    const reopened = new ConversationRepository({ dataDirectory: dir });
    await reopened.load();
    expect(Object.keys(reopened.readWisps())).toEqual([single.id]);
    expect(reopened.getMigrationNotice()).toBeUndefined();
    await reopened.close();
  });

  it("replaces a legacy standalone Chief Wisp with the new generalist DEFAULT_WISP", async () => {
    const dir = await scratchDir();
    const dbFile = path.join(dir, "conversations.sqlite");
    const chief = makeWisp("chief-id", "Chief", {
      role: "Team builder",
      soul: "Chief helps the user build their team of Wisps.",
    });
    const store = ConversationStore.open(dbFile);
    store.transaction(() => {
      store.replaceAll({
        initialized: true,
        wisps: { "chief-id": chief },
        conversations: { "chief-id": makeConversation("chief-id") },
      });
    });
    store.close();

    const repo = new ConversationRepository({ dataDirectory: dir });
    await repo.load();
    const wisps = Object.values(repo.readWisps());
    expect(wisps).toHaveLength(1);
    expect(wisps[0]!.name).toBe(DEFAULT_WISP.name);
    expect(wisps[0]!.soul).toBe(DEFAULT_WISP.soul);
    await repo.close();
  });
});
