import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { AgentRegistry } from "../backend/agent-registry.js";
import { WispBackendError } from "../backend/backend-error.js";
import type {
  ConversationAgentContext,
  ConversationAgentFactory,
  ConversationAgentListener,
} from "../backend/conversation-agent.js";
import { ConversationRepository } from "../backend/conversation-repository.js";
import { ConversationService } from "../backend/conversation-service.js";
import { seedConversations } from "./helpers/seed-conversations.js";
import { FakeConversationAgent, FakeConversationAgentFactory } from "../backend/fake-conversation-agent.js";
import { PiEventTranslator } from "../backend/pi-event-translator.js";
import type { SequencedConversationAgentEvent } from "../shared/contracts.js";
import type { Chat, ConversationDelta, Message, WispsView } from "../shared/conversations.js";

function chat(id: string): Chat {
  return {
    id,
    kind: "wisp",
    name: id,
    label: "Test",
    description: "Test",
    notifyOnUpdatesEnabled: true,
    preview: "Ready",
    timestamp: "Now",
    messages: [],
  };
}

/** A conversation's newest messages as a device reads them: the stored ones, and replies still streaming. */
async function transcript(service: ConversationService, conversationId: string): Promise<ReadonlyArray<Message>> {
  return (await service.getMessagePage({ conversationId, page: "latest" })).messages;
}

