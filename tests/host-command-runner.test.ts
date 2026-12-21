import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  HostCommandRunner,
  hostCommandEnv,
  MAX_BACKGROUND_PROCESSES,
  readTailLines,
} from "../backend/host-command-runner.js";

const tempDirs: string[] = [];
const runners: HostCommandRunner[] = [];

afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.dispose()));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createRunner(options: ConstructorParameters<typeof HostCommandRunner>[0] = {}): HostCommandRunner {
  const runner = new HostCommandRunner({ initialWaitMs: 150, ...options });
  runners.push(runner);
  return runner;
}

const nodeCommand = (script: string) => `"${process.execPath}" -e ${JSON.stringify(script)}`;

describe("hostCommandEnv", () => {
  it("keeps standard host environment variables while stripping Wisp, Electron, and Claude OAuth variables", () => {
    const env = hostCommandEnv({
      PATH: "/usr/bin",
      HOME: "/home/wisp",
      SSH_AUTH_SOCK: "/tmp/ssh.sock",
      WISP_DATA_DIR: "/secret/data",
      wisp_agent_mode: "fake",
      ELECTRON_RUN_AS_NODE: "1",
      CLAUDE_CODE_OAUTH_TOKEN: "secret-oauth",
      VITE_DEV_SERVER_URL: "http://127.0.0.1:5173",
    });

    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/wisp",
      SSH_AUTH_SOCK: "/tmp/ssh.sock",
    });
  });

  it("strips well-known ambient API keys and cloud secret variables while keeping user toolchain variables", () => {
    const env = hostCommandEnv({
      PATH: "/usr/bin",
      HOME: "/home/wisp",
      USERPROFILE: "C:\\Users\\wisp",
      LANG: "en_US.UTF-8",
      ANTHROPIC_API_KEY: "sk-ant-1",
      ANTHROPIC_AUTH_TOKEN: "tok-ant",
      OPENAI_API_KEY: "sk-openai",
      OPENROUTER_API_KEY: "sk-or",
      GEMINI_API_KEY: "gem-key",
      GOOGLE_API_KEY: "goog-key",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      aws_session_token: "aws-session",
      LINEAR_API_KEY: "lin_api",
      BRAVE_API_KEY: "brave-key",
      TAVILY_API_KEY: "tavily-key",
      EXA_API_KEY: "exa-key",
      FIRECRAWL_API_KEY: "fc-key",
      DEEPSEEK_API_KEY: "ds-key",
    });

    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/wisp",
      USERPROFILE: "C:\\Users\\wisp",
      LANG: "en_US.UTF-8",
    });
  });
});

describe("readTailLines", () => {
  it("returns the last lines of a large log, whole, however long the lines", async () => {
    const directory = await tempDir("wisp-tail-");
    const log = path.join(directory, "out.log");
    // Far more than one read from the end, with a line longer than one read and two-byte characters.
    const filler = Array.from({ length: 50_000 }, (_, index) => `line ${index} çé`).join("\r\n");
    const long = "é".repeat(100_000);
    await writeFile(log, `${filler}\n${long}\nlast line\n`);
    expect(await readTailLines(log, 3)).toBe(`line 49999 çé\n${long}\nlast line`);
    expect(await readTailLines(log, 1)).toBe("last line");
    await writeFile(log, "only\nlines");
    expect(await readTailLines(log, 20)).toBe("only\nlines");
    expect(await readTailLines(path.join(directory, "missing.log"), 5)).toBe("");
  });
});

