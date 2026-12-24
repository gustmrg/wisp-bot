/**
 * "browser" is the Wisp's browser reading and moving around the web (including
 * clicking ordinary buttons); it is allowed by default. "browser_submit" is a
 * browser action that sends data on the user's behalf: submitting a non-GET
 * form. It asks, unless autonomous mode covers it.
 * "browser_purchase" is buying, or acting on a checkout page; it is always
 * blocked, autonomous mode included, so the person finishes every purchase.
 * "browser_credential" asks the person to type sign-in values on a card, which
 * the browser types into the page, so the model never sees them. It always
 * asks: autonomous mode and a job's approved tools never answer it.
 *
 * "integration_call" is the generic category for dynamically discovered MCP
 * tools. Server-supplied annotations are untrusted, so these calls never map to
 * "read" or "write". They ask unless the user always allowed that exact tool or
 * server for that Wisp, or enabled autonomous mode.
 *
 * "save_skill" creates or updates one of the Wisp's own skills. It asks unless
 * autonomous mode is enabled for that Wisp.
 *
 * "save_memory" adds, changes or removes entries in the Wisp's memory, or in
 * the person's, which every Wisp sees. It asks unless autonomous mode
 * is enabled for that Wisp (for this Wisp's own memory only), or the Wisp
 * saves memory without asking (for new entries in this Wisp's own memory only);
 * shared user memory ("About you"), patches, and removals still ask.
 *
 * "schedule_job" creates a job, or changes what one does. It always
 * asks: approving the card authorizes the job's tools for its runs.
 *
 * "manage_trigger" creates a plugin polling trigger, or changes what one
 * watches or does. It always asks: approving the card authorizes the
 * trigger's tools for its unattended event runs.
 *
 * "manage_wisp" creates, changes or deletes another Wisp or circle.
 * It always asks: a soul becomes another agent's standing
 * instructions, and deleting a Wisp removes its conversation.
 *
 * "consult_wisp" sends a consultation request to another Wisp via ask_wisp.
 * It always asks and never accepts lasting decisions, preventing silent
 * lateral privilege escalation to another Wisp's capabilities.
 */
export type ToolActionCategory =
  | "read"
  | "search"
  | "create_file"
  | "modify_file"
  | "external_write"
  | "integration_call"
  | "save_skill"
  | "save_memory"
  | "schedule_job"
  | "manage_trigger"
  | "manage_wisp"
  | "consult_wisp"
  | "host_command"
  | "container_command"
  | "browser"
  | "browser_submit"
  | "browser_purchase"
  | "browser_credential"
  | "shell";
export type ToolPolicyBehavior = "allow" | "ask" | "block";

export interface ToolPolicyRule {
  id: string;
  action: string;
  behavior: ToolPolicyBehavior;
  scope?: "workspace" | "integration";
}

export interface ToolPolicySettings {
  autoReview: boolean;
  rules: ReadonlyArray<ToolPolicyRule>;
}

export type WorkspaceFileCategory = "create_file" | "modify_file";

const WORKSPACE_FILE_CATEGORIES: ReadonlyArray<WorkspaceFileCategory> = ["create_file", "modify_file"];

export function isWorkspaceFileCategory(value: string): value is WorkspaceFileCategory {
  return (WORKSPACE_FILE_CATEGORIES as ReadonlyArray<string>).includes(value);
}

export function normalizeRuleAction(value: string): string {
  return value
    .trim()
    .toLocaleLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "_")
    .replaceAll(/^_+|_+$/g, "");
}

export function ruleMatchesCategory(action: string, category: ToolActionCategory | string): boolean {
  const normalized = normalizeRuleAction(action);
  if (normalized === category) return true;
  if (category === "create_file") {
    return ["create", "create_files", "write", "write_files", "file_changes", "all_file_changes"].includes(normalized);
  }
  if (category === "modify_file") {
    return ["edit", "edit_files", "modify", "modify_files", "file_changes", "all_file_changes"].includes(normalized);
  }
  return false;
}

/** Effective workspace rule for a file category: block wins over ask, ask over allow; no rule means allow. */
export function workspaceFileBehavior(
  rules: ReadonlyArray<ToolPolicyRule>,
  category: WorkspaceFileCategory,
): ToolPolicyBehavior {
  const matches = rules
    .filter((rule) => (rule.scope ?? "workspace") === "workspace" && ruleMatchesCategory(rule.action, category))
    .map(({ behavior }) => behavior);
  if (matches.includes("block")) return "block";
  if (matches.includes("ask")) return "ask";
  if (matches.includes("allow")) return "allow";
  return "allow";
}

