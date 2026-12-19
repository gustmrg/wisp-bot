import { useEffect, useState } from "react";

import { CallVoiceRow } from "@/components/call-voice-row";
import {
  SettingsCard,
  SettingsRow,
  SettingsRowCopy,
  SettingsRowDescription,
  SettingsRowTitle,
} from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { FieldDescription } from "@/components/ui/field";
import { useWispApi } from "@/lib/environment-api";
import type { IntegrationSettingsTarget } from "@/lib/plugin-access";
import type { VoiceLanguage, VoiceSettingsView } from "../../shared/voice";

interface WispCallSettingsProps {
  /** The voice this Wisp's calls speak with; undefined follows Settings. */
  callVoice: string | undefined;
  language: VoiceLanguage;
  onChangeCallVoice: (callVoice: string | null) => Promise<boolean> | void;
  onOpenSettings?: (target: IntegrationSettingsTarget) => void;
}

/** How a Wisp sounds in calls: its own voice, or the one chosen for every Wisp in Settings. */
export function WispCallSettings({ callVoice, language, onChangeCallVoice, onOpenSettings }: WispCallSettingsProps) {
  const api = useWispApi();
  const [view, setView] = useState<VoiceSettingsView | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .getVoiceSettings()
      .then((result) => {
        if (cancelled) return;
        if (result.ok) setView(result.value);
        else setError(result.error.message);
      })
      .catch(() => {
        if (!cancelled) setError("Could not load voice settings.");
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  const openVoiceSettings = onOpenSettings ? () => onOpenSettings({ section: "voice" }) : undefined;
  return (
    <div className="flex flex-col gap-5">
      <FieldDescription>
        Call this Wisp with the phone button in its conversation. ElevenLabs hears the call and speaks its replies.
      </FieldDescription>
      {error ? (
        <p role="alert" className="m-0 text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {view && !view.calls.credentialConfigured ? (
        <SettingsCard>
          <SettingsRow className="min-h-0 p-[11px]">
            <SettingsRowCopy>
              <SettingsRowTitle>ElevenLabs API key</SettingsRowTitle>
              <SettingsRowDescription>
                Add an ElevenLabs key in Settings → Voice input to call your Wisps.
              </SettingsRowDescription>
            </SettingsRowCopy>
            {openVoiceSettings ? (
              <Button variant="outline" size="sm" aria-label="Open Voice input" onClick={openVoiceSettings}>
                Open
              </Button>
            ) : null}
          </SettingsRow>
        </SettingsCard>
      ) : null}
      {view?.calls.credentialConfigured ? (
        <SettingsCard>
          <CallVoiceRow
            id="wisp-call-voice"
            active
            language={language}
            description="The voice this Wisp speaks with in calls. Press play to hear one."
            selected={callVoice}
            defaultOption={{
              label: "Default",
              description: "The voice chosen in Settings",
              voiceId: view.calls.voiceId ?? null,
            }}
            onSave={async (voiceId) =>
              (await onChangeCallVoice(voiceId)) === false ? "Could not save the voice." : undefined
            }
          />
        </SettingsCard>
      ) : null}
    </div>
  );
}
