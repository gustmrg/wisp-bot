import { useId, useState, type ChangeEvent } from "react";
import { ShieldAlertIcon } from "lucide-react";

import { toolDisplayLabel } from "../../shared/tool-catalog";
import { isWorkspaceFileCategory } from "../../shared/tool-policy";
import type {
  CredentialFieldKind,
  CredentialValues,
  JobApprovalDetails,
  ToolApprovalAnswer,
  ToolApprovalRequest,
  TriggerApprovalDetails,
  WispApprovalDetails,
} from "../../shared/tool-policy";
import { useTimeFormat, useTimeZone } from "@/hooks/use-time-zone";
import { clockTimeOptions } from "@/lib/clock-time";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { SecretInput } from "@/components/ui/secret-input";
import { useClock } from "@/hooks/use-clock";
import { cn } from "@/lib/utils";

interface ToolApprovalCardProps {
  request: ToolApprovalRequest;
  /** Display name of the Wisp that asked. */
  wispName: string;
  onResolve: (answer: ToolApprovalAnswer) => void;
}

/** Each sign-in field's label, and the autocomplete hint that lets a password manager fill it in. */
const CREDENTIAL_FIELDS: Record<CredentialFieldKind, { label: string; autoComplete: string }> = {
  username: { label: "Username or email", autoComplete: "username" },
  password: { label: "Password", autoComplete: "current-password" },
  code: { label: "Verification code", autoComplete: "one-time-code" },
};

const ALWAYS_ALLOW_LABELS = {
  create_file: "Always allow creating files",
  modify_file: "Always allow editing files",
} as const;

/** What a Wisp is asking for, to follow its name: "Atlas wants to edit a file". */
function approvalAsk(request: ToolApprovalRequest): string {
  switch (request.category) {
    case "create_file":
      return "wants to create a file";
    case "modify_file":
      return "wants to edit a file";
    case "save_skill":
      return "wants to save a skill";
    case "save_memory":
      return "wants to change its memory";
    case "schedule_job":
      return request.toolName === "cancel_job"
        ? "wants to cancel a job"
        : request.toolName === "update_job"
          ? "wants to change a job"
          : "wants to schedule a job";
    case "manage_trigger":
      return "wants to set up an automation trigger";
    case "manage_wisp":
      if (request.wisp?.target === "circle") {
        return request.wisp.action === "update" ? "wants to change a circle" : "wants to create a circle";
      }
      return request.wisp?.action === "delete"
        ? "wants to delete a Wisp"
        : request.wisp?.action === "update"
          ? "wants to change a Wisp"
          : "wants to create a Wisp";
    case "consult_wisp":
      return `wants to consult ${request.scope.display}`;
    case "host_command":
    case "container_command":
    case "shell":
      return "wants to run a command";
    case "browser":
    case "browser_submit":
      return `wants to act on ${request.scope.display}`;
    case "browser_credential":
      return `wants to sign in on ${request.scope.display}`;
    case "external_write":
    case "integration_call":
      return `wants to use ${request.scope.display}`;
    default:
      return "asks for your approval";
  }
}

/**
 * Jobs, skills, memory, Wisp changes, and consultations are read in full before they are approved,
 * and a sign-in is filled in, so they have no one-tap answer.
 */
function needsReview(request: ToolApprovalRequest): boolean {
  return (
    request.category === "browser_credential" ||
    request.category === "save_skill" ||
    request.category === "save_memory" ||
    request.category === "schedule_job" ||
    request.category === "manage_trigger" ||
    request.category === "manage_wisp" ||
    request.category === "consult_wisp"
  );
}

