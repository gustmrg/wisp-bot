import type {
  BackendError,
  ConversationAgentEvent,
  ConversationModelView,
  ModelSelection,
  SequencedConversationAgentEvent,
  TurnItem,
  WispFallback,
} from "../shared/contracts.js";
import { randomUUID } from "node:crypto";

import {
  assistantMessageId,
  type CircleChangeActor,
  messageFailure,
  type ChatChanges,
  type ChatSummary,
  type ChatSummaryCollection,
  type CircleChat,
  type ConversationDelta,
  type ConversationStateView,
  type JobOrigin,
  type TriggerOrigin,
  MAX_MESSAGE_STEPS,
  type Message,
  type MessagePage,
  type MessagePageRequest,
  type MessageSearchHit,
  type OutgoingMessage,
  type TextMessage,
  type Wisp,
  type WispChanges,
  type WispCollection,
  type WispsView,
} from "../shared/conversations.js";
import { circleChangeBetween, circleChangeText, type CircleChange } from "../shared/circle-changes.js";
import type { ApplyMemoryRequest, ExportMemoryRequest } from "../shared/memory.js";
import type { QueuedMessage } from "../shared/message-queue.js";
import type { ToolApprovalRequest } from "../shared/tool-policy.js";
import type { AgentRegistry } from "./agent-registry.js";
import type { AgentContext } from "./conversation-agent.js";
import { sanitizeBackendError, WispBackendError } from "./backend-error.js";
import type { ConversationRepository, MessageChange } from "./conversation-repository.js";
import type { StructuredLogger } from "./structured-logger.js";

interface WorkGroup {
  requestId: string;
  message: TextMessage & { id: string };
  stored: boolean;
}

export interface ConversationServiceOptions {
  /** Receives what changed after agent-driven changes are persisted, so the renderer never re-fetches anything. */
  onConversationChanged?: (delta: ConversationDelta) => void;
  logger?: Pick<StructuredLogger, "warn">;
  /** Called after conversations were deleted or replaced, which also removes their scheduled messages. */
  onConversationsRemoved?: () => void;
  /** Called once members have left a circle, so what they kept running there can go. */
  onCircleMembersLeft?: () => void;
  /** Called once a follow-up the running turn read has left the queue for the transcript. */
  onFollowUpTaken?: (conversationId: string, queuedMessageId: string) => void;
  /** Receives the Wisps and conversation summaries after a Wisp was created, changed or deleted. */
  onWispsChanged?: (view: WispsView) => void;
  /**
   * Asked before agent sessions end, for what to delete outside Wisp's data
   * once they are gone, such as what Claude Code keeps for them:
   * whole workspaces, when a Wisp or a circle is deleted, and single sessions
   * in a circle's shared workspace, when a member leaves it.
   */
  onSessionsEnding?: (ending: EndingSessions) => Promise<(() => void) | undefined>;
  /** Whether the person said a queued message in a voice call; it is marked so in the transcript and for the Wisp. */
  isVoiceMessage?: (queuedMessageId: string) => boolean;
  /** Whether background tasks run or wait in a conversation. */
  hasTasks?: (conversationId: string) => boolean;
}

/** Agent sessions about to end; see `ConversationServiceOptions.onSessionsEnding`. */
export interface EndingSessions {
  /** Workspaces deleted with every session in them. */
  workspaces: ReadonlyArray<{ workspaceDirectory: string; sessionDirectories: ReadonlyArray<string> }>;
  /** Sessions leaving a workspace that other sessions keep using. */
  sessions: ReadonlyArray<{ workspaceDirectory: string; sessionDirectory: string }>;
}

/**
 * The main process is the only writer of agent-driven conversation state
 * (reply text, outgoing delivery status, context notices). The renderer writes
 * only what the user authored and applies these changes as they are pushed.
 */
export class ConversationService {
  private readonly repository: ConversationRepository;
  private readonly registry: AgentRegistry;
  private model: ModelSelection | null = null;
  private readonly liveMessages = new Map<string, Map<string, Message>>();
  /**
   * Each conversation's groups of steps in the running turn, by ID: the reply
   * they belong to, the message so far, and whether it is stored. A group is
   * stored when its reply writes on, ends, or fails, so it lands before the
   * text after it; a step that ends later updates the stored message.
   */
  private readonly work = new Map<string, Map<string, WorkGroup>>();
  private readonly pendingApprovals: () => ReadonlyArray<ToolApprovalRequest>;
  private readonly onConversationChanged: (delta: ConversationDelta) => void;
  private readonly logger: Pick<StructuredLogger, "warn"> | undefined;
  private readonly onConversationsRemoved: () => void;
  private readonly onCircleMembersLeft: () => void;
  private readonly onFollowUpTaken: (conversationId: string, queuedMessageId: string) => void;
  private readonly onWispsChanged: (view: WispsView) => void;
  private readonly onSessionsEnding: ConversationServiceOptions["onSessionsEnding"];
  private readonly isVoiceMessage: (queuedMessageId: string) => boolean;
  private readonly hasTasks: (conversationId: string) => boolean;

