import { useState } from "react";

import type { WispChanges, WispChatView } from "@/chat-data";
import { RuntimeEventsSection } from "@/components/runtime-events-section";
import { SettingsGroup } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { FormStatus } from "@/components/ui/form-status";
import { WispContextSettings } from "@/components/wisp-context-settings";
import { WispSessionReportSection } from "@/components/wisp-session-report";
import { WispIdentityFields, type WispSettingsDraft, WispSoulField } from "@/components/wisp-settings-fields";
import type { IntegrationSettingsTarget } from "@/lib/plugin-access";

/** What the Wisp is, and how its conversation is going; everything else about it is in Settings. */
export type WispSettingsSection = "profile" | "conversation";

interface WispSettingsSectionProps {
  chat: WispChatView;
  section: WispSettingsSection;
  /** Whether the section is on screen; its usage loads only then. */
  active?: boolean;
  onChangeWisp: (changes: WispChanges) => Promise<boolean> | void;
  onOpenSettings?: (target: IntegrationSettingsTarget) => void;
}

/** One section of a Wisp's settings, filling the space it is given. */
export function WispSettingsSectionContent({
  chat,
  section,
  active = true,
  onChangeWisp,
  onOpenSettings,
}: WispSettingsSectionProps) {
  if (section === "profile") return <WispProfileEditor key={chat.id} chat={chat} onChangeWisp={onChangeWisp} />;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-3.5 text-sm">
      <SettingsGroup label="Context" className="[&>div:first-child]:mt-0">
        <WispContextSettings conversationId={chat.id} />
      </SettingsGroup>
      <SettingsGroup label="Usage" className="mt-5 border-t border-border">
        <WispSessionReportSection chatId={chat.id} active={active} onOpenSettings={onOpenSettings} />
        <RuntimeEventsSection conversationId={chat.id} active={active} />
      </SettingsGroup>
    </div>
  );
}

function draftOf(chat: WispChatView): WispSettingsDraft {
  const { name, role, soul } = chat.wisp;
  return { name, role, soul };
}

/** The Wisp's name, role, and soul, saved together, and its appearance, saved from its own dialog. */
function WispProfileEditor({
  chat,
  onChangeWisp,
}: {
  chat: WispChatView;
  onChangeWisp: (changes: WispChanges) => Promise<boolean> | void;
}) {
  const [draft, setDraft] = useState(() => draftOf(chat));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const { wisp } = chat;
  const changed = draft.name !== wisp.name || draft.role !== wisp.role || draft.soul !== wisp.soul;

  async function save() {
    if (!changed || saving) return;
    const name = draft.name.trim() || "Untitled";
    setSaving(true);
    setError("");
    try {
      const saved = await onChangeWisp({
        name,
        role: draft.role,
        soul: draft.soul,
      });
      if (saved === false) setError("Could not save the profile.");
      else setDraft((current) => ({ ...current, name }));
    } catch {
      setError("Could not save the profile.");
    } finally {
      setSaving(false);
    }
  }

  const change = (changes: Partial<WispSettingsDraft>) => setDraft((current) => ({ ...current, ...changes }));
  return (
    <form
      className="wisp-profile-editor flex min-h-0 flex-1 flex-col"
      aria-label={`Edit ${wisp.name}`}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      onKeyDown={(event) => {
        // React also bubbles keys pressed in the appearance dialog, which saves on its own.
        if (!event.currentTarget.contains(event.target as Node)) return;
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
          event.preventDefault();
          void save();
        }
      }}
    >
      <div className="wisp-settings-scroll min-h-0 flex-1 overflow-y-auto p-3.5">
        <WispIdentityFields wisp={wisp} settings={draft} onChange={change} onChangeWisp={onChangeWisp} />
        <WispSoulField soul={draft.soul} onChange={(soul) => change({ soul })} opensOnPreview />
      </div>
      {changed || error ? (
        <footer className="flex flex-none flex-col gap-3 border-t border-border p-3.5">
          <FormStatus error={error} />
          <div className="flex items-center gap-2">
            <span className="wisp-profile-editor-dirty mr-auto text-xs text-warning">Unsaved changes</span>
            <Button
              type="button"
              variant="outline"
              disabled={saving}
              onClick={() => {
                setDraft(draftOf(chat));
                setError("");
              }}
            >
              Discard
            </Button>
            <Button type="submit" disabled={saving || !changed} aria-keyshortcuts="Control+S">
              {saving ? "Saving…" : "Save"}
              <kbd className="wisp-kbd" aria-hidden="true">
                Ctrl S
              </kbd>
            </Button>
          </div>
        </footer>
      ) : null}
    </form>
  );
}
