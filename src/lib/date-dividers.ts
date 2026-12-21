import { formatClockTime, type TimeFormat } from "@/lib/clock-time";
import type { ChatSummary, Message } from "../../shared/conversations";
import { systemTimeZone, zonedDayNumber, zonedParts } from "../../shared/time-zone";

const MINUTE_MS = 60_000;
const MAX_DIVIDER_CACHE = 512;
const dividerCache = new Map<string, Message>();

/** Reuses the same divider object per `(day, label)` so memoized message rows keep reference identity across streamed chunks. */
function dateDividerMessage(day: number, label: string): Message {
  const key = `${day}\0${label}`;
  let cached = dividerCache.get(key);
  if (!cached) {
    if (dividerCache.size >= MAX_DIVIDER_CACHE) dividerCache.clear();
    cached = { id: `date:${day}`, type: "time", text: label };
    dividerCache.set(key, cached);
  }
  return cached;
}

function shortDate(date: Date, timeZone: string, withYear = true): string {
  const { year, month, day } = zonedParts(date, timeZone);
  const dayMonth = `${String(day).padStart(2, "0")}/${String(month).padStart(2, "0")}`;
  return withYear ? `${dayMonth}/${year}` : dayMonth;
}

interface MessageDay {
  createdAt: string;
  timeZone: string;
  date: Date;
  day: number;
}

/** A streamed reply replaces the last message. Earlier rows keep their day until they leave the window. */
const messageDays = new WeakMap<Message, MessageDay>();

function messageDay(message: Message, timeZone: string): MessageDay | null {
  const { createdAt } = message;
  if (!createdAt) return null;
  const cached = messageDays.get(message);
  if (cached?.timeZone === timeZone && cached.createdAt === createdAt) return cached;
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return null;
  const value = { createdAt, timeZone, date, day: zonedDayNumber(date, timeZone) };
  messageDays.set(message, value);
  return value;
}

export function dateDividerLabel(date: Date, now: Date = new Date(), timeZone: string = systemTimeZone()): string {
  const dayDiff = zonedDayNumber(date, timeZone) - zonedDayNumber(now, timeZone);
  if (dayDiff === 0) return "Today";
  if (dayDiff === -1) return "Yesterday";
  return shortDate(date, timeZone);
}

// Groups a transcript into calendar days the way mainstream chat apps do: a divider before the
// first timestamped message and before every day change, using day boundaries in `timeZone`.
export function withDateDividers(
  messages: ReadonlyArray<Message>,
  now: Date | number = new Date(),
  timeZone: string = systemTimeZone(),
): Array<Message> {
  const result: Array<Message> = [];
  let currentDay: number | null = null;
  let today: number | null = null;
  for (const message of messages) {
    const stamp = messageDay(message, timeZone);
    if (stamp && stamp.day !== currentDay) {
      const { date, day } = stamp;
      currentDay = day;
      today ??= typeof now === "number" ? now : zonedDayNumber(now, timeZone);
      const dayDiff = day - today;
      const label = dayDiff === 0 ? "Today" : dayDiff === -1 ? "Yesterday" : shortDate(date, timeZone);
      result.push(dateDividerMessage(day, label));
    }
    result.push(message);
  }
  return result;
}

// The chat's last activity as the backend records it.
export function chatActivityDate(chat: Pick<ChatSummary, "lastActivityAt">): Date | null {
  if (!chat.lastActivityAt) return null;
  const date = new Date(chat.lastActivityAt);
  return Number.isNaN(date.getTime()) ? null : date;
}

let weekdayFormatter: { timeZone: string; formatter: Intl.DateTimeFormat } | undefined;

// Compact recency label for conversation lists, computed at render time so it never goes stale.
export function chatActivityLabel(
  date: Date,
  now: Date = new Date(),
  timeZone: string = systemTimeZone(),
  timeFormat: TimeFormat = "auto",
): string {
  const elapsed = now.getTime() - date.getTime();
  if (elapsed < MINUTE_MS) return "Now";
  if (elapsed < 60 * MINUTE_MS) return `${Math.floor(elapsed / MINUTE_MS)}m`;
  const dayDiff = zonedDayNumber(now, timeZone) - zonedDayNumber(date, timeZone);
  if (dayDiff === 0) return formatClockTime(date, timeZone, timeFormat);
  if (dayDiff === 1) return "Yesterday";
  if (dayDiff < 7) {
    if (weekdayFormatter?.timeZone !== timeZone) {
      weekdayFormatter = { timeZone, formatter: new Intl.DateTimeFormat([], { weekday: "short", timeZone }) };
    }
    return weekdayFormatter.formatter.format(date);
  }
  return shortDate(date, timeZone, zonedParts(date, timeZone).year !== zonedParts(now, timeZone).year);
}
