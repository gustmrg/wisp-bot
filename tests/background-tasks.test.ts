import { afterEach, describe, expect, it, vi } from "vitest";
import { BackgroundTasks, type TaskRecord } from "../backend/background-tasks.js";
import type { ConversationAgentContext } from "../backend/conversation-agent.js";
import type { JobSessionSpec } from "../backend/wisp-session-plan.js";
import { defineWispTool } from "../backend/tool-schema.js";
import { z } from "zod";

const work = { title: "Build", instructions: "Run tests" };
function setup(prompt: (spec: JobSessionSpec, signal: AbortSignal) => Promise<void>) {
  const history: TaskRecord[] = [];
  let waiting: (pending: boolean) => void = () => {};
  const finished = Promise.withResolvers<string>();
  const tasks = new BackgroundTasks({
    fake: false,
    getContext: (conversationId) =>
      ({ conversationId, sessionDirectory: "/tmp/synthetic" }) as ConversationAgentContext,
    getSelection: async () => ({ providerId: "test", modelId: "mock" }),
    broker: {
      inTask: (_title, callback, run) => {
        waiting = callback;
        return run();
      },
    },
    slot: async (_, run) => run(),
    save: async (record) => {
      history.push(record);
    },
    deliver: async (_, text) => finished.resolve(text),
    sessionFactory: {
      createJobSession: async (_context, _model, spec) => ({
        sessionFile: undefined,
        getActiveToolNames: () => [],
        prompt: (_, signal) => prompt(spec, signal),
        lastAssistantMessage: () => ({ text: "Tests passed." }),
        usage: () => ({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 2 }),
        dispose: () => {},
      }),
    },
  });
  return { tasks, history, finished: finished.promise, approval: (pending: boolean) => waiting(pending) };
}
function untilStopped(signal: AbortSignal) {
  return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}
afterEach(() => vi.useRealTimers());
describe("background tasks", () => {
  it("queues the third task, isolates a card stop and stops the whole chat without touching other Wisps", async () => {
    const signals: AbortSignal[] = [];
    const began = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
    const { tasks, history } = setup(async (_, signal) => {
      began[signals.length]!.resolve();
      signals.push(signal);
      await untilStopped(signal);
    });
    for (let i = 0; i < 3; i++) await tasks.start("atlas", work);
    await tasks.start("other", work);
    await began[2]!.promise;
    const [first, , third] = tasks.list("atlas");
    expect(third?.status).toBe("Waiting");
    expect(() => tasks.stop("other", first!.id)).toThrow("Task not found");
    tasks.stop("atlas", first!.id);
    await began[3]!.promise;
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false, false, false]);
    tasks.stop("atlas");
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true, false, true]);
    await tasks.dispose();
    expect(history.filter((r) => r.status === "Stopped")).toHaveLength(4);
  });
  it("requires a router handoff and runs the worker without a second start tool", async () => {
    const specs: JobSessionSpec[] = [];
    const { tasks, finished, history } = setup(async (spec) => {
      specs.push(spec);
      if (spec.task?.router) await spec.runTools[0]!.execute("id", work, undefined, undefined, {} as never);
    });
    await tasks.start("atlas", { title: "test", instructions: "please build" }, true);
    expect(await finished).toBe("Tests passed.");
    expect(specs[0]?.tools).toEqual(["read", "ls", "find", "grep", "search_history"]);
    expect(specs[1]?.runTools).toEqual([]);
    expect(history.at(-1)).toMatchObject({ title: "Build", status: "Done", usage: { totalTokens: 2 } });
    await tasks.dispose();
  });
  it("fails closed when the router answers without delegating", async () => {
    const { tasks, finished, history } = setup(async () => {});
    await tasks.start("atlas", work, true);
    expect(await finished).toMatch(/did not start/);
    expect(history.at(-1)?.status).toBe("Failed");
    await tasks.dispose();
  });
  it("cuts off repeated tool failures and reports the failure in the chat", async () => {
    const { tasks, finished, history } = setup(async (spec, signal) => {
      const tool = spec.task!.monitor(
        defineWispTool({
          name: "read",
          label: "Read",
          description: "Test",
          parameters: z.strictObject({}),
          execute: async () => {
            throw new Error("Missing file");
          },
        }),
      );
      for (let i = 0; i < 3; i++)
        await tool.execute(String(i), {}, signal, undefined, {} as never).catch(() => undefined);
    });
    await tasks.start("atlas", work);
    expect(await finished).toMatch(/failed 3 times/);
    expect(history.at(-1)?.status).toBe("Failed");
    await tasks.dispose();
  });
  it("pauses the 30 minute deadline during approval", async () => {
    vi.useFakeTimers();
    const started = Promise.withResolvers<void>();
    const { tasks, approval, finished, history } = setup(async (spec, signal) => {
      const tool = spec.task!.monitor(
        defineWispTool({
          name: "write",
          label: "Write",
          description: "Test",
          parameters: z.strictObject({}),
          execute: async () => {
            started.resolve();
            await untilStopped(signal);
            return { content: [], details: {} };
          },
        }),
      );
      await tool.execute("id", {}, signal, undefined, {} as never);
    });
    await tasks.start("atlas", work);
    await started.promise;
    await vi.advanceTimersByTimeAsync(600000);
    approval(true);
    await vi.advanceTimersByTimeAsync(1500000);
    expect(history.at(-1)?.status).toBe("Waiting for approval");
    approval(false);
    await vi.advanceTimersByTimeAsync(1200000);
    expect(await finished).toMatch(/30-minute/);
    await tasks.dispose();
  });
});