describe("HostCommandRunner", () => {
  it("runs a foreground command directly in cwd and streams stdout and stderr", async () => {
    const cwd = await tempDir("wisp-host-exec-");
    const runner = createRunner();
    const chunks: string[] = [];

    const result = await runner.exec(nodeCommand('console.log(process.cwd()); console.error("err-line");'), cwd, {
      onData: (data) => chunks.push(data.toString("utf8")),
    });

    expect(result.exitCode).toBe(0);
    const combined = chunks.join("");
    expect(combined).toContain(path.basename(cwd));
    expect(combined).toContain("err-line");
  });

  it("stops a running foreground command with its scope", async () => {
    const cwd = await tempDir("wisp-host-stop-scope-");
    const runner = createRunner();
    let started!: () => void;
    const output = new Promise<void>((resolve) => {
      started = resolve;
    });

    const running = runner.exec(nodeCommand("console.log('ready'); setTimeout(() => {}, 30000)"), cwd, {
      onData: () => started(),
      scopeKey: "circle:c1",
    });
    await output;
    await runner.stopScope("circle:c1");

    await expect(running).rejects.toThrow("commands were turned off");
  });

  it("returns non-zero exit codes and cancels on abort or timeout", async () => {
    const cwd = await tempDir("wisp-host-cancel-");
    const runner = createRunner();

    const failed = await runner.exec(nodeCommand("process.exit(7)"), cwd, { onData: () => undefined });
    expect(failed.exitCode).toBe(7);

    const controller = new AbortController();
    const aborted = runner.exec(nodeCommand("setTimeout(() => {}, 30000)"), cwd, {
      onData: () => undefined,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 100);
    await expect(aborted).rejects.toThrow("aborted");

    await expect(
      runner.exec(nodeCommand("setTimeout(() => {}, 30000)"), cwd, {
        onData: () => undefined,
        timeout: 0.2,
      }),
    ).rejects.toThrow("timeout:0.2");
  });

  it("manages background processes per scope: start, list, log, wait, kill, reconcile, and max cap", async () => {
    const cwd = await tempDir("wisp-host-bg-");
    const runner = createRunner({ initialWaitMs: 100 });

    const started = await runner.start(
      "scope-a",
      cwd,
      nodeCommand('console.log("ready"); setInterval(() => {}, 1000);'),
    );
    expect(started.id).toMatch(/^[a-f0-9]{8}$/);
    expect(runner.list("scope-a")).toHaveLength(1);
    expect(runner.list("scope-a")[0]).toMatchObject({ id: started.id, state: "running" });
    expect(runner.list("scope-b")).toEqual([]);

    const short = await runner.start("scope-a", cwd, nodeCommand('console.log("line-1"); console.log("line-2");'));
    const waited = await runner.wait("scope-a", short.id, 5, 10);
    expect(waited).toMatchObject({ state: "exited", exitCode: 0 });
    expect(waited?.output).toContain("line-2");
    expect(await runner.log("scope-a", short.id, 1)).toBe("line-2");
    expect(await runner.log("scope-a", "deadbeef", 10)).toBeNull();

    expect(await runner.kill("scope-a", started.id)).toBe(true);
    expect(await runner.kill("scope-a", "deadbeef")).toBe(false);
    expect(runner.list("scope-a").find((entry) => entry.id === started.id)?.state).toBe("exited");

    // Cap enforcement.
    for (let index = 0; index < MAX_BACKGROUND_PROCESSES; index += 1) {
      await runner.start("scope-cap", cwd, nodeCommand("setInterval(() => {}, 1000)"));
    }
    await expect(runner.start("scope-cap", cwd, nodeCommand("console.log(1)"))).rejects.toThrow(
      `${MAX_BACKGROUND_PROCESSES} background processes are already running`,
    );

    // Reconcile stops scopes no longer active.
    await runner.reconcile(new Set(["scope-a"]));
    expect(runner.list("scope-cap")).toEqual([]);
    expect(runner.list("scope-a")).toHaveLength(2);
  });

  it("prunes exited background processes and deletes their temp log files by count and retention window", async () => {
    const cwd = await tempDir("wisp-host-prune-");
    let now = 1_000_000;
    const runner = createRunner({
      initialWaitMs: 150,
      maxExitedPerScope: 2,
      exitedRetentionMs: 60_000,
      now: () => now,
    });

    const first = await runner.start("scope-prune", cwd, nodeCommand('console.log("one")'));
    await runner.wait("scope-prune", first.id, 5, 5);
    now += 1_000;
    const second = await runner.start("scope-prune", cwd, nodeCommand('console.log("two")'));
    await runner.wait("scope-prune", second.id, 5, 5);
    now += 1_000;
    const third = await runner.start("scope-prune", cwd, nodeCommand('console.log("three")'));
    await runner.wait("scope-prune", third.id, 5, 5);

    // At most 2 exited processes are retained; the oldest (`first`) and its log file are removed.
    const logRoot = await (runner as unknown as { logRootPromise: Promise<string> }).logRootPromise;
    await expect(runner.log("scope-prune", first.id, 5)).resolves.toBeNull();
    expect(runner.list("scope-prune").map(({ id }) => id)).toEqual([second.id, third.id]);
    expect(await readdir(logRoot)).not.toContain(`${first.id}.log`);
    expect(await runner.log("scope-prune", third.id, 5)).toBe("three");

    // Advancing past exitedRetentionMs prunes the remaining exited processes and their log files.
    now += 61_000;
    expect(await runner.log("scope-prune", second.id, 5)).toBeNull();
    expect(runner.list("scope-prune")).toEqual([]);
    expect(await readdir(logRoot)).toEqual([]);
  });
});