  constructor(
    repository: ConversationRepository,
    registry: AgentRegistry,
    pendingApprovals: () => ReadonlyArray<ToolApprovalRequest> = () => [],
    options: ConversationServiceOptions = {},
  ) {
    this.repository = repository;
    this.registry = registry;
    this.pendingApprovals = pendingApprovals;
    this.onConversationChanged = options.onConversationChanged ?? (() => undefined);
    this.logger = options.logger;
    this.onConversationsRemoved = options.onConversationsRemoved ?? (() => undefined);
    this.onCircleMembersLeft = options.onCircleMembersLeft ?? (() => undefined);
    this.onFollowUpTaken = options.onFollowUpTaken ?? (() => undefined);
    this.onWispsChanged = options.onWispsChanged ?? (() => undefined);
    this.onSessionsEnding = options.onSessionsEnding;
    this.isVoiceMessage = options.isVoiceMessage ?? (() => false);
    this.hasTasks = options.hasTasks ?? (() => false);
  }

  /** The members the decision model chose, for the turns each circle has running. */
  private readonly chosenMembers = new Map<string, Set<string>>();
  /** How many turns each member has running, by circle, so a member leaving mid-reply can be told apart. */
  private readonly runningTurns = new Map<string, Map<string, number>>();

  async start(model: ModelSelection | null): Promise<void> {
    this.model = model;
    await this.repository.load();
    await this.failUnansweredRequests();
    await this.registry.restore(this.agentContexts(), model);
  }

  getUserProfile() {
    return this.repository.getUserProfile();
  }

  async saveUserProfile(value: unknown) {
    const profile = await this.repository.saveUserProfile(value);
    await Promise.all(this.agentContexts().map((context) => this.registry.updateContext(context)));
    return profile;
  }

  getMemory(conversationId?: string) {
    return this.repository.getMemory(conversationId);
  }

  applyMemory(request: ApplyMemoryRequest) {
    return this.repository.applyMemory(request.conversationId, request.operations);
  }

  exportMemory(request: ExportMemoryRequest) {
    return this.repository.exportMemory(request.conversationId, request.scope);
  }

  /** Every conversation's agent context: each Wisp's own, then each circle's. */
  private agentContexts(): AgentContext[] {
    return [...this.repository.listAgentContexts(), ...this.repository.listCircleAgentContexts()];
  }

  /** Tells the agents of the circles a Wisp is in what changed about it, or about its model. */
  private async updateCirclesOf(wispId: string): Promise<void> {
    await Promise.all(
      this.repository
        .listCirclesOf(wispId)
        .map((circleId) =>
          this.registry.updateContext(this.repository.getCircleAgentContext(circleId)).catch(() => undefined),
        ),
    );
  }

  /** Wisps read the time zone on every message, so a change needs no context refresh. */
  async saveUserTimeZone(timeZone: string): Promise<Record<string, never>> {
    await this.repository.saveUserTimeZone(timeZone);
    return {};
  }

  getState(): ConversationStateView {
    return {
      initialized: this.repository.isInitialized(),
      wisps: this.repository.readWisps(),
      // Transcripts are read a page at a time; `messages` stays for apps that expect the field.
      chats: Object.fromEntries(Object.entries(this.readChats()).map(([id, chat]) => [id, { ...chat, messages: [] }])),
      statuses: this.registry.statuses(),
      liveMessages: Object.fromEntries(
        [...this.liveMessages].map(([conversationId, messages]) => [conversationId, [...messages.values()]]),
      ),
      agentEventSequence: this.registry.getEventSequence(),
      pendingToolApprovals: this.pendingApprovals(),
      recoveredCorruptState: this.repository.didRecoverCorruptState(),
    };
  }

