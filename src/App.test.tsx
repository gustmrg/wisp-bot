import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import App from "@/App";
import { MOBILE_LAYOUT_QUERY } from "@/hooks/use-mobile-layout";
import type { ConnectionsView } from "../shared/connections";
import type { AiSettingsView, UpdateState, WispApi } from "../shared/contracts";
import {
  type Chat,
  type ConversationDelta,
  type ConversationStateView,
  chatSummary,
  type Wisp,
} from "../shared/conversations";
import { DEFAULT_WISP_APPEARANCE } from "../shared/wisp-appearance";

/** A Wisp's own conversation; `wispNamed` gives the Wisp itself. */
function wispChat(id: string): Chat {
  return { id, kind: "wisp", wispId: id, notifyOnUpdatesEnabled: true, preview: "Ready", messages: [] };
}

function wispNamed(id: string): Wisp {
  return {
    id,
    name: id.charAt(0).toUpperCase() + id.slice(1),
    role: "Research",
    soul: "Finds relevant information",
    appearance: DEFAULT_WISP_APPEARANCE,
  };
}

const atlas = wispChat("atlas");

const UNCONFIGURED_AI: AiSettingsView = {
  selection: null,
  auxiliary: { imageUnderstanding: { selection: null, unavailable: null } },
  fallback: { selection: null, unavailable: null },
  secureStorageAvailable: true,
  providers: [
    {
      id: "openrouter",
      name: "OpenRouter",
      credentialConfigured: false,
      models: [
        {
          id: "test-model",
          name: "Test Model",
          reasoning: false,
          thinkingLevels: ["off"],
          input: ["text"],
          contextWindow: 10_000,
          maxOutputTokens: 1_000,
        },
      ],
    },
  ],
  catalogError: null,
};

const CONFIGURED_AI: AiSettingsView = {
  ...UNCONFIGURED_AI,
  selection: { providerId: "openrouter", modelId: "test-model" },
  providers: UNCONFIGURED_AI.providers.map((provider) => ({ ...provider, credentialConfigured: true })),
};

function conversationState(initialized: boolean, chats: Record<string, Chat> = {}): ConversationStateView {
  return {
    initialized,
    wisps: Object.fromEntries(
      Object.values(chats).flatMap((chat) => (chat.kind === "wisp" ? [[chat.wispId, wispNamed(chat.wispId)]] : [])),
    ),
    chats,
    statuses: Object.fromEntries(Object.keys(chats).map((id) => [id, "idle"])),
    liveMessages: {},
    agentEventSequence: 0,
    pendingToolApprovals: [],
    recoveredCorruptState: false,
  };
}

const remoteAccessOff = { enabled: false, automatic: false, port: 8787, webAppAvailable: true, devices: [] };
const localConnections: ConnectionsView = {
  activeId: "local",
  profiles: [{ id: "local", kind: "local", name: "This computer", paired: true }],
  status: { profileId: "local", phase: "local", epoch: 1 },
  secureStorageAvailable: true,
};

