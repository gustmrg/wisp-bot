import { useCallback, useEffect, useRef, useState } from "react";

import type { CallState, CallUpdate } from "../../shared/voice-call";
import { useScreenWakeLock } from "@/hooks/use-screen-wake-lock";
import { type CallAudio, openCallAudio } from "@/lib/call-audio";
import { subscribeToProviderCredentials } from "@/lib/voice-credentials";

export interface CallCaption {
  role: "user" | "wisp";
  text: string;
}

export interface VoiceCallView {
  conversationId: string;
  state: CallState;
  muted: boolean;
  startedAt: number;
  caption: CallCaption | null;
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
          setCall((view) => (view ? { ...view, state: update.state } : view));
          return;
        case "caption":
          setCall((view) => (view ? { ...view, caption: { role: update.role, text: update.text } } : view));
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
      setCall({ conversationId, state: "connecting", muted: false, startedAt: Date.now(), caption: null });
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
