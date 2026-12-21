import { useCallback, useEffect, useRef, useState } from "react";

import type { CallState, CallUpdate } from "../../shared/voice-call";
import { useScreenWakeLock } from "@/hooks/use-screen-wake-lock";
import { type CallAudio, openCallAudio } from "@/lib/call-audio";
import { subscribeToProviderCredentials } from "@/lib/voice-credentials";

export interface CallCaption {
  role: "user" | "wisp";
  text: string;
}

export interface CallTranscriptEntry {
  id: number;
  role: "user" | "wisp";
  text: string;
  final: boolean;
}

export interface VoiceCallView {
  conversationId: string;
  state: CallState;
  muted: boolean;
  startedAt: number;
  caption: CallCaption | null;
  transcript: ReadonlyArray<CallTranscriptEntry>;
}

const MAX_LIVE_TRANSCRIPT_ENTRIES = 60;

/**
 * Updates the live call transcript from a caption event: partial captions update
 * the speaker's active entry in place, final captions settle it, and an empty
 * final caption removes a discarded partial (silence or echo).
 */
export function applyCallCaption(
  transcript: ReadonlyArray<CallTranscriptEntry>,
  update: Extract<CallUpdate, { type: "caption" }>,
  nextId: () => number,
): ReadonlyArray<CallTranscriptEntry> {
  const final = update.role === "user" ? update.final : (update.final ?? true);
  const text = update.text.trim();
  let activeIndex = -1;
  for (let index = transcript.length - 1; index >= 0; index--) {
    const entry = transcript[index]!;
    if (entry.role === update.role && !entry.final) {
      activeIndex = index;
      break;
    }
  }
  if (!text) {
    if (final && activeIndex >= 0) {
      return [...transcript.slice(0, activeIndex), ...transcript.slice(activeIndex + 1)];
    }
    return transcript;
  }
  if (activeIndex >= 0) {
    const next = [...transcript];
    next[activeIndex] = { ...transcript[activeIndex]!, text, final };
    return next;
  }
  const appended = [...transcript, { id: nextId(), role: update.role, text, final }];
  return appended.length > MAX_LIVE_TRANSCRIPT_ENTRIES ? appended.slice(-MAX_LIVE_TRANSCRIPT_ENTRIES) : appended;
}

export interface VoiceCallOptions {
  deviceId: string;
  language: string;
}

function microphoneError(error: unknown): string {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "Microphone access was denied.";
  if (name === "NotFoundError") return "No microphone was found.";
  if (name === "NotReadableError") return "The microphone is in use by another app.";
  return "Could not start the microphone.";
}

/**
 * One voice call with a Wisp at a time. The backend decides when the Wisp
 * speaks or stops; this plays what it sends, streams the microphone, and keeps
 * what the pill shows.
 */
export function useVoiceCall(options: VoiceCallOptions) {
  const [call, setCall] = useState<VoiceCallView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const audio = useRef<CallAudio | null>(null);
  const unsubscribe = useRef<(() => void) | null>(null);
  const latest = useRef(options);
  latest.current = options;
  // Bumped when a call ends, so a start still opening the microphone gives up.
  const attempt = useRef(0);
  const nextCaptionId = useRef(1);
  // From the press of the call button until the call ends.
  const live = useRef(false);
  useScreenWakeLock(call !== null);

  const release = useCallback(() => {
    attempt.current++;
    live.current = false;
    unsubscribe.current?.();
    unsubscribe.current = null;
    audio.current?.close();
    audio.current = null;
  }, []);

  const handleUpdate = useCallback(
    (update: CallUpdate) => {
      const current = audio.current;
      if (!current) return;
      switch (update.type) {
        case "audio":
          current.play(update.generation, update.pcm);
          return;
        case "playback":
          current.control(update.action, update.generation);
          return;
        case "state":
          if (update.state === "speaking" || update.state === "thinking") setError(null);
          setCall((view) => (view ? { ...view, state: update.state } : view));
          return;
        case "caption":
          setCall((view) => {
            if (!view) return view;
            const transcript = applyCallCaption(view.transcript, update, () => nextCaptionId.current++);
            const latestEntry = transcript.at(-1);
            return {
              ...view,
              transcript,
              caption: latestEntry ? { role: latestEntry.role, text: latestEntry.text } : null,
            };
          });
          return;
        case "error":
          setError(update.error.message);
          return;
        case "ended":
          release();
          setCall(null);
          if (update.reason === "failed") setError(update.error?.message ?? "The call ended unexpectedly.");
          return;
      }
    },
    [release],
  );

  const end = useCallback(() => {
    if (!live.current) return;
    release();
    window.wisp.endCall();
    setCall(null);
  }, [release]);

  useEffect(() => () => end(), [end]);

  const start = useCallback(
    async (conversationId: string) => {
      end();
      setError(null);
      live.current = true;
      const started = ++attempt.current;
      setCall({
        conversationId,
        state: "connecting",
        muted: false,
        startedAt: Date.now(),
        caption: null,
        transcript: [],
      });
      let opened: CallAudio;
      try {
        opened = await openCallAudio({
          deviceId: latest.current.deviceId,
          onMicrophone: (pcm) => window.wisp.sendCallAudio(pcm),
          onPlayback: (generation, state) => window.wisp.sendCallMessage({ type: "playback", generation, state }),
        });
      } catch (cause) {
        if (attempt.current !== started) return;
        live.current = false;
        setCall(null);
        setError(microphoneError(cause));
        return;
      }
      if (attempt.current !== started) {
        opened.close();
        return;
      }
      audio.current = opened;
      unsubscribe.current = window.wisp.subscribeToCall(handleUpdate);
      const result = await window.wisp.startCall({ conversationId, language: latest.current.language });
      if (result.ok || attempt.current !== started) return;
      release();
      setCall(null);
      setError(result.error.message);
    },
    [end, release, handleUpdate],
  );

  const muted = call?.muted ?? false;
  const toggleMute = useCallback(() => {
    audio.current?.setMuted(!muted);
    setCall((view) => (view ? { ...view, muted: !muted } : view));
  }, [muted]);

  const interrupt = useCallback(() => window.wisp.sendCallMessage({ type: "interrupt" }), []);
  const level = useCallback(() => audio.current?.level() ?? 0, []);

  return { call, error, dismissError: () => setError(null), start, end, toggleMute, interrupt, level };
}

/** Whether calls have their ElevenLabs key on the active server, checked again when a key changes in Settings. */
export function useCallsAvailable(): boolean {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    let active = true;
    let request = 0;
    async function refresh() {
      const current = ++request;
      try {
        const result = await window.wisp.getVoiceSettings();
        if (active && current === request) setAvailable(result.ok && result.value.calls.credentialConfigured);
      } catch {
        if (active && current === request) setAvailable(false);
      }
    }
    void refresh();
    const unsubscribe = subscribeToProviderCredentials(() => void refresh());
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);
  return available;
}
