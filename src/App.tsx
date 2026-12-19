import { lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import type { ChatListAction } from "@/chat-data";
import type { SettingsEntrySection } from "@/components/app-settings-dialog";
import type { AppSettingsDialogHandle } from "@/components/app-settings-dialog-host";
import { ChatPanel } from "@/components/chat-panel";
import { MobileApprovals } from "@/components/mobile-approvals";
import { SplashOverlay, SplashScreen } from "@/components/splash-screen";
import { Sidebar, type SidebarEnvironment } from "@/components/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { UpdateToast } from "@/components/update-toast";
import type { WispSettingsSection } from "@/components/wisp-settings";
import { APP_METADATA } from "@/config/app-metadata";
import { ActiveConnectionContext } from "@/features/connections/active-connection";
import { useEnvironmentDirectory } from "@/features/environments/environment-directory";
import { applyEnvironmentChatAction } from "@/features/workspace/workspace-actions";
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
import { DETAILS_LAYOUT, SIDEBAR_LAYOUT } from "@/lib/layout";
import { createEnvironmentApi } from "@/lib/environment-api";
import { consumePendingEnvironmentOpen, openEnvironmentChat } from "@/lib/pending-environment-open";
import { matchesShortcut, TOGGLE_SIDEBAR_SHORTCUT } from "@/lib/shortcuts";
import { mainPanel } from "@/lib/ui-classes";
import { cn } from "@/lib/utils";
import type { SettingsPluginId } from "@/lib/plugin-access";
import { createWispFromTemplate } from "@/lib/create-wisp-from-template";
import { uniqueWispName } from "@/lib/wisp-template-actions";
import { rememberWorkspace, workspaceMemory } from "@/lib/workspace-memory";
import { CHIEF_WISP } from "../shared/chief-wisp";
import { LOCAL_CONNECTION_ID } from "../shared/connections";
import type { ToolApprovalRequest } from "../shared/tool-policy";
import type { WispTemplateEntry } from "../shared/wisp-template";

const NO_APPROVALS: ReadonlyArray<ToolApprovalRequest> = [];

const AppSettingsDialogHost = lazy(() =>
  import("@/components/app-settings-dialog-host").then((module) => ({ default: module.AppSettingsDialogHost })),
);
const DetailsPanel = lazy(() =>
  import("@/components/details-panel").then((module) => ({ default: module.DetailsPanel })),
);
const TeamOverview = lazy(() =>
  import("@/components/team-overview").then((module) => ({ default: module.TeamOverview })),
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
  return <Workspace userProfile={userProfile} startWithChief={setup.onboarded} />;
}

/** Starts a new topic in a Wisp or a circle; resolves with an error message, or null. */
async function startNewTopic(conversationId: string): Promise<string | null> {
  try {
    const result = await window.wisp.manageContext({ conversationId, command: { action: "new_topic" } });
    return result.ok ? null : result.error.message;
  } catch {
    return "Could not start a new topic. Please try again.";
  }
}

/** Undoes a Wisp's new topic started at `at`; resolves with an error message, or null. */
async function restoreContext(conversationId: string, at: string): Promise<string | null> {
  try {
    const result = await window.wisp.manageContext({ conversationId, command: { action: "restore", at } });
    return result.ok ? null : result.error.message;
  } catch {
    return "Could not restore the context. Please try again.";
  }
}

function Workspace({
  userProfile,
  startWithChief = false,
}: {
  userProfile: UserProfileController;
  /** Onboarding just finished: a person with no Wisps yet starts talking with Chief. */
  startWithChief?: boolean;
}) {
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
  const directory = useEnvironmentDirectory();
  // A remount for another environment keeps the window as it was: no splash while it reloads.
  const [reopened] = useState(() => workspaceMemory().opened);
  useEffect(() => {
    if (!workspace.loading) rememberWorkspace({ opened: true });
  }, [workspace.loading]);
  /** Until this environment's own state loads, the list shows what the directory knows of it. */
  const activeListing = workspace.loading
    ? directory.environments.find(({ profile }) => profile.id === activeEnvironmentId)
    : undefined;
  const otherEnvironments = useMemo<ReadonlyArray<SidebarEnvironment>>(
    () =>
      directory.environments
        .filter(({ profile }) => profile.id !== activeEnvironmentId)
        .map((entry) => ({
          id: entry.profile.id,
          name: entry.profile.name,
          kind: entry.profile.kind,
          ...(entry.profile.icon ? { icon: entry.profile.icon } : {}),
          stale: entry.phase === "reconnecting",
          chats: entry.chats,
          statuses: entry.statuses,
          approvals: entry.approvals,
          activity: entry.activity,
        })),
    [directory.environments, activeEnvironmentId],
  );
  const activeProfile = connectionsView?.profiles.find(({ id }) => id === activeEnvironmentId);
  const activeEnvironmentLabel = useMemo(
    () =>
      directory.enabled && activeProfile && activeProfile.kind !== "local"
        ? {
            name: activeProfile.name,
            kind: activeProfile.kind,
            ...(activeProfile.icon ? { icon: activeProfile.icon } : {}),
          }
        : undefined,
    [directory.enabled, activeProfile],
  );
  const mobile = useMobileLayout();
  const [mainView, setMainView] = useState<"chat" | "team">("chat");
  const [mobilePage, setMobilePage] = useState<"list" | "chat" | "approvals" | "team">("list");
  const [detailsOpen, setDetailsOpen] = useState(false);
  // On a phone a Wisp's settings start from its profile.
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
  // A template to customize, chosen in Settings; the create dialog shows it until it closes.
  const [templateToCustomize, setTemplateToCustomize] = useState<WispTemplateEntry | null>(null);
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
  const sidebarPanel = useResizablePanel({
    ...SIDEBAR_LAYOUT.resize,
    defaultWidth: workspace.preferences.sidebarWidth,
    enabled: !mobile,
    onResizeEnd: (sidebarWidth) => workspace.updatePreferences({ ...workspace.preferences, sidebarWidth }),
  });
  const detailsPanel = useResizablePanel({
    ...DETAILS_LAYOUT.resize,
    defaultWidth: workspace.preferences.detailsWidth,
    enabled: !mobile && detailsOpen && Boolean(workspace.activeChat),
    onResizeEnd: (detailsWidth) => workspace.updatePreferences({ ...workspace.preferences, detailsWidth }),
  });

  // Asked once per launch; Chief is an ordinary Wisp, so one the person deleted is not created again.
  const chiefRequested = useRef(false);
  const { createWisp: createWorkspaceWisp, loading: workspaceLoading } = workspace;
  useEffect(() => {
    if (!startWithChief || workspaceLoading || chiefRequested.current || wisps.length > 0) return;
    chiefRequested.current = true;
    void createWorkspaceWisp(CHIEF_WISP, { notifyOnUpdatesEnabled: true, model: null }).then((id) => {
      if (id) setMobilePage("chat");
    });
  }, [startWithChief, workspaceLoading, wisps.length, createWorkspaceWisp]);

  useEffect(() => {
    if (!workspace.activeChat) {
      setDetailsOpen(false);
      setMobilePage((page) => (page === "chat" ? "list" : page));
    }
  }, [workspace.activeChat]);

  const unreadCount = Object.values(workspace.chats).filter((chat) => chat.unread).length;
  const approvalCount = Object.entries(workspace.approvals).reduce(
    (count, [chatId, requests]) => count + (workspace.chats[chatId] ? requests.length : 0),
    0,
  );

  // A reply that arrives while its chat is on screen has been seen. The desktop app
  // also needs window focus: other devices skip notifying a reply this one marks read.
  const pageVisible = usePageVisible(Boolean(window.wisp.systemNotifications));
  const activeChatShown =
    pageVisible && (mobile ? mobilePage === "chat" && !detailsOpen && !profileOpen : mainView === "chat");
  const activeChatUnread = Boolean(workspace.activeChat?.unread);
  const { markActiveChatRead } = workspace;
  // A conversation the person marked unread stays so while it is open, until they choose it again.
  const [keptUnreadChatId, setKeptUnreadChatId] = useState<string | null>(null);
  const activeChatKeptUnread = keptUnreadChatId === workspace.activeChatId;
  useEffect(() => {
    if (activeChatShown && activeChatUnread && !activeChatKeptUnread) markActiveChatRead();
  }, [activeChatShown, activeChatUnread, activeChatKeptUnread, markActiveChatRead]);

  const {
    applyChatAction: workspaceApplyChatAction,
    createCircle: workspaceCreateCircle,
    selectChat: workspaceSelectChat,
    selectMessage: workspaceSelectMessage,
    answerPrompt: workspaceAnswerPrompt,
    retryMessage: workspaceRetryMessage,
    sendMessage: workspaceSendMessage,
    chats: workspaceChats,
  } = workspace;
  const activeChatKind = workspace.activeChat?.kind;

  const applyChatAction = useCallback(
    (chatId: string, action: ChatListAction) => {
      if (action === "unread") setKeptUnreadChatId(chatId);
      void workspaceApplyChatAction(chatId, action);
    },
    [workspaceApplyChatAction],
  );

  /** Creates a Wisp and shows its conversation, from the create dialog or a template. */
  const createWisp = useCallback(
    async (...[wisp, options]: Parameters<typeof createWorkspaceWisp>): Promise<string | null> => {
      const id = await createWorkspaceWisp(wisp, options);
      if (id) {
        navigationVersion.current += 1;
        setMainView("chat");
        if (mobile) setDetailsOpen(false);
        setMobilePage("chat");
      }
      return id;
    },
    [createWorkspaceWisp, mobile],
  );

  const selectChat = useCallback(
    (chatId: string) => {
      setKeptUnreadChatId(null);
      navigationVersion.current += 1;
      workspaceSelectChat(chatId);
      setMainView("chat");
      if (mobile) setDetailsOpen(false);
      setProfileOpen(false);
      setMobilePage("chat");
    },
    [mobile, workspaceSelectChat],
  );

  const pendingOpenCheckedRef = useRef(false);
  useEffect(() => {
    if (workspace.loading || pendingOpenCheckedRef.current) return;
    pendingOpenCheckedRef.current = true;
    const pending = consumePendingEnvironmentOpen(activeEnvironmentId);
    if (!pending || !workspace.chats[pending.conversationId]) return;
    setKeptUnreadChatId(null);
    navigationVersion.current += 1;
    workspace.selectChat(pending.conversationId);
    setMainView("chat");
    setProfileOpen(false);
    setMobilePage("chat");
    if (pending.openDetails) {
      if (mobile && workspace.chats[pending.conversationId]?.kind === "wisp") {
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
      setKeptUnreadChatId(null);
      navigationVersion.current += 1;
      workspaceSelectMessage(chatId, messageId);
      setMainView("chat");
      if (mobile) setDetailsOpen(false);
      setProfileOpen(false);
      setMobilePage("chat");
    },
    [mobile, workspaceSelectMessage],
  );

  const selectEnvironmentChat = useCallback((environmentId: string, chatId: string) => {
    navigationVersion.current += 1;
    void openEnvironmentChat(environmentId, chatId);
  }, []);

  const applyOtherEnvironmentChatAction = useCallback(
    (environmentId: string, chatId: string, action: ChatListAction) => {
      const chat = otherEnvironments.find(({ id }) => id === environmentId)?.chats[chatId];
      if (!chat) return;
      void applyEnvironmentChatAction(createEnvironmentApi(environmentId, activeEnvironmentId), chat, action);
    },
    [activeEnvironmentId, otherEnvironments],
  );

  const showConversations = useCallback(() => {
    navigationVersion.current += 1;
    setDetailsOpen(false);
    setProfileOpen(false);
    setMobilePage("list");
  }, []);

  const showTeam = useCallback(() => {
    navigationVersion.current += 1;
    setDetailsOpen(false);
    setProfileOpen(false);
    setMainView("team");
    setMobilePage("team");
  }, []);

  const showApprovals = useCallback(() => {
    navigationVersion.current += 1;
    setDetailsOpen(false);
    setProfileOpen(false);
    setMobilePage("approvals");
  }, []);

  const showDetails = useCallback((open: boolean, section?: WispSettingsSection) => {
    navigationVersion.current += 1;
    setDetailsSection(section);
    setDetailsOpen(open);
  }, []);

  async function deleteActiveChat() {
    const startedAt = navigationVersion.current;
    const deleted = await workspace.deleteActiveChat();
    if (deleted && startedAt === navigationVersion.current) showConversations();
  }

  /** The gear in a chat: a Wisp's profile on a phone, its settings otherwise. */
  const openChatDetails = useCallback(() => {
    if (mobile && activeChatKind === "wisp") {
      navigationVersion.current += 1;
      setProfileOpen(true);
    } else showDetails(true);
  }, [activeChatKind, mobile, showDetails]);

  /** A mention in a circle: the Wisp's own conversation, with its profile on a phone and its settings otherwise. */
  const openWisp = useCallback(
    (wispId: string) => {
      if (!workspaceChats[wispId]) return;
      selectChat(wispId);
      if (mobile) setProfileOpen(true);
      else showDetails(true);
    },
    [mobile, selectChat, showDetails, workspaceChats],
  );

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

  const createCircle = useCallback(
    async (circle: Parameters<typeof workspaceCreateCircle>[0]): Promise<boolean> => {
      const created = await workspaceCreateCircle(circle);
      if (created) {
        navigationVersion.current += 1;
        setMainView("chat");
        if (mobile) setDetailsOpen(false);
        setMobilePage("chat");
      }
      return created;
    },
    [mobile, workspaceCreateCircle],
  );

  const showTeamMain = mobile ? mobilePage === "team" : mainView === "team";
  const activeWorkspaceSnapshot = useMemo(
    () => ({
      chats: workspace.chats,
      wisps: workspace.wisps,
      statuses: workspace.statuses,
      activity: workspace.activity,
      approvals: workspace.approvals,
    }),
    [workspace.chats, workspace.wisps, workspace.statuses, workspace.activity, workspace.approvals],
  );

  const showSearch = useCallback((open: boolean) => {
    navigationVersion.current += 1;
    setSearchOpen(open);
  }, []);

  const handleCreateFromTemplateClosed = useCallback(() => setTemplateToCustomize(null), []);
  const openSearch = useCallback(() => showSearch(true), [showSearch]);
  const openGeneralSettings = useCallback(() => showSettings("general"), [showSettings]);
  const openTemplatesSettings = useCallback(() => showSettings("templates"), [showSettings]);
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

  const sidebarCollapsed = !mobile && workspace.preferences.sidebarCollapsed;
  const latestPreferences = useRef(workspace.preferences);
  latestPreferences.current = workspace.preferences;
  const { updatePreferences } = workspace;
  const toggleSidebar = useCallback(() => {
    const preferences = latestPreferences.current;
    updatePreferences({ ...preferences, sidebarCollapsed: !preferences.sidebarCollapsed });
  }, [updatePreferences]);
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
        return;
      }
      // Dialogs keep their own keys; a Wisp being created must not lose its dialog's place.
      if (
        !mobile &&
        matchesShortcut(event, TOGGLE_SIDEBAR_SHORTCUT) &&
        !(event.target instanceof Element && event.target.closest("[role='dialog']"))
      ) {
        event.preventDefault();
        if (!event.repeat) toggleSidebar();
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [mobile, toggleSidebar]);

  return (
    <TimeZoneProvider timeZone={timeZone} timeFormat={workspace.preferences.timeFormat}>
      <ReplyPaceProvider pace={workspace.preferences.replyPace}>
        <TooltipProvider delay={300}>
          <div className="workspace-shell relative flex h-full w-full min-h-0 min-w-0 overflow-hidden bg-background">
            <Sidebar
              activeChatId={workspace.activeChatId}
              chats={activeListing?.chats ?? workspace.chats}
              currentUser={currentUser}
              width={sidebarPanel.width}
              mobile={mobile}
              collapsed={sidebarCollapsed}
              onToggleCollapsed={toggleSidebar}
              order={workspace.preferences.chatListOrder}
              hidden={mobile && (mobilePage !== "list" || detailsOpen)}
              statuses={activeListing?.statuses ?? workspace.statuses}
              activity={activeListing?.activity ?? workspace.activity}
              approvals={activeListing?.approvals ?? workspace.approvals}
              failedChats={workspace.failedChats}
              loading={workspace.loading && !activeListing}
              error={workspace.error}
              createFromTemplate={templateToCustomize}
              onCreateFromTemplateClosed={handleCreateFromTemplateClosed}
              onCreate={createWisp}
              onCreateCircle={createCircle}
              onOpenSearch={openSearch}
              onOpenSettings={openGeneralSettings}
              onOpenTeam={showTeam}
              teamActive={showTeamMain}
              onOpenTemplates={openTemplatesSettings}
              onOpenApprovals={showApprovals}
              onResizeStart={sidebarPanel.onResizeStart}
              onSelectChat={selectChat}
              onChatAction={applyChatAction}
              otherEnvironments={otherEnvironments}
              {...(activeEnvironmentLabel ? { activeEnvironment: activeEnvironmentLabel } : {})}
              showEnvironments={workspace.preferences.showEnvironments}
              onSelectEnvironmentChat={selectEnvironmentChat}
              onEnvironmentChatAction={applyOtherEnvironmentChatAction}
            />
            {showTeamMain ? (
              <Suspense fallback={null}>
                <TeamOverview
                  mobile={mobile}
                  activeWorkspace={activeWorkspaceSnapshot}
                  unreadCount={unreadCount}
                  approvalCount={approvalCount}
                  onCreateWisp={createWisp}
                  onCreateCircle={createCircle}
                  onOpenTemplates={openTemplatesSettings}
                  onResolveActiveApproval={workspace.resolveApproval}
                  onOpenActiveChat={(conversationId, options) => {
                    selectChat(conversationId);
                    if (options?.openDetails) {
                      if (mobile && workspace.chats[conversationId]?.kind === "wisp") setProfileOpen(true);
                      else showDetails(true);
                    }
                  }}
                  onConversations={showConversations}
                  onOpenApprovals={showApprovals}
                  onOpenSettings={openGeneralSettings}
                />
              </Suspense>
            ) : workspace.activeChat ? (
              <ChatPanel
                hidden={mobile && (mobilePage !== "chat" || detailsOpen || profileOpen)}
                onBack={mobile ? showConversations : undefined}
                chat={workspace.activeChat}
                toolCalls={workspace.preferences.toolCalls}
                wisps={workspace.wisps}
                transcript={workspace.activeTranscript}
                status={workspace.statuses[workspace.activeChat.id] ?? "configuration_required"}
                activity={workspace.activity[workspace.activeChat.id]}
                workingMembers={workspace.workingMembers[workspace.activeChat.id]}
                error={workspace.conversationErrors[workspace.activeChat.id]?.message}
                acknowledging={Boolean(workspace.acknowledging[workspace.activeChat.id])}
                approvals={workspace.approvals[workspace.activeChat.id] ?? NO_APPROVALS}
                onAnswerPrompt={handleAnswerPrompt}
                onAbort={workspace.abortActiveChat}
                onLoadOlder={workspace.loadOlderMessages}
                onLoadNewer={workspace.loadNewerMessages}
                onShowLatest={workspace.showLatestMessages}
                onOpenDetails={openChatDetails}
                onOpenWisp={openWisp}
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
                soleWisp={wisps.length === 1}
              />
            ) : (
              <main
                hidden={mobile}
                className={cn(mainPanel, "items-center justify-center text-dim", mobile && "hidden")}
              >
                {workspace.loading ? null : (workspace.error ?? "Create a Wisp to get started.")}
              </main>
            )}
            {mobile && profileOpen && !detailsOpen && mobilePage === "chat" && workspace.activeChat?.kind === "wisp" ? (
              <Suspense fallback={null}>
                <WispProfile
                  chat={workspace.activeChat}
                  state={
                    workspace.approvals[workspace.activeChat.id]?.length
                      ? "approval"
                      : workspace.statuses[workspace.activeChat.id] === "working"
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
                  onDelete={() => void deleteActiveChat()}
                />
              </Suspense>
            ) : null}
            {detailsOpen && workspace.activeChat ? (
              <Suspense fallback={null}>
                <DetailsPanel
                  mobile={mobile}
                  section={detailsSection}
                  backLabel={profileOpen ? "Back to profile" : undefined}
                  chat={workspace.activeChat}
                  wisps={workspace.wisps}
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
                  onDelete={() => void deleteActiveChat()}
                  onResizeStart={detailsPanel.onResizeStart}
                />
              </Suspense>
            ) : null}
            {mobile && mobilePage === "approvals" ? (
              <MobileApprovals
                chats={workspace.chats}
                approvals={workspace.approvals}
                unreadCount={unreadCount}
                onResolve={workspace.resolveApproval}
                onOpenChat={selectChat}
                onConversations={showConversations}
                onSettings={openGeneralSettings}
              />
            ) : null}
          </div>
          {searchOpen ? (
            <Suspense fallback={null}>
              <SearchDialog
                chats={workspace.chats}
                open={searchOpen}
                onOpenChange={showSearch}
                onSelectChat={selectChat}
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
                onOpenConversations={showConversations}
                onOpenApprovals={showApprovals}
                navigationCounts={{ unread: unreadCount, approvals: approvalCount }}
                wisps={wisps}
                conversations={conversations}
                userProfile={userProfile}
                preferences={workspace.preferences}
                persistenceStatus={workspace.persistenceStatus}
                persistenceError={workspace.persistenceError}
                onPreferencesChange={workspace.updatePreferences}
                onUseTemplate={({ template }) =>
                  createWispFromTemplate(
                    template,
                    wisps.map(({ name }) => name),
                    createWisp,
                  )
                }
                onCustomizeTemplate={(entry) =>
                  setTemplateToCustomize({
                    ...entry,
                    template: {
                      ...entry.template,
                      name: uniqueWispName(
                        entry.template.name,
                        wisps.map(({ name }) => name),
                      ),
                    },
                  })
                }
              />
            </Suspense>
          ) : null}
          <UpdateToast
            displayName={APP_METADATA.displayName}
            announcedVersion={workspace.preferences.announcedVersion}
            onAnnounced={announceVersion}
          />
          {/* The splash from opening stays until the Wisps have loaded. */}
          <SplashOverlay ready={reopened || !workspace.loading} />
        </TooltipProvider>
      </ReplyPaceProvider>
    </TimeZoneProvider>
  );
}