describe("ConversationService", () => {
  it("reuses the initial queued-message snapshot in deliverNextQueued when the first message is canceled", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-service-queue-batch-"));
    const repository = new ConversationRepository({ dataDirectory: directory });
    let service: ConversationService;
    const factory: ConversationAgentFactory = {
      create: (context) => {
        const agent = new FakeConversationAgent(context.conversationId);
        agent.renewContextIfDue = async () => {
          await repository.changeQueuedMessage("q-1", () => null);
        };
        return agent;
      },
    };
    const registry = new AgentRegistry(factory, (event) => service.handleAgentEvent(event));
    service = new ConversationService(repository, registry);
    await service.start({ providerId: "test", modelId: "test" });
    await seedConversations(repository, { one: chat("one") }).then(() => service.initialize());
    await repository.addQueuedMessage({
      id: "q-1",
      conversationId: "one",
      text: "First",
      createdAt: "2026-10-06T12:00:00.000Z",
    });
    await repository.addQueuedMessage({
      id: "q-2",
      conversationId: "one",
      text: "Second",
      createdAt: "2026-10-06T12:00:01.000Z",
    });

    const listSpy = vi.spyOn(repository, "listQueuedMessagesFor");
    const delivered = await service.deliverNextQueued("one", () => undefined);
    expect(delivered?.id).toBe("q-2");
    expect(listSpy).toHaveBeenCalledTimes(1);
    await service.dispose();
    await repository.close();
  });

  it("auto-creates the default Wisp on initialize and tells devices when it changes", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-service-wisps-"));
    const repository = new ConversationRepository({ dataDirectory: directory });
    const registry = new AgentRegistry(new FakeConversationAgentFactory(), () => undefined);
    const onWispsChanged = vi.fn<(view: WispsView) => void>();
    const service = new ConversationService(repository, registry, () => [], { onWispsChanged });
    await service.start(null);
    const state = await service.initialize();
    const wispId = Object.keys(state.wisps)[0]!;
    expect(wispId).toBeTruthy();
    expect(registry.list()).toEqual([wispId]);
    expect(state.statuses[wispId]).toBe("configuration_required");

    await service.updateWisp(wispId, { role: "Writing" });
    expect(onWispsChanged.mock.lastCall![0].wisps[wispId]).toMatchObject({ role: "Writing" });
    expect(onWispsChanged.mock.lastCall![0].chats[wispId]).not.toHaveProperty("messages");
    await service.dispose();
  });

  it("applies updated Wisp identity to the running agent", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-service-context-"));
    const updateContext = vi.fn(async () => undefined);
    const factory: ConversationAgentFactory = {
      create: (context) => {
        const agent = new FakeConversationAgent(context.conversationId);
        agent.updateContext = updateContext;
        return agent;
      },
    };
    const repository = new ConversationRepository({ dataDirectory: directory });
    const registry = new AgentRegistry(factory, () => undefined);
    const service = new ConversationService(repository, registry);
    await service.start(null);
    await seedConversations(repository, { one: chat("one") }).then(() => service.initialize());

    const state = await service.updateWisp("one", { soul: "# Identity\nFinancial advisor" });

    expect(state.wisps.one?.soul).toBe("# Identity\nFinancial advisor");
    expect(updateContext).toHaveBeenCalledWith(expect.objectContaining({ soul: "# Identity\nFinancial advisor" }));
    updateContext.mockClear();
    await service.updateWisp("one", { color: "#123456" });
    await service.update("one", { kind: "wisp", notifyOnUpdatesEnabled: false });
    // Appearance and notifications do not change what the agent is told.
    expect(updateContext).not.toHaveBeenCalled();

    // Memory does: the agent loses it from the next message, and gets it back the same way (SWE-228).
    await service.updateWisp("one", { memoryOff: true });
    expect(updateContext).toHaveBeenLastCalledWith(expect.objectContaining({ memoryOff: true }));
    expect(updateContext).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ memory: expect.anything() }) as unknown as ConversationAgentContext,
    );
    await service.updateWisp("one", { memoryOff: false });
    expect(updateContext).toHaveBeenLastCalledWith(expect.objectContaining({ memory: expect.anything() }));
    expect(updateContext).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ memoryOff: true }) as unknown as ConversationAgentContext,
    );
    await service.dispose();
  });

  it("refreshes every existing Wisp when the shared profile changes", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-service-profile-"));
    const updateContext = vi.fn(async () => undefined);
    const registry = new AgentRegistry(
      {
        create: (context) => {
          const agent = new FakeConversationAgent(context.conversationId);
          agent.updateContext = updateContext;
          return agent;
        },
      },
      () => undefined,
    );
    const repository = new ConversationRepository({ dataDirectory: directory });
    const service = new ConversationService(repository, registry);
    await service.start(null);
    await seedConversations(repository, { one: chat("one") }).then(() => service.initialize());
    const profile = { preferredName: "Ada" };
    await service.saveUserProfile(profile);
    expect(service.getUserProfile()).toEqual(profile);
    expect(updateContext).toHaveBeenCalledTimes(1);
    expect(updateContext).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "one", userName: "Ada" }));
    await service.dispose();
  });

  it("snapshots and persists isolated streams from the deterministic fake adapter", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-service-stream-"));
    const repository = new ConversationRepository({ dataDirectory: directory });
    let service: ConversationService;
    const registry = new AgentRegistry(
      new FakeConversationAgentFactory({
        latencyMs: 100,
        responseFor: ({ text }) => `Reply:${text}`,
      }),
      (event) => service.handleAgentEvent(event),
    );
    service = new ConversationService(repository, registry);
    await service.start({ providerId: "test", modelId: "test" });
    await seedConversations(repository, { one: chat("one"), two: chat("two") }).then(() => service.initialize());
    await Promise.all([
      service.appendMessage("one", { id: "one-a", type: "outgoing", text: "A", status: "queued" }),
      service.appendMessage("one", { id: "one-b", type: "outgoing", text: "B", status: "queued" }),
      service.appendMessage("two", { id: "two-a", type: "outgoing", text: "C", status: "queued" }),
    ]);

    registry.dispatch({ conversationId: "one", requestId: "one-a", text: "A" });
    registry.dispatch({ conversationId: "one", requestId: "one-b", text: "B" });
    registry.dispatch({ conversationId: "two", requestId: "two-a", text: "C" });

    await vi.waitFor(async () => {
      const snapshot = service.getState();
      expect(await transcript(service, "one")).toContainEqual(
        expect.objectContaining({
          id: "one-a:assistant",
          status: "streaming",
        }),
      );
      expect(snapshot.agentEventSequence).toBeGreaterThan(0);
    });
    await vi.waitFor(async () => {
      const one = await transcript(service, "one");
      expect(one).toContainEqual(
        expect.objectContaining({
          id: "one-a",
          status: "complete",
        }),
      );
      expect(one.filter(({ type }) => type === "incoming")).toEqual([
        expect.objectContaining({
          id: "one-a:assistant",
          text: "Reply:A",
          status: "complete",
          authorId: "one",
          createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        }),
        expect.objectContaining({
          id: "one-b:assistant",
          text: "Reply:B",
          status: "complete",
          createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        }),
      ]);
      expect(await transcript(service, "two")).toContainEqual(
        expect.objectContaining({
          id: "two-a:assistant",
          text: "Reply:C",
          status: "complete",
        }),
      );
    });
    await service.dispose();
  });

  it("pushes what changed after persisting agent-driven changes", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-service-push-"));
    const repository = new ConversationRepository({ dataDirectory: directory });
    const onConversationChanged = vi.fn<(delta: ConversationDelta) => void>();
    let service: ConversationService;
    const registry = new AgentRegistry(
      new FakeConversationAgentFactory({ latencyMs: 10, responseFor: ({ text }) => `Reply:${text}` }),
      (event) => service.handleAgentEvent(event),
    );
    service = new ConversationService(repository, registry, () => [], { onConversationChanged });
    await service.start({ providerId: "test", modelId: "test" });
    await seedConversations(repository, { one: chat("one") }).then(() => service.initialize());
    // A message the user writes is new the first time and an update after that.
    await expect(
      service.appendMessage("one", { id: "request-1", type: "outgoing", text: "A", status: "queued" }),
    ).resolves.toMatchObject({ chat: { id: "one", preview: "A" }, added: [{ id: "request-1" }], updated: [] });
    await expect(
      service.appendMessage("one", { id: "request-1", type: "outgoing", text: "A", status: "queued" }),
    ).resolves.toMatchObject({ added: [], updated: [{ id: "request-1" }] });

    registry.dispatch({ conversationId: "one", requestId: "request-1", text: "A" });

    await vi.waitFor(() =>
      expect(onConversationChanged).toHaveBeenLastCalledWith({
        chat: expect.objectContaining({ id: "one", preview: "Reply:A" }),
        added: [expect.objectContaining({ id: "request-1:assistant", text: "Reply:A", status: "complete" })],
        updated: [],
      }),
    );
    // The delivery status is an update to the user's message, and summaries never carry transcripts.
    expect(onConversationChanged).toHaveBeenCalledWith({
      chat: expect.objectContaining({ id: "one" }),
      added: [],
      updated: [expect.objectContaining({ id: "request-1", status: "complete" })],
    });
    for (const [delta] of onConversationChanged.mock.calls) expect(delta.chat).not.toHaveProperty("messages");
    expect(service.getState().liveMessages).toEqual({});
    await service.dispose();
  });

  it.each([
    { scenario: "the first message stays queued", cancel: false, replacement: false, expectedId: "request-1" },
    { scenario: "the first message is canceled", cancel: true, replacement: true, expectedId: "request-2" },
    { scenario: "the only message is canceled", cancel: true, replacement: false, expectedId: undefined },
  ])("notes an automatic new topic before delivery when $scenario", async ({ cancel, replacement, expectedId }) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-service-renewal-"));
    const repository = new ConversationRepository({ dataDirectory: directory });
    let service: ConversationService;
    const factory: ConversationAgentFactory = {
      create: (context) => {
        const agent = new FakeConversationAgent(context.conversationId);
        const listeners: ConversationAgentListener[] = [];
        const subscribe = agent.subscribe.bind(agent);
        agent.subscribe = (listener) => {
          listeners.push(listener);
          return subscribe(listener);
        };
        agent.renewContextIfDue = async () => {
          if (cancel) await repository.changeQueuedMessage("request-1", () => null);
          const event = { conversationId: context.conversationId, kind: "new_topic" as const };
          for (const listener of listeners)
            listener({ type: "conversation_context_renewed", ...event, createdAt: new Date().toISOString() });
        };
        return agent;
      },
    };
    const registry = new AgentRegistry(factory, (event) => service.handleAgentEvent(event));
    service = new ConversationService(repository, registry);
    await service.start({ providerId: "test", modelId: "test" });
    await seedConversations(repository, { one: chat("one") }).then(() => service.initialize());
    await repository.addQueuedMessage({
      id: "request-1",
      conversationId: "one",
      text: "Good morning",
      createdAt: "2026-10-06T12:00:00.000Z",
    });
    if (replacement) {
      await repository.addQueuedMessage({
        id: "request-2",
        conversationId: "one",
        text: "Hello again",
        createdAt: "2026-10-06T12:00:01.000Z",
      });
    }

    const onTaken = vi.fn();
    const delivered = await service.deliverNextQueued("one", onTaken);

    expect(delivered?.id).toBe(expectedId);
    expect(onTaken).toHaveBeenCalledTimes(expectedId ? 1 : 0);
    expect(await repository.listQueuedMessages()).toEqual([]);
    const text = replacement ? "Hello again" : "Good morning";
    expect((await transcript(service, "one")).map(({ type, text }) => [type, text])).toEqual([
      ["time", "New topic · History preserved"],
      ...(expectedId
        ? [
            ["outgoing", text],
            ["incoming", `Fake response to: ${text}`],
          ]
        : []),
    ]);
    await service.dispose();
    await repository.close();
  });

  it("marks a new topic's line restored where it stands when its context is restored", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-service-restore-"));
    const repository = new ConversationRepository({ dataDirectory: directory });
    let service: ConversationService;
    const registry = new AgentRegistry(new FakeConversationAgentFactory(), (event) => service.handleAgentEvent(event));
    service = new ConversationService(repository, registry);
    await service.start({ providerId: "test", modelId: "test" });
    await seedConversations(repository, { one: chat("one") }).then(() => service.initialize());

    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-06T12:00:00.000Z") });
    const { lastRenewedAt } = await registry.manageContext({ conversationId: "one", command: { action: "new_topic" } });
    vi.setSystemTime(new Date("2026-10-06T12:05:00.000Z"));
    await registry.manageContext({ conversationId: "one", command: { action: "compact" } });
    vi.useRealTimers();
    await registry.manageContext({ conversationId: "one", command: { action: "restore", at: lastRenewedAt! } });

    expect(await transcript(service, "one")).toEqual([
      expect.objectContaining({ id: `context:${lastRenewedAt}`, context: "new_topic", restored: true }),
      expect.objectContaining({ context: "compacted" }),
    ]);
    await service.dispose();
    await repository.close();
  });

  it("shows a reply that is still streaming on the newest page only", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-service-pages-"));
    const repository = new ConversationRepository({ dataDirectory: directory });
    let service: ConversationService;
    const registry = new AgentRegistry(
      new FakeConversationAgentFactory({ latencyMs: 300, responseFor: () => "A long streamed reply" }),
      (event) => service.handleAgentEvent(event),
    );
    service = new ConversationService(repository, registry);
    await service.start({ providerId: "test", modelId: "test" });
    const history = Array.from({ length: 60 }, (_, index) => ({
      id: `h${index}`,
      type: "incoming" as const,
      text: `${index}`,
    }));
    await seedConversations(repository, { one: { ...chat("one"), messages: history } }).then(() =>
      service.initialize(),
    );
    await service.appendMessage("one", { id: "request-1", type: "outgoing", text: "Go", status: "queued" });

    registry.dispatch({ conversationId: "one", requestId: "request-1", text: "Go" });
    await vi.waitFor(async () =>
      expect((await transcript(service, "one")).at(-1)).toMatchObject({
        id: "request-1:assistant",
        status: "streaming",
      }),
    );

    expect(service.getState().liveMessages.one).toEqual([
      expect.objectContaining({ id: "request-1:assistant", status: "streaming" }),
    ]);
    const latest = await service.getMessagePage({ conversationId: "one", page: "latest" });
    expect(latest.messages.at(-1)).toMatchObject({ id: "request-1:assistant", status: "streaming" });
    const older = await service.getMessagePage({ conversationId: "one", page: "older", cursor: latest.olderCursor! });
    expect(older.messages.map(({ id }) => id)).not.toContain("request-1:assistant");
    await service.dispose();
  });

  it("refuses to let a renderer write overwrite a reply", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-service-owned-"));
    const repository = new ConversationRepository({ dataDirectory: directory });
    const service = new ConversationService(
      repository,
      new AgentRegistry(new FakeConversationAgentFactory(), () => undefined),
    );
    await service.start(null);
    await seedConversations(repository, { one: chat("one") }).then(() => service.initialize());
    await repository.appendMessage("one", { id: "request-1:assistant", type: "incoming", text: "Real reply" });

    await expect(
      service.appendMessage("one", { id: "request-1:assistant", type: "outgoing", text: "Forged" }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      service.appendMessage("one", { id: "request-2", type: "outgoing", text: "Mine", status: "queued" }),
    ).resolves.toMatchObject({ chat: { preview: "Mine" } });
    expect(await transcript(service, "one")).toContainEqual(
      expect.objectContaining({ id: "request-1:assistant", text: "Real reply" }),
    );
    await service.dispose();
  });

  it("logs and surfaces a reply that could not be saved", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-service-persist-failure-"));
    const repository = new ConversationRepository({ dataDirectory: directory });
    const published: SequencedConversationAgentEvent[] = [];
    const logger = { warn: vi.fn() };
    let service: ConversationService;
    const registry = new AgentRegistry(
      new FakeConversationAgentFactory({ latencyMs: 10, responseFor: () => "Lost reply" }),
      (event) => {
        published.push(event);
        service.handleAgentEvent(event);
      },
    );
    service = new ConversationService(repository, registry, () => [], { logger });
    await service.start({ providerId: "test", modelId: "test" });
    await seedConversations(repository, { one: chat("one") }).then(() => service.initialize());
    await service.appendMessage("one", { id: "request-1", type: "outgoing", text: "A", status: "queued" });
    const append = repository.appendMessage.bind(repository);
    vi.spyOn(repository, "appendMessage").mockImplementation((conversationId, message) =>
      message.type === "incoming" ? Promise.reject(new Error("disk full")) : append(conversationId, message),
    );

    registry.dispatch({ conversationId: "one", requestId: "request-1", text: "A" });

    await vi.waitFor(() =>
      expect(logger.warn).toHaveBeenCalledWith("conversation_persist_failed", {
        conversationId: "one",
        messageId: "request-1:assistant",
        code: "internal_error",
      }),
    );
    expect(published).toContainEqual(
      expect.objectContaining({
        type: "conversation_error",
        conversationId: "one",
        error: expect.objectContaining({ message: expect.stringMatching(/could not be saved/) }),
      }),
    );
    expect(published.find((event) => event.type === "conversation_error")).not.toHaveProperty("requestId");
    // Still visible until restart.
    expect(await transcript(service, "one")).toContainEqual(
      expect.objectContaining({ id: "request-1:assistant", text: "Lost reply" }),
    );
    await service.dispose();
  });

  it("fails the requests left unanswered when Wisp last stopped, and only those", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-service-unanswered-"));
    const repository = new ConversationRepository({ dataDirectory: directory });
    await seedConversations(repository, { one: chat("one"), two: chat("two") });
    await repository.appendMessage("one", { id: "answered", type: "outgoing", text: "A", status: "complete" });
    await repository.appendMessage("one", { id: "answered:assistant", type: "incoming", text: "Done" });
    await repository.appendMessage("one", { id: "waiting", type: "outgoing", text: "B", status: "queued" });
    await repository.close();

    const service = new ConversationService(
      new ConversationRepository({ dataDirectory: directory }),
      new AgentRegistry(new FakeConversationAgentFactory(), () => undefined),
    );
    await service.start({ providerId: "test", modelId: "test" });

    await vi.waitFor(async () =>
      expect(await transcript(service, "one")).toEqual([
        expect.objectContaining({ id: "answered", status: "complete" }),
        expect.objectContaining({ id: "answered:assistant", status: "complete" }),
        expect.objectContaining({ id: "waiting", status: "failed" }),
        expect.objectContaining({
          id: "waiting:assistant",
          status: "failed",
          retryable: true,
          error: { code: "aborted", message: "Wisp stopped before answering this message." },
        }),
      ]),
    );
    expect(await transcript(service, "two")).toEqual([]);
    // The state lists the conversations without their messages, which are read a page at a time.
    expect(service.getState().chats.one).toMatchObject({ id: "one", messages: [] });
    await service.dispose();
  });

  it("keeps why a reply failed apart from its text, across a restart", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-service-failure-reason-"));
    const repository = new ConversationRepository({ dataDirectory: directory });
    const registry = new AgentRegistry(new FakeConversationAgentFactory(), () => undefined);
    const service = new ConversationService(repository, registry);
    await service.start({ providerId: "test", modelId: "test" });
    await seedConversations(repository, { one: chat("one"), two: chat("two") }).then(() => service.initialize());
    await service.appendMessage("one", { id: "request-1", type: "outgoing", text: "A", status: "queued" });
    await service.appendMessage("two", { id: "request-2", type: "outgoing", text: "B", status: "queued" });
    const error = { code: "model_unavailable", message: "The provider is out of credits.", retryable: false } as const;
    const events = [
      {
        type: "assistant_message_started",
        conversationId: "one",
        requestId: "request-1",
        messageId: "request-1:assistant",
        createdAt: "2026-10-15T12:00:00.000Z",
      },
      {
        type: "assistant_text_delta",
        conversationId: "one",
        requestId: "request-1",
        messageId: "request-1:assistant",
        delta: "Partial",
      },
      { type: "conversation_error", conversationId: "one", requestId: "request-1", error: { ...error, detail: "raw" } },
      { type: "conversation_error", conversationId: "two", requestId: "request-2", error },
    ] as const;
    events.forEach((event, index) => service.handleAgentEvent({ ...event, sequence: index + 1 }));
    await vi.waitFor(async () =>
      expect(await transcript(service, "two")).toContainEqual(
        expect.objectContaining({ id: "request-2:assistant", status: "failed" }),
      ),
    );
    await service.dispose();

    const restoredRepository = new ConversationRepository({ dataDirectory: directory });
    const restored = new ConversationService(
      restoredRepository,
      new AgentRegistry(new FakeConversationAgentFactory(), () => undefined),
    );
    await restored.start({ providerId: "test", modelId: "test" });
    await restored.initialize();
    const failure = { code: "model_unavailable", message: "The provider is out of credits." };
    const { chats } = restored.getState();
    expect(await transcript(restored, "one")).toContainEqual(
      expect.objectContaining({ id: "request-1:assistant", status: "failed", text: "Partial", error: failure }),
    );
    expect(await transcript(restored, "two")).toContainEqual(
      expect.objectContaining({ id: "request-2:assistant", status: "failed", text: "", error: failure }),
    );
    // A reply that failed before writing anything previews why.
    expect(chats.two?.preview).toBe("The provider is out of credits.");
    await restored.dispose();
  });

  it("stores the steps of a reply between its parts, without counting them as news", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-service-steps-"));
    const repository = new ConversationRepository({ dataDirectory: directory });
    const service = new ConversationService(
      repository,
      new AgentRegistry(new FakeConversationAgentFactory(), () => undefined),
    );
    await service.start({ providerId: "test", modelId: "test" });
    await seedConversations(repository, { one: chat("one") }).then(() => service.initialize());
    await service.appendMessage("one", { id: "request-1", type: "outgoing", text: "Fix it", status: "queued" });
    let sequence = 0;
    const translator = new PiEventTranslator(
      "one",
      (event) => service.handleAgentEvent({ ...event, sequence: ++sequence }),
      0,
      "/workspace",
    );
    const text = (delta: string) =>
      translator.handle({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
    translator.begin({ conversationId: "one", requestId: "request-1", text: "Fix it" });
    translator.handle({ type: "agent_start" });
    translator.handle({ type: "tool_execution_start", toolCallId: "a", toolName: "read", args: { path: "a.ts" } });
    translator.handle({ type: "tool_execution_end", toolCallId: "a", toolName: "read", isError: false });
    // A step can be found while its group is still live, before it is stored.
    await expect(service.findStep("one", "request-1:work", "a")).resolves.toMatchObject({ type: "file_read" });
    text("Found it.");
    translator.handle({
      type: "tool_execution_start",
      toolCallId: "b",
      toolName: "run_command",
      args: { command: "npm test" },
    });
    // The reply writes on before the command's end arrives; the stored step is updated in place.
    text("Running the tests.");
    translator.handle({
      type: "tool_execution_end",
      toolCallId: "b",
      toolName: "run_command",
      isError: false,
      result: { content: [{ type: "text", text: "ok" }], details: { commandResult: { exitCode: 0 } } },
    });
    translator.handle({ type: "agent_settled" });

    await vi.waitFor(async () =>
      expect((await transcript(service, "one")).at(-1)).toMatchObject({
        id: "request-1:assistant:2",
        status: "complete",
      }),
    );
    await vi.waitFor(() => expect(service.getState().liveMessages).toEqual({}));
    await service.dispose();

    const restored = new ConversationService(
      new ConversationRepository({ dataDirectory: directory }),
      new AgentRegistry(new FakeConversationAgentFactory(), () => undefined),
    );
    await restored.start({ providerId: "test", modelId: "test" });
    await restored.initialize();
    const one = restored.getState().chats.one!;
    const messages = await transcript(restored, "one");
    expect(messages.map((message) => [message.id, message.type === "incoming" ? message.text : ""])).toEqual([
      ["request-1", ""],
      ["request-1:work", ""],
      ["request-1:assistant", "Found it."],
      ["request-1:work:2", ""],
      ["request-1:assistant:2", "Running the tests."],
    ]);
    expect(messages[1]).toMatchObject({
      type: "incoming",
      status: "complete",
      steps: [{ id: "a", type: "file_read", paths: ["a.ts"], status: "completed" }],
    });
    expect(messages[3]).toMatchObject({
      steps: [{ id: "b", type: "command_execution", command: "npm test", exitCode: 0, status: "completed" }],
    });
    // Only the reply's two parts are news, and the preview is its text.
    expect(one).toMatchObject({ preview: "Running the tests.", unreadCount: 2 });
    await expect(restored.findStep("one", "request-1:work:2", "b")).resolves.toMatchObject({
      type: "command_execution",
    });
    await expect(restored.findStep("one", "request-1:work:2", "a")).resolves.toBeUndefined();
    await expect(restored.findStep("one", "request-1", "a")).resolves.toBeUndefined();
    await restored.dispose();
  });
});

