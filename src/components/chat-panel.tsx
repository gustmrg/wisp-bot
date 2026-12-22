import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { ArrowDownIcon, ChevronLeftIcon, PhoneIcon, SettingsIcon } from "lucide-react";

import type { ChatView, Message, Wisp, WispCollection } from "@/chat-data";
import type { ManagedConversationStatus } from "../../shared/conversations";
import type { QueuedMessage } from "../../shared/message-queue";
import type { ToolApprovalAnswer, ToolApprovalRequest } from "../../shared/tool-policy";
import type { ToolCallVisibility } from "@/lib/app-preferences";
import { approvalWispName, chatName } from "@/lib/chat-schema";
import { isContextMarker, restorableTopic } from "@/lib/context-markers";
import { circleStarters, conversationStarters } from "@/lib/conversation-starters";
import { withDateDividers } from "@/lib/date-dividers";
import { CircleChangeGroup, circleChangeRuns } from "@/components/circle-change-notice";
import { isAttached, type MessageWindow } from "@/lib/message-windows";
import { mainPanel } from "@/lib/ui-classes";
import { crownedLeadId, LeadCrown, LeadMark } from "@/components/lead-crown";
import { cn } from "@/lib/utils";
import { DEFAULT_WISP_APPEARANCE } from "../../shared/wisp-appearance";
import { isNeutralColor, wispAccentStyle, wispColor } from "@/lib/wisp-appearance";
import { ChatAvatar, WispAvatar } from "@/components/chat-avatar";
import { CallPill } from "@/components/call-pill";
import { ChatComposer, type VoiceInputSettings } from "@/components/chat-composer";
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
const NO_MEMBERS: ReadonlyArray<Wisp> = [];
const NO_WISPS: WispCollection = {};
/** How a deleted Wisp is drawn: gray, in the default shape. */
const DELETED_WISP_COLOR = "#8e8e8e";

/** A reply's author whose Wisp no longer exists, under the name the reply was written with. */
function deletedAuthor(id: string, name: string | undefined): Wisp {
  return {
    id,
    name: name ?? "Deleted Wisp",
    role: "",
    soul: "",
    appearance: DEFAULT_WISP_APPEARANCE,
    color: DELETED_WISP_COLOR,
  };
}
/** The same object for the same deleted author, as `MessageView` needs of its props. */
function deletedAuthorOf(known: Map<string, Wisp>, id: string, name: string | undefined): Wisp {
  const key = `${id}
${name ?? ""}`;
  let author = known.get(key);
  if (!author) {
    author = deletedAuthor(id, name);
    known.set(key, author);
  }
  return author;
}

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

/** The color a conversation takes on: its Wisp's. A circle has none. */
function chatAccentStyle(chat: ChatView): CSSProperties | undefined {
  if (chat.kind !== "wisp") return undefined;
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

const NO_WORKERS: ReadonlyArray<string> = [];

/**
 * The member whose reply is the last message on screen, if any. A reply that
 * has only started has nothing to show yet, so it does not count.
 */
function lastShownAuthor(messages: ReadonlyArray<Message>): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.type === "incoming" && !message.text.trim() && !message.steps?.length) continue;
    return message.type === "incoming" ? message.authorId : undefined;
  }
  return undefined;
}

/** Three dots in a reply bubble while a Wisp works; a circle's member tints it with its color. */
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

