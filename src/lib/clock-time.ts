/** How clock times read: the locale's own convention, always 24-hour, or always AM/PM. */
export type TimeFormat = "auto" | "24h" | "12h";

export const TIME_FORMATS: ReadonlyArray<TimeFormat> = ["auto", "24h", "12h"];

/** The hour and minute options for a clock time, with a zero-padded hour ("09:05"). */
export function clockTimeOptions(format: TimeFormat = "auto"): Intl.DateTimeFormatOptions {
  return {
    hour: "2-digit",
    minute: "2-digit",
    ...(format === "24h" ? { hourCycle: "h23" } : format === "12h" ? { hourCycle: "h12" } : {}),
  };
}

let clock: { timeZone: string; format: TimeFormat; formatter: Intl.DateTimeFormat } | undefined;

/** "09:05", "21:05" or "09:05 PM", in `timeZone`. */
export function formatClockTime(date: Date, timeZone: string, format: TimeFormat = "auto"): string {
  if (clock?.timeZone !== timeZone || clock.format !== format) {
    clock = { timeZone, format, formatter: new Intl.DateTimeFormat([], { ...clockTimeOptions(format), timeZone }) };
  }
  return Number.isNaN(date.getTime()) ? "Invalid Date" : clock.formatter.format(date);
}
