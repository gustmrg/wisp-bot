import { useState, type ReactNode } from "react";
import {
  ArrowUpCircleIcon,
  BanIcon,
  ChevronRightIcon,
  CircleXIcon,
  CopyIcon,
  DatabaseIcon,
  ExternalLinkIcon,
  InfoIcon,
  KeyRoundIcon,
  LaptopIcon,
  RefreshCwIcon,
  ServerIcon,
  Settings2Icon,
  WifiOffIcon,
} from "lucide-react";

import { EnvironmentIcon } from "@/components/environment-icon";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { APP_METADATA } from "@/config/app-metadata";
import { cn } from "@/lib/utils";
import {
  LOCAL_CONNECTION_ID,
  type ConnectionFailure,
  type ConnectionProfileView,
  type ConnectionProgress,
  type ConnectionsView,
} from "../../../shared/connections";
import { WISP_REPOSITORY_URL } from "../../../shared/contracts";
import { AppBackdrop } from "./app-backdrop";
import { ConnectionSteps, formatDuration, hostOf, useNow } from "./connection-steps";
import { ConnectionsPanel } from "./connections-panel";
import { SshPromptForm, type HeldSshPrompt } from "./ssh-prompt-dialog";
import { StartFreshDialog } from "./start-fresh-dialog";
import { UpdateServerDialog, compareVersions } from "./update-server-dialog";

export function activeProfile(view: ConnectionsView): ConnectionProfileView | undefined {
  return view.profiles.find((profile) => profile.id === view.activeId);
}

export function activeName(view: ConnectionsView): string {
  return activeProfile(view)?.name ?? "the server";
}

/** Whether this client can leave the active server for the Wisps on this computer. */
export function canUseThisComputer(view: ConnectionsView): boolean {
  return (
    view.canManage !== false &&
    view.activeId !== LOCAL_CONNECTION_ID &&
    view.profiles.some(({ kind }) => kind === "local")
  );
}

/** Where the profile points: user@host over SSH, or the server's address. */
export function addressOf(profile: ConnectionProfileView): string {
  if (profile.kind === "ssh") return `${profile.user ? `${profile.user}@` : ""}${profile.host}`;
  if (profile.kind === "url") return hostOf(profile.url);
  return "Wisps run on this computer";
}

const KIND_TAGS: Record<ConnectionProfileView["kind"], string> = { local: "This computer", ssh: "SSH", url: "HTTPS" };

/** Which connection the screen is about: its name, kind, address, and the server version last reached. */
export function ServerChip({
  profile,
  serverVersion,
  onSwitch,
}: {
  profile: ConnectionProfileView;
  serverVersion?: string | undefined;
  onSwitch?: () => void;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2.5 rounded-[10px] bg-muted px-2.5 py-2 text-sm">
      <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-card text-dim">
        <EnvironmentIcon profile={profile} className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 font-medium">
          <span className="truncate">{profile.name}</span>
          <span className="shrink-0 rounded-full border border-input px-1.5 text-2xs leading-[18px] font-medium text-dim">
            {KIND_TAGS[profile.kind]}
          </span>
        </span>
        <span className="block truncate font-mono text-xs text-dim">
          {addressOf(profile)}
          {serverVersion ? ` · server ${serverVersion}` : ""}
        </span>
      </span>
      {onSwitch ? (
        <Button type="button" size="xs" variant="ghost" className="shrink-0" onClick={onSwitch}>
          Switch
        </Button>
      ) : null}
    </div>
  );
}

type Tone = "info" | "warn" | "error" | "neutral";

const TONES: Record<Tone, string> = {
  info: "[--tone:var(--blue)]",
  warn: "[--tone:var(--warning-solid)]",
  error: "[--tone:var(--destructive)]",
  neutral: "[--tone:var(--text-dim)]",
};

type ActionResult = { ok: true } | { ok: false; error: { message: string } };

