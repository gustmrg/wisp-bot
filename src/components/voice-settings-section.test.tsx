import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { VoiceSettingsSection } from "@/components/voice-settings-section";
import { DEFAULT_PREFERENCES, type AppPreferences } from "@/lib/app-preferences";
import type { VoiceSettingsView } from "../../shared/voice";

/** `voiceOnly` lists providers whose key is kept for voice input alone, beside a subscription sign-in. */
function view(
  configured: ReadonlyArray<string>,
  voiceOnly: ReadonlyArray<string> = [],
  callVoice?: string,
): VoiceSettingsView {
  const status = (id: "groq" | "openai" | "mistral", name: string) => ({
    id,
    name,
    credentialConfigured: configured.includes(id),
    ...(configured.includes(id) ? { credentialSource: voiceOnly.includes(id) ? "voice" : "shared" } : {}),
  });
  return {
    secureStorageAvailable: true,
    providers: [status("groq", "Groq"), status("openai", "OpenAI"), status("mistral", "Mistral")],
    calls: { credentialConfigured: configured.includes("elevenlabs"), ...(callVoice ? { voiceId: callVoice } : {}) },
  } as VoiceSettingsView;
}

function renderSection(
  preferences: AppPreferences = DEFAULT_PREFERENCES,
  configured: ReadonlyArray<string> = [],
  voiceOnly: ReadonlyArray<string> = [],
  initialCallVoice?: string,
  wispCallVoice?: string,
) {
  let saved = [...configured];
  let callVoice = initialCallVoice;
  const current = () => view(saved, voiceOnly, callVoice);
  const saveVoiceCredential = vi.fn(async () => {
    saved = [...saved, "groq"];
    return { ok: true as const, value: current() };
  });
  const removeVoiceCredential = vi.fn(async ({ providerId }: { providerId: string }) => {
    saved = saved.filter((id) => id !== providerId);
    return { ok: true as const, value: current() };
  });
  const saveCallCredential = vi.fn(async (_request: { apiKey: string }) => {
    saved = [...saved, "elevenlabs"];
    return { ok: true as const, value: current() };
  });
  const removeCallCredential = vi.fn(async () => {
    saved = saved.filter((id) => id !== "elevenlabs");
    return { ok: true as const, value: current() };
  });
  const listCallVoices = vi.fn(async () => ({
    ok: true as const,
    value: [
      { id: "ariaId", name: "Aria", description: "Default · American · Female" },
      { id: "georgeId", name: "George", description: "Default · British · Male" },
    ],
  }));
  const previewCallVoice = vi.fn(async (_request: { voiceId: string | null; language: string }) => ({
    ok: true as const,
    value: { audio: new Uint8Array([1, 2, 3]) },
  }));
  const saveCallVoice = vi.fn(async ({ voiceId }: { voiceId: string | null }) => {
    callVoice = voiceId ?? undefined;
    return { ok: true as const, value: current() };
  });
  Object.defineProperty(window, "wisp", {
    configurable: true,
    value: {
      getVoiceSettings: vi.fn(async () => ({ ok: true as const, value: current() })),
      saveVoiceCredential,
      removeVoiceCredential,
      saveCallCredential,
      removeCallCredential,
      listCallVoices,
      saveCallVoice,
      previewCallVoice,
    },
  });
  const onPreferencesChange = vi.fn();
  const onOpenProviders = vi.fn();
  const onClearWispCallVoice = vi.fn(async () => true);
  render(
    <VoiceSettingsSection
      active
      preferences={preferences}
      onPreferencesChange={onPreferencesChange}
      onOpenProviders={onOpenProviders}
      wispCallVoice={wispCallVoice}
      onClearWispCallVoice={onClearWispCallVoice}
    />,
  );
  return {
    onClearWispCallVoice,
    onPreferencesChange,
    onOpenProviders,
    saveVoiceCredential,
    removeVoiceCredential,
    saveCallCredential,
    removeCallCredential,
    listCallVoices,
    saveCallVoice,
    previewCallVoice,
  };
}

