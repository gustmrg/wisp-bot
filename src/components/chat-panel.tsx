import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  ArrowDownIcon,
  MessageSquarePlusIcon,
  PhoneIcon,
  SearchIcon,
  SettingsIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";

import type { Message, WispChatView } from "@/chat-data";
import type { SettingsEntrySection } from "@/components/app-settings-dialog";
import type { ManagedConversationStatus, SingleWispMigrationNotice } from "../../shared/conversations";
import type { QueuedMessage } from "../../shared/message-queue";
import type { ToolApprovalAnswer, ToolApprovalRequest } from "../../shared/tool-policy";
import type { ToolCallVisibility } from "@/lib/app-preferences";
import { isContextMarker, restorableTopic } from "@/lib/context-markers";
import { conversationStarters } from "@/lib/conversation-starters";
import { withDateDividers } from "@/lib/date-dividers";
import { isAttached, type MessageWindow } from "@/lib/message-windows";
import { mainPanel } from "@/lib/ui-classes";
import { cn } from "@/lib/utils";
import { isNeutralColor, wispAccentStyle, wispColor } from "@/lib/wisp-appearance";
import { ChatAvatar, WispAvatar } from "@/components/chat-avatar";
import { CallPill } from "@/components/call-pill";
import { ChatComposer, type VoiceInputSettings } from "@/components/chat-composer";
import { QuickSidebar } from "@/components/quick-sidebar";
import { Button } from "@/components/ui/button";
import { MessageView } from "@/components/message-view";
import { processStatesOf, type ProcessStates } from "@/components/message-steps";
import { PendingMessagesBar } from "@/components/pending-messages-bar";
import type { MessageQueueController } from "@/hooks/use-message-queue";
import type { ScheduledMessagesController } from "@/hooks/use-scheduled-messages";
import { useClock } from "@/hooks/use-clock";
import { useTimeZone } from "@/hooks/use-time-zone";
import { useCallsAvailable, useVoiceCall } from "@/hooks/use-voice-call";
import { zonedDayNumber } from "../../shared/time-zone";
import { ApprovalSummaries } from "@/components/approval-summary";
import { AllowAllApprovals, ToolApprovalCard, type ApprovalAnswer } from "@/components/tool-approval-card";

const NO_MESSAGES: ReadonlyArray<Message> = [];

function sameProcessStates(left: ProcessStates, right: ProcessStates): boolean {
  if (left.size !== right.size) return false;
  for (const [processId, state] of left) if (right.get(processId) !== state) return false;
  return true;
}

const unavailable = async () => "This server cannot do that. Update it first.";
const NO_QUEUE = { update: unavailable, cancel: unavailable };
const NO_SCHEDULE = { update: unavailable, cancel: unavailable, sendNow: unavailable };
/** How close to an end of the transcript, in pixels, the view gets before the next page loads. */
const PAGE_EDGE_DISTANCE = 120;
/** How close to the bottom, in pixels, the view still counts as following the newest messages. */
const FOLLOW_DISTANCE = 24;
/** How long after the person's last wheel, key or scroll a scroll still counts as theirs, in milliseconds. */
const SCROLL_INTENT_MS = 250;

// The flash is drawn over the row, centered on the message rather than on the margin above it.
const messageRow =
  "relative data-[highlighted=true]:after:pointer-events-none data-[highlighted=true]:after:absolute data-[highlighted=true]:after:-inset-x-2 data-[highlighted=true]:after:top-1.5 data-[highlighted=true]:after:-bottom-1.5 data-[highlighted=true]:after:animate-message-highlight data-[highlighted=true]:after:rounded-lg";

/** What the last layout showed, to tell a new message from an older page or a newly opened window. */
interface TranscriptView {
  openKey: string;
  endKey: string;
  lastMessageId: string | undefined;
  attached: boolean;
  firstMessageId: string | undefined;
  firstMessageTop: number;
}

function messageElement(transcript: HTMLElement, messageId: string | undefined): HTMLElement | null {
  if (!messageId) return null;
  for (const element of transcript.querySelectorAll<HTMLElement>("[data-message-id]")) {
    if (element.dataset.messageId === messageId) return element;
  }
  return null;
}

