import { systemTimeZone, zonedParts, zonedTime } from "./time-zone.js";

export interface ContextPolicy {
  mode: "idle" | "daily" | "both" | "none";
  /** What an automatic renewal does: start a new topic, or summarize the context and continue. */
  renewal: "new_topic" | "compact";
  idleHours: number;
  minimumTokens: number;
  dailyHour: number;
}

export const DEFAULT_CONTEXT_POLICY: ContextPolicy = {
  mode: "idle",
  renewal: "new_topic",
  idleHours: 24,
  minimumTokens: 12_000,
  dailyHour: 4,
};

export interface ContextView {
  policy: ContextPolicy;
  summary: string | null;
  lastRenewedAt: string | null;
  lastActivityAt: string | null;
  tokens: number;
}

export type ContextCommand =
  | { action: "get" }
  | { action: "save"; policy: ContextPolicy }
  | { action: "compact" }
  | { action: "new_topic" }
  /** Undoes the latest new topic, the one started at `at`: the context before it comes back, with what was said since. */
  | { action: "restore"; at: string };

/**
 * How a conversation's context changed: summarized, cleared for a new topic,
 * or brought back from before the latest new topic.
 */
export type ContextRenewal = "compacted" | "new_topic" | "restored";

export interface ContextRequest {
  conversationId: string;
  command: ContextCommand;
}

/** Fills fields saved before they existed, so older settings keep loading. */
export function withPolicyDefaults(value: unknown): unknown {
  return value && typeof value === "object" ? { ...DEFAULT_CONTEXT_POLICY, ...value } : value;
}

export function isContextPolicy(value: unknown): value is ContextPolicy {
  if (!value || typeof value !== "object") return false;
  const policy = value as ContextPolicy;
  return (
    Object.keys(policy).every((key) => ["mode", "renewal", "idleHours", "minimumTokens", "dailyHour"].includes(key)) &&
    ["idle", "daily", "both", "none"].includes(policy.mode) &&
    ["new_topic", "compact"].includes(policy.renewal) &&
    Number.isInteger(policy.idleHours) &&
    policy.idleHours >= 1 &&
    policy.idleHours <= 720 &&
    Number.isInteger(policy.minimumTokens) &&
    policy.minimumTokens >= 1000 &&
    policy.minimumTokens <= 200000 &&
    Number.isInteger(policy.dailyHour) &&
    policy.dailyHour >= 0 &&
    policy.dailyHour <= 23
  );
}

export function shouldRenewContext(
  policy: ContextPolicy,
  lastActivity: string | null,
  tokens: number,
  now: Date,
  timeZone: string = systemTimeZone(),
): boolean {
  if (!lastActivity || tokens < policy.minimumTokens || policy.mode === "none") return false;
  const last = Date.parse(lastActivity);
  if (!Number.isFinite(last) || last >= now.getTime()) return false;
  const idle = now.getTime() - last >= policy.idleHours * 3600000;
  // The most recent time the clock showed `dailyHour` in the user's time zone.
  const today = zonedParts(now, timeZone);
  let boundary = zonedTime({ ...today, hour: policy.dailyHour, minute: 0 }, timeZone);
  if (boundary > now)
    boundary = zonedTime({ ...today, day: today.day - 1, hour: policy.dailyHour, minute: 0 }, timeZone);
  const daily = last < boundary.getTime();
  return policy.mode === "idle" ? idle : policy.mode === "daily" ? daily : idle || daily;
}
