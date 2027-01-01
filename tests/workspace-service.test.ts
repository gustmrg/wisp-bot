import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assertDiskReserve,
  largestQuota,
  listWorkspaceFiles,
  measureDirectory,
  safeFileName,
  validateProjectDirectory,
  WorkspaceService,
  type WorkspaceServiceOptions,
} from "../backend/workspace-service.js";
import type { TurnItem } from "../shared/contracts.js";
import {
  messagePreview,
  messageWithAttachments,
  splitMessageAttachments,
  WORKSPACE_DISK_RESERVE_BYTES,
  WORKSPACE_QUOTA_BYTES,
  WORKSPACE_QUOTA_PRESETS,
  workspaceUsage,
} from "../shared/workspace.js";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function setup(
  selected: string[] = [],
  freeDiskBytes?: (directory: string) => Promise<number>,
  findStep?: WorkspaceServiceOptions["findStep"],
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "wisp-workspace-"));
  directories.push(root);
  const dataDirectory = path.join(root, "data");
  const workspaceDirectory = path.join(dataDirectory, "workspaces", "session");
  const configDirectory = path.join(dataDirectory, "wisp-config", "session");
  const picks = path.join(root, "picks");
  await mkdir(workspaceDirectory, { recursive: true });
  await mkdir(picks);
  let boundProject: string | null = null;
  const openPath = vi.fn(async (_directory: string) => undefined);
  const selectFiles = vi.fn(async () => selected.map((name) => path.join(picks, name)));
  const selectDirectory = vi.fn(async (): Promise<string | null> => null);
  const onProjectDirectoryChanged = vi.fn(async () => undefined);
  const resolveDirectories = vi.fn((id: string) => {
    if (id !== "atlas") throw new Error("unknown");
    return {
      workspaceDirectory: boundProject ?? workspaceDirectory,
      configDirectory,
      projectDirectory: boundProject,
    };
  });
  const service = new WorkspaceService({
    resolveDirectories,
    openPath,
    selectFiles,
    selectDirectory,
    setProjectDirectory: async (id, dir) => {
      if (id !== "atlas") throw new Error("unknown");
      boundProject = dir;
    },
    onProjectDirectoryChanged,
    dataDirectory,
    workspaceRoot: path.join(dataDirectory, "workspaces"),
    ...(freeDiskBytes ? { freeDiskBytes } : {}),
    ...(findStep ? { findStep } : {}),
  });
  return {
    root,
    dataDirectory,
    workspaceDirectory,
    configDirectory,
    picks,
    openPath,
    selectFiles,
    selectDirectory,
    onProjectDirectoryChanged,
    service,
  };
}

