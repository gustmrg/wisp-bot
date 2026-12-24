import type { ClaudeCodeStatusView, ClaudeCodeUpdateView } from "./claude-code.js";
import type { ContextRenewal, ContextRequest, ContextView } from "./context-policy.js";
import type {
  PluginSettingsView,
  PluginRequest,
  SavePluginDefaultsRequest,
  SavePluginSettingsRequest,
  TestPluginConnectionRequest,
  StartPluginSignInRequest,
  FinishPluginSignInRequest,
  PluginConnectionResult,
  WispPluginAccessView,
  SaveWispPluginAccessRequest,
} from "./plugins.js";
import type {
  McpSettingsView,
  McpConnectionResult,
  SaveMcpServerRequest,
  McpServerRequest,
  FinishMcpSignInRequest,
  TestMcpConnectionRequest,
  WispMcpAccessView,
  SaveWispMcpAccessRequest,
} from "./mcp.js";
import type {
  AnswerConversationPromptRequest,
  AppendConversationMessageRequest,
  ConversationDelta,
  ConversationStateView,
  MessagePage,
  MessagePageRequest,
  MessageSearchHit,
  SearchMessagesRequest,
  CreateConversationRequest,
  CreateWispRequest,
  DeleteConversationRequest,
  DeleteWispRequest,
  MarkConversationReadRequest,
  MarkConversationUnreadRequest,
  UpdateConversationRequest,
  UpdateWispRequest,
  WispsView,
} from "./conversations.js";
import type { JobRequest, JobRunsView, JobsView, SetJobMemoryRequest } from "./jobs.js";
import type {
  SetTriggerMemoryRequest,
  SetWebhookReceiverRequest,
  TriggerRequest,
  TriggerRunsView,
  TriggersView,
  WebhookSecret,
} from "./triggers.js";
import type {
  RemoteAccessPairing,
  RemoteAccessView,
  RevokeRemoteDeviceRequest,
  SaveRemoteAccessRequest,
} from "./remote-access.js";
import type {
  MessageQueueView,
  QueuedMessage,
  QueuedMessageRequest,
  QueueMessageRequest,
  UpdateQueuedMessageRequest,
} from "./message-queue.js";
import type {
  ScheduledMessageRequest,
  ScheduledMessagesView,
  ScheduleMessageRequest,
  UpdateScheduledMessageRequest,
} from "./scheduled-messages.js";
import type {
  StorageArchiveDeletionRequest,
  StorageArchiveDeletionResult,
  StorageCleanupConfirmation,
  StorageCleanupPreview,
  StorageCleanupRequest,
  StorageCleanupResult,
  StorageDirectoryPage,
  StorageDirectoryRequest,
  StorageSummary,
  StorageSummaryRequest,
} from "./storage.js";
import type {
  AttachWorkspaceFilesOptions,
  AttachWorkspaceFilesRequest,
  AttachWorkspaceFilesResult,
  BrowserScreenshot,
  BrowserScreenshotRequest,
  SearchWorkspaceFilesRequest,
  SetWorkspaceProjectDirectoryRequest,
  SetWorkspaceQuotaRequest,
  WorkspaceFileSearch,
  WorkspaceView,
} from "./workspace.js";
import type {
  CircleExecutionView,
  SaveCircleExecutionRequest,
  SaveWispExecutionRequest,
  WispExecutionView,
  WispSetupView,
} from "./execution.js";
import type { ImportSkillRequest, SkillRequest, SkillView } from "./skills.js";
import type { DeleteWispTemplateRequest, SaveWispTemplateRequest, WispTemplateEntry } from "./wisp-template.js";
import type { CallClientMessage, CallUpdate, StartCallRequest } from "./voice-call.js";
import type {
  ResolveToolApprovalRequest,
  SaveWispToolPolicyRequest,
  ToolApprovalRequest,
  ToolPolicySettings,
  WispToolPolicyView,
} from "./tool-policy.js";
import type {
  CallVoice,
  CallVoicePreview,
  PreviewCallVoiceRequest,
  RemoveVoiceCredentialRequest,
  SaveCallCredentialRequest,
  SaveCallVoiceRequest,
  SaveVoiceCredentialRequest,
  TranscribeAudioRequest,
  TranscriptionResult,
  VoiceSettingsView,
} from "./voice.js";

import type {
  ActivateConnectionRequest,
  AnswerSshPromptRequest,
  ConnectionEventMessage,
  ConnectionOperationRequest,
  ConnectionRequest,
  ConnectionsView,
  SaveConnectionRequest,
} from "./connections.js";

