import type { BashOperations, ToolDefinition } from "@earendil-works/pi-coding-agent" with {
  "resolution-mode": "import",
};
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import {
  isContainerImage,
  MAX_COMMAND_DESCRIPTION_LENGTH,
  normalizeExecutionMode,
  type CircleExecutionView,
  type CommandResultDetails,
  type ContainerRuntimeStatus,
  type ExecutionMode,
  type SaveCircleExecutionRequest,
  type SaveWispExecutionRequest,
  type WispExecutionView,
} from "../shared/execution.js";
import { writeFileAtomically } from "./atomic-file.js";
import { WispBackendError } from "./backend-error.js";
import {
  keepFullOutput,
  pointToKeptOutput,
  temporaryOutputFile,
  withKeptOutput,
  withoutTemporaryOutputFile,
  type MovedOutput,
} from "./command-output.js";
import { MAX_BACKGROUND_PROCESSES, type HostCommandRunner } from "./host-command-runner.js";
import {
  snapshotRevision,
  type AgentScope,
  type CommandsOff,
  type IntegrationToolSnapshot,
  type IntegrationToolSource,
} from "./integration-tool-source.js";
import type { ToolAuthorizationBroker } from "./tool-authorization-broker.js";
import { defineWispTool } from "./tool-schema.js";
import { assertDiskReserve, freeDiskBytes } from "./workspace-service.js";

export const RUN_COMMAND_TOOL = "run_command";
export const PROCESS_TOOL = "process";
/** File inside a Wisp's config directory that holds where its commands run. */
export const EXECUTION_SETTINGS_FILE = "execution-settings.json";
/** File inside a circle's config directory, out of its members' reach, that says whether they may run commands. */
export const CIRCLE_EXECUTION_FILE = "circle-execution.json";

const OUTPUT_HOME = ".home";

function runCommandDescription(shared: boolean): string {
  return [
    ...RUN_COMMAND_DESCRIPTION,
    ...(shared
      ? [
          "This workspace is the circle's: other members who run commands share the same files, git repositories, and background processes (such as dev servers on localhost).",
        ]
      : []),
  ].join(" ");
}

const RUN_COMMAND_DESCRIPTION: ReadonlyArray<string> = [
  "Run a shell command directly on the server in this Wisp's working directory and return its output.",
  "Use it for git, builds, tests, package installs, and other command-line work using the host's native tools, SSH keys, and network.",
  "Each call starts a fresh shell in the working directory; use cd within the command. Processes left running in the background are stopped when the command ends; start servers, watchers, and other long-running commands with the process tool instead.",
  "Output is truncated to the last lines; the result then names a file in .home/command-output/ inside the workspace with the full output (up to 1 MiB), which read and grep can open. Optionally give a timeout in seconds.",
];

/**
 * Commands refused before they run. This guards against accidental workspace
 * wipes and fork bombs, not against a determined command (ADR 052).
 */
const REFUSED_COMMANDS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    pattern:
      /\brm\s+(?:-{1,2}[\w-]+\s+)*(?:\/|\/\*|~\/?|\$HOME\/?|\/workspace\/?|\/workspace\/\*|\.\/?|\*)(?=\s|$|[;&|)])/,
    reason: "deletes the whole workspace or system root",
  },
  { pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: "is a fork bomb" },
];

export interface ExecutionSettings {
  mode: ExecutionMode;
  /** Kept only for backward compatibility with older settings files; unused for host execution. */
  image: string | null;
  /** Kept only for backward compatibility with older settings files; host browser uses the host network directly. */
  localNetwork: boolean;
  browser: boolean;
  /** Keeps cookies and sign-ins in `<configDirectory>/browser-profile` across browser sessions (ADR 052). */
  browserPersistentProfile: boolean;
}

const DEFAULT_SETTINGS: ExecutionSettings = {
  mode: "off",
  image: null,
  localNetwork: false,
  browser: false,
  browserPersistentProfile: false,
};

export interface ExecutionWisp {
  storageId: string;
  workspaceDirectory: string;
  configDirectory: string;
}

/** A circle as commands need it: its workspace, the folder keeping its settings, and who is in it. */
export interface CircleExecutionTarget {
  conversationId: string;
  storageId: string;
  workspaceDirectory: string;
  settingsDirectory: string;
  members: ReadonlyArray<{ wispId: string; storageId: string }>;
}