  handleAgentEvent(event: SequencedConversationAgentEvent): void {
    if (event.type === "turn_item") {
      this.recordStep(event);
      return;
    }
    switch (event.type) {
      case "assistant_text_delta":
      case "assistant_message_completed":
      case "assistant_message_cancelled":
      case "follow_up_taken":
        this.storeSteps(event.conversationId, event.requestId);
        break;
      case "conversation_error":
        if (event.requestId) this.storeSteps(event.conversationId, event.requestId);
        break;
      case "conversation_status":
        if (event.status !== "working") {
          this.storeSteps(event.conversationId);
          this.work.delete(event.conversationId);
        }
        break;
    }
    if (event.type === "conversation_context_renewed") {
      const circleTopic =
        event.kind === "new_topic" &&
        !event.wispId &&
        this.repository.readChat(event.conversationId)?.kind === "circle";
      // A restore marks the line of the new topic it undid, which shares the time it started.
      const context = event.kind === "compacted" ? "compacted" : "new_topic";
      this.persistLiveMessage(event.conversationId, {
        id: `context:${event.createdAt}`,
        type: "time",
        text: context === "compacted" ? "Context summarized · History preserved" : "New topic · History preserved",
        createdAt: event.createdAt,
        context,
        ...(circleTopic ? { circleTopic: true as const } : {}),
        ...(event.kind === "restored" ? { restored: true as const } : {}),
      });
      return;
    }
    if (event.type === "circle_turn_started" || event.type === "circle_turn_ended") {
      this.countTurn(event.conversationId, event.wispId, event.type === "circle_turn_started" ? 1 : -1);
    }
    if (event.type === "conversation_status" && event.status !== "working") {
      this.runningTurns.delete(event.conversationId);
      this.chosenMembers.delete(event.conversationId);
    }
    if (event.type === "circle_turn_started") {
      if (event.chosenAutomatically) {
        const chosen = this.chosenMembers.get(event.conversationId) ?? new Set<string>();
        chosen.add(event.wispId);
        this.chosenMembers.set(event.conversationId, chosen);
      } else {
        this.clearChosenMember(event.conversationId, event.wispId);
      }
    }
    if (event.type === "circle_turn_ended" && !this.runningTurns.get(event.conversationId)?.has(event.wispId)) {
      this.clearChosenMember(event.conversationId, event.wispId);
    }
    if (event.type === "assistant_message_started") {
      this.persistOutgoingStatus(event.conversationId, event.requestId, "complete");
      this.setLiveMessage(event.conversationId, {
        id: event.messageId,
        type: "incoming",
        text: "",
        status: "streaming",
        createdAt: event.createdAt,
        ...this.authorOf(event.conversationId, event.wispId),
        ...this.chosenMark(event.conversationId, event.wispId),
      });
      return;
    }
    if (event.type === "assistant_text_delta") {
      const current = this.getLiveMessage(event.conversationId, event.messageId);
      this.setLiveMessage(event.conversationId, {
        id: event.messageId,
        type: "incoming",
        text: `${current?.type === "incoming" ? current.text : ""}${event.delta}`,
        status: "streaming",
        ...(current?.createdAt ? { createdAt: current.createdAt } : {}),
        ...this.authorOf(event.conversationId, event.wispId),
        ...this.chosenMark(event.conversationId, event.wispId),
      });
      return;
    }
    if (event.type === "assistant_message_completed" || event.type === "assistant_message_cancelled") {
      const current = this.getLiveMessage(event.conversationId, event.messageId);
      const message: Message & { id: string } = {
        id: event.messageId,
        type: "incoming",
        text: current?.type === "incoming" ? current.text : "",
        status: event.type === "assistant_message_completed" ? "complete" : "cancelled",
        ...(current?.createdAt ? { createdAt: current.createdAt } : {}),
        ...this.authorOf(event.conversationId, event.wispId),
        ...this.chosenMark(event.conversationId, event.wispId),
        ...(event.type === "assistant_message_completed" && event.fallbackModel
          ? { fallbackModel: event.fallbackModel }
          : {}),
      };
      this.persistLiveMessage(event.conversationId, message);
      return;
    }
    if (event.type === "follow_up_taken") {
      this.takeFollowUp(event.conversationId, event.requestId, event.followUpId);
      return;
    }
    if (event.type === "conversation_error" && event.requestId) {
      if (event.wispId && this.repository.readChat(event.conversationId)?.kind === "circle") {
        this.persistMemberFailure(event.conversationId, event.requestId, event.wispId, event.error, event.messageId);
        return;
      }
      this.persistRequestFailure(event.conversationId, event.requestId, event.error, event.messageId, event.createdAt);
    }
  }

  private countTurn(conversationId: string, wispId: string, step: 1 | -1): void {
    const turns = this.runningTurns.get(conversationId) ?? new Map<string, number>();
    const count = (turns.get(wispId) ?? 0) + step;
    if (count > 0) turns.set(wispId, count);
    else turns.delete(wispId);
    if (turns.size) this.runningTurns.set(conversationId, turns);
    else this.runningTurns.delete(conversationId);
  }

  /** The members of a circle with a turn running now. */
  private membersReplying(conversationId: string): Set<string> {
    return new Set(this.runningTurns.get(conversationId)?.keys() ?? []);
  }

  /**
   * Records a change to a circle's members in its transcript, where the person
   * sees it on every device (SWE-378). Members never read it: they are told the
   * circle's current members instead. The change itself is already saved, so a
   * notice that cannot be saved is logged rather than failing it.
   */
  private async recordCircleChange(conversationId: string, change: CircleChange): Promise<void> {
    try {
      const stored = await this.repository.appendMessage(conversationId, {
        id: `circle-change:${randomUUID()}`,
        type: "circle_change",
        ...change,
        text: circleChangeText(change),
        createdAt: new Date().toISOString(),
      });
      this.publish(conversationId, changesOf(stored));
    } catch (error) {
      this.logger?.warn("circle_change_notice_failed", { conversationId, code: sanitizeBackendError(error).code });
    }
  }

  /**
   * In a circle, one member failing fails only its reply: the person's
   * message was sent, and the other members answer it. The person
   * mentions the Wisp again to ask once more.
   */
  private persistMemberFailure(
    conversationId: string,
    requestId: string,
    wispId: string,
    error: BackendError,
    replyId = assistantMessageId(requestId),
  ): void {
    this.persistOutgoingStatus(conversationId, requestId, "complete");
    const current = this.getLiveMessage(conversationId, replyId);
    this.persistLiveMessage(conversationId, {
      id: replyId,
      type: "incoming",
      text: current?.type === "incoming" ? current.text : "",
      status: "failed",
      error: messageFailure(error),
      retryable: false,
      createdAt: current?.createdAt ?? new Date().toISOString(),
      ...this.author(wispId),
    });
  }

  /**
   * Moves a follow-up the running turn just read from the queue into the
   * transcript, after what the turn wrote so far. Like a queued message it
   * stays queued until its reply starts, so a turn that never gets there
   * leaves it failed, ready to retry.
   */
  private takeFollowUp(conversationId: string, requestId: string, followUpId: string): void {
    // A turn that answered with tools alone never started a reply; it is answered all the same.
    this.persistOutgoingStatus(conversationId, requestId, "complete");
    void this.repository
      .takeQueuedMessage(
        conversationId,
        (queued) => ({
          id: queued.id,
          type: "outgoing",
          text: queued.text,
          createdAt: new Date().toISOString(),
          status: "queued",
          ...(this.isVoiceMessage(queued.id) ? { voice: true as const } : {}),
        }),
        followUpId,
      )
      .then(
        (taken) => {
          if (taken) this.publish(conversationId, changesOf(taken.change));
          else this.logger?.warn("follow_up_missing", { conversationId, messageId: followUpId });
          this.onFollowUpTaken(conversationId, followUpId);
        },
        (error) => this.reportPersistenceFailure(conversationId, followUpId, error),
      );
  }

