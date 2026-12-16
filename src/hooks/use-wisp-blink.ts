import { useEffect, type RefObject } from "react";

import { hashSeed } from "@/lib/wisp-appearance";

const BLINK_PERIOD_MS = 6000;
/** Where in its period a Wisp blinks, so a name keeps the same place in the rhythm. */
const BLINK_START_MS = 2760;
const BLINK_DURATION_MS = 240;

/** Only the large picture and the conversation list blink; elsewhere the eyes are too small to read. */
const BLINKING_WISP = '[data-slot="wisp"][data-size="xl"], .conversation-avatar [data-slot="wisp"]';

/** `transform`, not `scale`: Chromium runs it on SVG elements off the main thread. */
const BLINK_KEYFRAMES: Keyframe[] = [
  { transform: "scaleY(1)", easing: "ease" },
  { transform: "scaleY(0.1)", easing: "ease" },
  { transform: "scaleY(1)" },
];

interface BlinkEntry {
  nextAt: number;
  blink: () => void;
}

const entries = new Set<BlinkEntry>();
let sharedTimer: ReturnType<typeof setTimeout> | undefined;
let listeningVisibility = false;

function clearScheduled(): void {
  if (sharedTimer !== undefined) {
    clearTimeout(sharedTimer);
    sharedTimer = undefined;
  }
}

function scheduleNext(): void {
  clearScheduled();
  if (entries.size === 0 || (typeof document !== "undefined" && document.hidden)) return;
  const now = Date.now();
  let earliest = Number.POSITIVE_INFINITY;
  for (const entry of entries) {
    if (entry.nextAt < earliest) earliest = entry.nextAt;
  }
  sharedTimer = setTimeout(runDue, Math.max(0, earliest - now));
}

function runDue(): void {
  sharedTimer = undefined;
  if (entries.size === 0 || (typeof document !== "undefined" && document.hidden)) return;
  const now = Date.now();
  // CSS reduced-motion rules do not reach animations started from script.
  const reducedMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  for (const entry of entries) {
    if (entry.nextAt <= now) {
      const periods = Math.floor((now - entry.nextAt) / BLINK_PERIOD_MS) + 1;
      entry.nextAt += periods * BLINK_PERIOD_MS;
      if (!reducedMotion) entry.blink();
    }
  }
  scheduleNext();
}

function handleVisibilityChange(): void {
  if (typeof document === "undefined") return;
  if (document.hidden) {
    clearScheduled();
    return;
  }
  const now = Date.now();
  for (const entry of entries) {
    if (entry.nextAt <= now) {
      const periods = Math.floor((now - entry.nextAt) / BLINK_PERIOD_MS) + 1;
      entry.nextAt += periods * BLINK_PERIOD_MS;
    }
  }
  scheduleNext();
}

function subscribeBlink(entry: BlinkEntry): () => void {
  entries.add(entry);
  if (!listeningVisibility && typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
    listeningVisibility = true;
  }
  scheduleNext();
  return () => {
    entries.delete(entry);
    if (entries.size === 0) {
      clearScheduled();
      if (listeningVisibility && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
        listeningVisibility = false;
      }
    } else {
      scheduleNext();
    }
  };
}

/**
 * Blinks a Wisp's eyes every few seconds. An endless CSS animation made Chromium
 * recalculate styles and layout on every frame even between blinks, so the idle
 * app never stopped working. A single shared scheduler starts a short animation
 * only when one is due, and pauses while the document is hidden.
 */
export function useWispBlink(eyesRef: RefObject<SVGGElement | null>, seed: string) {
  useEffect(() => {
    const eyes = eyesRef.current;
    if (!eyes?.closest(BLINKING_WISP) || typeof eyes.animate !== "function") return;

    const firstDelay = (BLINK_START_MS - (hashSeed(seed) % BLINK_PERIOD_MS) + BLINK_PERIOD_MS) % BLINK_PERIOD_MS;
    return subscribeBlink({
      nextAt: Date.now() + firstDelay,
      blink: () => {
        eyes.animate(BLINK_KEYFRAMES, BLINK_DURATION_MS);
      },
    });
  }, [eyesRef, seed]);
}