/** Whose commands run, and where: the Wisp's settings, scope key, and workspace. */
interface ExecutionTarget {
  wispId: string;
  /** Identifies background processes: a Wisp's storageId, or `circle:<circleStorageId>` shared by circle members. */
  scopeKey: string;
  workspaceDirectory: string;
  /** Keeps the workspace's size. */
  settingsDirectory: string;
  /** Set in a circle: the settings that say whether its members may run commands. */
  circle?: { settingsDirectory: string };
}

export type HostRunner = Pick<
  HostCommandRunner,
  "exec" | "start" | "list" | "log" | "wait" | "kill" | "stopScope" | "reconcile"
>;

export interface ExecutionServiceOptions {
  dataDirectory: string;
  /** A Wisp's own conversation; throws for circles and unknown conversations. */
  resolveWisp: (conversationId: string) => ExecutionWisp;
  listWispStorageIds: () => ReadonlySet<string>;
  /** A circle; throws for anything else. Unset, no circle runs commands. */
  resolveCircle?: (conversationId: string) => CircleExecutionTarget;
  listCircles?: () => ReadonlyArray<CircleExecutionTarget>;
  authorizationBroker: Pick<ToolAuthorizationBroker, "authorize">;
  /** Runs commands and manages background processes directly on the host (ADR 052). */
  runner: HostRunner;
  /** Host browser runtime status (Playwright/Chromium; ADR 052). */
  runtime?: { status(): Promise<ContainerRuntimeStatus> };
  /** Closes a Wisp's browser when browser settings change. */
  browser?: { close(storageId: string): Promise<void> };
  /** Free space on the disk holding a folder; defaults to asking the operating system. */
  freeDiskBytes?: (directory: string) => Promise<number>;
}

const NO_BROWSER_RUNTIME: ContainerRuntimeStatus = {
  available: false,
  message: "Install playwright-core and Chromium on the server to use the browser.",
};

/** Names the shared background-process scope for a circle's members. */
export function circleScopeKey(circleStorageId: string): string {
  return `circle:${circleStorageId}`;
}

/**
 * Decides whether each Wisp or circle may run commands and supplies
 * `run_command` and `process` running directly on the host (ADR 052).
 */
export class ExecutionService implements IntegrationToolSource {
  constructor(private readonly options: ExecutionServiceOptions) {}

  async getView(conversationId: string): Promise<WispExecutionView> {
    const wisp = this.options.resolveWisp(conversationId);
    const [settings, runtime] = await Promise.all([readExecutionSettings(wisp.configDirectory), this.runtimeStatus()]);
    return {
      mode: settings.mode,
      image: null,
      localNetwork: settings.localNetwork,
      browser: settings.browser,
      browserPersistentProfile: settings.browserPersistentProfile,
      defaultImage: "",
      gitHubPlugin: false,
      gitLabInstance: null,
      runtime,
      container: "absent",
    };
  }

  /** Host browser runtime availability (Playwright/Chromium; ADR 052). */
  runtimeStatus(): Promise<ContainerRuntimeStatus> {
    return this.options.runtime ? this.options.runtime.status() : Promise.resolve(NO_BROWSER_RUNTIME);
  }

  async save(request: SaveWispExecutionRequest): Promise<WispExecutionView> {
    const normalizedMode = normalizeExecutionMode(request.mode);
    if (!normalizedMode) throw invalid();
    if (request.image !== null && !isContainerImage(request.image)) {
      throw new WispBackendError("invalid_request", "Enter an image name such as node:22 or ghcr.io/owner/image:tag.");
    }
    const wisp = this.options.resolveWisp(request.conversationId);
    const previous = await readExecutionSettings(wisp.configDirectory);
    const next: ExecutionSettings = {
      mode: normalizedMode,
      image: null,
      localNetwork: request.localNetwork,
      browser: request.browser ?? previous.browser,
      browserPersistentProfile: request.browserPersistentProfile ?? previous.browserPersistentProfile,
    };
    const changed =
      previous.mode !== next.mode ||
      previous.localNetwork !== next.localNetwork ||
      previous.browser !== next.browser ||
      previous.browserPersistentProfile !== next.browserPersistentProfile;
    if (changed) {
      await writeFileAtomically(
        path.join(wisp.configDirectory, EXECUTION_SETTINGS_FILE),
        `${JSON.stringify(next, null, 2)}\n`,
      );
    }
    if (previous.mode === "host" && next.mode === "off") {
      await this.options.runner.stopScope(wisp.storageId);
    }
    if ((previous.browser && !next.browser) || previous.browserPersistentProfile !== next.browserPersistentProfile) {
      await this.options.browser?.close(wisp.storageId);
    }
    return this.getView(request.conversationId);
  }

