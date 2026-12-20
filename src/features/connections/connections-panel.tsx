import { type ComponentProps, useId, useRef, useState } from "react";
import { ChevronLeftIcon, PlusIcon, Settings2Icon } from "@/components/icons";

import { EnvironmentIcon, EnvironmentIconPicker } from "@/components/environment-icon";
import { ConfirmAction, SettingsField, StatusDot, type StatusTone } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import {
  DEFAULT_SERVER_PORT,
  type ConnectionProfileView,
  type ConnectionsView,
  type ConnectionStatus,
  type EnvironmentIconName,
  environmentIconOf,
  type LocalConnectionProfile,
  type SaveConnectionRequest,
} from "../../../shared/connections";
import { InstallServerAction } from "./install-server-action";
import { ServerSetupGuide } from "./server-setup-guide";

const PHASE_LABELS: Record<ConnectionStatus["phase"], string> = {
  choosing: "Not in use",
  local: "In use",
  connected: "Connected",
  connecting: "Connecting…",
  reconnecting: "Reconnecting…",
  pairing_required: "Needs pairing",
  error: "Cannot connect",
};

export function phaseTone(phase: ConnectionStatus["phase"]): StatusTone {
  if (phase === "choosing") return "muted";
  if (phase === "local" || phase === "connected") return "success";
  if (phase === "connecting" || phase === "reconnecting") return "warning";
  return "danger";
}

export function describeProfile(profile: ConnectionProfileView): string {
  if (profile.kind === "local") return "Wisps run on this computer.";
  if (profile.kind === "ssh") {
    const target = `${profile.user ? `${profile.user}@` : ""}${profile.host}${profile.sshPort ? `:${profile.sshPort}` : ""}`;
    return `SSH to ${target}, server port ${profile.serverPort}`;
  }
  return profile.url;
}

type ConnectionsResult = { ok: true; value: ConnectionsView } | { ok: false; error: { message: string } };

/**
 * Lists where Wisps can run and switches between them. Used in Settings and on
 * the screen shown while a server cannot be used. The main process pushes every
 * change, so action results only report errors.
 */
