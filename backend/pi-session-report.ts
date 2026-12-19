import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent" with {
  "resolution-mode": "import",
};

import type {
  AuxiliaryTask,
  SessionReportEvent,
  SessionReportModelUsage,
  SessionReportToolCall,
  SessionReportUsage,
  WispSessionReport,
} from "../shared/contracts.js";
import { AUXILIARY_USAGE_ENTRY } from "./image-transcriber.js";
import { FALLBACK_ENTRY } from "./model-fallback.js";
import type { ModelPricing } from "./model-pricing-service.js";
import { safeId } from "./pi-event-translator.js";
import type { CommandResultDetails } from "../shared/execution.js";
import { describeMcpAlias, getToolMetadata } from "../shared/tool-catalog.js";
import { outlineCommand } from "./command-outline.js";
import { RUN_COMMAND_TOOL } from "./execution-service.js";

const ALLOWED_ARGUMENT_KEYS = [
  "path",
  "pattern",
  "include",
  "glob",
  "query",
  "regex",
  "id",
  "issueId",
  "teamId",
  "stateId",
  "title",
  "description",
  "assigneeId",
] as const;
const MAX_TOOL_CALLS = 50;
const MAX_EVENTS = 50;
const MAX_ARGUMENT_SUMMARY_CHARACTERS = 200;

export type SessionPricingLookup = (providerId: string, modelId: string) => ModelPricing | null;

export interface BuildSessionReportOptions {
  workspaceDirectory: string;
  getPricing: SessionPricingLookup;
  /**
   * Prices from the model catalog, for models `getPricing` does not cover.
   * Used only for cache savings; cost keeps the cost Pi recorded with each turn.
   */
  getCatalogPricing?: SessionPricingLookup;
  /** A readable name for an MCP tool alias, with its connection's name; undefined when no connection has it. */
  describeMcpTool?: (alias: string) => string | undefined;
  now?: () => Date;
}

type AssistantSessionMessage = Extract<SessionMessageEntry["message"], { role: "assistant" }>;
type ToolResultSessionMessage = Extract<SessionMessageEntry["message"], { role: "toolResult" }>;

interface ModelUsageBucket {
  providerId: string;
  modelId: string;
  turns: number;
  /** Auxiliary rows count calls, and are priced only with the cost Pi recorded. */
  auxiliary?: { task: AuxiliaryTask; calls: number };
  /** Turns a Claude plan paid for, recorded by Claude Code sessions. */
  plan?: true;
  usage: SessionReportUsage;
  /** Cost Pi recorded with each turn, used when no current price is available. */
  recordedCostUsd: number | null;
}

interface SessionUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  cost?: { total?: number };
}

