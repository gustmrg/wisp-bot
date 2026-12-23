import { readdir, lstat, readFile, stat } from "node:fs/promises";

import path from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

import type { UsageReport, UsageReportRequest, WispUsageRow, WispSessionReport } from "../shared/contracts.js";
import { WispBackendError } from "./backend-error.js";
import type { ConversationRepository } from "./conversation-repository.js";
import { AUXILIARY_USAGE_ENTRY } from "./image-transcriber.js";
import type { ModelPricingService } from "./model-pricing-service.js";
import { addModelUsage, addTotals, createUsageReport, mergeModelUsage, type ModelUsage } from "./usage-report.js";
import { buildSessionReport, emptyUsage, type SessionPricingLookup } from "./pi-session-report.js";
import { CLAUDE_CODE_USAGE_FILE, claudeCodeFallbackSessionFiles } from "./claude-code/claude-code-usage-log.js";
import { DREAMING_USAGE_DIRECTORY } from "./storage-layout.js";

const MAX_SESSION_FILE_BYTES = 25 * 1024 * 1024;
const MAX_USAGE_CACHE_ENTRIES = 500;

interface CachedUsageFile {
  mtimeMs: number;
  size: number;
  entries: ReadonlyArray<SessionEntry>;
}

export class SessionReportService {
  private readonly repository: ConversationRepository;
  private readonly pricing: ModelPricingService;
  private readonly catalogPricing: SessionPricingLookup | undefined;
  private readonly describeMcpTool: ((alias: string) => string | undefined) | undefined;
  /** Compact usage-only entries per session file, keyed by path and validated by `(mtimeMs, size)`. */
  private readonly usageCache = new Map<string, CachedUsageFile>();

  constructor(
    repository: ConversationRepository,
    pricing: ModelPricingService,
    catalogPricing?: SessionPricingLookup,
    describeMcpTool?: (alias: string) => string | undefined,
  ) {
    this.repository = repository;
    this.pricing = pricing;
    this.catalogPricing = catalogPricing;
    this.describeMcpTool = describeMcpTool;
  }

