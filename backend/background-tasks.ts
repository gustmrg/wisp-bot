import { randomUUID } from "node:crypto";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import { z } from "zod";
import { WispBackendError, sanitizeBackendError } from "./backend-error.js";
import { systemTimeZone } from "../shared/time-zone.js";
import { providerError, type JobRunnerOptions } from "./job-runner.js";
import { currentTimeNote } from "./message-schedule.js";
import { CONVERSATION_STORAGE_POLICY } from "./storage-policy.js";
import { defineWispTool } from "./tool-schema.js";
import { ToolLoopGuard, repeatedFailureMessage } from "./tool-loop-guard.js";
import type { RuntimeJobSession } from "./runtime-session.js";
import type { ToolAuthorizationBroker } from "./tool-authorization-broker.js";

/**
 * Tasks running at once across all Wisps. They have their own slots, apart
 * from chats and jobs, because a task keeps its slot while it waits for approval.
 */
export const MAX_RUNNING_TASKS = 4;
const MAX_RUNNING_TASKS_PER_WISP = 2;
const SHORTENED_NOTE = "\n\n[Shortened: the result was too long for one message.]";

export const taskRequest = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("start"),
    conversationId: z.string().min(1).max(200),
    text: z.string().trim().min(1).max(32000),
  }),
  z.strictObject({
    action: z.literal("stop"),
    conversationId: z.string().min(1).max(200),
    taskId: z.uuid().optional(),
  }),
]);
const instructions = z.strictObject({
  title: z.string().trim().min(1).max(120),
  instructions: z.string().trim().min(1).max(32000),
});
type Work = z.infer<typeof instructions>;
export interface TaskRecord extends Work {
  fromComposer?: boolean;
  id: string;
  conversationId: string;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  status: "Waiting" | "Running" | "Waiting for approval" | "Done" | "Failed" | "Stopped";
  step?: string;
  error?: string;
  sessionFile?: string;
  usage?: ReturnType<RuntimeJobSession["usage"]>;
}
interface Options extends Pick<JobRunnerOptions, "sessionFactory" | "getContext" | "getSelection"> {
  save: (record: TaskRecord) => Promise<void>;
  deliver: (record: TaskRecord, text: string) => Promise<void>;
  broker: Pick<ToolAuthorizationBroker, "inTask">;
  onError?: (error: unknown) => void;
  fake: boolean;
}

/** The chat message a finished task leaves, shortened to what one message can hold. */
export function taskResultText(record: Pick<TaskRecord, "title" | "status">, result: string): string {
  const text = `${record.title} — ${record.status}\n\n${result}`;
  const { maxTextLength } = CONVERSATION_STORAGE_POLICY;
  return text.length <= maxTextLength ? text : text.slice(0, maxTextLength - SHORTENED_NOTE.length) + SHORTENED_NOTE;
}

/** What the Wisp's own session receives, so it never reads a task's result as the person's words. */
export function taskResultContext(record: Pick<TaskRecord, "title" | "status">, text: string): string {
  const outcome = record.status === "Done" ? "finished" : "failed";
  return `[Your background task "${record.title}" ${outcome} and sent the user this message:]\n\n${text}`;
}

const response = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
function startTool(start: (work: Work) => Promise<string>) {
  return defineWispTool({
    name: "start_task",
    label: "Start background task",
    description:
      "Start independent work in the background when requested. Give self-contained instructions including relevant context. The task shares the workspace. Confirm the start briefly and end your turn.",
    parameters: instructions,
    execute: async (_, work) => response(await start(work)),
  });
}
export function taskTools(host: BackgroundTasks, conversationId: string) {
  return [
    startTool((work) => host.start(conversationId, work)),
    defineWispTool({
      name: "list_tasks",
      label: "List background tasks",
      description: "List pending and running tasks in this chat.",
      parameters: z.strictObject({}),
      execute: async () => response(JSON.stringify(host.list(conversationId))),
    }),
    defineWispTool({
      name: "stop_task",
      label: "Stop background task",
      description: "Stop one task in this chat by ID.",
      parameters: z.strictObject({ id: z.uuid() }),
      execute: async (_, { id }) => {
        host.stop(conversationId, id);
        return response("Stopping task.");
      },
    }),
  ];
}