describe("WorkspaceService", () => {
  it("opens the workspace and creates the skills folder outside it on first use", async () => {
    const { service, openPath, workspaceDirectory, configDirectory } = await setup();

    await service.openWorkspace("atlas");
    await service.openSkills("atlas");

    expect(openPath.mock.calls).toEqual([[workspaceDirectory], [path.join(configDirectory, "skills")]]);
    expect((await readFile(path.join(configDirectory, "skills"), "utf8").catch((error) => error.code)) as string).toBe(
      "EISDIR",
    );
    await expect(service.openSkills("other")).rejects.toThrow();
  });

  it("opens any conversation's workspace, circles included, when it can resolve one", async () => {
    const { root, openPath } = await setup();
    const circleWorkspace = path.join(root, "workspaces", "crew");
    const service = new WorkspaceService({
      resolveDirectories: () => {
        throw new Error("not a Wisp");
      },
      resolveWorkspace: (id) => {
        if (id !== "crew") throw new Error("unknown");
        return { workspaceDirectory: circleWorkspace, settingsDirectory: path.join(root, "circle-config", "crew") };
      },
      openPath,
      selectFiles: async () => [],
    });

    await service.openWorkspace("crew");

    expect(openPath).toHaveBeenCalledWith(circleWorkspace);
    expect((await stat(circleWorkspace)).isDirectory()).toBe(true);
  });

  it("reports unlimited disk room without walking workspace files, and keeps setQuota as a compatibility no-op", async () => {
    const { service } = await setup([], async () => 5 * GIB);

    await expect(service.getView("atlas")).resolves.toEqual({
      usedBytes: 0,
      quotaBytes: 4 * GIB,
      maxQuotaBytes: largestQuota(5 * GIB),
      unlimited: true,
      freeDiskBytes: 5 * GIB,
      projectDirectory: null,
      projects: [],
    });

    const preset = WORKSPACE_QUOTA_PRESETS[0]!;
    await expect(service.setQuota("atlas", preset)).resolves.toMatchObject({ unlimited: true, freeDiskBytes: 5 * GIB });
    await expect(service.setQuota("atlas", null)).resolves.toMatchObject({ unlimited: true, freeDiskBytes: 5 * GIB });
    await expect(service.setQuota("atlas", preset + 1)).rejects.toMatchObject({ code: "invalid_request" });
    await expect(service.setQuota("other", preset)).rejects.toThrow();
    await expect(service.newWorkspaceRoom()).resolves.toBe(largestQuota(5 * GIB));
  });

  it("binds and clears a project directory with validation and notifies listeners", async () => {
    const { root, dataDirectory, service, selectDirectory, onProjectDirectoryChanged, openPath } = await setup(
      [],
      async () => 10 * GIB,
    );
    const project = path.join(root, "my-repo");
    await mkdir(project);
    const canonicalProject = await realpath(project);

    // Bind via setProjectDirectory.
    await expect(service.setProjectDirectory("atlas", project)).resolves.toMatchObject({
      projectDirectory: canonicalProject,
      unlimited: true,
    });
    expect(onProjectDirectoryChanged).toHaveBeenCalledWith("atlas");

    // openWorkspace opens the bound project directory.
    await service.openWorkspace("atlas");
    expect(openPath).toHaveBeenLastCalledWith(canonicalProject);

    // Clear back to managed workspace.
    await expect(service.setProjectDirectory("atlas", null)).resolves.toMatchObject({ projectDirectory: null });

    // Bind via native picker; cancel leaves it unchanged.
    selectDirectory.mockResolvedValueOnce(null);
    await expect(service.pickProjectDirectory("atlas")).resolves.toMatchObject({ projectDirectory: null });
    selectDirectory.mockResolvedValueOnce(project);
    await expect(service.pickProjectDirectory("atlas")).resolves.toMatchObject({ projectDirectory: canonicalProject });

    // Rejects invalid project directories.
    const filePath = path.join(root, "not-a-dir.txt");
    await writeFile(filePath, "hi");
    await expect(service.setProjectDirectory("atlas", "relative/path")).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(service.setProjectDirectory("atlas", path.join(root, "missing"))).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(service.setProjectDirectory("atlas", filePath)).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(service.setProjectDirectory("atlas", dataDirectory)).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(service.setProjectDirectory("atlas", path.join(dataDirectory, "workspaces"))).rejects.toMatchObject({
      code: "invalid_request",
    });
    // An ancestor containing dataDirectory is also rejected.
    await expect(service.setProjectDirectory("atlas", root)).rejects.toMatchObject({
      code: "invalid_request",
    });
    // Filesystem root is rejected.
    await expect(validateProjectDirectory(path.parse(project).root)).rejects.toMatchObject({
      code: "invalid_request",
    });
  });

  it("imports a picked SKILL.md and replaces an existing skill only when asked", async () => {
    const { service, configDirectory } = await setup();
    const contents = "---\nname: gh-flow\ndescription: Opens pull requests.\n---\n1. Branch.\n";

    await expect(service.importSkill({ conversationId: "atlas", contents })).resolves.toEqual([
      expect.objectContaining({ name: "gh-flow", instructions: "1. Branch." }),
    ]);
    expect(await readFile(path.join(configDirectory, "skills", "gh-flow", "SKILL.md"), "utf8")).toBe(contents);

    const updated = contents.replace("1. Branch.", "1. Fork.");
    await expect(service.importSkill({ conversationId: "atlas", contents: updated })).rejects.toMatchObject({
      code: "already_exists",
      message: "A skill named gh-flow already exists.",
    });
    await expect(service.importSkill({ conversationId: "atlas", contents: updated, replace: true })).resolves.toEqual([
      expect.objectContaining({ instructions: "1. Fork." }),
    ]);
    await expect(service.importSkill({ conversationId: "atlas", contents: "# no frontmatter" })).rejects.toMatchObject({
      code: "invalid_request",
    });
  });

  it("copies picked files into the inbox without replacing existing ones", async () => {
    const { service, picks, workspaceDirectory } = await setup(["notes.txt", "data.csv"], async () => 5 * GIB);
    await writeFile(path.join(picks, "notes.txt"), "hello", "utf8");
    await writeFile(path.join(picks, "data.csv"), "a,b", "utf8");
    await mkdir(path.join(workspaceDirectory, "inbox"));
    await writeFile(path.join(workspaceDirectory, "inbox", "notes.txt"), "older", "utf8");

    const result = await service.attach("atlas");

    expect(result.files).toEqual([
      { name: "notes (2).txt", path: "inbox/notes (2).txt", size: 5 },
      { name: "data.csv", path: "inbox/data.csv", size: 3 },
    ]);
    expect(await readFile(path.join(workspaceDirectory, "inbox", "notes.txt"), "utf8")).toBe("older");
    expect(await readFile(path.join(workspaceDirectory, "inbox", "notes (2).txt"), "utf8")).toBe("hello");
    expect(result.workspace.unlimited).toBe(true);
  });

  it("stops new attachments and uploads once the disk is down to the reserve, without measuring workspace files", async () => {
    let free = WORKSPACE_DISK_RESERVE_BYTES + 10;
    const { service, picks, workspaceDirectory } = await setup(["big.bin"], async () => free);
    await writeFile(path.join(picks, "big.bin"), "x".repeat(20), "utf8");

    await expect(service.attach("atlas")).rejects.toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("disk is almost full"),
    });
    await expect(service.receive("atlas", { name: "big.bin", size: 20 }, chunks("x".repeat(20)))).rejects.toMatchObject(
      {
        code: "invalid_request",
        message: expect.stringContaining("disk is almost full"),
      },
    );
    await expect(
      assertDiskReserve(workspaceDirectory, 20, "before adding more files", async () => free),
    ).rejects.toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("disk is almost full"),
    });

    free = WORKSPACE_DISK_RESERVE_BYTES + 100;
    await expect(service.attach("atlas")).resolves.toMatchObject({ files: [{ name: "big.bin", size: 20 }] });
  });

  it("reads a browser step's screenshot by the step, and nothing a step does not name", async () => {
    const step = (fields: Partial<Extract<TurnItem, { type: "browser" }>>): TurnItem => ({
      id: "call-1",
      toolName: "browser",
      status: "completed",
      startedAt: "2026-12-03T09:05:07.000Z",
      type: "browser",
      action: "screenshot",
      ...fields,
    });
    let found: TurnItem | undefined = step({ screenshot: "screenshots/2026-12-03_09-05-07_example.com.jpg" });
    const findStep = vi.fn(async () => found);
    const { service, workspaceDirectory } = await setup([], undefined, findStep);
    await mkdir(path.join(workspaceDirectory, "screenshots"));
    await writeFile(path.join(workspaceDirectory, "screenshots", "2026-12-03_09-05-07_example.com.jpg"), "JPEG");
    await writeFile(path.join(workspaceDirectory, "notes.jpg"), "private");
    const request = { conversationId: "atlas", messageId: "work-1", stepId: "call-1" };

    await expect(service.readBrowserScreenshot(request)).resolves.toEqual({
      mimeType: "image/jpeg",
      data: Buffer.from("JPEG").toString("base64"),
    });
    expect(findStep).toHaveBeenCalledWith("atlas", "work-1", "call-1");

    for (const missing of [
      undefined,
      step({}),
      step({ screenshot: "notes.jpg" }),
      step({ screenshot: "screenshots/../notes.jpg" }),
      step({ screenshot: "screenshots/2026-12-04_00-00-00_example.com.jpg" }),
    ]) {
      found = missing;
      await expect(service.readBrowserScreenshot(request)).rejects.toMatchObject({ code: "not_found" });
    }
  });

  it("searches workspace files shallowest first, case-insensitively", async () => {
    const { service, workspaceDirectory } = await setup();
    await mkdir(path.join(workspaceDirectory, "docs", "plans"), { recursive: true });
    await writeFile(path.join(workspaceDirectory, "README.md"), "");
    await writeFile(path.join(workspaceDirectory, "docs", "plan.md"), "");
    await writeFile(path.join(workspaceDirectory, "docs", "plans", "launch.md"), "");

    expect(await service.searchFiles({ conversationId: "atlas", query: "" })).toEqual({
      paths: ["README.md", "docs/plan.md", "docs/plans/launch.md"],
      empty: false,
    });
    expect((await service.searchFiles({ conversationId: "atlas", query: "PLAN" })).paths).toEqual([
      "docs/plan.md",
      "docs/plans/launch.md",
    ]);
    expect(await service.searchFiles({ conversationId: "atlas", query: "zz" })).toEqual({ paths: [], empty: false });
  });

  it("leaves out what Git ignores, repository history, packages and symlinks", async () => {
    const { workspaceDirectory, root } = await setup();
    const app = path.join(workspaceDirectory, "app");
    await mkdir(path.join(app, ".git", "info"), { recursive: true });
    await mkdir(path.join(app, "dist"), { recursive: true });
    await mkdir(path.join(app, "src"), { recursive: true });
    await mkdir(path.join(workspaceDirectory, "node_modules", "left-pad"), { recursive: true });
    await writeFile(path.join(workspaceDirectory, ".gitignore"), "*.log\n");
    await writeFile(path.join(app, ".gitignore"), "dist/\n*.tmp\n!keep.log\n");
    await writeFile(path.join(app, ".git", "info", "exclude"), "secret.txt\n");
    await writeFile(path.join(app, ".git", "HEAD"), "");
    for (const file of ["src/index.ts", "src/cache.tmp", "dist/index.js", "secret.txt", "debug.log", "keep.log"]) {
      await writeFile(path.join(app, file), "");
    }
    await writeFile(path.join(workspaceDirectory, "server.log"), "");
    await writeFile(path.join(workspaceDirectory, "node_modules", "left-pad", "index.js"), "");
    await writeFile(path.join(root, "outside.txt"), "");
    await symlink(path.join(root, "outside.txt"), path.join(workspaceDirectory, "outside.txt")).catch(() => undefined);

    expect(await listWorkspaceFiles(workspaceDirectory)).toEqual([
      ".gitignore",
      "app/.gitignore",
      "app/keep.log",
      "app/src/index.ts",
    ]);
  });

  it("keeps the shallowest-first order and each folder's ignore rules across many folders", async () => {
    const { workspaceDirectory } = await setup();
    // More folders than are read at once, with ignore rules in folders read late.
    const names = Array.from({ length: 24 }, (_, index) => `f${String(index).padStart(2, "0")}`);
    for (const name of names) {
      await mkdir(path.join(workspaceDirectory, name, "deep"), { recursive: true });
      await writeFile(path.join(workspaceDirectory, name, "a.txt"), "");
      await writeFile(path.join(workspaceDirectory, name, "b.tmp"), "");
      await writeFile(path.join(workspaceDirectory, name, "deep", "c.txt"), "");
    }
    await writeFile(path.join(workspaceDirectory, "f22", ".gitignore"), "*.tmp\n");
    await writeFile(path.join(workspaceDirectory, "f23", "deep", ".gitignore"), "c.txt\n");

    const expected = [
      ...names.flatMap((name) =>
        name === "f22" ? [`${name}/.gitignore`, `${name}/a.txt`] : [`${name}/a.txt`, `${name}/b.tmp`],
      ),
      ...names.map((name) => (name === "f23" ? `${name}/deep/.gitignore` : `${name}/deep/c.txt`)),
    ];
    expect(await listWorkspaceFiles(workspaceDirectory)).toEqual(expected);
  });

  it("ignores symlinked .gitignore files and bounds oversized ignore files to 256 KiB", async () => {
    const { workspaceDirectory, root } = await setup();
    await writeFile(path.join(workspaceDirectory, "visible.txt"), "");
    await writeFile(path.join(workspaceDirectory, "ignored.txt"), "");
    await writeFile(path.join(workspaceDirectory, "tail.txt"), "");

    // Symlinked .gitignore pointing outside the workspace must not be followed.
    const outsideIgnore = path.join(root, "outside-gitignore");
    await writeFile(outsideIgnore, "visible.txt\n");
    const linked = await symlink(outsideIgnore, path.join(workspaceDirectory, ".gitignore")).then(
      () => true,
      () => false,
    );
    if (linked) {
      expect(await listWorkspaceFiles(workspaceDirectory)).toContain("visible.txt");
      await rm(path.join(workspaceDirectory, ".gitignore"));
    }

    // Oversized .gitignore (> 256 KiB) is read bounded so rules past 256 KiB do not OOM or get loaded.
    const padding = `${"#".repeat(1023)}\n`.repeat(260);
    await writeFile(path.join(workspaceDirectory, ".gitignore"), `ignored.txt\n${padding}tail.txt\n`);
    const listed = await listWorkspaceFiles(workspaceDirectory);
    expect(listed).not.toContain("ignored.txt");
    expect(listed).toContain("visible.txt");
    expect(listed).toContain("tail.txt");
  });

  it("reads the workspace once while a query is typed, and again a few seconds later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { service, workspaceDirectory } = await setup();
      await writeFile(path.join(workspaceDirectory, "first.md"), "");
      expect((await service.searchFiles({ conversationId: "atlas", query: "" })).paths).toEqual(["first.md"]);

      await writeFile(path.join(workspaceDirectory, "second.md"), "");
      expect((await service.searchFiles({ conversationId: "atlas", query: "sec" })).paths).toEqual([]);
      vi.advanceTimersByTime(6_000);
      expect((await service.searchFiles({ conversationId: "atlas", query: "sec" })).paths).toEqual(["second.md"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a workspace with no files, even one not created yet", async () => {
    const { service, workspaceDirectory } = await setup();
    await rm(workspaceDirectory, { recursive: true });

    expect(await service.searchFiles({ conversationId: "atlas", query: "" })).toEqual({ paths: [], empty: true });
  });

  it("returns no files when the picker is dismissed", async () => {
    const { service } = await setup([], async () => 5 * GIB);
    await expect(service.attach("atlas")).resolves.toMatchObject({ files: [], workspace: { unlimited: true } });
  });

  it("rejects folders and too many files", async () => {
    const folder = await setup(["folder"], async () => 5 * GIB);
    await mkdir(path.join(folder.picks, "folder"));
    await expect(folder.service.attach("atlas")).rejects.toMatchObject({ code: "invalid_request" });

    const many = await setup(
      Array.from({ length: 21 }, (_, index) => `${index}.txt`),
      async () => 5 * GIB,
    );
    await expect(many.service.attach("atlas")).rejects.toMatchObject({
      message: expect.stringContaining("at most 20"),
    });
  });
});