  /**
   * Requests left without a reply when Wisp last stopped would show as queued
   * forever; they failed, and the person can retry them.
   */
  private async failUnansweredRequests(): Promise<void> {
    for (const { conversationId, messageId } of await this.repository.listUnansweredRequests()) {
      this.persistRequestFailure(conversationId, messageId, {
        code: "aborted",
        message: "Wisp stopped before answering this message.",
        retryable: true,
      });
    }
  }

  /** Marks the person's message failed and the reply too, keeping what it wrote and why it failed. */
  private persistRequestFailure(
    conversationId: string,
    requestId: string,
    error: BackendError,
    replyId = assistantMessageId(requestId),
    createdAt = new Date().toISOString(),
  ): void {
    this.persistOutgoingStatus(conversationId, requestId, "failed");
    const current = this.getLiveMessage(conversationId, replyId);
    this.persistLiveMessage(conversationId, {
      id: replyId,
      type: "incoming",
      text: current?.type === "incoming" ? current.text : "",
      status: "failed",
      error: messageFailure(error),
      retryable: error.retryable,
      createdAt: current?.createdAt ?? createdAt,
      ...this.authorOf(conversationId),
    });
  }

  /** Adds a step to its group, or updates it; once the group is stored, the stored message too. */
  private recordStep(event: Extract<ConversationAgentEvent, { type: "turn_item" }>): void {
    const groups = this.work.get(event.conversationId) ?? new Map<string, WorkGroup>();
    this.work.set(event.conversationId, groups);
    const group = groups.get(event.groupId);
    const steps = group?.message.steps ?? [];
    const updated = steps.some(({ id }) => id === event.item.id)
      ? steps.map((step) => (step.id === event.item.id ? event.item : step))
      : [...steps, event.item];
    const stored = group?.stored ?? false;
    const message: WorkGroup["message"] = {
      id: event.groupId,
      type: "incoming",
      text: "",
      status: stored ? "complete" : "streaming",
      steps: updated.slice(-MAX_MESSAGE_STEPS),
      createdAt: group?.message.createdAt ?? event.item.startedAt,
      ...this.authorOf(event.conversationId, event.wispId),
    };
    groups.set(event.groupId, { requestId: event.requestId, message, stored });
    if (stored) this.persistLiveMessage(event.conversationId, message);
    else this.setLiveMessage(event.conversationId, message);
  }

  /** Stores the groups of steps of a reply, or of every reply in the conversation, not stored yet. */
  private storeSteps(conversationId: string, requestId?: string): void {
    for (const group of this.work.get(conversationId)?.values() ?? []) {
      if (group.stored || (requestId !== undefined && group.requestId !== requestId)) continue;
      group.stored = true;
      group.message = { ...group.message, status: "complete" };
      this.persistLiveMessage(conversationId, group.message);
    }
  }

  /** Marks the reply of the member the decision model chose; a member it hands the task to was not chosen. */
  private chosenMark(conversationId: string, wispId?: string): { chosenAutomatically?: true } {
    return wispId && this.chosenMembers.get(conversationId)?.has(wispId) ? { chosenAutomatically: true } : {};
  }

  private clearChosenMember(conversationId: string, wispId: string): void {
    const chosen = this.chosenMembers.get(conversationId);
    if (!chosen) return;
    chosen.delete(wispId);
    if (chosen.size === 0) this.chosenMembers.delete(conversationId);
  }

  /** Replies in a Wisp's own conversation are the Wisp's; in a circle, the member's the event names. */
  private authorOf(conversationId: string, wispId?: string): { authorId?: string; authorName?: string } {
    const chat = this.repository.readChat(conversationId);
    if (chat?.kind === "wisp") return this.author(chat.wispId);
    return wispId ? this.author(wispId) : {};
  }

  /** A reply's author, named so the reply stays named after the Wisp is deleted. */
  private author(wispId: string): { authorId: string; authorName?: string } {
    const name = this.repository.readWisp(wispId)?.name;
    return name === undefined ? { authorId: wispId } : { authorId: wispId, authorName: name };
  }

  async initialize(): Promise<ConversationStateView> {
    await this.repository.initialize();
    this.onConversationsRemoved();
    await this.registry.restore(this.agentContexts(), this.model);
    return this.getState();
  }

  /** Creates a Wisp with its own conversation and starts its agent there. */
  async createWisp(
    wisp: Wisp,
    options: { notifyOnUpdatesEnabled: boolean; model?: ModelSelection | null },
  ): Promise<ConversationStateView> {
    await this.repository.createWisp(wisp, {
      notifyOnUpdatesEnabled: options.notifyOnUpdatesEnabled,
      modelOverride: options.model ?? null,
    });
    try {
      await this.registry.create(this.repository.getAgentContext(wisp.id));
    } catch (error) {
      await this.repository.deleteWisp(wisp.id).catch(() => undefined);
      throw error;
    }
    this.publishWisps();
    return this.getState();
  }

