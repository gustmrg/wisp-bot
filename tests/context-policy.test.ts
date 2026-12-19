import { describe, expect, it } from "vitest";
import { DEFAULT_CONTEXT_POLICY, shouldRenewContext } from "../shared/context-policy.js";
import { parseContextRequest } from "../backend/validators.js";

describe("context renewal policy", () => {
  const now = new Date(2026, 8, 5, 10);
  const older = new Date(now.getTime() - 25 * 3600000).toISOString();
  it("requires both inactivity and a sufficiently large context", () => {
    expect(shouldRenewContext(DEFAULT_CONTEXT_POLICY, older, 12000, now)).toBe(true);
    expect(shouldRenewContext(DEFAULT_CONTEXT_POLICY, older, 11999, now)).toBe(false);
    expect(shouldRenewContext(DEFAULT_CONTEXT_POLICY, now.toISOString(), 20000, now)).toBe(false);
    expect(shouldRenewContext(DEFAULT_CONTEXT_POLICY, null, 20000, now)).toBe(false);
    expect(shouldRenewContext(DEFAULT_CONTEXT_POLICY, "invalid", 20000, now)).toBe(false);
    expect(shouldRenewContext({ ...DEFAULT_CONTEXT_POLICY, mode: "none" }, older, 20000, now)).toBe(false);
  });
  it("uses the latest local daily boundary, including before today's scheduled hour", () => {
    const policy = { ...DEFAULT_CONTEXT_POLICY, mode: "daily" as const };
    expect(shouldRenewContext(policy, new Date(2026, 8, 5, 3).toISOString(), 20000, now)).toBe(true);
    expect(shouldRenewContext(policy, new Date(2026, 8, 5, 5).toISOString(), 20000, now)).toBe(false);
    expect(shouldRenewContext(policy, new Date(2026, 8, 4, 5).toISOString(), 20000, new Date(2026, 8, 5, 3))).toBe(
      false,
    );
    expect(
      shouldRenewContext({ ...policy, mode: "both", idleHours: 1 }, new Date(2026, 8, 5, 5).toISOString(), 20000, now),
    ).toBe(true);
  });
  it("reads the daily hour in the user's time zone", () => {
    const policy = { ...DEFAULT_CONTEXT_POLICY, mode: "daily" as const };
    // 19:00 in Tokyo, so today's 04:00 there was 2026-09-04T19:00Z; in UTC it was 2026-09-05T04:00Z.
    const at = new Date("2026-09-05T10:00:00Z");
    expect(shouldRenewContext(policy, "2026-09-04T18:00:00Z", 20000, at, "Asia/Tokyo")).toBe(true);
    expect(shouldRenewContext(policy, "2026-09-04T20:00:00Z", 20000, at, "Asia/Tokyo")).toBe(false);
    expect(shouldRenewContext(policy, "2026-09-04T20:00:00Z", 20000, at, "UTC")).toBe(true);
  });
  it("rejects malformed IPC actions, invalid policies and the saved memory of earlier versions", () => {
    const { renewal: _, ...incomplete } = DEFAULT_CONTEXT_POLICY;
    for (const command of [
      { action: "delete" },
      { action: "get", extra: true },
      { action: "save", policy: DEFAULT_CONTEXT_POLICY, memory: "" },
      { action: "save", policy: incomplete },
      { action: "save", policy: { ...DEFAULT_CONTEXT_POLICY, idleHours: 0 } },
      { action: "save", policy: { ...DEFAULT_CONTEXT_POLICY, renewal: "delete" } },
      { action: "restore" },
      { action: "restore", at: "yesterday" },
      { action: "restore", at: "2026-09-05T10:00:00.000Z", extra: true },
    ]) {
      expect(() => parseContextRequest({ conversationId: "one", command })).toThrow();
    }
    expect(
      parseContextRequest({ conversationId: "one", command: { action: "save", policy: DEFAULT_CONTEXT_POLICY } })
        .command,
    ).toEqual({ action: "save", policy: DEFAULT_CONTEXT_POLICY });
    const restore = { action: "restore", at: "2026-09-05T10:00:00.000Z" };
    expect(parseContextRequest({ conversationId: "one", command: restore }).command).toEqual(restore);
  });
});