function createApi(initialState: ConversationStateView): WispApi {
  let state = initialState;
  const current = () => ({ ok: true as const, value: state });

  return {
    getPluginSettings: async () => ({
      ok: true,
      value: { secureStorageAvailable: true, plugins: [], defaultProviders: { search: null, read: null } },
    }),
    savePluginSettings: async () => ({
      ok: true,
      value: { secureStorageAvailable: true, plugins: [], defaultProviders: { search: null, read: null } },
    }),
    savePluginDefaults: async () => ({
      ok: true,
      value: { secureStorageAvailable: true, plugins: [], defaultProviders: { search: null, read: null } },
    }),
    removePlugin: async () => ({
      ok: true,
      value: { secureStorageAvailable: true, plugins: [], defaultProviders: { search: null, read: null } },
    }),
    testPluginConnection: async () => ({ ok: true, value: { message: "Connected" } }),
    startPluginSignIn: async () => ({ ok: false, error: { code: "unsupported", message: "", retryable: false } }),
    cancelPluginSignIn: async () => ({ ok: false, error: { code: "unsupported", message: "", retryable: false } }),
    finishPluginSignIn: async () => ({ ok: false, error: { code: "unsupported", message: "", retryable: false } }),
    subscribeToPluginSettings: () => () => undefined,
    getWispPluginAccess: async ({ conversationId }) => ({
      ok: true,
      value: { conversationId, grants: [], revision: "test-revision", webProviders: { search: null, read: null } },
    }),
    saveWispPluginAccess: async (request) => ({
      ok: true,
      value: { ...request, webProviders: request.webProviders ?? { search: null, read: null } },
    }),
    getMcpSettings: async () => ({ ok: true, value: { secureStorageAvailable: true, servers: [] } }),
    saveMcpServer: async () => ({ ok: true, value: { secureStorageAvailable: true, servers: [] } }),
    removeMcpServer: async () => ({ ok: true, value: { secureStorageAvailable: true, servers: [] } }),
    testMcpConnection: async () => ({ ok: true, value: { message: "Connected" } }),
    refreshMcpTools: async () => ({ ok: true, value: { secureStorageAvailable: true, servers: [] } }),
    startMcpSignIn: async () => ({ ok: true, value: { secureStorageAvailable: true, servers: [] } }),
    finishMcpSignIn: async () => ({ ok: true, value: { secureStorageAvailable: true, servers: [] } }),
    cancelMcpSignIn: async () => ({ ok: true, value: { secureStorageAvailable: true, servers: [] } }),
    getWispMcpAccess: async ({ conversationId }) => ({
      ok: true,
      value: { conversationId, grants: [], revision: "test-revision", webProviders: { search: null, read: null } },
    }),
    saveWispMcpAccess: async (request) => ({ ok: true, value: request }),
    subscribeToMcpSettings: () => () => undefined,
    startConversation: vi.fn(async () => ({ ok: true as const, value: {} })),
    sendMessage: vi.fn(async () => ({ ok: true as const, value: {} })),
    abortConversation: vi.fn(async () => ({ ok: true as const, value: { followUps: [] } })),
    manageContext: async () => ({
      ok: false as const,
      error: { code: "configuration_required" as const, message: "Configure a model", retryable: false },
    }),
    getConversationModel: async () => ({
      ok: true as const,
      value: {
        override: null,
        effective: null,
        applied: null,
        pending: null,
        fallback: "global" as const,
        status: "configuration_required" as const,
      },
    }),
    applyModel: vi.fn(async () => ({ ok: true as const, value: {} })),
    applyFallbackModel: vi.fn(async () => ({ ok: true as const, value: {} })),
    disposeConversation: vi.fn(async () => ({ ok: true as const, value: {} })),
    subscribeToAgentEvents: vi.fn(() => () => undefined),
    getAiSettings: vi.fn(async () => ({ ok: true as const, value: CONFIGURED_AI })),
    saveAiSettings: vi.fn(async () => ({ ok: true as const, value: CONFIGURED_AI })),
    saveAuxiliaryModel: vi.fn(async () => ({ ok: true as const, value: CONFIGURED_AI })),
    saveProviderKey: vi.fn(async () => ({ ok: true as const, value: CONFIGURED_AI })),
    saveFallbackModel: vi.fn(async () => ({ ok: true as const, value: CONFIGURED_AI })),
    removeProviderCredential: vi.fn(async () => ({
      ok: true as const,
      value: {
        selection: null,
        auxiliary: { imageUnderstanding: { selection: null, unavailable: null } },
        fallback: { selection: null, unavailable: null },
        secureStorageAvailable: true,
        providers: [],
        catalogError: null,
      },
    })),
    startProviderSignIn: vi.fn(async () => ({ ok: true as const, value: CONFIGURED_AI })),
    cancelProviderSignIn: vi.fn(async () => ({ ok: true as const, value: CONFIGURED_AI })),
    finishProviderSignIn: vi.fn(async () => ({ ok: true as const, value: CONFIGURED_AI })),
    updateClaudeCode: vi.fn(async () => ({ ok: true as const, value: CONFIGURED_AI })),
    getConversationState: vi.fn(async () => current()),
    initializeConversations: vi.fn(async () => {
      state = conversationState(true, { atlas });
      return current();
    }),
    updateWisp: vi.fn(async () => current()),
    updateConversation: vi.fn(async () => current()),
    dismissMigrationNotice: vi.fn(async () => ({ ok: true as const, value: {} })),
    appendConversationMessage: vi.fn(async ({ conversationId, message }) => {
      const chat = state.chats[conversationId]!;
      const updated = { ...chat, messages: [...chat.messages, message] };
      state = { ...state, chats: { ...state.chats, [conversationId]: updated } };
      return { ok: true as const, value: { chat: chatSummary(updated), added: [message], updated: [] } };
    }),
    answerConversationPrompt: vi.fn(async ({ conversationId }) => ({
      ok: true as const,
      value: { chat: chatSummary(state.chats[conversationId]!), added: [], updated: [] },
    })),
    markConversationRead: vi.fn(async ({ conversationId }) => ({
      ok: true as const,
      value: { chat: chatSummary(state.chats[conversationId]!), added: [], updated: [] },
    })),
    markConversationUnread: vi.fn(async ({ conversationId }) => {
      const updated = { ...state.chats[conversationId]!, unread: true };
      state = { ...state, chats: { ...state.chats, [conversationId]: updated } };
      return { ok: true as const, value: { chat: chatSummary(updated), added: [], updated: [] } };
    }),
    subscribeToConversationChanges: vi.fn(() => () => undefined),
    subscribeToWisps: vi.fn(() => () => undefined),
    getConversationMessages: vi.fn(async ({ conversationId }) => ({
      ok: true as const,
      value: { messages: state.chats[conversationId]?.messages ?? [], olderCursor: null, newerCursor: null },
    })),
    searchMessages: vi.fn(async () => ({ ok: true as const, value: [] })),
    getScheduledMessages: vi.fn(async () => ({ ok: true as const, value: { messages: [] } })),
    backgroundTask: vi.fn(async () => ({ ok: true as const, value: {} })),
    scheduleMessage: vi.fn(async () => ({ ok: true as const, value: { messages: [] } })),
    updateScheduledMessage: vi.fn(async () => ({ ok: true as const, value: { messages: [] } })),
    cancelScheduledMessage: vi.fn(async () => ({ ok: true as const, value: { messages: [] } })),
    sendScheduledMessageNow: vi.fn(async () => ({ ok: true as const, value: { messages: [] } })),
    subscribeToScheduledMessages: vi.fn(() => () => undefined),
    getMessageQueue: vi.fn(async () => ({ ok: true as const, value: { messages: [] } })),
    queueMessage: vi.fn(async () => ({ ok: true as const, value: { messages: [] } })),
    updateQueuedMessage: vi.fn(async () => ({ ok: true as const, value: { messages: [] } })),
    cancelQueuedMessage: vi.fn(async () => ({ ok: true as const, value: { messages: [] } })),
    subscribeToMessageQueue: vi.fn(() => () => undefined),
    getJobs: vi.fn(async () => ({ ok: true as const, value: { jobs: [] } })),
    getJobRuns: vi.fn(async () => ({ ok: true as const, value: { jobId: "job", runs: [] } })),
    pauseJob: vi.fn(async () => ({ ok: true as const, value: { jobs: [] } })),
    resumeJob: vi.fn(async () => ({ ok: true as const, value: { jobs: [] } })),
    runJobNow: vi.fn(async () => ({ ok: true as const, value: { jobs: [] } })),
    deleteJob: vi.fn(async () => ({ ok: true as const, value: { jobs: [] } })),
    setJobMemory: vi.fn(async () => ({ ok: true as const, value: { jobs: [] } })),
    subscribeToJobs: vi.fn(() => () => undefined),
    getTriggers: vi.fn(async () => ({ ok: true as const, value: { triggers: [] } })),
    getTriggerRuns: vi.fn(async () => ({ ok: true as const, value: { triggerId: "trigger", runs: [] } })),
    pauseTrigger: vi.fn(async () => ({ ok: true as const, value: { triggers: [] } })),
    resumeTrigger: vi.fn(async () => ({ ok: true as const, value: { triggers: [] } })),
    checkTriggerNow: vi.fn(async () => ({ ok: true as const, value: { triggers: [] } })),
    deleteTrigger: vi.fn(async () => ({ ok: true as const, value: { triggers: [] } })),
    setTriggerMemory: vi.fn(async () => ({ ok: true as const, value: { triggers: [] } })),
    rotateWebhookSecret: vi.fn(async () => ({ ok: true as const, value: { triggerId: "", secret: "" } })),
    setWebhookReceiver: vi.fn(async () => ({ ok: true as const, value: { triggers: [] } })),
    subscribeToTriggers: vi.fn(() => () => undefined),
    getUsageReport: vi.fn(),
    getRuntimeEvents: vi.fn(),
    setRuntimeEventRecording: vi.fn(),
    clearRuntimeEvents: vi.fn(),
    saveRuntimeEventsToWorkspace: vi.fn(),
    getSessionReport: vi.fn(async () => ({ ok: true as const, value: null })),
    getToolPolicy: vi.fn(async () => ({ ok: true as const, value: { autoReview: true, rules: [] } })),
    getUserProfile: async () => ({
      ok: true as const,
      value: { preferredName: "Ada Lovelace" },
    }),
    saveUserProfile: vi.fn(async (profile) => ({ ok: true as const, value: profile })),
    setUserTimeZone: vi.fn(async () => ({ ok: true as const, value: {} })),
    saveToolPolicy: vi.fn(async (settings) => ({ ok: true as const, value: settings })),
    resolveToolApproval: vi.fn(async () => ({ ok: true as const, value: {} })),
    getLaunchAtLoginState: async () => ({ ok: true, value: { supported: false, enabled: false } }),
    setLaunchAtLogin: async () => ({ ok: true, value: { supported: false, enabled: false } }),
    getUpdateState: vi.fn(async () => ({
      ok: true as const,
      value: { phase: "idle" as const, currentVersion: "0.1.0" },
    })),
    checkForUpdates: vi.fn(async () => ({
      ok: true as const,
      value: { phase: "up-to-date" as const, currentVersion: "0.1.0" },
    })),
    downloadUpdate: vi.fn(async () => ({
      ok: true as const,
      value: { phase: "downloaded" as const, currentVersion: "0.1.0" },
    })),
    installUpdate: vi.fn(async () => ({ ok: true as const, value: {} })),
    openReleasesPage: vi.fn(async () => ({ ok: true as const, value: {} })),
    subscribeToUpdateState: vi.fn(() => () => undefined),
    getWorkspace: vi.fn(async () => ({
      ok: true as const,
      value: { usedBytes: 0, quotaBytes: 1024, maxQuotaBytes: 1024, unlimited: false },
    })),
    getWispToolPolicy: vi.fn(async ({ conversationId }: { conversationId: string }) => ({
      ok: true as const,
      value: {
        conversationId,
        files: {},
        allowEverything: false,
        memoryWithoutAsking: false,
        browserSubmitSites: [],
        defaults: { create_file: "ask" as const, modify_file: "ask" as const },
      },
    })),
    getWispWhatsApp: vi.fn(async ({ conversationId }: { conversationId: string }) => ({
      ok: true as const,
      value: {
        conversationId,
        phase: "disconnected" as const,
        allowedUsers: [],
        secureStorageAvailable: true,
      },
    })),
    startWispWhatsAppPairing: vi.fn(async ({ conversationId }: { conversationId: string }) => ({
      ok: true as const,
      value: {
        conversationId,
        phase: "pairing" as const,
        allowedUsers: [],
        secureStorageAvailable: true,
      },
    })),
    cancelWispWhatsAppPairing: vi.fn(async ({ conversationId }: { conversationId: string }) => ({
      ok: true as const,
      value: {
        conversationId,
        phase: "disconnected" as const,
        allowedUsers: [],
        secureStorageAvailable: true,
      },
    })),
    disconnectWispWhatsApp: vi.fn(async ({ conversationId }: { conversationId: string }) => ({
      ok: true as const,
      value: {
        conversationId,
        phase: "disconnected" as const,
        allowedUsers: [],
        secureStorageAvailable: true,
      },
    })),
    saveWispWhatsAppAllowlist: vi.fn(
      async ({ conversationId, allowedUsers }: { conversationId: string; allowedUsers: ReadonlyArray<string> }) => ({
        ok: true as const,
        value: {
          conversationId,
          phase: "disconnected" as const,
          allowedUsers: [...allowedUsers],
          secureStorageAvailable: true,
        },
      }),
    ),
    subscribeToWhatsAppChannels: vi.fn(() => () => undefined),
    saveWispToolPolicy: vi.fn(async (request: { conversationId: string }) => ({
      ok: true as const,
      value: {
        ...request,
        files: {},
        allowEverything: false,
        memoryWithoutAsking: false,
        browserSubmitSites: [],
        defaults: { create_file: "ask" as const, modify_file: "ask" as const },
      },
    })),
    getWispExecution: vi.fn(async () => ({
      ok: true as const,
      value: {
        mode: "off" as const,
        image: null,
        localNetwork: false,
        browser: false,
        defaultImage: "wisp-sandbox:test",
        gitHubPlugin: false,
        gitLabInstance: null,
        runtime: { available: false as const, message: "none" },
        container: "absent" as const,
      },
    })),
    saveWispExecution: vi.fn(async () => ({
      ok: true as const,
      value: {
        mode: "off" as const,
        image: null,
        localNetwork: false,
        browser: false,
        defaultImage: "wisp-sandbox:test",
        gitHubPlugin: false,
        gitLabInstance: null,
        runtime: { available: false as const, message: "none" },
        container: "absent" as const,
      },
    })),
    setWorkspaceQuota: vi.fn(async () => ({
      ok: true as const,
      value: { usedBytes: 0, quotaBytes: 1024, maxQuotaBytes: 1024, unlimited: true, projects: [] },
    })),
    setWorkspaceProjectDirectory: vi.fn(async () => ({
      ok: true as const,
      value: { usedBytes: 0, quotaBytes: 1024, maxQuotaBytes: 1024, unlimited: true, projects: [] },
    })),
    pickWorkspaceProjectDirectory: vi.fn(async () => ({
      ok: true as const,
      value: { usedBytes: 0, quotaBytes: 1024, maxQuotaBytes: 1024, unlimited: true, projects: [] },
    })),
    addWorkspaceProject: vi.fn(async () => ({
      ok: true as const,
      value: { usedBytes: 0, quotaBytes: 1024, maxQuotaBytes: 1024, unlimited: true, projects: [] },
    })),
    pickWorkspaceProject: vi.fn(async () => ({
      ok: true as const,
      value: { usedBytes: 0, quotaBytes: 1024, maxQuotaBytes: 1024, unlimited: true, projects: [] },
    })),
    removeWorkspaceProject: vi.fn(async () => ({
      ok: true as const,
      value: { usedBytes: 0, quotaBytes: 1024, maxQuotaBytes: 1024, unlimited: true, projects: [] },
    })),
    openWorkspaceProjectFolder: vi.fn(async () => ({ ok: true as const, value: {} })),
    getStorageSummary: vi.fn(async () => ({
      ok: true as const,
      value: { measuredAt: "", workspaces: [], workspaceBytes: 0, archives: [], archiveBytes: 0, partial: false },
    })),
    listStorageDirectory: vi.fn(async () => ({
      ok: true as const,
      value: { path: "", entries: [], nextCursor: null },
    })),
    prepareStorageCleanup: vi.fn(async () => ({
      ok: true as const,
      value: { items: [], totalBytes: 0, fileCount: 0, fingerprint: "", includesInbox: false },
    })),
    cleanStorage: vi.fn(async () => ({ ok: true as const, value: { removed: [], failed: [], removedBytes: 0 } })),
    deleteArchivedStorage: vi.fn(async () => ({ ok: true as const, value: { removed: [], failed: [] } })),
    openWorkspaceFolder: vi.fn(async () => ({ ok: true as const, value: {} })),
    openSkillsFolder: vi.fn(async () => ({ ok: true as const, value: {} })),
    attachWorkspaceFiles: vi.fn(async () => ({
      ok: true as const,
      value: { files: [], workspace: { usedBytes: 0, quotaBytes: 1024, maxQuotaBytes: 1024, unlimited: false } },
    })),
    searchWorkspaceFiles: vi.fn(async () => ({ ok: true as const, value: { paths: [], empty: true } })),
    getBrowserScreenshot: vi.fn(async () => ({
      ok: true as const,
      value: { mimeType: "image/jpeg" as const, data: "" },
    })),
    listSkills: vi.fn(async () => ({ ok: true as const, value: [] })),
    deleteSkill: vi.fn(async () => ({ ok: true as const, value: [] })),
    importSkill: vi.fn(async () => ({ ok: true as const, value: [] })),
    getMemory: vi.fn(async () => ({ ok: true as const, value: { entries: [], usage: [] } })),
    applyMemory: vi.fn(async () => ({ ok: true as const, value: { entries: [], usage: [] } })),
    exportMemory: vi.fn(async () => ({
      ok: true as const,
      value: { fileName: "MEMORY.md", markdown: "# MEMORY.md\n" },
    })),
    getVoiceSettings: vi.fn(async () => ({
      ok: true as const,
      value: { secureStorageAvailable: true, providers: [], calls: { credentialConfigured: false } },
    })),
    saveVoiceCredential: vi.fn(async () => ({
      ok: true as const,
      value: { secureStorageAvailable: true, providers: [], calls: { credentialConfigured: false } },
    })),
    removeVoiceCredential: vi.fn(async () => ({
      ok: true as const,
      value: { secureStorageAvailable: true, providers: [], calls: { credentialConfigured: false } },
    })),
    transcribeAudio: vi.fn(async () => ({ ok: true as const, value: { text: "" } })),
    saveCallCredential: vi.fn(async () => ({
      ok: true as const,
      value: { secureStorageAvailable: true, providers: [], calls: { credentialConfigured: true } },
    })),
    removeCallCredential: vi.fn(async () => ({
      ok: true as const,
      value: { secureStorageAvailable: true, providers: [], calls: { credentialConfigured: false } },
    })),
    listCallVoices: vi.fn(async () => ({ ok: true as const, value: [] })),
    previewCallVoice: vi.fn(async () => ({ ok: true as const, value: { audio: new Uint8Array() } })),
    saveCallVoice: vi.fn(async () => ({
      ok: true as const,
      value: { secureStorageAvailable: true, providers: [], calls: { credentialConfigured: true } },
    })),
    startCall: vi.fn(async () => ({ ok: true as const, value: {} })),
    sendCallAudio: vi.fn(),
    sendCallMessage: vi.fn(),
    endCall: vi.fn(),
    subscribeToCall: vi.fn(() => () => undefined),
    getConnections: async () => ({ ok: true as const, value: localConnections }),
    testSshConnection: async () => ({ ok: true as const, value: { message: "SSH connection successful." } }),
    saveConnection: async () => ({ ok: true as const, value: localConnections }),
    removeConnection: async () => ({ ok: true as const, value: localConnections }),
    activateConnection: async () => ({ ok: true as const, value: localConnections }),
    retryConnection: async () => ({ ok: true as const, value: localConnections }),
    startFresh: async () => ({ ok: true as const, value: localConnections }),
    installServer: async () => ({ ok: true as const, value: localConnections }),
    cancelServerInstall: async () => ({ ok: true as const, value: localConnections }),
    cancelConnection: async () => ({ ok: true as const, value: localConnections }),
    answerSshPrompt: async () => ({ ok: true as const, value: localConnections }),
    connectEnvironment: async () => ({ ok: true as const, value: localConnections }),
    invokeConnectionOperation: async () => ({ ok: true as const, value: {} }),
    subscribeToConnections: () => () => undefined,
    subscribeToConnectionEvents: () => () => undefined,
    getRemoteAccess: async () => ({ ok: true as const, value: remoteAccessOff }),
    saveRemoteAccess: async () => ({ ok: true as const, value: remoteAccessOff }),
    pairRemoteDevice: async () => ({
      ok: true as const,
      value: { code: "ABCDE-FGHJK", expiresAt: "2026-10-14T12:00:00.000Z", link: "https://a.ts.net/#pair=ABCDE-FGHJK" },
    }),
    revokeRemoteDevice: async () => ({ ok: true as const, value: remoteAccessOff }),
  };
}