export function buildSessionReport(
  sessionId: string,
  entries: ReadonlyArray<SessionEntry>,
  options: BuildSessionReportOptions,
): WispSessionReport {
  const now = options.now ?? (() => new Date());
  const usageByModel = new Map<string, ModelUsageBucket>();
  const toolCalls: SessionReportToolCall[] = [];
  const toolCallIndexById = new Map<string, number>();
  const events: SessionReportEvent[] = [];
  // Safe tool identities persisted with the session keep old calls visible in
  // reports even after the MCP connection that provided them was removed.
  const historicalToolNames = new Set<string>();
  let totals = emptyUsage();
  let turns = 0;
  let compactionUsage = emptyUsage();
  let compactionCost: number | null = 0;
  let auxiliaryUsage = emptyUsage();
  let piVersion: string | undefined;

  for (const entry of entries) {
    if (entry.type !== "message") {
      if (entry.type === "custom" && entry.customType === "wisp:runtime") {
        const version = (entry.data as { version?: unknown } | undefined)?.version;
        if (typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version)) piVersion = version;
      }
      if (entry.type === "custom" && entry.customType === "wisp:mcp-tools") {
        const tools = (entry.data as { tools?: unknown } | undefined)?.tools;
        if (Array.isArray(tools)) {
          for (const tool of tools) {
            const name = (tool as { name?: unknown } | undefined)?.name;
            if (typeof name === "string" && /^mcp_[a-z0-9_]+$/.test(name)) historicalToolNames.add(name);
          }
        }
      }
      if (entry.type === "custom" && entry.customType === "wisp:retry") {
        const phase = (entry.data as { phase?: unknown } | undefined)?.phase;
        if (phase === "started" || phase === "finished")
          events.push({
            kind: phase === "started" ? "retry_started" : "retry_finished",
            timestamp: entry.timestamp,
            detail: phase === "started" ? "Retry started" : "Retry finished",
          });
      }
      if (entry.type === "custom" && entry.customType === FALLBACK_ENTRY) {
        const model = (entry.data as { model?: unknown } | undefined)?.model;
        if (typeof model === "string")
          events.push({
            kind: "fallback",
            timestamp: entry.timestamp,
            detail: `The model failed; the fallback model ${model
              .replace(/[\u0000-\u001f\u007f]/gu, " ")
              .trim()
              .slice(0, 256)} answered`,
          });
      }
      if (entry.type === "custom" && entry.customType === AUXILIARY_USAGE_ENTRY) {
        const usage = auxiliaryEntryUsage(entry.data);
        if (usage) {
          totals = addUsage(totals, usage.usage);
          auxiliaryUsage = addUsage(auxiliaryUsage, usage.usage);
          accumulateAuxiliaryUsage(usage, usageByModel);
        }
      }
      if (entry.type === "compaction") {
        if (entry.usage) {
          totals = addUsage(totals, entry.usage);
          compactionUsage = addUsage(compactionUsage, entry.usage);
          const cost = entry.usage.cost?.total;
          compactionCost =
            compactionCost !== null && typeof cost === "number" && Number.isFinite(cost) && cost > 0
              ? compactionCost + cost
              : null;
        }
        events.push({
          kind: "compaction",
          timestamp: entry.timestamp,
          detail:
            typeof entry.tokensBefore === "number" && Number.isFinite(entry.tokensBefore)
              ? `Context compacted (${formatTokenCount(entry.tokensBefore)} tokens before)`
              : "Context compacted",
        });
      }
      continue;
    }
    const message = entry.message as SessionMessageEntry["message"];
    if (message.role === "assistant") {
      const assistantMessage = message as AssistantSessionMessage;
      turns += 1;
      if (assistantMessage.usage) {
        totals = addUsage(totals, assistantMessage.usage);
        accumulateModelUsage(assistantMessage, usageByModel);
      }
      if (assistantMessage.stopReason === "error") {
        events.push({
          kind: "error",
          timestamp: entry.timestamp,
          detail: "The model request failed. Provider details are hidden for privacy.",
        });
      }
      for (const block of assistantMessage.content) {
        if (!block || typeof block !== "object" || block.type !== "toolCall") continue;
        if (!getToolMetadata(block.name) && !historicalToolNames.has(block.name)) continue;
        const toolCall: SessionReportToolCall = {
          toolCallId: safeId(typeof block.id === "string" ? block.id : "tool-call"),
          toolName: block.name,
          toolLabel: toolLabel(block.name, options),
          ...(block.name === RUN_COMMAND_TOOL
            ? { argumentSummary: "", ...summarizeCommand(block.arguments) }
            : { argumentSummary: summarizeToolArguments(block.arguments, options.workspaceDirectory) }),
          status: "pending",
          timestamp: entry.timestamp,
        };
        toolCalls.push(toolCall);
        toolCallIndexById.set(toolCall.toolCallId, toolCalls.length - 1);
      }
      continue;
    }
    const toolResult = message as ToolResultSessionMessage;
    if (toolResult.role === "toolResult") {
      const index = toolCallIndexById.get(safeId(toolResult.toolCallId));
      const existing = index === undefined ? undefined : toolCalls[index];
      if (existing && index !== undefined) {
        const imageModel = imageModelOf(toolResult.details);
        const commandResult = existing.toolName === RUN_COMMAND_TOOL ? commandResultOf(toolResult) : undefined;
        toolCalls[index] = {
          ...existing,
          status: toolResult.isError ? "error" : "completed",
          ...(imageModel ? { imageModel } : {}),
          ...(commandResult ? { commandResult } : {}),
        };
      }
    }
  }

  const normalCost = estimateCost(usageByModel, options.getPricing);
  return {
    sessionId,
    generatedAt: now().toISOString(),
    ...(piVersion ? { piVersion } : {}),
    turns,
    totals: {
      ...totals,
      costUsd: normalCost === null || compactionCost === null ? null : normalCost + compactionCost,
      cacheSavingsUsd: estimateCacheSavings(usageByModel, options),
    },
    compactionUsage,
    ...(auxiliaryUsage.totalTokens > 0 ? { auxiliaryUsage } : {}),
    ...(compactionUsage.totalTokens > 0 ? { compactionCostUsd: compactionCost } : {}),
    models: summarizeModelUsage(usageByModel, options),
    toolCalls: toolCalls.slice(-MAX_TOOL_CALLS),
    events: events.slice(-MAX_EVENTS),
  };
}