function atBottom(element: HTMLElement): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight <= FOLLOW_DISTANCE;
}

/** The color a conversation takes on: its Wisp's. */
function chatAccentStyle(chat: WispChatView): CSSProperties {
  const color = wispColor(chat.wisp.name, chat.wisp.color);
  return wispAccentStyle(color);
}

/** First messages an empty conversation offers to send when tapped. */
function ChatStarters({
  starters,
  disabled,
  onSend,
}: {
  starters: ReadonlyArray<string>;
  disabled: boolean;
  onSend: (text: string) => void;
}) {
  if (!starters.length) return null;
  return (
    <ul className="chat-starters" aria-label="Suggested messages">
      {starters.map((starter) => (
        <li key={starter}>
          <button type="button" disabled={disabled} onClick={() => onSend(starter)}>
            {starter}
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Three dots in a reply bubble while the Wisp works. */
function ActivityBubble() {
  return (
    <span
      aria-hidden="true"
      className="chat-activity-bubble flex items-center gap-1 rounded-[16px] rounded-bl-[5px] border border-border bg-bubble-in px-3.5 py-3"
    >
      {[0, 200, 400].map((delay) => (
        <span
          key={delay}
          className="chat-activity-dot size-1.5 rounded-full bg-dim animate-typing-dot motion-reduce:animate-none"
          style={{ animationDelay: `${delay}ms` }}
        />
      ))}
    </span>
  );
}

function MigrationNoticeBanner({
  notice,
  onOpenSettings,
  onDismiss,
}: {
  notice: SingleWispMigrationNotice;
  onOpenSettings?: (section: SettingsEntrySection) => void;
  onDismiss: () => void;
}) {
  // What was paused needs a decision first; otherwise the kept skills are there to look at.
  const section = notice.pausedJobCount > 0 ? "jobs" : notice.pausedTriggerCount > 0 ? "automations" : "profile";
  const details: string[] = [];
  if (notice.previousWispCount > 0) {
    const count = notice.previousWispCount;
    details.push(`${count} previous ${count === 1 ? "Wisp" : "Wisps"} exported to ${notice.exportDirectory}/`);
  }
  if (notice.migratedSkillCount > 0) {
    details.push(`${notice.migratedSkillCount} ${notice.migratedSkillCount === 1 ? "skill" : "skills"} kept`);
  }
  if (notice.pausedJobCount > 0 || notice.pausedTriggerCount > 0) {
    const parts: string[] = [];
    if (notice.pausedJobCount > 0) {
      parts.push(`${notice.pausedJobCount} ${notice.pausedJobCount === 1 ? "job" : "jobs"}`);
    }
    if (notice.pausedTriggerCount > 0) {
      parts.push(`${notice.pausedTriggerCount} ${notice.pausedTriggerCount === 1 ? "trigger" : "triggers"}`);
    }
    details.push(`${parts.join(" and ")} paused for review`);
  }
  if (notice.importedProjectCount > 0) {
    details.push(
      `${notice.importedProjectCount} project ${notice.importedProjectCount === 1 ? "folder" : "folders"} imported`,
    );
  }

  return (
    <div
      role="status"
      className="flex flex-none items-start justify-between gap-3 border-b border-border bg-muted/60 px-4 py-2.5 text-xs text-foreground"
    >
      <div className="min-w-0 space-y-0.5">
        <p className="m-0 font-medium">Wisp now uses one unified conversation.</p>
        {details.length > 0 ? <p className="m-0 text-dim">{details.join(" · ")}.</p> : null}
      </div>
      <div className="flex flex-none items-center gap-1.5">
        <Button type="button" variant="outline" size="xs" onClick={() => onOpenSettings?.(section)}>
          Review settings
        </Button>
        <Button type="button" variant="ghost" size="icon-xs" aria-label="Dismiss migration notice" onClick={onDismiss}>
          <XIcon aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

interface ChatPanelProps {
  hidden?: boolean;
  mobile?: boolean;
  chat: WispChatView;
  /** The loaded part of the transcript; undefined until its first page arrives. */
  transcript: MessageWindow | undefined;
  status: ManagedConversationStatus;
  activity?: string;
  error?: string;
  acknowledging: boolean;
  approvals: ReadonlyArray<ToolApprovalRequest>;
  migrationNotice?: SingleWispMigrationNotice | null;
  onDismissMigrationNotice?: () => void;
  onAnswerPrompt: (messageId: string | undefined, answer: string) => void;
  /** Stops the response; may resolve with follow-ups it never read, which go back to the composer. */
  onAbort: () => Promise<ReadonlyArray<QueuedMessage> | null> | void;
  onLoadOlder: () => void;
  onLoadNewer: () => void;
  onShowLatest: () => void;
  onOpenDetails: () => void;
  onOpenSettings?: (section: SettingsEntrySection) => void;
  onOpenSearch?: () => void;
  onConfigure?: () => void;
  onOpenProviders?: () => void;
  voice?: VoiceInputSettings;
  onConfigureVoice?: () => void;
  onRetry: (messageId: string | undefined) => void;
  onResolveApproval: (request: ToolApprovalRequest, answer: ToolApprovalAnswer) => ApprovalAnswer;
  onSend: (text: string) => void;
  /** Scheduled messages; absent when the backend cannot schedule them. */
  scheduledMessages?: ScheduledMessagesController;
  /** Queued messages; absent when the backend has no queue. */
  messageQueue?: MessageQueueController;
  /** Starts a new topic; resolves with an error message, or null. */
  onNewTopic?: (conversationId: string) => Promise<string | null>;
  /** Undoes a new topic started at `at`; resolves with an error message, or null. */
  onRestoreContext?: (conversationId: string, at: string) => Promise<string | null>;
  /** When tool steps show on this device; hidden steps stay in the transcript. */
  toolCalls?: ToolCallVisibility;
}

function ChatPanel({
  hidden = false,
  mobile = false,
  chat,
  transcript,
  status,
  activity,
  error,
  acknowledging,
  approvals,
  migrationNotice,
  onDismissMigrationNotice,
  onAnswerPrompt,
  onAbort,
  onLoadOlder,
  onLoadNewer,
  onShowLatest,
  onOpenDetails,
  onOpenSettings,
  onOpenSearch,
  onConfigure,
  onOpenProviders,
  voice,
  onConfigureVoice,
  onRetry,
  onResolveApproval,
  onSend,
  scheduledMessages,
  messageQueue,
  onNewTopic,
  onRestoreContext,
  toolCalls = "always",
}: ChatPanelProps) {
  const transcriptRef = useRef<HTMLDivElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  // Whether the view keeps the newest messages in view as the transcript changes size. Only the
  // person scrolling stops it: content growing or shrinking under the view does not.
  const following = useRef(true);
  // When the person last scrolled, and whether a finger or the scrollbar is still holding the view.
  const scrollIntent = useRef({ at: Number.NEGATIVE_INFINITY, holding: false });
  // The view is away from the newest messages, so it offers a way back to them.
  const [away, setAway] = useState(false);
  // Something new arrived at the end while the person was reading further up.
  const [unseen, setUnseen] = useState(false);
  const shown = useRef<TranscriptView | null>(null);
  const callsAvailable = useCallsAvailable();
  const voiceCall = useVoiceCall({ deviceId: voice?.deviceId ?? "default", language: voice?.language ?? "auto" });
  const onCall = voiceCall.call?.conversationId === chat.id ? voiceCall.call : null;
  const { end: endCall } = voiceCall;
  // A call belongs to the conversation on screen: switching conversations hangs up.
  // biome-ignore lint/correctness/useExhaustiveDependencies: ends the call when the conversation changes.
  useEffect(() => endCall, [chat.id, endCall]);
  const messages = transcript?.messages ?? NO_MESSAGES;
  const name = chat.wisp.name;
  const timeZone = useTimeZone();
  const clockNow = useClock(60_000);
  const todayDay = useMemo(() => zonedDayNumber(clockNow, timeZone), [clockNow, timeZone]);
  const visibleMessages = useMemo(
    () =>
      messages.filter(
        (message) =>
          !isContextMarker(message) &&
          !(
            toolCalls !== "always" &&
            message.type === "incoming" &&
            message.steps?.length &&
            !message.text &&
            (toolCalls === "never" || message.status !== "streaming")
          ),
      ),
    [messages, toolCalls],
  );
  const transcriptMessages = useMemo(
    () => withDateDividers(visibleMessages, todayDay, timeZone),
    [visibleMessages, todayDay, timeZone],
  );
  const scheduleMessage = scheduledMessages?.available ? scheduledMessages.schedule : undefined;
  const handleSchedule = useMemo(
    () => (scheduleMessage ? (text: string, at: Date) => scheduleMessage(chat.id, text, at) : undefined),
    [scheduleMessage, chat.id],
  );
  const handleNewTopic = useMemo(() => (onNewTopic ? () => onNewTopic(chat.id) : undefined), [onNewTopic, chat.id]);
  const latestProcessStates = useMemo(() => processStatesOf(messages), [messages]);
  const shownProcessStates = useRef(latestProcessStates);
  if (!sameProcessStates(shownProcessStates.current, latestProcessStates)) {
    shownProcessStates.current = latestProcessStates;
  }
  const processStates = shownProcessStates.current;
  const handlers = useRef({ onAnswerPrompt, onRetry, restore });
  handlers.current = { onAnswerPrompt, onRetry, restore };
  const answerPrompt = useCallback(
    (messageId: string | undefined, answer: string) => handlers.current.onAnswerPrompt(messageId, answer),
    [],
  );
  const retry = useCallback((messageId: string | undefined) => handlers.current.onRetry(messageId), []);
  const restoreContext = useCallback(() => void handlers.current.restore(), []);
  const working = status === "working";
  const attached = !transcript || isAttached(transcript);
  const targetMessageId = transcript?.targetMessageId;
  const firstMessageId = messages[0]?.id;
  const lastMessage = messages.at(-1);
  const failed = lastMessage?.type === "incoming" && lastMessage.status === "failed";
  const subline = approvals.length
    ? { tone: "approval", text: "Waiting for your approval" }
    : working
      ? { tone: "working", text: activity ?? "Working…" }
      : failed
        ? { tone: "error", text: "Couldn't reply" }
        : { tone: undefined, text: chat.wisp.role };
  const avatarState = approvals.length ? "approval" : working ? "working" : failed ? "error" : "idle";
  const introducing =
    Boolean(transcript) &&
    !transcript?.loading &&
    !transcript?.olderCursor &&
    !transcript?.newerCursor &&
    messages.every((message) => message.type === "time") &&
    !working;
  const startersReady = status === "idle" && !acknowledging;
  const writing = messages.filter(
    (message) =>
      message.type === "incoming" &&
      Boolean(message.text.trim()) &&
      (message.status === "streaming" || (message === lastMessage && message.status !== "complete")),
  );
  const responding = writing.length > 0;
  const reportActivity = attached && working && !responding;
  const showActivity = reportActivity && !approvals.length;
  const openKey = transcript && !hidden ? `${chat.id}:${transcript.epoch}` : null;
  const endMessage = visibleMessages.at(-1);
  const lastSteps = endMessage?.type === "incoming" ? (endMessage.steps?.length ?? 0) : 0;
  const endKey = `${endMessage?.id}:${endMessage && "text" in endMessage ? endMessage.text.length : 0}:${lastSteps}:${working}`;
  const canLoadOlder = Boolean(transcript?.olderCursor) && !transcript?.loading;
  const canLoadNewer = Boolean(transcript?.newerCursor) && !transcript?.loading;
  const restorable = useMemo(
    () => (onRestoreContext && attached ? restorableTopic(messages) : null),
    [onRestoreContext, attached, messages],
  );
  const [restoring, setRestoring] = useState(false);
  const [startingTopic, setStartingTopic] = useState(false);
  const [actionFailure, setActionFailure] = useState<{ chatId: string; message: string } | null>(null);
  const canRestore = Boolean(restorable) && status === "idle" && !acknowledging && !restoring;

  async function restore(): Promise<void> {
    if (!onRestoreContext || !restorable || !canRestore) return;
    const chatId = chat.id;
    setRestoring(true);
    setActionFailure(null);
    const failure = await onRestoreContext(chatId, restorable.at);
    setRestoring(false);
    if (failure) setActionFailure({ chatId, message: failure });
  }

  async function startTopicFromHeader(): Promise<void> {
    if (!handleNewTopic || startingTopic || working || acknowledging) return;
    const chatId = chat.id;
    setStartingTopic(true);
    setActionFailure(null);
    const failure = await handleNewTopic();
    setStartingTopic(false);
    if (failure) setActionFailure({ chatId, message: failure });
  }

  const send = useCallback(
    (text: string) => {
      setActionFailure(null);
      onSend(text);
    },
    [onSend],
  );

  function follow(value: boolean): void {
    following.current = value;
    setAway(!value);
    if (value) setUnseen(false);
  }

  function noteScrollIntent(): void {
    scrollIntent.current.at = performance.now();
  }

  function holdScroll(): void {
    scrollIntent.current.holding = true;
    noteScrollIntent();
    window.addEventListener(
      "pointerup",
      () => {
        scrollIntent.current.holding = false;
        noteScrollIntent();
      },
      { once: true },
    );
  }

  function handleScroll(): void {
    const element = transcriptRef.current;
    if (!element) return;
    const intent = scrollIntent.current;
    const now = performance.now();
    const byPerson = intent.holding || now - intent.at <= SCROLL_INTENT_MS;
    const bottom = atBottom(element);
    if (byPerson) {
      intent.at = now;
      follow(bottom);
    } else if (bottom) {
      follow(true);
    } else if (following.current && shown.current?.attached) {
      element.scrollTop = element.scrollHeight;
    }
    loadPageAtEdge();
  }

  function showLatest(): void {
    const element = transcriptRef.current;
    if (!attached || !element) {
      onShowLatest();
      return;
    }
    element.scrollTop = element.scrollHeight;
    follow(true);
  }

  function loadPageAtEdge(): void {
    const element = transcriptRef.current;
    if (!element || !openKey) return;
    if (canLoadOlder && element.scrollTop <= PAGE_EDGE_DISTANCE) {
      if (shown.current) {
        shown.current.firstMessageTop = messageElement(element, shown.current.firstMessageId)?.offsetTop ?? 0;
      }
      onLoadOlder();
    } else if (canLoadNewer && element.scrollHeight - element.scrollTop - element.clientHeight <= PAGE_EDGE_DISTANCE) {
      onLoadNewer();
    }
  }

  // Runs when the transcript's content changes, not on every render: a page
  // that failed to load must not be requested again until the user scrolls.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above; the rest is read fresh on those changes.
  useLayoutEffect(() => {
    const element = transcriptRef.current;
    if (!element || !openKey) {
      shown.current = null;
      return;
    }
    const previous = shown.current;
    const windowChanged = previous?.openKey !== openKey;
    const firstMessageChanged = !windowChanged && previous.firstMessageId !== firstMessageId;
    if (windowChanged) {
      const target = messageElement(element, targetMessageId);
      element.scrollTop = target
        ? target.offsetTop - (element.clientHeight - target.offsetHeight) / 2
        : element.scrollHeight;
      follow(atBottom(element));
      setUnseen(false);
    } else {
      const anchor = firstMessageChanged ? messageElement(element, previous.firstMessageId) : null;
      if (anchor) element.scrollTop += anchor.offsetTop - previous.firstMessageTop;
      if (attached && previous.attached && previous.endKey !== endKey) {
        const sent = lastMessage?.id !== previous.lastMessageId && lastMessage?.type === "outgoing";
        if (sent) follow(true);
        if (following.current) element.scrollTop = element.scrollHeight;
        else setUnseen(true);
      }
    }
    const firstMessageTop =
      windowChanged || firstMessageChanged
        ? (messageElement(element, firstMessageId)?.offsetTop ?? 0)
        : previous.firstMessageTop;
    shown.current = {
      openKey,
      endKey,
      lastMessageId: lastMessage?.id,
      attached,
      firstMessageId,
      firstMessageTop,
    };
    loadPageAtEdge();
  }, [openKey, endKey, attached, firstMessageId]);

  useEffect(() => {
    const element = transcriptRef.current;
    const content = messagesRef.current;
    if (!element || !content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (shown.current?.attached && following.current) element.scrollTop = element.scrollHeight;
    });
    observer.observe(element);
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  const floatingButton =
    "size-9 rounded-full border border-black/[0.06] bg-background/80 shadow-xs backdrop-blur-md hover:bg-background dark:border-white/[0.08] dark:bg-background/75 dark:hover:bg-background";

  return (
    <div hidden={hidden} className={cn("flex min-h-0 min-w-0 flex-1 overflow-hidden", hidden && "hidden")}>
      {!mobile ? (
        <QuickSidebar
          wispName={name}
          canStartTopic={Boolean(handleNewTopic) && !working && !acknowledging && !startingTopic}
          onNewTopic={handleNewTopic ? () => void startTopicFromHeader() : undefined}
          onOpenSearch={onOpenSearch}
          canStartCall={callsAvailable && !onCall}
          onStartCall={() => void voiceCall.start(chat.id)}
          onOpenSettings={onOpenSettings}
        />
      ) : null}
      <main
        className={cn(mainPanel, "chat-panel relative")}
        style={chatAccentStyle(chat)}
        data-accent=""
        data-neutral-accent={isNeutralColor(wispColor(chat.wisp.name, chat.wisp.color)) || undefined}
      >
        <h1 className="sr-only">{name}</h1>
        <div className="chat-ambient" data-tone={subline.tone} aria-hidden="true" />

        {migrationNotice && onDismissMigrationNotice ? (
          <div className="relative z-30 flex-none">
            <MigrationNoticeBanner
              notice={migrationNotice}
              onOpenSettings={onOpenSettings}
              onDismiss={onDismissMigrationNotice}
            />
          </div>
        ) : null}

        <div className="relative flex min-h-0 flex-1 flex-col">
          {mobile ? (
            <div className="pointer-events-none absolute top-3 left-3 z-20 flex items-center gap-1.5">
              {onOpenSearch ? (
                <Button
                  className={cn(floatingButton, "pointer-events-auto")}
                  variant="ghost"
                  size="icon-sm"
                  type="button"
                  aria-label="Search messages"
                  title="Search messages"
                  onClick={onOpenSearch}
                >
                  <SearchIcon aria-hidden="true" />
                </Button>
              ) : null}
              {handleNewTopic ? (
                <Button
                  className={cn(floatingButton, "pointer-events-auto")}
                  variant="ghost"
                  size="icon-sm"
                  type="button"
                  disabled={working || acknowledging || startingTopic}
                  aria-label="New topic"
                  title="New topic"
                  onClick={() => void startTopicFromHeader()}
                >
                  <MessageSquarePlusIcon aria-hidden="true" />
                </Button>
              ) : null}
              {callsAvailable && !onCall ? (
                <Button
                  className={cn(floatingButton, "pointer-events-auto")}
                  variant="ghost"
                  size="icon-sm"
                  type="button"
                  aria-label={`Call ${name}`}
                  title={`Call ${name}`}
                  onClick={() => void voiceCall.start(chat.id)}
                >
                  <PhoneIcon aria-hidden="true" />
                </Button>
              ) : null}
              {onOpenSettings ? (
                <Button
                  className={cn(floatingButton, "pointer-events-auto")}
                  variant="ghost"
                  size="icon-sm"
                  type="button"
                  aria-label="Open app settings"
                  title="App settings"
                  onClick={() => onOpenSettings("general")}
                >
                  <SettingsIcon aria-hidden="true" />
                </Button>
              ) : null}
            </div>
          ) : null}

          {!introducing ? (
            <div className="chat-floating-wisp pointer-events-none absolute inset-x-0 top-3 z-20 flex flex-col items-center gap-1.5">
              <div
                className="chat-floating-wisp-orb pointer-events-auto relative flex size-12 items-center justify-center rounded-full border border-black/[0.06] bg-background/80 shadow-sm backdrop-blur-md dark:border-white/[0.08] dark:bg-background/75"
                title={subline.text ? `${name} — ${subline.text}` : name}
              >
                <span className="wisp-halo chat-floating-wisp-halo" data-state={avatarState}>
                  <ChatAvatar chat={chat} state={avatarState === "working" ? "idle" : avatarState} />
                </span>
              </div>
              {subline.tone ? (
                <p
                  className="chat-subline chat-floating-status pointer-events-auto flex max-w-[260px] items-center gap-1.5 rounded-full border border-black/[0.06] bg-background/85 px-2.5 py-0.5 text-xs shadow-xs backdrop-blur-md dark:border-white/[0.08] dark:bg-background/80"
                  data-tone={subline.tone}
                >
                  {subline.tone === "working" ? <span className="chat-subline-pulse" aria-hidden="true" /> : null}
                  <span className="truncate">{subline.text}</span>
                </p>
              ) : null}
            </div>
          ) : null}

          <div className="pointer-events-none absolute top-3 right-3.5 z-20 flex items-center gap-1.5">
            {chat.wisp.memoryOff ? (
              <button
                type="button"
                className="pointer-events-auto rounded-full border border-black/[0.06] bg-background/80 px-2.5 py-1 text-xs text-muted-foreground shadow-xs backdrop-blur-md hover:bg-background dark:border-white/[0.08] dark:bg-background/75"
                title="Your Wisp doesn't read or save memory. Turn it on in Settings → Profile & memory."
                onClick={() => onOpenSettings?.("profile")}
              >
                Memory off
              </button>
            ) : null}
            <Button
              className={cn(floatingButton, "pointer-events-auto")}
              variant="ghost"
              size="icon-sm"
              type="button"
              aria-label="Open Wisp settings"
              title="Wisp settings"
              onClick={onOpenDetails}
            >
              <SlidersHorizontalIcon aria-hidden="true" />
            </Button>
          </div>

          <div
            className="chat-transcript relative min-h-0 flex-1 overflow-x-hidden overflow-y-auto outline-none [overflow-anchor:none]"
            ref={transcriptRef}
            tabIndex={0}
            aria-label={`${name} conversation`}
            onScroll={handleScroll}
            onWheel={noteScrollIntent}
            onKeyDown={noteScrollIntent}
            onTouchStart={() => {
              scrollIntent.current.holding = true;
              noteScrollIntent();
            }}
            onTouchEnd={() => {
              scrollIntent.current.holding = false;
              noteScrollIntent();
            }}
            onTouchCancel={() => {
              scrollIntent.current.holding = false;
              noteScrollIntent();
            }}
            onPointerDown={(event) => {
              if (event.target === event.currentTarget && event.pointerType === "mouse") holdScroll();
            }}
          >
            <div
              ref={messagesRef}
              className={cn(
                "chat-messages mx-auto flex w-full max-w-[1400px] flex-col px-3.5 pb-[22px]",
                introducing ? "pt-4" : "pt-[76px]",
              )}
              role="log"
              aria-live="polite"
              aria-busy={transcript?.loading ?? true}
            >
              {introducing ? (
                <section className="chat-intro" aria-label={`About ${name}`}>
                  <span className="chat-intro-wisp">
                    <WispAvatar wisp={chat.wisp} size="xl" />
                  </span>
                  <h2>{`Hi, I'm ${name}`}</h2>
                  {chat.wisp.role ? <p className="chat-intro-role">{chat.wisp.role}</p> : null}
                  <ChatStarters starters={conversationStarters()} disabled={!startersReady} onSend={onSend} />
                </section>
              ) : null}
              {(introducing ? [] : transcriptMessages).map((message, index) => {
                const previous = transcriptMessages[index - 1];
                return (
                  <div
                    key={message.id ?? `${chat.id}-${message.type}-${index}`}
                    className={messageRow}
                    data-message-id={message.id}
                    data-highlighted={(message.id !== undefined && message.id === targetMessageId) || undefined}
                  >
                    <MessageView
                      message={message}
                      dense={message.type === "outgoing" && previous?.type === "outgoing"}
                      fileMentions
                      onAnswer={answerPrompt}
                      onRetry={retry}
                      onRestoreContext={
                        canRestore && message.id !== undefined && message.id === restorable?.messageId
                          ? restoreContext
                          : undefined
                      }
                      processStates={processStates}
                      conversationId={chat.id}
                    />
                  </div>
                );
              })}
              {!attached ? null : mobile ? (
                <ApprovalSummaries
                  requests={approvals}
                  chatOf={() => chat}
                  wisps={{ [chat.wisp.id]: chat.wisp }}
                  onResolve={onResolveApproval}
                />
              ) : (
                approvals.map((request) => (
                  <ToolApprovalCard
                    key={request.approvalId}
                    request={request}
                    wispName={name}
                    onResolve={(answer) => onResolveApproval(request, answer)}
                  />
                ))
              )}
              {showActivity ? (
                <div role="status" className="chat-activity mt-3 flex flex-col items-start gap-3 text-dim text-sm">
                  <ActivityBubble />
                  <span className="sr-only">{activity ?? `${name} is working…`}</span>
                </div>
              ) : reportActivity ? (
                <div role="status" className="sr-only">
                  {subline.text}
                </div>
              ) : null}
            </div>
          </div>
          {attached && !away && !unseen ? null : (
            <Button
              className="chat-jump absolute bottom-3 left-1/2 size-9 -translate-x-1/2 rounded-full bg-background shadow-md dark:bg-popover dark:hover:bg-muted"
              variant="outline"
              size="icon"
              type="button"
              aria-label={unseen ? "Jump to latest, new messages below" : "Jump to latest"}
              title="Jump to latest"
              data-unseen={unseen || undefined}
              onClick={showLatest}
            >
              <ArrowDownIcon aria-hidden="true" />
            </Button>
          )}
        </div>

        {attached ? (
          <div className="chat-pending flex-none px-3">
            <AllowAllApprovals requests={approvals} onAllow={(request) => onResolveApproval(request, "allow_once")} />
          </div>
        ) : null}
        {scheduledMessages?.available || messageQueue?.available ? (
          <div className="chat-pending flex-none px-3">
            <PendingMessagesBar
              queued={
                messageQueue?.available
                  ? messageQueue.messages.filter(({ conversationId }) => conversationId === chat.id)
                  : []
              }
              scheduled={
                scheduledMessages?.available
                  ? scheduledMessages.messages.filter(({ conversationId }) => conversationId === chat.id)
                  : []
              }
              queue={messageQueue ?? NO_QUEUE}
              schedule={scheduledMessages ?? NO_SCHEDULE}
            />
          </div>
        ) : null}
        {voiceCall.error ? (
          <div className="chat-composer flex-none px-3">
            <div
              role="alert"
              className="mb-2 flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-sm text-destructive"
            >
              <span className="min-w-0 flex-1">{voiceCall.error}</span>
              <Button variant="ghost" size="sm" type="button" onClick={voiceCall.dismissError}>
                Dismiss
              </Button>
            </div>
          </div>
        ) : null}
        {onCall ? (
          <CallPill
            call={onCall}
            wispName={name}
            level={voiceCall.level}
            onInterrupt={voiceCall.interrupt}
            onToggleMute={voiceCall.toggleMute}
            onEnd={voiceCall.end}
          />
        ) : (
          <ChatComposer
            key={chat.id}
            chat={chat}
            status={status}
            error={(actionFailure?.chatId === chat.id ? actionFailure.message : undefined) ?? error}
            acknowledging={acknowledging}
            onConfigure={onConfigure}
            onOpenProviders={onOpenProviders}
            voice={voice}
            voiceShortcutEnabled={!hidden}
            onConfigureVoice={onConfigureVoice}
            onAbort={onAbort}
            onSend={send}
            onSchedule={handleSchedule}
            onNewTopic={handleNewTopic}
            onUndoNewTopic={canRestore && !restorable?.messageId ? restoreContext : undefined}
            autoFocus={!mobile && !hidden}
            enterToSend={!mobile}
            mobile={mobile}
          />
        )}
      </main>
    </div>
  );
}

export { ChatPanel };
export type { ChatPanelProps };