function remainingLabel(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Everything a job may do while no one is present, as its approval card shows it. */
function JobDetails({ job }: { job: JobApprovalDetails }) {
  const timeZone = useTimeZone();
  const timeFormat = useTimeFormat();
  const nextRun = job.nextRunAt
    ? new Date(job.nextRunAt).toLocaleString([], {
        timeZone,
        weekday: "short",
        month: "short",
        day: "numeric",
        ...clockTimeOptions(timeFormat),
      })
    : "None";
  const tools = job.tools.map(toolDisplayLabel);
  return (
    <dl className="my-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
      <dt className="text-dim">Job</dt>
      <dd className="m-0 break-words font-medium">{job.title}</dd>
      <dt className="text-dim">Schedule</dt>
      <dd className="m-0 break-words">{job.schedule}</dd>
      <dt className="text-dim">Next run</dt>
      <dd className="m-0">{nextRun}</dd>
      <dt className="text-dim">Tools</dt>
      <dd className="m-0 break-words">{tools.length ? tools.join(", ") : "None"}</dd>
      <dt className="text-dim">Skills</dt>
      <dd className="m-0 break-words">{job.skills.length ? job.skills.join(", ") : "None"}</dd>
      <dt className="col-span-2 mt-1 text-dim">Instructions</dt>
      <dd className="col-span-2 m-0">
        <pre
          className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background/60 p-2 font-mono text-xs text-foreground"
          aria-label="Job instructions"
        >
          {job.instructions}
        </pre>
      </dd>
    </dl>
  );
}

/** Everything an event trigger watches and may use while no one is present. */
function TriggerDetails({ trigger }: { trigger: TriggerApprovalDetails }) {
  const tools = trigger.tools.map(toolDisplayLabel);
  const source = !trigger.interval
    ? trigger.pluginName
    : trigger.configSummary
      ? `${trigger.pluginName} · ${trigger.triggerLabel} (${trigger.configSummary})`
      : `${trigger.pluginName} · ${trigger.triggerLabel}`;
  return (
    <dl className="my-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
      <dt className="text-dim">Trigger</dt>
      <dd className="m-0 break-words font-medium">{trigger.title}</dd>
      <dt className="text-dim">Source</dt>
      <dd className="m-0 break-words">{source}</dd>
      {trigger.interval ? (
        <>
          <dt className="text-dim">Checks</dt>
          <dd className="m-0 break-words">{trigger.interval}</dd>
        </>
      ) : null}
      <dt className="text-dim">Tools</dt>
      <dd className="m-0 break-words">{tools.length ? tools.join(", ") : "None"}</dd>
      <dt className="text-dim">Skills</dt>
      <dd className="m-0 break-words">{trigger.skills.length ? trigger.skills.join(", ") : "None"}</dd>
      <dt className="col-span-2 mt-1 text-dim">Instructions</dt>
      <dd className="col-span-2 m-0">
        <pre
          className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background/60 p-2 font-mono text-xs text-foreground"
          aria-label="Trigger instructions"
        >
          {trigger.instructions}
        </pre>
      </dd>
    </dl>
  );
}

/** The Wisp or circle to create, change or delete, as its approval card shows it. */
function WispDetails({ wisp }: { wisp: WispApprovalDetails }) {
  const changes = wisp.changes ?? {};
  const isUpdate = wisp.action === "update";
  const isCircle = wisp.target === "circle";
  const appearanceParts = [
    ...(changes.color ? [`color ${changes.color}`] : []),
    ...(changes.body ? [`body ${changes.body}`] : []),
  ];
  return (
    <dl className="my-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
      <dt className="text-dim">{isCircle ? "Circle" : "Wisp"}</dt>
      <dd className="m-0 break-words font-medium">{wisp.name}</dd>
      {changes.name !== undefined && isUpdate ? (
        <>
          <dt className="text-dim">New name</dt>
          <dd className="m-0 break-words">{changes.name}</dd>
        </>
      ) : null}
      {changes.role !== undefined ? (
        <>
          <dt className="text-dim">{isUpdate ? "New role" : "Role"}</dt>
          <dd className="m-0 break-words">{changes.role || "None"}</dd>
        </>
      ) : null}
      {appearanceParts.length ? (
        <>
          <dt className="text-dim">{isUpdate ? "New appearance" : "Appearance"}</dt>
          <dd className="m-0 break-words">{appearanceParts.join(", ")}</dd>
        </>
      ) : null}
      {changes.model !== undefined ? (
        <>
          <dt className="text-dim">{isUpdate ? "New model" : "Model"}</dt>
          <dd className="m-0 break-words">{changes.model}</dd>
        </>
      ) : null}
      {changes.fallback !== undefined ? (
        <>
          <dt className="text-dim">{isUpdate ? "New fallback" : "Fallback model"}</dt>
          <dd className="m-0 break-words">{changes.fallback}</dd>
        </>
      ) : null}
      {changes.memory !== undefined ? (
        <>
          <dt className="text-dim">{isUpdate ? "New memory" : "Memory"}</dt>
          <dd className="m-0 break-words">{changes.memory === "on" ? "On" : "Off"}</dd>
        </>
      ) : null}
      {changes.description !== undefined ? (
        <>
          <dt className="text-dim">{isUpdate ? "New description" : "Description"}</dt>
          <dd className="m-0 break-words whitespace-pre-wrap">{changes.description || "None"}</dd>
        </>
      ) : null}
      {changes.members !== undefined ? (
        <>
          <dt className="text-dim">{isUpdate ? "New members" : "Members"}</dt>
          <dd className="m-0 break-words">{changes.members.length ? changes.members.join(", ") : "None"}</dd>
        </>
      ) : null}
      {changes.lead !== undefined ? (
        <>
          <dt className="text-dim">{isUpdate ? "New lead" : "Lead"}</dt>
          <dd className="m-0 break-words">{changes.lead}</dd>
        </>
      ) : null}
      {changes.responder !== undefined ? (
        <>
          <dt className="text-dim">{isUpdate ? "New responder" : "Without a mention"}</dt>
          <dd className="m-0 break-words">{changes.responder === "auto" ? "Decision model" : "Lead"}</dd>
        </>
      ) : null}
      {changes.soul !== undefined ? (
        <>
          <dt className="col-span-2 mt-1 text-dim">{isUpdate ? "New soul" : "Soul"}</dt>
          <dd className="col-span-2 m-0">
            <pre
              className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background/60 p-2 font-mono text-xs text-foreground"
              aria-label="Wisp soul"
            >
              {changes.soul || "(empty)"}
            </pre>
          </dd>
        </>
      ) : null}
    </dl>
  );
}

function ToolApprovalCard({ request, wispName, onResolve }: ToolApprovalCardProps) {
  const now = useClock(1_000);
  const integration = request.scope.kind === "integration";
  const skill = request.category === "save_skill" && request.scope.kind === "skill";
  const memory = request.category === "save_memory" && request.scope.kind === "memory";
  const job = request.category === "schedule_job" && request.scope.kind === "job" ? request.job : undefined;
  const trigger =
    request.category === "manage_trigger" && request.scope.kind === "trigger" ? request.trigger : undefined;
  const wisp = request.category === "manage_wisp" && request.scope.kind === "wisp" ? request.wisp : undefined;
  const credential =
    request.category === "browser_credential" && request.scope.kind === "browser" ? request.credential : undefined;
  const credentialFormId = useId();
  // Held only while the card is open, and sent once to the server.
  const [values, setValues] = useState<CredentialValues>({});
  const credentialComplete = credential?.fields.every((field) => Boolean(values[field])) ?? false;
  const consult = request.category === "consult_wisp" && request.scope.kind === "wisp";
  const fileCategory = !integration && isWorkspaceFileCategory(request.category) ? request.category : null;
  const alwaysAllowTool = integration && request.alwaysAllowTool === true;
  const alwaysAllowIntegration = integration && request.alwaysAllowIntegration === true;
  const alwaysAllowSite = request.category === "browser_submit" && request.alwaysAllowSite === true;
  const remaining = Math.max(0, Math.ceil((new Date(request.expiresAt).getTime() - now.getTime()) / 1_000));
  const expiresSoon = remaining <= 10;
  return (
    <section
      className="tool-approval-card mt-2 w-[min(680px,90%)] rounded-xl border border-warning-solid/25 bg-warning-solid/[0.06] p-3"
      aria-label="Tool approval required"
    >
      <div className="flex items-start gap-2.5">
        <ShieldAlertIcon aria-hidden="true" className="mt-0.5 size-4 flex-none text-warning" />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <strong className="min-w-0 flex-1 text-sm">
              {wisp
                ? wisp.target === "circle"
                  ? wisp.action === "update"
                    ? "Approve circle change?"
                    : "Approve new circle?"
                  : wisp.action === "delete"
                    ? `Delete ${wisp.name}?`
                    : wisp.action === "update"
                      ? "Approve Wisp change?"
                      : "Approve new Wisp?"
                : credential
                  ? `Sign in on ${request.scope.display}?`
                  : consult
                    ? `Consult ${request.scope.display}?`
                    : job
                      ? request.toolName === "cancel_job"
                        ? `Cancel ${job.title}?`
                        : "Approve job?"
                      : trigger
                        ? "Approve trigger?"
                        : skill
                          ? "Approve skill?"
                          : memory
                            ? "Save to memory?"
                            : integration
                              ? "Approve integration change?"
                              : request.category === "shell" ||
                                  request.category === "host_command" ||
                                  request.category === "container_command"
                                ? "Approve command?"
                                : request.category === "browser" || request.category === "browser_submit"
                                  ? "Approve browser action?"
                                  : "Approve file change?"}
            </strong>
            {Number.isNaN(remaining) ? null : (
              <time
                className={cn("flex-none text-xs tabular-nums text-dim", expiresSoon && "font-medium text-destructive")}
                dateTime={request.expiresAt}
                title="The request is denied when the time runs out."
              >
                {remaining > 0 ? `Expires in ${remainingLabel(remaining)}` : "Expired"}
              </time>
            )}
          </div>
          {credential && request.taskTitle ? <p className="text-sm text-dim">Task · {request.taskTitle}</p> : null}
          {job ? (
            <JobDetails job={job} />
          ) : trigger ? (
            <TriggerDetails trigger={trigger} />
          ) : wisp && wisp.action !== "delete" ? (
            <WispDetails wisp={wisp} />
          ) : credential ? null : (
            <p className="my-1 break-words text-sm text-dim">{request.summary}</p>
          )}
          {credential ? (
            <form
              id={credentialFormId}
              className="my-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (!credentialComplete) return;
                const answer = { decision: "allow_once" as const, values };
                setValues({});
                onResolve(answer);
              }}
            >
              <FieldGroup className="gap-2">
                {credential.fields.map((kind) => {
                  const id = `${credentialFormId}-${kind}`;
                  const field = CREDENTIAL_FIELDS[kind];
                  const props = {
                    id,
                    name: field.autoComplete,
                    autoComplete: field.autoComplete,
                    value: values[kind] ?? "",
                    onChange: (event: ChangeEvent<HTMLInputElement>) => {
                      const value = event.target.value;
                      setValues((current) => ({ ...current, [kind]: value }));
                    },
                  };
                  return (
                    <Field key={kind}>
                      <FieldLabel htmlFor={id}>{field.label}</FieldLabel>
                      {kind === "password" ? (
                        <SecretInput {...props} />
                      ) : (
                        <Input {...props} type="text" {...(kind === "code" ? { inputMode: "numeric" as const } : {})} />
                      )}
                    </Field>
                  );
                })}
              </FieldGroup>
            </form>
          ) : null}
          {(skill || memory || consult) && request.preview ? (
            <pre
              className="my-2 max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background/60 p-2 font-mono text-xs text-foreground"
              aria-label={consult ? "Consultation message" : memory ? "Memory changes" : "Skill instructions"}
            >
              {request.preview}
            </pre>
          ) : null}
          <small className="text-faint">
            {credential ? (
              <>
                What you type goes straight into {wispName}'s browser on {request.scope.display}. {wispName} never sees
                it, and Wisp does not save it. Check the site's address before you type.
              </>
            ) : wisp ? (
              wisp.target === "circle" ? (
                wisp.action === "update" ? (
                  <>{wisp.name} uses these settings right away. You can edit it again in its settings.</>
                ) : (
                  <>The new circle gets its own shared workspace. You can edit or delete it in its settings.</>
                )
              ) : wisp.action === "delete" ? (
                <>
                  {wispName} wants to permanently delete {wisp.name}, including its conversation history and settings.
                  This action cannot be undone.
                </>
              ) : wisp.action === "update" ? (
                <>{wisp.name} follows these changes from its next message. You can edit it again in its settings.</>
              ) : (
                <>The new Wisp gets its own conversation. You can edit or delete it in its settings.</>
              )
            ) : consult ? (
              <>
                {wispName} wants to send this request to {request.scope.display}, which runs with its own permissions
                and workspace.
              </>
            ) : trigger && !trigger.interval ? (
              <>
                {wispName} will run in the background for each delivery the webhook receives, using only these tools.
                Create its secret, pause it or delete it in Settings → Automations.
              </>
            ) : trigger ? (
              <>
                {wispName} will check this plugin deterministically without calling a model until a new event arrives,
                then run in the background using only these tools. You can pause or delete it in Settings → Automations.
              </>
            ) : job ? (
              request.toolName === "cancel_job" ? (
                <>
                  {wispName} wants to permanently delete this scheduled job and its run history. This action cannot be
                  undone.
                </>
              ) : (
                <>
                  {wispName} will run this job in the background with no one present, using only these tools, and send
                  you its results here. You can pause or delete it in Settings → Jobs.
                </>
              )
            ) : memory ? (
              <>
                Memory is part of every request
                {request.scope.display.startsWith("About you") ? ", and every Wisp sees what is about you" : ""}. You
                can edit or remove entries in Wisp settings → Memory.
              </>
            ) : skill ? (
              <>
                {wispName} wants to save the skill {request.scope.display}. Once saved, it guides this Wisp's future
                replies; you can delete it in Wisp settings.
              </>
            ) : (
              <>
                {wispName} requested {request.toolLabel ?? toolDisplayLabel(request.toolName)} for{" "}
                {request.scope.display}.{" "}
                {integration
                  ? "This action can change data in the connected service."
                  : request.category === "browser_submit"
                    ? "This can send what the Wisp typed, or act on your behalf, on that site."
                    : fileCategory
                      ? "No file content is shown here."
                      : ""}
              </>
            )}
          </small>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap justify-end gap-1.5">
        {fileCategory ? (
          <Button type="button" size="sm" variant="ghost" onClick={() => onResolve("block")}>
            Always block
          </Button>
        ) : null}
        <Button type="button" size="sm" variant="secondary" onClick={() => onResolve("deny")}>
          Deny
        </Button>
        {fileCategory ? (
          <Button type="button" size="sm" variant="secondary" onClick={() => onResolve("allow_always")}>
            {ALWAYS_ALLOW_LABELS[fileCategory]}
          </Button>
        ) : null}
        {alwaysAllowTool ? (
          <Button type="button" size="sm" variant="secondary" onClick={() => onResolve("allow_always")}>
            Always allow this tool
          </Button>
        ) : null}
        {alwaysAllowIntegration ? (
          <Button type="button" size="sm" variant="secondary" onClick={() => onResolve("allow_integration")}>
            Always allow all of {request.scope.display}
          </Button>
        ) : null}
        {alwaysAllowSite ? (
          <Button type="button" size="sm" variant="secondary" onClick={() => onResolve("allow_always")}>
            Always allow on {request.scope.display}
          </Button>
        ) : null}
        {credential ? (
          <Button type="submit" size="sm" form={credentialFormId} disabled={!credentialComplete}>
            Sign in
          </Button>
        ) : wisp?.action === "delete" ? (
          <Button type="button" size="sm" variant="destructive" onClick={() => onResolve("allow_once")}>
            Confirm deletion
          </Button>
        ) : (
          <Button type="button" size="sm" onClick={() => onResolve("allow_once")}>
            {wisp ? (wisp.action === "create" ? "Create" : "Apply changes") : "Allow once"}
          </Button>
        )}
      </div>
      {fileCategory ? (
        <p className="m-0 mt-2 text-right text-xs text-faint">
          Always allow and Always block apply to {wispName} only. Change them in Wisp settings → Access.
        </p>
      ) : null}
      {alwaysAllowSite ? (
        <p className="m-0 mt-2 text-right text-xs text-faint">
          Applies to {wispName} only, for forms on this site. Purchases and sign-ins still stop for you. Remove it in
          Wisp settings → Access.
        </p>
      ) : null}
      {alwaysAllowTool || alwaysAllowIntegration ? (
        <p className="m-0 mt-2 text-right text-xs text-faint">
          Always allow applies to {wispName} only
          {request.category === "integration_call" ? "; a single tool asks again if it changes" : ""}. Remove it in Wisp
          settings → Access.
        </p>
      ) : null}
    </section>
  );
}

