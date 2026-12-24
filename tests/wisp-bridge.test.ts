import { describe, expect, it } from "vitest";

import type { RemoteAccessView } from "../shared/remote-access";
import type { ConnectionsView } from "../shared/connections.js";
import type { WispApi } from "../shared/contracts.js";
import { isWispBridgeAvailable } from "../src/lib/wisp-bridge.js";

const remoteAccess: RemoteAccessView = {
  enabled: false,
  automatic: false,
  port: 8787,
  webAppAvailable: true,
  devices: [],
};
const connections: ConnectionsView = {
  activeId: "local",
  profiles: [{ id: "local", kind: "local", name: "This computer", paired: true }],
  status: { profileId: "local", phase: "local", epoch: 1 },
  secureStorageAvailable: true,
};

function completeBridge(): WispApi {
  return {
    getLaunchAtLoginState: async () => ({ ok: true, value: { supported: false, enabled: false } }),
    setLaunchAtLogin: async () => ({ ok: true, value: { supported: false, enabled: false } }),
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
    startConversation: async () => ({ ok: true, value: {} }),
    sendMessage: async () => ({ ok: true, value: {} }),
    abortConversation: async () => ({ ok: true, value: {} }),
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
    applyModel: async () => ({ ok: true, value: {} }),
    applyFallbackModel: async () => ({ ok: true, value: {} }),
    disposeConversation: async () => ({ ok: true, value: {} }),
    subscribeToAgentEvents: () => () => undefined,
    getAiSettings: async () => {
      throw new Error("not called");
    },
    saveAiSettings: async () => {
      throw new Error("not called");
    },
    saveAuxiliaryModel: async () => {
      throw new Error("not called");
    },
    saveProviderKey: async () => {
      throw new Error("not called");
    },
    saveFallbackModel: async () => {
      throw new Error("not called");
    },
    removeProviderCredential: async () => {
      throw new Error("not called");
    },
    startProviderSignIn: async () => {
      throw new Error("not called");
    },
    cancelProviderSignIn: async () => {
      throw new Error("not called");
    },
    finishProviderSignIn: async () => {
      throw new Error("not called");
    },
    updateClaudeCode: async () => {
      throw new Error("not called");
    },
    getConversationState: async () => {
      throw new Error("not called");
    },
    initializeConversations: async () => {
      throw new Error("not called");
    },
    createWisp: async () => {
      throw new Error("not called");
    },
    updateWisp: async () => {
      throw new Error("not called");
    },
    deleteWisp: async () => {
      throw new Error("not called");
    },
    createConversation: async () => {
      throw new Error("not called");
    },
    updateConversation: async () => {
      throw new Error("not called");
    },
    deleteConversation: async () => {
      throw new Error("not called");
    },
    appendConversationMessage: async () => {
      throw new Error("not called");
    },
    answerConversationPrompt: async () => {
      throw new Error("not called");
    },
    markConversationRead: async () => {
      throw new Error("not called");
    },
    markConversationUnread: async () => {
      throw new Error("not called");
    },
    subscribeToConversationChanges: () => () => undefined,
    subscribeToWisps: () => () => undefined,
    getConversationMessages: async () => ({ ok: true, value: { messages: [], olderCursor: null, newerCursor: null } }),
    searchMessages: async () => ({ ok: true, value: [] }),
    backgroundTask: async () => ({ ok: true, value: {} }),
    getScheduledMessages: async () => ({ ok: true, value: { messages: [] } }),
    scheduleMessage: async () => ({ ok: true, value: { messages: [] } }),
    updateScheduledMessage: async () => ({ ok: true, value: { messages: [] } }),
    cancelScheduledMessage: async () => ({ ok: true, value: { messages: [] } }),
    sendScheduledMessageNow: async () => ({ ok: true, value: { messages: [] } }),
    subscribeToScheduledMessages: () => () => undefined,
    getMessageQueue: async () => ({ ok: true, value: { messages: [] } }),
    queueMessage: async () => ({ ok: true, value: { messages: [] } }),
    updateQueuedMessage: async () => ({ ok: true, value: { messages: [] } }),
    cancelQueuedMessage: async () => ({ ok: true, value: { messages: [] } }),
    subscribeToMessageQueue: () => () => undefined,
    getJobs: async () => ({ ok: true, value: { jobs: [] } }),
    getJobRuns: async () => ({ ok: true, value: { jobId: "job", runs: [] } }),
    pauseJob: async () => ({ ok: true, value: { jobs: [] } }),
    resumeJob: async () => ({ ok: true, value: { jobs: [] } }),
    runJobNow: async () => ({ ok: true, value: { jobs: [] } }),
    deleteJob: async () => ({ ok: true, value: { jobs: [] } }),
    setJobMemory: async () => ({ ok: true, value: { jobs: [] } }),
    subscribeToJobs: () => () => undefined,
    getTriggers: async () => ({ ok: true, value: { triggers: [] } }),
    getTriggerRuns: async () => ({ ok: true, value: { triggerId: "trigger", runs: [] } }),
    pauseTrigger: async () => ({ ok: true, value: { triggers: [] } }),
    resumeTrigger: async () => ({ ok: true, value: { triggers: [] } }),
    checkTriggerNow: async () => ({ ok: true, value: { triggers: [] } }),
    deleteTrigger: async () => ({ ok: true, value: { triggers: [] } }),
    setTriggerMemory: async () => ({ ok: true, value: { triggers: [] } }),
    rotateWebhookSecret: async () => ({ ok: true, value: { triggerId: "", secret: "" } }),
    setWebhookReceiver: async () => ({ ok: true, value: { triggers: [] } }),
    subscribeToTriggers: () => () => undefined,
    getUsageReport: async () => {
      throw new Error("Not implemented in test");
    },
    getSessionReport: async () => {
      throw new Error("not called");
    },
    getRuntimeEvents: async () => {
      throw new Error("not called");
    },
    setRuntimeEventRecording: async () => {
      throw new Error("not called");
    },
    clearRuntimeEvents: async () => {
      throw new Error("not called");
    },
    saveRuntimeEventsToWorkspace: async () => {
      throw new Error("not called");
    },
    getToolPolicy: async () => {
      throw new Error("not called");
    },
    getUserProfile: async () => ({
      ok: true as const,
      value: { preferredName: "" },
    }),
    saveUserProfile: async (profile) => ({ ok: true as const, value: profile }),
    setUserTimeZone: async () => ({ ok: true as const, value: {} }),
    saveToolPolicy: async () => {
      throw new Error("not called");
    },
    resolveToolApproval: async () => ({ ok: true, value: {} }),
    getWispToolPolicy: async () => ({
      ok: true,
      value: {
        conversationId: "one",
        files: {},
        allowEverything: false,
        defaults: { create_file: "ask", modify_file: "ask" },
      },
    }),
    saveWispToolPolicy: async () => ({
      ok: true,
      value: {
        conversationId: "one",
        files: {},
        allowEverything: false,
        defaults: { create_file: "ask", modify_file: "ask" },
      },
    }),
    getUpdateState: async () => ({ ok: true, value: { phase: "idle", currentVersion: "0.1.0" } }),
    checkForUpdates: async () => ({ ok: true, value: { phase: "up-to-date", currentVersion: "0.1.0" } }),
    downloadUpdate: async () => ({ ok: true, value: { phase: "downloaded", currentVersion: "0.1.0" } }),
    installUpdate: async () => ({ ok: true, value: {} }),
    openReleasesPage: async () => ({ ok: true, value: {} }),
    subscribeToUpdateState: () => () => undefined,
    getWorkspace: async () => ({ ok: true, value: { usedBytes: 0, quotaBytes: 1024, maxQuotaBytes: 1024 } }),
    getWispExecution: async () => ({
      ok: true,
      value: {
        mode: "off",
        image: null,
        localNetwork: false,
        defaultImage: "wisp-sandbox:test",
        gitHubPlugin: false,
        gitLabInstance: null,
        runtime: { available: false, message: "none" },
        container: "absent",
      },
    }),
    getWispWhatsApp: async () => ({
      ok: true,
      value: { conversationId: "one", phase: "disconnected", allowedUsers: [], secureStorageAvailable: true },
    }),
    startWispWhatsAppPairing: async () => ({
      ok: true,
      value: { conversationId: "one", phase: "pairing", allowedUsers: [], secureStorageAvailable: true },
    }),
    cancelWispWhatsAppPairing: async () => ({
      ok: true,
      value: { conversationId: "one", phase: "disconnected", allowedUsers: [], secureStorageAvailable: true },
    }),
    disconnectWispWhatsApp: async () => ({
      ok: true,
      value: { conversationId: "one", phase: "disconnected", allowedUsers: [], secureStorageAvailable: true },
    }),
    saveWispWhatsAppAllowlist: async () => ({
      ok: true,
      value: { conversationId: "one", phase: "disconnected", allowedUsers: [], secureStorageAvailable: true },
    }),
    subscribeToWhatsAppChannels: () => () => undefined,
    saveWispExecution: async () => ({
      ok: true,
      value: {
        mode: "off",
        image: null,
        localNetwork: false,
        defaultImage: "wisp-sandbox:test",
        gitHubPlugin: false,
        gitLabInstance: null,
        runtime: { available: false, message: "none" },
        container: "absent",
      },
    }),
    setWorkspaceQuota: async () => ({
      ok: true,
      value: { usedBytes: 0, quotaBytes: 1024, maxQuotaBytes: 1024, unlimited: true, projectDirectory: null },
    }),
    setWorkspaceProjectDirectory: async () => ({
      ok: true,
      value: { usedBytes: 0, quotaBytes: 1024, maxQuotaBytes: 1024, unlimited: true, projectDirectory: null },
    }),
    pickWorkspaceProjectDirectory: async () => ({
      ok: true,
      value: { usedBytes: 0, quotaBytes: 1024, maxQuotaBytes: 1024, unlimited: true, projectDirectory: null },
    }),
    getCircleExecution: async () => ({
      ok: true,
      value: { commands: false, memberIdsWithCommands: [], runtime: { available: false, message: "None" } },
    }),
    saveCircleExecution: async () => ({
      ok: true,
      value: { commands: false, memberIdsWithCommands: [], runtime: { available: false, message: "None" } },
    }),
    getWispSetup: async () => ({
      ok: true,
      value: { maxQuotaBytes: 1024, runtime: { available: false, message: "none" } },
    }),
    getStorageSummary: async () => ({
      ok: true,
      value: { measuredAt: "", workspaces: [], workspaceBytes: 0, archives: [], archiveBytes: 0, partial: false },
    }),
    listStorageDirectory: async () => ({ ok: true, value: { path: "", entries: [], nextCursor: null } }),
    prepareStorageCleanup: async () => ({
      ok: true,
      value: { items: [], totalBytes: 0, fileCount: 0, fingerprint: "", includesInbox: false },
    }),
    cleanStorage: async () => ({ ok: true, value: { removed: [], failed: [], removedBytes: 0 } }),
    deleteArchivedStorage: async () => ({ ok: true, value: { removed: [], failed: [] } }),
    openWorkspaceFolder: async () => ({ ok: true, value: {} }),
    openSkillsFolder: async () => ({ ok: true, value: {} }),
    attachWorkspaceFiles: async () => ({
      ok: true,
      value: { files: [], workspace: { usedBytes: 0, quotaBytes: 1024, maxQuotaBytes: 1024 } },
    }),
    searchWorkspaceFiles: async () => ({ ok: true, value: { paths: [], empty: true } }),
    getBrowserScreenshot: async () => ({ ok: true, value: { mimeType: "image/jpeg", data: "" } }),
    listSkills: async () => ({ ok: true, value: [] }),
    deleteSkill: async () => ({ ok: true, value: [] }),
    importSkill: async () => ({ ok: true, value: [] }),
    listWispTemplates: async () => ({ ok: true, value: [] }),
    saveWispTemplate: async () => ({ ok: false, error: { code: "invalid_request", message: "x", retryable: false } }),
    deleteWispTemplate: async () => ({ ok: true, value: {} }),
    getMemory: async () => ({ ok: true, value: { entries: [], usage: [] } }),
    applyMemory: async () => ({ ok: true, value: { entries: [], usage: [] } }),
    exportMemory: async () => ({ ok: true, value: { fileName: "MEMORY.md", markdown: "# MEMORY.md\n" } }),
    getVoiceSettings: async () => ({
      ok: true,
      value: { secureStorageAvailable: true, providers: [], calls: { credentialConfigured: false } },
    }),
    saveVoiceCredential: async () => ({
      ok: true,
      value: { secureStorageAvailable: true, providers: [], calls: { credentialConfigured: false } },
    }),
    removeVoiceCredential: async () => ({
      ok: true,
      value: { secureStorageAvailable: true, providers: [], calls: { credentialConfigured: false } },
    }),
    transcribeAudio: async () => ({ ok: true, value: { text: "" } }),
    saveCallCredential: async () => ({
      ok: true,
      value: { secureStorageAvailable: true, providers: [], calls: { credentialConfigured: true } },
    }),
    removeCallCredential: async () => ({
      ok: true,
      value: { secureStorageAvailable: true, providers: [], calls: { credentialConfigured: false } },
    }),
    listCallVoices: async () => ({ ok: true, value: [] }),
    previewCallVoice: async () => ({ ok: true, value: { audio: new Uint8Array() } }),
    saveCallVoice: async () => ({
      ok: true,
      value: { secureStorageAvailable: true, providers: [], calls: { credentialConfigured: true } },
    }),
    startCall: async () => ({ ok: true, value: {} }),
    sendCallAudio: () => undefined,
    sendCallMessage: () => undefined,
    endCall: () => undefined,
    subscribeToCall: () => () => undefined,
    getConnections: async () => ({ ok: true, value: connections }),
    testSshConnection: async () => ({ ok: true as const, value: { message: "SSH connection successful." } }),
    saveConnection: async () => ({ ok: true, value: connections }),
    removeConnection: async () => ({ ok: true, value: connections }),
    activateConnection: async () => ({ ok: true, value: connections }),
    retryConnection: async () => ({ ok: true, value: connections }),
    startFresh: async () => ({ ok: true, value: connections }),
    installServer: async () => ({ ok: true, value: connections }),
    cancelServerInstall: async () => ({ ok: true, value: connections }),
    cancelConnection: async () => ({ ok: true, value: connections }),
    answerSshPrompt: async () => ({ ok: true, value: connections }),
    connectEnvironment: async () => ({ ok: true, value: connections }),
    invokeConnectionOperation: async () => ({ ok: true, value: {} }),
    subscribeToConnections: () => () => undefined,
    subscribeToConnectionEvents: () => () => undefined,
    getRemoteAccess: async () => ({ ok: true, value: remoteAccess }),
    saveRemoteAccess: async () => ({ ok: true, value: remoteAccess }),
    pairRemoteDevice: async () => ({
      ok: true,
      value: { code: "ABCDE-FGHJK", expiresAt: "2026-10-14T12:00:00.000Z", link: "https://a.ts.net/#pair=ABCDE-FGHJK" },
    }),
    revokeRemoteDevice: async () => ({ ok: true, value: remoteAccess }),
  };
}

describe("isWispBridgeAvailable", () => {
  it("rejects a missing or partial preload bridge", () => {
    expect(isWispBridgeAvailable(undefined)).toBe(false);
    expect(isWispBridgeAvailable({ subscribeToAgentEvents: () => undefined })).toBe(false);
  });

  it("accepts the complete preload contract", () => {
    expect(isWispBridgeAvailable(completeBridge())).toBe(true);
  });
});
