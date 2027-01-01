import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";

import {
  requestIdOfAssistantMessage,
  type ChatChanges,
  type ChatId,
  type ManagedConversationStatus,
  type SingleWispMigrationNotice,
  type WispChanges,
  type WispCollection,
} from "../../../shared/conversations";
import type { ChatView, ChatViewCollection } from "@/chat-data";
import type { ToolApprovalAnswer, ToolApprovalRequest } from "../../../shared/tool-policy";
import type { BackendError } from "../../../shared/contracts";
import type { QueuedMessage } from "../../../shared/message-queue";
import { usePersistedPreferences } from "@/features/persistence/use-persisted-preferences";
import type { PersistenceStatus } from "@/features/persistence/storage-policy";
import { selectActiveChatId, unseenFailures } from "@/features/workspace/workspace-actions";
import { useConversations } from "@/hooks/use-conversations";
import { useNotificationSounds } from "@/hooks/use-notification-sounds";
import type { AppPreferences } from "@/lib/app-preferences";
import type { MessageWindow } from "@/lib/message-windows";
import { applyTheme, applyWispColors } from "@/lib/theme";

export interface WorkspaceController {
  wisps: WispCollection;
  chats: ChatViewCollection;
  activeChatId: ChatId;
  activeChat: ChatView | undefined;
  /** The loaded part of the active chat's transcript; undefined until its first page arrives. */
  activeTranscript: MessageWindow | undefined;
  statuses: Record<string, ManagedConversationStatus>;
  activity: Record<string, string | undefined>;
  /** In a circle, the members whose turns are running. */
  workingMembers: Record<string, ReadonlyArray<string> | undefined>;
  conversationErrors: Record<string, BackendError | undefined>;
  /** Conversations whose last reply failed while they were not open; opening one clears it. */
  failedChats: Record<string, boolean>;
  acknowledging: Record<string, boolean | undefined>;
  approvals: Record<string, ReadonlyArray<ToolApprovalRequest>>;
  loading: boolean;
  error: string | null;
  migrationNotice?: SingleWispMigrationNotice;
  dismissMigrationNotice: () => Promise<void>;
  preferences: AppPreferences;
  persistenceStatus: PersistenceStatus;
  persistenceError: string | null;
  selectChat: (chatId: ChatId) => void;
  /** Opens a chat at one message, such as a search result. */
  selectMessage: (chatId: ChatId, messageId: string) => void;
  /** Marks the active chat read, for a reply that arrives while it is on screen. */
  markActiveChatRead: () => void;
  loadOlderMessages: () => void;
  loadNewerMessages: () => void;
  showLatestMessages: () => void;
  updateWisp: (wispId: string, changes: WispChanges) => Promise<boolean>;
  updateActiveChat: (changes: ChatChanges) => Promise<boolean>;
  sendMessage: (text: string) => Promise<boolean>;
  answerPrompt: (messageId: string | undefined, answer: string) => Promise<boolean>;
  retryMessage: (messageId: string | undefined) => Promise<boolean>;
  /** Stops the active Wisp's turn; resolves with the follow-ups it never read, or null. */
  abortActiveChat: () => Promise<ReadonlyArray<QueuedMessage> | null>;
  resolveApproval: (request: ToolApprovalRequest, answer: ToolApprovalAnswer) => Promise<boolean>;
  updatePreferences: (preferences: AppPreferences) => void;
}

