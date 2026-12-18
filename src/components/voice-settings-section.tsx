import { LoaderCircleIcon, PlayIcon, SquareIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { PreferenceSwitch, SettingsSelect, type SettingsOption } from "@/components/general-settings-sections";
import { SearchableCombobox } from "@/components/searchable-combobox";
import {
  ConfirmAction,
  SettingsCard,
  SettingsGroup,
  SettingsRow,
  SettingsRowCopy,
  SettingsRowDescription,
  SettingsRowTitle,
} from "@/components/settings/settings-primitives";
import { SettingsPanelTitle } from "@/components/settings/settings-scope";
import { Button } from "@/components/ui/button";
import { SecretInput } from "@/components/ui/secret-input";
import { useVoicePreview } from "@/hooks/use-voice-preview";
import type { AppPreferences } from "@/lib/app-preferences";
import { useWispApi } from "@/lib/environment-api";
import { formatShortcut } from "@/lib/shortcuts";
import { notifyProviderCredentialsChanged } from "@/lib/voice-credentials";
import {
  defaultVoiceModel,
  isVoiceLanguage,
  isVoiceModel,
  isVoiceProviderId,
  VOICE_LANGUAGES,
  VOICE_PROVIDERS,
  voiceProvider,
  type CallVoice,
  type VoiceLanguage,
  type VoiceModelChoice,
  type VoiceSettingsView,
} from "../../shared/voice";

interface VoiceSettingsSectionProps {
  active: boolean;
  preferences: AppPreferences;
  onPreferencesChange: (preferences: AppPreferences) => void;
  onOpenProviders: () => void;
}

const PROVIDER_OPTIONS: SettingsOption[] = VOICE_PROVIDERS.map((provider) => ({
  value: provider.id,
  label: provider.name,
}));
const LANGUAGE_OPTIONS: SettingsOption[] = VOICE_LANGUAGES.map((language) => ({ ...language }));

/** Input devices the browser already exposes; never asks for recording permission. */
function useMicrophones(active: boolean): SettingsOption[] {
  const [microphones, setMicrophones] = useState<SettingsOption[]>([]);
  useEffect(() => {
    const mediaDevices = navigator.mediaDevices;
    if (!active || !mediaDevices?.enumerateDevices) return;
    let current = true;
    let request = 0;
    async function refreshMicrophones() {
      const version = ++request;
      try {
        const devices = await mediaDevices.enumerateDevices();
        if (!current || version !== request) return;
        setMicrophones(
          devices
            .filter((device) => device.kind === "audioinput" && device.deviceId && device.deviceId !== "default")
            .map((device, index) => ({ value: device.deviceId, label: device.label || `Microphone ${index + 1}` })),
        );
      } catch {
        if (current && version === request) setMicrophones([]);
      }
    }
    void refreshMicrophones();
    mediaDevices.addEventListener("devicechange", refreshMicrophones);
    return () => {
      current = false;
      mediaDevices.removeEventListener("devicechange", refreshMicrophones);
    };
  }, [active]);
  return microphones;
}

function VoiceSettingsSection({
  active,
  preferences,
  onPreferencesChange,
  onOpenProviders,
}: VoiceSettingsSectionProps) {
  const api = useWispApi();
  const microphones = useMicrophones(active);
  const [view, setView] = useState<VoiceSettingsView | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!active) return;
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
  }, [active, api]);

  const provider = voiceProvider(preferences.voiceProvider) ?? VOICE_PROVIDERS[0];
  const providerStatus = view?.providers.find(({ id }) => id === provider.id);
  const modelOptions: SettingsOption[] = provider.models.map((model) => ({ value: model.id, label: model.name }));
  const microphoneOptions = [{ value: "default", label: "System Default" }, ...microphones];
  if (!microphoneOptions.some((option) => option.value === preferences.microphone)) {
    microphoneOptions.push({ value: preferences.microphone, label: "Saved microphone (unavailable)" });
  }

  async function handleSaveKey(): Promise<void> {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const result = await api.saveVoiceCredential({ providerId: provider.id, apiKey });
      if (result.ok) {
        setView(result.value);
        setApiKey("");
        setSaved(true);
        notifyProviderCredentialsChanged();
      } else {
        setError(result.error.message);
      }
    } catch {
      setError("Could not save the API key.");
    } finally {
      setSaving(false);
    }
  }

  /** Only a key kept for voice input alone is removed here; a shared key is managed under Providers. */
  async function handleRemoveKey(): Promise<void> {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const result = await api.removeVoiceCredential({ providerId: provider.id });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setView(result.value);
      notifyProviderCredentialsChanged();
    } catch {
      setError("Could not remove the API key.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      className="overflow-y-auto px-[30px] py-6 max-[620px]:px-4 max-[620px]:py-5 [&>*]:max-w-[760px]"
      id="voice-settings-panel"
      aria-labelledby="voice-settings-title"
      hidden={!active}
    >
      <SettingsPanelTitle id="voice-settings-title" scope="environment">
        Voice input
      </SettingsPanelTitle>
      <p className="mb-[22px] text-dim text-xs leading-relaxed">
        Dictate with the microphone button or {formatShortcut(preferences.shortcuts.voiceInput)}. Recordings go to your
        provider for transcription and are not stored.
      </p>
      <div className="animate-panel-in">
        <SettingsGroup label="Recording">
          <SettingsCard variant="stacked">
            <SettingsRow>
              <SettingsRowCopy>
                <SettingsRowTitle htmlFor="voice-microphone">Microphone</SettingsRowTitle>
                {/* Browsers hide device names until the microphone has been used once. */}
                <SettingsRowDescription>
                  {!microphones.length || microphones.some(({ label }) => label.startsWith("Microphone "))
                    ? "Microphone used on this device. Device names appear after Wisp first uses it."
                    : "Microphone used on this device."}
                </SettingsRowDescription>
              </SettingsRowCopy>
              <SettingsSelect
                id="voice-microphone"
                value={preferences.microphone}
                options={microphoneOptions}
                onChange={(microphone) => onPreferencesChange({ ...preferences, microphone })}
              />
            </SettingsRow>
            <SettingsRow>
              <SettingsRowCopy>
                <SettingsRowTitle>Send automatically</SettingsRowTitle>
                <SettingsRowDescription>
                  {preferences.voiceAutoSend
                    ? "The message is sent as soon as it is transcribed."
                    : "The transcript waits in the composer so you can review it before sending."}
                </SettingsRowDescription>
              </SettingsRowCopy>
              <PreferenceSwitch
                label="Send automatically"
                checked={preferences.voiceAutoSend}
                onChange={() => onPreferencesChange({ ...preferences, voiceAutoSend: !preferences.voiceAutoSend })}
              />
            </SettingsRow>
          </SettingsCard>
        </SettingsGroup>

        <SettingsGroup label="Transcription">
          <SettingsCard variant="stacked">
            <SettingsRow>
              <SettingsRowCopy>
                <SettingsRowTitle htmlFor="voice-provider">Provider</SettingsRowTitle>
              </SettingsRowCopy>
              <SettingsSelect
                id="voice-provider"
                value={provider.id}
                options={PROVIDER_OPTIONS}
                onChange={(value) => {
                  if (!isVoiceProviderId(value)) return;
                  onPreferencesChange({ ...preferences, voiceProvider: value, voiceModel: defaultVoiceModel(value) });
                  setApiKey("");
                  setError(null);
                  setSaved(false);
                }}
              />
            </SettingsRow>
            <SettingsRow>
              <SettingsRowCopy>
                <SettingsRowTitle htmlFor="voice-model">Model</SettingsRowTitle>
              </SettingsRowCopy>
              <SettingsSelect
                id="voice-model"
                value={preferences.voiceModel}
                options={modelOptions}
                onChange={(voiceModel) => onPreferencesChange({ ...preferences, voiceModel })}
              />
            </SettingsRow>
            <SettingsRow>
              <SettingsRowCopy>
                <SettingsRowTitle htmlFor="voice-language">Language</SettingsRowTitle>
              </SettingsRowCopy>
              <SettingsSelect
                id="voice-language"
                value={preferences.voiceLanguage}
                options={LANGUAGE_OPTIONS}
                onChange={(value) => {
                  if (isVoiceLanguage(value)) onPreferencesChange({ ...preferences, voiceLanguage: value });
                }}
              />
            </SettingsRow>
            <FallbackVoiceModel view={view} preferences={preferences} onPreferencesChange={onPreferencesChange} />
          </SettingsCard>
        </SettingsGroup>

        <SettingsGroup label="API key">
          <SettingsCard>
            {providerStatus?.credentialConfigured && providerStatus.credentialSource !== "voice" ? (
              <SettingsRow>
                <SettingsRowCopy>
                  <SettingsRowTitle>{provider.name} API key</SettingsRowTitle>
                  <SettingsRowDescription>Uses your {provider.name} key from Providers.</SettingsRowDescription>
                </SettingsRowCopy>
                <Button type="button" variant="ghost" className="shrink-0" onClick={onOpenProviders}>
                  Manage
                </Button>
              </SettingsRow>
            ) : (
              <div className="flex flex-col gap-3 px-3.5 py-3.5">
                <div className="flex flex-wrap items-start gap-3">
                  <SettingsRowCopy>
                    <SettingsRowTitle htmlFor="voice-api-key">{provider.name} API key</SettingsRowTitle>
                    <SettingsRowDescription>
                      {providerStatus?.credentialConfigured
                        ? `Saved for voice input only; your models use your ${provider.name} sign-in.`
                        : `Add a ${provider.name} key to use voice input.`}
                    </SettingsRowDescription>
                  </SettingsRowCopy>
                  {providerStatus?.credentialConfigured ? (
                    <ConfirmAction
                      label="Remove key"
                      confirmLabel="Remove key"
                      variant="ghost"
                      className="shrink-0"
                      disabled={saving}
                      description={`Voice input with ${provider.name} stops working until you enter a new key. Your sign-in is kept.`}
                      onConfirm={() => void handleRemoveKey()}
                    />
                  ) : null}
                </div>
                <div className="flex gap-2">
                  <SecretInput
                    id="voice-api-key"
                    autoComplete="new-password"
                    value={apiKey}
                    disabled={view ? !view.secureStorageAvailable : true}
                    placeholder={providerStatus?.credentialConfigured ? "Saved — enter a replacement" : "Enter API key"}
                    onChange={(event) => {
                      setApiKey(event.currentTarget.value);
                      setError(null);
                      setSaved(false);
                    }}
                  />
                  <Button type="button" disabled={saving || !apiKey.trim()} onClick={() => void handleSaveKey()}>
                    {saving ? "Saving…" : "Save key"}
                  </Button>
                </div>
                {view && !view.secureStorageAvailable ? (
                  <p className="m-0 text-xs leading-relaxed text-destructive">
                    Secure credential storage is unavailable. Wisp will not save an API key as plaintext.
                  </p>
                ) : null}
              </div>
            )}
          </SettingsCard>
        </SettingsGroup>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <div aria-live="polite">
            {error ? <p className="m-0 text-xs text-destructive">{error}</p> : null}
            {saved ? <p className="m-0 text-xs text-dim">{provider.name} key saved.</p> : null}
          </div>
        </div>
        <CallSettings active={active} language={preferences.voiceLanguage} view={view} onViewChange={setView} />
      </div>
    </section>
  );
}

