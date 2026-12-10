import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/**
 * Asks before setting aside the data Wisps on this computer could not open:
 * nothing is deleted, but the Wisps and conversations in it are no longer
 * shown.
 */
export function StartFreshDialog({ onConfirm, onCancel }: { onConfirm: () => void; onCancel: () => void }) {
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onCancel())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Start fresh on this computer?</DialogTitle>
          <DialogDescription>
            Wisps on this computer start again with no Wisps or conversations. Wisps on other servers are not affected.
          </DialogDescription>
        </DialogHeader>
        <div className="rounded-[10px] border border-border bg-popover px-3.5 py-3 text-sm leading-relaxed">
          <h2 className="m-0 mb-1.5 text-sm font-semibold">What happens</h2>
          <ul className="m-0 flex flex-col gap-1 pl-4">
            <li>
              <strong className="font-medium">Set aside:</strong> the data this version could not open. It is renamed in
              the data folder, with <code>.set-aside-</code> and the time added to its name, and nothing is deleted.
            </li>
            <li>
              <strong className="font-medium">Kept:</strong> model keys, plugins, and settings.
            </li>
          </ul>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" variant="destructive" onClick={onConfirm}>
            Start fresh
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