interface ChatPanelProps {
  hidden?: boolean;
  onBack?: () => void;
  chat: ChatView;
  /** Every Wisp, so a circle's replies from Wisps no longer in it keep their names. */
  wisps?: WispCollection;
  /** The loaded part of the transcript; undefined until its first page arrives. */
  transcript: MessageWindow | undefined;
  status: ManagedConversationStatus;
  activity?: string;
  /** In a circle, the members whose turns are running, each shown working under its name. */
  workingMembers?: ReadonlyArray<string>;
  error?: string;
  acknowledging: boolean;
  approvals: ReadonlyArray<ToolApprovalRequest>;
  onAnswerPrompt: (messageId: string | undefined, answer: string) => void;
  /** Stops the response; may resolve with follow-ups it never read, which go back to the composer. */
  onAbort: () => Promise<ReadonlyArray<QueuedMessage> | null> | void;
  onLoadOlder: () => void;
  onLoadNewer: () => void;
  onShowLatest: () => void;
  onOpenDetails: () => void;
  /** Opens a Wisp's own conversation with its settings, from a mention of it in a circle. */
  onOpenWisp?: (wispId: string) => void;
  onConfigure?: () => void;
  onOpenProviders?: () => void;
  voice?: VoiceInputSettings;
  onConfigureVoice?: () => void;
  onRetry: (messageId: string | undefined) => void;
  onResolveApproval: (request: ToolApprovalRequest, answer: ToolApprovalAnswer) => ApprovalAnswer;
  onSend: (text: string) => void;
  /** Scheduled messages for every Wisp; absent when the backend cannot schedule them. */
  scheduledMessages?: ScheduledMessagesController;
  /** Messages waiting for every Wisp; absent when the backend has no queue. */
  messageQueue?: MessageQueueController;
  /** Starts a new topic in a Wisp or a circle; resolves with an error message, or null. */
  onNewTopic?: (conversationId: string) => Promise<string | null>;
  /** Undoes a Wisp's new topic started at `at`; resolves with an error message, or null. */
  onRestoreContext?: (conversationId: string, at: string) => Promise<string | null>;
  /** The person has no other Wisp, so an empty conversation suggests building the team first. */
  soleWisp?: boolean;
  /** When tool steps show on this device; hidden steps stay in the transcript. */
  toolCalls?: ToolCallVisibility;
}