/** Resolves to false when the answer did not reach the backend, as on a dropped connection. */
type ApprovalAnswer = void | Promise<boolean>;

interface AllowAllApprovalsProps {
  requests: ReadonlyArray<ToolApprovalRequest>;
  onAllow: (request: ToolApprovalRequest) => ApprovalAnswer;
}

function approvalKind(request: ToolApprovalRequest): readonly [one: string, many: string] {
  switch (request.category) {
    case "create_file":
    case "modify_file":
      return ["file change", "file changes"];
    case "host_command":
    case "container_command":
    case "shell":
      return ["command", "commands"];
    case "browser":
    case "browser_submit":
    case "browser_credential":
      return ["browser action", "browser actions"];
    case "external_write":
    case "integration_call":
      return ["integration call", "integration calls"];
    default:
      return ["request", "requests"];
  }
}

/** What a group of approvals would let through, in a few words: "2 commands, 1 file change". */
function approvalKinds(requests: ReadonlyArray<ToolApprovalRequest>): string {
  const counts = new Map<string, { count: number; many: string }>();
  for (const request of requests) {
    const [one, many] = approvalKind(request);
    counts.set(one, { count: (counts.get(one)?.count ?? 0) + 1, many });
  }
  return [...counts].map(([one, { count, many }]) => `${count} ${count === 1 ? one : many}`).join(", ");
}

