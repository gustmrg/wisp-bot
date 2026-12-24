import { contextBridge, ipcRenderer } from "electron";

import type {
  BackendResult,
  SequencedConversationAgentEvent,
  SystemNotificationTarget,
  WispApi,
} from "../shared/contracts.js";
import type { CallUpdate } from "../shared/voice-call.js";

// Sandboxed preload scripts cannot require application modules at runtime.
// Keep this allowlist local and let the shared WispApi type enforce its shape.
const WISP_IPC_CHANNELS = {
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
  getSessionReport: "wisp:conversations:get-session-report",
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

const wispApi: WispApi = {
  getLaunchAtLoginState: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.getLaunchAtLoginState),
  setLaunchAtLogin: (enabled) => ipcRenderer.invoke(WISP_IPC_CHANNELS.setLaunchAtLogin, enabled),
  getPluginSettings: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.getPluginSettings),
  savePluginSettings: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.savePluginSettings, request),
  savePluginDefaults: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.savePluginDefaults, request),
  removePlugin: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.removePlugin, request),
  testPluginConnection: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.testPluginConnection, request),
  startPluginSignIn: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.startPluginSignIn, request),
  cancelPluginSignIn: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.cancelPluginSignIn, request),
  finishPluginSignIn: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.finishPluginSignIn, request),
  subscribeToPluginSettings: (listener) => {
    const handleSettings = (_event: Electron.IpcRendererEvent, view: Parameters<typeof listener>[0]): void =>
      listener(view);
    ipcRenderer.on(WISP_IPC_CHANNELS.pluginSettingsChanged, handleSettings);
    return () => ipcRenderer.removeListener(WISP_IPC_CHANNELS.pluginSettingsChanged, handleSettings);
  },
  getWispPluginAccess: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.getWispPluginAccess, request),
  saveWispPluginAccess: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.saveWispPluginAccess, request),
  getMcpSettings: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.getMcpSettings),
  saveMcpServer: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.saveMcpServer, request),
  removeMcpServer: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.removeMcpServer, request),
  testMcpConnection: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.testMcpConnection, request),
  refreshMcpTools: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.refreshMcpTools, request),
  startMcpSignIn: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.startMcpSignIn, request),
  cancelMcpSignIn: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.cancelMcpSignIn, request),
  finishMcpSignIn: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.finishMcpSignIn, request),
  getWispMcpAccess: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.getWispMcpAccess, request),
  saveWispMcpAccess: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.saveWispMcpAccess, request),
  subscribeToMcpSettings: (listener) => {
    const handleSettings = (_event: Electron.IpcRendererEvent, view: Parameters<typeof listener>[0]): void =>
      listener(view);
    ipcRenderer.on(WISP_IPC_CHANNELS.mcpSettingsChanged, handleSettings);
    return () => ipcRenderer.removeListener(WISP_IPC_CHANNELS.mcpSettingsChanged, handleSettings);
  },
  manageContext: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.manageContext, request),
  startConversation: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.startConversation, request),
  sendMessage: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.sendMessage, request),
  abortConversation: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.abortConversation, request),
  getConversationModel: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.getConversationModel, request),
  applyModel: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.applyModel, request),
  applyFallbackModel: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.applyFallbackModel, request),
  disposeConversation: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.disposeConversation, request),
  subscribeToAgentEvents: (listener) => {
    const handleEvent = (_event: Electron.IpcRendererEvent, agentEvent: SequencedConversationAgentEvent): void => {
      listener(agentEvent);
    };
    ipcRenderer.on(WISP_IPC_CHANNELS.agentEvent, handleEvent);
    return () => ipcRenderer.removeListener(WISP_IPC_CHANNELS.agentEvent, handleEvent);
  },
  getAiSettings: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.getAiSettings, request),
  saveAiSettings: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.saveAiSettings, request),
  saveAuxiliaryModel: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.saveAuxiliaryModel, request),
  saveProviderKey: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.saveProviderKey, request),
  saveFallbackModel: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.saveFallbackModel, request),
  removeProviderCredential: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.removeProviderCredential, request),
  startProviderSignIn: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.startProviderSignIn, request),
  cancelProviderSignIn: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.cancelProviderSignIn, request),
  finishProviderSignIn: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.finishProviderSignIn, request),
  updateClaudeCode: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.updateClaudeCode),
  getConversationState: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.getConversationState),
  initializeConversations: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.initializeConversations),
  createWisp: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.createWisp, request),
  updateWisp: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.updateWisp, request),
  deleteWisp: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.deleteWisp, request),
  createConversation: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.createConversation, request),
  updateConversation: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.updateConversation, request),
  deleteConversation: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.deleteConversation, request),
  appendConversationMessage: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.appendConversationMessage, request),
  answerConversationPrompt: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.answerConversationPrompt, request),
  markConversationRead: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.markConversationRead, request),
  markConversationUnread: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.markConversationUnread, request),
  getConversationMessages: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.getConversationMessages, request),
  searchMessages: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.searchMessages, request),
  subscribeToConversationChanges: (listener) => {
    const handleDelta = (_event: Electron.IpcRendererEvent, delta: Parameters<typeof listener>[0]): void =>
      listener(delta);
    ipcRenderer.on(WISP_IPC_CHANNELS.conversationChanged, handleDelta);
    return () => ipcRenderer.removeListener(WISP_IPC_CHANNELS.conversationChanged, handleDelta);
  },
  subscribeToWisps: (listener) => {
    const handleView = (_event: Electron.IpcRendererEvent, view: Parameters<typeof listener>[0]): void =>
      listener(view);
    ipcRenderer.on(WISP_IPC_CHANNELS.wispsChanged, handleView);
    return () => ipcRenderer.removeListener(WISP_IPC_CHANNELS.wispsChanged, handleView);
  },
  backgroundTask: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.backgroundTask, request),
  getScheduledMessages: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.getScheduledMessages),
  scheduleMessage: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.scheduleMessage, request),
  updateScheduledMessage: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.updateScheduledMessage, request),
  cancelScheduledMessage: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.cancelScheduledMessage, request),
  sendScheduledMessageNow: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.sendScheduledMessageNow, request),
  subscribeToScheduledMessages: (listener) => {
    const handleView = (_event: Electron.IpcRendererEvent, view: Parameters<typeof listener>[0]): void =>
      listener(view);
    ipcRenderer.on(WISP_IPC_CHANNELS.scheduledMessagesChanged, handleView);
    return () => ipcRenderer.removeListener(WISP_IPC_CHANNELS.scheduledMessagesChanged, handleView);
  },
  getJobs: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.getJobs),
  getJobRuns: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.getJobRuns, request),
  pauseJob: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.pauseJob, request),
  resumeJob: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.resumeJob, request),
  runJobNow: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.runJobNow, request),
  deleteJob: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.deleteJob, request),
  setJobMemory: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.setJobMemory, request),
  subscribeToJobs: (listener) => {
    const handleView = (_event: Electron.IpcRendererEvent, view: Parameters<typeof listener>[0]): void =>
      listener(view);
    ipcRenderer.on(WISP_IPC_CHANNELS.jobsChanged, handleView);
    return () => ipcRenderer.removeListener(WISP_IPC_CHANNELS.jobsChanged, handleView);
  },
  getTriggers: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.getTriggers),
  getTriggerRuns: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.getTriggerRuns, request),
  pauseTrigger: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.pauseTrigger, request),
  resumeTrigger: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.resumeTrigger, request),
  checkTriggerNow: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.checkTriggerNow, request),
  deleteTrigger: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.deleteTrigger, request),
  setTriggerMemory: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.setTriggerMemory, request),
  rotateWebhookSecret: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.rotateWebhookSecret, request),
  setWebhookReceiver: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.setWebhookReceiver, request),
  subscribeToTriggers: (listener) => {
    const handleView = (_event: Electron.IpcRendererEvent, view: Parameters<typeof listener>[0]): void =>
      listener(view);
    ipcRenderer.on(WISP_IPC_CHANNELS.triggersChanged, handleView);
    return () => ipcRenderer.removeListener(WISP_IPC_CHANNELS.triggersChanged, handleView);
  },
  getMessageQueue: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.getMessageQueue),
  queueMessage: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.queueMessage, request),
  updateQueuedMessage: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.updateQueuedMessage, request),
  cancelQueuedMessage: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.cancelQueuedMessage, request),
  subscribeToMessageQueue: (listener) => {
    const handleView = (_event: Electron.IpcRendererEvent, view: Parameters<typeof listener>[0]): void =>
      listener(view);
    ipcRenderer.on(WISP_IPC_CHANNELS.messageQueueChanged, handleView);
    return () => ipcRenderer.removeListener(WISP_IPC_CHANNELS.messageQueueChanged, handleView);
  },
  getSessionReport: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.getSessionReport, request),
  getUsageReport: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.getUsageReport, request),
  getRuntimeEvents: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.getRuntimeEvents, request),
  setRuntimeEventRecording: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.setRuntimeEventRecording, request),
  clearRuntimeEvents: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.clearRuntimeEvents, request),
  saveRuntimeEventsToWorkspace: (request) =>
    ipcRenderer.invoke(WISP_IPC_CHANNELS.saveRuntimeEventsToWorkspace, request),
  getUserProfile: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.getUserProfile),
  saveUserProfile: (profile) => ipcRenderer.invoke(WISP_IPC_CHANNELS.saveUserProfile, profile),
  setUserTimeZone: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.setUserTimeZone, request),
  getToolPolicy: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.getToolPolicy),
  saveToolPolicy: (settings) => ipcRenderer.invoke(WISP_IPC_CHANNELS.saveToolPolicy, settings),
  resolveToolApproval: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.resolveToolApproval, request),
  getWispToolPolicy: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.getWispToolPolicy, request),
  saveWispToolPolicy: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.saveWispToolPolicy, request),
  getUpdateState: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.getUpdateState),
  checkForUpdates: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.checkForUpdates),
  downloadUpdate: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.downloadUpdate),
  installUpdate: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.installUpdate),
  openReleasesPage: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.openReleasesPage),
  subscribeToUpdateState: (listener) => {
    const handleState = (_event: Electron.IpcRendererEvent, state: Parameters<typeof listener>[0]): void =>
      listener(state);
    ipcRenderer.on(WISP_IPC_CHANNELS.updateState, handleState);
    return () => ipcRenderer.removeListener(WISP_IPC_CHANNELS.updateState, handleState);
  },
  getWorkspace: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.getWorkspace, request),
  setWorkspaceQuota: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.setWorkspaceQuota, request),
  setWorkspaceProjectDirectory: (request) =>
    ipcRenderer.invoke(WISP_IPC_CHANNELS.setWorkspaceProjectDirectory, request),
  pickWorkspaceProjectDirectory: (request) =>
    ipcRenderer.invoke(WISP_IPC_CHANNELS.pickWorkspaceProjectDirectory, request),
  getWispExecution: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.getWispExecution, request),
  saveWispExecution: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.saveWispExecution, request),
  getWispSetup: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.getWispSetup),
  getCircleExecution: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.getCircleExecution, request),
  saveCircleExecution: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.saveCircleExecution, request),
  getWispWhatsApp: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.getWispWhatsApp, request),
  startWispWhatsAppPairing: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.startWispWhatsAppPairing, request),
  cancelWispWhatsAppPairing: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.cancelWispWhatsAppPairing, request),
  disconnectWispWhatsApp: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.disconnectWispWhatsApp, request),
  saveWispWhatsAppAllowlist: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.saveWispWhatsAppAllowlist, request),
  subscribeToWhatsAppChannels: (listener) => {
    const handleChannel = (_event: Electron.IpcRendererEvent, view: Parameters<typeof listener>[0]): void =>
      listener(view);
    ipcRenderer.on(WISP_IPC_CHANNELS.whatsappChannelChanged, handleChannel);
    return () => ipcRenderer.removeListener(WISP_IPC_CHANNELS.whatsappChannelChanged, handleChannel);
  },
  openWorkspaceFolder: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.openWorkspaceFolder, request),
  openSkillsFolder: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.openSkillsFolder, request),
  attachWorkspaceFiles: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.attachWorkspaceFiles, request),
  searchWorkspaceFiles: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.searchWorkspaceFiles, request),
  getBrowserScreenshot: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.getBrowserScreenshot, request),
  getStorageSummary: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.getStorageSummary, request),
  listStorageDirectory: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.listStorageDirectory, request),
  prepareStorageCleanup: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.prepareStorageCleanup, request),
  cleanStorage: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.cleanStorage, request),
  deleteArchivedStorage: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.deleteArchivedStorage, request),
  listSkills: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.listSkills, request),
  deleteSkill: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.deleteSkill, request),
  importSkill: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.importSkill, request),
  listWispTemplates: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.listWispTemplates),
  saveWispTemplate: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.saveWispTemplate, request),
  deleteWispTemplate: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.deleteWispTemplate, request),
  getMemory: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.getMemory, request),
  applyMemory: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.applyMemory, request),
  exportMemory: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.exportMemory, request),
  getVoiceSettings: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.getVoiceSettings),
  saveVoiceCredential: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.saveVoiceCredential, request),
  removeVoiceCredential: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.removeVoiceCredential, request),
  transcribeAudio: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.transcribeAudio, request),
  saveCallCredential: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.saveCallCredential, request),
  removeCallCredential: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.removeCallCredential),
  listCallVoices: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.listCallVoices),
  saveCallVoice: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.saveCallVoice, request),
  previewCallVoice: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.previewCallVoice, request),
  startCall: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.startCall, request),
  // Fire and forget: audio frames come many times a second and need no reply.
  sendCallAudio: (pcm) => ipcRenderer.send(WISP_IPC_CHANNELS.sendCallAudio, pcm),
  sendCallMessage: (message) => void ipcRenderer.invoke(WISP_IPC_CHANNELS.sendCallMessage, message),
  endCall: () => void ipcRenderer.invoke(WISP_IPC_CHANNELS.endCall),
  subscribeToCall: (listener) => {
    const handleUpdate = (_event: Electron.IpcRendererEvent, update: CallUpdate): void => listener(update);
    ipcRenderer.on(WISP_IPC_CHANNELS.callUpdate, handleUpdate);
    return () => ipcRenderer.removeListener(WISP_IPC_CHANNELS.callUpdate, handleUpdate);
  },
  getConnections: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.getConnections),
  testSshConnection: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.testSshConnection, request),
  saveConnection: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.saveConnection, request),
  removeConnection: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.removeConnection, request),
  activateConnection: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.activateConnection, request),
  retryConnection: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.retryConnection),
  startFresh: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.startFresh),
  installServer: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.installServer, request),
  cancelServerInstall: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.cancelServerInstall),
  cancelConnection: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.cancelConnection),
  answerSshPrompt: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.answerSshPrompt, request),
  connectEnvironment: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.connectEnvironment, request),
  invokeConnectionOperation: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.invokeConnectionOperation, request),
  subscribeToConnections: (listener) => {
    const handleView = (_event: Electron.IpcRendererEvent, view: Parameters<typeof listener>[0]): void =>
      listener(view);
    ipcRenderer.on(WISP_IPC_CHANNELS.connectionsChanged, handleView);
    return () => ipcRenderer.removeListener(WISP_IPC_CHANNELS.connectionsChanged, handleView);
  },
  subscribeToConnectionEvents: (listener) => {
    const handleEvent = (_event: Electron.IpcRendererEvent, event: Parameters<typeof listener>[0]): void =>
      listener(event);
    ipcRenderer.on(WISP_IPC_CHANNELS.connectionEvent, handleEvent);
    return () => ipcRenderer.removeListener(WISP_IPC_CHANNELS.connectionEvent, handleEvent);
  },
  getRemoteAccess: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.getRemoteAccess),
  saveRemoteAccess: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.saveRemoteAccess, request),
  pairRemoteDevice: () => ipcRenderer.invoke(WISP_IPC_CHANNELS.pairRemoteDevice),
  revokeRemoteDevice: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.revokeRemoteDevice, request),
  systemNotifications: {
    configure: (settings) => ipcRenderer.invoke(WISP_IPC_CHANNELS.configureSystemNotifications, settings),
    setFocus: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.setNotificationFocus, request),
    test: (request) => ipcRenderer.invoke(WISP_IPC_CHANNELS.testSystemNotification, request),
    subscribeToOpen: (listener) => {
      const handleTarget = (_event: Electron.IpcRendererEvent, target: SystemNotificationTarget): void =>
        listener(target);
      ipcRenderer.on(WISP_IPC_CHANNELS.openNotificationTarget, handleTarget);
      // A notification clicked while no window was open opened this one; it is waiting.
      void ipcRenderer
        .invoke(WISP_IPC_CHANNELS.takeNotificationTarget)
        .then((result: BackendResult<SystemNotificationTarget | null>) => {
          if (result.ok && result.value) listener(result.value);
        })
        .catch(() => undefined);
      return () => ipcRenderer.removeListener(WISP_IPC_CHANNELS.openNotificationTarget, handleTarget);
    },
  },
};

contextBridge.exposeInMainWorld("wisp", Object.freeze(wispApi));
