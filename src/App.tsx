import { lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import type { SettingsEntrySection } from "@/components/app-settings-dialog";
import type { AppSettingsDialogHandle } from "@/components/app-settings-dialog-host";
import { ChatPanel } from "@/components/chat-panel";
import { SplashOverlay, SplashScreen } from "@/components/splash-screen";
import { TooltipProvider } from "@/components/ui/tooltip";
import { UpdateToast } from "@/components/update-toast";
import type { WispSettingsSection } from "@/components/wisp-settings";
import { APP_METADATA } from "@/config/app-metadata";
import { ActiveConnectionContext } from "@/features/connections/active-connection";
import { useWorkspaceController } from "@/features/workspace/use-workspace-controller";
import { useMessageQueue } from "@/hooks/use-message-queue";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { usePageVisible } from "@/hooks/use-page-visible";
import { useResizablePanel } from "@/hooks/use-resizable-panel";
import { useScheduledMessages } from "@/hooks/use-scheduled-messages";
import { useSetupGate } from "@/hooks/use-setup-gate";
import { ReplyPaceProvider } from "@/hooks/use-reply-pace";
import { useSystemNotifications } from "@/hooks/use-system-notifications";
import { TimeZoneProvider, useReportedTimeZone } from "@/hooks/use-time-zone";
import { type UserProfileController, useUserProfile } from "@/hooks/use-user-profile";
import { effectiveTimeZone, transcriptionFallbacks } from "@/lib/app-preferences";
import { DETAILS_LAYOUT } from "@/lib/layout";
import { consumePendingEnvironmentOpen } from "@/lib/pending-environment-open";
import { mainPanel } from "@/lib/ui-classes";
import { cn } from "@/lib/utils";
import type { SettingsPluginId } from "@/lib/plugin-access";
import { rememberWorkspace, workspaceMemory } from "@/lib/workspace-memory";
import { LOCAL_CONNECTION_ID } from "../shared/connections";
import type { ToolApprovalRequest } from "../shared/tool-policy";

const NO_APPROVALS: ReadonlyArray<ToolApprovalRequest> = [];

const AppSettingsDialogHost = lazy(() =>
  import("@/components/app-settings-dialog-host").then((module) => ({ default: module.AppSettingsDialogHost })),
);
const DetailsPanel = lazy(() =>
  import("@/components/details-panel").then((module) => ({ default: module.DetailsPanel })),
);
const SearchDialog = lazy(() =>
  import("@/components/search-dialog").then((module) => ({ default: module.SearchDialog })),
);
const Onboarding = lazy(() => import("@/components/onboarding").then((module) => ({ default: module.Onboarding })));
const SetupStatus = lazy(() => import("@/components/onboarding").then((module) => ({ default: module.SetupStatus })));
const WispProfile = lazy(() => import("@/components/wisp-profile").then((module) => ({ default: module.WispProfile })));

export default function App() {
  const userProfile = useUserProfile();
  const setup = useSetupGate(userProfile);
  if (setup.phase === "checking") return <SplashScreen />;
  if (setup.phase === "error") {
    return (
      <Suspense fallback={null}>
        <SetupStatus message={setup.message} onRetry={setup.retry} />
      </Suspense>
    );
  }
  if (setup.phase === "onboarding") {
    return (
      <Suspense fallback={null}>
        <Onboarding required={setup.required} userProfile={userProfile} onComplete={setup.complete} />
      </Suspense>
    );
  }
  return <Workspace userProfile={userProfile} />;
}

/** Starts a new topic; resolves with an error message, or null. */
async function startNewTopic(conversationId: string): Promise<string | null> {
  try {
    const result = await window.wisp.manageContext({ conversationId, command: { action: "new_topic" } });
    return result.ok ? null : result.error.message;
  } catch {
    return "Could not start a new topic. Please try again.";
  }
}

/** Undoes a new topic started at `at`; resolves with an error message, or null. */
async function restoreContext(conversationId: string, at: string): Promise<string | null> {
  try {
    const result = await window.wisp.manageContext({ conversationId, command: { action: "restore", at } });
    return result.ok ? null : result.error.message;
  } catch {
    return "Could not restore the context. Please try again.";
  }
}

function Workspace({ userProfile }: { userProfile: UserProfileController }) {
  const workspace = useWorkspaceController();
  const timeZone = effectiveTimeZone(workspace.preferences);
  useReportedTimeZone(timeZone);
  const scheduledMessages = useScheduledMessages(timeZone);
  const messageQueue = useMessageQueue();
  const name = userProfile.profile.preferredName;
  const currentUser = useMemo(
    () => ({
      displayName: name || "Your profile",
      givenName: name,
      initials: name
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((part) => Array.from(part)[0])
        .join("")
        .toUpperCase(),
    }),
    [name],
  );
  const connectionsView = useContext(ActiveConnectionContext);
  const activeEnvironmentId = connectionsView?.activeId ?? LOCAL_CONNECTION_ID;
  // A remount for another environment keeps the window as it was: no splash while it reloads.
  const [reopened] = useState(() => workspaceMemory().opened);
  useEffect(() => {
    if (!workspace.loading) rememberWorkspace({ opened: true });
  }, [workspace.loading]);

  const mobile = useMobileLayout();
  const [detailsOpen, setDetailsOpen] = useState(false);
  // On a phone, Wisp settings start from the Wisp's profile.
  const [profileOpen, setProfileOpen] = useState(false);
  const [detailsSection, setDetailsSection] = useState<WispSettingsSection | undefined>(undefined);
  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsMounted, setSettingsMounted] = useState(false);
  const settingsDialog = useRef<AppSettingsDialogHandle>(null);
  const pendingSettingsOpen = useRef<Parameters<AppSettingsDialogHandle["open"]> | null>(null);
  const attachSettingsDialog = useCallback((handle: AppSettingsDialogHandle | null) => {
    settingsDialog.current = handle;
    if (handle && pendingSettingsOpen.current) {
      const pending = pendingSettingsOpen.current;
      pendingSettingsOpen.current = null;
      handle.open(...pending);
    }
  }, []);
  const navigationVersion = useRef(0);
  const activeChat = workspace.activeChat?.kind === "wisp" ? workspace.activeChat : undefined;
  const wisps = useMemo(
    () =>
      Object.values(workspace.chats).flatMap((chat) =>
        chat.kind === "wisp"
          ? [{ id: chat.id, name: chat.wisp.name, appearance: chat.wisp.appearance, color: chat.wisp.color }]
          : [],
      ),
    [workspace.chats],
  );
  const conversations = useMemo(() => Object.values(workspace.chats), [workspace.chats]);
  const detailsPanel = useResizablePanel({
    ...DETAILS_LAYOUT.resize,
    defaultWidth: workspace.preferences.detailsWidth,
    enabled: !mobile && detailsOpen && Boolean(activeChat),
    onResizeEnd: (detailsWidth) => workspace.updatePreferences({ ...workspace.preferences, detailsWidth }),
  });

  useEffect(() => {
    if (!activeChat) {
      setDetailsOpen(false);
      setProfileOpen(false);
    }
  }, [activeChat]);

  const unreadCount = Object.values(workspace.chats).filter((chat) => chat.unread).length;
  const approvalCount = Object.entries(workspace.approvals).reduce(
    (count, [chatId, requests]) => count + (workspace.chats[chatId] ? requests.length : 0),
    0,
  );

  // A reply that arrives while the conversation is on screen has been seen.
  const pageVisible = usePageVisible(Boolean(window.wisp.systemNotifications));
  const activeChatShown = pageVisible && (!mobile || (!detailsOpen && !profileOpen));
  const activeChatUnread = Boolean(activeChat?.unread);
  const { markActiveChatRead } = workspace;
  useEffect(() => {
    if (activeChatShown && activeChatUnread) markActiveChatRead();
  }, [activeChatShown, activeChatUnread, markActiveChatRead]);

  const {
    selectChat: workspaceSelectChat,
    selectMessage: workspaceSelectMessage,
    answerPrompt: workspaceAnswerPrompt,
    retryMessage: workspaceRetryMessage,
    sendMessage: workspaceSendMessage,
  } = workspace;

  const selectChat = useCallback(
    (chatId: string) => {
      navigationVersion.current += 1;
      workspaceSelectChat(chatId);
      if (mobile) setDetailsOpen(false);
      setProfileOpen(false);
    },
    [mobile, workspaceSelectChat],
  );

  const pendingOpenCheckedRef = useRef(false);
  useEffect(() => {
    if (workspace.loading || pendingOpenCheckedRef.current) return;
    pendingOpenCheckedRef.current = true;
    const pending = consumePendingEnvironmentOpen(activeEnvironmentId);
    if (!pending || !workspace.chats[pending.conversationId]) return;
    navigationVersion.current += 1;
    workspace.selectChat(pending.conversationId);
    setProfileOpen(false);
    if (pending.openDetails) {
      if (mobile) {
        setProfileOpen(true);
      } else {
        setDetailsSection(undefined);
        setDetailsOpen(true);
      }
    }
  }, [workspace.loading, workspace.chats, workspace.selectChat, activeEnvironmentId, mobile]);

  useSystemNotifications({
    preferences: workspace.preferences,
    shownChatId: activeChatShown ? (workspace.activeChatId ?? null) : null,
    onOpen: ({ conversationId }) => {
      if (workspace.chats[conversationId]) selectChat(conversationId);
    },
  });

  const selectMessage = useCallback(
    (chatId: string, messageId: string) => {
      navigationVersion.current += 1;
      workspaceSelectMessage(chatId, messageId);
      if (mobile) setDetailsOpen(false);
      setProfileOpen(false);
    },
    [mobile, workspaceSelectMessage],
  );

  const showConversation = useCallback(() => {
    navigationVersion.current += 1;
    setDetailsOpen(false);
    setProfileOpen(false);
  }, []);

  const showDetails = useCallback((open: boolean, section?: WispSettingsSection) => {
    navigationVersion.current += 1;
    setDetailsSection(section);
    setDetailsOpen(open);
  }, []);

  /** Wisp settings button in chat: Wisp profile on a phone, Wisp details panel otherwise. */
  const openChatDetails = useCallback(() => {
    if (mobile) {
      navigationVersion.current += 1;
      setProfileOpen(true);
    } else {
      showDetails(true);
    }
  }, [mobile, showDetails]);

  const showSettings = useCallback(
    (
      section: SettingsEntrySection,
      pluginId?: SettingsPluginId,
      storageConversationId?: string,
      environmentId?: string,
    ) => {
      navigationVersion.current += 1;
      if (settingsDialog.current) {
        settingsDialog.current.open(section, pluginId, storageConversationId, environmentId);
        return;
      }
      pendingSettingsOpen.current = [section, pluginId, storageConversationId, environmentId];
      setSettingsMounted(true);
    },
    [],
  );

  const showSearch = useCallback((open: boolean) => {
    navigationVersion.current += 1;
    setSearchOpen(open);
  }, []);

  const openSearch = useCallback(() => showSearch(true), [showSearch]);
  const openGeneralSettings = useCallback(() => showSettings("general"), [showSettings]);
  const openModelSettings = useCallback(() => showSettings("model"), [showSettings]);
  const openProvidersSettings = useCallback(() => showSettings("providers"), [showSettings]);
  const openVoiceSettings = useCallback(() => showSettings("voice"), [showSettings]);
  const handleAnswerPrompt = useCallback(
    (messageId: string | undefined, answer: string) => {
      void workspaceAnswerPrompt(messageId, answer);
    },
    [workspaceAnswerPrompt],
  );
  const handleRetry = useCallback(
    (messageId: string | undefined) => {
      void workspaceRetryMessage(messageId);
    },
    [workspaceRetryMessage],
  );
  const handleSend = useCallback(
    (text: string) => {
      void workspaceSendMessage(text);
    },
    [workspaceSendMessage],
  );
  const voiceSettings = useMemo(
    () => ({
      deviceId: workspace.preferences.microphone,
      providerId: workspace.preferences.voiceProvider,
      modelId: workspace.preferences.voiceModel,
      fallbacks: transcriptionFallbacks(workspace.preferences),
      language: workspace.preferences.voiceLanguage,
      autoSend: workspace.preferences.voiceAutoSend,
      shortcut: workspace.preferences.shortcuts.voiceInput,
    }),
    [workspace.preferences],
  );

  const latestPreferences = useRef(workspace.preferences);
  latestPreferences.current = workspace.preferences;
  const { updatePreferences } = workspace;
  const announceVersion = useCallback(
    (announcedVersion: string) => updatePreferences({ ...latestPreferences.current, announcedVersion }),
    [updatePreferences],
  );

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLocaleLowerCase() === "k") {
        event.preventDefault();
        navigationVersion.current += 1;
        setSearchOpen(true);
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, []);

  return (
    <TimeZoneProvider timeZone={timeZone} timeFormat={workspace.preferences.timeFormat}>
      <ReplyPaceProvider pace={workspace.preferences.replyPace}>
        <TooltipProvider delay={300}>
          <div className="workspace-shell relative flex h-full w-full min-h-0 min-w-0 overflow-hidden bg-background">
            {activeChat ? (
              <ChatPanel
                hidden={mobile && (detailsOpen || profileOpen)}
                mobile={mobile}
                chat={activeChat}
                toolCalls={workspace.preferences.toolCalls}
                transcript={workspace.activeTranscript}
                status={workspace.statuses[activeChat.id] ?? "configuration_required"}
                activity={workspace.activity[activeChat.id]}
                error={workspace.conversationErrors[activeChat.id]?.message}
                acknowledging={Boolean(workspace.acknowledging[activeChat.id])}
                approvals={workspace.approvals[activeChat.id] ?? NO_APPROVALS}
                migrationNotice={workspace.migrationNotice}
                onDismissMigrationNotice={() => void workspace.dismissMigrationNotice()}
                onAnswerPrompt={handleAnswerPrompt}
                onAbort={workspace.abortActiveChat}
                onLoadOlder={workspace.loadOlderMessages}
                onLoadNewer={workspace.loadNewerMessages}
                onShowLatest={workspace.showLatestMessages}
                onOpenDetails={openChatDetails}
                onOpenAppSettings={openGeneralSettings}
                onOpenSearch={openSearch}
                onConfigure={openModelSettings}
                onOpenProviders={openProvidersSettings}
                voice={voiceSettings}
                onConfigureVoice={openVoiceSettings}
                onRetry={handleRetry}
                onResolveApproval={workspace.resolveApproval}
                onSend={handleSend}
                scheduledMessages={scheduledMessages}
                messageQueue={messageQueue}
                onNewTopic={startNewTopic}
                onRestoreContext={restoreContext}
              />
            ) : (
              <main className={cn(mainPanel, "items-center justify-center text-dim")}>
                {workspace.loading ? null : (workspace.error ?? "Starting your Wisp…")}
              </main>
            )}
            {mobile && profileOpen && !detailsOpen && activeChat ? (
              <Suspense fallback={null}>
                <WispProfile
                  chat={activeChat}
                  state={
                    workspace.approvals[activeChat.id]?.length
                      ? "approval"
                      : workspace.statuses[activeChat.id] === "working"
                        ? "working"
                        : "idle"
                  }
                  onBack={() => {
                    navigationVersion.current += 1;
                    setProfileOpen(false);
                  }}
                  onOpenSection={(section) => showDetails(true, section)}
                  onChangeNotifications={(notifyOnUpdatesEnabled) =>
                    void workspace.updateActiveChat({ kind: "wisp", notifyOnUpdatesEnabled })
                  }
                />
              </Suspense>
            ) : null}
            {detailsOpen && activeChat ? (
              <Suspense fallback={null}>
                <DetailsPanel
                  mobile={mobile}
                  section={detailsSection}
                  backLabel={profileOpen ? "Back to profile" : undefined}
                  chat={activeChat}
                  voiceLanguage={workspace.preferences.voiceLanguage}
                  width={detailsPanel.width}
                  onChange={workspace.updateActiveChat}
                  onChangeWisp={workspace.updateWisp}
                  onOpenSettings={(target) =>
                    showSettings(
                      target.section,
                      target.section === "plugins" ? target.pluginId : undefined,
                      target.section === "storage" ? target.conversationId : undefined,
                    )
                  }
                  onClose={() => showDetails(false)}
                  onResizeStart={detailsPanel.onResizeStart}
                />
              </Suspense>
            ) : null}
          </div>
          {searchOpen ? (
            <Suspense fallback={null}>
              <SearchDialog
                chats={workspace.chats}
                open={searchOpen}
                onOpenChange={showSearch}
                onSelectMessage={selectMessage}
              />
            </Suspense>
          ) : null}
          {settingsMounted ? (
            <Suspense fallback={null}>
              <AppSettingsDialogHost
                ref={attachSettingsDialog}
                appMetadata={APP_METADATA}
                currentUser={currentUser}
                mobile={mobile}
                onOpenConversations={showConversation}
                navigationCounts={{ unread: unreadCount, approvals: approvalCount }}
                wisps={wisps}
                conversations={conversations}
                userProfile={userProfile}
                preferences={workspace.preferences}
                persistenceStatus={workspace.persistenceStatus}
                persistenceError={workspace.persistenceError}
                onPreferencesChange={workspace.updatePreferences}
              />
            </Suspense>
          ) : null}
          <UpdateToast
            displayName={APP_METADATA.displayName}
            announcedVersion={workspace.preferences.announcedVersion}
            onAnnounced={announceVersion}
          />
          <SplashOverlay ready={reopened || !workspace.loading} />
        </TooltipProvider>
      </ReplyPaceProvider>
    </TimeZoneProvider>
  );
}
