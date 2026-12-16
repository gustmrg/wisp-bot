import { MicIcon, MicOffIcon, PhoneOffIcon, SquareIcon } from "lucide-react";

import type { VoiceCallView } from "@/hooks/use-voice-call";
import { useClock } from "@/hooks/use-clock";
import { cn } from "@/lib/utils";

interface CallPillProps {
  call: VoiceCallView;
  wispName: string;
  onInterrupt: () => void;
  onToggleMute: () => void;
  onEnd: () => void;
}

function status(call: VoiceCallView, wispName: string): { title: string; detail: string } {
  if (call.muted && call.state !== "speaking") {
    return { title: "Microphone off", detail: `${wispName} can't hear you` };
  }
  switch (call.state) {
    case "connecting":
      return { title: "Connecting", detail: `Calling ${wispName}` };
    case "thinking":
      return { title: "Working on it", detail: `${wispName} is thinking` };
    case "speaking":
      return { title: `${wispName} is speaking`, detail: "Talk to interrupt" };
    case "paused":
      return { title: "Listening", detail: `${wispName} paused` };
    default:
      return { title: "Listening", detail: "Go ahead, I'm listening" };
  }
}

function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Takes the composer's place during a call: what was last said, the call's state, and its controls. */
export function CallPill({ call, wispName, onInterrupt, onToggleMute, onEnd }: CallPillProps) {
  const now = useClock(1000);
  const { title, detail } = status(call, wispName);
  const speaking = call.state === "speaking";
  const round =
    "grid size-[34px] flex-none place-items-center rounded-full border border-border bg-muted text-foreground transition-colors hover:bg-foreground/10";
  return (
    <div className="chat-composer flex flex-none flex-col items-center gap-2 px-3 pb-3">
      <p className="call-caption min-h-[18px] max-w-[86%] text-center text-[12.5px] text-dim" aria-live="polite">
        {call.caption ? (
          call.caption.role === "user" ? (
            <span className="text-foreground">{call.caption.text}</span>
          ) : (
            call.caption.text
          )
        ) : null}
      </p>
      <div className="call-pill flex max-w-full items-center gap-3 rounded-full p-[7px]" data-state={call.state}>
        <span className="call-orb" aria-hidden="true" />
        <div className="flex min-w-0 flex-col sm:min-w-[150px]" role="status">
          <b className="truncate text-[13px] font-semibold">{title}</b>
          <span className="truncate text-[11.5px] text-dim">{detail}</span>
        </div>
        <span className="call-bars" data-muted={call.muted || undefined} aria-hidden="true">
          <i />
          <i />
          <i />
          <i />
          <i />
          <i />
          <i />
        </span>
        <span className="text-xs tabular-nums text-dim">{formatDuration(now.getTime() - call.startedAt)}</span>
        {speaking ? (
          <button type="button" className={round} aria-label="Stop talking" title="Stop talking" onClick={onInterrupt}>
            <SquareIcon aria-hidden="true" className="size-3 fill-current" />
          </button>
        ) : null}
        <button
          type="button"
          className={cn(round, call.muted && "border-destructive/35 bg-destructive/15 text-destructive")}
          aria-label={call.muted ? "Unmute" : "Mute"}
          aria-pressed={call.muted}
          title={call.muted ? "Unmute" : "Mute"}
          onClick={onToggleMute}
        >
          {call.muted ? (
            <MicOffIcon aria-hidden="true" className="size-4" />
          ) : (
            <MicIcon aria-hidden="true" className="size-4" />
          )}
        </button>
        <button
          type="button"
          className={cn(round, "border-transparent bg-destructive text-white hover:bg-destructive/85")}
          aria-label="End call"
          title="End call"
          onClick={onEnd}
        >
          <PhoneOffIcon aria-hidden="true" className="size-4" />
        </button>
      </div>
      <p className="w-full rounded-[14px] border border-border px-3 py-2.5 text-sm text-dim opacity-60">
        You're on a call with {wispName}. End the call to type.
      </p>
    </div>
  );
}
