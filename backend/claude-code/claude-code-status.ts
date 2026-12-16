import { constants } from "node:fs";
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  detectClaudeCode,
  minimumClaudeCodeVersion,
  systemClaudeCodeRunner,
  type ClaudeCodeRunner,
  type ClaudeCodeStatus,
} from "./claude-code-cli.js";
import { claudeCodeUnavailableMessage, type ClaudeCodePlanUsageView } from "../../shared/claude-code.js";
import type { ClaudeCodePlanUsage } from "./claude-code-events.js";

/**
 * How long a status is trusted before the next check runs it again: a ready
 * one for a minute, and one the person is fixing (signing in, updating) only
 * for a few seconds, so settings see the fix soon.
 */
const READY_TTL_MS = 60_000;
const NOT_READY_TTL_MS = 5_000;

export { claudeCodeUnavailableMessage };

export interface FindClaudeCodeOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  access?: (file: string, mode?: number) => Promise<void>;
}

/**
 * The first `claude` on PATH (or standard user/system install directories that
 * GUI launchers often omit from PATH), as an absolute path, or undefined.
 */
export async function findClaudeCode(
  searchPath?: string,
  options: FindClaudeCodeOptions = {},
): Promise<string | undefined> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const check = options.access ?? access;
  const isWin = platform === "win32";
  const pathImpl = isWin ? path.win32 : path.posix;
  const delimiter = isWin ? ";" : ":";
  const envPath =
    searchPath ??
    env.PATH ??
    (isWin ? Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] : undefined) ??
    "";
  const home = options.homedir ?? (isWin ? env.USERPROFILE || os.homedir() : env.HOME || os.homedir());
  const appData = isWin
    ? (env.APPDATA ?? Object.entries(env).find(([key]) => key.toLowerCase() === "appdata")?.[1])
    : undefined;
  const fallbackDirectories = isWin
    ? [...(home ? [pathImpl.join(home, ".local", "bin")] : []), ...(appData ? [pathImpl.join(appData, "npm")] : [])]
    : [...(home ? [pathImpl.join(home, ".local", "bin")] : []), "/opt/homebrew/bin", "/usr/local/bin"];
  const directories: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...envPath.split(delimiter), ...fallbackDirectories]) {
    const directory = raw.trim();
    if (!directory) continue;
    const key = isWin ? directory.toLowerCase() : directory;
    if (seen.has(key)) continue;
    seen.add(key);
    directories.push(directory);
  }
  const binaries = isWin ? ["claude.exe", "claude.cmd"] : ["claude"];
  for (const directory of directories) {
    for (const binary of binaries) {
      const candidate = pathImpl.join(directory, binary);
      try {
        await check(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Not here.
      }
    }
  }
  return undefined;
}

export interface ClaudeCodeStatusServiceOptions {
  find?: () => Promise<string | undefined>;
  runner?: (executable: string) => ClaudeCodeRunner;
  minimumVersion?: () => Promise<string>;
  now?: () => number;
}

/**
 * Whether this server can run Claude Code Wisps. Checking runs `claude`, so
 * the result is kept for a minute; the model service and session factory read
 * the latest one synchronously.
 */
export class ClaudeCodeStatusService {
  private readonly find: () => Promise<string | undefined>;
  private readonly runner: (executable: string) => ClaudeCodeRunner;
  private readonly minimumVersion: () => Promise<string>;
  private readonly now: () => number;
  private latest:
    | {
        status: ClaudeCodeStatus;
        executable: string | undefined;
        checkedAt: number;
        /** The last check could not run `claude`, so `status` is from an earlier one. */
        unconfirmed?: true;
      }
    | undefined;
  private pending: Promise<ClaudeCodeStatus> | undefined;
  private planUsage: ClaudeCodePlanUsageView | undefined;
  private readonly listeners = new Set<(status: ClaudeCodeStatus) => void>();

  constructor(options: ClaudeCodeStatusServiceOptions = {}) {
    this.find = options.find ?? (() => findClaudeCode());
    this.runner = options.runner ?? systemClaudeCodeRunner;
    this.minimumVersion = options.minimumVersion ?? minimumClaudeCodeVersion;
    this.now = options.now ?? Date.now;
  }

  /** The latest status, or undefined before the first check. */
  current(): ClaudeCodeStatus | undefined {
    return this.latest && this.withPlanUsage(this.latest.status);
  }

  /** Keeps the plan's usage the latest turn reported, shown with a ready status. */
  recordPlanUsage(usage: ClaudeCodePlanUsage | undefined): void {
    if (!usage) return;
    this.planUsage = {
      limited: usage.status === "rejected",
      windows: (["five_hour", "seven_day"] as const).flatMap((window) => {
        const value = usage.windows[window];
        return value
          ? [{ window, utilization: value.utilization, resetsAt: new Date(value.resetsAt * 1000).toISOString() }]
          : [];
      }),
    };
  }

  /**
   * Calls `listener` when a check finds Claude Code in a different state than
   * the one before it, such as ready again after `claude update`; the first
   * check is not a change. Returns a function that stops it.
   */
  onChange(listener: (status: ClaudeCodeStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The `claude` the latest check found. */
  executable(): string | undefined {
    return this.latest?.executable;
  }

  /** Checks again unless the latest result is recent; `force` always checks. */
  async refresh(force = false): Promise<ClaudeCodeStatus> {
    const confirmedReady = this.latest?.status.state === "ready" && !this.latest.unconfirmed;
    const ttl = confirmedReady ? READY_TTL_MS : NOT_READY_TTL_MS;
    if (!force && this.latest && this.now() - this.latest.checkedAt < ttl)
      return this.withPlanUsage(this.latest.status);
    this.pending ??= this.check().finally(() => {
      this.pending = undefined;
    });
    return this.withPlanUsage(await this.pending);
  }

  private withPlanUsage(status: ClaudeCodeStatus): ClaudeCodeStatus {
    return status.state === "ready" && this.planUsage ? { ...status, planUsage: this.planUsage } : status;
  }

  /**
   * A `claude` that is there but does not answer, as on a busy or slow server,
   * says nothing about its install or sign-in. A ready status then stands, and
   * the next check comes soon: taking it for missing or signed out would leave
   * every Claude Code Wisp without a model until its model is applied again.
   */
  private async check(): Promise<ClaudeCodeStatus> {
    const executable = await this.find();
    if (!executable) return this.remember({ state: "missing" }, executable);
    const run = this.runner(executable);
    let unanswered = false;
    const status = await detectClaudeCode(
      async (args) => {
        try {
          return await run(args);
        } catch (error) {
          unanswered = true;
          throw error;
        }
      },
      await this.minimumVersion(),
    );
    const previous = this.latest;
    if (unanswered && previous?.status.state === "ready" && previous.executable === executable) {
      this.latest = { ...previous, checkedAt: this.now(), unconfirmed: true };
      return previous.status;
    }
    return this.remember(status, executable);
  }

  private remember(status: ClaudeCodeStatus, executable: string | undefined): ClaudeCodeStatus {
    const previous = this.latest?.status.state;
    this.latest = { status, executable, checkedAt: this.now() };
    if (previous && previous !== status.state) for (const listener of this.listeners) listener(status);
    return status;
  }
}