export const WISP_IPC_CHANNELS = {
  startConversation: "wisp:agent:start",
  sendMessage: "wisp:agent:send",
  abortConversation: "wisp:agent:abort",
  applyModel: "wisp:agent:apply-model",
  applyFallbackModel: "wisp:agent:apply-fallback",
  getConversationModel: "wisp:agent:get-model",
  manageContext: "wisp:agent:context",
  disposeConversation: "wisp:agent:dispose",
  agentEvent: "wisp:agent:event",
  getAiSettings: "wisp:settings:ai:get",
  getPluginSettings: "wisp:plugins:get",
  savePluginSettings: "wisp:plugins:save",
  savePluginDefaults: "wisp:plugins:defaults:save",
  removePlugin: "wisp:plugins:remove",
  testPluginConnection: "wisp:plugins:test",
  startPluginSignIn: "wisp:plugins:sign-in",
  cancelPluginSignIn: "wisp:plugins:sign-in:cancel",
  finishPluginSignIn: "wisp:plugins:sign-in:finish",
  pluginSettingsChanged: "wisp:plugins:changed",
  getWispPluginAccess: "wisp:plugins:access:get",
  saveWispPluginAccess: "wisp:plugins:access:save",
  getMcpSettings: "wisp:mcp:get",
  saveMcpServer: "wisp:mcp:save",
  removeMcpServer: "wisp:mcp:remove",
  testMcpConnection: "wisp:mcp:test",
  refreshMcpTools: "wisp:mcp:refresh",
  startMcpSignIn: "wisp:mcp:sign-in",
  cancelMcpSignIn: "wisp:mcp:sign-in:cancel",
  finishMcpSignIn: "wisp:mcp:sign-in:finish",
  mcpSettingsChanged: "wisp:mcp:changed",
  getWispMcpAccess: "wisp:mcp:access:get",
  saveWispMcpAccess: "wisp:mcp:access:save",
  saveAiSettings: "wisp:settings:ai:save",
  saveAuxiliaryModel: "wisp:settings:ai:save-auxiliary",
  saveProviderKey: "wisp:settings:ai:save-key",
  saveFallbackModel: "wisp:settings:ai:save-fallback",
  removeProviderCredential: "wisp:settings:ai:remove-credential",
  startProviderSignIn: "wisp:settings:ai:sign-in",
  cancelProviderSignIn: "wisp:settings:ai:sign-in:cancel",
  finishProviderSignIn: "wisp:settings:ai:sign-in:finish",
  updateClaudeCode: "wisp:settings:ai:claude-code:update",
  getConversationState: "wisp:conversations:get",
  initializeConversations: "wisp:conversations:initialize",
  createWisp: "wisp:wisps:create",
  updateWisp: "wisp:wisps:update",
  deleteWisp: "wisp:wisps:delete",
  wispsChanged: "wisp:wisps:changed",
  createConversation: "wisp:conversations:create",
  updateConversation: "wisp:conversations:update",
  deleteConversation: "wisp:conversations:delete",
  appendConversationMessage: "wisp:conversations:append-message",
  answerConversationPrompt: "wisp:conversations:answer-prompt",
  markConversationRead: "wisp:conversations:mark-read",
  markConversationUnread: "wisp:conversations:mark-unread",
  conversationChanged: "wisp:conversations:changed",
  getConversationMessages: "wisp:conversations:get-messages",
  searchMessages: "wisp:conversations:search",
  backgroundTask: "wisp:background-task",
  getScheduledMessages: "wisp:scheduled-messages:get",
  scheduleMessage: "wisp:scheduled-messages:create",
  updateScheduledMessage: "wisp:scheduled-messages:update",
  cancelScheduledMessage: "wisp:scheduled-messages:cancel",
  sendScheduledMessageNow: "wisp:scheduled-messages:send-now",
  scheduledMessagesChanged: "wisp:scheduled-messages:changed",
  getMessageQueue: "wisp:message-queue:get",
  queueMessage: "wisp:message-queue:add",
  updateQueuedMessage: "wisp:message-queue:update",
  cancelQueuedMessage: "wisp:message-queue:cancel",
  messageQueueChanged: "wisp:message-queue:changed",
  getJobs: "wisp:jobs:get",
  getJobRuns: "wisp:jobs:get-runs",
  pauseJob: "wisp:jobs:pause",
  resumeJob: "wisp:jobs:resume",
  runJobNow: "wisp:jobs:run-now",
  deleteJob: "wisp:jobs:delete",
  setJobMemory: "wisp:jobs:set-memory",
  jobsChanged: "wisp:jobs:changed",
  getTriggers: "wisp:triggers:get",
  getTriggerRuns: "wisp:triggers:get-runs",
  pauseTrigger: "wisp:triggers:pause",
  resumeTrigger: "wisp:triggers:resume",
  checkTriggerNow: "wisp:triggers:check-now",
  deleteTrigger: "wisp:triggers:delete",
  setTriggerMemory: "wisp:triggers:set-memory",
  rotateWebhookSecret: "wisp:triggers:rotate-webhook-secret",
  setWebhookReceiver: "wisp:triggers:set-webhook-receiver",
  triggersChanged: "wisp:triggers:changed",
  getSessionReport: "wisp:conversations:get-session-report",
  getUsageReport: "wisp:usage:get",
  getRuntimeEvents: "wisp:runtime-events:get",
  setRuntimeEventRecording: "wisp:runtime-events:set-recording",
  clearRuntimeEvents: "wisp:runtime-events:clear",
  saveRuntimeEventsToWorkspace: "wisp:runtime-events:save-to-workspace",
  getToolPolicy: "wisp:tool-policy:get",
  getUserProfile: "wisp:profile:get",
  saveUserProfile: "wisp:profile:save",
  setUserTimeZone: "wisp:time-zone:set",
  saveToolPolicy: "wisp:tool-policy:save",
  resolveToolApproval: "wisp:tool-policy:resolve-approval",
  getWispToolPolicy: "wisp:tool-policy:get-wisp",
  saveWispToolPolicy: "wisp:tool-policy:save-wisp",
  getLaunchAtLoginState: "wisp:login:get",
  setLaunchAtLogin: "wisp:login:set",
  getUpdateState: "wisp:update:get-state",
  checkForUpdates: "wisp:update:check",
  downloadUpdate: "wisp:update:download",
  installUpdate: "wisp:update:install",
  openReleasesPage: "wisp:update:open-releases",
  updateState: "wisp:update:state",
  getWorkspace: "wisp:workspace:get",
  setWorkspaceQuota: "wisp:workspace:set-quota",
  setWorkspaceProjectDirectory: "wisp:workspace:set-project-directory",
  pickWorkspaceProjectDirectory: "wisp:workspace:pick-project-directory",
  getWispExecution: "wisp:execution:get",
  saveWispExecution: "wisp:execution:save",
  getWispSetup: "wisp:execution:setup",
  getCircleExecution: "wisp:execution:circle:get",
  saveCircleExecution: "wisp:execution:circle:save",
  getWispWhatsApp: "wisp:whatsapp:get",
  startWispWhatsAppPairing: "wisp:whatsapp:pair:start",
  cancelWispWhatsAppPairing: "wisp:whatsapp:pair:cancel",
  disconnectWispWhatsApp: "wisp:whatsapp:disconnect",
  saveWispWhatsAppAllowlist: "wisp:whatsapp:allowlist:save",
  whatsappChannelChanged: "wisp:whatsapp:changed",
  openWorkspaceFolder: "wisp:workspace:open",
  openSkillsFolder: "wisp:workspace:open-skills",
  attachWorkspaceFiles: "wisp:workspace:attach",
  searchWorkspaceFiles: "wisp:workspace:search-files",
  getBrowserScreenshot: "wisp:workspace:browser-screenshot",
  getStorageSummary: "wisp:storage:summary",
  listStorageDirectory: "wisp:storage:list",
  prepareStorageCleanup: "wisp:storage:prepare-cleanup",
  cleanStorage: "wisp:storage:clean",
  deleteArchivedStorage: "wisp:storage:delete-archives",
  listSkills: "wisp:skills:list",
  deleteSkill: "wisp:skills:delete",
  importSkill: "wisp:skills:import",
  listWispTemplates: "wisp:templates:list",
  saveWispTemplate: "wisp:templates:save",
  deleteWispTemplate: "wisp:templates:delete",
  getMemory: "wisp:memory:get",
  applyMemory: "wisp:memory:apply",
  exportMemory: "wisp:memory:export",
  getVoiceSettings: "wisp:voice:get",
  saveVoiceCredential: "wisp:voice:save-credential",
  removeVoiceCredential: "wisp:voice:remove-credential",
  transcribeAudio: "wisp:voice:transcribe",
  saveCallCredential: "wisp:voice:save-call-credential",
  removeCallCredential: "wisp:voice:remove-call-credential",
  listCallVoices: "wisp:voice:list-call-voices",
  saveCallVoice: "wisp:voice:save-call-voice",
  previewCallVoice: "wisp:voice:preview-call-voice",
  startCall: "wisp:call:start",
  sendCallAudio: "wisp:call:audio",
  sendCallMessage: "wisp:call:message",
  endCall: "wisp:call:end",
  callUpdate: "wisp:call:update",
  getConnections: "wisp:connections:get",
  saveConnection: "wisp:connections:save",
  testSshConnection: "wisp:connections:test-ssh",
  removeConnection: "wisp:connections:remove",
  activateConnection: "wisp:connections:activate",
  retryConnection: "wisp:connections:retry",
  startFresh: "wisp:connections:start-fresh",
  installServer: "wisp:connections:install-server",
  cancelServerInstall: "wisp:connections:cancel-server-install",
  cancelConnection: "wisp:connections:cancel",
  answerSshPrompt: "wisp:connections:answer-ssh-prompt",
  connectEnvironment: "wisp:connections:connect-environment",
  invokeConnectionOperation: "wisp:connections:invoke-operation",
  connectionsChanged: "wisp:connections:changed",
  connectionEvent: "wisp:connections:event",
  getRemoteAccess: "wisp:remote-access:get",
  saveRemoteAccess: "wisp:remote-access:save",
  pairRemoteDevice: "wisp:remote-access:pair",
  revokeRemoteDevice: "wisp:remote-access:revoke",
  configureSystemNotifications: "wisp:system-notifications:configure",
  setNotificationFocus: "wisp:system-notifications:set-focus",
  testSystemNotification: "wisp:system-notifications:test",
  takeNotificationTarget: "wisp:system-notifications:take-target",
  openNotificationTarget: "wisp:system-notifications:open",
} as const;

export const WISP_REPOSITORY_URL = "https://github.com/gustmrg/wisp-bot";
export const WISP_RELEASES_URL = `${WISP_REPOSITORY_URL}/releases/latest`;

