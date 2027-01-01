import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { ToolAuthorizationBroker } from "../backend/tool-authorization-broker.js";
import { resolveAuthorizedPath } from "../backend/workspace-path.js";
import { WorkspaceService } from "../backend/workspace-service.js";
import type { WorkspaceProject } from "../shared/workspace.js";

async function scratchDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

describe("resolveAuthorizedPath", () => {
  it("allows workspace files and authorized external folders while refusing unauthorized paths and symlink escapes", async () => {
    const root = await scratchDir("wisp-auth-path-");
    const workspace = path.join(root, "workspace");
    const project = path.join(root, "project");
    const secret = path.join(root, "secret");
    await Promise.all([
      mkdir(workspace, { recursive: true }),
      mkdir(project, { recursive: true }),
      mkdir(secret, { recursive: true }),
    ]);
    await writeFile(path.join(workspace, "notes.md"), "hello");
    await writeFile(path.join(project, "app.ts"), "export const x = 1;");
    await writeFile(path.join(secret, "keys.txt"), "top-secret");
    await symlink(path.join(secret, "keys.txt"), path.join(project, "leak.txt"));

    const inWorkspace = await resolveAuthorizedPath(workspace, [project], "notes.md", false);
    expect(inWorkspace.external).toBe(false);
    expect(inWorkspace.relativePath).toBe("notes.md");

    const inProject = await resolveAuthorizedPath(workspace, [project], path.join(project, "app.ts"), false);
    expect(inProject.external).toBe(true);
    expect(inProject.rootDirectory).toBe(project);
    expect(inProject.displayPath).toBe("project/app.ts");

    await expect(resolveAuthorizedPath(workspace, [project], path.join(secret, "keys.txt"), false)).rejects.toThrow(
      "request_directory_access",
    );
    await expect(resolveAuthorizedPath(workspace, [project], path.join(project, "leak.txt"), false)).rejects.toThrow(
      "request_directory_access",
    );
  });
});

describe("WorkspaceService authorized project folders", () => {
  it("adds, lists, searches, opens, and removes authorized project folders", async () => {
    const root = await scratchDir("wisp-projects-svc-");
    const dataDir = path.join(root, "data");
    const workspace = path.join(dataDir, "workspaces", "w1");
    const config = path.join(dataDir, "wisp-config", "w1");
    const projectDir = path.join(root, "my-app");
    await Promise.all([
      mkdir(workspace, { recursive: true }),
      mkdir(config, { recursive: true }),
      mkdir(projectDir, { recursive: true }),
    ]);
    await writeFile(path.join(workspace, "todo.md"), "workspace file");
    await writeFile(path.join(projectDir, "index.ts"), "project file");

    const projects: WorkspaceProject[] = [];
    const opened: string[] = [];
    const onChanged = vi.fn();
    const service = new WorkspaceService({
      dataDirectory: dataDir,
      resolveDirectories: () => ({ workspaceDirectory: workspace, configDirectory: config }),
      openPath: async (dir) => {
        opened.push(dir);
      },
      selectFiles: async () => [],
      listProjects: async () => [...projects],
      addProject: async (_id, { name, directory }) => {
        const entry: WorkspaceProject = {
          id: `p-${projects.length + 1}`,
          name,
          directory,
          createdAt: "2026-12-27T00:00:00.000Z",
        };
        projects.push(entry);
        return entry;
      },
      removeProject: async (_id, projectId) => {
        const index = projects.findIndex((entry) => entry.id === projectId);
        if (index < 0) return false;
        projects.splice(index, 1);
        return true;
      },
      onProjectDirectoryChanged: onChanged,
    });

    const view = await service.addProject("c1", projectDir);
    expect(view.projects).toHaveLength(1);
    expect(view.projects![0]!.name).toBe("my-app");
    expect(onChanged).toHaveBeenCalledWith("c1");

    const search = await service.searchFiles({ conversationId: "c1", query: "index.ts" });
    expect(search.paths.some((p) => p.endsWith("/index.ts"))).toBe(true);

    await service.openProjectFolder("c1", view.projects![0]!.id);
    expect(opened).toHaveLength(1);

    const afterRemove = await service.removeProject("c1", view.projects![0]!.id);
    expect(afterRemove.projects).toEqual([]);
  });
});

describe("ToolAuthorizationBroker directory_access", () => {
  it("supports allow_once (topic) and allow_always (rememberDirectory), and blocks unattended runs", async () => {
    const events: unknown[] = [];
    const broker = new ToolAuthorizationBroker((event) => events.push(event), {
      selectWindowId: () => 1,
    });

    const remember = vi.fn(async () => undefined);
    const pendingOnce = broker.authorize({
      conversationId: "c1",
      wispId: "c1",
      toolCallId: "tc-1",
      toolName: "request_directory_access",
      category: "directory_access",
      scope: { kind: "directory", value: "/tmp/proj-a" },
      summary: "Access /tmp/proj-a — Inspect repo",
      rememberDirectory: remember,
    });
    const [reqOnce] = broker.listPending();
    expect(reqOnce?.alwaysAllowDirectory).toBe(true);
    await broker.resolve(
      { approvalId: reqOnce!.approvalId, conversationId: "c1", toolCallId: "tc-1", decision: "allow_once" },
      1,
    );
    await pendingOnce;
    expect(remember).not.toHaveBeenCalled();

    const pendingAlways = broker.authorize({
      conversationId: "c1",
      wispId: "c1",
      toolCallId: "tc-2",
      toolName: "request_directory_access",
      category: "directory_access",
      scope: { kind: "directory", value: "/tmp/proj-b" },
      summary: "Access /tmp/proj-b — Inspect repo",
      rememberDirectory: remember,
    });
    const [reqAlways] = broker.listPending();
    await broker.resolve(
      { approvalId: reqAlways!.approvalId, conversationId: "c1", toolCallId: "tc-2", decision: "allow_always" },
      1,
    );
    await pendingAlways;
    expect(remember).toHaveBeenCalledTimes(1);

    await expect(
      broker.runUnattended({ conversationId: "c1", approvedTools: new Set(["request_directory_access"]) }, () =>
        broker.authorize({
          conversationId: "c1",
          wispId: "c1",
          toolCallId: "tc-3",
          toolName: "request_directory_access",
          category: "directory_access",
          scope: { kind: "directory", value: "/tmp/proj-c" },
          summary: "Access /tmp/proj-c",
        }),
      ),
    ).rejects.toThrow("No one is present");
    broker.dispose();
  });
});
