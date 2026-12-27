import { useEffect, useId, useState } from "react";
import { FolderOpenIcon, FolderPlusIcon, HardDriveIcon, Trash2Icon } from "lucide-react";

import { useScreenActions } from "@/features/connections/active-connection";
import type { IntegrationSettingsTarget } from "@/lib/plugin-access";
import {
  WORKSPACE_DISK_RESERVE_BYTES,
  formatBytes,
  workspaceUsage,
  type WorkspaceProject,
  type WorkspaceView,
} from "../../shared/workspace";
import { SettingsActions } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldTitle } from "@/components/ui/field";
import { FormStatus } from "@/components/ui/form-status";
import { Input } from "@/components/ui/input";

/** The Wisp's managed workspace and its authorized external project folders. */
export function WispWorkspaceSettings({
  conversationId,
  onOpenSettings,
}: {
  conversationId: string;
  onOpenSettings?: (target: IntegrationSettingsTarget) => void;
}) {
  return <WorkspacePanel key={conversationId} conversationId={conversationId} onOpenSettings={onOpenSettings} />;
}

function WorkspacePanel({
  conversationId,
  onOpenSettings,
}: {
  conversationId: string;
  onOpenSettings?: (target: IntegrationSettingsTarget) => void;
}) {
  const screenActions = useScreenActions();
  const id = useId();
  const [view, setView] = useState<WorkspaceView | null>(null);
  const [newPath, setNewPath] = useState("");
  const [busy, setBusy] = useState(false);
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
        if (result.ok) setView(result.value);
        else setError(result.error.message);
      })
      .catch(() => {
        if (active) setError("Could not load workspace details.");
      });
    return () => {
      active = false;
    };
  }, [loadRequest]);

  async function addProject() {
    const directory = newPath.trim();
    if (!directory) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await window.wisp.addWorkspaceProject({ conversationId, directory });
      if (result.ok) {
        setView(result.value);
        setNewPath("");
        setNotice("Project folder authorized.");
      } else {
        setError(result.error.message);
      }
    } catch {
      setError("Could not authorize that folder.");
    } finally {
      setBusy(false);
    }
  }

  async function pickProject() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await window.wisp.pickWorkspaceProject({ conversationId });
      if (result.ok) setView(result.value);
      else setError(result.error.message);
    } catch {
      setError("Could not pick a folder.");
    } finally {
      setBusy(false);
    }
  }

  async function removeProject(project: WorkspaceProject) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await window.wisp.removeWorkspaceProject({ conversationId, projectId: project.id });
      if (result.ok) {
        setView(result.value);
        setNotice(`Removed access to ${project.name}. Its files on disk were not modified.`);
      } else {
        setError(result.error.message);
      }
    } catch {
      setError("Could not remove that folder.");
    } finally {
      setBusy(false);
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

  async function openProjectFolder(projectId: string) {
    setError("");
    try {
      const result = await window.wisp.openWorkspaceProjectFolder({ conversationId, projectId });
      if (!result.ok) setError(result.error.message);
    } catch {
      setError("Could not open the project folder.");
    }
  }

  const usage = view ? workspaceUsage(view) : null;
  const projects = view?.projects ?? [];

  return (
    <FieldGroup className="gap-3">
      <FieldDescription>
        Your Wisp works inside its managed workspace folder by default (for attachments, downloads, and general files).
        Authorize external project folders below — or approve them on demand in chat — so your Wisp can read and edit
        them directly with their <code className="font-mono">AGENTS.md</code> and{" "}
        <code className="font-mono">CLAUDE.md</code> instructions.
      </FieldDescription>

      {view ? (
        <>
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

          {onOpenSettings || screenActions ? (
            <SettingsActions>
              {onOpenSettings ? (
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
                  Open workspace folder
                </Button>
              ) : null}
            </SettingsActions>
          ) : null}

          <Field className="mt-2 border-t border-border pt-3">
            <FieldLabel htmlFor={`${id}-project-path`}>Authorized project folders</FieldLabel>
            {projects.length > 0 ? (
              <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                {projects.map((project) => (
                  <li
                    key={project.id}
                    className="flex items-center gap-2 rounded-lg border border-border bg-background/50 px-2.5 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="m-0 truncate text-sm font-medium">{project.name}</p>
                      <p className="m-0 truncate font-mono text-2xs text-dim" title={project.directory}>
                        {project.directory}
                      </p>
                    </div>
                    {screenActions ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`Open ${project.name}`}
                        title="Open folder"
                        disabled={busy}
                        onClick={() => void openProjectFolder(project.id)}
                      >
                        <FolderOpenIcon className="size-3.5" aria-hidden="true" />
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Remove access to ${project.name}`}
                      title="Remove access"
                      disabled={busy}
                      onClick={() => void removeProject(project)}
                    >
                      <Trash2Icon className="size-3.5 text-dim hover:text-destructive" aria-hidden="true" />
                    </Button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="m-0 text-xs text-dim">
                No external folders authorized yet. Mention a path in chat or add one below.
              </p>
            )}

            <div className="mt-2 flex gap-1.5">
              <Input
                id={`${id}-project-path`}
                className="min-w-0 flex-1 font-mono text-xs"
                value={newPath}
                placeholder="~/dev/my-project"
                disabled={busy}
                onChange={(event) => setNewPath(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void addProject();
                  }
                }}
              />
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy || !newPath.trim()}
                onClick={() => void addProject()}
              >
                Add
              </Button>
              {screenActions ? (
                <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void pickProject()}>
                  <FolderPlusIcon data-icon="inline-start" aria-hidden="true" />
                  Choose…
                </Button>
              ) : null}
            </div>
            <FieldDescription>
              Absolute path on the server (supports <code className="font-mono">~/…</code>). Removing a folder only
              revokes access and never deletes files on disk.
            </FieldDescription>
          </Field>
        </>
      ) : error ? null : (
        <FormStatus pending="Loading workspace…" />
      )}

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