  async updateWisp(wispId: string, changes: WispChanges): Promise<ConversationStateView> {
    await this.repository.updateWisp(wispId, changes);
    if (
      changes.name !== undefined ||
      changes.role !== undefined ||
      changes.soul !== undefined ||
      changes.memoryOff !== undefined
    ) {
      await this.registry.updateContext(this.repository.getAgentContext(wispId));
      // Every member's prompt names the members, so each circle the Wisp is in changes.
      await this.updateCirclesOf(wispId);
    }
    this.publishWisps();
    return this.getState();
  }

  /**
   * Deletes a Wisp, its own conversation, and its place in circles; each
   * circle it was in notes that it left. `actor` is the Wisp that asked, with
   * the person's approval; absent, the person did it.
   */
  async deleteWisp(wispId: string, actor: CircleChangeActor = { kind: "user" }): Promise<ConversationStateView> {
    const context = this.repository.readConversationWisp(wispId) ? this.repository.getAgentContext(wispId) : null;
    if (!context) throw new WispBackendError("not_found", "The Wisp was not found.");
    const circles = this.repository.listCirclesOf(wispId);
    const name = this.repository.readWisp(wispId)?.name ?? "Wisp";
    const departures = circles.flatMap((circleId) => {
      const chat = this.repository.readChat(circleId);
      if (chat?.kind !== "circle") return [];
      const after = chat.memberIds.filter((id) => id !== wispId);
      const nameOf = (id: string) => (id === wispId ? name : (this.repository.readWisp(id)?.name ?? "Wisp"));
      const change = circleChangeBetween(chat.memberIds, after, nameOf, actor, this.membersReplying(circleId));
      return change ? [{ circleId, change: { ...change, deleted: true as const } }] : [];
    });
    const inCircles = circles.flatMap(
      (circleId) =>
        this.repository.getCircleAgentContext(circleId).members.find((member) => member.wispId === wispId) ?? [],
    );
    // An external project directory may hold Claude Code sessions outside Wisp, so delete only this Wisp's sessions there.
    const ownSession = { workspaceDirectory: context.workspaceDirectory, sessionDirectory: context.sessionDirectory };
    const afterDeleted = await this.onSessionsEnding?.({
      workspaces: context.projectDirectory
        ? []
        : [{ workspaceDirectory: context.workspaceDirectory, sessionDirectories: [context.sessionDirectory] }],
      sessions: [
        ...(context.projectDirectory ? [ownSession] : []),
        ...inCircles.map(({ workspaceDirectory, sessionDirectory }) => ({ workspaceDirectory, sessionDirectory })),
      ],
    }).catch(() => undefined);
    await this.registry.delete(wispId);
    try {
      await this.repository.deleteWisp(wispId);
      this.liveMessages.delete(wispId);
      this.work.delete(wispId);
      this.runningTurns.delete(wispId);
      this.chosenMembers.delete(wispId);
      for (const circleId of circles) this.clearChosenMember(circleId, wispId);
    } catch (error) {
      await this.registry.create(context).catch(() => undefined);
      throw error;
    }
    // The circles it was in go on without it.
    await Promise.all(
      circles.map((circleId) =>
        this.registry.updateContext(this.repository.getCircleAgentContext(circleId)).catch(() => undefined),
      ),
    );
    for (const { circleId, change } of departures) await this.recordCircleChange(circleId, change);
    afterDeleted?.();
    this.onConversationsRemoved();
    this.publishWisps();
    return this.getState();
  }

  /** The Wisps as they are stored now. */
  readWisps(): Readonly<WispCollection> {
    return this.repository.readWisps();
  }

  /** The conversations as clients receive them: as stored, with whether tasks are active. */
  private readChats(): ChatSummaryCollection {
    return Object.fromEntries(
      Object.entries(this.repository.readChats()).map(([id, chat]) => [id, this.withTasks(chat)]),
    );
  }

  private withTasks(chat: Readonly<ChatSummary>): Readonly<ChatSummary> {
    return this.hasTasks(chat.id) ? { ...chat, hasTasks: true } : chat;
  }

  /** Tells every device the Wisps changed; the device that asked also gets the state in its reply. */
  private publishWisps(): void {
    this.onWispsChanged({
      wisps: this.repository.readWisps(),
      chats: this.readChats(),
      statuses: this.registry.statuses(),
    });
  }

  /** Creates a circle; a Wisp's own conversation is created with the Wisp. */
  async create(conversation: CircleChat): Promise<ConversationStateView> {
    await this.repository.create(conversation);
    try {
      await this.registry.create(this.repository.getCircleAgentContext(conversation.id));
    } catch (error) {
      await this.repository.delete(conversation.id).catch(() => undefined);
      throw error;
    }
    this.publishWisps();
    return this.getState();
  }

