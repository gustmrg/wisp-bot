import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CallUpdate } from "../../shared/voice-call";
import type { WispApi } from "../../shared/contracts";
import { useVoiceCall } from "@/hooks/use-voice-call";
import type { CallAudioOptions } from "@/lib/call-audio";

const audio = vi.hoisted(() => ({
  opened: [] as Array<{ options: CallAudioOptions; play: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }>,
  refuse: undefined as DOMException | undefined,
}));

vi.mock("@/lib/call-audio", () => ({
  openCallAudio: async (options: CallAudioOptions) => {
    if (audio.refuse) throw audio.refuse;
    const opened = {
      options,
      play: vi.fn(),
      close: vi.fn(),
      control: vi.fn(),
      setMuted: vi.fn(),
      level: () => 0,
    };
    audio.opened.push(opened);
    return opened;
  },
}));

let listener: ((update: CallUpdate) => void) | undefined;
const startCall = vi.fn<WispApi["startCall"]>();
const endCall = vi.fn();

beforeEach(() => {
  audio.opened.length = 0;
  audio.refuse = undefined;
  listener = undefined;
  startCall.mockReset().mockResolvedValue({ ok: true, value: {} });
  endCall.mockReset();
  vi.stubGlobal("wisp", {
    startCall,
    endCall,
    sendCallAudio: vi.fn(),
    sendCallMessage: vi.fn(),
    subscribeToCall: (next: (update: CallUpdate) => void) => {
      listener = next;
      return () => {
        if (listener === next) listener = undefined;
      };
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useVoiceCall", () => {
  it("opens the microphone, then the call, and shows what the call reports until it ends", async () => {
    const { result } = renderHook(() => useVoiceCall({ deviceId: "default", language: "pt" }));

    await act(() => result.current.start("atlas"));
    expect(startCall).toHaveBeenCalledWith({ conversationId: "atlas", language: "pt" });
    act(() => {
      listener?.({ type: "caption", role: "user", text: "Oi", final: false });
      listener?.({ type: "caption", role: "user", text: "Oi, tudo bem?", final: true });
      listener?.({ type: "state", state: "speaking" });
      listener?.({ type: "caption", role: "wisp", text: "Oi!", final: false });
      listener?.({ type: "caption", role: "wisp", text: "Oi! Tudo certo.", final: true });
      listener?.({ type: "audio", generation: 1, pcm: new Uint8Array([1, 2]) });
    });
    expect(result.current.call).toMatchObject({
      conversationId: "atlas",
      state: "speaking",
      caption: { role: "wisp", text: "Oi! Tudo certo." },
      transcript: [
        { role: "user", text: "Oi, tudo bem?", final: true },
        { role: "wisp", text: "Oi! Tudo certo.", final: true },
      ],
    });
    expect(audio.opened[0]!.play).toHaveBeenCalledWith(1, new Uint8Array([1, 2]));

    // A stale partial that turns out to be silence/echo is removed cleanly.
    act(() => {
      listener?.({ type: "caption", role: "user", text: "ruído", final: false });
      listener?.({ type: "caption", role: "user", text: "", final: true });
    });
    expect(result.current.call?.transcript).toHaveLength(2);

    // Non-fatal in-call errors appear and clear once the next reply starts.
    act(() => {
      listener?.({
        type: "error",
        error: { code: "unavailable", message: "Could not speak that reply.", retryable: true },
      });
    });
    expect(result.current.error).toBe("Could not speak that reply.");
    act(() => {
      listener?.({ type: "state", state: "thinking" });
    });
    expect(result.current.error).toBeNull();

    act(() =>
      listener?.({
        type: "ended",
        reason: "failed",
        error: { code: "unavailable", message: "The call lost its connection to the server.", retryable: true },
      }),
    );
    expect(result.current.call).toBeNull();
    expect(result.current.error).toBe("The call lost its connection to the server.");
    expect(audio.opened[0]!.close).toHaveBeenCalled();
    expect(listener).toBeUndefined();
  });

  it("hangs up when the person ends the call or leaves", async () => {
    const { result, unmount } = renderHook(() => useVoiceCall({ deviceId: "default", language: "auto" }));
    await act(() => result.current.start("atlas"));

    act(() => result.current.end());
    expect(endCall).toHaveBeenCalledTimes(1);
    expect(result.current.call).toBeNull();

    await act(() => result.current.start("atlas"));
    unmount();
    expect(endCall).toHaveBeenCalledTimes(2);
    expect(audio.opened[1]!.close).toHaveBeenCalled();
  });

  it("says why a call could not start and releases the microphone", async () => {
    startCall.mockResolvedValue({
      ok: false,
      error: {
        code: "configuration_required",
        message: "Add an ElevenLabs API key in Settings → Voice input to call a Wisp.",
        retryable: false,
      },
    });
    const { result } = renderHook(() => useVoiceCall({ deviceId: "default", language: "auto" }));

    await act(() => result.current.start("atlas"));

    expect(result.current.call).toBeNull();
    expect(result.current.error).toBe("Add an ElevenLabs API key in Settings → Voice input to call a Wisp.");
    expect(audio.opened[0]!.close).toHaveBeenCalled();

    audio.refuse = new DOMException("denied", "NotAllowedError");
    await act(() => result.current.start("atlas"));
    expect(result.current.error).toBe("Microphone access was denied.");
    expect(startCall).toHaveBeenCalledTimes(1);
  });
});