export function summarizeToolArguments(args: unknown, workspaceDirectory: string): string {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  const prototype = Object.getPrototypeOf(args);
  if (prototype !== Object.prototype && prototype !== null) return "";
  const record = args as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of ALLOWED_ARGUMENT_KEYS) {
    const value = record[key];
    if (typeof value !== "string" || !value) continue;
    parts.push(`${key}: ${key === "path" ? summarizeWorkspacePath(value, workspaceDirectory) : "[value hidden]"}`);
  }
  return truncate(parts.join("; "), MAX_ARGUMENT_SUMMARY_CHARACTERS);
}

function toolLabel(name: string, options: BuildSessionReportOptions): string | undefined {
  if (name.startsWith("mcp_")) return options.describeMcpTool?.(name) ?? describeMcpAlias(name)?.label;
  return getToolMetadata(name)?.label;
}

const MAX_PURPOSE_CHARACTERS = 120;
const SECRET_LIKE_PATTERN = /sk-|key[=_-]|token[=_-]|secret[=_-]|bearer|passw/i;

/** What a command ran and what the Wisp said it was for; never its arguments. */
function summarizeCommand(args: unknown): Pick<SessionReportToolCall, "commandOutline" | "purpose"> {
  if (!args || typeof args !== "object" || Array.isArray(args)) return {};
  const { command, description } = args as Record<string, unknown>;
  const commandOutline = typeof command === "string" ? outlineCommand(command) : "";
  const purpose =
    typeof description === "string"
      ? truncate(
          description
            .replace(/[\u0000-\u001f\u007f]+/gu, " ")
            .replace(/\s+/g, " ")
            .trim(),
          MAX_PURPOSE_CHARACTERS,
        )
      : "";
  return {
    ...(commandOutline ? { commandOutline } : {}),
    ...(purpose && !SECRET_LIKE_PATTERN.test(purpose) ? { purpose } : {}),
  };
}

/**
 * How a command ended: from the details the run_command tool records, or,
 * for sessions from before it did, from the status line Pi appends to the
 * output. Nothing else of the output is read.
 */
function commandResultOf(toolResult: ToolResultSessionMessage): SessionReportToolCall["commandResult"] {
  const recorded = (toolResult.details as { commandResult?: CommandResultDetails } | undefined)?.commandResult;
  const result: NonNullable<SessionReportToolCall["commandResult"]> = {};
  if (recorded && typeof recorded === "object") {
    if (Number.isInteger(recorded.exitCode)) result.exitCode = recorded.exitCode;
    if (typeof recorded.durationMs === "number" && Number.isFinite(recorded.durationMs) && recorded.durationMs >= 0)
      result.durationMs = Math.round(recorded.durationMs);
  }
  const text = toolResult.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).at(-1) ?? "";
  const status = text.trimEnd().split("\n").at(-1)?.trim() ?? "";
  const exited = /^Command exited with code (\d{1,3})$/.exec(status);
  if (exited && result.exitCode === undefined) result.exitCode = Number(exited[1]);
  if (/^Command timed out after \d+ seconds$/.test(status)) result.stopped = "timeout";
  if (status === "Command aborted") result.stopped = "aborted";
  return Object.keys(result).length ? result : undefined;
}

function tokenCount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

export function emptyUsage(): SessionReportUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 };
}

function addUsage(current: SessionReportUsage, usage: SessionUsage): SessionReportUsage {
  const input = tokenCount(usage.input);
  const output = tokenCount(usage.output);
  return {
    inputTokens: current.inputTokens + input,
    outputTokens: current.outputTokens + output,
    cacheReadTokens: current.cacheReadTokens + tokenCount(usage.cacheRead),
    cacheWriteTokens: current.cacheWriteTokens + tokenCount(usage.cacheWrite),
    totalTokens:
      current.totalTokens +
      (usage.totalTokens === undefined
        ? input + output + tokenCount(usage.cacheRead) + tokenCount(usage.cacheWrite)
        : tokenCount(usage.totalTokens)),
  };
}

