import { useEffect, useRef, useState } from "react";
import { ChevronDownIcon, ChevronUpIcon, MicIcon, MicOffIcon, PhoneOffIcon, SquareIcon } from "lucide-react";

import type { VoiceCallView } from "@/hooks/use-voice-call";
import { useClock } from "@/hooks/use-clock";
import { cn } from "@/lib/utils";

interface CallPillProps {
  call: VoiceCallView;
  wispName: string;
  level?: () => number;
  onInterrupt: () => void;
  onToggleMute: () => void;
  onEnd: () => void;
}

const BAR_WEIGHTS = [0.42, 0.68, 0.9, 1, 0.9, 0.68, 0.42] as const;
const BAR_MIN_PX = 4;
const BAR_MAX_EXTRA_PX = 16;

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
      return { title: "Listening", detail: `${wispName} paused — keep talking` };
    default:
      return { title: "Listening", detail: "Go ahead, I'm listening" };
  }
}

function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Takes the composer's place during a call: live transcript, call state, audio meter, and controls. */
export function CallPill({ call, wispName, level, onInterrupt, onToggleMute, onEnd }: CallPillProps) {
  const now = useClock(1000);
  const { title, detail } = status(call, wispName);
  const [showTranscript, setShowTranscript] = useState(true);
  const logRef = useRef<HTMLDivElement>(null);
  const followingLog = useRef(true);
  const barRefs = useRef<Array<HTMLElement | null>>([]);
  const canInterrupt = call.state === "speaking" || call.state === "paused" || call.state === "thinking";
  const interruptLabel = call.state === "thinking" ? "Stop reply" : "Stop talking";
  const hasLiveMeter = Boolean(level);
  const lastEntry = call.transcript.at(-1);
  const transcriptSignature = `${call.transcript.length}:${lastEntry?.id ?? 0}:${lastEntry?.text ?? ""}:${lastEntry?.final ?? ""}`;

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll follows the latest live transcript entry.
  useEffect(() => {
    const element = logRef.current;
    if (!showTranscript || !element || !followingLog.current) return;
    element.scrollTop = element.scrollHeight;
  }, [showTranscript, transcriptSignature]);

  useEffect(() => {
    const resetBars = (): void => {
      for (const bar of barRefs.current) if (bar) bar.style.height = `${BAR_MIN_PX}px`;
    };
    const meterActive =
      level &&
      !call.muted &&
      (call.state === "listening" || call.state === "speaking" || call.state === "paused") &&
      (typeof window.matchMedia !== "function" || !window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    if (!meterActive) {
      resetBars();
      return;
    }
    let frame = 0;
    let lastDraw = 0;
    const draw = (time: number): void => {
      if (time - lastDraw >= 33) {
        lastDraw = time;
        const energy = Math.max(0, Math.min(1, level()));
        for (let index = 0; index < BAR_WEIGHTS.length; index++) {
          const bar = barRefs.current[index];
          if (!bar) continue;
          const wave = 0.82 + 0.18 * Math.sin(time / 95 + index * 1.15);
          const height = BAR_MIN_PX + Math.round(energy * BAR_WEIGHTS[index]! * wave * BAR_MAX_EXTRA_PX);
          bar.style.height = `${height}px`;
        }
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      resetBars();
    };
  }, [level, call.muted, call.state]);

  const round =
    "grid size-[34px] flex-none place-items-center rounded-full border border-border bg-muted text-foreground transition-colors hover:bg-foreground/10";
  const hasStreaming = call.transcript.some((entry) => !entry.final);

  return (
    <div className="chat-composer flex flex-none flex-col items-center gap-2 px-3 pb-3">
      <section className="call-transcript w-full rounded-[14px] border border-border" aria-label="Live call transcript">
        <div className="flex items-center justify-between gap-2 px-3 py-1.5">
          <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] font-medium text-dim">
            <span
              className={cn("call-transcript-dot", hasStreaming && "call-transcript-dot-live")}
              aria-hidden="true"
            />
            <span>Live transcript</span>
          </div>
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11.5px] text-dim transition-colors hover:bg-foreground/5 hover:text-foreground"
            aria-expanded={showTranscript}
            aria-label={showTranscript ? "Hide live transcript" : "Show live transcript"}
            onClick={() => setShowTranscript((shown) => !shown)}
          >
            <span>{showTranscript ? "Hide" : "Show"}</span>
            {showTranscript ? (
              <ChevronDownIcon aria-hidden="true" className="size-3.5" />
            ) : (
              <ChevronUpIcon aria-hidden="true" className="size-3.5" />
            )}
          </button>
        </div>
        {showTranscript ? (
          <div
            ref={logRef}
            role="log"
            aria-live="polite"
            aria-relevant="additions text"
            className="call-transcript-log max-h-[132px] space-y-1.5 overflow-y-auto border-t border-border/60 px-3 py-2 text-[12.5px] leading-relaxed sm:max-h-[168px]"
            onScroll={(event) => {
              const target = event.currentTarget;
              followingLog.current = target.scrollHeight - target.scrollTop - target.clientHeight < 24;
            }}
          >
            {call.transcript.length === 0 ? (
              <p className="text-[12px] text-dim">Captions for you and {wispName} appear here as you speak.</p>
            ) : (
              call.transcript.map((entry) => (
                <p
                  key={entry.id}
                  className={cn("call-transcript-entry break-words", !entry.final && "call-transcript-partial")}
                  data-role={entry.role}
                  data-final={entry.final ? "true" : "false"}
                >
                  <span
                    className={cn(
                      "mr-1.5 font-semibold",
                      entry.role === "user" ? "text-foreground" : "call-transcript-speaker-wisp",
                    )}
                  >
                    {entry.role === "user" ? "You" : wispName}:
                  </span>
                  <span className={entry.role === "user" ? "text-foreground" : "text-foreground/90"}>{entry.text}</span>
                </p>
              ))
            )}
          </div>
        ) : null}
      </section>

      <div className="call-pill flex max-w-full items-center gap-3 rounded-full p-[7px]" data-state={call.state}>
        <span className="call-orb" aria-hidden="true" />
        <div className="flex min-w-0 flex-col sm:min-w-[150px]" role="status">
          <b className="truncate text-[13px] font-semibold">{title}</b>
          <span className="truncate text-[11.5px] text-dim">{detail}</span>
        </div>
        <span
          className="call-bars"
          data-muted={call.muted || undefined}
          data-live-meter={hasLiveMeter || undefined}
          aria-hidden="true"
        >
          {BAR_WEIGHTS.map((weight, index) => (
            <i
              key={`${weight}-${index}`}
              ref={(element) => {
                barRefs.current[index] = element;
              }}
            />
          ))}
        </span>
        <span className="text-xs tabular-nums text-dim">{formatDuration(now.getTime() - call.startedAt)}</span>
        {canInterrupt ? (
          <button
            type="button"
            className={round}
            aria-label={interruptLabel}
            title={interruptLabel}
            onClick={onInterrupt}
          >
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
      <p className="w-full rounded-[14px] border border-border px-3 py-2 text-xs text-dim opacity-65 sm:text-sm">
        You're on a call with {wispName}. End the call to type.
      </p>
    </div>
  );
}