export function useWorkspaceController(): WorkspaceController {
  const conversations = useConversations();
  const persistedPreferences = usePersistedPreferences();
  const { preferences } = persistedPreferences;
  const [activeChatId, setActiveChatId] = useState<ChatId>("");
  useNotificationSounds({ preferences, chats: conversations.chats, activeChatId });
  const activeChat = conversations.chats[activeChatId];
  const activeTranscript = conversations.windows[activeChatId];

  useLayoutEffect(() => applyTheme(preferences.theme), [preferences.theme]);
  useLayoutEffect(() => applyWispColors(preferences.wispColors), [preferences.wispColors]);

  // The error last seen in each conversation. A newer one marks the
  // conversation in the sidebar until it is opened.
  const [seenErrors, setSeenErrors] = useState<Record<string, BackendError | undefined>>({});
  const { conversationErrors } = conversations;
  const activeError = conversationErrors[activeChatId];
  useEffect(() => {
    if (activeError && seenErrors[activeChatId] !== activeError) {
      setSeenErrors((current) => ({ ...current, [activeChatId]: activeError }));
    }
  }, [activeChatId, activeError, seenErrors]);
  const failedChats = useMemo(
    () => unseenFailures(conversationErrors, seenErrors, activeChatId),
    [activeChatId, conversationErrors, seenErrors],
  );

  useEffect(() => {
    if (!conversations.chats[activeChatId]) {
      setActiveChatId(selectActiveChatId(conversations.chats, activeChatId));
    }
  }, [activeChatId, conversations.chats]);

  // Selecting a chat opens it below. This covers the chats chosen for the
  // user: at startup, after a deletion, and one that was just created.
  const activeChatExists = Boolean(activeChat);
  const activeChatLoaded = Boolean(activeTranscript);
  useEffect(() => {
    if (activeChatExists && !activeChatLoaded) conversations.openConversation(activeChatId);
  }, [activeChatExists, activeChatId, activeChatLoaded, conversations.openConversation]);

  const selectChat = useCallback(
    (chatId: ChatId): void => {
      if (!conversations.chats[chatId]) return;
      setActiveChatId(chatId);
      conversations.openConversation(chatId);
      if (conversations.chats[chatId].unread) void conversations.markRead(chatId);
    },
    [conversations.chats, conversations.markRead, conversations.openConversation],
  );

  const selectMessage = useCallback(
    (chatId: ChatId, messageId: string): void => {
      if (!conversations.chats[chatId]) return;
      setActiveChatId(chatId);
      void conversations.openMessage(chatId, messageId);
      if (conversations.chats[chatId].unread) void conversations.markRead(chatId);
    },
    [conversations.chats, conversations.markRead, conversations.openMessage],
  );

  const markActiveChatRead = useCallback((): void => {
    if (conversations.chats[activeChatId]?.unread) void conversations.markRead(activeChatId);
  }, [activeChatId, conversations.chats, conversations.markRead]);

  const loadOlderMessages = useCallback(
    (): void => conversations.loadOlderMessages(activeChatId),
    [activeChatId, conversations.loadOlderMessages],
  );

  const loadNewerMessages = useCallback(
    (): void => conversations.loadNewerMessages(activeChatId),
    [activeChatId, conversations.loadNewerMessages],
  );

  const showLatestMessages = useCallback(
    (): void => conversations.openConversation(activeChatId),
    [activeChatId, conversations.openConversation],
  );

  const updateActiveChat = useCallback(
    (changes: ChatChanges): Promise<boolean> =>
      activeChatId ? conversations.update(activeChatId, changes) : Promise.resolve(false),
    [activeChatId, conversations.update],
  );

  const sendMessage = useCallback(
    (text: string): Promise<boolean> =>
      activeChat ? conversations.sendMessage(activeChat.id, text) : Promise.resolve(false),
    [activeChat, conversations.sendMessage],
  );

  const answerPrompt = useCallback(
    (messageId: string | undefined, answer: string): Promise<boolean> =>
      activeChatId && messageId ? conversations.answerPrompt(activeChatId, messageId, answer) : Promise.resolve(false),
    [activeChatId, conversations.answerPrompt],
  );

  const retryMessage = useCallback(
    (messageId: string | undefined): Promise<boolean> => {
      const requestId = messageId ? requestIdOfAssistantMessage(messageId) : null;
      return activeChatId && requestId ? conversations.retryMessage(activeChatId, requestId) : Promise.resolve(false);
    },
    [activeChatId, conversations.retryMessage],
  );

  const abortActiveChat = useCallback(
    (): Promise<ReadonlyArray<QueuedMessage> | null> =>
      activeChatId ? conversations.abort(activeChatId) : Promise.resolve(null),
    [activeChatId, conversations.abort],
  );

  const resolveApproval = useCallback(
    (request: ToolApprovalRequest, answer: ToolApprovalAnswer): Promise<boolean> =>
      conversations.resolveApproval(request, answer),
    [conversations.resolveApproval],
  );

  const updatePreferences = useCallback(
    (next: AppPreferences): void => persistedPreferences.setPreferences(next),
    [persistedPreferences.setPreferences],
  );

  return {
    wisps: conversations.wisps,
    chats: conversations.chats,
    activeChatId,
    activeChat,
    activeTranscript,
    statuses: conversations.statuses,
    activity: conversations.activity,
    workingMembers: conversations.workingMembers,
    conversationErrors: conversations.conversationErrors,
    failedChats,
    acknowledging: conversations.acknowledging,
    approvals: conversations.approvals,
    loading: conversations.loading,
    error: conversations.error,
    migrationNotice: conversations.migrationNotice,
    dismissMigrationNotice: conversations.dismissMigrationNotice,
    preferences,
    persistenceStatus: persistedPreferences.status,
    persistenceError: persistedPreferences.error ?? conversations.error,
    selectChat,
    selectMessage,
    markActiveChatRead,
    loadOlderMessages,
    loadNewerMessages,
    showLatestMessages,
    updateWisp: conversations.updateWisp,
    updateActiveChat,
    sendMessage,
    answerPrompt,
    retryMessage,
    abortActiveChat,
    resolveApproval,
    updatePreferences,
  };
}