interface Entry {
  record: TaskRecord;
  controller: AbortController;
  routed: boolean;
  ready: boolean;
  running: boolean;
  finished?: Promise<void>;
}
export class BackgroundTasks {
  private readonly entries = new Map<string, Entry>();
  private closed = false;
  constructor(private readonly options: Options) {}
  /** Pending and running tasks; one whose end is being saved no longer counts. */
  private active() {
    return [...this.entries.values()].map(({ record }) => record).filter((record) => !record.endedAt);
  }
  list(conversationId: string) {
    return this.active()
      .filter((record) => record.conversationId === conversationId)
      .map(({ id, title, status }) => ({ id, title, status }));
  }
  activeConversations(): Set<string> {
    return new Set(this.active().map((record) => record.conversationId));
  }
  async start(conversationId: string, work: Work, routed = false) {
    this.options.getContext(conversationId);
    if (this.closed || this.list(conversationId).length >= 50)
      throw new WispBackendError("invalid_request", "Background tasks are unavailable or the queue is full.");
    const record: TaskRecord = {
      ...work,
      fromComposer: routed,
      id: randomUUID(),
      conversationId,
      createdAt: new Date().toISOString(),
      status: "Waiting",
    };
    const entry: Entry = { record, controller: new AbortController(), routed, ready: false, running: false };
    this.entries.set(record.id, entry);
    try {
      await this.options.save({ ...record });
    } catch (error) {
      this.entries.delete(record.id);
      throw error;
    }
    entry.ready = true;
    this.pump();
    return `Started task ${record.id}`;
  }
  stop(conversationId: string, id?: string) {
    if (id && this.entries.get(id)?.record.conversationId !== conversationId)
      throw new WispBackendError("not_found", "Task not found.");
    for (const entry of this.entries.values())
      if (entry.record.conversationId === conversationId && (!id || entry.record.id === id)) entry.controller.abort();
    this.pump();
  }
  async dispose() {
    this.closed = true;
    for (const entry of this.entries.values()) entry.controller.abort();
    this.pump();
    await Promise.allSettled([...this.entries.values()].map((e) => e.finished));
  }
  private hasSlot(conversationId: string): boolean {
    const running = [...this.entries.values()].filter((entry) => entry.running);
    const own = running.filter((entry) => entry.record.conversationId === conversationId);
    return running.length < MAX_RUNNING_TASKS && own.length < MAX_RUNNING_TASKS_PER_WISP;
  }
  /** Starts what fits, oldest first. A stopped task needs no slot: it only records that it ended. */
  private pump() {
    for (const entry of this.entries.values()) {
      if (!entry.ready || entry.running) continue;
      if (!entry.controller.signal.aborted && !this.hasSlot(entry.record.conversationId)) continue;
      entry.running = true;
      entry.finished = this.execute(entry)
        .catch((error) => this.options.onError?.(error))
        .finally(() => {
          this.entries.delete(entry.record.id);
          this.pump();
        });
    }
  }
  private async execute({ record, controller, routed }: Entry) {
    const { signal } = controller;
    let result = "";
    let remaining = 30 * 60_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let since = 0;
    let approvals = 0;
    let failure = "";
    /** Whatever ended the task first is its outcome: calls cancelled by a stop are not failures. */
    const fail = (message: string) => {
      if (signal.aborted) return;
      failure = message;
      controller.abort();
    };
    const arm = () => {
      since = Date.now();
      timer = setTimeout(() => fail("The task reached its 30-minute limit."), remaining);
    };
    const save = () => this.options.save({ ...record });
    /** Wrap the shared Wisp tools so both runtimes report progress and use the same approval clock. */
    const monitor = (tool: ToolDefinition): ToolDefinition => ({
      ...tool,
      execute: async (...args) => {
        signal.throwIfAborted();
        record.step = tool.label;
        await save();
        return this.options.broker.inTask(
          record.title,
          (waiting) => {
            approvals += waiting ? 1 : -1;
            if (waiting && approvals === 1) {
              clearTimeout(timer);
              remaining -= Date.now() - since;
              record.status = "Waiting for approval";
            } else if (!waiting && !approvals && !signal.aborted) {
              arm();
              record.status = "Running";
            }
            void save().catch(() => fail("Could not save task progress."));
          },
          async () => {
            signal.throwIfAborted();
            const [callId, params, toolSignal, update, ctx] = args;
            return tool.execute(
              callId,
              params,
              toolSignal ? AbortSignal.any([signal, toolSignal]) : signal,
              update,
              ctx,
            );
          },
        );
      },
    });
    try {
      signal.throwIfAborted();
      record.startedAt = new Date().toISOString();
      record.status = "Running";
      arm();
      await save();
      result = this.options.fake
        ? "Background task completed."
        : await this.work(record, routed, signal, monitor, fail);
      signal.throwIfAborted();
      record.status = "Done";
    } catch (error) {
      if (signal.aborted && !failure) record.status = "Stopped";
      else {
        record.status = "Failed";
        record.error = failure || sanitizeBackendError(error).message;
        result = record.error;
      }
    } finally {
      clearTimeout(timer);
    }
    delete record.step;
    /** Delivered before the task is saved as ended, so a result that cannot be saved never shows as Done. */
    if (record.status !== "Stopped")
      try {
        await this.options.deliver(record, result);
      } catch (error) {
        this.options.onError?.(error);
        record.status = "Failed";
        record.error = "The result could not be saved.";
      }
    record.endedAt = new Date().toISOString();
    await save();
  }
  /** Runs the dispatch session, when the person started the task, and then the worker; resolves with its answer. */
  private async work(
    record: TaskRecord,
    routed: boolean,
    signal: AbortSignal,
    monitor: (tool: ToolDefinition) => ToolDefinition,
    fail: (message: string) => void,
  ): Promise<string> {
    const context = this.options.getContext(record.conversationId);
    const selection = await this.options.getSelection(context);
    if (!selection) throw new WispBackendError("configuration_required", "Choose a model before starting a task.");
    /** When the task was requested, not when it left the queue: "today" is the day the person asked. */
    const sent = currentTimeNote(new Date(record.createdAt), context.userTimeZone?.() ?? systemTimeZone());
    const run = async (prompt: string, router?: ToolDefinition) => {
      signal.throwIfAborted();
      const session = await this.options.sessionFactory.createJobSession(context, selection, {
        runId: router ? randomUUID() : record.id,
        runDirectory: path.join(context.sessionDirectory, "tasks"),
        tools: router ? ["read", "ls", "find", "grep", "search_history"] : [],
        skills: [],
        memory: true,
        runTools: router ? [router] : [],
        task: { monitor, router: !!router },
      });
      if (!router && session.sessionFile) record.sessionFile = session.sessionFile;
      const guard = new ToolLoopGuard();
      try {
        signal.throwIfAborted();
        await session.prompt(`${sent}\n\n${prompt}`, signal, (event) => {
          const repeated = guard.record(event);
          if (repeated) fail(repeatedFailureMessage(repeated));
        });
        signal.throwIfAborted();
        const last = session.lastAssistantMessage();
        if (last?.stopReason === "aborted") throw new WispBackendError("aborted", "The task was interrupted.");
        if (last?.stopReason === "error") throw providerError(last.errorMessage);
        return last?.text.trim() ?? "";
      } catch (error) {
        if (signal.aborted || error instanceof WispBackendError) throw error;
        throw providerError(error instanceof Error ? error.message : String(error));
      } finally {
        try {
          if (!router) record.usage = session.usage();
        } finally {
          session.dispose();
        }
      }
    };
    if (routed) {
      let delegated = false;
      await run(
        "Use start_task exactly once to delegate this request. Include the full request and necessary context. Do not do the work yourself.\n" +
          record.instructions,
        startTool(async (work) => {
          if (delegated) throw new WispBackendError("invalid_request", "Already delegated.");
          delegated = true;
          Object.assign(record, work);
          await this.options.save({ ...record });
          return "Task accepted. End this turn.";
        }),
      );
      if (!delegated) throw new WispBackendError("internal_error", "The Wisp did not start the requested task.");
    }
    const answer = await run(
      `Background task "${record.title}". Other work can change the workspace concurrently. Prefer a separate git worktree for repository changes. Return the complete result to the user.\n${record.instructions}`,
    );
    if (!answer) throw new WispBackendError("internal_error", "The task returned no answer.");
    return answer;
  }
}