  async getSessionReport(conversationId: string): Promise<WispSessionReport | null> {
    const context = this.repository.getPiSessionContext(conversationId);
    if (!context) return null;
    const entries =
      (await this.claudeCodeEntries(context.sessionDirectory, context.piSessionFile)) ??
      (context.piSessionFile
        ? await readSessionEntries(context.piSessionFile).catch((error) => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw error;
          })
        : null);
    if (!entries) return null;
    await this.pricing.ensureFresh();
    return buildSessionReport(context.piSessionId ?? context.sessionId, entries, {
      workspaceDirectory: context.workspaceDirectory,
      getPricing: (providerId, modelId) => this.pricing.getPricing(providerId, modelId),
      getCatalogPricing: this.catalogPricing,
      describeMcpTool: this.describeMcpTool,
    });
  }

  async getUsageReport(request: UsageReportRequest): Promise<UsageReport> {
    await this.pricing.ensureFresh();
    const report = createUsageReport(request, new Date(), this.pricing.getUpdatedAt());
    const periodStartMs = report.from ? Date.parse(report.from) : null;
    const seenFiles = request.conversationId === undefined && periodStartMs === null ? new Set<string>() : undefined;
    const rows: WispUsageRow[] = [];
    let decisions: WispUsageRow;
    if (request.conversationId !== undefined) {
      // A circle's members, counting only their sessions in it.
      for (const member of this.repository.getCircleAgentContext(request.conversationId).members) {
        // A member's session there has no folder until its first turn.
        rows.push(
          await this.usageRow(
            report,
            member.wispId,
            member.name,
            member.workspaceDirectory,
            { optional: [member.sessionDirectory] },
            periodStartMs,
            seenFiles,
          ),
        );
      }
      decisions = await this.usageRow(
        report,
        request.conversationId,
        DECISION_MODEL_ROW,
        "",
        { optional: [this.repository.circleDecisionUsageDirectory(request.conversationId)] },
        periodStartMs,
        seenFiles,
      );
    } else {
      for (const context of this.repository.listAgentContexts()) {
        const tasks = await this.usageRow(
          report,
          "tasks:" + context.conversationId,
          context.name + " — Background tasks",
          context.workspaceDirectory,
          { optional: [path.join(context.sessionDirectory, "tasks")] },
          periodStartMs,
          seenFiles,
        );
        if (tasks.totals.totalTokens) rows.push({ ...tasks, tasksOf: context.conversationId });
        // The Wisp's sessions in circles and its dreams count as its own; one not started has no folder yet.
        rows.push(
          await this.usageRow(
            report,
            context.conversationId,
            context.name,
            context.workspaceDirectory,
            {
              required: [context.sessionDirectory],
              optional: [
                ...this.repository.listCircleSessionDirectories(context.wispId),
                path.join(context.sessionDirectory, DREAMING_USAGE_DIRECTORY),
              ],
            },
            periodStartMs,
            seenFiles,
          ),
        );
      }
      decisions = await this.usageRow(
        report,
        DECISION_MODEL_ROW_ID,
        DECISION_MODEL_ROW,
        "",
        { optional: this.repository.listCircleDecisionUsageDirectories() },
        periodStartMs,
        seenFiles,
      );
    }
    if (seenFiles) {
      for (const cachedFile of this.usageCache.keys()) {
        if (!seenFiles.has(cachedFile)) this.usageCache.delete(cachedFile);
      }
    }
    // A row only once it was used; a Wisp has one either way.
    if (decisions.totals.totalTokens > 0) rows.push({ ...decisions, decisionModel: true });
    const models: ModelUsage = new Map();
    for (const row of rows) {
      addTotals(report.totals, row.totals);
      mergeModelUsage(models, row.models ?? []);
    }
    report.wisps = rows;
    report.models = [...models.values()];
    return report;
  }

  /**
   * A Wisp's usage in the report's period, from its session folders. A
   * missing required folder makes the report incomplete; a missing optional
   * one has no usage.
   */
  private async usageRow(
    report: UsageReport,
    conversationId: string,
    name: string,
    workspaceDirectory: string,
    directories: { required?: ReadonlyArray<string>; optional?: ReadonlyArray<string> },
    periodStartMs: number | null,
    seenFiles?: Set<string>,
  ): Promise<WispUsageRow> {
    const row: WispUsageRow = {
      conversationId,
      name,
      sessions: 0,
      totals: { ...emptyUsage(), costUsd: 0, cacheSavingsUsd: 0 },
    };
    const models: ModelUsage = new Map();
    const markIncomplete = () => {
      report.incomplete = true;
      row.totals.costUsd = null;
      row.totals.cacheSavingsUsd = null;
    };
    // Files are Pi's durable history, including sessions preceding a restart or compaction,
    // a Claude Code Wisp's usage log, and the sessions its fallback model answered in.
    // Read sequentially so large workspaces cannot allocate all session files at once.
    const paths: string[] = [];
    for (const directory of directories.required ?? []) {
      let files: string[];
      try {
        files = await readdir(directory);
      } catch {
        markIncomplete();
        return row;
      }
      paths.push(...(await sessionFiles(directory, files)));
    }
    for (const directory of directories.optional ?? []) {
      paths.push(...(await sessionFiles(directory, await readdir(directory).catch(() => [] as string[]))));
    }
    for (const file of paths) {
      seenFiles?.add(file);
      try {
        const entries = await this.readUsageEntries(file, periodStartMs);
        if (entries === null) continue;
        const filtered = entries.filter(
          (entry) => (!report.from || entry.timestamp >= report.from) && entry.timestamp <= report.generatedAt,
        );
        const session = buildSessionReport("usage", filtered, {
          workspaceDirectory,
          getPricing: (provider, model) => this.pricing.getPricing(provider, model),
          getCatalogPricing: this.catalogPricing,
        });
        if (session.turns > 0) row.sessions += 1;
        addTotals(row.totals, session.totals);
        addModelUsage(models, session);
      } catch {
        this.usageCache.delete(file);
        markIncomplete();
      }
    }
    row.models = [...models.values()];
    return row;
  }

  /**
   * Returns cached usage entries for `file`, or null when the file's mtime is older
   * than a bounded report period and therefore cannot contain in-period turns.
   */
  private async readUsageEntries(
    file: string,
    periodStartMs: number | null,
  ): Promise<ReadonlyArray<SessionEntry> | null> {
    const info = await lstat(file);
    if (!info.isFile()) {
      throw new WispBackendError("internal_error", "The session cannot be summarized.", false);
    }
    if (periodStartMs !== null && info.mtimeMs < periodStartMs) return null;
    const cached = this.usageCache.get(file);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      // Refresh insertion order for bounded LRU eviction.
      this.usageCache.delete(file);
      this.usageCache.set(file, cached);
      return cached.entries;
    }
    const entries = compactUsageEntries(await readSessionEntries(file, info));
    this.usageCache.delete(file);
    this.usageCache.set(file, { mtimeMs: info.mtimeMs, size: info.size, entries });
    if (this.usageCache.size > MAX_USAGE_CACHE_ENTRIES) {
      const oldest = this.usageCache.keys().next().value;
      if (oldest !== undefined) this.usageCache.delete(oldest);
    }
    return entries;
  }

  /**
   * A Claude Code Wisp's session: its usage log, with the turns its
   * fallback model answered, in time order. Null when the Wisp last ran on Pi.
   */
  private async claudeCodeEntries(
    sessionDirectory: string,
    piSessionFile: string | null,
  ): Promise<SessionEntry[] | null> {
    const log = path.join(sessionDirectory, CLAUDE_CODE_USAGE_FILE);
    const modified = async (file: string) => (await stat(file).catch(() => null))?.mtimeMs;
    const logModified = await modified(log);
    if (logModified === undefined) return null;
    const piModified = piSessionFile ? await modified(piSessionFile) : undefined;
    if (piModified !== undefined && piModified > logModified) return null;
    const entries = await readSessionEntries(log);
    for (const file of await claudeCodeFallbackSessionFiles(sessionDirectory)) {
      entries.push(...(await readSessionEntries(file)));
    }
    return entries.sort((left, right) => left.timestamp.localeCompare(right.timestamp));
  }
}