async function* chunks(...parts: string[]): AsyncIterable<Uint8Array> {
  for (const part of parts) yield Buffer.from(part);
}

describe("WorkspaceService.receive", () => {
  it("stores a streamed file in the inbox without replacing existing ones", async () => {
    const { service, workspaceDirectory } = await setup([], async () => 5 * GIB);
    await mkdir(path.join(workspaceDirectory, "inbox"));
    await writeFile(path.join(workspaceDirectory, "inbox", "notes.txt"), "older", "utf8");

    await expect(service.receive("atlas", { name: "notes.txt", size: 11 }, chunks("hello", " world"))).resolves.toEqual(
      { name: "notes (2).txt", path: "inbox/notes (2).txt", size: 11 },
    );
    await expect(service.receive("atlas", { name: "../evil", size: 1 }, chunks("x"))).resolves.toMatchObject({
      path: "inbox/_evil",
    });
    expect(await readFile(path.join(workspaceDirectory, "inbox", "notes (2).txt"), "utf8")).toBe("hello world");
    expect((await readdir(path.join(workspaceDirectory, "inbox"))).sort()).toEqual([
      "_evil",
      "notes (2).txt",
      "notes.txt",
    ]);
  });

  it("keeps nothing from a file that arrived shorter or longer than declared", async () => {
    const { service, workspaceDirectory } = await setup([], async () => 5 * GIB);
    for (const [size, parts] of [
      [10, ["short"]],
      [3, ["too", " long"]],
    ] as const) {
      await expect(service.receive("atlas", { name: "a.txt", size }, chunks(...parts))).rejects.toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("did not arrive complete"),
      });
    }
    expect(await readdir(path.join(workspaceDirectory, "inbox"))).toEqual([]);
  });
});

