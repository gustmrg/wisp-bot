import type { SessionReportUsage } from "./contracts.js";
import type { ChatId } from "./conversations.js";
import type { PluginId } from "./plugins.js";

/** Triggers a single Wisp may hold at once. */
export const MAX_TRIGGERS_PER_WISP = 10;
/** Runs kept for each trigger; older records are removed as new ones arrive. */
export const MAX_TRIGGER_RUNS_KEPT = 50;
/** Deduplicated events remembered per trigger so older records do not grow without bound. */
export const MAX_TRIGGER_EVENTS_KEPT = 200;
/** Events at most queued from a single poll. */
export const MAX_TRIGGER_EVENTS_PER_POLL = 5;
/** Pending events at most waiting for one trigger at once. */
export const MAX_PENDING_TRIGGER_EVENTS = 20;
/** Shortest allowed polling interval (2 minutes). */
export const MIN_TRIGGER_INTERVAL_MS = 2 * 60_000;
/** Default polling interval (5 minutes). */
export const DEFAULT_TRIGGER_INTERVAL_MS = 5 * 60_000;
/** Longest allowed polling interval (24 hours). */
export const MAX_TRIGGER_INTERVAL_MS = 24 * 60 * 60_000;
/** Largest saved LLM state a run may leave for the next, in bytes of UTF-8. */
export const MAX_TRIGGER_STATE_BYTES = 16 * 1024;
/** Largest opaque poller cursor a plugin may persist, in bytes of UTF-8. */
export const MAX_TRIGGER_CURSOR_BYTES = 16 * 1024;
/** Largest serialized event payload stored for a trigger run, in bytes of UTF-8. */
export const MAX_TRIGGER_PAYLOAD_BYTES = 16 * 1024;
/** Webhook deliveries accepted per minute for one trigger. */
export const MAX_WEBHOOK_DELIVERIES_PER_MINUTE = 10;
export const DEFAULT_WEBHOOK_PORT = 8788;
export const MAX_TRIGGER_TITLE_LENGTH = 80;
export const MAX_TRIGGER_INSTRUCTIONS_LENGTH = 16_000;
export const MAX_TRIGGER_EVENT_TITLE_LENGTH = 200;
export const MAX_TRIGGER_DEDUPE_KEY_LENGTH = 256;
export const MAX_TRIGGER_SKILLS = 20;
export const MAX_TRIGGER_TOOLS = 50;

/**
 * What a trigger started by HTTP deliveries stores as its plugin. It is not a
 * plugin ID, so builds from before webhooks skip these triggers.
 */
export const WEBHOOK_SOURCE_ID = "webhook";
export const WEBHOOK_TRIGGER_ID = "webhook_received";
export type TriggerSourceId = PluginId | typeof WEBHOOK_SOURCE_ID;

/**
 * - `delivered`: the run's final response was added to the conversation.
 * - `silent`: the run ended with `skip_delivery`.
 * - `failed`: the run did not finish, or finished with nothing to deliver.
 */
export type TriggerRunStatus = "delivered" | "silent" | "failed";

/**
 * Why a trigger is paused:
 * - `person`: paused manually by the user.
 * - `poll_failures`: paused after consecutive polling failures.
 * - `run_failures`: paused after consecutive agent run failures.
 * - `access_revoked`: the Wisp lost access to the trigger's plugin.
 * - `plugin_unavailable`: the plugin was disabled or its sign-in expired.
 */
export type TriggerPauseReason = "person" | "poll_failures" | "run_failures" | "access_revoked" | "plugin_unavailable";

export type TriggerEventStatus = "pending" | "running" | "done" | "failed" | "dropped";

/** The outcome of a trigger's most recent agent run, kept on the trigger for list views. */
export interface TriggerLastRun {
  runId: string;
  eventTitle: string;
  status: TriggerRunStatus;
  endedAt: string;
  errorCode?: string;
  deliveryErrorCode?: string;
}

/**
 * An event trigger belonging to a Wisp's own conversation. Events come from
 * polling a plugin in backend code without calling an LLM, or from webhook
 * deliveries; each launches an isolated unattended Wisp run.
 */
