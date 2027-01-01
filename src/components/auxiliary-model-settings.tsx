import { useState, type ReactNode } from "react";

import type { AiSettingsView, AuxiliaryModelView, AuxiliaryTask } from "../../shared/contracts";
import { SearchableCombobox } from "@/components/searchable-combobox";
import { useWispApi } from "@/lib/environment-api";
import { modelOptions, modelOptionValue, parseModelOptionValue, unavailableModelOption } from "@/lib/model-choice";
import {
  SettingsCard,
  SettingsGroup,
  SettingsRow,
  SettingsRowCopy,
  SettingsRowDescription,
  SettingsRowTitle,
} from "@/components/settings/settings-primitives";

const OFF = "off";

interface AuxiliaryModelSettingsProps {
  view: AiSettingsView;
  onViewChange: (view: AiSettingsView) => void;
}

function imageUnavailableText(slot: AuxiliaryModelView, providerName: string): string | null {
  switch (slot.unavailable) {
    case "missing_key":
      return `Add an API key for ${providerName} to use this model. Until then, images are not sent to it.`;
    case "model_unavailable":
      return "This model is no longer in the catalog, so images are not sent to it. Choose another model.";
    case "no_image_input":
      return "This model no longer accepts images, so images are not sent to it. Choose another model.";
    default:
      return null;
  }
}

function dreamingUnavailableText(slot: AuxiliaryModelView, providerName: string): string | null {
  switch (slot.unavailable) {
    case "missing_key":
      return `Add an API key for ${providerName} to use this model. Until then, your Wisp doesn't dream.`;
    case "model_unavailable":
      return "This model is no longer in the catalog, so your Wisp doesn't dream. Choose another model.";
    default:
      return null;
  }
}

/** One auxiliary task's picker. Saves on change. */
function AuxiliaryModelRow({
  task,
  id,
  title,
  description,
  slot,
  options,
  unavailable,
  searchLabel,
  emptyText,
  savedMessage,
  saveFailedMessage,
  onViewChange,
  onSaved,
}: {
  task: AuxiliaryTask;
  id: string;
  title: string;
  description: ReactNode;
  slot: AuxiliaryModelView;
  /** Off first, then the models, then a saved model no longer offered. */
  options: ReadonlyArray<{ value: string; label: string; description: string; iconSrc?: string | undefined }>;
  unavailable: string | null;
  searchLabel: string;
  emptyText: string;
  savedMessage: string;
  saveFailedMessage: string;
  onViewChange: (view: AiSettingsView) => void;
  onSaved: (message: string | null) => void;
}) {
  const api = useWispApi();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selected = slot.selection;

  async function handleChange(value: string): Promise<void> {
    if (value === (selected ? modelOptionValue(selected) : OFF)) return;
    setSaving(true);
    setError(null);
    onSaved(null);
    try {
      const result = await api.saveAuxiliaryModel({
        task,
        selection: value === OFF ? null : parseModelOptionValue(value),
      });
      if (result.ok) {
        onViewChange(result.value);
        onSaved(savedMessage);
      } else setError(result.error.message);
    } catch {
      setError(saveFailedMessage);
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsRow>
      <SettingsRowCopy>
        <SettingsRowTitle htmlFor={id}>{title}</SettingsRowTitle>
        <SettingsRowDescription>{description}</SettingsRowDescription>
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
        id={id}
        value={selected ? modelOptionValue(selected) : OFF}
        options={[...options]}
        disabled={saving}
        className="h-8 w-[260px] max-w-[62%] text-base"
        searchLabel={searchLabel}
        searchPlaceholder="Search model name or ID…"
        emptyText={emptyText}
        onChange={(value) => void handleChange(value)}
      />
    </SettingsRow>
  );
}

/**
 * Chooses the models for auxiliary tasks: the one that reads images when the
 * Wisp's model cannot, and the one that updates its memory while it is idle.
 */
function AuxiliaryModelSettings({ view, onViewChange }: AuxiliaryModelSettingsProps) {
  const [saved, setSaved] = useState<string | null>(null);
  const providerName = (providerId: string) => view.providers.find(({ id }) => id === providerId)?.name ?? providerId;

  const image = view.auxiliary.imageUnderstanding;
  const imageOptions = [
    { value: OFF, label: "Off", description: "Your Wisp cannot read images on a text-only model" },
    ...modelOptions(view, ({ input }) => input.includes("image"), { claudeCode: false }),
  ];
  if (image.selection && !imageOptions.some(({ value }) => value === modelOptionValue(image.selection!))) {
    imageOptions.push(unavailableModelOption(view, image.selection));
  }

  const dreaming = view.auxiliary.dreaming;
  const dreamingOptions = [
    { value: OFF, label: "Off", description: "Your Wisp saves memory only when you ask" },
    ...modelOptions(view, () => true, { claudeCode: false }),
  ];
  if (dreaming?.selection && !dreamingOptions.some(({ value }) => value === modelOptionValue(dreaming.selection!))) {
    dreamingOptions.push(unavailableModelOption(view, dreaming.selection));
  }

  return (
    <SettingsGroup label="Background tasks">
      <SettingsCard variant="stacked">
        <AuxiliaryModelRow
          task="imageUnderstanding"
          id="ai-auxiliary-image-model"
          title="Reading images"
          description="Reads images and scanned PDFs when your Wisp's model can't, sending those files to the chosen provider."
          slot={image}
          options={imageOptions}
          unavailable={image.selection ? imageUnavailableText(image, providerName(image.selection.providerId)) : null}
          searchLabel="Search image models"
          emptyText="No models that accept images. Connect a provider that offers them."
          savedMessage="Image model saved."
          saveFailedMessage="Could not save the image model."
          onViewChange={onViewChange}
          onSaved={setSaved}
        />
        {dreaming ? (
          <AuxiliaryModelRow
            task="dreaming"
            id="ai-auxiliary-dreaming-model"
            title="Dreaming"
            description="While your Wisp is idle, reviews what you said since its last review and updates its memory. Sends those messages and its memory to the chosen provider."
            slot={dreaming}
            options={dreamingOptions}
            unavailable={
              dreaming.selection ? dreamingUnavailableText(dreaming, providerName(dreaming.selection.providerId)) : null
            }
            searchLabel="Search dreaming models"
            emptyText="No models. Connect a provider with an API key."
            savedMessage="Dreaming model saved."
            saveFailedMessage="Could not save the dreaming model."
            onViewChange={onViewChange}
            onSaved={setSaved}
          />
        ) : null}
      </SettingsCard>
      <div aria-live="polite" className="mt-3">
        {saved ? <p className="m-0 text-xs text-dim">{saved}</p> : null}
      </div>
    </SettingsGroup>
  );
}

export { AuxiliaryModelSettings };