describe("measureDirectory", () => {
  it("counts nested regular files but not symlink targets", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "wisp-measure-"));
    directories.push(root);
    const outside = path.join(root, "outside.txt");
    const workspace = path.join(root, "workspace");
    await mkdir(path.join(workspace, "nested"), { recursive: true });
    await writeFile(outside, "x".repeat(100), "utf8");
    await writeFile(path.join(workspace, "nested", "a.txt"), "abc", "utf8");
    await symlink(outside, path.join(workspace, "link.txt")).catch(() => undefined);

    expect(await measureDirectory(workspace)).toBe(3);
    expect(await measureDirectory(path.join(root, "missing"))).toBe(0);
  });

  it("counts a file hard-linked in several places once", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "wisp-measure-"));
    directories.push(root);
    const store = path.join(root, ".home", "store");
    const project = path.join(root, "project", "node_modules");
    await mkdir(store, { recursive: true });
    await mkdir(project, { recursive: true });
    await writeFile(path.join(store, "pkg"), "x".repeat(100), "utf8");
    await link(path.join(store, "pkg"), path.join(project, "pkg"));
    await link(path.join(store, "pkg"), path.join(store, "pkg-bin"));
    await writeFile(path.join(project, "own.txt"), "abc", "utf8");

    expect(await measureDirectory(root)).toBe(103);
  });

  it("refuses to report a lower bound when part of the folder cannot be read", async () => {
    if (process.getuid?.() === 0 || process.platform === "win32") return;
    const root = await mkdtemp(path.join(os.tmpdir(), "wisp-measure-"));
    directories.push(root);
    const locked = path.join(root, "locked");
    await mkdir(locked);
    await writeFile(path.join(locked, "f"), "x");
    await chmod(locked, 0o000);
    try {
      await expect(measureDirectory(root)).rejects.toMatchObject({ code: "internal_error" });
    } finally {
      await chmod(locked, 0o700);
    }
  });
});