export function ConnectionsPanel({
  view,
  serversOnly = false,
  initialEditing = null,
  onExit,
  bare = false,
  connectOnSave = false,
}: {
  view: ConnectionsView;
  serversOnly?: boolean;
  /** Opens with this connection's settings, as "Edit connection" does on the connection screen, or "new". */
  initialEditing?: "new" | string | null;
  /** Leaves the form opened with `initialEditing` for where it was opened from, instead of the list. */
  onExit?: () => void;
  /** Leaves out the form's back button and heading, for a screen that has its own. */
  bare?: boolean;
  /** Connects to a new connection once it is saved, as on the first run. */
  connectOnSave?: boolean;
}) {
  const [editing, setEditing] = useState<"new" | string | null>(initialEditing);
  const leaveForm = () => (onExit && editing === initialEditing ? onExit() : setEditing(null));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);

  async function run(key: string, action: () => Promise<ConnectionsResult>) {
    setBusy(key);
    setError("");
    try {
      const result = await action();
      if (!result.ok) setError(result.error.message);
    } catch {
      setError("The connection settings could not be changed.");
    } finally {
      setBusy(null);
    }
  }

  const editedProfile =
    editing && editing !== "new" ? view.profiles.find((profile) => profile.id === editing) : undefined;
  if (editedProfile?.kind === "local") {
    return (
      <LocalIconForm
        key={editing}
        profile={editedProfile}
        backLabel={onExit && editing === initialEditing ? "Back" : "Connections"}
        bare={bare}
        onDone={leaveForm}
      />
    );
  }
  if (editing === "new" || editedProfile) {
    return (
      <ConnectionForm
        key={editing}
        profile={editedProfile}
        backLabel={onExit && editing === initialEditing ? "Back" : "Connections"}
        bare={bare}
        installCommand={view.serverInstallCommand}
        {...(connectOnSave && editing === "new"
          ? { connectTo: (saved: ConnectionsView) => newProfileId(view, saved) }
          : {})}
        onDone={leaveForm}
      />
    );
  }

  return (
    <div className="animate-panel-in">
      {!view.secureStorageAvailable ? (
        <p role="alert" className="mb-3 text-xs text-destructive">
          Secure storage is unavailable, so this computer pairs with servers again after every restart.
        </p>
      ) : null}
      <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label="Connections">
        {view.profiles
          .filter((profile) => !serversOnly || profile.kind !== "local")
          .map((profile) => {
            const active = profile.id === view.activeId;
            return (
              <li key={profile.id} className="flex items-center gap-3 rounded-xl px-4 py-4">
                <span className="flex size-9 flex-none items-center justify-center rounded-lg bg-muted">
                  <EnvironmentIcon profile={profile} className="size-4 text-dim" />
                </span>
                <span className="min-w-0 flex-1">
                  {/* Status sits beside the name so every row keeps two lines. */}
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-base font-medium">{profile.name}</span>
                    {active ? (
                      <span className="flex flex-none items-center gap-1.5 text-2xs text-dim">
                        <StatusDot tone={phaseTone(view.status.phase)} />
                        {PHASE_LABELS[view.status.phase]}
                        {view.status.serverVersion ? ` · Server ${view.status.serverVersion}` : null}
                      </span>
                    ) : profile.kind !== "local" && !profile.paired ? (
                      <span className="flex-none text-2xs text-dim">Not paired yet</span>
                    ) : null}
                  </span>
                  <span className="mt-1 block truncate text-sm text-dim">{describeProfile(profile)}</span>
                </span>
                {active ? null : (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    aria-label={`Switch to ${profile.name}`}
                    disabled={busy !== null}
                    onClick={() => void run(profile.id, () => window.wisp.activateConnection({ id: profile.id }))}
                  >
                    {busy === profile.id ? "Switching…" : "Switch"}
                  </Button>
                )}
                <Button
                  type="button"
                  size="icon-sm"
                  variant="outline"
                  aria-label={`Edit ${profile.name}`}
                  disabled={busy !== null}
                  onClick={() => setEditing(profile.id)}
                >
                  <Settings2Icon aria-hidden="true" />
                </Button>
              </li>
            );
          })}
      </ul>
      <button
        type="button"
        onClick={() => setEditing("new")}
        className="group mt-1 flex w-full min-w-0 items-center gap-3 rounded-xl px-4 py-4 text-left outline-none transition-colors hover:bg-popover focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="flex size-9 flex-none items-center justify-center rounded-lg bg-muted">
          <PlusIcon className="size-4 text-dim group-hover:text-foreground" aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-base font-medium">Add a server</span>
          <span className="mt-1 block text-sm text-dim">Use Wisps running on a Wisp server over SSH or HTTPS.</span>
        </span>
      </button>
      <ServerSetupGuide installCommand={view.serverInstallCommand} />
      {error ? (
        <p role="alert" className="mt-3 text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

interface Draft {
  kind: "ssh" | "url";
  name: string;
  host: string;
  user: string;
  sshPort: string;
  serverPort: string;
  url: string;
  icon: EnvironmentIconName;
}

/** The connection a save added: the one the saved view has and `before` did not. */
function newProfileId(before: ConnectionsView, after: ConnectionsView): string | undefined {
  const known = new Set(before.profiles.map(({ id }) => id));
  return after.profiles.find(({ id }) => !known.has(id))?.id;
}

function draftFrom(profile?: Exclude<ConnectionProfileView, { kind: "local" }>): Draft {
  return {
    kind: profile?.kind ?? "ssh",
    name: profile?.name ?? "",
    host: profile?.kind === "ssh" ? profile.host : "",
    user: profile?.kind === "ssh" ? (profile.user ?? "") : "",
    sshPort: profile?.kind === "ssh" && profile.sshPort ? String(profile.sshPort) : "",
    serverPort: profile?.kind === "ssh" ? String(profile.serverPort) : "",
    url: profile?.kind === "url" ? profile.url : "",
    icon: environmentIconOf(profile ?? { kind: "ssh" }),
  };
}

/** The icon to save: none for the default, so it is not stored. */
function chosenIcon(kind: ConnectionProfileView["kind"], icon: EnvironmentIconName) {
  return icon === environmentIconOf({ kind }) ? {} : { icon };
}

function requestFrom(draft: Draft, id?: string): SaveConnectionRequest {
  const name = draft.name.trim() || (draft.kind === "ssh" ? draft.host.trim() : draft.url.trim());
  const icon = chosenIcon(draft.kind, draft.icon);
  if (draft.kind === "url") return { ...(id ? { id } : {}), kind: "url", name, ...icon, url: draft.url.trim() };
  return {
    ...(id ? { id } : {}),
    kind: "ssh",
    name,
    ...icon,
    host: draft.host.trim(),
    ...(draft.user.trim() ? { user: draft.user.trim() } : {}),
    ...(draft.sshPort.trim() ? { sshPort: Number(draft.sshPort) } : {}),
    ...(draft.serverPort.trim() ? { serverPort: Number(draft.serverPort) } : {}),
  };
}

function ConnectionForm({
  profile,
  backLabel,
  bare,
  installCommand,
  connectTo,
  onDone,
}: {
  profile?: Exclude<ConnectionProfileView, { kind: "local" }>;
  backLabel: string;
  bare: boolean;
  installCommand: string | undefined;
  /** When set, connects to the connection it names in the saved view instead of going back. */
  connectTo?: (saved: ConnectionsView) => string | undefined;
  /** Goes back after saving, removing, or going back. */
  onDone: () => void;
}) {
  const formId = useId();
  const [draft, setDraft] = useState<Draft>(draftFrom(profile));
  const [busy, setBusy] = useState<"save" | "remove" | "test" | null>(null);
  const [error, setError] = useState("");
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const revision = useRef(0);
  const update = (changes: Partial<Draft>) => {
    revision.current += 1;
    setTestResult(null);
    setDraft((current) => ({ ...current, ...changes }));
  };

  async function testConnection() {
    const testedRevision = revision.current;
    setBusy("test");
    setError("");
    setTestResult(null);
    try {
      const result = await window.wisp.testSshConnection(requestFrom(draft));
      if (testedRevision === revision.current) {
        setTestResult({ ok: result.ok, message: result.ok ? result.value.message : result.error.message });
      }
    } catch {
      if (testedRevision === revision.current)
        setTestResult({ ok: false, message: "The SSH test could not be completed. Try again." });
    } finally {
      setBusy(null);
    }
  }

  async function save() {
    setBusy("save");
    setError("");
    try {
      const result = await window.wisp.saveConnection(requestFrom(draft, profile?.id));
      if (!result.ok) return setError(result.error.message);
      const id = connectTo?.(result.value);
      if (!id) return onDone();
      // The connection screen takes over once connecting starts.
      const activated = await window.wisp.activateConnection({ id });
      if (!activated.ok) setError(activated.error.message);
    } catch {
      setError("The connection could not be saved.");
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    if (!profile) return;
    setBusy("remove");
    setError("");
    try {
      const result = await window.wisp.removeConnection({ id: profile.id });
      if (result.ok) onDone();
      else setError(result.error.message);
    } catch {
      setError("The connection could not be removed.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <form
      className="animate-panel-in"
      {...(bare
        ? { "aria-label": profile ? `Edit ${profile.name}` : "Add a server" }
        : { "aria-labelledby": `${formId}-title` })}
      onSubmit={(event) => {
        event.preventDefault();
        if (busy === null) void save();
      }}
    >
      {bare ? null : (
        <>
          <Button type="button" variant="ghost" size="sm" className="mb-3 -ml-2" onClick={onDone}>
            <ChevronLeftIcon aria-hidden="true" />
            {backLabel}
          </Button>
          <h3 id={`${formId}-title`} className="mb-3 mt-0 text-md font-medium">
            {profile ? `Edit ${profile.name}` : "Add a server"}
          </h3>
        </>
      )}
      {profile ? null : (
        <SegmentedControl
          label="Connect with"
          className="mb-4"
          value={draft.kind}
          options={[
            { value: "ssh", label: "SSH" },
            { value: "url", label: "HTTPS address" },
          ]}
          onChange={(kind) => update({ kind })}
        />
      )}
      <SettingsField label="Name">
        <Input
          value={draft.name}
          placeholder="Home server"
          onChange={(event) => update({ name: event.target.value })}
        />
      </SettingsField>
      <IconField kind={draft.kind} value={draft.icon} onChange={(icon) => update({ icon })} />
      {draft.kind === "ssh" ? (
        <>
          <SettingsField label="Host">
            <Input
              required
              value={draft.host}
              placeholder="raspberrypi, 100.64.0.1, or an alias from ~/.ssh/config"
              onChange={(event) => update({ host: event.target.value })}
            />
          </SettingsField>
          <div className="grid grid-cols-3 gap-3 max-[520px]:grid-cols-1">
            <SettingsField label="User (optional)">
              <Input value={draft.user} onChange={(event) => update({ user: event.target.value })} />
            </SettingsField>
            <SettingsField label="SSH port (optional)">
              <Input
                inputMode="numeric"
                value={draft.sshPort}
                placeholder="22"
                onChange={(event) => update({ sshPort: event.target.value })}
              />
            </SettingsField>
            <SettingsField label="Wisp server port (optional)">
              <Input
                inputMode="numeric"
                value={draft.serverPort}
                placeholder={String(DEFAULT_SERVER_PORT)}
                onChange={(event) => update({ serverPort: event.target.value })}
              />
            </SettingsField>
          </div>
          <p className="mb-3 text-xs leading-relaxed text-dim">
            Wisp uses this computer&apos;s OpenSSH, with your SSH agent, keys, and known hosts. Connect once with{" "}
            <code>ssh</code> in a terminal so the host key is trusted. Pairing runs <code>wispctl pair</code> on the
            server for you, and uses the port the Wisp server reports there.
            {profile ? null : connectTo ? (
              <> If the Wisp server is not installed there yet, Wisp offers to install it.</>
            ) : (
              <> If the Wisp server is not installed there yet, save, then open the server to install it.</>
            )}
          </p>
        </>
      ) : (
        <>
          <SettingsField label="Address">
            <Input
              required
              value={draft.url}
              placeholder="https://machine.tailnet-name.ts.net"
              onChange={(event) => update({ url: event.target.value })}
            />
          </SettingsField>
          <p className="mb-3 text-xs leading-relaxed text-dim">
            A private HTTPS address for the server, such as Tailscale Serve. You will enter a code from{" "}
            <code>wispctl pair</code> to pair.
          </p>
        </>
      )}
      {error ? (
        <p role="alert" className="mb-3 text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {testResult ? (
        <p
          role={testResult.ok ? "status" : "alert"}
          className={testResult.ok ? "mb-3 text-xs text-dim" : "mb-3 text-xs text-destructive"}
        >
          {testResult.message}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {draft.kind === "ssh" ? (
          <Button
            type="button"
            variant="outline"
            disabled={busy !== null || !draft.host.trim()}
            onClick={() => void testConnection()}
          >
            {busy === "test" ? "Testing connection…" : "Test connection"}
          </Button>
        ) : null}
        <Button type="submit" disabled={busy !== null}>
          {busy === "save" ? (connectTo ? "Connecting…" : "Saving…") : connectTo ? "Save and connect" : "Save"}
        </Button>
        {profile ? (
          <ConfirmAction
            label="Remove"
            confirmLabel="Remove connection"
            pendingLabel="Removing…"
            pending={busy === "remove"}
            disabled={busy !== null}
            description="This computer forgets the server and its pairing. Wisps on the server keep running."
            onConfirm={() => void remove()}
          />
        ) : null}
      </div>
      {profile?.kind === "ssh" ? (
        <div className="mt-5 border-t border-border pt-4">
          <h4 className="mb-1 mt-0 text-base font-medium">Wisp server on {profile.host}</h4>
          <p className="mb-3 mt-0 text-xs leading-relaxed text-dim">
            Installs the server on that machine, or updates it to this app&apos;s version, and connects to it.
          </p>
          <InstallServerAction
            profileId={profile.id}
            host={profile.host}
            label="Install or update the server"
            disabled={busy !== null}
            onInstalled={onDone}
          />
        </div>
      ) : null}
      {profile ? null : <ServerSetupGuide installCommand={installCommand} />}
    </form>
  );
}

function IconField(props: ComponentProps<typeof EnvironmentIconPicker>) {
  return (
    <div className="mb-3 flex flex-col gap-1.5">
      <span className="text-xs text-dim" aria-hidden="true">
        Icon
      </span>
      <EnvironmentIconPicker {...props} />
    </div>
  );
}

/** This computer has nothing to set but how it looks in the list. */
function LocalIconForm({
  profile,
  backLabel,
  bare,
  onDone,
}: {
  profile: LocalConnectionProfile;
  backLabel: string;
  bare: boolean;
  onDone: () => void;
}) {
  const formId = useId();
  const [icon, setIcon] = useState(environmentIconOf(profile));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function save() {
    setBusy(true);
    setError("");
    try {
      const result = await window.wisp.saveConnection({ id: profile.id, kind: "local", ...chosenIcon("local", icon) });
      if (result.ok) onDone();
      else setError(result.error.message);
    } catch {
      setError("The icon could not be saved.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="animate-panel-in"
      {...(bare ? { "aria-label": `Edit ${profile.name}` } : { "aria-labelledby": `${formId}-title` })}
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy) void save();
      }}
    >
      {bare ? null : (
        <>
          <Button type="button" variant="ghost" size="sm" className="mb-3 -ml-2" onClick={onDone}>
            <ChevronLeftIcon aria-hidden="true" />
            {backLabel}
          </Button>
          <h3 id={`${formId}-title`} className="mb-3 mt-0 text-md font-medium">
            Edit {profile.name}
          </h3>
        </>
      )}
      <IconField kind="local" value={icon} onChange={setIcon} />
      {error ? (
        <p role="alert" className="mb-3 text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <Button type="submit" disabled={busy}>
        {busy ? "Saving…" : "Save"}
      </Button>
    </form>
  );
}