export interface Trigger {
  id: string;
  /** The Wisp's own conversation, where results are delivered and from which the trigger is managed. */
  conversationId: ChatId;
  title: string;
  pluginId: TriggerSourceId;
  /** Canonical trigger identifier within the plugin catalog, e.g. `linear_issue_updated`. */
  triggerId: string;
  /** Validated plugin-specific trigger configuration. */
  config: Record<string, unknown>;
  /** Human-readable, secret-free summary of `config` for cards and settings lists. */
  configSummary: string;
  /** Polling cadence in milliseconds; a webhook keeps a valid value that nothing uses. */
  intervalMs: number;
  /** Self-contained instructions for each event run; runs do not see conversation history. */
  instructions: string;
  skills: ReadonlyArray<string>;
  /** Tools pre-approved for unattended event runs. */
  tools: ReadonlyArray<string>;
  /** Whether runs read the Wisp's memory (off by default, read-only when on). */
  useMemory?: boolean;
  /** True after the initial silent baseline poll has captured existing items. */
  bootstrapped: boolean;
  /** Opaque poller state persisted between polls (e.g. ETag, watermark, seen IDs). */
  cursor?: string;
  /** Optional text state saved by the Wisp across runs with `save_job_state`. */
  state: string;
  /** When the next poll is due (ISO 8601, UTC). */
  nextPollAt?: string;
  /** When the last poll finished (ISO 8601, UTC). */
  lastPollAt?: string;
  /** Sanitized error message from the last failed poll, cleared on success. */
  lastPollError?: string;
  consecutivePollFailures: number;
  consecutiveRunFailures: number;
  paused?: { reason: TriggerPauseReason; at: string };
  runCount: number;
  lastRun?: TriggerLastRun;
  /** Number of pending events currently queued for this trigger (populated in views). */
  pendingEventCount?: number;
  /** When a webhook's current secret was created, absent without one. The secret itself is never readable. */
  webhookSecretAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TriggerEventRecord {
  id: string;
  triggerId: string;
  dedupeKey: string;
  title: string;
  occurredAt?: string;
  payload: Record<string, unknown>;
  status: TriggerEventStatus;
  createdAt: string;
}

export interface TriggerRun {
  id: string;
  triggerId: string;
  eventId?: string;
  conversationId: ChatId;
  eventTitle: string;
  startedAt: string;
  endedAt?: string;
  status?: TriggerRunStatus;
  errorCode?: string;
  deliveryErrorCode?: string;
  skipReason?: string;
  usage?: SessionReportUsage;
  messageId?: string;
  sessionFile?: string;
}

/** The listener that takes webhook deliveries, apart from the server's own API. */
export interface WebhookReceiverView {
  enabled: boolean;
  /** Whether the server's configuration decides if it is on, instead of Settings. */
  managed: boolean;
  /** Where deliveries go, followed by the trigger's ID, e.g. `http://127.0.0.1:8788/hooks/`. */
  baseUrl: string;
  port: number;
  /** Why it could not start while enabled. */
  error?: string;
}

export interface TriggersView {
  triggers: ReadonlyArray<Trigger>;
  /** Absent on servers from before webhooks. */
  webhookReceiver?: WebhookReceiverView;
}

/** A webhook's new secret. Only the reply to the request that created it ever carries it. */
export interface WebhookSecret {
  triggerId: string;
  secret: string;
}

export interface SetWebhookReceiverRequest {
  enabled: boolean;
}

export interface TriggerRunsView {
  triggerId: string;
  runs: ReadonlyArray<TriggerRun>;
}

export interface TriggerRequest {
  triggerId: string;
}

export interface SetTriggerMemoryRequest {
  triggerId: string;
  useMemory: boolean;
}

/** Describes a polling interval in plain English, e.g. "Every 5 minutes" or "Every 2 hours". */
export function formatTriggerInterval(intervalMs: number): string {
  const minutes = Math.round(intervalMs / 60_000);
  if (minutes < 60) return minutes === 1 ? "Every minute" : `Every ${minutes} minutes`;
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? "Every hour" : `Every ${hours} hours`;
  }
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return `Every ${hours}h ${rem}m`;
}
