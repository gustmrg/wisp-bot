import { useCallback, useEffect, useRef, useState } from "react";

import { useWispApi } from "@/lib/environment-api";
import type { VoiceLanguage } from "../../shared/voice";

export interface VoicePreviewState {
  /** The voice being previewed; null is the voice the call's language picks. */
  voiceId: string | null;
  status: "loading" | "playing";
}

/**
 * Plays ElevenLabs' recorded sample of a call voice, one at a time. Playing the voice that
 * is already playing, or loading, stops it.
 */
export function useVoicePreview(language: VoiceLanguage) {
  const api = useWispApi();
  const [preview, setPreview] = useState<VoicePreviewState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const current = useRef<VoicePreviewState | null>(null);
  const output = useRef<AudioContext | null>(null);
  const stopSource = useRef<(() => void) | null>(null);
  // Bumped by every play and stop, so a sample that arrives late is dropped.
  const attempt = useRef(0);

  const show = useCallback((next: VoicePreviewState | null) => {
    current.current = next;
    setPreview(next);
  }, []);

  const stop = useCallback(() => {
    attempt.current++;
    stopSource.current?.();
    stopSource.current = null;
    show(null);
  }, [show]);

  useEffect(
    () => () => {
      attempt.current++;
      stopSource.current?.();
      void output.current?.close();
      output.current = null;
    },
    [],
  );

  const toggle = useCallback(
    async (voiceId: string | null) => {
      const replaying = current.current?.voiceId === voiceId;
      stop();
      setError(null);
      if (replaying) return;
      // Made and resumed inside the press, so browsers that wait for a gesture let it play.
      output.current ??= new AudioContext();
      const context = output.current;
      void context.resume();
      const id = ++attempt.current;
      show({ voiceId, status: "loading" });
      try {
        const result = await api.previewCallVoice({ voiceId, language });
        if (id !== attempt.current) return;
        if (!result.ok) {
          setError(result.error.message);
          show(null);
          return;
        }
        const { audio } = result.value;
        // A copy: decoding takes the buffer over, and the bytes may share a larger one.
        const buffer = await context.decodeAudioData(audio.slice().buffer);
        if (id !== attempt.current) return;
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        source.onended = () => {
          if (id !== attempt.current) return;
          stopSource.current = null;
          show(null);
        };
        stopSource.current = () => {
          source.onended = null;
          source.stop();
        };
        source.start();
        show({ voiceId, status: "playing" });
      } catch {
        if (id !== attempt.current) return;
        setError("Could not play the voice.");
        show(null);
      }
    },
    [api, language, show, stop],
  );

  return { preview, error, toggle, stop };
}