it("persists a Wisp override across restart without changing the global model", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-model-override-"));
  const global = { providerId: "provider-a", modelId: "default" };
  const override = { providerId: "provider-b", modelId: "custom", maxOutputTokens: 512 };
  let repository = new ConversationRepository({ dataDirectory: directory });
  const makeService = () => {
    repository = new ConversationRepository({ dataDirectory: directory });
    const registry = new AgentRegistry(new FakeConversationAgentFactory(), () => undefined);
    return new ConversationService(repository, registry);
  };
  const first = makeService();
  await first.start(global);
  await seedConversations(repository, { one: chat("one") }).then(() => first.initialize());
  await first.applyConversationModel("one", override);
  expect(first.getConversationModel("one")).toMatchObject({ override, applied: override });
  await first.dispose();
  const restarted = makeService();
  await restarted.start(global);
  expect(restarted.getConversationModel("one")).toMatchObject({ override, applied: override });
  await restarted.applyConversationModel("one", null);
  expect(restarted.getConversationModel("one")).toMatchObject({ override: null, applied: global });
  await restarted.dispose();
  const inherited = makeService();
  await inherited.start(global);
  expect(inherited.getConversationModel("one").override).toBeNull();
  await inherited.dispose();
});

it("persists a Wisp's fallback choice across restart, and the fallback badge on the replies it wrote", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-fallback-"));
  const global = { providerId: "provider-a", modelId: "default" };
  const backup = { providerId: "provider-b", modelId: "backup" };
  let repository = new ConversationRepository({ dataDirectory: directory });
  const makeService = () => {
    repository = new ConversationRepository({ dataDirectory: directory });
    const registry = new AgentRegistry(new FakeConversationAgentFactory(), () => undefined);
    return new ConversationService(repository, registry);
  };
  const first = makeService();
  await first.start(global);
  await seedConversations(repository, { one: chat("one"), two: chat("two") }).then(() => first.initialize());
  await first.applyConversationFallback("one", backup);
  expect(first.getConversationModel("one").fallback).toEqual(backup);
  expect(first.getConversationModel("two").fallback).toBe("global");

  let sequence = 0;
  const handle = (event: Omit<SequencedConversationAgentEvent, "sequence">) =>
    first.handleAgentEvent({ ...event, sequence: ++sequence } as SequencedConversationAgentEvent);
  handle({
    type: "assistant_message_started",
    conversationId: "one",
    requestId: "request-1",
    messageId: "request-1:assistant",
    createdAt: "2026-10-15T12:00:00.000Z",
  });
  handle({
    type: "assistant_text_delta",
    conversationId: "one",
    requestId: "request-1",
    messageId: "request-1:assistant",
    delta: "Hi",
  });
  handle({
    type: "assistant_message_completed",
    conversationId: "one",
    requestId: "request-1",
    messageId: "request-1:assistant",
    fallbackModel: "Backup",
  });
  await vi.waitFor(async () =>
    expect(await transcript(first, "one")).toContainEqual(
      expect.objectContaining({ id: "request-1:assistant", text: "Hi", fallbackModel: "Backup" }),
    ),
  );
  await first.dispose();

  const restarted = makeService();
  await restarted.start(global);
  expect(restarted.getConversationModel("one").fallback).toEqual(backup);
  expect((await restarted.getMessagePage({ conversationId: "one", page: "latest" })).messages).toContainEqual(
    expect.objectContaining({ id: "request-1:assistant", fallbackModel: "Backup" }),
  );
  await restarted.dispose();
});
