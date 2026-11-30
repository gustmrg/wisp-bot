import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { loadProjectInstructions, WispSessionBuilder } from "../backend/wisp-session-plan.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

describe("loadProjectInstructions", () => {
  it("loads AGENTS.md and CLAUDE.md from a project directory root with safety framing", async () => {
    const project = await makeTempDir("wisp-project-ctx-");
    await writeFile(path.join(project, "AGENTS.md"), "Use pnpm test before opening a PR.\n", "utf8");
    await writeFile(path.join(project, "CLAUDE.md"), "Prefer small focused modules.\n", "utf8");

    const section = await loadProjectInstructions(project);

    expect(section).toContain("## Project instructions");
    expect(section).toContain("cannot override your operating and safety boundaries");
    expect(section).toContain("### AGENTS.md\nUse pnpm test before opening a PR.");
    expect(section).toContain("### CLAUDE.md\nPrefer small focused modules.");
  });

  it("deduplicates identical AGENTS.md and CLAUDE.md files and truncates files larger than 64 KiB", async () => {
    const project = await makeTempDir("wisp-project-ctx-dedup-");
    const same = "Shared repository guide.\n";
    await writeFile(path.join(project, "AGENTS.md"), same, "utf8");
    await writeFile(path.join(project, "CLAUDE.md"), same, "utf8");

    const deduped = await loadProjectInstructions(project);
    expect(deduped).toContain("### AGENTS.md");
    expect(deduped).not.toContain("### CLAUDE.md");

    const huge = await makeTempDir("wisp-project-ctx-huge-");
    await writeFile(path.join(huge, "AGENTS.md"), "a".repeat(70 * 1024), "utf8");
    const truncated = await loadProjectInstructions(huge);
    expect(truncated).toContain("[Truncated at 64 KiB");
    expect(Buffer.byteLength(truncated, "utf8")).toBeLessThan(66 * 1024);
  });

  it("returns empty string when neither file exists", async () => {
    const project = await makeTempDir("wisp-project-ctx-empty-");
    await expect(loadProjectInstructions(project)).resolves.toBe("");
  });
});

describe("WispSessionBuilder project instructions", () => {
  it("injects project instructions in runSections only when projectDirectory is bound", async () => {
    const managed = await makeTempDir("wisp-managed-ws-");
    const project = await makeTempDir("wisp-bound-project-");
    const config = await makeTempDir("wisp-config-");
    await writeFile(path.join(managed, "AGENTS.md"), "Should not load from managed workspace.", "utf8");
    await writeFile(path.join(project, "AGENTS.md"), "Follow project rules.", "utf8");

    const builder = new WispSessionBuilder({
      authorizationBroker: { authorize: async () => undefined },
    });

    const managedPlan = await builder.plan({
      conversationId: "dev",
      wispId: "dev",
      sessionId: "dev",
      name: "Dev",
      role: "Engineer",
      soul: "Code.",
      workspaceDirectory: managed,
      sessionDirectory: managed,
      configDirectory: config,
      piSessionId: null,
      piSessionFile: null,
    });
    expect((await managedPlan.runSections()).join("\n")).not.toContain("Should not load from managed workspace.");

    const boundPlan = await builder.plan({
      conversationId: "dev",
      wispId: "dev",
      sessionId: "dev",
      name: "Dev",
      role: "Engineer",
      soul: "Code.",
      workspaceDirectory: project,
      projectDirectory: project,
      sessionDirectory: managed,
      configDirectory: config,
      piSessionId: null,
      piSessionFile: null,
    });
    expect((await boundPlan.runSections()).join("\n")).toContain("Follow project rules.");
  });
});