function accumulateModelUsage(message: AssistantSessionMessage, usageByModel: Map<string, ModelUsageBucket>): void {
  const usage = message.usage;
  if (!usage) return;
  const plan = (message as { billing?: unknown }).billing === "plan";
  const key = `${plan ? "plan:" : ""}${message.provider}:${message.model}`;
  const bucket = usageByModel.get(key) ?? {
    providerId: message.provider,
    modelId: message.model,
    turns: 0,
    usage: emptyUsage(),
    recordedCostUsd: 0,
    ...(plan ? { plan: true as const } : {}),
  };
  bucket.turns += 1;
  bucket.usage = addUsage(bucket.usage, usage);
  const recorded = recordedCost(usage);
  bucket.recordedCostUsd =
    bucket.recordedCostUsd === null || recorded === null ? null : bucket.recordedCostUsd + recorded;
  usageByModel.set(key, bucket);
}

const MAX_MODEL_NAME_CHARACTERS = 200;

/**
 * The image model a read used, from its result details: `transcription` for
 * an image, `pdf.transcription` for scanned pages. Only the model's name is
 * kept; nothing read from the file is.
 */
function imageModelOf(details: unknown): SessionReportToolCall["imageModel"] | undefined {
  if (!details || typeof details !== "object") return undefined;
  const record = details as { transcription?: unknown; pdf?: { transcription?: unknown } };
  const image = record.transcription as { model?: unknown; status?: unknown; cached?: unknown } | undefined;
  const pages = record.pdf?.transcription as { model?: unknown; pages?: unknown; cachedPages?: unknown } | undefined;
  const transcription = image ?? pages;
  if (!transcription || typeof transcription.model !== "string") return undefined;
  const name = transcription.model.replace(/[\u0000-\u001f\u007f]/gu, " ").trim();
  if (!name) return undefined;
  const fromCache = image
    ? image.status === "done" && image.cached === true
    : Array.isArray(pages?.pages) &&
      pages.pages.length > 0 &&
      Array.isArray(pages.cachedPages) &&
      pages.cachedPages.length === pages.pages.length;
  return { name: truncate(name, MAX_MODEL_NAME_CHARACTERS), fromCache };
}

interface AuxiliaryEntryUsage {
  task: AuxiliaryTask;
  providerId: string;
  modelId: string;
  usage: SessionUsage;
}

/** Reads a `wisp:auxiliary-usage` entry, ignoring malformed ones rather than failing the report. */
function auxiliaryEntryUsage(data: unknown): AuxiliaryEntryUsage | null {
  if (!data || typeof data !== "object") return null;
  const record = data as { task?: unknown; providerId?: unknown; modelId?: unknown; usage?: unknown };
  if (record.task !== "imageUnderstanding" && record.task !== "decision" && record.task !== "dreaming") return null;
  if (typeof record.providerId !== "string" || !record.providerId || record.providerId.length > 256) return null;
  if (typeof record.modelId !== "string" || !record.modelId || record.modelId.length > 256) return null;
  if (!record.usage || typeof record.usage !== "object") return null;
  return {
    task: record.task,
    providerId: record.providerId,
    modelId: record.modelId,
    usage: record.usage as SessionUsage,
  };
}

/** Auxiliary calls get their own row, apart from the same model's conversation turns. */
function accumulateAuxiliaryUsage(entry: AuxiliaryEntryUsage, usageByModel: Map<string, ModelUsageBucket>): void {
  const key = `auxiliary:${entry.task}:${entry.providerId}:${entry.modelId}`;
  const bucket = usageByModel.get(key) ?? {
    providerId: entry.providerId,
    modelId: entry.modelId,
    turns: 0,
    auxiliary: { task: entry.task, calls: 0 },
    usage: emptyUsage(),
    recordedCostUsd: 0,
  };
  bucket.auxiliary!.calls += 1;
  bucket.usage = addUsage(bucket.usage, entry.usage);
  const recorded = recordedCost(entry.usage);
  bucket.recordedCostUsd =
    bucket.recordedCostUsd === null || recorded === null ? null : bucket.recordedCostUsd + recorded;
  usageByModel.set(key, bucket);
}

function summarizeModelUsage(
  usageByModel: Map<string, ModelUsageBucket>,
  options: Pick<BuildSessionReportOptions, "getPricing" | "getCatalogPricing">,
): ReadonlyArray<SessionReportModelUsage> {
  return [...usageByModel.values()].map((bucket) => ({
    providerId: bucket.providerId,
    modelId: bucket.modelId,
    turns: bucket.turns,
    usage: bucket.usage,
    costUsd: costForBucket(bucket, options.getPricing),
    cacheSavingsUsd: cacheSavingsForBucket(bucket, options),
    ...(bucket.auxiliary ? { auxiliary: { ...bucket.auxiliary } } : {}),
    ...(bucket.plan ? { plan: true as const } : {}),
  }));
}