  async getCircleView(conversationId: string): Promise<CircleExecutionView> {
    const circle = this.requireCircle(conversationId);
    const [commands, runtime, memberIdsWithCommands] = await Promise.all([
      readCircleCommands(circle.settingsDirectory),
      this.runtimeStatus(),
      this.membersWithCommands(circle),
    ]);
    return { commands, memberIdsWithCommands, runtime };
  }

  /** Lets a circle's members run commands, or turns commands off and stops its background processes. */
  async saveCircle(request: SaveCircleExecutionRequest): Promise<CircleExecutionView> {
    const circle = this.requireCircle(request.conversationId);
    await writeFileAtomically(
      path.join(circle.settingsDirectory, CIRCLE_EXECUTION_FILE),
      `${JSON.stringify({ commands: request.commands }, null, 2)}\n`,
    );
    if (!request.commands) await this.options.runner.stopScope(circleScopeKey(circle.storageId));
    return this.getCircleView(request.conversationId);
  }

  private requireCircle(conversationId: string): CircleExecutionTarget {
    if (!this.options.resolveCircle) throw invalid();
    return this.options.resolveCircle(conversationId);
  }

  private async membersWithCommands(circle: CircleExecutionTarget): Promise<string[]> {
    const members = await Promise.all(
      circle.members.map(async ({ wispId }) => {
        try {
          const { configDirectory } = this.options.resolveWisp(wispId);
          return (await readExecutionSettings(configDirectory)).mode === "host" ? [wispId] : [];
        } catch {
          return [];
        }
      }),
    );
    return members.flat();
  }

  /**
   * Where a Wisp's commands run in a conversation: its own workspace, or a
   * circle's shared workspace when the circle allows commands; null otherwise.
   */
  private async targetOf({ conversationId, wispId }: AgentScope, wisp: ExecutionWisp): Promise<ExecutionTarget | null> {
    if (conversationId === wispId) {
      return {
        wispId,
        scopeKey: wisp.storageId,
        workspaceDirectory: wisp.workspaceDirectory,
        settingsDirectory: wisp.configDirectory,
      };
    }
    let circle: CircleExecutionTarget;
    try {
      circle = this.requireCircle(conversationId);
    } catch {
      return null;
    }
    if (!circle.members.some((member) => member.wispId === wispId)) return null;
    if (!(await readCircleCommands(circle.settingsDirectory))) return null;
    return {
      wispId,
      scopeKey: circleScopeKey(circle.storageId),
      workspaceDirectory: circle.workspaceDirectory,
      settingsDirectory: circle.settingsDirectory,
      circle: { settingsDirectory: circle.settingsDirectory },
    };
  }

  async getSnapshot(scope: AgentScope): Promise<IntegrationToolSnapshot> {
    const { conversationId, wispId } = scope;
    let wisp: ExecutionWisp;
    try {
      wisp = this.options.resolveWisp(wispId);
    } catch {
      return emptySnapshot();
    }
    const target = await this.targetOf(scope, wisp);
    // Unreadable settings leave commands off rather than preventing the Wisp from starting.
    const settings = await readExecutionSettings(wisp.configDirectory).catch(() => DEFAULT_SETTINGS);
    if (!target || settings.mode !== "host") return emptySnapshot(await this.circleCommandsOff(scope, settings));
    return {
      definitions: [
        await this.createRunCommandTool(conversationId, target),
        this.createProcessTool(conversationId, target),
      ],
      metadata: [],
      activeNames: [RUN_COMMAND_TOOL, PROCESS_TOOL],
      revision: snapshotRevision([RUN_COMMAND_TOOL, "host"]),
    };
  }

  /** In a circle, which settings keep a member from running commands there. */
  private async circleCommandsOff(
    { conversationId, wispId }: AgentScope,
    settings: ExecutionSettings,
  ): Promise<CommandsOff[]> {
    if (conversationId === wispId) return [];
    let circle: CircleExecutionTarget;
    try {
      circle = this.requireCircle(conversationId);
    } catch {
      return [];
    }
    if (!circle.members.some((member) => member.wispId === wispId)) return [];
    const off: CommandsOff[] = [];
    if (!(await readCircleCommands(circle.settingsDirectory))) off.push("circle");
    if (settings.mode !== "host") off.push("wisp");
    return off;
  }

