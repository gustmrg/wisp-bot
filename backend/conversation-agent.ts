import type { ContextCommand, ContextRenewal, ContextView } from "../shared/context-policy.js";
import type { ConversationAgentEvent, ModelSelection, SendMessageRequest, WispFallback } from "../shared/contracts.js";

export type ConversationAgentListener = (event: ConversationAgentEvent) => void;

export function normalizeUserName(value: string | undefined): string | undefined {
  const normalized = value
    ?.replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return normalized ? Array.from(normalized).slice(0, 80).join("") : undefined;
}

export interface ConversationAgent {
  manageContext?(command: ContextCommand): Promise<ContextView>;
  /**
   * Renews the context if its policy says so, before the next message joins
   * the transcript, so a renewal notice comes before the message and not after it.
   */
  renewContextIfDue?(): Promise<void>;
  start(): Promise<void>;
  send(request: SendMessageRequest): Promise<void>;
  abort(): Promise<void>;
  updateContext(context: AgentContext): Promise<void>;
  applyModel(model: ModelSelection): Promise<void>;
  clearModel(): Promise<void>;
  dispose(): Promise<void>;
  subscribe(listener: ConversationAgentListener): () => void;
  /**
   * Adds what one of the Wisp's jobs delivered to its context, without
   * starting a turn, so the person can follow up on it.
   */
  rememberJobResult?(text: string): Promise<void>;
  /**
   * Hands a follow-up to the turn running now, which reads it before its next
   * model call and answers it as `request.requestId` from then on (it emits
   * `follow_up_taken`). Resolves false when no turn can take it, so it waits
   * for the next turn instead.
   */
  steer?(request: SendMessageRequest): Promise<boolean>;
  /**
   * Set by an agent that takes requests side by side: whether the one
   * this text would become can start now. The registry then sends it without
   * waiting for the requests before it.
   */
  canTake?(text: string): boolean;
  /** Holds what a request will need from now on, before it waits for its turn to run; called by the registry. */
  reserve?(request: SendMessageRequest): void;
  /** Stops one request and leaves the others running. Without it, the deadline of a request stops the whole agent. */
  abortRequest?(requestId: string): Promise<void>;
  /** Hears when more requests may be able to start, though some are still running. */
  onCapacity?(listener: () => void): void;
  /** Hears when a request starts and stops waiting for something else to finish, which its deadline does not count. */
  onWaiting?(listener: (requestId: string, waiting: boolean) => void): void;
  /** Takes back the follow-ups handed to the running turn that it has not read, oldest first. */
  withdrawFollowUps?(): string[];
  /**
   * Applies the app's model to an agent whose members each answer with their
   * own, a circle's, in place of `applyModel` and `clearModel`.
   * Resolves whether any member can answer.
   */
  applyAppModel?(model: ModelSelection | null): Promise<boolean>;
}

/** The circle a Wisp's agent answers in, as its system prompt describes it. */
export interface CircleSetting {
  name: string;
  description: string;
  /** Every member in order, the lead first and the Wisp itself among them. */
  members: ReadonlyArray<{ id: string; name: string; role: string }>;
}

/** What a Wisp's session reads and writes of its memory. */
export interface WispMemoryAccess {
  /** The memory as the prompt shows it. */
  render(): Promise<string>;
  /** The active entries the Wisp can see, `user` first. */
  active(): Promise<ReadonlyArray<import("../shared/memory.js").MemoryEntryView>>;
  /**
   * Checks a batch the Wisp wants to write, without writing it; throws an
   * `invalid_request` error with the reason when it cannot apply.
   */
  check(operations: ReadonlyArray<import("../shared/memory.js").MemoryOperationRequest>): Promise<void>;
  /** Writes the Wisp's batch as `agent`, in one transaction, and returns the entries it changed. */
  apply(
    operations: ReadonlyArray<import("../shared/memory.js").MemoryOperationRequest>,
  ): Promise<ReadonlyArray<import("../shared/memory.js").MemoryEntryView>>;
}

/** One Wisp's agent in one conversation: who the Wisp is, and where its files and session live. */
export interface ConversationAgentContext {
  conversationId: string;
  wispId: string;
  /** Names the directory of the Wisp's session in this conversation. */
  sessionId: string;
  name: string;
  role: string;
  /** Markdown that defines the Wisp's identity, personality, and behavior. */
  soul: string;
  userName?: string;
  /** The Wisp's memory, read on every run so a change applies at once. */
  memory?: WispMemoryAccess;
  /**
   * Set when the Wisp runs without memory: its prompt has no Memory section and
   * it is offered no memory tool. `memory` is then unset.
   */
  memoryOff?: boolean;
  /** The person's current time zone, read on every message; without it the Wisp is not told the time. */
  userTimeZone?: () => string;
  modelOverride?: ModelSelection | null;
  /** The Wisp's saved fallback choice; null until it chooses, when it follows its model. */
  fallback?: WispFallback | null;
  /** The conversation's workspace (managed folder by default). */
  workspaceDirectory: string;
  /** Absolute server path when bound to a real project directory, or null/undefined for the managed workspace. */
  projectDirectory?: string | null;
  /** Wisp's own data directory, used to validate external directory access requests. */
  dataDirectory?: string;
  /** Permanently authorized external project directories for this Wisp. */
  authorizedDirectories?: () => Promise<ReadonlyArray<string>>;
  /** Persists a newly authorized external project directory when the user clicks "Always allow folder". */
  addAuthorizedDirectory?: (directory: string) => Promise<void>;
  /** The Wisp's session in this conversation. */
  sessionDirectory: string;
  /** The Wisp's own settings, skills, and saved memory, the same in every conversation. */
  configDirectory: string;
  /** Where the conversation's workspace size is kept: the circle's in a circle; unset, `configDirectory`. */
  workspaceSettingsDirectory?: string;
  piSessionId: string | null;
  piSessionFile: string | null;
  onContextRenewed?: (kind: ContextRenewal, createdAt: string) => void;
  savePiSessionIdentity?: (identity: { sessionId: string; sessionFile: string | null }) => Promise<void>;
  /** Set when the Wisp answers in a circle rather than in its own conversation. */
  circle?: CircleSetting;
}

/** A circle's agent: one agent per member, which answer one turn at a time. */
export interface CircleAgentContext {
  kind: "circle";
  conversationId: string;
  /** Each member's context in the circle, in member order: the lead first. */
  members: ReadonlyArray<ConversationAgentContext>;
  /** Set when the decision model chooses who answers a message that mentions no one. */
  responder?: "auto";
  /** The person's preferred name, which labels their messages to the members. */
  userName?: string;
}

/** What the registry starts an agent from: a Wisp in its own conversation, or a circle. */
export type AgentContext = ConversationAgentContext | CircleAgentContext;

export function isCircleContext(context: AgentContext): context is CircleAgentContext {
  return "kind" in context && context.kind === "circle";
}

export interface ConversationAgentFactory<Context extends AgentContext = ConversationAgentContext> {
  create(context: Context): ConversationAgent;
}
