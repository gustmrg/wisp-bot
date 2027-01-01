import { PencilIcon } from "lucide-react";
import { useState } from "react";

import type { NewWisp, WispChanges } from "@/chat-data";
import { AvatarEditor } from "@/components/avatar-editor";
import { WispAvatar } from "@/components/chat-avatar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { FormStatus } from "@/components/ui/form-status";
import { sameWispAppearance } from "../../shared/wisp-appearance";

type WispLook = Pick<NewWisp, "name" | "appearance" | "color">;

interface WispAppearanceProps {
  wisp: WispLook;
  onChangeWisp: (changes: WispChanges) => Promise<boolean> | void;
}

/** The Wisp's picture, which opens a dialog to customize it. */
export function WispAppearanceButton({ wisp, onChangeWisp }: WispAppearanceProps) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex justify-center pt-5 pb-4">
      <button
        type="button"
        className="group relative rounded-2xl p-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 [&>svg]:size-20!"
        aria-label="Edit appearance"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <WispAvatar wisp={wisp} size="xl" />
        {/* Touch screens have no hover, so there it always shows. */}
        <span className="absolute right-0 bottom-0 flex size-7 items-center justify-center rounded-full border border-border bg-popover text-foreground opacity-0 shadow-sm transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 [@media(hover:none)]:opacity-100">
          <PencilIcon className="size-3.5" aria-hidden="true" />
        </span>
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          mobileFullscreen
          className="max-h-full max-w-lg grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden"
        >
          <AppearanceForm wisp={wisp} onChangeWisp={onChangeWisp} onClose={() => setOpen(false)} />
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Mounted with the dialog's content, so each opening starts from the saved look. */
function AppearanceForm({ wisp, onChangeWisp, onClose }: WispAppearanceProps & { onClose: () => void }) {
  const [draft, setDraft] = useState<WispLook>(wisp);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const changed = draft.color !== wisp.color || !sameWispAppearance(draft.appearance, wisp.appearance);

  async function save() {
    setSaving(true);
    setError("");
    try {
      if ((await onChangeWisp({ appearance: draft.appearance, color: draft.color })) !== false) {
        onClose();
        return;
      }
      setError("Could not save the appearance.");
    } catch {
      setError("Could not save the appearance.");
    }
    setSaving(false);
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Customize {wisp.name}</DialogTitle>
        <DialogDescription>Choose how your Wisp looks across the app.</DialogDescription>
      </DialogHeader>
      <div className="-m-1 min-h-0 overflow-y-auto p-1">
        <AvatarEditor wisp={draft} onChange={(changes) => setDraft((current) => ({ ...current, ...changes }))} />
      </div>
      <div className="flex flex-col gap-3">
        <FormStatus error={error} />
        <DialogFooter>
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" disabled={saving || !changed} onClick={() => void save()}>
            {saving ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </div>
    </>
  );
}
