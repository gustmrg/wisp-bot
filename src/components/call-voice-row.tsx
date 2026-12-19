import { LoaderCircleIcon, PlayIcon, SquareIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { SearchableCombobox, type SearchableOption } from "@/components/searchable-combobox";
import {
  SettingsRow,
  SettingsRowCopy,
  SettingsRowDescription,
  SettingsRowTitle,
} from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { useVoicePreview } from "@/hooks/use-voice-preview";
import { useWispApi } from "@/lib/environment-api";
import type { CallVoice, VoiceLanguage } from "../../shared/voice";

const DEFAULT_VOICE = "default";

export interface CallVoiceDefault {
  label: string;
  description: string;
  /** The voice its play button plays; null is the one the call's language picks. */
  voiceId: string | null;
}

interface CallVoiceRowProps {
  id: string;
  active: boolean;
  language: VoiceLanguage;
  description: ReactNode;
  /** The chosen voice; undefined is the default option. */
  selected: string | undefined;
  /** The first option, which leaves the voice unchosen. */
  defaultOption: CallVoiceDefault;
  /** Saves the choice, null for the default option, and resolves to an error message when it fails. */
  onSave: (voiceId: string | null) => Promise<string | undefined>;
}

/**
 * Chooses a call voice from the voices in the ElevenLabs account. Each voice
 * plays ElevenLabs' recorded sample before it is chosen.
 */
export function CallVoiceRow({
  id,
  active,
  language,
  description,
  selected,
  defaultOption,
  onSave,
}: CallVoiceRowProps) {
  const api = useWispApi();
  const voicePreview = useVoicePreview(language);
  const { stop: stopPreview } = voicePreview;
  useEffect(() => {
    if (!active) stopPreview();
  }, [active, stopPreview]);
  const [voices, setVoices] = useState<CallVoice[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    setVoices(null);
    setError(null);
    void api
      .listCallVoices()
      .then((result) => {
        if (cancelled) return;
        if (result.ok) setVoices(result.value);
        else setError(result.error.message);
      })
      .catch(() => {
        if (!cancelled) setError("Could not load your ElevenLabs voices.");
      });
    return () => {
      cancelled = true;
    };
  }, [active, api]);

  async function choose(value: string): Promise<void> {
    const voiceId = value === DEFAULT_VOICE ? null : value;
    if (voiceId === (selected ?? null)) return;
    setSaving(true);
    setError(null);
    try {
      const failure = await onSave(voiceId);
      if (failure) setError(failure);
    } catch {
      setError("Could not save the voice.");
    } finally {
      setSaving(false);
    }
  }

  const options: SearchableOption[] = [
    { value: DEFAULT_VOICE, label: defaultOption.label, description: defaultOption.description },
    ...(voices ?? []).map((voice) => ({
      value: voice.id,
      label: voice.name,
      ...(voice.description ? { description: voice.description } : {}),
    })),
  ];
  if (selected && !options.some(({ value }) => value === selected)) {
    // Until the voices load, or after the voice left the account.
    options.push({ value: selected, label: voices ? "Saved voice (unavailable)" : "Saved voice" });
  }
  const voiceIdOf = (value: string) => (value === DEFAULT_VOICE ? defaultOption.voiceId : value);
  const playButton = (voiceId: string | null, label: string, inList: boolean) => {
    const status = voicePreview.preview?.voiceId === voiceId ? voicePreview.preview.status : null;
    return (
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        // Inside the list, arrow keys move between voices; the button beside the picker plays the chosen one.
        tabIndex={inList ? -1 : undefined}
        aria-label={`${status ? "Stop" : "Play"} ${label}`}
        className="shrink-0 text-dim hover:text-foreground"
        onClick={() => void voicePreview.toggle(voiceId)}
      >
        {status === "loading" ? (
          <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin" />
        ) : status === "playing" ? (
          <SquareIcon aria-hidden="true" className="size-3 fill-current" />
        ) : (
          <PlayIcon aria-hidden="true" className="size-3.5 fill-current" />
        )}
      </Button>
    );
  };
  const failure = error ?? voicePreview.error;
  return (
    <SettingsRow>
      <SettingsRowCopy>
        <SettingsRowTitle htmlFor={id}>Voice</SettingsRowTitle>
        <SettingsRowDescription>{description}</SettingsRowDescription>
        {failure ? (
          <span role="alert" className="text-xs leading-relaxed text-destructive">
            {failure}
          </span>
        ) : null}
      </SettingsRowCopy>
      <div className="flex max-w-[62%] shrink-0 items-center gap-1 max-[620px]:max-w-full">
        <SearchableCombobox
          id={id}
          value={selected ?? DEFAULT_VOICE}
          options={options}
          disabled={saving}
          className="h-8 w-[260px] min-w-0 text-base"
          searchLabel="Search voices"
          searchPlaceholder="Search voice name…"
          emptyText={voices ? "No voices match." : "Loading voices…"}
          onChange={(value) => void choose(value)}
          optionAction={(option) => playButton(voiceIdOf(option.value), option.label, true)}
        />
        {playButton(selected ?? defaultOption.voiceId, "the chosen voice", false)}
      </div>
    </SettingsRow>
  );
}