export interface ConversationRequest {
  conversationId: string;
}

export interface SendMessageRequest extends ConversationRequest {
  requestId: string;
  text: string;
  /** Set by the backend when it sends a scheduled message; never accepted from a client. */
  scheduled?: import("./conversations.js").ScheduledOrigin;
  /** Set by the backend when the person said it in a voice call; never accepted from a client. */
  voice?: true;
}

export interface SetUserTimeZoneRequest {
  /** An IANA time zone such as "America/Sao_Paulo". */
  timeZone: string;
}

/** How much a reasoning model thinks before answering, from Pi's thinking levels. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as ReadonlyArray<string>).includes(value);
}

export interface ModelSelection {
  providerId: string;
  modelId: string;
  maxOutputTokens?: number;
  /** Absent means "off": the model answers without reasoning. */
  thinkingLevel?: ThinkingLevel;
}

export interface ModelSummary {
  id: string;
  name: string;
  reasoning: boolean;
  /** The levels this model supports, in increasing order; "off" is missing when it cannot stop reasoning. */
  thinkingLevels: ReadonlyArray<ThinkingLevel>;
  input: ReadonlyArray<"text" | "image">;
  contextWindow: number;
  maxOutputTokens: number;
}

export interface ProviderSummary {
  id: string;
  name: string;
  credentialConfigured: boolean;
  /**
   * How the saved credential pays for requests: an API key billed per token,
   * or a sign-in billed to the person's subscription. Missing without one.
   */
  credentialKind?: "api_key" | "subscription";
  /** Set when the provider can be used through a subscription sign-in, with its button label. */
  subscriptionSignIn?: { label: string };
  models: ReadonlyArray<ModelSummary>;
}

/** A provider subscription sign-in that is open, or the last one that failed. */
export interface ProviderSignInView {
  providerId: string;
  status: "waiting" | "failed";
  /**
   * While waiting on a device whose browser cannot reach the server: the page
   * to open there. The person then pastes the address the browser lands on.
   */
  signInUrl?: string;
  /** Why the sign-in failed. */
  error?: string;
}

/**
 * Tasks a separately chosen model does apart from a Wisp's own turns: reading
 * images for Wisps whose model cannot, deciding, with a classifier rather
 * than a model that writes text, and dreaming: updating a Wisp's memory from
 * its recent conversation while it is idle.
 */
export type AuxiliaryTask = "imageUnderstanding" | "decision" | "dreaming";

export type AuxiliaryModelSelections = Record<AuxiliaryTask, ModelSelection | null>;

/** Why a saved auxiliary model is not used. The selection is kept so the person can see and fix it. */
export type AuxiliaryModelUnavailableReason = "missing_key" | "model_unavailable" | "no_image_input";

export interface AuxiliaryModelView {
  selection: ModelSelection | null;
  /** Set when a saved selection cannot be used; the task is then off. */
  unavailable: AuxiliaryModelUnavailableReason | null;
}

/**
 * Why a saved fallback model is not used. The selection is kept so the person
 * can see and fix it. `same_provider` is a fallback from the provider of the
 * model it stands in for, which fails along with it.
 */
export type FallbackModelUnavailableReason = "missing_key" | "model_unavailable" | "same_provider";

export interface FallbackModelView {
  selection: ModelSelection | null;
  /** Set when a saved selection cannot be used; there is then no fallback. */
  unavailable: FallbackModelUnavailableReason | null;
}

/**
 * What a Wisp answers with when its model fails for good, such as when the
 * provider is out of credits: nothing, the global fallback model, or a model
 * of its own. A fallback names a provider and model only.
 */
export type WispFallback = "off" | "global" | ModelSelection;

/**
 * A Wisp's fallback choice. One that never chose follows its model: a Wisp on
 * the global model uses the global fallback, and one with its own model has
 * none until the person turns it on.
 */
export function wispFallbackChoice(modelOverride: ModelSelection | null, saved: WispFallback | null): WispFallback {
  return saved ?? (modelOverride ? "off" : "global");
}

/** A model that can only decide, not write text, so it never appears in a provider's `models`. */
export interface DecisionModelSummary {
  id: string;
  name: string;
}

export interface DecisionProviderSummary {
  id: string;
  name: string;
  credentialConfigured: boolean;
  models: ReadonlyArray<DecisionModelSummary>;
}

export interface AiSettingsView {
  /** The global model; a Claude Code one stays while Claude Code cannot run, which `claudeCode` says. */
  selection: ModelSelection | null;
  /** `decision` and `dreaming` are missing from servers before those tasks. */
  auxiliary: Record<Exclude<AuxiliaryTask, "decision" | "dreaming">, AuxiliaryModelView> & {
    decision?: AuxiliaryModelView;
    dreaming?: AuxiliaryModelView;
  };
  /** The model Wisps on the global model answer with when it fails for good. */
  fallback: FallbackModelView;
  secureStorageAvailable: boolean;
  providers: ReadonlyArray<ProviderSummary>;
  /**
   * Providers with decision models, some of which have no text models and so
   * are not in `providers`. Missing from servers before decision models.
   */
  decisionProviders?: ReadonlyArray<DecisionProviderSummary>;
  /** A subscription sign-in in progress or the last one that failed; missing from servers before sign-ins. */
  providerSignIn?: ProviderSignInView | null;
  /** Whether this server's Claude Code can run Wisps; missing from servers before Claude Code. */
  claudeCode?: ClaudeCodeStatusView;
  /** How Wisp can update the server's `claude`; missing without one, and from servers before updates. */
  claudeCodeUpdate?: ClaudeCodeUpdateView;
  /** Set when the model catalog could not be fully loaded or refreshed and the built-in list is shown. */
  catalogError: string | null;
}

export interface GetAiSettingsRequest {
  /** Wait for a Claude Code status check even while the last result is still fresh. */
  refreshClaudeCode?: boolean;
}

export interface SaveAiSettingsRequest {
  selection: ModelSelection;
  apiKey?: string;
}

export interface SaveAuxiliaryModelRequest {
  task: AuxiliaryTask;
  /** Null turns the task off. */
  selection: ModelSelection | null;
}

/** Saves a provider's key without choosing one of its models, for a provider with no text models to choose. */
export interface SaveProviderKeyRequest {
  providerId: string;
  apiKey: string;
}

export interface SaveFallbackModelRequest {
  /** Null turns the global fallback off. */
  selection: ModelSelection | null;
}

export interface RemoveProviderCredentialRequest {
  providerId: string;
}

export interface ProviderSignInRequest {
  providerId: string;
}

export interface FinishProviderSignInRequest {
  providerId: string;
  /** The address the browser was sent to after the sign-in. */
  redirectUrl: string;
}

export interface ApplyModelRequest extends ConversationRequest {
  model: ModelSelection | null;
}

export interface ApplyFallbackModelRequest extends ConversationRequest {
  fallback: WispFallback;
}

export interface ConversationModelView {
  override: ModelSelection | null;
  effective: ModelSelection | null;
  applied: ModelSelection | null;
  pending: ModelSelection | null;
  /** The Wisp's fallback choice; a Wisp that never chose has the default for its model. */
  fallback: WispFallback;
  status: ConversationStatus;
  /** Why the Wisp cannot answer while it needs configuration, when its chosen model cannot run now. */
  unavailable?: string;
  /** The provider of that model, such as `claude-code`, whose settings fix it. */
  unavailableProviderId?: string;
}

export type BackendErrorCode =
  | "aborted"
  | "already_exists"
  | "configuration_required"
  | "disposed"
  | "internal_error"
  | "invalid_configuration"
  | "invalid_request"
  | "not_found"
  | "model_unavailable"
  | "approval_expired"
  | "tool_blocked"
  | "secure_storage_unavailable"
  | "unsupported"
  | "unavailable";

