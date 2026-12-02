import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  circleScopeKey,
  EXECUTION_SETTINGS_FILE,
  ExecutionService,
  PROCESS_TOOL,
  readExecutionSettings,
  RUN_COMMAND_TOOL,
  type HostRunner,
} from "../backend/execution-service.js";
import { ownConversation } from "../backend/integration-tool-source.js";
import type { ContainerRuntimeStatus } from "../shared/execution.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function fakeRunner(): HostRunner & {
  exec: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  list: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
  wait: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
  stopScope: ReturnType<typeof vi.fn>;
  reconcile: ReturnType<typeof vi.fn>;
} {
  return {
    exec: vi.fn(async (_command, _cwd, { onData }) => {
      onData(Buffer.from("ok\n"));
      return { exitCode: 0 };
    }),
    start: vi.fn(async () => ({ id: "abcd1234", output: "listening on 3000" })),
    list: vi.fn(() => []),
    log: vi.fn(async () => "log line"),
    wait: vi.fn(async () => ({ state: "exited" as const, exitCode: 0, output: "done" })),
    kill: vi.fn(async () => true),
    stopScope: vi.fn(async () => undefined),
    reconcile: vi.fn(async () => undefined),
  };
}

async function setup(options: { runtime?: ContainerRuntimeStatus } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "wisp-exec-service-"));
  tempDirs.push(root);
  const wisp = {
    storageId: "s1",
    workspaceDirectory: path.join(root, "workspace"),
    configDirectory: path.join(root, "config"),
  };
  const nova = {
    storageId: "s2",
    workspaceDirectory: path.join(root, "nova-workspace"),
    configDirectory: path.join(root, "nova-config"),
  };
  const circle = {
    conversationId: "crew",
    storageId: "c1",
    workspaceDirectory: path.join(root, "circle-workspace"),
    settingsDirectory: path.join(root, "circle-config"),
    members: [
      { wispId: "atlas", storageId: "s1" },
      { wispId: "nova", storageId: "s2" },
    ],
  };
  await Promise.all([
    mkdir(wisp.workspaceDirectory, { recursive: true }),
    mkdir(wisp.configDirectory, { recursive: true }),
    mkdir(nova.workspaceDirectory, { recursive: true }),
    mkdir(nova.configDirectory, { recursive: true }),
    mkdir(circle.workspaceDirectory, { recursive: true }),
    mkdir(circle.settingsDirectory, { recursive: true }),
  ]);
  const runner = fakeRunner();
  const authorize = vi.fn(async () => undefined);
  const browser = { close: vi.fn(async () => undefined) };
  const service = new ExecutionService({
    dataDirectory: root,
    resolveWisp: (id) => {
      if (id === "atlas") return wisp;
      if (id === "nova") return nova;
      throw new Error("not a Wisp");
    },
    listWispStorageIds: () => new Set(["s1", "s2"]),
    resolveCircle: (id) => {
      if (id === "crew") return circle;
      throw new Error("not a circle");
    },
    listCircles: () => [circle],
    authorizationBroker: { authorize },
    runner,
    runtime: {
      status: async () => options.runtime ?? { available: false, message: "Playwright is not installed." },
    },
    browser,
  });
  return {
    service,
    runner,
    authorize,
    browser,
    wisp,
    nova,
    circle,
  };
}