  /** Stops background processes for deleted Wisps and circles. */
  async reconcile(): Promise<void> {
    const wispIds = this.options.listWispStorageIds();
    const activeScopes = new Set<string>(wispIds);
    for (const circle of this.options.listCircles?.() ?? []) {
      if (await readCircleCommands(circle.settingsDirectory)) activeScopes.add(circleScopeKey(circle.storageId));
    }
    await this.options.runner.reconcile(activeScopes);
  }

  private async createRunCommandTool(conversationId: string, target: ExecutionTarget): Promise<ToolDefinition> {
    const { createBashToolDefinition } = await import("@earendil-works/pi-coding-agent");
    const operations: BashOperations = {
      exec: async (command, cwd, { onData, signal, timeout }) =>
        this.options.runner.exec(command, cwd, {
          onData,
          scopeKey: target.scopeKey,
          ...(signal ? { signal } : {}),
          ...(timeout === undefined ? {} : { timeout }),
        }),
    };
    const base = createBashToolDefinition(target.workspaceDirectory, { operations, exposeSessionEnvironment: false });
    const execute: typeof base.execute = async (toolCallId, params, signal, onUpdate, ctx) => {
      assertAllowedCommand(params.command);
      await assertCircleAllows(target);
      await this.authorize(
        conversationId,
        target.wispId,
        toolCallId,
        RUN_COMMAND_TOOL,
        "Run a command on the server",
        signal,
      );
      await assertRoomToRun(target, this.options.freeDiskBytes);
      const startedAt = performance.now();
      let temporaryFile: string | undefined;
      const moveOutput = async (): Promise<MovedOutput | undefined> =>
        temporaryFile === undefined ? undefined : keepFullOutput(temporaryFile, target.workspaceDirectory, OUTPUT_HOME);
      // A command that is stopped or times out names the file holding its full output only in its progress updates.
      const watch: NonNullable<typeof onUpdate> = (update) => {
        temporaryFile = temporaryOutputFile(update.details) ?? temporaryFile;
        onUpdate?.({ ...update, details: withoutTemporaryOutputFile(update.details) });
      };
      let result: Awaited<ReturnType<typeof base.execute>>;
      try {
        result = await base.execute(toolCallId, params, signal, watch, ctx);
      } catch (error) {
        const moved = await moveOutput();
        throw moved && error instanceof Error ? new Error(pointToKeptOutput(error.message, moved)) : error;
      }
      temporaryFile = temporaryOutputFile(result.details) ?? temporaryFile;
      const moved = await moveOutput();
      if (moved) result = withKeptOutput(result, moved);
      const exitCode = (result.structuredContent as { exit_code?: unknown } | undefined)?.exit_code;
      // Kept with the session so its report can tell how each command ended.
      const commandResult: CommandResultDetails = {
        ...(typeof exitCode === "number" ? { exitCode } : {}),
        durationMs: Math.round(performance.now() - startedAt),
      };
      return { ...result, details: { ...result.details, commandResult } };
    };
    // Plain JSON Schema, like the process tool's, with a description the usage report can show.
    const parameters = JSON.parse(JSON.stringify(base.parameters)) as { properties: Record<string, unknown> };
    parameters.properties.description = {
      type: "string",
      maxLength: MAX_COMMAND_DESCRIPTION_LENGTH,
      description:
        "A few words on what the command does, shown to the user in the Wisp's usage report (for example: Run the test suite). Never include secrets.",
    };
    return {
      ...base,
      name: RUN_COMMAND_TOOL,
      label: "Run command",
      description: runCommandDescription(Boolean(target.circle)),
      parameters,
      promptSnippet: "Run shell commands directly on the server in this Wisp's working directory",
      promptGuidelines: undefined,
      execute,
    } as unknown as ToolDefinition;
  }

  private authorize(
    conversationId: string,
    wispId: string,
    toolCallId: string,
    toolName: string,
    summary: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    return this.options.authorizationBroker.authorize(
      {
        conversationId,
        wispId,
        toolCallId,
        toolName,
        category: "host_command",
        summary,
        scope: { kind: "host", value: "Wisp host" },
      },
      signal,
    );
  }

  private createProcessTool(conversationId: string, target: ExecutionTarget): ToolDefinition {
    return defineWispTool({
      name: PROCESS_TOOL,
      label: "Background process",
      description: PROCESS_DESCRIPTION,
      parameters: PROCESS_PARAMETERS,
      execute: async (toolCallId, params, signal) => {
        const request = parseProcessParams(params);
        await assertCircleAllows(target);
        await this.authorize(
          conversationId,
          target.wispId,
          toolCallId,
          PROCESS_TOOL,
          PROCESS_SUMMARIES[request.action],
          signal,
        );
        return {
          content: [
            {
              type: "text",
              text: await processResult(request, this.options.runner, signal, target, this.options.freeDiskBytes),
            },
          ],
          details: {},
        };
      },
    });
  }
}