function estimateCost(usageByModel: Map<string, ModelUsageBucket>, getPricing: SessionPricingLookup): number | null {
  let total = 0;
  for (const bucket of usageByModel.values()) {
    const cost = costForBucket(bucket, getPricing);
    if (cost === null) return null;
    total += cost;
  }
  return total;
}

// Current OpenRouter prices win; otherwise fall back to the cost Pi recorded
// from its own model catalog (e.g. direct providers such as Z.AI or Anthropic).
function costForBucket(bucket: ModelUsageBucket, getPricing: SessionPricingLookup): number | null {
  if (bucket.plan) return 0;
  if (bucket.auxiliary) return bucket.recordedCostUsd;
  return costForUsage(bucket.usage, getPricing(bucket.providerId, bucket.modelId)) ?? bucket.recordedCostUsd;
}

// A zero recorded cost for a turn that used tokens means Pi had no price for
// the model, so it stays unknown rather than free.
function recordedCost(usage: SessionUsage): number | null {
  const tokens = addUsage(emptyUsage(), usage).totalTokens;
  if (tokens === 0) return 0;
  const total = usage.cost?.total;
  return typeof total === "number" && Number.isFinite(total) && total > 0 ? total : null;
}

function costForUsage(usage: SessionReportUsage, pricing: ModelPricing | null): number | null {
  if (!pricing || (usage.cacheWriteTokens > 0 && pricing.cacheWritePerMillionTokens === undefined)) return null;
  return (
    (usage.inputTokens / 1_000_000) * pricing.inputPerMillionTokens +
    (usage.outputTokens / 1_000_000) * pricing.outputPerMillionTokens +
    (usage.cacheReadTokens / 1_000_000) * pricing.cacheReadPerMillionTokens +
    (usage.cacheWriteTokens / 1_000_000) * (pricing.cacheWritePerMillionTokens ?? 0)
  );
}

/**
 * What cache reads saved against full input price, less the premium paid to
 * write the cache. Compaction is left out: Pi does not record its model.
 */
function estimateCacheSavings(
  usageByModel: Map<string, ModelUsageBucket>,
  options: Pick<BuildSessionReportOptions, "getPricing" | "getCatalogPricing">,
): number | null {
  let total = 0;
  for (const bucket of usageByModel.values()) {
    const savings = cacheSavingsForBucket(bucket, options);
    if (savings === null) return null;
    total += savings;
  }
  return total;
}

/** One model's cache savings, as `estimateCacheSavings` adds them up; null when its price is unknown. */
function cacheSavingsForBucket(
  bucket: ModelUsageBucket,
  options: Pick<BuildSessionReportOptions, "getPricing" | "getCatalogPricing">,
): number | null {
  const { cacheReadTokens, cacheWriteTokens } = bucket.usage;
  // A plan's turns cost nothing more, so its cache saves nothing.
  if (bucket.plan || (cacheReadTokens === 0 && cacheWriteTokens === 0)) return 0;
  const pricing =
    options.getPricing(bucket.providerId, bucket.modelId) ??
    options.getCatalogPricing?.(bucket.providerId, bucket.modelId) ??
    null;
  if (!pricing || (cacheWriteTokens > 0 && pricing.cacheWritePerMillionTokens === undefined)) return null;
  return (
    (cacheReadTokens / 1_000_000) * (pricing.inputPerMillionTokens - pricing.cacheReadPerMillionTokens) -
    (cacheWriteTokens / 1_000_000) * ((pricing.cacheWritePerMillionTokens ?? 0) - pricing.inputPerMillionTokens)
  );
}

function summarizeWorkspacePath(value: string, workspaceDirectory: string): string {
  const normalized = value.replaceAll("\\", "/");
  const workspace = workspaceDirectory.replaceAll("\\", "/").replace(/\/$/, "");
  const relative =
    workspace && normalized.startsWith(`${workspace}/`) ? `./${normalized.slice(workspace.length + 1)}` : normalized;
  if (
    /^(?:[a-z]:|\/)|[\r\n\x00-\x1f]|(?:^|\/)\.\.(?:\/|$)|(?:sk-|key[=_-]|token[=_-]|secret[=_-]|bearer)/i.test(relative)
  )
    return "[path hidden]";
  return "[workspace path]";
}

function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength)}…`;
}

function formatTokenCount(value: number): string {
  return Number.isFinite(value) ? value.toLocaleString("en-US") : String(value);
}