export interface BackendError {
  code: BackendErrorCode;
  message: string;
  retryable: boolean;
  /** Raw provider error text for logs only; never rendered or persisted. */
  detail?: string;
}

export type BackendResult<T> = { ok: true; value: T } | { ok: false; error: BackendError };

export type EmptyResult = BackendResult<Record<string, never>>;

/** What a Stop gave back: follow-ups handed to the stopped turn that it never read, oldest first. */
export interface AbortConversationView {
  followUps: ReadonlyArray<QueuedMessage>;
}

export type ConversationStatus = "configuration_required" | "idle" | "working" | "disposed";

export type TurnItemStatus = "running" | "completed" | "failed" | "cancelled";

export type BackgroundProcessAction = "start" | "list" | "log" | "wait" | "kill";

/**
 * What a Wisp did with one tool call, as the conversation shows it. The
 * backend reads it from the call's arguments and result, the same way on
 * every runtime; secrets are masked and long text is cut before it leaves.
 */
export type TurnItem = {
  /** The tool call's ID. */
  id: string;
  toolName: string;
  status: TurnItemStatus;
  startedAt: string;
  completedAt?: string;
  /** The tool's own progress text while it runs. */
  label?: string;
  /** The tool's name in words, for a tool the client's catalog cannot name, such as an MCP server's. */
  toolLabel?: string;
} & (
  | {
      type: "command_execution";
      command: string;
      /** What the Wisp said the command is for. */
      purpose?: string;
      exitCode?: number;
      /** The end of the output. */
      output?: string;
      outputTruncated?: boolean;
    }
  | {
      type: "background_process";
      action: BackgroundProcessAction;
      processId?: string;
      /** Set for `start`. */
      command?: string;
      /** How the process stood after the call, such as `running` or `exited`. */
      state?: string;
      output?: string;
      outputTruncated?: boolean;
    }
  | {
      type: "file_change";
      /** Relative to the workspace when inside it. */
      path: string;
      additions?: number;
      deletions?: number;
      /** The unified patch, from its start. */
      diff?: string;
      diffTruncated?: boolean;
    }
  | { type: "file_read"; paths: string[] }
  | { type: "file_search"; pattern: string; path?: string }
  | { type: "web_search"; query: string }
  | { type: "web_read"; url: string }
  | {
      type: "browser";
      action: string;
      /** The page the browser was on after the call. */
      url?: string;
      pageTitle?: string;
      /** A screenshot the call saved, relative to the workspace (`screenshots/….jpg`). */
      screenshot?: string;
    }
  | { type: "tool" }
);

/**
 * What a conversation's agent reports. In a circle, events about one member's
 * turn name it with `wispId`; in a Wisp's own conversation they are
 * that Wisp's.
 */
export type ConversationAgentEvent = ConversationAgentEventBody & { wispId?: string };

type ConversationAgentEventBody =
  | {
      type: "conversation_context_renewed";
      conversationId: string;
      kind: ContextRenewal;
      /** When it happened; for `restored`, when the new topic it undid started, which names that topic's line. */
      createdAt: string;
    }
  | {
      type: "conversation_model_changed";
      conversationId: string;
      applied: ModelSelection | null;
      pending: ModelSelection | null;
    }
  | {
      type: "conversation_status";
      conversationId: string;
      status: ConversationStatus;
    }
  | {
      type: "assistant_message_started";
      conversationId: string;
      requestId: string;
      messageId: string;
      createdAt: string;
    }
  | {
      type: "assistant_text_delta";
      conversationId: string;
      requestId: string;
      messageId: string;
      delta: string;
    }
  | {
      type: "assistant_message_completed";
      conversationId: string;
      requestId: string;
      messageId: string;
      /** The fallback model's name, set when it answered because the Wisp's model failed. */
      fallbackModel?: string;
    }
  | {
      type: "assistant_message_cancelled";
      conversationId: string;
      requestId: string;
      messageId: string;
    }
  | {
      type: "conversation_error";
      conversationId: string;
      requestId?: string;
      /** The reply message the error belongs to; the request's first reply message when absent. */
      messageId?: string;
      createdAt: string;
      error: BackendError;
    }
  | {
      /** A tool call started, made progress, or ended; `item` is all of it so far and replaces what came before. */
      type: "turn_item";
      conversationId: string;
      requestId: string;
      /** The steps between two parts of the reply share it; see `workMessageId`. */
      groupId: string;
      item: TurnItem;
    }
  | {
      type: "conversation_notice";
      conversationId: string;
      requestId?: string;
      kind: "retry_started" | "retry_finished" | "compaction_started" | "compaction_finished" | "fallback_started";
    }
  | {
      type: "tool_approval_requested";
      conversationId: string;
      request: ToolApprovalRequest;
    }
  | {
      type: "tool_approval_resolved";
      conversationId: string;
      approvalId: string;
      toolCallId: string;
      decision: "allow_once" | "allow_always" | "allow_integration" | "deny" | "block" | "expired";
    }
  | {
      /**
       * The running turn read a follow-up the person sent while it worked. The
       * reply to `requestId` ends here, the follow-up joins the transcript, and
       * the rest of the turn answers it as `followUpId`.
       */
      type: "follow_up_taken";
      conversationId: string;
      requestId: string;
      followUpId: string;
    }
  | {
      /** A task added its result to the conversation. */
      type: "task_message_delivered";
      conversationId: string;
      messageId: string;
    }
  | {
      /** A job run delivered a reply. */
      type: "job_message_delivered";
      conversationId: string;
      jobId: string;
      messageId: string;
    }
  | {
      /** A trigger's event run added its message to the conversation; it notifies like a reply. */
      type: "trigger_message_delivered";
      conversationId: string;
      triggerId: string;
      messageId: string;
    }
  | {
      /** In a circle, a member's turn for the person's message `requestId` started. */
      type: "circle_turn_started";
      conversationId: string;
      requestId: string;
      wispId: string;
      /** The decision model chose this member to answer. */
      chosenAutomatically?: true;
    }
  | {
      /** That member's turn ended, however it went; others may still be working. */
      type: "circle_turn_ended";
      conversationId: string;
      requestId: string;
      wispId: string;
    };

export type SequencedConversationAgentEvent = ConversationAgentEvent & { sequence: number };

export interface SessionReportUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
}

/**
 * Token totals with estimated USD. `cacheSavingsUsd` is what cache reads saved
 * against paying full input price, net of the premium some providers charge to
 * write the cache; null when a model with cache traffic has no price.
 */
export type SessionReportTotals = SessionReportUsage & { costUsd: number | null; cacheSavingsUsd: number | null };

export interface SessionReportModelUsage {
  providerId: string;
  modelId: string;
  turns: number;
  usage: SessionReportUsage;
  costUsd: number | null;
  /** What reading from the cache saved; null when the model's price is unknown. Absent from older servers. */
  cacheSavingsUsd?: number | null;
  /** Set on a row for an auxiliary model, which runs calls for the Wisp rather than turns. */
  auxiliary?: { task: AuxiliaryTask; calls: number };
  /** Set on a row for turns a Claude plan paid for, which cost nothing more. */
  plan?: true;
}

export interface SessionReportToolCall {
  toolCallId: string;
  toolName: string;
  /** A readable name for the tool, with the connection it came from for MCP tools; absent when there is none. */
  toolLabel?: string;
  argumentSummary: string;
  /** For commands: the programs run, without their arguments (`git clone · npm install`). */
  commandOutline?: string;
  /** For commands: what the Wisp said the command was for. */
  purpose?: string;
  /** For commands: how the command ended. */
  commandResult?: { exitCode?: number; durationMs?: number; stopped?: "timeout" | "aborted" };
  status: "completed" | "error" | "pending";
  timestamp: string;
  /** The image model that read images or scanned pages for this call; `fromCache` when nothing was sent again. */
  imageModel?: { name: string; fromCache: boolean };
}