/**
 * The ElevenLabs key voice calls use for transcription and speech. It stays
 * on the server; calls start from the phone button in a Wisp's conversation.
 */
function CallSettings({
  active,
  language,
  view,
  onViewChange,
}: {
  active: boolean;
  language: VoiceLanguage;
  view: VoiceSettingsView | null;
  onViewChange: (view: VoiceSettingsView) => void;
}) {
  const api = useWispApi();
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ text: string; failed: boolean } | null>(null);
  const configured = view?.calls.credentialConfigured ?? false;

  async function change(action: () => ReturnType<typeof api.removeCallCredential>, done: string): Promise<void> {
    setSaving(true);
    setMessage(null);
    try {
      const result = await action();
      if (!result.ok) {
        setMessage({ text: result.error.message, failed: true });
        return;
      }
      onViewChange(result.value);
      setApiKey("");
      setMessage({ text: done, failed: false });
      notifyProviderCredentialsChanged();
    } catch {
      setMessage({ text: "Could not change the ElevenLabs key.", failed: true });
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsGroup label="Calls">
      <SettingsCard variant="stacked">
        <div className="flex flex-col gap-3 px-3.5 py-3.5">
          <div className="flex flex-wrap items-start gap-3">
            <SettingsRowCopy>
              <SettingsRowTitle htmlFor="call-api-key">ElevenLabs API key</SettingsRowTitle>
              <SettingsRowDescription>
                {configured
                  ? "Call a Wisp with the phone button in its conversation. ElevenLabs hears the call and speaks the Wisp's replies."
                  : "Add an ElevenLabs key to call your Wisps. ElevenLabs hears the call and speaks the Wisp's replies."}
              </SettingsRowDescription>
            </SettingsRowCopy>
            {configured ? (
              <ConfirmAction
                label="Remove key"
                confirmLabel="Remove key"
                variant="ghost"
                className="shrink-0"
                disabled={saving}
                description="Calls stop working until you enter a new key."
                onConfirm={() => void change(() => api.removeCallCredential(), "ElevenLabs key removed.")}
              />
            ) : null}
          </div>
          <div className="flex gap-2">
            <SecretInput
              id="call-api-key"
              autoComplete="new-password"
              value={apiKey}
              disabled={view ? !view.secureStorageAvailable : true}
              placeholder={configured ? "Saved — enter a replacement" : "Enter API key"}
              onChange={(event) => {
                setApiKey(event.currentTarget.value);
                setMessage(null);
              }}
            />
            <Button
              type="button"
              aria-label="Save ElevenLabs key"
              disabled={saving || !apiKey.trim()}
              onClick={() => void change(() => api.saveCallCredential({ apiKey }), "ElevenLabs key saved.")}
            >
              {saving ? "Saving…" : "Save key"}
            </Button>
          </div>
          {message ? (
            <p aria-live="polite" className={message.failed ? "m-0 text-xs text-destructive" : "m-0 text-xs text-dim"}>
              {message.text}
            </p>
          ) : null}
        </div>
        {configured && view ? (
          <CallVoiceRow active={active} language={language} view={view} onViewChange={onViewChange} />
        ) : null}
      </SettingsCard>
    </SettingsGroup>
  );
}

