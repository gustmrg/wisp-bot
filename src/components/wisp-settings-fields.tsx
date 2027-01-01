import { DicesIcon } from "lucide-react";
import { useId, useState } from "react";

import {
  WISP_NAME_MAX_LENGTH,
  WISP_ROLE_MAX_LENGTH,
  WISP_SOUL_MAX_LENGTH,
  type NewWisp,
  type WispChanges,
} from "../../shared/conversations";
import { MarkdownView } from "@/components/markdown-view";
import { SettingsField } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel, FieldTitle } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { WispAppearanceButton } from "@/components/wisp-appearance-dialog";
import { suggestWispName } from "@/lib/wisp-name-suggestions";

/** A Wisp as its settings form edits it. Its appearance saves on its own. */
export type WispSettingsDraft = Pick<NewWisp, "name" | "role" | "soul">;

interface WispSettingsFieldsProps {
  settings: WispSettingsDraft;
  onChange: (changes: Partial<WispSettingsDraft>) => void;
}

/** Appearance, name, and role: how the Wisp shows up in the app. */
function WispIdentityFields({
  wisp,
  settings,
  onChange,
  onChangeWisp,
}: WispSettingsFieldsProps & {
  wisp: Pick<NewWisp, "name" | "appearance" | "color">;
  onChangeWisp: (changes: WispChanges) => Promise<boolean> | void;
}) {
  const nameId = useId();
  return (
    <>
      <WispAppearanceButton wisp={wisp} onChangeWisp={onChangeWisp} />
      {/* The suggest button sits outside the label, so the input stays named "Name". */}
      <Field className="mb-3">
        <FieldLabel htmlFor={nameId}>Name</FieldLabel>
        <div className="flex items-center gap-1.5">
          <Input
            id={nameId}
            value={settings.name}
            required
            maxLength={WISP_NAME_MAX_LENGTH}
            placeholder="New Wisp"
            onChange={(event) => onChange({ name: event.currentTarget.value })}
          />
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="flex-none text-dim hover:text-foreground"
                  aria-label="Suggest a name"
                  onClick={() => onChange({ name: suggestWispName(settings.name) })}
                />
              }
            >
              <DicesIcon aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent>Suggest a name</TooltipContent>
          </Tooltip>
        </div>
      </Field>
      <SettingsField label="Role (optional)">
        <Input
          value={settings.role}
          maxLength={WISP_ROLE_MAX_LENGTH}
          placeholder="Research, marketing, admin"
          onChange={(event) => onChange({ role: event.currentTarget.value })}
        />
      </SettingsField>
    </>
  );
}

type SoulMode = "edit" | "preview";

const SOUL_MODES = [
  { value: "edit", label: "Edit" },
  { value: "preview", label: "Preview" },
] as const;

/**
 * The Wisp's soul: a markdown document that defines who it is and how it
 * behaves. With `opensOnPreview`, the soul is first read rather than edited.
 */
function WispSoulField({
  soul,
  onChange,
  opensOnPreview = false,
}: {
  soul: string;
  onChange: (soul: string) => void;
  opensOnPreview?: boolean;
}) {
  const [mode, setMode] = useState<SoulMode>(opensOnPreview ? "preview" : "edit");

  return (
    <Field className="mb-3" role="group" aria-labelledby="wisp-soul-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <FieldTitle id="wisp-soul-title">Soul</FieldTitle>
        <SegmentedControl<SoulMode> label="Soul view" value={mode} options={SOUL_MODES} onChange={setMode} />
      </div>
      <FieldDescription>
        Who your Wisp is: its identity, personality, and how it behaves across your conversation. Markdown is supported.
      </FieldDescription>
      {mode === "edit" ? (
        <Textarea
          rows={10}
          value={soul}
          maxLength={WISP_SOUL_MAX_LENGTH}
          aria-labelledby="wisp-soul-title"
          className="font-mono text-sm"
          placeholder={"# Identity\nA personal assistant who…"}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
      ) : (
        <div className="max-h-[240px] min-h-[120px] overflow-y-auto rounded-md border border-border p-3 text-base">
          {soul.trim() ? <MarkdownView text={soul} /> : <p className="m-0 text-dim">Nothing written yet.</p>}
        </div>
      )}
    </Field>
  );
}

export { WispIdentityFields, WispSoulField };