/**
 * Allows once, in one tap, every waiting approval a tap may answer, and says what kinds they are.
 * Skills and jobs still need their own review, so they are left to their cards.
 */
function AllowAllApprovals({ requests, onAllow }: AllowAllApprovalsProps) {
  // The ones already answered from here, until they leave the list.
  const [sent, setSent] = useState<ReadonlySet<string>>(() => new Set());
  const allowable = requests.filter((request) => !needsReview(request) && !sent.has(request.approvalId));
  if (allowable.length < 2) return null;
  const reviews = requests.filter(needsReview).length;
  const allowAll = () => {
    setSent((current) => new Set([...current, ...allowable.map(({ approvalId }) => approvalId)]));
    for (const request of allowable) {
      // An answer that did not arrive is offered again rather than lost with the bar.
      void Promise.resolve(onAllow(request)).then((answered) => {
        if (answered !== false) return;
        setSent((current) => new Set([...current].filter((approvalId) => approvalId !== request.approvalId)));
      });
    }
  };
  return (
    <div className="allow-all-approvals flex items-center gap-3 rounded-xl border border-warning-solid/25 bg-warning-solid/[0.06] py-2 pr-2 pl-3">
      <span className="min-w-0 flex-1 text-sm">
        {`${allowable.length} approvals waiting`}
        <span className="block text-xs text-dim">
          {approvalKinds(allowable)}
          {reviews ? ` · ${reviews} ${reviews === 1 ? "needs" : "need"} a review` : ""}
        </span>
      </span>
      <Button type="button" size="sm" onClick={allowAll}>
        {`Allow all ${allowable.length} once`}
      </Button>
    </div>
  );
}

export { AllowAllApprovals, ToolApprovalCard, approvalAsk, needsReview, remainingLabel };
export type { ApprovalAnswer, ToolApprovalCardProps };