describe("ExecutionService", () => {
  it("migrates legacy container mode to host when reading saved settings", async () => {
    const { wisp } = await setup();
    await writeFile(
      path.join(wisp.configDirectory, EXECUTION_SETTINGS_FILE),
      JSON.stringify({ mode: "container", image: "node:22", localNetwork: true, browser: true }),
    );
    await expect(readExecutionSettings(wisp.configDirectory)).resolves.toEqual({
      mode: "host",
      image: null,
      localNetwork: true,
      browser: true,
      browserPersistentProfile: false,
    });
  });

  it("offers run_command and process in host mode even without Docker or Podman", async () => {
    const { service, runner, authorize, wisp } = await setup();

    expect((await service.getSnapshot(ownConversation("atlas"))).activeNames).toEqual([]);

    const view = await service.save({ conversationId: "atlas", mode: "host", image: null, localNetwork: false });
    expect(view.mode).toBe("host");
    expect(view.runtime.available).toBe(false);

    const snapshot = await service.getSnapshot(ownConversation("atlas"));
    expect(snapshot.activeNames).toEqual([RUN_COMMAND_TOOL, PROCESS_TOOL]);

    const runTool = snapshot.definitions.find(({ name }) => name === RUN_COMMAND_TOOL)!;
    const result = await runTool.execute("call-1", { command: "echo hi" }, undefined, undefined, {} as never);
    expect(authorize).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "atlas",
        wispId: "atlas",
        toolName: RUN_COMMAND_TOOL,
        category: "host_command",
        scope: { kind: "host", value: "Wisp host" },
      }),
      undefined,
    );
    expect(runner.exec).toHaveBeenCalledWith("echo hi", wisp.workspaceDirectory, expect.any(Object));
    expect((result.content[0] as { text?: string }).text).toContain("ok");
  });

  it("accepts legacy mode=container in save() and stops processes or browser when settings change", async () => {
    const { service, runner, browser, wisp } = await setup();

    const enabled = await service.save({
      conversationId: "atlas",
      mode: "container" as never,
      image: null,
      localNetwork: false,
      browser: true,
    });
    expect(enabled.mode).toBe("host");
    expect(enabled.browserPersistentProfile).toBe(false);

    // Changing persistent profile mode closes any active browser so the next launch picks up the profile.
    const persistent = await service.save({
      conversationId: "atlas",
      mode: "host",
      image: null,
      localNetwork: false,
      browser: true,
      browserPersistentProfile: true,
    });
    expect(persistent.browserPersistentProfile).toBe(true);
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(browser.close).toHaveBeenCalledWith(wisp.storageId);

    await service.save({ conversationId: "atlas", mode: "off", image: null, localNetwork: false, browser: false });
    expect(runner.stopScope).toHaveBeenCalledWith(wisp.storageId);
    expect(browser.close).toHaveBeenCalledTimes(2);
  });

  it("refuses obviously destructive workspace-wipe commands and fork bombs", async () => {
    const { service, runner } = await setup();
    await service.save({ conversationId: "atlas", mode: "host", image: null, localNetwork: false });
    const snapshot = await service.getSnapshot(ownConversation("atlas"));
    const runTool = snapshot.definitions.find(({ name }) => name === RUN_COMMAND_TOOL)!;

    await expect(runTool.execute("call-1", { command: "rm -rf /" }, undefined, undefined, {} as never)).rejects.toThrow(
      "deletes the whole workspace or system root",
    );
    await expect(
      runTool.execute("call-2", { command: ":(){ :|:& };:" }, undefined, undefined, {} as never),
    ).rejects.toThrow("fork bomb");
    expect(runner.exec).not.toHaveBeenCalled();
  });

  it("shares a circle workspace and background-process scope across circle members", async () => {
    const { service, runner, circle } = await setup();
    await service.save({ conversationId: "atlas", mode: "host", image: null, localNetwork: false });
    await service.save({ conversationId: "nova", mode: "host", image: null, localNetwork: false });

    // Circle commands start off.
    expect((await service.getSnapshot({ conversationId: "crew", wispId: "atlas" })).activeNames).toEqual([]);

    const circleView = await service.saveCircle({ conversationId: "crew", commands: true });
    expect(circleView.commands).toBe(true);
    expect(circleView.memberIdsWithCommands).toEqual(["atlas", "nova"]);

    const atlasSnap = await service.getSnapshot({ conversationId: "crew", wispId: "atlas" });
    const novaSnap = await service.getSnapshot({ conversationId: "crew", wispId: "nova" });
    expect(atlasSnap.activeNames).toEqual([RUN_COMMAND_TOOL, PROCESS_TOOL]);
    expect(novaSnap.activeNames).toEqual([RUN_COMMAND_TOOL, PROCESS_TOOL]);

    const atlasProc = atlasSnap.definitions.find(({ name }) => name === PROCESS_TOOL)!;
    const novaProc = novaSnap.definitions.find(({ name }) => name === PROCESS_TOOL)!;
    await atlasProc.execute("p1", { action: "start", command: "npm run dev" }, undefined, undefined, {} as never);
    await novaProc.execute("p2", { action: "list" }, undefined, undefined, {} as never);

    expect(runner.start).toHaveBeenCalledWith(
      circleScopeKey("c1"),
      circle.workspaceDirectory,
      "npm run dev",
      undefined,
    );
    expect(runner.list).toHaveBeenCalledWith(circleScopeKey("c1"));

    await service.saveCircle({ conversationId: "crew", commands: false });
    expect(runner.stopScope).toHaveBeenCalledWith(circleScopeKey("c1"));
  });

  it("tells a circle member which settings keep it from running commands, and runs them in the circle's scope", async () => {
    const { service, runner, circle } = await setup();
    const snapshot = () => service.getSnapshot({ conversationId: "crew", wispId: "atlas" });

    const bothOff = await snapshot();
    expect(bothOff.commandsOff).toEqual(["circle", "wisp"]);
    expect((await service.getSnapshot(ownConversation("atlas"))).commandsOff).toBeUndefined();

    await service.save({ conversationId: "atlas", mode: "host", image: null, localNetwork: false });
    const circleOff = await snapshot();
    expect(circleOff.commandsOff).toEqual(["circle"]);

    await service.saveCircle({ conversationId: "crew", commands: true });
    await service.save({ conversationId: "atlas", mode: "off", image: null, localNetwork: false });
    const wispOff = await snapshot();
    expect(wispOff.commandsOff).toEqual(["wisp"]);
    // A changed reason rebuilds the session, so the Wisp is told the current one.
    expect(new Set([bothOff.revision, circleOff.revision, wispOff.revision]).size).toBe(3);

    await service.save({ conversationId: "atlas", mode: "host", image: null, localNetwork: false });
    const on = await snapshot();
    expect(on.commandsOff).toBeUndefined();
    const runTool = on.definitions.find(({ name }) => name === RUN_COMMAND_TOOL)!;
    await runTool.execute("call-1", { command: "git status" }, undefined, undefined, {} as never);
    expect(runner.exec).toHaveBeenCalledWith(
      "git status",
      circle.workspaceDirectory,
      expect.objectContaining({ scopeKey: circleScopeKey("c1") }),
    );
  });

  it("reconciles active process scopes", async () => {
    const { service, runner } = await setup();
    await service.saveCircle({ conversationId: "crew", commands: true });

    await service.reconcile();

    expect(runner.reconcile).toHaveBeenCalledWith(new Set(["s1", "s2", circleScopeKey("c1")]));
  });
});