describe("workspaceUsage", () => {
  it("shows a sized workspace's share, nearly full from 90% and full at its size", () => {
    expect(workspaceUsage({ usedBytes: 0, quotaBytes: GIB, unlimited: false })).toEqual({
      share: 0,
      percent: 0,
      nearlyFull: false,
      full: false,
    });
    expect(workspaceUsage({ usedBytes: 0.9 * GIB, quotaBytes: GIB, unlimited: false })).toMatchObject({
      percent: 90,
      nearlyFull: true,
    });
    expect(workspaceUsage({ usedBytes: 2 * GIB, quotaBytes: GIB, unlimited: false })).toEqual({
      share: 200,
      percent: 100,
      nearlyFull: true,
      full: true,
    });
  });

  it("gives a workspace without a size no share, and calls it full only when its disk is down to the reserve", () => {
    const unlimited = { usedBytes: 40 * GIB, quotaBytes: 0, unlimited: true };
    expect(workspaceUsage(unlimited)).toEqual({ share: null, percent: null, nearlyFull: false, full: false });
    expect(workspaceUsage({ ...unlimited, freeDiskBytes: 5 * GIB })).toMatchObject({ full: false });
    expect(workspaceUsage({ ...unlimited, freeDiskBytes: WORKSPACE_DISK_RESERVE_BYTES })).toMatchObject({
      full: true,
      nearlyFull: true,
    });
  });
});

