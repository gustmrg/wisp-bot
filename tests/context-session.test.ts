import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import { ContextSession } from "../backend/context-session.js";
import { DEFAULT_CONTEXT_POLICY } from "../shared/context-policy.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});
async function fixture(now = () => new Date(Date.now() + 25 * 3600000)) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-context-test-"));
  directories.push(directory);
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const manager = SessionManager.create(directory, directory);
  manager.appendMessage({ role: "user", content: "We selected option two: use SQLite", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "SQLite selected; migration remains pending." }],
    api: "openai-completions",
    provider: "openrouter",
    model: "test",
    usage: {
      input: 14000,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 14010,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const state = { messages: manager.buildSessionContext().messages };
  const session = {
    sessionManager: manager,
    state,
    get messages() {
      return state.messages;
    },
    refreshContext() {
      state.messages = manager.buildSessionContext().messages;
    },
    isIdle: true,
    getContextUsage: () => ({ tokens: 14010 }),
    compact: vi.fn(async () => ({ summary: "SQLite selected. Migration pending." })),
  };
  const settingsPath = path.join(directory, "settings.json");
  const onRenewed = vi.fn();
  const control = new ContextSession(session as unknown as AgentSession, settingsPath, onRenewed, now);
  await control.load();
  return { control, session, settingsPath, manager, onRenewed };
}
describe("context continuity", () => {
  it("starts a new topic by default on a return after inactivity", async () => {
    const { control, session, onRenewed } = await fixture();
    await control.beforePrompt();
    expect(session.compact).not.toHaveBeenCalled();
    expect(session.state.messages).toHaveLength(0);
    expect(onRenewed).toHaveBeenCalledWith("new_topic", expect.any(String));
  });
  it("summarizes before a return after inactivity when chosen, with continuity instructions", async () => {
    const { control, session } = await fixture();
    await control.command({ action: "save", policy: { ...DEFAULT_CONTEXT_POLICY, renewal: "compact" }, memory: "" });
    await control.beforePrompt();
    expect(session.compact).toHaveBeenCalledWith(expect.stringMatching(/decisions.*preferences.*pending work/));
    session.compact.mockRejectedValueOnce(new Error("provider failed"));
    await expect(control.beforePrompt()).rejects.toThrow("provider failed");
    expect(session.state.messages).toHaveLength(2);
  });
  it("does not interrupt active work", async () => {
    const { control, session } = await fixture();
    session.isIdle = false;
    await expect(control.command({ action: "compact" })).rejects.toThrow(/finish/);
    await expect(control.command({ action: "new_topic" })).rejects.toThrow(/finish/);
    expect(session.compact).not.toHaveBeenCalled();
    expect(session.state.messages).toHaveLength(2);
  });
  it("persists the policy across a new topic and restart", async () => {
    const { control, session, manager, settingsPath, onRenewed } = await fixture();
    await control.command({ action: "save", policy: { ...DEFAULT_CONTEXT_POLICY, idleHours: 48 } });
    await control.command({ action: "new_topic" });
    expect(session.state.messages).toHaveLength(0);
    expect(control.view().summary).toBeNull();
    expect(control.view().tokens).toBe(0);
    expect(onRenewed).toHaveBeenCalledWith("new_topic", expect.any(String));
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const restored = SessionManager.open(manager.getSessionFile()!);
    expect(restored.buildSessionContext().messages).toHaveLength(0);
    expect(restored.getEntries().filter((entry) => entry.type === "message")).toHaveLength(2);
    const reloaded = new ContextSession(session as unknown as AgentSession, settingsPath, vi.fn());
    await reloaded.load();
    expect(reloaded.view()).toMatchObject({ policy: { idleHours: 48 } });
  });
  it("restores the context the latest new topic replaced, once, told what was said since", async () => {
    const { control, session, manager, onRenewed } = await fixture();
    await control.command({ action: "new_topic" });
    const at = onRenewed.mock.calls[0][1] as string;
    manager.appendMessage({ role: "user", content: "And the cache?", timestamp: Date.now() });
    session.refreshContext();

    await expect(control.command({ action: "restore", at: "2020-01-01T00:00:00.000Z" })).rejects.toThrow(
      "This topic can no longer be restored.",
    );
    await control.command({ action: "restore", at });

    expect(onRenewed).toHaveBeenLastCalledWith("restored", at);
    expect(session.state.messages).toEqual([
      expect.objectContaining({ role: "user", content: "We selected option two: use SQLite" }),
      expect.objectContaining({ role: "assistant" }),
      expect.objectContaining({
        role: "custom",
        content: expect.stringMatching(/new topic.*\n\nUser: And the cache\?$/s),
      }),
    ]);
    await expect(control.command({ action: "restore", at })).rejects.toThrow("This topic can no longer be restored.");
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    expect(SessionManager.open(manager.getSessionFile()!).buildSessionContext().messages).toHaveLength(3);
  });
  it("restores past a new topic without messages, but not a topic before the latest", async () => {
    let minutes = 0;
    const { control, session, manager, onRenewed } = await fixture(() => new Date(Date.UTC(2026, 0, 1, 0, ++minutes)));
    await control.command({ action: "new_topic" });
    const first = onRenewed.mock.calls[0][1] as string;
    manager.appendMessage({ role: "user", content: "And the cache?", timestamp: Date.now() });
    await control.command({ action: "new_topic" });
    const second = onRenewed.mock.calls[1][1] as string;
    await control.command({ action: "new_topic" });
    const third = onRenewed.mock.calls[2][1] as string;

    await expect(control.command({ action: "restore", at: second })).rejects.toThrow(/no longer/);
    await control.command({ action: "restore", at: third });
    expect(session.state.messages).toEqual([expect.objectContaining({ role: "user", content: "And the cache?" })]);
    await expect(control.command({ action: "restore", at: first })).rejects.toThrow(/no longer/);
  });
  it("loads settings saved before the renewal choice existed", async () => {
    const { session, settingsPath } = await fixture();
    const { renewal: _, ...older } = DEFAULT_CONTEXT_POLICY;
    await writeFile(settingsPath, JSON.stringify({ policy: { ...older, idleHours: 6 }, memory: "" }));
    const reloaded = new ContextSession(session as unknown as AgentSession, settingsPath, vi.fn());
    await reloaded.load();
    expect(reloaded.view().policy).toEqual({ ...DEFAULT_CONTEXT_POLICY, idleHours: 6 });
  });
});