/**
 * Rewrites the workspace rules for one file category as a single explicit rule.
 * "Allow" is the default when no rule matches, so it needs no rule of its own.
 * The other category keeps its effective behavior, including one that came
 * from a shared rule such as "all file changes".
 */
export function withWorkspaceFileBehavior<Rule extends ToolPolicyRule>(
  rules: ReadonlyArray<Rule>,
  category: WorkspaceFileCategory,
  behavior: ToolPolicyBehavior,
  createId: () => string,
): Array<Rule | ToolPolicyRule> {
  const untouched = rules.filter(
    (rule) =>
      (rule.scope ?? "workspace") !== "workspace" ||
      !WORKSPACE_FILE_CATEGORIES.some((value) => ruleMatchesCategory(rule.action, value)),
  );
  const rewritten: ToolPolicyRule[] = [];
  for (const value of WORKSPACE_FILE_CATEGORIES) {
    const next = value === category ? behavior : workspaceFileBehavior(rules, value);
    if (next !== "allow") rewritten.push({ id: createId(), action: value, behavior: next, scope: "workspace" });
  }
  return [...untouched, ...rewritten];
}

/**
 * A Wisp's own permissions, kept in its config folder.
 */
export interface WispToolPolicy {
  /** File changes in the Wisp's workspace; a category left out defaults to allow. */
  files: Partial<Record<WorkspaceFileCategory, ToolPolicyBehavior>>;
  /**
   * Autonomous mode ("Allow everything"): every action in
   * ALLOW_EVERYTHING_CATEGORIES runs without asking (except calls that send
   * workspace files, modify shared user memory, or edit skills used by active
   * jobs). Scheduled jobs, Wisp/circle management, consultations, and commands
   * outside a container are never covered.
   */
  allowEverything: boolean;
  /** New entries in this Wisp's own memory skip the approval card; shared user memory, patches, and removals still ask. */
  memoryWithoutAsking: boolean;
  /**
   * Hosts where browser forms are sent without asking, each added from an
   * approval card's "Always allow on" choice; sorted, exact hosts only.
   */
  browserSubmitSites: ReadonlyArray<string>;
}

/** Most hosts a Wisp keeps for browser forms; past it, the card stops offering "Always allow on". */
export const MAX_BROWSER_SUBMIT_SITES = 100;

/** A host as a URL gives it: lowercase name and an optional port, nothing else. */
export function isBrowserSiteHost(value: string): boolean {
  return (
    value.length <= 253 && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/.test(value)
  );
}

/** What autonomous mode ("Allow everything") allows without asking. */
export const ALLOW_EVERYTHING_CATEGORIES: ReadonlyArray<ToolActionCategory> = [
  "create_file",
  "modify_file",
  "external_write",
  "integration_call",
  "browser_submit",
  "save_memory",
  "save_skill",
];

export interface WispToolPolicyView extends WispToolPolicy {
  conversationId: string;
  /** Default behavior a file category follows when the Wisp sets none. */
  defaults: Record<WorkspaceFileCategory, ToolPolicyBehavior>;
}

/**
 * Sites are added only from an approval card, so saving names the ones to
 * forget: a site allowed while the settings were open stays.
 */
export interface SaveWispToolPolicyRequest extends Omit<WispToolPolicy, "browserSubmitSites"> {
  conversationId: string;
  forgetBrowserSubmitSites?: ReadonlyArray<string>;
}

export const CREDENTIAL_FIELD_KINDS = ["username", "password", "code"] as const;
export type CredentialFieldKind = (typeof CREDENTIAL_FIELD_KINDS)[number];
/** Values typed on a sign-in card, by field; they go to the browser and nowhere else. */
export type CredentialValues = Partial<Record<CredentialFieldKind, string>>;
export const MAX_CREDENTIAL_LENGTH = 1_000;