/** Web Audio's output, enough to start a sample, stop it, and say it ended. */
function stubAudio() {
  const sources: Array<{
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    onended: (() => void) | null;
  }> = [];
  class FakeAudioContext {
    destination = {};
    resume = vi.fn(async () => undefined);
    close = vi.fn(async () => undefined);
    decodeAudioData = vi.fn(async (_audio: ArrayBuffer) => ({ duration: 1 }));
    createBufferSource() {
      const source = { buffer: null, connect: vi.fn(), start: vi.fn(), stop: vi.fn(), onended: null };
      sources.push(source);
      return source;
    }
  }
  vi.stubGlobal("AudioContext", FakeAudioContext);
  return sources;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("VoiceSettingsSection", () => {
  it("saves and removes the ElevenLabs key for calls", async () => {
    const user = userEvent.setup();
    const { saveCallCredential, removeCallCredential } = renderSection();

    await user.type(await screen.findByLabelText("ElevenLabs API key"), "eleven-key");
    await user.click(screen.getByRole("button", { name: "Save ElevenLabs key" }));

    expect(saveCallCredential).toHaveBeenCalledWith({ apiKey: "eleven-key" });
    expect(await screen.findByText("ElevenLabs key saved.")).toBeInTheDocument();
    expect(screen.getByText(/Call your Wisp with the phone button/)).toBeInTheDocument();
    await user.click(screen.getAllByRole("button", { name: "Remove key" }).at(-1)!);
    await user.click(screen.getAllByRole("button", { name: "Remove key" }).at(-1)!);
    expect(removeCallCredential).toHaveBeenCalled();
    expect(await screen.findByText(/Add an ElevenLabs key to call your Wisp/)).toBeInTheDocument();
  });

  it("chooses the call voice from the ElevenLabs account once a key is saved", async () => {
    const user = userEvent.setup();
    const { saveCallVoice } = renderSection(DEFAULT_PREFERENCES, ["elevenlabs"]);
    const picker = await screen.findByRole("combobox", { name: "Voice" });
    expect(picker).toHaveTextContent("Automatic");

    await user.click(picker);
    await user.click(await screen.findByRole("option", { name: /George/ }));
    expect(saveCallVoice).toHaveBeenCalledWith({ voiceId: "georgeId" });
    expect(await screen.findByRole("combobox", { name: "Voice" })).toHaveTextContent("George");

    await user.click(screen.getByRole("combobox", { name: "Voice" }));
    await user.click(await screen.findByRole("option", { name: /Automatic/ }));
    expect(saveCallVoice).toHaveBeenLastCalledWith({ voiceId: null });
  });

  it("shows a voice saved on the Wisp itself until another is chosen, which replaces it", async () => {
    const user = userEvent.setup();
    const { saveCallVoice, onClearWispCallVoice } = renderSection(
      DEFAULT_PREFERENCES,
      ["elevenlabs"],
      [],
      "georgeId",
      "ariaId",
    );
    const picker = await screen.findByRole("combobox", { name: "Voice" });
    await waitFor(() => expect(picker).toHaveTextContent("Aria"));

    await user.click(picker);
    await user.click(await screen.findByRole("option", { name: /George/ }));
    expect(saveCallVoice).toHaveBeenCalledWith({ voiceId: "georgeId" });
    expect(onClearWispCallVoice).toHaveBeenCalledOnce();
  });

  it("plays a voice from the list in the call's language without choosing it, and stops it", async () => {
    const user = userEvent.setup();
    const sources = stubAudio();
    const { previewCallVoice, saveCallVoice } = renderSection({ ...DEFAULT_PREFERENCES, voiceLanguage: "pt" }, [
      "elevenlabs",
    ]);

    await user.click(await screen.findByRole("combobox", { name: "Voice" }));
    await user.click(await screen.findByRole("button", { name: "Play George" }));

    expect(previewCallVoice).toHaveBeenCalledWith({ voiceId: "georgeId", language: "pt" });
    expect(await screen.findByRole("button", { name: "Stop George" })).toBeInTheDocument();
    expect(sources[0]!.start).toHaveBeenCalled();
    expect(saveCallVoice).not.toHaveBeenCalled();
    expect(screen.getByRole("combobox", { name: "Voice" })).toHaveTextContent("Automatic");

    await user.click(screen.getByRole("button", { name: "Stop George" }));
    expect(sources[0]!.stop).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Play George" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Play Aria" }));
    sources[1]!.onended?.();
    expect(await screen.findByRole("button", { name: "Play Aria" })).toBeInTheDocument();
  });

  it("plays the chosen voice from beside the picker and shows why a sample failed", async () => {
    const user = userEvent.setup();
    stubAudio();
    const { previewCallVoice } = renderSection(DEFAULT_PREFERENCES, ["elevenlabs"]);
    previewCallVoice.mockResolvedValueOnce({
      ok: false,
      error: { code: "configuration_required", message: "ElevenLabs has no credit left.", retryable: false },
    } as never);

    await user.click(await screen.findByRole("button", { name: "Play the chosen voice" }));

    expect(previewCallVoice).toHaveBeenCalledWith({ voiceId: null, language: "auto" });
    expect(await screen.findByRole("alert")).toHaveTextContent("ElevenLabs has no credit left.");
  });

  it("marks a saved call voice that left the account", async () => {
    renderSection(DEFAULT_PREFERENCES, ["elevenlabs"], [], "goneId");
    expect(await screen.findByText("Saved voice (unavailable)")).toBeInTheDocument();
  });

  it("offers no call voice without an ElevenLabs key", async () => {
    const { listCallVoices } = renderSection();
    expect(await screen.findByLabelText("ElevenLabs API key")).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Voice" })).not.toBeInTheDocument();
    expect(listCallVoices).not.toHaveBeenCalled();
  });

  it("leaves auto-send off by default and turns it on", async () => {
    const user = userEvent.setup();
    const { onPreferencesChange } = renderSection();
    const autoSend = screen.getByRole("switch", { name: "Send automatically" });

    expect(autoSend).not.toBeChecked();
    expect(screen.getByText(/waits in the composer/)).toBeInTheDocument();
    await user.click(autoSend);

    expect(onPreferencesChange).toHaveBeenCalledWith(expect.objectContaining({ voiceAutoSend: true }));
  });

  it("lists fallback models from other providers with a saved key, and saves the choice", async () => {
    const user = userEvent.setup();
    const { onPreferencesChange } = renderSection(DEFAULT_PREFERENCES, ["groq", "openai"]);
    const picker = screen.getByRole("combobox", { name: "Fallback model" });
    expect(picker).toHaveTextContent("Off");

    await user.click(picker);
    expect(await screen.findByRole("option", { name: /Off/ })).toBeInTheDocument();
    // Groq is the provider above, so none of its models is offered, and Mistral has no key.
    expect(screen.queryByRole("option", { name: /Whisper Large v3/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Voxtral/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("option", { name: /GPT-4o mini Transcribe/ }));

    expect(onPreferencesChange).toHaveBeenLastCalledWith({
      ...DEFAULT_PREFERENCES,
      voiceFallback: { providerId: "openai", modelId: "gpt-4o-mini-transcribe" },
    });
  });

  it("turns the fallback off", async () => {
    const user = userEvent.setup();
    const voiceFallback = { providerId: "openai" as const, modelId: "whisper-1" };
    const { onPreferencesChange } = renderSection({ ...DEFAULT_PREFERENCES, voiceFallback }, ["groq", "openai"]);

    await user.click(screen.getByRole("combobox", { name: "Fallback model" }));
    await user.click(await screen.findByRole("option", { name: /Off/ }));

    expect(onPreferencesChange).toHaveBeenLastCalledWith({ ...DEFAULT_PREFERENCES, voiceFallback: null });
  });

  it("says a saved fallback on the provider above fails along with it", async () => {
    const voiceFallback = { providerId: "groq" as const, modelId: "whisper-large-v3" };
    renderSection({ ...DEFAULT_PREFERENCES, voiceFallback }, ["groq", "openai"]);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This model is from Groq, the provider above, so it fails along with it.",
    );
    expect(screen.getByRole("combobox", { name: "Fallback model" })).toHaveTextContent(
      "Whisper Large v3 (unavailable)",
    );
  });

  it("says why a saved fallback is not used and keeps it selected", async () => {
    const voiceFallback = { providerId: "mistral" as const, modelId: "voxtral-mini-latest" };
    renderSection({ ...DEFAULT_PREFERENCES, voiceFallback }, ["groq"]);

    expect(await screen.findByRole("alert")).toHaveTextContent("Add an API key for Mistral to use this model.");
    expect(screen.getByRole("combobox", { name: "Fallback model" })).toHaveTextContent(
      "Voxtral Mini Transcribe (unavailable)",
    );
  });

  it("saves a key for the selected provider without keeping it in the form", async () => {
    const user = userEvent.setup();
    const { saveVoiceCredential } = renderSection();
    expect(await screen.findByText(/Add a Groq key to use voice input/)).toBeInTheDocument();

    await user.type(screen.getByLabelText("Groq API key"), "gsk-secret");
    await user.click(screen.getByRole("button", { name: "Save key" }));

    expect(saveVoiceCredential).toHaveBeenCalledWith({ providerId: "groq", apiKey: "gsk-secret" });
    expect(await screen.findByText("Groq key saved.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Groq API key")).not.toBeInTheDocument();
    expect(screen.getByText("Uses your Groq key from Providers.")).toBeInTheDocument();
  });

  it("sends a key shared with chat models to Providers instead of editing it here", async () => {
    const user = userEvent.setup();
    const { onOpenProviders } = renderSection(
      { ...DEFAULT_PREFERENCES, voiceProvider: "openai", voiceModel: "whisper-1" },
      ["openai"],
    );

    expect(await screen.findByText("Uses your OpenAI key from Providers.")).toBeInTheDocument();
    expect(screen.queryByLabelText("OpenAI API key")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove key" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Manage" }));

    expect(onOpenProviders).toHaveBeenCalledOnce();
  });

  it("says a key kept for voice input alone leaves the sign-in in place", async () => {
    const user = userEvent.setup();
    const { removeVoiceCredential } = renderSection(
      { ...DEFAULT_PREFERENCES, voiceProvider: "openai", voiceModel: "whisper-1" },
      ["openai"],
      ["openai"],
    );

    expect(
      await screen.findByText(/Saved for voice input only; your models use your OpenAI sign-in/),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove key" }));
    expect(screen.getByText(/Voice input with OpenAI stops working .* Your sign-in is kept/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove key" }));

    expect(removeVoiceCredential).toHaveBeenCalledWith({ providerId: "openai" });
    expect(await screen.findByText(/Add a OpenAI key to use voice input/)).toBeInTheDocument();
  });
});