const AUTOMATIC_VOICE = "automatic";

/**
 * Chooses the voice calls speak with from the voices in the ElevenLabs
 * account. Automatic keeps the voice that sounds native in the call's
 * language. Each voice plays ElevenLabs' recorded sample before it is chosen.
 */
function CallVoiceRow({
  active,
  language,
  view,
  onViewChange,
}: {
  active: boolean;
  language: VoiceLanguage;
  view: VoiceSettingsView;
  onViewChange: (view: VoiceSettingsView) => void;
}) {
  const api = useWispApi();
  const voicePreview = useVoicePreview(language);
  const { stop: stopPreview } = voicePreview;
  useEffect(() => {
    if (!active) stopPreview();
  }, [active, stopPreview]);
  const [voices, setVoices] = useState<CallVoice[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selected = view.calls.voiceId;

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
    const voiceId = value === AUTOMATIC_VOICE ? null : value;
    if (voiceId === (selected ?? null)) return;
    setSaving(true);
    setError(null);
    try {
      const result = await api.saveCallVoice({ voiceId });
      if (result.ok) onViewChange(result.value);
      else setError(result.error.message);
    } catch {
      setError("Could not save the voice.");
    } finally {
      setSaving(false);
    }
  }

  const options = [
    { value: AUTOMATIC_VOICE, label: "Automatic", description: "A voice that suits the call's language" },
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
  const voiceIdOf = (value: string) => (value === AUTOMATIC_VOICE ? null : value);
  const failure = error ?? voicePreview.error;
  return (
    <SettingsRow>
      <SettingsRowCopy>
        <SettingsRowTitle htmlFor="call-voice">Voice</SettingsRowTitle>
        <SettingsRowDescription>
          The voice your Wisps speak with in calls. Press play to hear one.
        </SettingsRowDescription>
        {failure ? (
          <span role="alert" className="text-xs leading-relaxed text-destructive">
            {failure}
          </span>
        ) : null}
      </SettingsRowCopy>
      <div className="flex max-w-[62%] shrink-0 items-center gap-1 max-[620px]:max-w-full">
        <SearchableCombobox
          id="call-voice"
          value={selected ?? AUTOMATIC_VOICE}
          options={options}
          disabled={saving}
          className="h-8 w-[260px] min-w-0 text-base"
          searchLabel="Search voices"
          searchPlaceholder="Search voice name…"
          emptyText={voices ? "No voices match." : "Loading voices…"}
          onChange={(value) => void choose(value)}
          optionAction={(option) => playButton(voiceIdOf(option.value), option.label, true)}
        />
        {playButton(selected ?? null, "the chosen voice", false)}
      </div>
    </SettingsRow>
  );
}

const OFF = "off";

const choiceValue = ({ providerId, modelId }: VoiceModelChoice) => `${providerId}:${modelId}`;

function choiceOf(value: string): VoiceModelChoice | undefined {
  const separator = value.indexOf(":");
  const providerId = value.slice(0, separator);
  const modelId = value.slice(separator + 1);
  return isVoiceProviderId(providerId) && isVoiceModel(providerId, modelId) ? { providerId, modelId } : undefined;
}

function modelOption({ providerId, modelId }: VoiceModelChoice) {
  const provider = voiceProvider(providerId);
  const model = provider?.models.find(({ id }) => id === modelId);
  return {
    value: choiceValue({ providerId, modelId }),
    label: model?.name ?? modelId,
    description: `${provider?.name ?? providerId} · ${modelId}`,
  };
}

/**
 * Chooses the model a recording goes to when the provider above cannot
 * transcribe it (SWE-253), like the fallback model in AI Model. Only models
 * from other providers with a saved key are listed: a provider that is down,
 * rate limited, or refusing its key fails all of its models at once.
 */
function FallbackVoiceModel({
  view,
  preferences,
  onPreferencesChange,
}: {
  view: VoiceSettingsView | null;
  preferences: AppPreferences;
  onPreferencesChange: (preferences: AppPreferences) => void;
}) {
  const selected = preferences.voiceFallback;
  const keyed = new Set((view?.providers ?? []).filter((status) => status.credentialConfigured).map(({ id }) => id));
  const primaryName = voiceProvider(preferences.voiceProvider)?.name ?? preferences.voiceProvider;
  const options = [
    { value: OFF, label: "Off", description: "Voice input stops when the provider fails" },
    ...VOICE_PROVIDERS.filter(({ id }) => keyed.has(id) && id !== preferences.voiceProvider).flatMap((provider) =>
      provider.models.map((model) => modelOption({ providerId: provider.id, modelId: model.id })),
    ),
  ];
  if (selected && !options.some(({ value }) => value === choiceValue(selected))) {
    const option = modelOption(selected);
    options.push({ ...option, label: `${option.label} (unavailable)` });
  }
  const providerName = selected ? (voiceProvider(selected.providerId)?.name ?? selected.providerId) : "";
  // Said only once the keys are known, so the warning never flashes while they load.
  const unavailable =
    !selected || !view
      ? null
      : !keyed.has(selected.providerId)
        ? `Add an API key for ${providerName} to use this model. Until then, voice input has no fallback.`
        : selected.providerId === preferences.voiceProvider
          ? `This model is from ${primaryName}, the provider above, so it fails along with it. Choose a model from another provider.`
          : null;
  return (
    <SettingsRow>
      <SettingsRowCopy>
        <SettingsRowTitle htmlFor="voice-fallback-model">Fallback model</SettingsRowTitle>
        <SettingsRowDescription>Transcribes the recording when the provider above fails.</SettingsRowDescription>
        {unavailable ? (
          <span role="alert" className="text-xs leading-relaxed text-warning">
            {unavailable}
          </span>
        ) : null}
      </SettingsRowCopy>
      <SearchableCombobox
        id="voice-fallback-model"
        value={selected ? choiceValue(selected) : OFF}
        options={options}
        className="h-8 w-[260px] max-w-[62%] text-base"
        searchLabel="Search fallback models"
        searchPlaceholder="Search model name or ID…"
        emptyText="No models from providers with a saved key."
        onChange={(value) =>
          onPreferencesChange({ ...preferences, voiceFallback: value === OFF ? null : (choiceOf(value) ?? null) })
        }
      />
    </SettingsRow>
  );
}

export { VoiceSettingsSection };