const MAX_PROCESS_COMMAND_LENGTH = 10_000;
const MAX_PROCESS_LOG_LINES = 500;
const MAX_PROCESS_WAIT_SECONDS = 300;
const DEFAULT_PROCESS_LOG_LINES = 50;
const DEFAULT_PROCESS_WAIT_SECONDS = 30;

const PROCESS_DESCRIPTION = [
  "Run long-running commands in the background on the server, such as dev servers, watchers, and long builds, and check on them.",
  "action=start runs `command` from the working directory in its own process and returns an id with its first output; action=list shows every process with its state;",
  "action=log returns the last `lines` lines of a process's output; action=wait waits up to `timeout` seconds for it to end and returns its state and output; action=kill stops it and everything it started.",
  `At most ${MAX_BACKGROUND_PROCESSES} processes run at once per Wisp or circle. Servers started here are reachable on localhost from run_command, other circle members, and the host network.`,
].join(" ");

type ProcessAction = "start" | "list" | "log" | "wait" | "kill";

const PROCESS_SUMMARIES: Record<ProcessAction, string> = {
  start: "Start a background process on the server",
  list: "List background processes on the server",
  log: "Read a background process's output",
  wait: "Wait for a background process to end",
  kill: "Stop a background process on the server",
};

const PROCESS_ID_MESSAGE = "Give the id of a process, as returned by action=start or action=list.";

export const PROCESS_PARAMETERS = z.strictObject({
  action: z.enum(["start", "list", "log", "wait", "kill"], { error: "action must be start, list, log, wait or kill." }),
  command: z
    .string()
    .min(1, "Give the command to start.")
    .max(MAX_PROCESS_COMMAND_LENGTH, "The command is too long.")
    .optional(),
  id: z
    .string()
    .regex(/^[a-f0-9]{8}$/, PROCESS_ID_MESSAGE)
    .optional(),
  lines: z.int().min(1).max(MAX_PROCESS_LOG_LINES).optional(),
  timeout: z.int().min(1).max(MAX_PROCESS_WAIT_SECONDS).optional(),
});

type ProcessRequest =
  | { action: "start"; command: string }
  | { action: "list" }
  | { action: "log"; id: string; lines: number }
  | { action: "wait"; id: string; lines: number; timeout: number }
  | { action: "kill"; id: string };

/** The schema checks each field; this checks which fields the action needs. */
function parseProcessParams(params: z.output<typeof PROCESS_PARAMETERS>): ProcessRequest {
  const id = () => {
    if (params.id === undefined) throw new Error(PROCESS_ID_MESSAGE);
    return params.id;
  };
  switch (params.action) {
    case "start":
      if (!params.command?.trim()) throw new Error("Give the command to start.");
      assertAllowedCommand(params.command);
      return { action: "start", command: params.command };
    case "list":
      return { action: "list" };
    case "log":
      return { action: "log", id: id(), lines: params.lines ?? DEFAULT_PROCESS_LOG_LINES };
    case "wait":
      return {
        action: "wait",
        id: id(),
        lines: params.lines ?? DEFAULT_PROCESS_LOG_LINES,
        timeout: params.timeout ?? DEFAULT_PROCESS_WAIT_SECONDS,
      };
    case "kill":
      return { action: "kill", id: id() };
  }
}