export interface SessionReportEvent {
  kind: "compaction" | "error" | "retry_started" | "retry_finished" | "fallback";
  timestamp: string;
  detail: string;
}

export interface WispSessionReport {
  compactionUsage?: SessionReportUsage;
  /** The cost recorded for `compactionUsage`, whose model is not recorded; null when unknown. */
  compactionCostUsd?: number | null;
  /** Tokens used by auxiliary models, such as the image model; included in the totals. */
  auxiliaryUsage?: SessionReportUsage;
  sessionId: string;
  generatedAt: string;
  piVersion?: string;
  turns: number;
  totals: SessionReportTotals;
  models: ReadonlyArray<SessionReportModelUsage>;
  toolCalls: ReadonlyArray<SessionReportToolCall>;
  events: ReadonlyArray<SessionReportEvent>;
}

export type UsagePeriod = "7d" | "30d" | "all";

export interface UsageReportRequest {
  period: UsagePeriod;
  /** A circle: only its members' usage in it, one row per member, keyed by the Wisp's ID. */
  conversationId?: string;
}

export interface WispUsageRow {
  conversationId: string;
  name: string;
  sessions: number;
  totals: SessionReportTotals;
  /** The same usage split by model; together the rows add up to `totals`. Absent from older servers. */
  models?: ReadonlyArray<ModelUsageRow>;
  /** Set on the row of what decision models used, which belongs to no Wisp. */
  decisionModel?: true;
  /** Set on the row of a Wisp's background tasks: the Wisp's ID. */
  tasksOf?: string;
}

/** One model's usage in a usage report, or context summaries, whose model is not recorded. */
export interface ModelUsageRow {
  /** `provider:model`, prefixed `plan:` for turns a Claude plan paid for; `compaction` for context summaries. */
  key: string;
  kind: "model" | "compaction";
  providerId: string | null;
  modelId: string | null;
  /** Turns a Claude plan paid for, which cost nothing more. */
  plan?: true;
  turns: number;
  /** Calls the model made as an auxiliary model, such as reading an image for a Wisp. */
  auxiliaryCalls: number;
  /** Calls the model made to decide who answers in a circle. */
  decisionCalls?: number;
  /** Calls the model made to update a Wisp's memory while it was idle. */
  dreamCalls?: number;
  totals: SessionReportTotals;
}

export interface UsageReport {
  generatedAt: string;
  from: string | null;
  period: UsagePeriod;
  pricingUpdatedAt: string | null;
  incomplete: boolean;
  wisps: ReadonlyArray<WispUsageRow>;
  totals: SessionReportTotals;
  /** Every Wisp's usage split by model, adding up to `totals`. Absent from older servers. */
  models?: ReadonlyArray<ModelUsageRow>;
}

export type UpdatePhase =
  | "idle"
  | "checking"
  | "available"
  | "manual-download"
  | "downloading"
  | "downloaded"
  | "installing"
  | "up-to-date"
  | "error";

export interface UpdateState {
  phase: UpdatePhase;
  currentVersion: string;
  availableVersion?: string;
  progress?: number;
  message?: string;
  /** The version that ran before this launch, set only on the first launch after an update. */
  updatedFrom?: string;
}

export interface LaunchAtLoginState {
  supported: boolean;
  enabled: boolean;
  reason?: string;
}

/** What a native notification is about; the same events notification sounds play for. */
export type SystemNotificationKind = "finished" | "needs-input" | "error";

/** Which Wisp updates show a native notification. */
export interface SystemNotificationSettings {
  enabled: boolean;
  onCompletion: boolean;
  onApproval: boolean;
  onError: boolean;
}

/** The conversation open in the app, and whether its window has focus: its updates need no notification. */
export interface NotificationFocusRequest {
  conversationId: string | null;
}

export interface TestSystemNotificationRequest {
  kind: SystemNotificationKind;
}

/** Where clicking a native notification takes the person. */
export interface SystemNotificationTarget {
  conversationId: string;
  approvalId?: string;
}

/** Native notifications and the dock or taskbar badge. Desktop app only. */
export interface SystemNotificationsApi {
  configure(settings: SystemNotificationSettings): Promise<EmptyResult>;
  setFocus(request: NotificationFocusRequest): Promise<EmptyResult>;
  /** Shows a sample notification, whatever the settings say. */
  test(request: TestSystemNotificationRequest): Promise<EmptyResult>;
  /**
   * Calls `listener` when the person clicks a notification, including one
   * clicked while no window was open, which opened this one.
   */
  subscribeToOpen(listener: (target: SystemNotificationTarget) => void): () => void;
}

