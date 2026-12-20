import { useScreenActions } from "@/features/connections/active-connection";
import { useEffect, useId, useState } from "react";
import { FolderOpenIcon, FolderSearchIcon, HardDriveIcon } from "@/components/icons";

import type { IntegrationSettingsTarget } from "@/lib/plugin-access";
import { WORKSPACE_DISK_RESERVE_BYTES, formatBytes, workspaceUsage, type WorkspaceView } from "../../shared/workspace";
import { SettingsActions } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldTitle } from "@/components/ui/field";
import { FormStatus } from "@/components/ui/form-status";
import { Input } from "@/components/ui/input";

/** A Wisp's or a circle's workspace: its project folder, disk space, and folder actions. */
export function WispWorkspaceSettings({
  conversationId,
  kind = "wisp",
  onOpenSettings,
}: {
  conversationId: string;
  kind?: "wisp" | "circle";
  onOpenSettings?: (target: IntegrationSettingsTarget) => void;
}) {
  return (
    <WorkspacePanel key={conversationId} conversationId={conversationId} kind={kind} onOpenSettings={onOpenSettings} />
  );
}

function WorkspacePanel({
  conversationId,
  kind,
  onOpenSettings,
}: {
  conversationId: string;
  kind: "wisp" | "circle";
  onOpenSettings?: (target: IntegrationSettingsTarget) => void;
}) {
  // Opening or picking a folder needs this computer's file manager and the Wisp's files on this computer.
  const screenActions = useScreenActions();
  const id = useId();
  const [view, setView] = useState<WorkspaceView | null>(null);
  const [draftPath, setDraftPath] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loadRequest, setLoadRequest] = useState({ conversationId });

  useEffect(() => {
    let active = true;
    setError("");
    void window.wisp
      .getWorkspace(loadRequest)
      .then((result) => {
        if (!active) return;
        if (result.ok) {
          setView(result.value);
          setDraftPath(result.value.projectDirectory ?? "");
        } else {
          setError(result.error.message);
        }
      })
      .catch(() => {
        if (active) setError("Could not load workspace details.");
      });
    return () => {
      active = false;
    };
  }, [loadRequest]);

  async function saveProjectDirectory(projectDirectory: string | null) {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const result = await window.wisp.setWorkspaceProjectDirectory({ conversationId, projectDirectory });
      if (result.ok) {
        setView(result.value);
        setDraftPath(result.value.projectDirectory ?? "");
        setNotice(result.value.projectDirectory ? "Project folder saved." : "Switched back to the managed workspace.");
      } else {
        setError(result.error.message);
      }
    } catch {
      setError("Could not update the project folder.");
    } finally {
      setSaving(false);
    }
  }

  async function pickFolder() {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const result = await window.wisp.pickWorkspaceProjectDirectory({ conversationId });
      if (result.ok) {
        setView(result.value);
        setDraftPath(result.value.projectDirectory ?? "");
      } else {
        setError(result.error.message);
      }
    } catch {
      setError("Could not pick a folder.");
    } finally {
      setSaving(false);
    }
  }

  async function openFolder() {
    setError("");
    try {
      const result = await window.wisp.openWorkspaceFolder({ conversationId });
      if (!result.ok) setError(result.error.message);
    } catch {
      setError("Could not open the folder.");
    }
  }

  const usage = view ? workspaceUsage(view) : null;
  const boundDirectory = view?.projectDirectory ?? null;
  const trimmedDraft = draftPath.trim();
  const isDirty = trimmedDraft !== (boundDirectory ?? "");

  return (
    <FieldGroup className="gap-3">
      <FieldDescription>
        {boundDirectory
          ? kind === "circle"
            ? "Every Wisp in this circle works directly in this project folder. AGENTS.md and CLAUDE.md at its root are loaded automatically. Deleting this circle never deletes the project folder."
            : "This Wisp works directly in this project folder. AGENTS.md and CLAUDE.md at its root are loaded automatically. Deleting this Wisp never deletes the project folder."
          : kind === "circle"
            ? "A managed folder every Wisp in this circle reads and writes. Bind a project folder below to work directly inside an existing repository."
            : "A private managed folder for this Wisp's files and attachments. Bind a project folder below to work directly inside an existing repository."}
      </FieldDescription>
      {view ? (
        <>
          <Field>
            <FieldLabel htmlFor={`${id}-project-dir`}>Project folder</FieldLabel>
            <form
              className="flex flex-col gap-2 min-[761px]:flex-row min-[761px]:items-center"
              onSubmit={(event) => {
                event.preventDefault();
                if (!saving && isDirty) void saveProjectDirectory(trimmedDraft || null);
              }}
            >
              <Input
                id={`${id}-project-dir`}
                value={draftPath}
                onChange={(event) => {
                  setDraftPath(event.target.value);
                  setNotice("");
                }}
                placeholder="/path/to/project (leave blank for managed workspace)"
                disabled={saving}
                className="font-mono text-xs"
              />
              <div className="flex shrink-0 items-center gap-2">
                {screenActions ? (
                  <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => void pickFolder()}>
                    <FolderSearchIcon data-icon="inline-start" aria-hidden="true" />
                    Choose…
                  </Button>
                ) : null}
                <Button type="submit" size="sm" disabled={saving || !isDirty}>
                  Save
                </Button>
                {boundDirectory ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={saving}
                    onClick={() => void saveProjectDirectory(null)}
                  >
                    Use managed
                  </Button>
                ) : null}
              </div>
            </form>
            <FieldDescription>
              Absolute path on the server (supports <code className="font-mono">~/…</code>). Clear it to return to the
              managed workspace.
            </FieldDescription>
          </Field>
          {view.freeDiskBytes !== undefined ? (
            <Field>
              <FieldTitle>{formatBytes(view.freeDiskBytes)} free on disk</FieldTitle>
              <FieldDescription>
                {usage?.full
                  ? "Its disk is almost full. New files and commands are paused until you free space on the disk."
                  : `No workspace size limit. New files and commands stop when the disk has ${formatBytes(WORKSPACE_DISK_RESERVE_BYTES)} left.`}
              </FieldDescription>
            </Field>
          ) : null}
        </>
      ) : error ? null : (
        <FormStatus pending="Loading workspace…" />
      )}
      {onOpenSettings || screenActions ? (
        <SettingsActions>
          {onOpenSettings && !boundDirectory ? (
            <Button
              variant={usage?.nearlyFull ? "default" : "outline"}
              onClick={() => onOpenSettings({ section: "storage", conversationId })}
            >
              <HardDriveIcon data-icon="inline-start" aria-hidden="true" />
              {usage?.nearlyFull ? "Free up space" : "Inspect and clean up"}
            </Button>
          ) : null}
          {screenActions ? (
            <Button variant="outline" onClick={() => void openFolder()}>
              <FolderOpenIcon data-icon="inline-start" aria-hidden="true" />
              {boundDirectory ? "Open project folder" : "Open workspace folder"}
            </Button>
          ) : null}
        </SettingsActions>
      ) : null}
      <FormStatus error={error} />
      {notice ? (
        <p role="status" className="m-0 text-xs text-dim">
          {notice}
        </p>
      ) : null}
      {!view && error ? (
        <Button className="self-start" variant="outline" size="sm" onClick={() => setLoadRequest({ conversationId })}>
          Retry
        </Button>
      ) : null}
    </FieldGroup>
  );
}
