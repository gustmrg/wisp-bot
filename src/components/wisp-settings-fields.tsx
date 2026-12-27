import { DicesIcon } from "lucide-react";
import { useId, useState } from "react";

import {
  WISP_NAME_MAX_LENGTH,
  WISP_ROLE_MAX_LENGTH,
  WISP_SOUL_MAX_LENGTH,
  type NewWisp,
  type WispChanges,
} from "../../shared/conversations";
import { AvatarEditor } from "@/components/avatar-editor";
import { MarkdownView } from "@/components/markdown-view";
import {
  SettingsCard,
  SettingsField,
  SettingsRow,
  SettingsRowCopy,
  SettingsRowDescription,
  SettingsRowTitle,
} from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel, FieldTitle } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { suggestWispName } from "@/lib/wisp-name-suggestions";

/** A Wisp as its settings form edits it, with its conversation's notification setting. */
export type WispSettingsDraft = NewWisp & { notifyOnUpdatesEnabled: boolean };
export type WispSettingsChanges = Omit<WispChanges, "callVoice"> & { notifyOnUpdatesEnabled?: boolean };

interface WispSettingsFieldsProps {
  settings: WispSettingsDraft;
  onChange: (changes: WispSettingsChanges) => void;
}

/** Appearance, name, and role: how the Wisp shows up in the app. */
function WispIdentityFields({ settings, onChange }: WispSettingsFieldsProps) {
  const nameId = useId();
  return (
    <>
      <AvatarEditor wisp={settings} onChange={onChange} />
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

/** Soul and notifications: how the Wisp works. */
function WispBehaviorFields({
  settings,
  onChange,
  soulOpensOnPreview = false,
}: WispSettingsFieldsProps & { soulOpensOnPreview?: boolean }) {
  return (
    <>
      <WispSoulField soul={settings.soul} onChange={(soul) => onChange({ soul })} opensOnPreview={soulOpensOnPreview} />
      <SettingsCard className="mt-[15px]">
        <SettingsRow className="min-h-0 p-[11px]">
          <SettingsRowCopy>
            <SettingsRowTitle>Notifications</SettingsRowTitle>
            <SettingsRowDescription>Get notified when this Wisp finishes or needs input</SettingsRowDescription>
          </SettingsRowCopy>
          <ToggleSwitch
            checked={settings.notifyOnUpdatesEnabled}
            label="Notifications"
            onChange={() => onChange({ notifyOnUpdatesEnabled: !settings.notifyOnUpdatesEnabled })}
          />
        </SettingsRow>
      </SettingsCard>
    </>
  );
}

export { WispBehaviorFields, WispIdentityFields, WispSoulField };