  /**
   * Changes a conversation. A circle's agent follows its name, purpose, and
   * members; the sessions of members who left end first. A change
   * to who is in the circle or who leads it is noted in its transcript, by
   * `actor`: the Wisp that asked, with the person's approval, or else the person.
   */
  async update(
    conversationId: string,
    changes: ChatChanges,
    actor: CircleChangeActor = { kind: "user" },
  ): Promise<ConversationStateView> {
    const chatBefore = this.repository.readChat(conversationId);
    const membersBefore = chatBefore?.kind === "circle" ? chatBefore.memberIds : undefined;
    // Read before the members' agents stop, which ends the turns they had running.
    const replying = this.membersReplying(conversationId);
    const before =
      changes.kind === "circle" && this.repository.readChat(conversationId)?.kind === "circle"
        ? this.repository.getCircleAgentContext(conversationId)
        : null;
    const leaving =
      before && changes.kind === "circle" && changes.memberIds
        ? before.members.filter(({ wispId }) => !changes.memberIds!.includes(wispId))
        : [];
    let afterLeft: (() => void) | undefined;
    if (before && leaving.length) {
      afterLeft = await this.onSessionsEnding?.({
        workspaces: [],
        sessions: leaving.map(({ workspaceDirectory, sessionDirectory }) => ({ workspaceDirectory, sessionDirectory })),
      }).catch(() => undefined);
      // Their agents stop before their sessions are archived.
      await this.registry
        .updateContext({ ...before, members: before.members.filter((member) => !leaving.includes(member)) })
        .catch(() => undefined);
    }
    await this.repository.update(conversationId, changes);
    if (before) {
      const changesAgents =
        changes.kind === "circle" &&
        (changes.name !== undefined ||
          changes.description !== undefined ||
          changes.memberIds !== undefined ||
          changes.responder !== undefined);
      if (changesAgents) {
        await this.registry.updateContext(this.repository.getCircleAgentContext(conversationId)).catch(() => undefined);
      }
      this.publishWisps();
    }
    afterLeft?.();
    if (leaving.length) this.onCircleMembersLeft();
    const chatAfter = this.repository.readChat(conversationId);
    if (membersBefore && chatAfter?.kind === "circle" && changes.kind === "circle" && changes.memberIds) {
      const names = new Map(before?.members.map(({ wispId, name }) => [wispId, name]));
      const nameOf = (id: string) => this.repository.readWisp(id)?.name ?? names.get(id) ?? "Wisp";
      const change = circleChangeBetween(membersBefore, chatAfter.memberIds, nameOf, actor, replying);
      if (change) await this.recordCircleChange(conversationId, change);
    }
    return this.getState();
  }

  /** Saves a message the user wrote. It may update the user's own message, never a reply or notice. */
  async appendMessage(conversationId: string, message: OutgoingMessage): Promise<ConversationDelta> {
    const change = await this.repository.appendOutgoingMessage(conversationId, message);
    return this.requireDelta(conversationId, changesOf(change));
  }

  /**
   * Hands a Wisp its oldest queued message that can start: moved into the transcript (with
   * status queued until the reply starts), then sent. Calls `onTaken` once it
   * has left the queue, and resolves with it after the request has finished,
   * or with undefined when nothing was waiting. A Wisp that cannot take it
   * marks it failed, so it can be retried from the transcript.
   */
  async deliverNextQueued(conversationId: string, onTaken: () => void): Promise<QueuedMessage | undefined> {
    // In a circle, a message can pass one that waits for a member who is busy.
    const listCandidates = async () =>
      (await this.repository.listQueuedMessagesFor(conversationId)).filter((queued) =>
        this.registry.canTake(conversationId, queued.text),
      );
    let candidates = await listCandidates();
    if (!candidates.length) return undefined;
    // The turn renews the context too, so a renewal that fails here is retried there and fails the request.
    await this.registry.renewContextIfDue(conversationId).catch((error) => {
      this.logger?.warn("context_renewal_failed", { conversationId, code: sanitizeBackendError(error).code });
    });
    const tried = new Set<string>();
    while (candidates.length > 0) {
      for (const next of candidates) {
        tried.add(next.id);
        const taken = await this.repository.takeQueuedMessage(
          conversationId,
          (queued) => ({
            id: queued.id,
            type: "outgoing",
            text: queued.text,
            createdAt: new Date().toISOString(),
            status: "queued",
            ...(queued.scheduled ? { scheduled: queued.scheduled } : {}),
            ...(this.isVoiceMessage(queued.id) ? { voice: true as const } : {}),
          }),
          next.id,
        );
        // The selected message can be canceled during renewal or before the take.
        if (!taken) continue;
        const { queued } = taken;
        this.publish(conversationId, changesOf(taken.change));
        onTaken();
        const request = {
          conversationId,
          requestId: queued.id,
          text: queued.text,
          ...(queued.scheduled ? { scheduled: queued.scheduled } : {}),
          ...(this.isVoiceMessage(queued.id) ? { voice: true as const } : {}),
        };
        try {
          await this.registry.dispatch(request);
        } catch (error) {
          this.persistRequestFailure(conversationId, queued.id, sanitizeBackendError(error));
        }
        return queued;
      }
      // Re-check once in case another message arrived while all earlier candidates were canceled.
      candidates = (await listCandidates()).filter((queued) => !tried.has(queued.id));
    }
    return undefined;
  }

  /**
   * Adds a job run's message as the Wisp's own, unread and notifying like a
   * reply, and then to the Wisp's context once its current turn ends.
   * Resolves with the message's ID once it is saved.
   */
  async deliverJobMessage(conversationId: string, text: string, origin: JobOrigin, context: string): Promise<string> {
    const message: Message & { id: string } = {
      id: `job-${origin.runId}`,
      type: "incoming",
      text,
      status: "complete",
      createdAt: new Date().toISOString(),
      ...this.authorOf(conversationId),
      job: origin,
    };
    const change = await this.repository.appendMessage(conversationId, message);
    this.publish(conversationId, changesOf(change));
    this.registry.publishExternalEvent({
      type: "job_message_delivered",
      conversationId,
      jobId: origin.jobId,
      messageId: message.id,
    });
    // The person already has the message; the Wisp learning it later is not worth failing the delivery.
    void this.registry.rememberJobResult(conversationId, context).catch((error) => {
      this.logger?.warn("job_result_context_failed", { conversationId, code: sanitizeBackendError(error).code });
    });
    return message.id;
  }

