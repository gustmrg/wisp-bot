import { useState } from "react";

import type { AiSettingsView, FallbackModelUnavailableReason } from "../../shared/contracts";
import { SearchableCombobox } from "@/components/searchable-combobox";
import {
  SettingsCard,
  SettingsGroup,
  SettingsRow,
  SettingsRowCopy,
  SettingsRowDescription,
  SettingsRowTitle,
} from "@/components/settings/settings-primitives";
import { useWispApi } from "@/lib/environment-api";
import { modelOptions, modelOptionValue, parseModelOptionValue, unavailableModelOption } from "@/lib/model-choice";

const OFF = "off";

interface FallbackModelSettingsProps {
  view: AiSettingsView;
  onViewChange: (view: AiSettingsView) => void;
}

function unavailableText(reason: FallbackModelUnavailableReason | null, providerName: string): string | null {
  switch (reason) {
    case "missing_key":
      return `Add an API key for ${providerName} to use this model. Until then, there is no fallback.`;
    case "model_unavailable":
      return "This model is no longer in the catalog, so there is no fallback. Choose another model.";
    case "same_provider":
      return `This model is from ${providerName}, the default model's provider, so it fails along with it. Choose a model from another provider.`;
    default:
      return null;
  }
}

/** Chooses the model that answers when the default model fails for good. Saves on change. */
function FallbackModelSettings({ view, onViewChange }: FallbackModelSettingsProps) {
  const api = useWispApi();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const selected = view.fallback.selection;
  const primary = view.selection;
  const providerName = (providerId: string) => view.providers.find(({ id }) => id === providerId)?.name ?? providerId;

  const options = [
    { value: OFF, label: "Off", description: "Your Wisp stops when the default model fails" },
    // A failing provider fails with all its models, so none from the default model's provider is offered.
    ...modelOptions(view, undefined, { claudeCode: false }).filter(
      ({ value }) => !primary || parseModelOptionValue(value).providerId !== primary.providerId,
    ),
  ];
  if (selected && !options.some(({ value }) => value === modelOptionValue(selected))) {
    options.push(unavailableModelOption(view, selected));
  }

  async function handleChange(value: string): Promise<void> {
    if (value === (selected ? modelOptionValue(selected) : OFF)) return;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const result = await api.saveFallbackModel({
        selection: value === OFF ? null : parseModelOptionValue(value),
      });
      if (result.ok) {
        onViewChange(result.value);
        setSaved(true);
      } else setError(result.error.message);
    } catch {
      setError("Could not save the fallback model.");
    } finally {
      setSaving(false);
    }
  }

  // Servers from before this rule do not report a fallback from the global model's provider.
  const reason =
    view.fallback.unavailable ?? (selected && selected.providerId === primary?.providerId ? "same_provider" : null);
  const unavailable = selected ? unavailableText(reason, providerName(selected.providerId)) : null;
  return (
    <SettingsGroup label="Fallback">
      <SettingsCard>
        <SettingsRow>
          <SettingsRowCopy>
            <SettingsRowTitle htmlFor="ai-fallback-model">Fallback model</SettingsRowTitle>
            <SettingsRowDescription>
              Answers when the default model fails for good, such as no credits or a rejected key.
            </SettingsRowDescription>
            {unavailable ? (
              <span role="alert" className="text-xs leading-relaxed text-warning">
                {unavailable}
              </span>
            ) : null}
            {error ? (
              <span role="alert" className="text-xs leading-relaxed text-destructive">
                {error}
              </span>
            ) : null}
          </SettingsRowCopy>
          <SearchableCombobox
            id="ai-fallback-model"
            value={selected ? modelOptionValue(selected) : OFF}
            options={options}
            disabled={saving}
            className="h-8 w-[260px] max-w-[62%] text-base"
            searchLabel="Search fallback models"
            searchPlaceholder="Search model name or ID…"
            emptyText="No models from other connected providers."
            onChange={(value) => void handleChange(value)}
          />
        </SettingsRow>
      </SettingsCard>
      <div aria-live="polite" className="mt-3">
        {saved ? <p className="m-0 text-xs text-dim">Fallback model saved.</p> : null}
      </div>
    </SettingsGroup>
  );
}

export { FallbackModelSettings };
