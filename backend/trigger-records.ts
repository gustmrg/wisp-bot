import type { SessionReportUsage } from "../shared/contracts.js";
import { PLUGIN_IDS } from "../shared/plugins.js";
import { isoTime } from "../shared/schedule.js";
import {
  MAX_TRIGGER_INTERVAL_MS,
  MIN_TRIGGER_INTERVAL_MS,
  WEBHOOK_SOURCE_ID,
  type Trigger,
  type TriggerEventRecord,
  type TriggerEventStatus,
  type TriggerLastRun,
  type TriggerPauseReason,
  type TriggerRun,
  type TriggerRunStatus,
} from "../shared/triggers.js";

const RUN_STATUSES: ReadonlyArray<TriggerRunStatus> = ["delivered", "silent", "failed"];
const PAUSE_REASONS: ReadonlyArray<TriggerPauseReason> = [
  "person",
  "poll_failures",
  "run_failures",
  "access_revoked",
  "plugin_unavailable",
];
const EVENT_STATUSES: ReadonlyArray<TriggerEventStatus> = ["pending", "running", "done", "failed", "dropped"];

type Fields = Record<string, unknown>;

function asFields(value: unknown): Fields | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : undefined;
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isNames(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isId);
}

function optional<T>(value: unknown, parse: (value: unknown) => T | undefined): { ok: boolean; value?: T } {
  if (value === undefined) return { ok: true };
  const parsed = parse(value);
  return parsed === undefined ? { ok: false } : { ok: true, value: parsed };
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function oneOf<T extends string>(values: ReadonlyArray<T>) {
  return (value: unknown): T | undefined => (values.includes(value as T) ? (value as T) : undefined);
}

function pauseOf(value: unknown): Trigger["paused"] {
  const fields = asFields(value);
  const reason = oneOf(PAUSE_REASONS)(fields?.reason);
  const at = isoTime(fields?.at);
  return reason && at ? { reason, at } : undefined;
}

function lastRunOf(value: unknown): TriggerLastRun | undefined {
  const fields = asFields(value);
  const status = oneOf(RUN_STATUSES)(fields?.status);
  const endedAt = isoTime(fields?.endedAt);
  if (!fields || !isId(fields.runId) || !isId(fields.eventTitle) || !status || !endedAt) return undefined;
  const errorCode = optional(fields.errorCode, optionalString);
  const deliveryErrorCode = optional(fields.deliveryErrorCode, optionalString);
  if (!errorCode.ok || !deliveryErrorCode.ok) return undefined;
  return {
    runId: fields.runId,
    eventTitle: fields.eventTitle,
    status,
    endedAt,
    ...(errorCode.value ? { errorCode: errorCode.value } : {}),
    ...(deliveryErrorCode.value ? { deliveryErrorCode: deliveryErrorCode.value } : {}),
  };
}

function usageOf(value: unknown): SessionReportUsage | undefined {
  const fields = asFields(value);
  if (!fields) return undefined;
  const keys = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens"] as const;
  if (!keys.every((key) => isCount(fields[key]))) return undefined;
  return Object.fromEntries(keys.map((key) => [key, fields[key]])) as unknown as SessionReportUsage;
}

/** A stored trigger, or undefined when the record is not valid. */
export function normalizeTrigger(value: unknown): Trigger | undefined {
  const record = asFields(value);
  if (!record) return undefined;
  const pluginId = oneOf([...PLUGIN_IDS, WEBHOOK_SOURCE_ID])(record.pluginId);
  const config = asFields(record.config);
  const createdAt = isoTime(record.createdAt);
  const updatedAt = isoTime(record.updatedAt);
  const nextPollAt = optional(record.nextPollAt, isoTime);
  const lastPollAt = optional(record.lastPollAt, isoTime);
  const lastPollError = optional(record.lastPollError, optionalString);
  const cursor = optional(record.cursor, optionalString);
  const paused = optional(record.paused, pauseOf);
  const lastRun = optional(record.lastRun, lastRunOf);
  const webhookSecretAt = optional(record.webhookSecretAt, isoTime);
  const pendingEventCount = optional(record.pendingEventCount, (v) => (isCount(v) ? v : undefined));
  if (
    !isId(record.id) ||
    !isId(record.conversationId) ||
    typeof record.title !== "string" ||
    !record.title.trim() ||
    !pluginId ||
    !isId(record.triggerId) ||
    !config ||
    typeof record.configSummary !== "string" ||
    typeof record.intervalMs !== "number" ||
    !Number.isSafeInteger(record.intervalMs) ||
    record.intervalMs < MIN_TRIGGER_INTERVAL_MS ||
    record.intervalMs > MAX_TRIGGER_INTERVAL_MS ||
    typeof record.instructions !== "string" ||
    !record.instructions.trim() ||
    !isNames(record.skills) ||
    !isNames(record.tools) ||
    (record.useMemory !== undefined && typeof record.useMemory !== "boolean") ||
    typeof record.bootstrapped !== "boolean" ||
    typeof record.state !== "string" ||
    !isCount(record.consecutivePollFailures) ||
    !isCount(record.consecutiveRunFailures) ||
    !isCount(record.runCount) ||
    !createdAt ||
    !updatedAt ||
    !nextPollAt.ok ||
    !lastPollAt.ok ||
    !lastPollError.ok ||
    !cursor.ok ||
    !paused.ok ||
    !lastRun.ok ||
    !pendingEventCount.ok ||
    !webhookSecretAt.ok
  ) {
    return undefined;
  }
  return {
    id: record.id,
    conversationId: record.conversationId,
    title: record.title,
    pluginId,
    triggerId: record.triggerId,
    config,
    configSummary: record.configSummary,
    intervalMs: record.intervalMs,
    instructions: record.instructions,
    skills: [...record.skills],
    tools: [...record.tools],
    ...(record.useMemory === true ? { useMemory: true } : {}),
    bootstrapped: record.bootstrapped,
    ...(cursor.value !== undefined ? { cursor: cursor.value } : {}),
    state: record.state,
    ...(nextPollAt.value ? { nextPollAt: nextPollAt.value } : {}),
    ...(lastPollAt.value ? { lastPollAt: lastPollAt.value } : {}),
    ...(lastPollError.value ? { lastPollError: lastPollError.value } : {}),
    consecutivePollFailures: record.consecutivePollFailures,
    consecutiveRunFailures: record.consecutiveRunFailures,
    ...(paused.value ? { paused: paused.value } : {}),
    runCount: record.runCount,
    ...(lastRun.value ? { lastRun: lastRun.value } : {}),
    ...(pendingEventCount.value !== undefined ? { pendingEventCount: pendingEventCount.value } : {}),
    ...(webhookSecretAt.value ? { webhookSecretAt: webhookSecretAt.value } : {}),
    createdAt,
    updatedAt,
  };
}

/** A stored trigger event, or undefined when the record is not valid. */
export function normalizeTriggerEvent(value: unknown): TriggerEventRecord | undefined {
  const record = asFields(value);
  if (!record) return undefined;
  const payload = asFields(record.payload);
  const status = oneOf(EVENT_STATUSES)(record.status);
  const createdAt = isoTime(record.createdAt);
  const occurredAt = optional(record.occurredAt, isoTime);
  if (
    !isId(record.id) ||
    !isId(record.triggerId) ||
    !isId(record.dedupeKey) ||
    !isId(record.title) ||
    !payload ||
    !status ||
    !createdAt ||
    !occurredAt.ok
  ) {
    return undefined;
  }
  return {
    id: record.id,
    triggerId: record.triggerId,
    dedupeKey: record.dedupeKey,
    title: record.title,
    ...(occurredAt.value ? { occurredAt: occurredAt.value } : {}),
    payload,
    status,
    createdAt,
  };
}

/** A stored trigger run, or undefined when the record is not valid. */
export function normalizeTriggerRun(value: unknown): TriggerRun | undefined {
  const record = asFields(value);
  if (!record) return undefined;
  const startedAt = isoTime(record.startedAt);
  const endedAt = optional(record.endedAt, isoTime);
  const status = optional(record.status, oneOf(RUN_STATUSES));
  const eventId = optional(record.eventId, optionalString);
  const errorCode = optional(record.errorCode, optionalString);
  const deliveryErrorCode = optional(record.deliveryErrorCode, optionalString);
  const skipReason = optional(record.skipReason, optionalString);
  const usage = optional(record.usage, usageOf);
  const messageId = optional(record.messageId, optionalString);
  const sessionFile = optional(record.sessionFile, optionalString);
  if (
    !isId(record.id) ||
    !isId(record.triggerId) ||
    !isId(record.conversationId) ||
    !isId(record.eventTitle) ||
    !startedAt ||
    ![endedAt, status, eventId, errorCode, deliveryErrorCode, skipReason, usage, messageId, sessionFile].every(
      ({ ok }) => ok,
    )
  ) {
    return undefined;
  }
  return {
    id: record.id,
    triggerId: record.triggerId,
    ...(eventId.value ? { eventId: eventId.value } : {}),
    conversationId: record.conversationId,
    eventTitle: record.eventTitle,
    startedAt,
    ...(endedAt.value ? { endedAt: endedAt.value } : {}),
    ...(status.value ? { status: status.value } : {}),
    ...(errorCode.value ? { errorCode: errorCode.value } : {}),
    ...(deliveryErrorCode.value ? { deliveryErrorCode: deliveryErrorCode.value } : {}),
    ...(skipReason.value ? { skipReason: skipReason.value } : {}),
    ...(usage.value ? { usage: usage.value } : {}),
    ...(messageId.value ? { messageId: messageId.value } : {}),
    ...(sessionFile.value ? { sessionFile: sessionFile.value } : {}),
  };
}