function failureTitle(failure: ConnectionFailure | undefined, name: string): string {
  switch (failure) {
    case "unreachable":
      return `Cannot reach ${name}`;
    case "auth":
      return `Could not sign in to ${name}`;
    case "host_key":
      return `${name}'s SSH host key is not trusted`;
    case "not_installed":
      return `Wisp is not installed on ${name}`;
    case "not_running":
      return `The Wisp server is not running on ${name}`;
    case "node":
      return `Node.js is missing on ${name}`;
    case "version":
      return `${name} runs another version of Wisp`;
    case "wrong_port":
      return `${name} does not answer on its server port`;
    case "wrong_server":
      return `${name} is not the server this device paired with`;
    default:
      return `Cannot use ${name}`;
  }
}

function FailureIcon({ failure }: { failure: ConnectionFailure | undefined }) {
  const className = "size-5";
  if (failure === "unreachable") return <WifiOffIcon aria-hidden="true" className={className} />;
  if (failure === "auth" || failure === "host_key") return <KeyRoundIcon aria-hidden="true" className={className} />;
  if (failure === "not_installed" || failure === "not_running") {
    return <ServerIcon aria-hidden="true" className={className} />;
  }
  return <CircleXIcon aria-hidden="true" className={className} />;
}

/**
 * The bar on top of the card: filled up to the steps done, with a shimmer
 * over the one running, so it shows how far connecting or a setup has come.
 */
function ProgressBar({ progress }: { progress: ConnectionProgress }) {
  const total = progress.steps.length;
  if (total === 0) return null;
  const done = progress.steps.filter(({ state }) => state === "done").length;
  const running = progress.steps.some(({ state }) => state === "active");
  const share = 100 / total;
  return (
    <div
      aria-hidden="true"
      className="absolute inset-x-0 top-0 h-0.5 overflow-hidden bg-[color-mix(in_srgb,var(--tone)_14%,transparent)]"
    >
      <div
        className="h-full origin-left bg-[var(--tone)] transition-transform duration-[250ms] ease-out motion-reduce:transition-none"
        style={{ transform: `scaleX(${(done * share) / 100})` }}
      />
      {running ? (
        <div
          className="connection-progress-step absolute inset-y-0"
          style={{ left: `${done * share}%`, width: `${share}%` }}
        />
      ) : null}
    </div>
  );
}

/**
 * Shown while the chosen server is connecting, being set up, needs pairing,
 * or cannot be used. One card for every state: which server, what is
 * happening step by step, what went wrong, and what the person can do.
 */
