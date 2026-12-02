import { useState } from "react";

import type { CircleChangeMessage } from "../../shared/conversations";
import { circleChangeSegments } from "../../shared/circle-changes";
import { useTimeFormat, useTimeZone } from "@/hooks/use-time-zone";
import { formatClockTime } from "@/lib/clock-time";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/**
 * Text, not color alone, carries every notice; `text-dim` keeps 10px text
 * readable on the muted background in both themes, where `text-faint` does not.
 */
const PILL =
  "inline-block max-w-full truncate rounded-full bg-muted px-2.5 py-[3px] align-middle text-2xs leading-[1.4] text-dim";

/** A change to a circle's members, centered in the transcript on one line, with its time on hover. */
function CircleChangeNotice({ message }: { message: CircleChangeMessage }) {
  const timeZone = useTimeZone();
  const timeFormat = useTimeFormat();
  const time = message.createdAt ? formatClockTime(new Date(message.createdAt), timeZone, timeFormat) : undefined;
  const sentence = (
    <span className={PILL} data-circle-change="">
      {circleChangeSegments(message).map((segment, index) =>
        segment.name ? (
          <span key={index} className="font-medium text-foreground">
            {segment.text}
          </span>
        ) : (
          segment.text
        ),
      )}
    </span>
  );
  return (
    <div className="flex min-w-0 justify-center">
      {time ? (
        <Tooltip>
          <TooltipTrigger render={<span />} className="flex min-w-0 max-w-full justify-center" delay={300}>
            {sentence}
          </TooltipTrigger>
          <TooltipContent className="max-w-[360px]">
            {message.text} · <time dateTime={message.createdAt}>{time}</time>
          </TooltipContent>
        </Tooltip>
      ) : (
        sentence
      )}
    </div>
  );
}

/**
 * Changes to a circle's members in a row, as one line that opens to list them,
 * so editing members several times does not fill the conversation. One change
 * shows as it is.
 */
function CircleChangeGroup({ messages }: { messages: ReadonlyArray<CircleChangeMessage> }) {
  const [open, setOpen] = useState(false);
  if (messages.length === 1) {
    return (
      <div className="mt-[13px] mb-[5px]">
        <CircleChangeNotice message={messages[0]!} />
      </div>
    );
  }
  return (
    <div className="mt-[13px] mb-[5px] flex flex-col items-center gap-1">
      <button
        type="button"
        aria-expanded={open}
        className={`${PILL} cursor-pointer outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue`}
        onClick={() => setOpen((value) => !value)}
      >
        {`${messages.length} changes to members · ${open ? "Hide" : "Show"}`}
      </button>
      {open
        ? messages.map((message, index) => (
            <CircleChangeNotice key={message.id ?? `circle-change-${index}`} message={message} />
          ))
        : null}
    </div>
  );
}

/**
 * Runs of circle changes with nothing between them, by the index each starts
 * at; the indexes of the later changes in a run, which the run shows, are
 * skipped.
 */
function circleChangeRuns<T extends { type: string }>(
  messages: ReadonlyArray<T>,
): { runs: Map<number, Array<T & CircleChangeMessage>>; skipped: Set<number> } {
  const runs = new Map<number, Array<T & CircleChangeMessage>>();
  const skipped = new Set<number>();
  let start = -1;
  messages.forEach((message, index) => {
    if (message.type !== "circle_change") {
      start = -1;
      return;
    }
    if (start === -1) {
      start = index;
      runs.set(index, [message as T & CircleChangeMessage]);
      return;
    }
    runs.get(start)!.push(message as T & CircleChangeMessage);
    skipped.add(index);
  });
  return { runs, skipped };
}

export { CircleChangeGroup, CircleChangeNotice, circleChangeRuns };