export interface ToolApprovalRequest {
  taskTitle?: string;
  approvalId: string;
  conversationId: string;
  /** The Wisp asking, set in a circle; in a Wisp's own conversation it is the conversation's Wisp. */
  wispId?: string;
  toolCallId: string;
  toolName: string;
  /** The tool's name in words, for a tool the client's catalog cannot name, such as an MCP server's. */
  toolLabel?: string;
  category: ToolActionCategory;
  scope: {
    kind:
      | "workspace_path"
      | "integration"
      | "skill"
      | "memory"
      | "host"
      | "container"
      | "browser"
      | "job"
      | "trigger"
      | "wisp";
    display: string;
  };
  summary: string;
  /** What a job will do, shown for job approvals. */
  job?: JobApprovalDetails;
  /** What a trigger will watch and do, shown for trigger approvals. */
  trigger?: TriggerApprovalDetails;
  /** The Wisp to create, change or delete, shown for Wisp approvals. */
  wisp?: WispApprovalDetails;
  /** Exact content to review, shown for skill and memory changes; bounded and stripped of control characters. */
  preview?: string;
  /** The fields a sign-in card asks for, in order; only for browser_credential. */
  credential?: { fields: ReadonlyArray<CredentialFieldKind> };
  /** The integration can remember this tool for this Wisp, so the card offers "Always allow". */
  alwaysAllowTool?: boolean;
  /** The integration can let this Wisp use all of it without asking, so the card offers that too. */
  alwaysAllowIntegration?: boolean;
  /** A browser form on a known site, so the card offers "Always allow on" it for this Wisp. */
  alwaysAllowSite?: boolean;
  expiresAt: string;
}

/** A job as its approval card shows it: everything it may do while no one is present. */
export interface JobApprovalDetails {
  title: string;
  /** The schedule in words. */
  schedule: string;
  /** When it would run first (ISO 8601), absent when its schedule has ended. */
  nextRunAt?: string;
  instructions: string;
  skills: ReadonlyArray<string>;
  /** Tool names; the card shows their labels. */
  tools: ReadonlyArray<string>;
}

/** An event trigger as its approval card shows it: what it watches and what runs may use. */
export interface TriggerApprovalDetails {
  title: string;
  /** Human-readable plugin name, e.g. "Linear". */
  pluginName: string;
  /** Human-readable trigger name, e.g. "Issue updated". */
  triggerLabel: string;
  /** Human-readable, secret-free summary of the trigger filter/configuration. */
  configSummary: string;
  /** Polling interval in words, e.g. "Every 5 minutes"; absent for a webhook, which never checks. */
  interval?: string;
  instructions: string;
  skills: ReadonlyArray<string>;
  /** Tool names; the card shows their labels. */
  tools: ReadonlyArray<string>;
}

/** A Wisp or circle as its approval card shows it. */
export interface WispApprovalDetails {
  /** Absent means "wisp", matching servers before circle management tools. */
  target?: "wisp" | "circle";
  action: "create" | "update" | "delete";
  /** The Wisp's or circle's name; for an update, its name before the change. */
  name: string;
  /** Fields set by a create or changed by an update; a delete has none. */
  changes?: {
    name?: string;
    role?: string;
    soul?: string;
    color?: string;
    body?: string;
    /** Whether memory is on or off. */
    memory?: "on" | "off";
    /** Human-readable model summary, or "App default". */
    model?: string;
    /** Human-readable fallback model summary, "App default", or "None". */
    fallback?: string;
    /** Circle description. */
    description?: string;
    /** Circle member names in order (lead first). */
    members?: ReadonlyArray<string>;
    /** Circle lead name. */
    lead?: string;
    /** Circle responder mode: "lead" or "auto". */
    responder?: "lead" | "auto";
  };
}

/**
 * "allow_always" lets this Wisp make that kind of workspace file change
 * without asking, always allows one integration tool for this Wisp when the
 * request offers it (alwaysAllowTool), or sends browser forms on one site
 * without asking (alwaysAllowSite). "allow_integration" lets this Wisp use
 * the whole integration without asking (alwaysAllowIntegration). "block"
 * blocks file changes of that kind for this Wisp, and integration calls for
 * every Wisp.
 */
export type ToolApprovalDecision = "allow_once" | "allow_always" | "allow_integration" | "deny" | "block";

export interface ResolveToolApprovalRequest {
  approvalId: string;
  conversationId: string;
  toolCallId: string;
  decision: ToolApprovalDecision;
  /** A sign-in card's values, with allow_once; every field it asked for and no other. */
  values?: CredentialValues;
}

/** How a client answers a card: a decision, or a sign-in card's values. */
export type ToolApprovalAnswer = ToolApprovalDecision | { decision: "allow_once"; values: CredentialValues };

export function toResolveToolApprovalRequest(
  request: Pick<ToolApprovalRequest, "approvalId" | "conversationId" | "toolCallId">,
  answer: ToolApprovalAnswer,
): ResolveToolApprovalRequest {
  const { approvalId, conversationId, toolCallId } = request;
  return typeof answer === "string"
    ? { approvalId, conversationId, toolCallId, decision: answer }
    : { approvalId, conversationId, toolCallId, decision: answer.decision, values: answer.values };
}
