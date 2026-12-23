import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BackgroundTasks,
  MAX_RUNNING_TASKS,
  taskResultContext,
  taskResultText,
  type TaskRecord,
} from "../backend/background-tasks.js";
import type { ConversationAgentContext } from "../backend/conversation-agent.js";
import type { RuntimeJobSession, ToolEndEvent } from "../backend/runtime-session.js";
import { CONVERSATION_STORAGE_POLICY } from "../backend/storage-policy.js";
import type { JobSessionSpec } from "../backend/wisp-session-plan.js";
import { defineWispTool } from "../backend/tool-schema.js";
import { z } from "zod";

const work = { title: "Build", instructions: "Run tests" };
interface Run {
  text: string;
  onToolEnd: (event: ToolEndEvent) => void;
}
function toolFailure(toolCallId: string, text: string): ToolEndEvent {
  return {
    type: "tool_execution_end",
    toolCallId,
    toolName: "edit",
    isError: true,
    result: { content: [{ type: "text", text }] },
  };
}
function setup(
  prompt: (spec: JobSessionSpec, signal: AbortSignal, run: Run) => Promise<void>,
  options: { last?: RuntimeJobSession["lastAssistantMessage"]; deliver?: () => Promise<void> } = {},
) {
  const history: TaskRecord[] = [];
  const onError = vi.fn();
  let waiting: (pending: boolean) => void = () => {};
  const finished = Promise.withResolvers<string>();
  const tasks = new BackgroundTasks({
    fake: false,
    getContext: (conversationId) =>
      ({
        conversationId,
        sessionDirectory: "/tmp/synthetic",
        userTimeZone: () => "America/Sao_Paulo",
      }) as ConversationAgentContext,
    getSelection: async () => ({ providerId: "test", modelId: "mock" }),
    broker: {
      inTask: (_title, callback, run) => {
        waiting = callback;
        return run();
      },
    },
    save: async (record) => {
      history.push(record);
    },
    deliver: async (_, text) => {
      await options.deliver?.();
      finished.resolve(text);
    },
    onError,
    sessionFactory: {
      createJobSession: async (_context, _model, spec) => ({
        sessionFile: undefined,
        getActiveToolNames: () => [],
        prompt: (text, signal, onToolEnd) => prompt(spec, signal, { text, onToolEnd: onToolEnd! }),
        lastAssistantMessage: options.last ?? (() => ({ text: "Tests passed." })),
        usage: () => ({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 2 }),
        dispose: () => {},
      }),
    },
  });
  return { tasks, history, onError, finished: finished.promise, approval: (pending: boolean) => waiting(pending) };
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
    await tasks.dispose();
    expect(history.at(-1)).toMatchObject({ title: "Build", status: "Done", usage: { totalTokens: 2 } });
  });
  it("fails closed when the router answers without delegating", async () => {
    const { tasks, finished, history } = setup(async () => {});
    await tasks.start("atlas", work, true);
    expect(await finished).toMatch(/did not start/);
    await tasks.dispose();
    expect(history.at(-1)?.status).toBe("Failed");
  });
  it("leaves a task over the limit for all Wisps waiting until another ends", async () => {
    const running: string[] = [];
    const { tasks } = setup(async (_, signal) => {
      running.push("task");
      await untilStopped(signal);
    });
    const wisps = ["one", "one", "two", "two", "three"];
    for (const wisp of wisps) await tasks.start(wisp, work);
    await vi.waitFor(() => expect(running).toHaveLength(MAX_RUNNING_TASKS));
    expect(tasks.list("three")).toMatchObject([{ status: "Waiting" }]);
    tasks.stop("one", tasks.list("one")[0]!.id);
    await vi.waitFor(() => expect(tasks.list("three")).toMatchObject([{ status: "Running" }]));
    expect(tasks.activeConversations()).toEqual(new Set(["one", "two", "three"]));
    await tasks.dispose();
    expect(tasks.activeConversations().size).toBe(0);
  });
  it("cuts off a tool that keeps failing with one error, even when it never ran, but not one with different errors", async () => {
    const different = setup(async (_spec, _signal, { onToolEnd }) => {
      for (const name of ["a.ts", "b.ts", "c.ts"]) onToolEnd(toolFailure(name, `Text not found in ${name}.`));
    });
    await different.tasks.start("atlas", work);
    expect(await different.finished).toBe("Tests passed.");

    const { tasks, finished, history } = setup(async (_spec, signal, { onToolEnd }) => {
      for (const id of ["1", "2", "3"]) onToolEnd(toolFailure(id, 'Validation failed: "path" is required.'));
      expect(signal.aborted).toBe(true);
    });
    await tasks.start("atlas", work);
    expect(await finished).toMatch(/failed 3 times.*"path" is required/);
    await tasks.dispose();
    expect(history.at(-1)?.status).toBe("Failed");
  });
  it("records a stop as a stop when it cancels several calls of one tool", async () => {
    const began = Promise.withResolvers<void>();
    const { tasks, history } = setup(async (_spec, signal, { onToolEnd }) => {
      began.resolve();
      await untilStopped(signal);
      for (const id of ["1", "2", "3"]) onToolEnd(toolFailure(id, "The tool action was cancelled."));
    });
    await tasks.start("atlas", work);
    await began.promise;
    tasks.stop("atlas");
    await tasks.dispose();
    expect(history.at(-1)).toMatchObject({ status: "Stopped" });
    expect(history.at(-1)?.error).toBeUndefined();
  });
  it("never shows a task as done when its result could not be saved", async () => {
    const failure = new Error("disk full");
    const { tasks, history, onError } = setup(async () => {}, { deliver: () => Promise.reject(failure) });
    await tasks.start("atlas", work);
    await vi.waitFor(() => expect(tasks.list("atlas")).toEqual([]));
    expect(history.map(({ status }) => status)).toEqual(["Waiting", "Running", "Failed"]);
    expect(history.at(-1)?.error).toBe("The result could not be saved.");
    expect(onError).toHaveBeenCalledWith(failure);
  });
  it("names what the provider rejected", async () => {
    const { tasks, finished } = setup(async () => {}, {
      last: () => ({ text: "", stopReason: "error", errorMessage: "401 invalid x-api-key" }),
    });
    await tasks.start("atlas", work);
    expect(await finished).toMatch(/rejected the credentials/);
  });
  it("tells both sessions when the person asked, in their time zone", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-24T01:00:00Z") });
    const prompts: string[] = [];
    const { tasks, finished } = setup(async (spec, _signal, { text }) => {
      prompts.push(text);
      if (spec.task?.router) await spec.runTools[0]!.execute("id", work, undefined, undefined, {} as never);
    });
    await tasks.start("atlas", work, true);
    await finished;
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts)
      expect(prompt).toMatch(/^\[Sent on Wed, Dec 23, 2026, 10:00\sPM \(America\/Sao_Paulo\)\]/);
  });
  it("shortens a result to one message and marks it as the task's in the main session", () => {
    const { maxTextLength } = CONVERSATION_STORAGE_POLICY;
    const long = taskResultText({ title: "Build", status: "Done" }, "x".repeat(maxTextLength));
    expect(long).toHaveLength(maxTextLength);
    expect(long).toMatch(/^Build — Done\n\nx+\n\n\[Shortened: /);
    const text = taskResultText({ title: "Build", status: "Failed" }, "No access.");
    expect(taskResultContext({ title: "Build", status: "Failed" }, text)).toBe(
      '[Your background task "Build" failed and sent the user this message:]\n\nBuild — Failed\n\nNo access.',
    );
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