  /**
   * Adds a trigger event run's message as the Wisp's own, unread and notifying
   * like a reply, and records it in the Wisp's context so the user can follow up.
   */
  async deliverTriggerMessage(
    conversationId: string,
    text: string,
    origin: TriggerOrigin,
    context: string,
  ): Promise<string> {
    const message: Message & { id: string } = {
      id: `trigger-${origin.runId}`,
      type: "incoming",
      text,
      status: "complete",
      createdAt: new Date().toISOString(),
      ...this.authorOf(conversationId),
      trigger: origin,
    };
    const change = await this.repository.appendMessage(conversationId, message);
    this.publish(conversationId, changesOf(change));
    this.registry.publishExternalEvent({
      type: "trigger_message_delivered",
      conversationId,
      triggerId: origin.triggerId,
      messageId: message.id,
    });
    void this.registry.rememberJobResult(conversationId, context).catch((error) => {
      this.logger?.warn("trigger_result_context_failed", { conversationId, code: sanitizeBackendError(error).code });
    });
    return message.id;
  }

  /** Adds a task's request or progress; progress replaces one card by ID and never enters the main session. */
  async taskMessage(conversationId: string, message: Message): Promise<void> {
    const change = await this.repository.appendMessage(conversationId, message);
    this.publish(conversationId, changesOf(change));
  }

  /** Adds a task's result as the Wisp's own message, and then to the Wisp's context, as a job's. */
  async deliverTaskMessage(conversationId: string, text: string, taskId: string, context: string): Promise<void> {
    const messageId = `task-result-${taskId}`;
    await this.taskMessage(conversationId, {
      id: messageId,
      type: "incoming",
      text,
      status: "complete",
      createdAt: new Date().toISOString(),
      ...this.authorOf(conversationId),
    });
    this.registry.publishExternalEvent({ type: "task_message_delivered", conversationId, messageId });
    void this.registry.rememberJobResult(conversationId, context).catch((error) => {
      this.logger?.warn("task_result_context_failed", { conversationId, code: sanitizeBackendError(error).code });
    });
  }

  /** Adds a line about a job to its conversation, such as that it paused itself. */
  async addJobNotice(conversationId: string, text: string, id: string): Promise<void> {
    const change = await this.repository.appendMessage(conversationId, {
      id,
      type: "time",
      text,
      createdAt: new Date().toISOString(),
    });
    this.publish(conversationId, changesOf(change));
  }

  /** Adds a card about a job to its conversation, such as one created or changed with its next run. */
  async addJobCard(
    conversationId: string,
    items: ReadonlyArray<{ label: string; text: string }>,
    id: string,
  ): Promise<void> {
    const change = await this.repository.appendMessage(conversationId, {
      id,
      type: "card",
      items,
      createdAt: new Date().toISOString(),
    });
    this.publish(conversationId, changesOf(change));
  }

  /**
   * One page of a transcript. Replies still streaming are overlaid by ID, and
   * those not yet stored are added to a page that reaches the newest message.
   */
  async getMessagePage(request: MessagePageRequest): Promise<MessagePage> {
    const page = await this.repository.getMessagePage(request);
    const live = this.liveMessages.get(request.conversationId);
    if (!live) return page;
    const pageIds = new Set(page.messages.flatMap(({ id }) => (id ? [id] : [])));
    const messages = page.messages.map((message) => (message.id && live.get(message.id)) || message);
    if (page.newerCursor === null) {
      for (const message of live.values()) {
        if (!message.id || pageIds.has(message.id)) continue;
        if (!(await this.repository.getMessage(request.conversationId, message.id))) messages.push(message);
      }
    }
    return { ...page, messages };
  }

  /** A step of a message: in the running turn, or stored once its group is. */
  async findStep(conversationId: string, messageId: string, stepId: string): Promise<TurnItem | undefined> {
    const message =
      this.getLiveMessage(conversationId, messageId) ?? (await this.repository.getMessage(conversationId, messageId));
    return message?.type === "incoming" ? message.steps?.find(({ id }) => id === stepId) : undefined;
  }

  searchMessages(query: string): Promise<ReadonlyArray<MessageSearchHit>> {
    return this.repository.searchMessages(query);
  }

  async answerPrompt(conversationId: string, messageId: string, answer: string): Promise<ConversationDelta> {
    const prompt = await this.repository.answerPrompt(conversationId, messageId, answer);
    return this.requireDelta(conversationId, { updated: [prompt] });
  }

  // Published too, so the Dock badge and other clients follow the read state.
  async markRead(conversationId: string): Promise<ConversationDelta> {
    await this.repository.markRead(conversationId);
    const delta = this.requireDelta(conversationId, {});
    this.onConversationChanged(delta);
    return delta;
  }

  async markUnread(conversationId: string): Promise<ConversationDelta> {
    await this.repository.markUnread(conversationId);
    const delta = this.requireDelta(conversationId, {});
    this.onConversationChanged(delta);
    return delta;
  }