describe("attachment helpers", () => {
  it("keeps names as single safe path segments", () => {
    expect(safeFileName("report.pdf")).toBe("report.pdf");
    expect(safeFileName("a/b\\c:d?.txt")).toBe("a_b_c_d_.txt");
    expect(safeFileName("..")).toBe("attachment");
    expect(safeFileName(".env")).toBe("env");
  });

  it("lists attachments after the typed text", () => {
    const file = { name: "a.txt", path: "inbox/a.txt", size: 1 };
    expect(messageWithAttachments("Summarize this", [file])).toBe(
      "Summarize this\n\nAttached to the workspace:\n- `inbox/a.txt`",
    );
    expect(messageWithAttachments("", [file])).toBe("Attached to the workspace:\n- `inbox/a.txt`");
    expect(messageWithAttachments("Hi", [])).toBe("Hi");
  });

  it("splits a sent message back into the typed text and its attachments", () => {
    const files = [
      { name: "boleto.pdf", path: "inbox/boleto.pdf", size: 1 },
      { name: "nota (2).png", path: "inbox/nota (2).png", size: 2 },
    ];
    expect(splitMessageAttachments(messageWithAttachments("Anexe estes\n\nobrigado", files))).toEqual({
      text: "Anexe estes\n\nobrigado",
      attachments: [
        { name: "boleto.pdf", path: "inbox/boleto.pdf" },
        { name: "nota (2).png", path: "inbox/nota (2).png" },
      ],
    });
    expect(splitMessageAttachments(messageWithAttachments("", files.slice(0, 1)))).toEqual({
      text: "",
      attachments: [{ name: "boleto.pdf", path: "inbox/boleto.pdf" }],
    });
  });

  it("previews a message by its typed text, or its files when nothing was typed", () => {
    const file = { name: "boleto.pdf", path: "inbox/boleto.pdf", size: 1 };
    const other = { name: "luz.pdf", path: "inbox/luz.pdf", size: 1 };
    expect(messagePreview(messageWithAttachments("Anexe", [file]))).toBe("Anexe");
    expect(messagePreview(messageWithAttachments("", [file, other]))).toBe("boleto.pdf, luz.pdf");
    expect(messagePreview("Hi")).toBe("Hi");
  });

  it("leaves messages that only mention the attachment heading whole", () => {
    for (const message of [
      "Hi",
      "Attached to the workspace:",
      "Attached to the workspace:\n- `inbox/a.txt`\nand more",
      "Quoted: Attached to the workspace:\n- `inbox/a.txt`",
    ]) {
      expect(splitMessageAttachments(message)).toEqual({ text: message, attachments: [] });
    }
  });
});

describe("largestQuota", () => {
  it("picks the largest preset fitting the available room", () => {
    expect(largestQuota(WORKSPACE_QUOTA_BYTES)).toBe(WORKSPACE_QUOTA_BYTES);
    expect(largestQuota(0)).toBe(WORKSPACE_QUOTA_PRESETS[0]);
  });
});
