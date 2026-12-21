import type {
  ChatId,
  ChatSummary,
  ChatSummaryCollection,
  ChatView,
  ChatViewCollection,
  CircleChatView,
  WispChatView,
  WispCollection,
} from "@/chat-data";

export function isWisp(chat: ChatView): chat is WispChatView {
  return chat.kind === "wisp";
}

export function isCircle(chat: ChatView): chat is CircleChatView {
  return chat.kind === "circle";
}

/** The name a conversation shows: its Wisp's, or the circle's own. */
export function chatName(chat: ChatView): string {
  return chat.kind === "wisp" ? chat.wisp.name : chat.name;
}

/** Who asks for an approval: the Wisp the request names (in a circle or consultation), or the chat's own Wisp. */
export function approvalWispName(
  chat: ChatView,
  request: { wispId?: string },
  wisps?: Readonly<WispCollection>,
): string {
  if (request.wispId) {
    if (wisps?.[request.wispId]) return wisps[request.wispId]!.name;
    if (chat.kind === "circle") {
      return chat.members.find(({ id }) => id === request.wispId)?.name ?? chat.name;
    }
  }
  return chatName(chat);
}

/**
 * Joins conversation summaries with the Wisps they involve. A Wisp's
 * conversation whose Wisp is missing is left out, as are circle members
 * that no longer exist.
 */
export function chatViews(chats: ChatSummaryCollection, wisps: WispCollection): ChatViewCollection {
  const views: ChatViewCollection = {};
  for (const [id, chat] of Object.entries(chats)) {
    const view = joinChat(chat, wisps);
    if (view) views[id] = view;
  }
  return views;
}

function joinChat(chat: ChatSummary, wisps: WispCollection, previous?: ChatView): ChatView | undefined {
  if (chat.kind === "wisp") {
    const wisp = wisps[chat.wispId];
    return wisp ? { ...chat, wisp } : undefined;
  }
  /** A new preview carries fresh IDs. Stable participants keep transcript mentions memoized. */
  if (
    previous?.kind === "circle" &&
    previous.memberIds.length === chat.memberIds.length &&
    chat.memberIds.every((id, index) => previous.memberIds[index] === id)
  ) {
    return { ...chat, members: previous.members };
  }
  return {
    ...chat,
    members: [...new Set(chat.memberIds)].flatMap((memberId) => (wisps[memberId] ? [wisps[memberId]] : [])),
  };
}

/** A single conversation delta cannot change the Wisp directory. Full snapshots rebuild all joins. */
export function updateChatViews(
  views: ChatViewCollection,
  chat: ChatSummary,
  wisps: WispCollection,
): ChatViewCollection {
  const view = joinChat(chat, wisps, views[chat.id]);
  const next = { ...views };
  if (view) next[chat.id] = view;
  else delete next[chat.id];
  return next;
}

export function getDefaultChatId(chats: Readonly<Record<ChatId, ChatView>>): ChatId {
  return Object.keys(chats)[0] ?? "";
}