function ChatPanel({
  hidden = false,
  onBack,
  chat,
  wisps = NO_WISPS,
  transcript,
  status,
  activity,
  workingMembers = NO_WORKERS,
  error,
  acknowledging,
  approvals,
  onAnswerPrompt,
  onAbort,
  onLoadOlder,
  onLoadNewer,
  onShowLatest,
  onOpenDetails,
  onOpenWisp,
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
  soleWisp = false,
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
  const titleRef = useRef<HTMLHeadingElement>(null);
  const shown = useRef<TranscriptView | null>(null);
  const callsAvailable = useCallsAvailable();
  const voiceCall = useVoiceCall({ deviceId: voice?.deviceId ?? "default", language: voice?.language ?? "auto" });
  const onCall = voiceCall.call?.conversationId === chat.id ? voiceCall.call : null;
  const { end: endCall } = voiceCall;
  // A call belongs to the conversation on screen: opening another one hangs up.
  // biome-ignore lint/correctness/useExhaustiveDependencies: ends the call when the conversation changes.
  useEffect(() => endCall, [chat.id, endCall]);
  const mobile = Boolean(onBack);
  const focusChatId = mobile && !hidden ? chat.id : null;
  const messages = transcript?.messages ?? NO_MESSAGES;
  const members = chat.kind === "circle" ? chat.members : NO_MEMBERS;
  const leadId = chat.kind === "circle" ? crownedLeadId(chat.memberIds) : undefined;
  // Wisps that replied here but have since left the circle, as a key that changes only when they do.
  // A Wisp's own conversation records its replies' author too, but has no circle to leave.
  const formerMemberIds = useMemo(
    () =>
      chat.kind !== "circle"
        ? ""
        : [
            ...new Set(
              messages.flatMap((message) =>
                message.type === "incoming" && message.authorId && !members.some(({ id }) => id === message.authorId)
                  ? [message.authorId]
                  : [],
              ),
            ),
          ].join(" "),
    [chat.kind, members, messages],
  );
  // Everyone who took part: replies keep their author, and mentions of a former member stay set apart.
  const participants = useMemo(() => {
    const former = formerMemberIds ? formerMemberIds.split(" ").flatMap((id) => (wisps[id] ? [wisps[id]] : [])) : [];
    return former.length ? [...members, ...former] : members;
  }, [members, formerMemberIds, wisps]);
  // The latest handler, so the mentions, and the Markdown rendered with them, change only with the participants.
  const openWisp = useRef(onOpenWisp);
  openWisp.current = onOpenWisp;
  const canOpenWisp = Boolean(onOpenWisp);
  const mentions = useMemo(
    () =>
      participants.length
        ? {
            members: participants,
            onOpenWisp: canOpenWisp ? (wispId: string) => openWisp.current?.(wispId) : undefined,
          }
        : undefined,
    [participants, canOpenWisp],
  );
  const name = chatName(chat);
  const timeZone = useTimeZone();
  const clockNow = useClock(60_000);
  const todayDay = useMemo(() => zonedDayNumber(clockNow, timeZone), [clockNow, timeZone]);
  // A group of steps streams until the reply writes on after it or the turn ends. A Wisp's own
  // conversation does not show where its context changed; a circle's lines say where every member's starts.
  const hideMarkers = chat.kind === "wisp";
  const visibleMessages = useMemo(
    () =>
      toolCalls === "always" && !hideMarkers
        ? messages
        : messages.filter(
            (message) =>
              !(hideMarkers && isContextMarker(message)) &&
              !(
                toolCalls !== "always" &&
                message.type === "incoming" &&
                message.steps?.length &&
                !message.text &&
                (toolCalls === "never" || message.status !== "streaming")
              ),
          ),
    [messages, toolCalls, hideMarkers],
  );
  const transcriptMessages = useMemo(
    () => withDateDividers(visibleMessages, todayDay, timeZone),
    [visibleMessages, todayDay, timeZone],
  );
  const changeRuns = useMemo(() => circleChangeRuns(transcriptMessages), [transcriptMessages]);
  const scheduleMessage = scheduledMessages?.available ? scheduledMessages.schedule : undefined;
  const handleSchedule = useMemo(
    () => (scheduleMessage ? (text: string, at: Date) => scheduleMessage(chat.id, text, at) : undefined),
    [scheduleMessage, chat.id],
  );
  const handleNewTopic = useMemo(() => (onNewTopic ? () => onNewTopic(chat.id) : undefined), [onNewTopic, chat.id]);
  // What a message is rendered with stays the same object until it changes, so a reply
  // streaming in renders only itself (see `MessageView`).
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
  const deletedAuthors = useRef(new Map<string, Wisp>());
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
        : {
            tone: undefined,
            text: chat.kind === "wisp" ? chat.wisp.role : members.map((member) => member.name).join(", "),
          };
  const avatarState = approvals.length ? "approval" : working ? "working" : failed ? "error" : "idle";
  // A conversation with nothing said yet introduces its Wisp or circle and offers first messages to send.
  // Circles created by earlier versions hold a line that marks their beginning, which the introduction replaces.
  const introducing =
    Boolean(transcript) &&
    !transcript?.loading &&
    !transcript?.olderCursor &&
    !transcript?.newerCursor &&
    messages.every((message) => message.type === "time" || message.type === "circle_change") &&
    !working;
  const startersReady = status === "idle" && !acknowledging;
  // A complete reply part followed by more work is text the Wisp wrote before
  // using a tool, so the activity indicator stays visible below it.
  const writing = messages.filter(
    (message) =>
      message.type === "incoming" &&
      Boolean(message.text.trim()) &&
      (message.status === "streaming" || (message === lastMessage && message.status !== "complete")),
  );
  const responding = writing.length > 0;
  // In a circle each working member types under its name and in its color, as its reply will appear, until
  // its reply shows; members work side by side. Until a member's turn starts, the bubble belongs to no one.
  const workers =
    chat.kind === "circle"
      ? workingMembers.flatMap((wispId) => participants.find((member) => member.id === wispId) ?? [])
      : [];
  const typing = workers.filter(
    (worker) => !writing.some((message) => message.type === "incoming" && message.authorId === worker.id),
  );
  const reportActivity = attached && working && (workers.length ? typing.length > 0 : !responding);
  // While an approval waits, the Wisp is doing nothing until the person answers.
  const showActivity = reportActivity && !approvals.length;
  const lastAuthorId = lastShownAuthor(visibleMessages);
  const openKey = transcript && !hidden ? `${chat.id}:${transcript.epoch}` : null;
  // Steps arrive in a message of their own, so a new one moves the end as text does, unless it is hidden.
  const endMessage = visibleMessages.at(-1);
  const lastSteps = endMessage?.type === "incoming" ? (endMessage.steps?.length ?? 0) : 0;
  const endKey = `${endMessage?.id}:${endMessage && "text" in endMessage ? endMessage.text.length : 0}:${lastSteps}:${working}`;
  const canLoadOlder = Boolean(transcript?.olderCursor) && !transcript?.loading;
  const canLoadNewer = Boolean(transcript?.newerCursor) && !transcript?.loading;
  // Only the newest messages can tell which new topic is the latest.
  const restorable = useMemo(
    () => (chat.kind === "wisp" && onRestoreContext && attached ? restorableTopic(messages) : null),
    [chat.kind, onRestoreContext, attached, messages],
  );
  const [restoring, setRestoring] = useState(false);
  const [restoreFailure, setRestoreFailure] = useState<{ chatId: string; message: string } | null>(null);
  const canRestore = Boolean(restorable) && status === "idle" && !acknowledging && !restoring;

  async function restore(): Promise<void> {
    if (!onRestoreContext || !restorable || !canRestore) return;
    const chatId = chat.id;
    setRestoring(true);
    setRestoreFailure(null);
    const failure = await onRestoreContext(chatId, restorable.at);
    setRestoring(false);
    if (failure) setRestoreFailure({ chatId, message: failure });
  }
  const send = useCallback(
    (text: string) => {
      setRestoreFailure(null);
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
      // A scroll that keeps going, like a fling or a held key, stays theirs.
      intent.at = now;
      follow(bottom);
    } else if (bottom) {
      follow(true);
    } else if (following.current && shown.current?.attached) {
      // The view moved without the person: put the newest messages back in view.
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
      // A window opened, or shown again: go to the message it was opened on, else to the newest.
      const target = messageElement(element, targetMessageId);
      element.scrollTop = target
        ? target.offsetTop - (element.clientHeight - target.offsetHeight) / 2
        : element.scrollHeight;
      follow(atBottom(element));
      setUnseen(false);
    } else {
      // An older page arrived above: keep the message that was first where it is.
      const anchor = firstMessageChanged ? messageElement(element, previous.firstMessageId) : null;
      if (anchor) element.scrollTop += anchor.offsetTop - previous.firstMessageTop;
      // Only a change at the end of an attached window is a new message; a newer page is not.
      if (attached && previous.attached && previous.endKey !== endKey) {
        // The person's own message always shows, and the view follows the reply from there;
        // anything else only while they follow along.
        const sent = lastMessage?.id !== previous.lastMessageId && lastMessage?.type === "outgoing";
        if (sent) follow(true);
        if (following.current) element.scrollTop = element.scrollHeight;
        else setUnseen(true);
      }
    }
    // Only measure the top anchor when the window or first message changed, avoiding
    // a querySelectorAll + forced synchronous reflow on every streamed text delta.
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

  // Content can grow without a new message (approvals, activity, images), and the
  // view can shrink (the composer, the pending bar, a mobile keyboard): either way,
  // a view that was at the newest messages stays there.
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

  useEffect(() => {
    if (focusChatId) titleRef.current?.focus();
  }, [focusChatId]);

  return (
    <main
      hidden={hidden}
      className={cn(mainPanel, "chat-panel relative", hidden && "hidden")}
      style={chatAccentStyle(chat)}
      data-accent={chat.kind === "wisp" || undefined}
      data-neutral-accent={
        (chat.kind === "wisp" && isNeutralColor(wispColor(chat.wisp.name, chat.wisp.color))) || undefined
      }
    >
      <div className="chat-ambient" data-tone={subline.tone} aria-hidden="true" />
      <header className="chat-header relative flex h-[52px] flex-none items-center justify-between border-b border-black/[0.035] px-3.5 dark:border-white/[0.035]">
        {onBack ? (
          <Button
            className="chat-back"
            variant="ghost"
            size="icon"
            type="button"
            aria-label="Back to conversations"
            onClick={onBack}
          >
            <ChevronLeftIcon aria-hidden="true" />
          </Button>
        ) : null}
        <div className="chat-heading inline-flex min-w-0 items-center gap-2 rounded-lg p-1">
          <span
            className="wisp-halo"
            data-state={avatarState}
            data-shape={chat.kind === "circle" ? "square" : undefined}
          >
            <ChatAvatar chat={chat} state={avatarState === "working" ? "idle" : avatarState} />
          </span>
          <div className="min-w-0">
            <h1 ref={titleRef} tabIndex={-1} className="block truncate font-semibold leading-tight outline-none">
              {name}
            </h1>
            {subline.text ? (
              // The text truncates on its own, so the line does not clip the pulse around its dot.
              <p className="chat-subline flex min-w-0 items-center gap-1.5 text-xs" data-tone={subline.tone}>
                {subline.tone === "working" ? <span className="chat-subline-pulse" aria-hidden="true" /> : null}
                <span className="truncate">
                  {leadId && !subline.tone
                    ? members.map((member, index) => (
                        <Fragment key={member.id}>
                          {index ? ", " : null}
                          {member.name}
                          {member.id === leadId ? (
                            <LeadMark className="ml-0.5 inline-block size-2.5 align-[-1px]" />
                          ) : null}
                        </Fragment>
                      ))
                    : subline.text}
                </span>
              </p>
            ) : null}
          </div>
        </div>
        <div className="flex flex-none items-center gap-2">
          {chat.kind === "wisp" && callsAvailable && !onCall ? (
            <Button
              className="size-9 rounded-full border-0 bg-foreground/[0.06] hover:bg-foreground/[0.1] dark:hover:bg-foreground/[0.1]"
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
          {chat.kind === "wisp" && chat.wisp.memoryOff ? (
            // Says why the Wisp remembers nothing, so it does not look like it forgot.
            <button
              type="button"
              className="rounded-full bg-foreground/[0.06] px-2.5 py-1 text-xs text-muted-foreground hover:bg-foreground/[0.1]"
              title="This Wisp doesn't read or save memory. Turn it on in its Memory settings."
              onClick={onOpenDetails}
            >
              Memory off
            </button>
          ) : null}
          <Button
            className="size-9 rounded-full border-0 bg-foreground/[0.06] hover:bg-foreground/[0.1] dark:hover:bg-foreground/[0.1]"
            variant="ghost"
            size="icon-sm"
            type="button"
            aria-label={chat.kind === "circle" ? "Open circle settings" : "Open Wisp settings"}
            title={chat.kind === "circle" ? "Circle settings" : "Wisp settings"}
            onClick={onOpenDetails}
          >
            <SettingsIcon aria-hidden="true" />
          </Button>
        </div>
      </header>

      <div className="relative flex min-h-0 flex-1 flex-col">
        {/* Scroll anchoring is done here, so the browser's own must not also move the view. */}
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
            // Only the scrollbar is the transcript itself; a press on a message is not a scroll.
            if (event.target === event.currentTarget && event.pointerType === "mouse") holdScroll();
          }}
        >
          <div
            ref={messagesRef}
            className="chat-messages mx-auto flex w-full max-w-[1400px] flex-col px-3.5 pt-1.5 pb-[22px]"
            role="log"
            aria-live="polite"
            aria-busy={transcript?.loading ?? true}
          >
            {introducing && chat.kind === "wisp" ? (
              <section className="chat-intro" aria-label={`About ${name}`}>
                <span className="chat-intro-wisp">
                  <WispAvatar wisp={chat.wisp} size="xl" />
                </span>
                <h2>{`Hi, I'm ${name}`}</h2>
                {chat.wisp.role ? <p className="chat-intro-role">{chat.wisp.role}</p> : null}
                <ChatStarters starters={conversationStarters({ soleWisp })} disabled={!startersReady} onSend={onSend} />
              </section>
            ) : null}
            {introducing && chat.kind === "circle" ? (
              <section className="chat-intro chat-intro-circle" aria-label={`About ${name}`}>
                {members.length ? (
                  <ul className="chat-intro-members" aria-label="Members">
                    {members.map((member) => (
                      <li key={member.id} title={member.name}>
                        <LeadCrown lead={member.id === leadId}>
                          <WispAvatar wisp={member} size="lg" />
                        </LeadCrown>
                        <span className="sr-only">{member.name}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                <h2>{name}</h2>
                {chat.description.trim() ? (
                  <p className="chat-intro-description line-clamp-4">{chat.description.trim()}</p>
                ) : null}
                <ChatStarters
                  starters={circleStarters({
                    memberNames: members.map((member) => member.name),
                    hasDescription: Boolean(chat.description.trim()),
                  })}
                  disabled={!startersReady}
                  onSend={onSend}
                />
              </section>
            ) : null}
            {(introducing ? [] : transcriptMessages).map((message, index) => {
              if (changeRuns.skipped.has(index)) return null;
              const changeRun = changeRuns.runs.get(index);
              if (changeRun && changeRun.length > 1) {
                return (
                  <div
                    key={message.id ?? `${chat.id}-${message.type}-${index}`}
                    className={messageRow}
                    data-message-id={message.id}
                  >
                    <CircleChangeGroup messages={changeRun} />
                  </div>
                );
              }
              const previous = transcriptMessages[index - 1];
              // In a circle each reply carries its Wisp's name and color; consecutive ones share the name.
              const reply = message.type === "incoming" && message.authorId ? message : undefined;
              const participant = reply && participants.find((member) => member.id === reply.authorId);
              // A reply whose Wisp is gone keeps the name it was written with.
              const authorDeleted = chat.kind === "circle" && Boolean(reply) && !participant;
              const author =
                authorDeleted && reply?.authorId
                  ? deletedAuthorOf(deletedAuthors.current, reply.authorId, reply.authorName)
                  : participant;
              const previousAuthor = previous?.type === "incoming" ? previous.authorId : undefined;
              const authorColor = author ? wispColor(author.name, author.color) : undefined;
              return (
                <div
                  key={message.id ?? `${chat.id}-${message.type}-${index}`}
                  className={messageRow}
                  style={authorColor ? wispAccentStyle(authorColor) : undefined}
                  data-message-id={message.id}
                  data-highlighted={(message.id !== undefined && message.id === targetMessageId) || undefined}
                >
                  <MessageView
                    message={message}
                    dense={message.type === "outgoing" && previous?.type === "outgoing"}
                    author={author}
                    authorDeleted={authorDeleted}
                    showAuthor={Boolean(author) && previousAuthor !== author?.id}
                    mentions={mentions}
                    fileMentions={chat.kind === "wisp"}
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
            {/* These belong to the newest messages, so a window opened elsewhere in the transcript omits them. */}
            {!attached ? null : mobile ? (
              <ApprovalSummaries requests={approvals} chatOf={() => chat} wisps={wisps} onResolve={onResolveApproval} />
            ) : (
              approvals.map((request) => (
                <ToolApprovalCard
                  key={request.approvalId}
                  request={request}
                  wispName={approvalWispName(chat, request, wisps)}
                  onResolve={(answer) => onResolveApproval(request, answer)}
                />
              ))
            )}
            {showActivity ? (
              <div role="status" className="chat-activity mt-3 flex flex-col items-start gap-3 text-dim text-sm">
                {typing.length ? (
                  typing.map((worker) => (
                    <div
                      key={worker.id}
                      className="chat-activity-entry flex flex-col items-start"
                      style={wispAccentStyle(wispColor(worker.name, worker.color))}
                      data-authored
                    >
                      {/* Named like its replies: not again right below its own message. */}
                      {lastAuthorId === worker.id ? null : (
                        <span className="message-author" aria-hidden="true">
                          <WispAvatar wisp={worker} size="sm" />
                          {worker.name}
                        </span>
                      )}
                      <ActivityBubble />
                    </div>
                  ))
                ) : (
                  <ActivityBubble />
                )}
                {/* The header and the running step say it on screen. */}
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

      {/* Outside the transcript, which rests on its end, so a long stack of approvals cannot hide this. */}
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
          error={(restoreFailure?.chatId === chat.id ? restoreFailure.message : undefined) ?? error}
          acknowledging={acknowledging}
          onConfigure={onConfigure}
          onOpenProviders={onOpenProviders}
          voice={voice}
          voiceShortcutEnabled={!hidden}
          onConfigureVoice={onConfigureVoice}
          hasTasks={messages.some((m) => m.type === "card" && m.activeTaskId)}
          onAbort={onAbort}
          onSend={send}
          onSchedule={handleSchedule}
          onNewTopic={handleNewTopic}
          onUndoNewTopic={canRestore && !restorable?.messageId ? restoreContext : undefined}
          autoFocus={!onBack && !hidden}
          enterToSend={!onBack}
          mobile={mobile}
        />
      )}
    </main>
  );
}

export { ChatPanel };
export type { ChatPanelProps };
