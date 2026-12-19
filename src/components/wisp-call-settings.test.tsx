import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { WispCallSettings } from "@/components/wisp-call-settings";
import type { VoiceSettingsView } from "../../shared/voice";

function setup(options: { keySaved?: boolean; environmentVoice?: string; callVoice?: string } = {}) {
  const view: VoiceSettingsView = {
    secureStorageAvailable: true,
    providers: [],
    calls: {
      credentialConfigured: options.keySaved ?? true,
      ...(options.environmentVoice ? { voiceId: options.environmentVoice } : {}),
    },
  };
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
  Object.defineProperty(window, "wisp", {
    configurable: true,
    value: {
      getVoiceSettings: vi.fn(async () => ({ ok: true as const, value: view })),
      listCallVoices,
      previewCallVoice,
    },
  });
  const onChangeCallVoice = vi.fn(async (_voiceId: string | null) => true);
  const onOpenSettings = vi.fn();
  render(
    <WispCallSettings
      callVoice={options.callVoice}
      language="pt"
      onChangeCallVoice={onChangeCallVoice}
      onOpenSettings={onOpenSettings}
    />,
  );
  return { listCallVoices, previewCallVoice, onChangeCallVoice, onOpenSettings };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("WispCallSettings", () => {
  it("gives the Wisp a voice of its own, and hands it back to the one chosen in Settings", async () => {
    const user = userEvent.setup();
    const { onChangeCallVoice } = setup({ callVoice: "ariaId" });
    const picker = await screen.findByRole("combobox", { name: "Voice" });
    // "Saved voice" until the account's voices load.
    await waitFor(() => expect(picker).toHaveTextContent("Aria"));

    await user.click(picker);
    await user.click(await screen.findByRole("option", { name: /George/ }));
    expect(onChangeCallVoice).toHaveBeenCalledWith("georgeId");

    await user.click(screen.getByRole("combobox", { name: "Voice" }));
    await user.click(await screen.findByRole("option", { name: /^Default/ }));
    expect(onChangeCallVoice).toHaveBeenLastCalledWith(null);
  });

  it("plays the voice chosen in Settings for Default", async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      "AudioContext",
      class {
        destination = {};
        resume = vi.fn(async () => undefined);
        close = vi.fn(async () => undefined);
        decodeAudioData = vi.fn(async () => ({ duration: 1 }));
        createBufferSource() {
          return { buffer: null, connect: vi.fn(), start: vi.fn(), stop: vi.fn(), onended: null };
        }
      },
    );
    const { previewCallVoice } = setup({ environmentVoice: "georgeId" });
    expect(await screen.findByRole("combobox", { name: "Voice" })).toHaveTextContent("Default");

    await user.click(screen.getByRole("button", { name: "Play the chosen voice" }));
    expect(previewCallVoice).toHaveBeenCalledWith({ voiceId: "georgeId", language: "pt" });
  });

  it("says when the voice was not saved", async () => {
    const user = userEvent.setup();
    const { onChangeCallVoice } = setup();
    onChangeCallVoice.mockResolvedValueOnce(false);

    await user.click(await screen.findByRole("combobox", { name: "Voice" }));
    await user.click(await screen.findByRole("option", { name: /George/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not save the voice.");
  });

  it("sends the person to Voice input without an ElevenLabs key", async () => {
    const user = userEvent.setup();
    const { listCallVoices, onOpenSettings } = setup({ keySaved: false });

    await user.click(await screen.findByRole("button", { name: "Open Voice input" }));
    expect(onOpenSettings).toHaveBeenCalledWith({ section: "voice" });
    expect(screen.queryByRole("combobox", { name: "Voice" })).not.toBeInTheDocument();
    expect(listCallVoices).not.toHaveBeenCalled();
  });
});