  /** Deletes a circle; a Wisp's own conversation goes only with the Wisp. */
  async delete(conversationId: string): Promise<ConversationStateView> {
    const circle =
      this.repository.readChat(conversationId)?.kind === "circle"
        ? this.repository.getCircleAgentContext(conversationId)
        : null;
    const firstMember = circle?.members[0];
    const workspaceDirectory = firstMember?.workspaceDirectory;
    const isExternalProject = Boolean(firstMember?.projectDirectory);
    const afterDeleted =
      circle && workspaceDirectory
        ? await this.onSessionsEnding?.({
            workspaces: isExternalProject
              ? []
              : [
                  {
                    workspaceDirectory,
                    sessionDirectories: circle.members.map(({ sessionDirectory }) => sessionDirectory),
                  },
                ],
            sessions: isExternalProject
              ? circle.members.map(({ workspaceDirectory: dir, sessionDirectory }) => ({
                  workspaceDirectory: dir,
                  sessionDirectory,
                }))
              : [],
          }).catch(() => undefined)
        : undefined;
    // Its members' agents stop before its folders are archived.
    await this.registry.delete(conversationId);
    try {
      await this.repository.delete(conversationId);
    } catch (error) {
      if (circle) await this.registry.create(circle).catch(() => undefined);
      throw error;
    }
    this.liveMessages.delete(conversationId);
    this.work.delete(conversationId);
    this.runningTurns.delete(conversationId);
    this.chosenMembers.delete(conversationId);
    afterDeleted?.();
    this.onConversationsRemoved();
    if (circle) this.publishWisps();
    return this.getState();
  }

  /** Reloads a conversation's agent(s) after its workspace or project directory changed. */
  async refreshWorkspace(conversationId: string): Promise<void> {
    const chat = this.repository.readChat(conversationId);
    if (!chat) return;
    const context =
      chat.kind === "circle"
        ? this.repository.getCircleAgentContext(conversationId)
        : this.repository.getAgentContext(conversationId);
    await this.registry.updateContext(context).catch(() => undefined);
  }

  getConversationModel(conversationId: string): ConversationModelView {
    this.repository.getAgentContext(conversationId);
    return this.registry.getModelView(conversationId);
  }

  async applyConversationModel(conversationId: string, model: ModelSelection | null): Promise<void> {
    await this.repository.setModelOverride(conversationId, model);
    await this.registry.applyConversationModel(conversationId, model);
    // The Wisp answers with the same model in the circles it is in.
    await this.updateCirclesOf(conversationId);
  }

  async applyConversationFallback(conversationId: string, fallback: WispFallback): Promise<void> {
    await this.repository.setFallback(conversationId, fallback);
    this.registry.applyConversationFallback(conversationId, fallback);
  }

  async applyModel(model: ModelSelection | null): Promise<void> {
    this.model = model;
    await this.registry.applyModel(model);
  }

  async dispose(): Promise<void> {
    await this.registry.disposeAll();
  }

  private getLiveMessage(conversationId: string, messageId: string): Message | undefined {
    return this.liveMessages.get(conversationId)?.get(messageId);
  }

  private setLiveMessage(conversationId: string, message: Message & { id: string }): void {
    const messages = this.liveMessages.get(conversationId) ?? new Map<string, Message>();
    messages.set(message.id, message);
    this.liveMessages.set(conversationId, messages);
  }

  private persistLiveMessage(conversationId: string, message: Message & { id: string }): void {
    this.setLiveMessage(conversationId, message);
    void this.repository.appendMessage(conversationId, message).then(
      (change) => {
        const messages = this.liveMessages.get(conversationId);
        if (messages?.get(message.id) === message) {
          messages.delete(message.id);
          if (messages.size === 0) this.liveMessages.delete(conversationId);
        }
        this.publish(conversationId, changesOf(change));
      },
      // The message stays live (visible) until restart, so say it will not survive one.
      (error) => this.reportPersistenceFailure(conversationId, message.id, error),
    );
  }

  private persistOutgoingStatus(conversationId: string, requestId: string, status: "complete" | "failed"): void {
    void this.repository.setOutgoingStatus(conversationId, requestId, status).then(
      (outgoing) => {
        if (outgoing) this.publish(conversationId, { updated: [outgoing] });
      },
      (error) => this.reportPersistenceFailure(conversationId, requestId, error),
    );
  }

  private publish(conversationId: string, changes: MessageChanges): void {
    const chat = this.repository.readChat(conversationId);
    if (chat) this.onConversationChanged(deltaOf(this.withTasks(chat), changes));
  }

  private requireDelta(conversationId: string, changes: MessageChanges): ConversationDelta {
    const chat = this.repository.readChat(conversationId);
    if (!chat) throw new WispBackendError("not_found", "The conversation was not found.");
    return deltaOf(this.withTasks(chat), changes);
  }

  private reportPersistenceFailure(conversationId: string, messageId: string, error: unknown): void {
    const { code } = sanitizeBackendError(error);
    this.logger?.warn("conversation_persist_failed", { conversationId, messageId, code });
    // Deleted conversations are expected to drop their pending writes.
    if (!this.repository.readChats()[conversationId]) return;
    // No requestId: this reports the storage failure without re-entering the per-request persistence path.
    this.registry.publishExternalEvent({
      type: "conversation_error",
      conversationId,
      createdAt: new Date().toISOString(),
      error: {
        code: "internal_error",
        message: "A message could not be saved and will be missing after Wisp restarts.",
        retryable: false,
      },
    });
  }
}

type MessageChanges = Partial<Pick<ConversationDelta, "added" | "updated">>;

function changesOf({ message, added }: MessageChange): MessageChanges {
  return added ? { added: [message] } : { updated: [message] };
}

function deltaOf(chat: Readonly<ChatSummary>, changes: MessageChanges): ConversationDelta {
  return { chat, added: changes.added ?? [], updated: changes.updated ?? [] };
}