/** A session folder's history: its `.jsonl` files and its Claude Code fallback sessions. */
/** The row of what decision models used, which belongs to no Wisp. */
const DECISION_MODEL_ROW = "Decision model";
const DECISION_MODEL_ROW_ID = "decision-model";

async function sessionFiles(directory: string, files: ReadonlyArray<string>): Promise<string[]> {
  return [
    ...files.filter((file) => file.endsWith(".jsonl")).map((file) => path.join(directory, file)),
    ...(await claudeCodeFallbackSessionFiles(directory)),
  ];
}

/** Drops bulky text and tool payloads not used by usage reports so the per-file cache stays small. */
function compactUsageEntries(entries: ReadonlyArray<SessionEntry>): SessionEntry[] {
  const compacted: SessionEntry[] = [];
  for (const entry of entries) {
    if (entry.type === "message") {
      if (entry.message.role !== "assistant") continue;
      compacted.push({ ...entry, message: { ...entry.message, content: [] } });
      continue;
    }
    if (entry.type === "compaction") {
      if (entry.usage) compacted.push({ ...entry, summary: "" });
      continue;
    }
    if (entry.type === "custom" && entry.customType === AUXILIARY_USAGE_ENTRY) {
      compacted.push(entry);
    }
  }
  return compacted;
}

async function readSessionEntries(
  file: string,
  prestat?: { isFile(): boolean; size: number },
): Promise<SessionEntry[]> {
  const info = prestat ?? (await lstat(file));
  if (!info.isFile() || info.size > MAX_SESSION_FILE_BYTES) {
    throw new WispBackendError("internal_error", "The session cannot be summarized.", false);
  }
  const contents = await readFile(file, "utf8");
  if (Buffer.byteLength(contents) > MAX_SESSION_FILE_BYTES) throw new Error("Session exceeds size limit");
  const lines = contents.split("\n").filter((line) => line.trim());
  const entries: SessionEntry[] = [];
  for (const line of lines) {
    const value = JSON.parse(line);
    if (
      !value ||
      typeof value !== "object" ||
      typeof value.type !== "string" ||
      typeof value.timestamp !== "string" ||
      !Number.isFinite(Date.parse(value.timestamp))
    ) {
      throw new Error("Invalid session entry");
    }
    if (value.type !== "session")
      entries.push({ ...value, timestamp: new Date(value.timestamp).toISOString() } as SessionEntry);
  }
  return entries;
}
