import type { Message, MessagePage } from "../shared/conversations.js";
import { MIN_MESSAGE_SEARCH_LENGTH, messageSearchText } from "../shared/message-search.js";
import { zonedParts, zonedTime } from "../shared/time-zone.js";
import type { ConversationAgentContext } from "./conversation-agent.js";
import type { ConversationRepository, HistoryHit } from "./conversation-repository.js";
import { excerptAround, quotePhrase } from "./message-search.js";

/** How much of the latest conversation a replacement Claude Code session is told. */
const MAX_TRANSCRIPT_CHARACTERS = 8_000;
const MAX_SEARCH_HITS = 8;
/** How much `search_history` shows on each side of a match; a message without one shows twice this from its start. */
const MATCH_RADIUS = 300;
/** The same for the other half of a matched exchange. */
const EXCHANGE_RADIUS = 150;
const MAX_SEARCH_CHARACTERS = 8_000;

/** Whose session the transcript is for, and the names of the other Wisps in a circle. */
export interface TranscriptSpeakers {
  wispId: string;
  names: ReadonlyMap<string, string>;
}

function textOf(message: Message, speakers?: TranscriptSpeakers): { speaker: string; text: string } | undefined {
  if (message.type !== "incoming" && message.type !== "outgoing") return undefined;
  const text = message.text.trim();
  if (!text) return undefined;
  if (message.type === "outgoing") return { speaker: "User", text };
  // In a circle another member's reply carries its name, so the Wisp never reads it as its own;
  // a Wisp that has left or been deleted keeps the name the reply was written with.
  const other =
    speakers && message.authorId && message.authorId !== speakers.wispId
      ? (speakers.names.get(message.authorId) ?? message.authorName)
      : undefined;
  return { speaker: other ?? "Wisp", text };
}

/**
 * The latest of a conversation's messages, or those sent after `since`,
 * oldest first, as plain lines for a Claude Code session that replaces one
 * Claude Code no longer has, or resumes one a new topic replaced. The newest
 * messages are kept when the whole page does not fit.
 */
export function recentTranscript(page: MessagePage, speakers?: TranscriptSpeakers, since?: string): string {
  const lines: string[] = [];
  let length = 0;
  for (const message of [...page.messages].reverse()) {
    if (since !== undefined && !(message.createdAt && message.createdAt > since)) continue;
    const entry = textOf(message, speakers);
    if (!entry) continue;
    const line = `${entry.speaker}: ${entry.text}`;
    if (length + line.length > MAX_TRANSCRIPT_CHARACTERS) {
      if (!lines.length) lines.push(`${line.slice(0, MAX_TRANSCRIPT_CHARACTERS - 1)}…`);
      break;
    }
    lines.push(line);
    length += line.length + 2;
  }
  return lines.reverse().join("\n\n");
}

/** What a Wisp asks `search_history` for; days are YYYY-MM-DD in the person's time zone, both included. */
export interface HistorySearchRequest {
  query: string;
  from?: string;
  to?: string;
}

/** `search_history` for a Wisp's session, as each runtime's session factory is given it. */
export type HistorySearch = (context: ConversationAgentContext, request: HistorySearchRequest) => Promise<string>;

/**
 * What `search_history` returns: the conversation's messages that contain
 * every word of the query, or any of them when none contains them all, the
 * most relevant first. Each is shown with the other half of its exchange,
 * oldest first, at the time it was sent in the person's time zone. Both
 * runtimes search the Wisp's transcript, so what was said before a new topic,
 * a summary, or a change of runtime is still found.
 */
export async function searchHistory(
  repository: Pick<ConversationRepository, "searchHistory">,
  conversationId: string,
  request: HistorySearchRequest,
  options: { timeZone: string; speakers?: TranscriptSpeakers },
): Promise<string> {
  const words = searchWords(request.query);
  if (!words.length) return `Search with words of ${MIN_MESSAGE_SEARCH_LENGTH} or more characters.`;
  const scope = {
    conversationId,
    from: request.from ? dayStart(request.from, options.timeZone, 0) : null,
    to: request.to ? dayStart(request.to, options.timeZone, 1) : null,
  };
  const terms = words.map(quotePhrase);
  let hits = await repository.searchHistory(terms.join(" "), scope, MAX_SEARCH_HITS);
  if (!hits.length && terms.length > 1)
    hits = await repository.searchHistory(terms.join(" OR "), scope, MAX_SEARCH_HITS);
  if (!hits.length) return "No earlier messages match.";
  const blocks: string[] = [];
  let length = 0;
  for (const exchange of exchanges(hits)) {
    const block = exchange
      .flatMap(({ message, matched }) => historyLine(message, words, matched ? MATCH_RADIUS : EXCHANGE_RADIUS, options))
      .join("\n");
    if (blocks.length && length + block.length > MAX_SEARCH_CHARACTERS) break;
    blocks.push(block);
    length += block.length + 2;
  }
  return blocks.join("\n\n");
}

/** The query's words the index can match, as the trigram tokenizer needs them, without surrounding punctuation. */
function searchWords(query: string): string[] {
  const words = query
    .split(/\s+/)
    .map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter((word) => [...word].length >= MIN_MESSAGE_SEARCH_LENGTH);
  return [...new Set(words)];
}

/** The instant a day starts in `timeZone`, `offset` days after `day`. */
function dayStart(day: string, timeZone: string, offset: number): string {
  const [year, month, date] = day.split("-").map(Number);
  return zonedTime({ year: year!, month: month!, day: date! + offset }, timeZone).toISOString();
}

/** The hits grouped with the other halves of their exchanges, each message once, oldest first. */
function exchanges(hits: ReadonlyArray<HistoryHit>): Array<Array<{ message: Message; matched: boolean }>> {
  const matched = new Set(hits.map(({ seq }) => seq));
  const groups = new Map<number, Map<number, Message>>();
  const placed = new Set<number>();
  for (const hit of hits) {
    const members = [{ seq: hit.seq, message: hit.message }, ...(hit.exchange ? [hit.exchange] : [])].filter(
      ({ seq }) => !placed.has(seq),
    );
    if (!members.length) continue;
    const key = Math.min(...members.map(({ seq }) => seq));
    const group = groups.get(key) ?? new Map<number, Message>();
    for (const { seq, message } of members) {
      group.set(seq, message);
      placed.add(seq);
    }
    groups.set(key, group);
  }
  return [...groups]
    .sort(([a], [b]) => a - b)
    .map(([, group]) =>
      [...group].sort(([a], [b]) => a - b).map(([seq, message]) => ({ message, matched: matched.has(seq) })),
    );
}

/** A message as `search_history` shows it, or nothing for one without text, such as a reply that only used tools. */
function historyLine(
  message: Message,
  words: ReadonlyArray<string>,
  radius: number,
  options: { timeZone: string; speakers?: TranscriptSpeakers },
): string[] {
  const entry = textOf(message, options.speakers) ?? { speaker: "Wisp", text: messageSearchText(message).trim() };
  if (!entry.text) return [];
  const sent = message.createdAt ? `[${localTime(message.createdAt, options.timeZone)}] ` : "";
  return [`${sent}${entry.speaker}: ${excerptAround(entry.text, words, radius)}`];
}

function localTime(instant: string, timeZone: string): string {
  const date = new Date(instant);
  if (Number.isNaN(date.getTime())) return instant;
  const { year, month, day, hour, minute } = zonedParts(date, timeZone);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${year}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)}`;
}