function exposeApi(api: WispApi): void {
  Object.defineProperty(window, "wisp", { configurable: true, value: api });
}

describe("App", () => {
  it("initializes an empty backend and opens the Wisp conversation", async () => {
    const api = createApi(conversationState(false));
    exposeApi(api);

    render(<App />);

    expect(await screen.findByRole("combobox", { name: "Message Atlas" })).toBeVisible();
    expect(api.initializeConversations).toHaveBeenCalledWith();
  });

  it("keeps the opening splash until the Wisp has loaded", async () => {
    const api = createApi(conversationState(true, { atlas }));
    let finishLoading: () => void = () => undefined;
    const loaded = new Promise<void>((resolve) => {
      finishLoading = resolve;
    });
    const getConversationState = api.getConversationState;
    api.getConversationState = vi.fn(async () => {
      await loaded;
      return getConversationState();
    });
    exposeApi(api);

    render(<App />);

    expect(screen.getByRole("status", { name: "Opening Wisp" })).toBeInTheDocument();
    await waitFor(() => expect(api.getConversationState).toHaveBeenCalled());
    expect(screen.getByRole("status", { name: "Opening Wisp" })).toBeInTheDocument();
    expect(screen.queryByText("Loading Wisp…")).not.toBeInTheDocument();

    finishLoading();
    await waitFor(() => expect(screen.queryByRole("status", { name: "Opening Wisp" })).not.toBeInTheDocument());
    expect(screen.getByRole("combobox", { name: "Message Atlas" })).toBeInTheDocument();
  });

  it("shows why the backend could not set up a new store", async () => {
    const api = createApi(conversationState(false));
    vi.mocked(api.initializeConversations).mockResolvedValueOnce({
      ok: false,
      error: { code: "internal_error", message: "Could not save conversations.", retryable: true },
    });
    exposeApi(api);

    render(<App />);

    expect(await screen.findByText("Could not save conversations.")).toBeVisible();
  });

  it("tells the backend which time zone the person is in", async () => {
    const api = createApi(conversationState(true, { atlas }));
    exposeApi(api);
    render(<App />);
    await waitFor(() =>
      expect(api.setUserTimeZone).toHaveBeenCalledWith({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
    );
  });

  it("sends a message through the backend's message queue", async () => {
    const user = userEvent.setup();
    const api = createApi(conversationState(true, { atlas }));
    exposeApi(api);

    render(<App />);

    const composer = await screen.findByRole("combobox", { name: "Message Atlas" });
    await user.type(composer, "Prepare the launch brief");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => {
      expect(api.queueMessage).toHaveBeenCalledWith({ conversationId: "atlas", text: "Prepare the launch brief" });
    });
    expect(api.appendConversationMessage).not.toHaveBeenCalled();
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("marks a reply read when it arrives in the chat on screen, and not while the page is hidden", async () => {
    const api = createApi(conversationState(true, { atlas }));
    let emit: (delta: ConversationDelta) => void = () => undefined;
    api.subscribeToConversationChanges = vi.fn((listener) => {
      emit = listener;
      return () => undefined;
    });
    exposeApi(api);
    render(<App />);
    await screen.findByRole("combobox", { name: "Message Atlas" });
    const reply = { id: "reply-1", type: "incoming" as const, text: "Done", status: "complete" as const };
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      emit({ chat: chatSummary({ ...atlas, unread: true }), added: [reply], updated: [] });
    });
    expect(api.markConversationRead).not.toHaveBeenCalled();

    visibility.mockReturnValue("visible");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await waitFor(() => expect(api.markConversationRead).toHaveBeenCalledWith({ conversationId: "atlas" }));
    visibility.mockRestore();
  });

  it("in the desktop app, marks a reply read only while the window has focus", async () => {
    const api = createApi(conversationState(true, { atlas }));
    let emit: (delta: ConversationDelta) => void = () => undefined;
    api.subscribeToConversationChanges = vi.fn((listener) => {
      emit = listener;
      return () => undefined;
    });
    api.systemNotifications = {
      configure: vi.fn(async () => ({ ok: true as const, value: {} })),
      setFocus: vi.fn(async () => ({ ok: true as const, value: {} })),
      test: vi.fn(async () => ({ ok: true as const, value: {} })),
      subscribeToOpen: vi.fn(() => () => undefined),
    };
    exposeApi(api);
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    render(<App />);
    await screen.findByRole("combobox", { name: "Message Atlas" });
    const reply = { id: "reply-1", type: "incoming" as const, text: "Done", status: "complete" as const };
    act(() => emit({ chat: chatSummary({ ...atlas, unread: true }), added: [reply], updated: [] }));
    expect(api.markConversationRead).not.toHaveBeenCalled();

    focus.mockReturnValue(true);
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(api.markConversationRead).toHaveBeenCalledWith({ conversationId: "atlas" }));
    focus.mockRestore();
  });

  it("opens a message search result at that message", async () => {
    const user = userEvent.setup();
    const api = createApi(
      conversationState(true, {
        atlas: { ...atlas, messages: [{ id: "m1", type: "incoming", text: "The launch checklist is ready." }] },
      }),
    );
    vi.mocked(api.searchMessages).mockResolvedValue({
      ok: true,
      value: [{ conversationId: "atlas", messageId: "m1", snippet: "The launch checklist is ready." }],
    });
    exposeApi(api);
    render(<App />);
    // The transcript comes from a page, not from the conversation state.
    expect(await screen.findByText("The launch checklist is ready.")).toBeVisible();
    expect(api.getConversationMessages).toHaveBeenCalledWith({ conversationId: "atlas", page: "latest" });

    await user.keyboard("{Control>}k{/Control}");
    await user.type(await screen.findByRole("textbox", { name: "Search messages" }), "launch");
    await user.click(await within(screen.getByRole("dialog")).findByRole("button", { name: /launch checklist/ }));

    await waitFor(() =>
      expect(api.getConversationMessages).toHaveBeenLastCalledWith({
        conversationId: "atlas",
        page: "around",
        messageId: "m1",
      }),
    );
    await waitFor(() =>
      expect(screen.getByText("The launch checklist is ready.").closest("[data-message-id]")).toHaveAttribute(
        "data-highlighted",
        "true",
      ),
    );
  });

  it("keeps Wisp settings and App settings as separate controls", async () => {
    const user = userEvent.setup();
    exposeApi(createApi(conversationState(true, { atlas })));
    render(<App />);
    await screen.findByRole("combobox", { name: "Message Atlas" });
    await user.click(screen.getByRole("button", { name: "Open Wisp settings" }));
    await act(() => vi.dynamicImportSettled());
    const panel = screen.getByRole("complementary", { name: "Atlas settings" });
    expect(within(panel).getByRole("heading", { name: "Wisp settings" })).toBeVisible();
    const name = within(panel).getByRole("textbox", { name: "Name" });
    expect(name).toHaveValue("Atlas");

    await user.click(screen.getByRole("button", { name: "Open app settings" }));
    await act(() => vi.dynamicImportSettled());
    expect(screen.getByRole("navigation", { name: "Settings sections" })).toBeVisible();
  });

  it("points to the releases page when an update cannot auto-install", async () => {
    const user = userEvent.setup();
    const api = createApi(conversationState(true, { atlas }));
    vi.mocked(api.getUpdateState).mockResolvedValue({
      ok: true as const,
      value: {
        phase: "manual-download" as const,
        currentVersion: "0.1.0",
        availableVersion: "1.1.0",
        message: "This build cannot install updates automatically. Please update it manually.",
      },
    });
    exposeApi(api);
    render(<App />);
    await screen.findByRole("combobox", { name: "Message Atlas" });
    await user.click(screen.getByRole("button", { name: "Open app settings" }));
    await act(() => vi.dynamicImportSettled());
    await user.click(
      within(screen.getByRole("navigation", { name: "Settings sections" })).getByRole("button", {
        name: "About",
      }),
    );
    expect(screen.getByText(/can't install updates automatically/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Open the releases page to download the update" }));
    expect(api.openReleasesPage).toHaveBeenCalledOnce();
  });

  it("announces a completed update and the restart while one installs", async () => {
    const user = userEvent.setup();
    const api = createApi(conversationState(true, { atlas }));
    vi.mocked(api.getUpdateState).mockResolvedValue({
      ok: true as const,
      value: { phase: "idle" as const, currentVersion: "1.1.0", updatedFrom: "1.0.0" },
    });
    let push: (state: UpdateState) => void = () => undefined;
    vi.mocked(api.subscribeToUpdateState).mockImplementation((listener) => {
      push = listener;
      return () => undefined;
    });
    exposeApi(api);
    render(<App />);
    expect(await screen.findByText("Wisp Bot updated to 1.1.0")).toBeVisible();
    expect(screen.getByText("Previously 1.0.0.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "See what's new" }));
    expect(api.openReleasesPage).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Wisp Bot updated to 1.1.0")).not.toBeInTheDocument();

    act(() => push({ phase: "installing", currentVersion: "1.1.0", availableVersion: "1.2.0" }));
    expect(screen.getByText("Installing version 1.2.0…")).toBeVisible();
    expect(screen.getByText("Wisp Bot will close and reopen on its own.")).toBeVisible();
  });
});

function setMobileViewport() {
  let mobile = true;
  const listeners = new Set<() => void>();
  const original = window.matchMedia;
  vi.spyOn(window, "matchMedia").mockImplementation((query) =>
    query === MOBILE_LAYOUT_QUERY
      ? ({
          get matches() {
            return mobile;
          },
          media: query,
          onchange: null,
          addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) =>
            listeners.add(listener as () => void),
          removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) =>
            listeners.delete(listener as () => void),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: () => true,
        } as MediaQueryList)
      : original(query),
  );
  return (nextMobile: boolean) =>
    act(() => {
      mobile = nextMobile;
      for (const listener of listeners) listener();
    });
}

describe("Mobile workspace", () => {
  it("opens directly on the conversation and navigates between chat, profile, and details", async () => {
    const resize = setMobileViewport();
    const user = userEvent.setup();
    exposeApi(createApi(conversationState(true, { atlas })));
    render(<App />);
    const composer = await screen.findByRole("combobox", { name: "Message Atlas" });
    expect(composer).toBeVisible();
    await user.type(composer, "Keep this draft");
    await user.click(screen.getByRole("button", { name: "Open Wisp settings" }));
    expect(await screen.findByRole("region", { name: "Atlas" })).toBeVisible();
    expect(screen.queryByRole("combobox", { name: "Message Atlas" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(await screen.findByRole("complementary", { name: "Atlas settings" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Back to profile" }));
    expect(screen.getByRole("region", { name: "Atlas" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Back to conversation" }));
    expect(composer).toHaveValue("Keep this draft");
    resize(false);
    expect(composer).toBeVisible();
    expect(composer).toHaveValue("Keep this draft");
    resize(true);
    expect(composer).toBeVisible();
  });

  it("navigates app settings sections on mobile", async () => {
    setMobileViewport();
    const user = userEvent.setup();
    const api = createApi(conversationState(true, { atlas }));
    exposeApi(api);
    render(<App />);
    await screen.findByRole("combobox", { name: "Message Atlas" });
    await user.click(screen.getByRole("button", { name: "Open app settings" }));
    await user.click(await screen.findByRole("button", { name: "General" }));
    expect(screen.getByRole("combobox", { name: "Theme" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Back to settings" }));
    expect(screen.getByRole("navigation", { name: "Settings sections" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Chat" }));
    expect(screen.getByRole("combobox", { name: "Message Atlas" })).toBeVisible();
  });
});

it("opens provider setup from an unconfigured Wisp and preserves its first draft", async () => {
  const user = userEvent.setup();
  const state = conversationState(true, { atlas });
  state.statuses.atlas = "configuration_required";
  const api = createApi(state);
  exposeApi(api);
  render(<App />);
  const composer = await screen.findByRole("combobox", { name: "Message Atlas" });
  await user.type(composer, "My first task{enter}");
  expect(api.sendMessage).not.toHaveBeenCalled();
  expect(api.appendConversationMessage).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Configure AI model" }));
  expect(await screen.findByRole("heading", { name: "AI Model" })).toBeVisible();
  await user.keyboard("{Escape}");
  expect(composer).toHaveValue("My first task");
  expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
});

describe("Onboarding", () => {
  it("asks for a name and a working model before opening the workspace", async () => {
    const user = userEvent.setup();
    const api = createApi(conversationState(false));
    api.getUserProfile = async () => ({
      ok: true,
      value: { preferredName: "" },
    });
    vi.mocked(api.getAiSettings).mockResolvedValue({ ok: true, value: UNCONFIGURED_AI });
    exposeApi(api);
    render(<App />);

    expect(await screen.findByRole("heading", { name: "Welcome to Wisp" })).toBeVisible();
    expect(screen.getByText("Step 1 of 3")).toBeVisible();
    const continueButton = screen.getByRole("button", { name: "Continue" });
    expect(continueButton).toBeDisabled();
    await user.type(screen.getByRole("textbox", { name: "What should Wisp call you?" }), "Ada");
    await user.click(continueButton);
    expect(api.saveUserProfile).toHaveBeenCalledWith({ preferredName: "Ada" });

    expect(await screen.findByRole("heading", { name: "Choose an AI model" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    await user.type(await screen.findByLabelText("API key"), "test-key");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(api.saveAiSettings).toHaveBeenCalledWith({
      selection: { providerId: "openrouter", modelId: "test-model" },
      apiKey: "test-key",
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Continue" }));

    expect(await screen.findByRole("heading", { name: "You’re all set, Ada" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Get started" }));
    expect(await screen.findByRole("combobox", { name: "Message Atlas" })).toBeVisible();
    expect(api.initializeConversations).toHaveBeenCalledOnce();
  });

  it("only asks for what is missing", async () => {
    const user = userEvent.setup();
    const api = createApi(conversationState(false));
    api.getUserProfile = async () => ({
      ok: true,
      value: { preferredName: "" },
    });
    exposeApi(api);
    render(<App />);

    expect(await screen.findByText("Step 1 of 2")).toBeVisible();
    await user.type(screen.getByRole("textbox", { name: "What should Wisp call you?" }), "Ada");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("heading", { name: "You’re all set, Ada" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Choose an AI model" })).not.toBeInTheDocument();
  });

  it("asks for the model again when the default provider has no API key", async () => {
    const api = createApi(conversationState(false));
    vi.mocked(api.getAiSettings).mockResolvedValue({
      ok: true,
      value: { ...CONFIGURED_AI, providers: UNCONFIGURED_AI.providers },
    });
    exposeApi(api);
    render(<App />);

    expect(await screen.findByRole("heading", { name: "Choose an AI model" })).toBeVisible();
  });

  it("offers a retry when the model settings cannot be loaded", async () => {
    const user = userEvent.setup();
    const api = createApi(conversationState(false));
    vi.mocked(api.getAiSettings).mockResolvedValueOnce({
      ok: false,
      error: { code: "internal_error", message: "Settings are unreadable.", retryable: true },
    });
    exposeApi(api);
    render(<App />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Settings are unreadable.");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("combobox", { name: "Message Atlas" })).toBeVisible();
  });
});
