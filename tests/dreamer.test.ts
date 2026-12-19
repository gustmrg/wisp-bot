import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConversationRepository } from "../backend/conversation-repository.js";
import { acceptedOperations, Dreamer, dreamTurns } from "../backend/dreamer.js";
import type { TurnItem } from "../shared/contracts.js";
import type { Message } from "../shared/conversations.js";
import type { MemoryEntryView } from "../shared/memory.js";
import { seedConversations } from "./helpers/seed-conversations.js";

const directories: string[] = [];
const repositories: ConversationRepository[] = [];
afterEach(async () => {
  await Promise.all(repositories.splice(0).map((repository) => repository.close().catch(() => undefined)));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const said = (id: string, text: string): Message => ({ id, type: "outgoing", text, status: "complete" });
const reply = (id: string, text: string, steps?: TurnItem[]): Message => ({
  id,
  type: "incoming",
  text,
  ...(steps ? { steps } : {}),
});
const step = (toolName: string, type: TurnItem["type"] = "tool"): TurnItem =>
  ({ id: `call-${toolName}`, toolName, status: "completed", startedAt: "2026-12-19T10:00:00.000Z", type }) as TurnItem;
const webSearch = { ...step("web_search", "web_search"), query: "weather" } as TurnItem;

function entry(id: string, scope: "user" | "wisp", text: string): MemoryEntryView {
  return {
    id,
    scope,
    wispId: scope === "wisp" ? "lumi" : null,
    text,
    source: "owner",
    status: "active",
    replaces: null,
    observedAt: "2026-12-01T00:00:00.000Z",
    expiresAt: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

type Reply = string | { stopReason: "error"; errorMessage: string };

/** A dreaming model that answers with each reply in turn, then with no changes. */
function fakeModel(...replies: Reply[]) {
  const contexts: Array<{ systemPrompt: string; messages: Array<{ content: unknown }> }> = [];
  const completeSimple = vi.fn(async (_model: unknown, context: (typeof contexts)[number]) => {
    contexts.push(context);
    const next = replies.shift() ?? '{"operations": []}';
    return {
      role: "assistant",
      content: typeof next === "string" ? [{ type: "text", text: next }] : [],
      api: "openai-completions",
      provider: "openrouter",
      model: "dreamer",
      usage: {
        input: 300,
        output: 40,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 340,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: typeof next === "string" ? "stop" : next.stopReason,
      ...(typeof next === "string" ? {} : { errorMessage: next.errorMessage }),
      timestamp: 0,
    };
  });
  /** The text of the conversation the model read in each call. */
  const prompts = () => contexts.map((context) => JSON.stringify(context.messages.map((message) => message.content)));
  return {
    runtime: { getModel: () => ({ provider: "openrouter", id: "dreamer" }), completeSimple } as never,
    completeSimple,
    contexts,
    prompts,
  };
}

async function setup(messages: ReadonlyArray<Message>, model: ReturnType<typeof fakeModel>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-dream-"));
  directories.push(directory);
  const repository = new ConversationRepository({ dataDirectory: directory });
  repositories.push(repository);
  await seedConversations(repository, { lumi: { kind: "wisp", name: "Lumi", messages } });
  const notify = vi.fn(async () => undefined);
  const recordUsage = vi.fn(async () => undefined);
  const dreamer = new Dreamer({
    getSelection: async () => ({ providerId: "openrouter", modelId: "dreamer" }),
    runtime: model.runtime,
    repository,
    notify,
    recordUsage,
    now: () => new Date("2026-12-19T12:00:00.000Z"),
  });
  const dream = () => dreamer.dream("lumi", new AbortController().signal);
  const memory = async () =>
    (await repository.getMemory("lumi")).entries
      .filter(({ status }) => status === "active")
      .map(({ scope, text, source }) => ({ scope, text, source }));
  return { repository, dream, memory, notify, recordUsage };
}

const operations = (...list: unknown[]) => JSON.stringify({ operations: list });

describe("dreamTurns", () => {
  it("keeps the person's own turns, leaving out WhatsApp, outside content, saved memory, and deliveries", () => {
    const turns = dreamTurns([
      reply("w0", "A reply to a turn before the window"),
      said("u1", "I prefer tea."),
      reply("w1", "Tea it is."),
      said("wa-5f2c", "Anyone on the allowlist may have written this."),
      reply("w2", "Replying on WhatsApp."),
      said("u3", "What's the weather?"),
      reply("w3", "Sunny.", [webSearch]),
      said("u4", "Check my mail."),
      reply("w4", "Two new messages.", [step("gmail_search_messages")]),
      said("u5", "Remember that I'm vegetarian."),
      reply("w5", "Saved.", [step("save_memory")]),
      said("u6", "Use that new tool."),
      reply("w6", "Done.", [step("a_tool_nobody_knows")]),
      said("u7", "I work night shifts."),
      { ...reply("j1", "Your digest."), job: { jobId: "job", runId: "run", title: "Digest" } },
      { ...reply("w7", "Partial answer"), error: { code: "internal_error", message: "Failed." } },
      reply("w7b", "Got it."),
      said("u8", "Read the notes file."),
      reply("w8", "Read it.", [step("read")]),
    ]);

    expect(turns).toEqual([
      { messageId: "u1", text: "I prefer tea.", replies: ["Tea it is."] },
      { messageId: "u7", text: "I work night shifts.", replies: ["Got it."] },
      { messageId: "u8", text: "Read the notes file.", replies: ["Read it."] },
    ]);
  });
});

describe("acceptedOperations", () => {
  const active = [
    entry("m1", "user", "Lives in Porto"),
    entry("m2", "wisp", "Reviews Go code"),
    entry("m3", "wisp", "Reviews Rust code"),
    entry("m4", "wisp", "Prefers tabs"),
  ];
  const quotable = new Map([
    ["U1", "I moved to \u201CLisbon\u201D last month."],
    ["U2", "Forget about tabs, I use spaces now."],
  ]);

  it("takes only what quotes the person, and changes only the Wisp's own entries", () => {
    expect(
      acceptedOperations(
        [
          // Case, spacing, and typographic quotes aside.
          {
            op: "add",
            scope: "user",
            text: "Lives in Lisbon",
            evidence: { message: "U1", quote: 'i  moved to "lisbon"' },
          },
          { op: "add", scope: "user", text: "Lisbon", evidence: { message: "U1", quote: "Lisbon" } },
          { op: "add", scope: "wisp", text: "Made up", evidence: { message: "U3", quote: "something they said" } },
          { op: "add", scope: "wisp", text: "Without evidence" },
          { op: "patch", id: "m1", text: "Lives in Lisbon", evidence: { message: "U1", quote: "I moved to" } },
          { op: "remove", id: "m1", evidence: { message: "U1", quote: "I moved to" } },
          { op: "patch", id: "m4", text: "Prefers spaces", evidence: { message: "U2", quote: "I use spaces now" } },
          { op: "remove", id: "m4", evidence: { message: "U2", quote: "Forget about tabs" } },
          { op: "patch", id: "m2", text: "Reviews Go and Rust code", merges: ["m2", "m3"] },
          { op: "remove", id: "m3", merges: ["m2", "m3"] },
          { op: "patch", id: "m3", text: "Merged into About you", merges: ["m3", "m1"] },
          "not an operation",
        ],
        active,
        quotable,
      ),
    ).toEqual([
      { op: "add", scope: "user", text: "Lives in Lisbon" },
      { op: "patch", id: "m4", text: "Prefers spaces" },
      { op: "patch", id: "m2", text: "Reviews Go and Rust code" },
      { op: "remove", id: "m3" },
    ]);
  });

  it("keeps at least one entry of a merge, and at most ten operations", () => {
    expect(
      acceptedOperations(
        [
          { op: "remove", id: "m2", merges: ["m2", "m3"] },
          { op: "remove", id: "m3", merges: ["m2", "m3"] },
        ],
        active,
        quotable,
      ),
    ).toEqual([]);

    const adds = Array.from({ length: 12 }, (_, index) => ({
      op: "add",
      scope: "wisp",
      text: `Fact ${index}`,
      evidence: { message: "U2", quote: "I use spaces now" },
    }));
    expect(acceptedOperations(adds, active, quotable)).toHaveLength(10);
  });
});

describe("Dreamer", () => {
  it("writes what the person said as the Wisp's, says so in the conversation, and goes on from there", async () => {
    const model = fakeModel(
      operations(
        {
          op: "add",
          scope: "user",
          text: "Lives in Lisbon",
          evidence: { message: "U1", quote: "I moved to Lisbon last month" },
        },
        {
          op: "add",
          scope: "wisp",
          text: "Wants short, direct code reviews",
          evidence: { message: "U2", quote: "keep code reviews short and direct" },
        },
        // The Wisp's own words prove nothing.
        {
          op: "add",
          scope: "wisp",
          text: "Likes cheering",
          evidence: { message: "U1", quote: "Noted! Anything else?" },
        },
      ),
    );
    const { repository, dream, memory, notify, recordUsage } = await setup(
      [
        said("u1", "I moved to Lisbon last month, so plan around Lisbon time."),
        reply("w1", "Noted! Anything else?"),
        said("u2", "Please keep code reviews short and direct."),
        reply("w2", "Will do."),
      ],
      model,
    );

    await expect(dream()).resolves.toEqual({ kind: "changed", added: 2, changed: 0, removed: 0 });
    expect(await memory()).toEqual([
      { scope: "user", text: "Lives in Lisbon", source: "agent" },
      { scope: "wisp", text: "Wants short, direct code reviews", source: "agent" },
    ]);
    expect(notify).toHaveBeenCalledWith("lumi", "Memory updated while idle · 2 added");
    expect(recordUsage).toHaveBeenCalledWith(
      "lumi",
      expect.objectContaining({ task: "dreaming", providerId: "openrouter", modelId: "dreamer", outcome: "ok" }),
    );
    expect(model.prompts()[0]).toContain("### U2");
    expect(model.prompts()[0]).toContain("#### Wisp's reply");

    // Nothing new to read: the model is not asked again.
    await expect(dream()).resolves.toEqual({ kind: "nothing_to_review" });
    expect(model.completeSimple).toHaveBeenCalledTimes(1);

    await repository.appendMessage("lumi", said("u3", "I started learning Portuguese."));
    await expect(dream()).resolves.toEqual({ kind: "unchanged" });
    expect(model.prompts()[1]).toContain("I started learning Portuguese.");
    expect(model.prompts()[1]).not.toContain("plan around Lisbon time");
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("sends the model nothing from WhatsApp or turns that brought in outside content", async () => {
    const model = fakeModel();
    const { repository, dream } = await setup(
      [
        said("wa-1", "My neighbour's phone number is 555-0100."),
        reply("w1", "Saved for later."),
        said("u2", "What's the weather?"),
        reply("w2", "Sunny.", [webSearch]),
      ],
      model,
    );

    await expect(dream()).resolves.toEqual({ kind: "nothing_to_review" });
    expect(model.completeSimple).not.toHaveBeenCalled();
    // Those messages are behind it now.
    await repository.appendMessage("lumi", said("u3", "I have a cat named Miso."));
    await dream();
    expect(model.prompts()).toHaveLength(1);
    expect(model.prompts()[0]).toContain("Miso");
    expect(model.prompts()[0]).not.toContain("555-0100");
    expect(model.prompts()[0]).not.toContain("weather");
  });

  it("writes nothing and reads the same messages again when the model fails or answers otherwise", async () => {
    const model = fakeModel(
      { stopReason: "error", errorMessage: "Rate limited" },
      "Sure! I would save that they moved to Lisbon.",
      operations({
        op: "add",
        scope: "user",
        text: "Lives in Lisbon",
        evidence: { message: "U1", quote: "I moved to Lisbon" },
      }),
    );
    const { dream, memory, recordUsage } = await setup(
      [said("u1", "I moved to Lisbon last month."), said("u2", "It rains a lot here.")],
      model,
    );

    await expect(dream()).rejects.toMatchObject({ code: "internal_error" });
    expect(recordUsage).toHaveBeenCalledWith("lumi", expect.objectContaining({ outcome: "error" }));
    await expect(dream()).rejects.toMatchObject({ code: "internal_error", retryable: true });
    expect(await memory()).toEqual([]);

    await expect(dream()).resolves.toMatchObject({ kind: "changed", added: 1 });
    expect(new Set(model.prompts()).size).toBe(1);
  });

  it("asks once more when memory is full, and fails without writing when it still is", async () => {
    const garden = "Keeps notes about the garden. ".repeat(133).trim();
    const add = {
      op: "add",
      scope: "wisp",
      text: "Wants short, direct code reviews",
      evidence: { message: "U2", quote: "keep code reviews short and direct" },
    };
    const model = fakeModel(operations(add), operations(add));
    const { repository, dream, memory, notify } = await setup(
      [
        said("u1", "Forget the garden notes, I sold the house."),
        said("u2", "Please keep code reviews short and direct."),
      ],
      model,
    );
    await repository.applyMemory("lumi", [{ op: "add", scope: "wisp", text: garden }]);

    await expect(dream()).rejects.toMatchObject({ code: "invalid_request" });
    expect(model.contexts[1]?.messages).toHaveLength(3);
    expect(model.prompts()[1]).toContain("Saving failed:");
    expect((await memory()).map(({ text }) => text)).toEqual([garden]);
    expect(notify).not.toHaveBeenCalled();

    const [{ id }] = (await repository.getMemory("lumi")).entries;
    const fixed = fakeModel(
      operations(add),
      operations(add, { op: "remove", id, evidence: { message: "U1", quote: "Forget the garden notes" } }),
    );
    model.completeSimple.mockImplementation(fixed.completeSimple as never);
    await expect(dream()).resolves.toEqual({ kind: "changed", added: 1, changed: 0, removed: 1 });
    expect(await memory()).toEqual([{ scope: "wisp", text: "Wants short, direct code reviews", source: "agent" }]);
  });

  it("stops before a turn whose replies lie past what one dream reads", async () => {
    const turns = Array.from({ length: 10 }, (_, index) => {
      const n = index + 1;
      return [
        said(`u${n}`, `Turn ${n}: ${"words ".repeat(250)}`),
        reply(`w${n}`, "ok ".repeat(400), n === 9 ? [webSearch] : undefined),
      ];
    }).flat();
    const model = fakeModel();
    const { dream } = await setup(turns, model);

    await dream();
    expect(model.prompts()[0]).toContain("Turn 8:");
    expect(model.prompts()[0]).not.toContain("Turn 9:");
    await dream();
    // The turn whose reply searched the web is left out once its reply is read.
    expect(model.prompts()[1]).not.toContain("Turn 9:");
    expect(model.prompts()[1]).toContain("Turn 10:");
  });

  it("writes nothing once memory or dreaming is turned off", async () => {
    const model = fakeModel(
      operations({
        op: "add",
        scope: "wisp",
        text: "Has a cat named Miso",
        evidence: { message: "U1", quote: "I have a cat named Miso" },
      }),
    );
    const { repository, dream, memory } = await setup([said("u1", "I have a cat named Miso.")], model);
    await repository.updateWisp("lumi", { dreamingOff: true });

    await expect(dream()).rejects.toMatchObject({ code: "invalid_request" });
    expect(await memory()).toEqual([]);
  });
});