async function processResult(
  request: ProcessRequest,
  runner: HostRunner,
  signal: AbortSignal | undefined,
  target: ExecutionTarget,
  measureFreeDisk: ((directory: string) => Promise<number>) | undefined,
): Promise<string> {
  const unknown = (id: string) => `There is no process ${id}. Use action=list to see the processes.`;
  switch (request.action) {
    case "start": {
      await assertRoomToRun(target, measureFreeDisk);
      const { id, output } = await runner.start(target.scopeKey, target.workspaceDirectory, request.command, signal);
      return `Started process ${id}.\n${output ? `First output:\n${output}` : "No output yet."}`;
    }
    case "list": {
      const entries = runner.list(target.scopeKey);
      if (!entries.length) return "No background processes.";
      const now = Math.floor(Date.now() / 1000);
      return entries
        .map(({ id, state, exitCode, startedAt, command }) => {
          const minutes = Math.max(0, Math.round((now - startedAt) / 60));
          const label = state === "exited" ? `exited ${exitCode ?? 1}` : state;
          return `${id}  ${label}  started ${minutes} min ago  ${command.replaceAll("\n", " ").slice(0, 200)}`;
        })
        .join("\n");
    }
    case "log": {
      const output = await runner.log(target.scopeKey, request.id, request.lines);
      if (output === null) return unknown(request.id);
      return output || "No output yet.";
    }
    case "wait": {
      const result = await runner.wait(target.scopeKey, request.id, request.timeout, request.lines, signal);
      if (!result) return unknown(request.id);
      const status =
        result.state === "running"
          ? `Still running after ${request.timeout} seconds.`
          : `Process exited ${result.exitCode ?? 1}.`;
      return `${status}\n${result.output ? `Last output:\n${result.output}` : "No output."}`;
    }
    case "kill": {
      const stopped = await runner.kill(target.scopeKey, request.id);
      if (!stopped) return unknown(request.id);
      return `Process ${request.id} stopped.`;
    }
  }
}

function assertAllowedCommand(command: string): void {
  const refused = REFUSED_COMMANDS.find(({ pattern }) => pattern.test(command));
  if (refused) throw new Error(`This command was not run because it ${refused.reason}.`);
}

/** A turn holds its tools until it ends, so a circle's choice is read again for each call. */
async function assertCircleAllows(target: ExecutionTarget): Promise<void> {
  if (target.circle && !(await readCircleCommands(target.circle.settingsDirectory))) {
    throw new Error("Commands were turned off in this circle.");
  }
}

/**
 * Commands are refused only when the disk holding the workspace is down to the
 * reserve (O(1) statfs check; ADR 052).
 */
async function assertRoomToRun(
  target: ExecutionTarget,
  measureFreeDisk: (directory: string) => Promise<number> = freeDiskBytes,
): Promise<void> {
  await assertDiskReserve(target.workspaceDirectory, 0, "before running more commands", measureFreeDisk);
}

/** Where a Wisp's commands run, and whether it has a browser. */
export async function readExecutionSettings(configDirectory: string): Promise<ExecutionSettings> {
  let contents: string;
  try {
    contents = await readFile(path.join(configDirectory, EXECUTION_SETTINGS_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...DEFAULT_SETTINGS };
    throw new WispBackendError("internal_error", "The command settings could not be read.", true);
  }
  try {
    const { mode, image, localNetwork, browser, browserPersistentProfile } = JSON.parse(contents) as {
      mode?: unknown;
      image?: unknown;
      localNetwork?: unknown;
      browser?: unknown;
      browserPersistentProfile?: unknown;
    };
    const normalizedMode = normalizeExecutionMode(mode);
    if (
      normalizedMode &&
      (image === undefined || image === null || (typeof image === "string" && isContainerImage(image))) &&
      (localNetwork === undefined || typeof localNetwork === "boolean") &&
      (browser === undefined || typeof browser === "boolean") &&
      (browserPersistentProfile === undefined || typeof browserPersistentProfile === "boolean")
    ) {
      return {
        mode: normalizedMode,
        image: null,
        localNetwork: localNetwork ?? false,
        browser: browser ?? false,
        browserPersistentProfile: browserPersistentProfile ?? false,
      };
    }
  } catch {
    // Falls through: a damaged file is reported like an unreadable one.
  }
  throw new WispBackendError("internal_error", "The command settings could not be read.", true);
}

/** Whether a circle lets its members run commands; off until the person says so, and whenever it cannot be read. */
export async function readCircleCommands(settingsDirectory: string): Promise<boolean> {
  try {
    const { commands } = JSON.parse(await readFile(path.join(settingsDirectory, CIRCLE_EXECUTION_FILE), "utf8")) as {
      commands?: unknown;
    };
    return commands === true;
  } catch {
    return false;
  }
}

/** No commands; the reasons are part of the revision, so the Wisp is told again when they change. */
function emptySnapshot(commandsOff: ReadonlyArray<CommandsOff> = []): IntegrationToolSnapshot {
  return {
    definitions: [],
    metadata: [],
    activeNames: [],
    revision: snapshotRevision(commandsOff.map((setting) => `commands-off:${setting}`)),
    ...(commandsOff.length ? { commandsOff } : {}),
  };
}

function invalid(): WispBackendError {
  return new WispBackendError("invalid_request", "The backend request is invalid.");
}