export interface WispApi {
  getLaunchAtLoginState(): Promise<BackendResult<LaunchAtLoginState>>;
  setLaunchAtLogin(enabled: boolean): Promise<BackendResult<LaunchAtLoginState>>;
  getPluginSettings(): Promise<BackendResult<PluginSettingsView>>;
  savePluginSettings(request: SavePluginSettingsRequest): Promise<BackendResult<PluginSettingsView>>;
  savePluginDefaults(request: SavePluginDefaultsRequest): Promise<BackendResult<PluginSettingsView>>;
  removePlugin(request: PluginRequest): Promise<BackendResult<PluginSettingsView>>;
  testPluginConnection(request: TestPluginConnectionRequest): Promise<BackendResult<PluginConnectionResult>>;
  startPluginSignIn(request: StartPluginSignInRequest): Promise<BackendResult<PluginSettingsView>>;
  cancelPluginSignIn(request: PluginRequest): Promise<BackendResult<PluginSettingsView>>;
  finishPluginSignIn(request: FinishPluginSignInRequest): Promise<BackendResult<PluginSettingsView>>;
  subscribeToPluginSettings(listener: (view: PluginSettingsView) => void): () => void;
  getWispPluginAccess(request: ConversationRequest): Promise<BackendResult<WispPluginAccessView>>;
  saveWispPluginAccess(request: SaveWispPluginAccessRequest): Promise<BackendResult<WispPluginAccessView>>;
  getMcpSettings(): Promise<BackendResult<McpSettingsView>>;
  saveMcpServer(request: SaveMcpServerRequest): Promise<BackendResult<McpSettingsView>>;
  removeMcpServer(request: McpServerRequest): Promise<BackendResult<McpSettingsView>>;
  testMcpConnection(request: TestMcpConnectionRequest): Promise<BackendResult<McpConnectionResult>>;
  refreshMcpTools(request: McpServerRequest): Promise<BackendResult<McpSettingsView>>;
  startMcpSignIn(request: McpServerRequest): Promise<BackendResult<McpSettingsView>>;
  cancelMcpSignIn(request: McpServerRequest): Promise<BackendResult<McpSettingsView>>;
  finishMcpSignIn(request: FinishMcpSignInRequest): Promise<BackendResult<McpSettingsView>>;
  getWispMcpAccess(request: ConversationRequest): Promise<BackendResult<WispMcpAccessView>>;
  saveWispMcpAccess(request: SaveWispMcpAccessRequest): Promise<BackendResult<WispMcpAccessView>>;
  subscribeToMcpSettings(listener: (view: McpSettingsView) => void): () => void;
  manageContext(request: ContextRequest): Promise<BackendResult<ContextView>>;
  startConversation(request: ConversationRequest): Promise<EmptyResult>;
  sendMessage(request: SendMessageRequest): Promise<EmptyResult>;
  abortConversation(request: ConversationRequest): Promise<BackendResult<AbortConversationView>>;
  applyModel(request: ApplyModelRequest): Promise<EmptyResult>;
  applyFallbackModel(request: ApplyFallbackModelRequest): Promise<EmptyResult>;
  getConversationModel(request: ConversationRequest): Promise<BackendResult<ConversationModelView>>;
  disposeConversation(request: ConversationRequest): Promise<EmptyResult>;
  subscribeToAgentEvents(listener: (event: SequencedConversationAgentEvent) => void): () => void;
  getAiSettings(request?: GetAiSettingsRequest): Promise<BackendResult<AiSettingsView>>;
  saveAiSettings(request: SaveAiSettingsRequest): Promise<BackendResult<AiSettingsView>>;
  saveAuxiliaryModel(request: SaveAuxiliaryModelRequest): Promise<BackendResult<AiSettingsView>>;
  saveProviderKey(request: SaveProviderKeyRequest): Promise<BackendResult<AiSettingsView>>;
  saveFallbackModel(request: SaveFallbackModelRequest): Promise<BackendResult<AiSettingsView>>;
  removeProviderCredential(request: RemoveProviderCredentialRequest): Promise<BackendResult<AiSettingsView>>;
  startProviderSignIn(request: ProviderSignInRequest): Promise<BackendResult<AiSettingsView>>;
  cancelProviderSignIn(request: ProviderSignInRequest): Promise<BackendResult<AiSettingsView>>;
  /** Starts updating the server's `claude`; `claudeCodeUpdate` reports it until it ends. */
  updateClaudeCode(): Promise<BackendResult<AiSettingsView>>;
  finishProviderSignIn(request: FinishProviderSignInRequest): Promise<BackendResult<AiSettingsView>>;
  getConversationState(): Promise<BackendResult<ConversationStateView>>;
  /** Marks a new environment's store as set up; it starts with no Wisps or conversations. */
  initializeConversations(): Promise<BackendResult<ConversationStateView>>;
  createWisp(request: CreateWispRequest): Promise<BackendResult<ConversationStateView>>;
  updateWisp(request: UpdateWispRequest): Promise<BackendResult<ConversationStateView>>;
  deleteWisp(request: DeleteWispRequest): Promise<BackendResult<ConversationStateView>>;
  createConversation(request: CreateConversationRequest): Promise<BackendResult<ConversationStateView>>;
  updateConversation(request: UpdateConversationRequest): Promise<BackendResult<ConversationStateView>>;
  deleteConversation(request: DeleteConversationRequest): Promise<BackendResult<ConversationStateView>>;
  // Single-chat changes return only what changed; structural changes above return the full state.
  appendConversationMessage(request: AppendConversationMessageRequest): Promise<BackendResult<ConversationDelta>>;
  answerConversationPrompt(request: AnswerConversationPromptRequest): Promise<BackendResult<ConversationDelta>>;
  markConversationRead(request: MarkConversationReadRequest): Promise<BackendResult<ConversationDelta>>;
  markConversationUnread(request: MarkConversationUnreadRequest): Promise<BackendResult<ConversationDelta>>;
  /** One page of a transcript, read from the backend store. */
  getConversationMessages(request: MessagePageRequest): Promise<BackendResult<MessagePage>>;
  /** Newest matching messages first. The query must have at least 3 characters. */
  searchMessages(request: SearchMessagesRequest): Promise<BackendResult<ReadonlyArray<MessageSearchHit>>>;
  /** Pushes what changed after the backend persists agent-driven changes (replies, statuses, context notices). */
  subscribeToConversationChanges(listener: (delta: ConversationDelta) => void): () => void;
  /** Pushes the Wisps and conversation summaries after a Wisp was created, changed or deleted, by anyone. */
  subscribeToWisps(listener: (view: WispsView) => void): () => void;
  /** Starts a background task in the Wisp's own conversation, or stops one, or all of them without `taskId`. */
  backgroundTask(
    request: { conversationId: string } & ({ action: "start"; text: string } | { action: "stop"; taskId?: string }),
  ): Promise<EmptyResult>;
  /** Every scheduled message, soonest first. */
  getScheduledMessages(): Promise<BackendResult<ScheduledMessagesView>>;
  /** Schedules a message the backend sends to a Wisp later, even with no app open. */
  scheduleMessage(request: ScheduleMessageRequest): Promise<BackendResult<ScheduledMessagesView>>;
  updateScheduledMessage(request: UpdateScheduledMessageRequest): Promise<BackendResult<ScheduledMessagesView>>;
  cancelScheduledMessage(request: ScheduledMessageRequest): Promise<BackendResult<ScheduledMessagesView>>;
  /** Sends a scheduled message's next occurrence now; a one-off message is then done. */
  sendScheduledMessageNow(request: ScheduledMessageRequest): Promise<BackendResult<ScheduledMessagesView>>;
  /** Pushes every scheduled message after any change, including sends. */
  subscribeToScheduledMessages(listener: (view: ScheduledMessagesView) => void): () => void;
  /** Every job of every Wisp, soonest next run first. */
  getJobs(): Promise<BackendResult<JobsView>>;
  /** A job's recent runs, newest first. */
  getJobRuns(request: JobRequest): Promise<BackendResult<JobRunsView>>;
  pauseJob(request: JobRequest): Promise<BackendResult<JobsView>>;
  /** Resumes from now: occurrences missed while paused do not run. */
  resumeJob(request: JobRequest): Promise<BackendResult<JobsView>>;
  /** Runs a job now without changing its schedule. */
  runJobNow(request: JobRequest): Promise<BackendResult<JobsView>>;
  /** Deletes a job with its runs. */
  deleteJob(request: JobRequest): Promise<BackendResult<JobsView>>;
  /** Whether the job's next runs read the Wisp's memory; they do not by default. */
  setJobMemory(request: SetJobMemoryRequest): Promise<BackendResult<JobsView>>;
  /** Pushes every job after any change, including runs. */
  subscribeToJobs(listener: (view: JobsView) => void): () => void;
  /** Every event trigger of every Wisp, soonest next poll first. */
  getTriggers(): Promise<BackendResult<TriggersView>>;
  /** A trigger's recent event runs, newest first. */
  getTriggerRuns(request: TriggerRequest): Promise<BackendResult<TriggerRunsView>>;
  pauseTrigger(request: TriggerRequest): Promise<BackendResult<TriggersView>>;
  /** Resumes polling from now and clears consecutive failure counts. */
  resumeTrigger(request: TriggerRequest): Promise<BackendResult<TriggersView>>;
  /** Runs a deterministic poll now without waiting for the next scheduled tick. */
  checkTriggerNow(request: TriggerRequest): Promise<BackendResult<TriggersView>>;
  /** Deletes a trigger with its pending events and runs. */
  deleteTrigger(request: TriggerRequest): Promise<BackendResult<TriggersView>>;
  /** Whether the trigger's next runs read the Wisp's memory; they do not by default. */
  setTriggerMemory(request: SetTriggerMemoryRequest): Promise<BackendResult<TriggersView>>;
  /** Gives a webhook a new secret, which stops the old one. Nothing else ever returns it. */
  rotateWebhookSecret(request: TriggerRequest): Promise<BackendResult<WebhookSecret>>;
  /** Turns the webhook receiver on or off, unless the server's configuration decides. */
  setWebhookReceiver(request: SetWebhookReceiverRequest): Promise<BackendResult<TriggersView>>;
  /** Pushes every trigger after any change, including polls and runs. */
  subscribeToTriggers(listener: (view: TriggersView) => void): () => void;
  /** Every message waiting for its Wisp, oldest first. */
  getMessageQueue(): Promise<BackendResult<MessageQueueView>>;
  /**
   * Sends a message: it waits in the queue until the Wisp is free, then joins
   * the transcript right before the reply to it.
   */
  queueMessage(request: QueueMessageRequest): Promise<BackendResult<MessageQueueView>>;
  updateQueuedMessage(request: UpdateQueuedMessageRequest): Promise<BackendResult<MessageQueueView>>;
  cancelQueuedMessage(request: QueuedMessageRequest): Promise<BackendResult<MessageQueueView>>;
  /** Pushes every queued message after any change, including a Wisp taking one. */
  subscribeToMessageQueue(listener: (view: MessageQueueView) => void): () => void;
  getSessionReport(request: ConversationRequest): Promise<BackendResult<WispSessionReport | null>>;
  getUsageReport(request: UsageReportRequest): Promise<BackendResult<UsageReport>>;
  /** A conversation's raw runtime events, recorded only while recording is on. */
  getRuntimeEvents(
    request: import("./runtime-events.js").RuntimeEventLogRequest,
  ): Promise<BackendResult<import("./runtime-events.js").RuntimeEventLogView>>;
  /** Starts or stops recording a conversation's runtime events; stopping keeps what was recorded. */
  setRuntimeEventRecording(
    request: import("./runtime-events.js").RuntimeEventRecordingRequest,
  ): Promise<BackendResult<import("./runtime-events.js").RuntimeEventLogView>>;
  /** Deletes a conversation's recorded runtime events, file included. */
  clearRuntimeEvents(
    request: ConversationRequest,
  ): Promise<BackendResult<import("./runtime-events.js").RuntimeEventLogView>>;
  /** Copies a conversation's runtime events file into its workspace inbox, where its Wisps can read it. */
  saveRuntimeEventsToWorkspace(
    request: ConversationRequest,
  ): Promise<BackendResult<import("./runtime-events.js").SavedRuntimeEvents>>;
  getToolPolicy(): Promise<BackendResult<ToolPolicySettings>>;
  getUserProfile(): Promise<BackendResult<import("./user-profile.js").UserProfile>>;
  saveUserProfile(
    profile: import("./user-profile.js").UserProfile,
  ): Promise<BackendResult<import("./user-profile.js").UserProfile>>;
  /** Tells the server which time zone the person is in, so Wisps know their local time. */
  setUserTimeZone(request: SetUserTimeZoneRequest): Promise<EmptyResult>;
  saveToolPolicy(settings: ToolPolicySettings): Promise<BackendResult<ToolPolicySettings>>;
  resolveToolApproval(request: ResolveToolApprovalRequest): Promise<EmptyResult>;
  /** What this Wisp may do without asking. */
  getWispToolPolicy(request: ConversationRequest): Promise<BackendResult<WispToolPolicyView>>;
  saveWispToolPolicy(request: SaveWispToolPolicyRequest): Promise<BackendResult<WispToolPolicyView>>;
  getUpdateState(): Promise<BackendResult<UpdateState>>;
  checkForUpdates(): Promise<BackendResult<UpdateState>>;
  downloadUpdate(): Promise<BackendResult<UpdateState>>;
  installUpdate(): Promise<EmptyResult>;
  openReleasesPage(): Promise<EmptyResult>;
  subscribeToUpdateState(listener: (state: UpdateState) => void): () => void;
  getWorkspace(request: ConversationRequest): Promise<BackendResult<WorkspaceView>>;
  /** Compatibility no-op; workspaces no longer enforce size quotas. */
  setWorkspaceQuota(request: SetWorkspaceQuotaRequest): Promise<BackendResult<WorkspaceView>>;
  /** Binds a Wisp or circle to an existing directory on the server, or `null` to use its managed workspace. */
  setWorkspaceProjectDirectory(request: SetWorkspaceProjectDirectoryRequest): Promise<BackendResult<WorkspaceView>>;
  /** Shows a native folder picker on this computer and binds the chosen folder to the Wisp or circle. */
  pickWorkspaceProjectDirectory(request: ConversationRequest): Promise<BackendResult<WorkspaceView>>;
  /** Where the Wisp's commands run, and whether the server can run them. */
  getWispExecution(request: ConversationRequest): Promise<BackendResult<WispExecutionView>>;
  saveWispExecution(request: SaveWispExecutionRequest): Promise<BackendResult<WispExecutionView>>;
  /** Workspace room and command support for a Wisp that does not exist yet. */
  getWispSetup(): Promise<BackendResult<WispSetupView>>;
  /** Whether a circle's members may run commands in its workspace. */
  getCircleExecution(request: ConversationRequest): Promise<BackendResult<CircleExecutionView>>;
  saveCircleExecution(request: SaveCircleExecutionRequest): Promise<BackendResult<CircleExecutionView>>;
  /** A Wisp's dedicated WhatsApp bot channel state. */
  getWispWhatsApp(
    request: import("./whatsapp.js").GetWispWhatsAppRequest,
  ): Promise<BackendResult<import("./whatsapp.js").WhatsAppChannelView>>;
  /** Starts QR or 8-digit phone-code pairing for a Wisp's dedicated WhatsApp bot number. */
  startWispWhatsAppPairing(
    request: import("./whatsapp.js").StartWispWhatsAppPairingRequest,
  ): Promise<BackendResult<import("./whatsapp.js").WhatsAppChannelView>>;
  /** Cancels an in-progress WhatsApp pairing attempt. */
  cancelWispWhatsAppPairing(
    request: import("./whatsapp.js").CancelWispWhatsAppPairingRequest,
  ): Promise<BackendResult<import("./whatsapp.js").WhatsAppChannelView>>;
  /** Signs out and removes the Wisp's encrypted WhatsApp session while keeping its allowlist. */
  disconnectWispWhatsApp(
    request: import("./whatsapp.js").DisconnectWispWhatsAppRequest,
  ): Promise<BackendResult<import("./whatsapp.js").WhatsAppChannelView>>;
  /** Saves the fail-closed list of phone numbers allowed to message this Wisp on WhatsApp. */
  saveWispWhatsAppAllowlist(
    request: import("./whatsapp.js").SaveWispWhatsAppAllowlistRequest,
  ): Promise<BackendResult<import("./whatsapp.js").WhatsAppChannelView>>;
  /** Pushes live WhatsApp pairing and connection updates for any Wisp in this environment. */
  subscribeToWhatsAppChannels(listener: (view: import("./whatsapp.js").WhatsAppChannelView) => void): () => void;
  openWorkspaceFolder(request: ConversationRequest): Promise<EmptyResult>;
  /** Opens the Wisp's skills folder, creating it on first use. */
  openSkillsFolder(request: ConversationRequest): Promise<EmptyResult>;
  /**
   * Shows a native file picker, or takes the files dropped on the composer, and puts them in the Wisp's
   * workspace inbox. `options` stay in the page: only a browser sending files itself reports progress and
   * can be cancelled.
   */
  attachWorkspaceFiles(
    request: AttachWorkspaceFilesRequest,
    options?: AttachWorkspaceFilesOptions,
  ): Promise<BackendResult<AttachWorkspaceFilesResult>>;
  /** The files in a Wisp's workspace best matching what follows an `@`, for mentioning them in a message. */
  searchWorkspaceFiles(request: SearchWorkspaceFilesRequest): Promise<BackendResult<WorkspaceFileSearch>>;
  /** The screenshot a browser step in the conversation saved in the Wisp's workspace. */
  getBrowserScreenshot(request: BrowserScreenshotRequest): Promise<BackendResult<BrowserScreenshot>>;
  /** Space used by every workspace and archived conversation on the active connection. */
  getStorageSummary(request: StorageSummaryRequest): Promise<BackendResult<StorageSummary>>;
  /** One page of a workspace folder's entries, largest first. */
  listStorageDirectory(request: StorageDirectoryRequest): Promise<BackendResult<StorageDirectoryPage>>;
  /** Measures what removing the paths would delete, without deleting anything. */
  prepareStorageCleanup(request: StorageCleanupRequest): Promise<BackendResult<StorageCleanupPreview>>;
  /** Permanently deletes previewed paths; refused when they changed since the preview. */
  cleanStorage(request: StorageCleanupConfirmation): Promise<BackendResult<StorageCleanupResult>>;
  /** Permanently deletes archived conversations, including their workspace, sessions and settings. */
  deleteArchivedStorage(request: StorageArchiveDeletionRequest): Promise<BackendResult<StorageArchiveDeletionResult>>;
  /** The Wisp's saved skills, alphabetically; malformed skill files are left out. */
  listSkills(request: ConversationRequest): Promise<BackendResult<ReadonlyArray<SkillView>>>;
  deleteSkill(request: SkillRequest): Promise<BackendResult<ReadonlyArray<SkillView>>>;
  /** Saves a SKILL.md the user picked, without going through the Wisp, and returns the updated list. */
  importSkill(request: ImportSkillRequest): Promise<BackendResult<ReadonlyArray<SkillView>>>;
  /** The built-in templates, then the ones saved on this server by name. */
  listWispTemplates(): Promise<BackendResult<ReadonlyArray<WispTemplateEntry>>>;
  saveWispTemplate(request: SaveWispTemplateRequest): Promise<BackendResult<WispTemplateEntry>>;
  deleteWispTemplate(request: DeleteWispTemplateRequest): Promise<EmptyResult>;
  /**
   * The memory a Wisp sees: the person's entries and its own, in every status.
   * Without a conversation, the person's own: the entries every Wisp shares.
   */
  getMemory(request: import("./memory.js").MemoryRequest): Promise<BackendResult<import("./memory.js").MemoryView>>;
  /** Applies the person's changes in one transaction and returns the memory as it is after them. */
  applyMemory(
    request: import("./memory.js").ApplyMemoryRequest,
  ): Promise<BackendResult<import("./memory.js").MemoryView>>;
  /** One scope's active entries as a Markdown file: USER.md, or the Wisp's MEMORY.md. */
  exportMemory(
    request: import("./memory.js").ExportMemoryRequest,
  ): Promise<BackendResult<import("./memory.js").MemoryExport>>;
  /** Which voice providers have a saved key; keys themselves never leave the backend. */
  getVoiceSettings(): Promise<BackendResult<VoiceSettingsView>>;
  /**
   * Saves a provider key for voice input. Chat models of the same provider use
   * it too, unless they use a subscription sign-in, which the key leaves alone.
   */
  saveVoiceCredential(request: SaveVoiceCredentialRequest): Promise<BackendResult<VoiceSettingsView>>;
  /** Removes the key voice input uses for a provider, never a subscription sign-in. */
  removeVoiceCredential(request: RemoveVoiceCredentialRequest): Promise<BackendResult<VoiceSettingsView>>;
  /** Sends a recording to the chosen speech-to-text provider and returns its text. */
  transcribeAudio(request: TranscribeAudioRequest): Promise<BackendResult<TranscriptionResult>>;
  /** Saves the ElevenLabs key voice calls use; it is kept apart from every other key. */
  saveCallCredential(request: SaveCallCredentialRequest): Promise<BackendResult<VoiceSettingsView>>;
  removeCallCredential(): Promise<BackendResult<VoiceSettingsView>>;
  /** The voices in the ElevenLabs account of the saved call key, by name. */
  listCallVoices(): Promise<BackendResult<CallVoice[]>>;
  /** Chooses the voice calls speak with, or lets the call's language choose it. */
  saveCallVoice(request: SaveCallVoiceRequest): Promise<BackendResult<VoiceSettingsView>>;
  /** Speaks a short sample with a voice, as a call in `language` would. */
  previewCallVoice(request: PreviewCallVoiceRequest): Promise<BackendResult<CallVoicePreview>>;
  /**
   * Calls a Wisp on the active server, ending a call this app already has.
   * Resolves once the call is connecting; what follows arrives on
   * `subscribeToCall`, until an `ended` update.
   */
  startCall(request: StartCallRequest): Promise<BackendResult<Record<string, never>>>;
  /** Microphone audio for the call: 16 kHz 16-bit PCM. */
  sendCallAudio(pcm: Uint8Array): void;
  sendCallMessage(message: CallClientMessage): void;
  endCall(): void;
  subscribeToCall(listener: (update: CallUpdate) => void): () => void;
  getConnections(): Promise<BackendResult<ConnectionsView>>;
  testSshConnection(request: SaveConnectionRequest): Promise<BackendResult<{ message: string }>>;
  saveConnection(request: SaveConnectionRequest): Promise<BackendResult<ConnectionsView>>;
  removeConnection(request: ConnectionRequest): Promise<BackendResult<ConnectionsView>>;
  /** Switches the backend; the renderer reloads its state when the status epoch changes. */
  activateConnection(request: ActivateConnectionRequest): Promise<BackendResult<ConnectionsView>>;
  retryConnection(): Promise<BackendResult<ConnectionsView>>;
  /**
   * When Wisps on this computer cannot open their data because another version
   * of Wisp Bot saved it, sets that data aside and starts them with new data.
   */
  startFresh(): Promise<BackendResult<ConnectionsView>>;
  /**
   * Installs and starts the Wisp server on a machine reached over SSH, then connects to it.
   * Needs Node.js 22.19 or later there; resolves once the server is running.
   */
  installServer(request: ConnectionRequest): Promise<BackendResult<ConnectionsView>>;
  /** Stops a server setup in progress; `installServer` then fails as cancelled. */
  cancelServerInstall(): Promise<BackendResult<ConnectionsView>>;
  /** Stops connecting to the active server; it shows as cancelled until retried. */
  cancelConnection(): Promise<BackendResult<ConnectionsView>>;
  /** Answers the question OpenSSH asks while connecting, shown in `ConnectionsView.sshPrompt`. */
  answerSshPrompt(request: AnswerSshPromptRequest): Promise<BackendResult<ConnectionsView>>;
  /** Connects a saved environment in the background without changing the active connection. */
  connectEnvironment(request: ConnectionRequest): Promise<BackendResult<ConnectionsView>>;
  /** Runs one allowlisted runtime operation against a specific connected environment. */
  invokeConnectionOperation(request: ConnectionOperationRequest): Promise<BackendResult<unknown>>;
  subscribeToConnections(listener: (view: ConnectionsView) => void): () => void;
  /** Pushes runtime events from any connected environment, tagged with its `connectionId`. */
  subscribeToConnectionEvents(listener: (event: ConnectionEventMessage) => void): () => void;
  /** Remote access to Wisps on this computer, with the devices paired with them. Desktop app only. */
  getRemoteAccess(): Promise<BackendResult<RemoteAccessView>>;
  /** Turns remote access on or off, or changes its port or origin; Wisps on this computer restart. */
  saveRemoteAccess(request: SaveRemoteAccessRequest): Promise<BackendResult<RemoteAccessView>>;
  /** A one-time pairing code and link for a new device, while remote access is on. */
  pairRemoteDevice(): Promise<BackendResult<RemoteAccessPairing>>;
  /** Removes a device paired with Wisps on this computer and ends its sessions. */
  revokeRemoteDevice(request: RevokeRemoteDeviceRequest): Promise<BackendResult<RemoteAccessView>>;
  /** Absent in the browser app, which has no native notifications. */
  systemNotifications?: SystemNotificationsApi;
}