export function ConnectionScreen({
  view,
  question,
}: {
  view: ConnectionsView;
  /** OpenSSH's question while connecting or setting the server up, asked in the card. */
  question?: HeldSshPrompt;
}) {
  const { status } = view;
  const profile = activeProfile(view);
  const name = activeName(view);
  const [code, setCode] = useState("");
  // Unset until edited: the suggested name arrives once the screen leaves "connecting".
  const [editedName, setEditedName] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  // The connections list or a connection's settings, shown in the card in place of the status.
  const [manage, setManage] = useState<{ open: boolean; editing: string | null; returned: boolean }>({
    open: false,
    editing: null,
    returned: false,
  });
  const [updating, setUpdating] = useState(false);
  const [startingFresh, setStartingFresh] = useState(false);
  const progress = status.progress;
  const retry = status.retry;
  const running = status.phase === "connecting" && Boolean(progress?.steps.some(({ state }) => state === "active"));
  const now = useNow(running || Boolean(retry?.nextAttemptAt));

  async function act(action: () => Promise<ActionResult>) {
    setBusy(true);
    setActionError("");
    try {
      const result = await action();
      if (!result.ok) setActionError(result.error.message);
    } catch {
      setActionError("Wisp could not change the connection.");
    } finally {
      setBusy(false);
    }
  }

  const canManage = view.canManage !== false;
  const remote = profile !== undefined && profile.kind !== "local";
  const ssh = profile?.kind === "ssh" ? profile : undefined;
  const setup = progress && progress.kind !== "connect" ? progress : undefined;
  const fromVersion = setup?.fromVersion ?? status.serverVersion;
  const install = () => act(() => window.wisp.installServer({ id: view.activeId }));
  const retryNow = () => act(() => window.wisp.retryConnection());
  const cancel = () =>
    act(() => (status.installing ? window.wisp.cancelServerInstall() : window.wisp.cancelConnection()));
  const editConnection = () => setManage({ open: true, editing: view.activeId, returned: false });
  const toggleManage = () => setManage((current) => ({ open: !current.open, editing: null, returned: current.open }));
  const closeManage = () => setManage({ open: false, editing: null, returned: true });

  const useLocal = canUseThisComputer(view) ? (
    <Button
      type="button"
      variant="ghost"
      disabled={busy}
      onClick={() => void act(() => window.wisp.activateConnection({ id: LOCAL_CONNECTION_ID }))}
    >
      <LaptopIcon aria-hidden="true" />
      Use this computer instead
    </Button>
  ) : null;
  const editButton =
    canManage && remote ? (
      <Button type="button" variant="outline" disabled={busy} onClick={editConnection}>
        <Settings2Icon aria-hidden="true" />
        Edit connection
      </Button>
    ) : null;

  let tone: Tone;
  let icon: ReactNode;
  // Whether the card shows how far the steps have come; only the running step spins.
  let showProgress = false;
  let title: string;
  let text: ReactNode = status.message;
  let body: ReactNode = null;
  let actions: ReactNode;
  let aside: ReactNode = null;
  const waitingForAnswer = question !== undefined && !question.answered;
  // OpenSSH's questions need the status in view.
  const managing = canManage && manage.open && !waitingForAnswer;
  const steps = progress ? (
    <ConnectionSteps
      className="mt-4"
      progress={progress}
      {...(profile ? { profile } : {})}
      {...(status.failure ? { failure: status.failure } : {})}
      waitingForAnswer={waitingForAnswer}
      now={now}
    />
  ) : null;
  const details = status.details ? (
    <Disclosure label={setup ? "Setup output" : "Technical details"}>{status.details}</Disclosure>
  ) : null;

  // Opened from a pairing link: the code is already here, only a name is missing.
  const pairingLink = status.phase === "pairing_required" ? view.pairingLink : undefined;
  const deviceName = editedName ?? pairingLink?.deviceName ?? "";

  if (pairingLink) {
    tone = "neutral";
    icon = <KeyRoundIcon aria-hidden="true" className="size-5" />;
    title = `Pair with ${name}`;
    text = "Name this device to finish pairing. The name appears in `wispctl devices`.";
    body = (
      <form
        className="mt-4 flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void act(() => window.wisp.activateConnection({ id: view.activeId, deviceName: deviceName.trim() }));
        }}
      >
        <Input
          aria-label="Device name"
          className="min-w-0 flex-1"
          maxLength={128}
          value={deviceName}
          onChange={(event) => setEditedName(event.target.value)}
        />
        <Button type="submit" disabled={busy || deviceName.trim().length === 0}>
          Pair
        </Button>
      </form>
    );
    actions = useLocal;
  } else if (status.phase === "pairing_required") {
    tone = "neutral";
    icon = <KeyRoundIcon aria-hidden="true" className="size-5" />;
    title = `Pair with ${name}`;
    body = (
      <form
        className="mt-4 flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void act(() => window.wisp.activateConnection({ id: view.activeId, pairingCode: code }));
        }}
      >
        <Input
          aria-label="Pairing code"
          className="w-44 font-mono uppercase"
          placeholder="ABCDE-FGHJK"
          autoCapitalize="characters"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          value={code}
          onChange={(event) => setCode(event.target.value)}
        />
        <Button type="submit" disabled={busy || code.trim().length === 0}>
          Pair
        </Button>
        {ssh ? (
          <Button type="button" variant="outline" disabled={busy} onClick={() => void retryNow()}>
            Pair over SSH
          </Button>
        ) : null}
      </form>
    );
    actions = useLocal;
  } else if (setup && status.phase === "connecting") {
    // Setting the server up, or connecting to it right after.
    const update = setup.kind === "update";
    tone = "info";
    icon = <ArrowUpCircleIcon aria-hidden="true" className="size-5" />;
    showProgress = true;
    title = update ? `Updating ${name}` : `Setting up Wisp on ${name}`;
    text = `${update && fromVersion ? `${fromVersion} → ${APP_METADATA.version}. ` : ""}This can take a few minutes; keep this app open.`;
    body = steps;
    actions = (
      <Button type="button" variant="outline" disabled={busy} onClick={() => void cancel()}>
        {update ? "Cancel update" : "Cancel setup"}
      </Button>
    );
  } else if (setup && status.phase === "error" && status.failure === "cancelled") {
    const update = setup.kind === "update";
    // Cancelled before anything was installed, the server is as it was.
    const untouched = setup.steps.find(({ id }) => id === "download")?.state !== "done";
    tone = "neutral";
    icon = <BanIcon aria-hidden="true" className="size-5" />;
    title = update ? "Update cancelled" : "Setup cancelled";
    text = untouched
      ? update && fromVersion
        ? `${name} still runs ${fromVersion}. Nothing was changed on the server.`
        : `Nothing was changed on ${name}.`
      : `The server on ${name} may be partly ${update ? "updated" : "set up"}. ${update ? "Update" : "Set it up"} again to finish.`;
    body = steps;
    actions = (
      <>
        {update && fromVersion ? (
          <Button type="button" disabled={busy} onClick={() => void retryNow()}>
            Continue with {fromVersion}
          </Button>
        ) : null}
        <Button
          type="button"
          variant={update && fromVersion ? "outline" : "default"}
          disabled={busy}
          onClick={() => void install()}
        >
          <RefreshCwIcon aria-hidden="true" />
          {update ? "Update again" : "Set up again"}
        </Button>
      </>
    );
    aside = useLocal;
  } else if (setup && status.phase === "error") {
    const update = setup.kind === "update";
    tone = "error";
    icon = <CircleXIcon aria-hidden="true" className="size-5" />;
    title = update ? `Could not update ${name}` : `Could not set up Wisp on ${name}`;
    text = update && fromVersion ? `The server was not updated from ${fromVersion}.` : undefined;
    body = (
      <>
        {steps}
        <Guidance message={status.message} />
        {details}
      </>
    );
    actions = (
      <>
        <Button type="button" disabled={busy} onClick={() => void install()}>
          <RefreshCwIcon aria-hidden="true" />
          Try again
        </Button>
        {update && fromVersion ? (
          <Button type="button" variant="outline" disabled={busy} onClick={() => void retryNow()}>
            Continue with {fromVersion}
          </Button>
        ) : null}
      </>
    );
    aside = useLocal;
  } else if (status.phase === "error" && status.failure === "cancelled") {
    tone = "neutral";
    icon = <BanIcon aria-hidden="true" className="size-5" />;
    title = "Connection cancelled";
    text = `Wisp stopped connecting to ${name}.`;
    body = steps;
    actions = (
      <Button type="button" disabled={busy} onClick={() => void retryNow()}>
        <RefreshCwIcon aria-hidden="true" />
        Try again
      </Button>
    );
    aside = useLocal;
  } else if (status.phase === "error" && (status.failure === "data_too_old" || status.failure === "data_too_new")) {
    // Only this computer's own server reports its data: it waits for the person instead of retrying.
    const older = status.failure === "data_too_old";
    tone = "error";
    icon = <DatabaseIcon aria-hidden="true" className="size-5" />;
    title = older ? "This computer's data is from an older version" : "This computer's data is from a newer version";
    text = older
      ? `Wisp Bot ${APP_METADATA.version} cannot open the Wisps and conversations on this computer.`
      : `They were saved by a newer Wisp Bot than ${APP_METADATA.version}, which cannot open them.`;
    body = (
      <>
        <Guidance message={status.message} />
        <Note icon={<InfoIcon aria-hidden="true" className="size-3.5" />} title="Your data is safe">
          Nothing was changed or deleted.{" "}
          {older ? (
            <>
              Install the version named above, open Wisp Bot once so it updates the data, then install this version
              again and choose <strong className="font-medium">Try again</strong>.
            </>
          ) : (
            "Install the latest version to keep using it."
          )}{" "}
          Or start fresh: the data is set aside, not deleted.
        </Note>
      </>
    );
    actions = (
      <>
        <a
          href={older ? `${WISP_REPOSITORY_URL}/releases` : `${WISP_REPOSITORY_URL}/releases/latest`}
          target="_blank"
          rel="noreferrer"
          className={buttonVariants()}
        >
          <ExternalLinkIcon aria-hidden="true" />
          {older ? "Open the releases page" : "Get the latest version"}
        </a>
        <Button type="button" variant="outline" disabled={busy} onClick={() => void retryNow()}>
          <RefreshCwIcon aria-hidden="true" />
          Try again
        </Button>
        {canManage ? (
          <Button type="button" variant="destructive" disabled={busy} onClick={() => setStartingFresh(true)}>
            Start fresh…
          </Button>
        ) : null}
      </>
    );
  } else if (status.phase === "error" || (status.phase === "connecting" && retry && retry.attempt > 0)) {
    // Failed: for good, or for now while Wisp keeps trying.
    const retrying = status.phase === "connecting";
    const offerInstall = ssh && canManage && (status.failure === "not_installed" || status.failure === "not_running");
    const offerUpdate =
      ssh &&
      canManage &&
      status.failure === "version" &&
      status.serverVersion !== undefined &&
      compareVersions(status.serverVersion, APP_METADATA.version) < 0;
    tone = "error";
    icon = <FailureIcon failure={status.failure} />;
    title = failureTitle(status.failure, name);
    text = retrying ? <RetryLine retry={retry} now={now} /> : undefined;
    body = (
      <>
        {steps}
        <Guidance message={status.message} />
        {offerInstall && ssh ? (
          <Note icon={<InfoIcon aria-hidden="true" className="size-3.5" />} title="Wisp can set it up for you">
            Wisp downloads the Wisp server, with Node.js included, on {ssh.host} over SSH and runs its setup. It
            installs the server in <code>~/.local/lib/wisp-server</code>, creates a master key in{" "}
            <code>~/.config/wisp</code>, and starts a systemd user service. The machine needs Linux on x64 or arm64 with
            glibc 2.28 or later, curl or wget, and access to github.com.
          </Note>
        ) : null}
        {details}
      </>
    );
    actions = (
      <>
        {offerInstall && ssh ? (
          <Button type="button" disabled={busy} onClick={() => void install()}>
            <ArrowUpCircleIcon aria-hidden="true" />
            Install on {ssh.host}
          </Button>
        ) : offerUpdate ? (
          <Button type="button" disabled={busy} onClick={() => setUpdating(true)}>
            <ArrowUpCircleIcon aria-hidden="true" />
            Update server
          </Button>
        ) : null}
        <Button
          type="button"
          variant={offerInstall || offerUpdate ? "outline" : "default"}
          disabled={busy}
          onClick={() => void retryNow()}
        >
          <RefreshCwIcon aria-hidden="true" />
          {retrying ? "Try again now" : "Try again"}
        </Button>
        {retrying && canManage ? (
          <Button type="button" variant="outline" disabled={busy} onClick={() => void cancel()}>
            Cancel
          </Button>
        ) : null}
        {editButton}
      </>
    );
    aside = useLocal;
  } else {
    tone = "info";
    icon = <EnvironmentIcon profile={profile ?? { kind: "ssh" }} className="size-5" />;
    showProgress = true;
    title = profile?.kind === "local" ? "Starting Wisps on this computer" : `Connecting to ${name}`;
    text = "This usually takes a few seconds.";
    body = steps;
    actions = (
      <>
        {canManage ? (
          <Button type="button" variant="outline" disabled={busy} onClick={() => void cancel()}>
            Cancel
          </Button>
        ) : null}
      </>
    );
    aside = useLocal;
  }

  return (
    <ConnectionCard tone={TONES[tone]} labelledBy={managing ? undefined : "connection-title"} label="Connections">
      {showProgress && progress && !managing ? <ProgressBar progress={progress} /> : null}
      {managing ? (
        <div key="manage" className={CARD_BODY + " animate-tab-forward"}>
          <ConnectionsPanel
            key={manage.editing ?? "list"}
            view={view}
            initialEditing={manage.editing}
            {...(manage.editing ? { onExit: closeManage } : {})}
          />
        </div>
      ) : (
        <div key="status" className={cn("flex min-h-0 flex-1 flex-col", manage.returned && "animate-tab-back")}>
          <div className={cn(CARD_BODY, (actions || aside || actionError) && "pb-5")}>
            {profile ? (
              <ServerChip
                profile={profile}
                serverVersion={status.serverVersion}
                {...(canManage ? { onSwitch: toggleManage } : {})}
              />
            ) : null}
            <div className="mt-[18px] flex items-start gap-3.5">
              <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-[color-mix(in_srgb,var(--tone)_14%,transparent)] text-[var(--tone)]">
                {icon}
              </div>
              <div className="min-w-0">
                <h1 id="connection-title" className="m-0 text-lg leading-snug font-semibold">
                  {title}
                </h1>
                {text ? (
                  <p
                    role={tone === "error" ? "alert" : "status"}
                    className="mt-1 mb-0 text-base leading-relaxed text-dim"
                  >
                    {text}
                  </p>
                ) : null}
              </div>
            </div>
            {question ? <SshPromptForm key={question.prompt.id} question={question} layout="card" /> : null}
            {body}
          </div>
          {/* Outside the scrolling part, so what to do next stays in view when the card is taller than the window. */}
          {actions || aside || actionError ? (
            <div className="flex-none px-6 pb-6 max-[760px]:px-4 max-[760px]:pb-[18px]">
              {actions || aside ? (
                <div className="flex flex-wrap items-center gap-2 max-[760px]:flex-col max-[760px]:items-stretch">
                  {actions}
                  {aside}
                </div>
              ) : null}
              {actionError ? (
                <p role="alert" className="mt-3 mb-0 text-sm text-destructive">
                  {actionError}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
      {canManage ? (
        <button
          type="button"
          aria-label={managing ? "Back to the connection" : "Manage connections"}
          aria-expanded={managing}
          disabled={waitingForAnswer}
          className="flex w-full flex-none items-center gap-2 border-t border-border bg-[color-mix(in_srgb,var(--muted)_40%,var(--card))] px-6 py-2.5 text-left text-sm text-dim outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50 max-[760px]:px-4"
          onClick={toggleManage}
        >
          <Settings2Icon aria-hidden="true" className="size-4" />
          Connections
          <span className="ml-auto flex items-center gap-1 text-xs font-medium">
            {managing ? "Hide" : "Manage"}
            <ChevronRightIcon
              aria-hidden="true"
              className={cn("size-3.5 transition-transform", managing && "rotate-90")}
            />
          </span>
        </button>
      ) : null}
      {startingFresh ? (
        <StartFreshDialog
          onConfirm={() => {
            setStartingFresh(false);
            void act(() => window.wisp.startFresh());
          }}
          onCancel={() => setStartingFresh(false)}
        />
      ) : null}
      {updating && ssh && status.serverVersion ? (
        <UpdateServerDialog
          name={name}
          host={ssh.host}
          serverVersion={status.serverVersion}
          onConfirm={() => {
            setUpdating(false);
            void install();
          }}
          onCancel={() => setUpdating(false)}
        />
      ) : null}
    </ConnectionCard>
  );
}

/** The scrolling content of a `ConnectionCard`. */
export const CARD_BODY = "min-h-0 flex-1 overflow-y-auto p-6 max-[760px]:px-4 max-[760px]:py-[18px]";

/**
 * The one card of the first run and the connection screen. Each step of
 * choosing, connecting, and editing replaces its content, and it never grows
 * past the window: what does not fit scrolls inside it.
 */
export function ConnectionCard({
  tone,
  labelledBy,
  label,
  children,
}: {
  /** Classes that set `--tone`, as `TONES` does. */
  tone?: string;
  labelledBy?: string | undefined;
  /** The card's name when no heading names it. */
  label: string;
  children: ReactNode;
}) {
  return (
    <main className="flex h-full min-h-0 items-center justify-center overflow-hidden bg-background p-6 text-foreground max-[760px]:p-3">
      <AppBackdrop />
      <section
        className={cn(
          "relative flex max-h-full w-full max-w-lg min-h-0 flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-lg",
          tone,
        )}
        {...(labelledBy ? { "aria-labelledby": labelledBy } : { "aria-label": label })}
      >
        {children}
      </section>
    </main>
  );
}

function RetryLine({ retry, now }: { retry: ConnectionsView["status"]["retry"]; now: number }) {
  if (!retry) return null;
  const next = retry.nextAttemptAt ? Math.max(0, Math.ceil((retry.nextAttemptAt - now) / 1000)) : undefined;
  return (
    <>
      {retry.attempt} failed {retry.attempt === 1 ? "attempt" : "attempts"} ·{" "}
      {next === undefined ? "trying again now…" : `trying again in ${next}s`}
      {retry.since ? <span className="text-faint"> · failing for {formatDuration(now - retry.since)}</span> : null}
    </>
  );
}

/**
 * What to do about a failure. The messages name commands in backticks, which
 * show as code; a command on its own can be copied.
 */
function Guidance({ message }: { message: string | undefined }) {
  if (!message) return null;
  const parts = message.split(/(`[^`]+`)/g);
  const command = parts.find((part) => /^`.+`$/.test(part) && /\s/.test(part))?.slice(1, -1);
  return (
    <Note tone="error" title="What to do">
      <p className="m-0">
        {parts.map((part, index) =>
          /^`.+`$/.test(part) ? <code key={index}>{part.slice(1, -1)}</code> : <span key={index}>{part}</span>,
        )}
      </p>
      {command ? <CopyCommand command={command} /> : null}
    </Note>
  );
}

export function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-2 flex items-center gap-2 rounded-md border border-border bg-card py-1 pr-1 pl-2.5 text-xs">
      <code className="min-w-0 flex-1 [overflow-wrap:anywhere]">{command}</code>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={copied ? "Copied" : "Copy command"}
        onClick={() =>
          void navigator.clipboard?.writeText(command).then(
            () => setCopied(true),
            () => undefined,
          )
        }
      >
        <CopyIcon aria-hidden="true" />
      </Button>
    </div>
  );
}

function Note({
  title,
  icon,
  tone = "neutral",
  children,
}: {
  title: string;
  icon?: ReactNode;
  tone?: "neutral" | "error";
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "mt-4 rounded-[10px] border px-3.5 py-3 text-sm leading-relaxed",
        tone === "error"
          ? "border-destructive/30 bg-[color-mix(in_srgb,var(--destructive)_6%,var(--card))]"
          : "border-border bg-popover",
      )}
    >
      <h2 className="m-0 mb-1.5 flex items-center gap-1.5 text-sm font-semibold">
        {icon}
        {title}
      </h2>
      {children}
    </div>
  );
}

function Disclosure({ label, children }: { label: string; children: string }) {
  return (
    <details className="group mt-3 text-sm">
      <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 text-dim [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon aria-hidden="true" className="size-3.5 transition-transform group-open:rotate-90" />
        {label}
      </summary>
      <pre className="mt-2 mb-0 max-h-40 overflow-auto rounded-lg bg-muted px-3 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap text-dim [overflow-wrap:anywhere]">
        {children}
      </pre>
    </details>
  );
}
