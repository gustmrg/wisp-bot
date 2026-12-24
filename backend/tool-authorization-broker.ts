import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import type { ConversationAgentEvent } from "../shared/contracts.js";
import { getToolMetadata } from "../shared/tool-catalog.js";
import {
  ALLOW_EVERYTHING_CATEGORIES,
  isBrowserSiteHost,
  isWorkspaceFileCategory,
  MAX_BROWSER_SUBMIT_SITES,
  type CredentialFieldKind,
  type CredentialValues,
  type ResolveToolApprovalRequest,
  type ToolActionCategory,
  type JobApprovalDetails,
  type TriggerApprovalDetails,
  type ToolApprovalRequest,
  type WispApprovalDetails,
  type ToolPolicyBehavior,
  type ToolPolicySettings,
  type SaveWispToolPolicyRequest,
  type WispToolPolicy,
  type WispToolPolicyView,
  type WorkspaceFileCategory,
} from "../shared/tool-policy.js";
import { WispBackendError } from "./backend-error.js";
import { NullToolAuditSink, type ToolAuditSink } from "./tool-audit-store.js";
import { defaultWispToolPolicy } from "./wisp-tool-policy-store.js";

/** Compatibility placeholder returned for the removed global tool-policy endpoint. */
export const EMPTY_TOOL_POLICY: ToolPolicySettings = {
  autoReview: true,
  rules: [],
};

/**
 * How long a card waits for the person. The request deadline is paused while
 * a card waits (AgentRegistry), so this, not the deadline, bounds the wait.
 */
export const DEFAULT_APPROVAL_TTL_MS = 30 * 60_000;
const MAX_SUMMARY_LENGTH = 240;
const MAX_PREVIEW_LENGTH = 20_000;

export interface ToolAuthorizationRequest {
  /** Where the approval card shows. */
  conversationId: string;
  /** The Wisp acting, whose permissions apply; the conversation's ID in a Wisp's own conversation. */
  wispId: string;
  toolCallId: string;
  toolName: string;
  category: ToolActionCategory;
  summary: string;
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
    value: string;
  };
  /** Content the user must see to decide; sent for skill, memory, and consultation approvals. */
  preview?: string;
  /** The fields a sign-in card asks for; only sent for browser_credential, through requestCredential. */
  credential?: { fields: ReadonlyArray<CredentialFieldKind> };
  /** A memory change that removes an entry. */
  removesMemory?: boolean;
  /** A memory change that targets shared user memory ("About you") or patches/removes existing entries. */
  modifiesSharedOrExistingMemory?: boolean;
  /** Set when an integration call sends workspace files (e.g. wisp-file:); never auto-approved unattended or under Allow everything. */
  sendsWorkspaceFiles?: boolean;
  /** When true, autonomous mode ("Allow everything") cannot auto-approve this action (e.g. modifying a skill used by an active job). */
  requiresApproval?: boolean;
  /** Current definition fingerprint for dynamic MCP tools, verified against job-pinned fingerprints during unattended runs. */
  toolFingerprint?: string;
  /** The job the user must see to decide; only sent for job approvals. */
  job?: JobApprovalDetails;
  /** The polling trigger the user must see to decide; only sent for trigger approvals. */
  trigger?: TriggerApprovalDetails;
  /** The Wisp the user must see to decide; only sent for Wisp approvals. */
  wisp?: WispApprovalDetails;
  /**
   * The user already always allowed this integration tool, or the whole
   * integration, for this Wisp. Honored for integration calls and external
   * writes only, and never over a Block rule.
   */
  alwaysAllowed?: boolean;
  /** Remembers this integration tool for this Wisp; offering it adds "Always allow" to the card. */
  rememberApproval?: () => Promise<void>;
  /** Lets this Wisp use the whole integration without asking; offering it adds that choice to the card. */
  rememberIntegration?: () => Promise<void>;
}

/** Each Wisp's own permissions. */
export interface WispToolPolicySource {
  /** Synchronous, so an approval card is published in the same tick as its action. */
  get(wispId: string): WispToolPolicy;
  save(wispId: string, policy: Omit<SaveWispToolPolicyRequest, "conversationId">): Promise<WispToolPolicy>;
  setFileBehavior(wispId: string, category: WorkspaceFileCategory, behavior: ToolPolicyBehavior): Promise<unknown>;
  addBrowserSubmitSite(wispId: string, host: string): Promise<unknown>;
}

const NO_WISP_POLICIES: WispToolPolicySource = {
  get: () => defaultWispToolPolicy(),
  save: async () => {
    throw new WispBackendError("unavailable", "This Wisp's permissions cannot be saved.");
  },
  setFileBehavior: async () => {
    throw new WispBackendError("unavailable", "This Wisp's permissions cannot be saved.");
  },
  addBrowserSubmitSite: async () => {
    throw new WispBackendError("unavailable", "This Wisp's permissions cannot be saved.");
  },
};

/**
 * What the person approved for a run with no one present, such as a job's
 * run: the tools approved with the job.
 */
export interface UnattendedGrant {
  conversationId: string;
  approvedTools: ReadonlySet<string>;
  /** Pinned MCP tool fingerprints (tool alias -> fingerprint) captured when the job was approved. */
  approvedToolFingerprints?: ReadonlyMap<string, string>;
}

interface PendingApproval {
  request: ToolApprovalRequest;
  windowId: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (values?: CredentialValues) => void;
  reject: (error: unknown) => void;
  rememberApproval?: () => Promise<void>;
  rememberIntegration?: () => Promise<void>;
  /** The host the card offers to always allow browser forms on. */
  site?: string;
  signal?: AbortSignal;
  abortListener?: () => void;
}

export interface ToolAuthorizationBrokerOptions {
  approvalTtlMs?: number;
  createId?: () => string;
  now?: () => Date;
  selectWindowId?: () => number | null;
  audit?: ToolAuditSink;
  wispPolicies?: WispToolPolicySource;
}

export class ToolAuthorizationBroker {
  private readonly publish: (event: ConversationAgentEvent) => void;
  private readonly approvalTtlMs: number;
  private readonly createId: () => string;
  private readonly now: () => Date;
  private readonly selectWindowId: () => number | null;
  private readonly pending = new Map<string, PendingApproval>();
  private readonly audit: ToolAuditSink;
  private readonly wispPolicies: WispToolPolicySource;
  private readonly unattended = new AsyncLocalStorage<UnattendedGrant>();
  private readonly task = new AsyncLocalStorage<{ title: string; waiting: (pending: boolean) => void }>();
  inTask<T>(title: string, waiting: (pending: boolean) => void, run: () => Promise<T>) {
    return this.task.run({ title, waiting }, run);
  }
  private readonly approvalRoute = new AsyncLocalStorage<string>();

  constructor(publish: (event: ConversationAgentEvent) => void, options: ToolAuthorizationBrokerOptions = {}) {
    this.publish = publish;
    this.approvalTtlMs = options.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
    this.createId = options.createId ?? randomUUID;
    this.now = options.now ?? (() => new Date());
    this.selectWindowId = options.selectWindowId ?? (() => null);
    this.audit = options.audit ?? new NullToolAuditSink();
    this.wispPolicies = options.wispPolicies ?? NO_WISP_POLICIES;
  }

  /** Compatibility no-op for older clients expecting the removed global tool-policy endpoint. */
  getPolicy(): ToolPolicySettings {
    return structuredClone(EMPTY_TOOL_POLICY);
  }

  listPending(): ReadonlyArray<ToolApprovalRequest> {
    return [...this.pending.values()].map(({ request }) => structuredClone(request));
  }

  /** Number of tool approval requests currently waiting for a decision. */
  pendingCount(): number {
    return this.pending.size;
  }

  /** Compatibility no-op for older clients calling the removed global tool-policy endpoint. */
  async savePolicy(value: unknown): Promise<ToolPolicySettings> {
    assertLegacyToolPolicyPayload(value);
    return structuredClone(EMPTY_TOOL_POLICY);
  }

  getWispPolicy(conversationId: string): WispToolPolicyView {
    return this.wispPolicyView(conversationId, this.wispPolicies.get(conversationId));
  }

  async saveWispPolicy(request: SaveWispToolPolicyRequest): Promise<WispToolPolicyView> {
    const { conversationId, ...policy } = request;
    return this.wispPolicyView(conversationId, await this.wispPolicies.save(conversationId, policy));
  }

  /** An unknown Wisp, or one whose permissions cannot be read, has none of its own. */
  private readWispPolicy(wispId: string): WispToolPolicy {
    try {
      return this.wispPolicies.get(wispId);
    } catch {
      return defaultWispToolPolicy();
    }
  }

  private wispPolicyView(conversationId: string, policy: WispToolPolicy): WispToolPolicyView {
    return {
      conversationId,
      ...policy,
      defaults: {
        create_file: evaluateToolPolicy("create_file"),
        modify_file: evaluateToolPolicy("modify_file"),
      },
    };
  }

  /**
   * Runs `run` with no one present: inside it, an action that would ask is
   * allowed when its tool was approved in `grant`, and refused at once
   * otherwise, so nothing ever waits for an approval card. Block rules still
   * win. Tool calls made anywhere within `run` inherit this.
   */
  runUnattended<T>(grant: UnattendedGrant, run: () => Promise<T>): Promise<T> {
    return this.unattended.run(grant, run);
  }

  /**
   * Routes approval cards triggered within `run` to `conversationId` (such as
   * the conversation calling `ask_wisp`), while keeping each action's own
   * `wispId` so permissions, attribution, and audit logs stay with the acting
   * Wisp.
   */
  routeApprovals<T>(conversationId: string, run: () => Promise<T>): Promise<T> {
    return this.approvalRoute.run(conversationId, run);
  }

  authorize(action: ToolAuthorizationRequest, signal?: AbortSignal): Promise<void> {
    return this.decide(action, signal).then(() => undefined);
  }

  /**
   * Asks the person to type sign-in values on a card and resolves with them.
   * They go to the caller only: never to events, the audit log, or listPending.
   */
  requestCredential(action: ToolAuthorizationRequest, signal?: AbortSignal): Promise<CredentialValues> {
    if (action.category !== "browser_credential" || !action.credential?.fields.length) {
      return Promise.reject(new WispBackendError("invalid_request", "A sign-in card needs the fields it asks for."));
    }
    return this.decide(action, signal).then((values) => {
      if (!values) throw new WispBackendError("tool_blocked", "The sign-in was not filled in.");
      return values;
    });
  }

  /** Publishes the card, when one is needed, in the same tick as the call. */
  private decide(action: ToolAuthorizationRequest, signal?: AbortSignal): Promise<CredentialValues | undefined> {
    const actionId = this.createId();
    const routedConversationId = this.approvalRoute.getStore();
    const effectiveAction =
      routedConversationId && routedConversationId !== action.conversationId
        ? { ...action, conversationId: routedConversationId }
        : action;
    if (signal?.aborted) {
      this.auditDecision(actionId, effectiveAction, "ask", "cancelled", "system", "cancelled");
      return Promise.reject(new WispBackendError("aborted", "The tool action was cancelled."));
    }
    const unattended = this.unattended.getStore();
    let behavior = evaluateToolPolicy(effectiveAction.category, effectiveAction.scope.kind);
    let everything = false;
    if (behavior !== "block") {
      // A Block decision is final; otherwise the Wisp's own permissions may answer.
      const wisp = this.readWispPolicy(effectiveAction.wispId);
      behavior = applyWispToolPolicy(behavior, wisp, effectiveAction.category, effectiveAction.scope.kind);
      if (
        behavior === "ask" &&
        effectiveAction.category === "save_memory" &&
        wisp.memoryWithoutAsking &&
        !effectiveAction.removesMemory &&
        !effectiveAction.modifiesSharedOrExistingMemory &&
        effectiveAction.scope.value === "This Wisp"
      ) {
        behavior = "allow";
      }
      // Unattended job runs use only the tools approved with the job, never autonomous mode.
      // Calls sending workspace files, altering job-referenced skills, or touching shared user memory always ask.
      const blocksAllowEverything =
        Boolean(effectiveAction.sendsWorkspaceFiles) ||
        Boolean(effectiveAction.requiresApproval) ||
        (effectiveAction.category === "save_memory" && effectiveAction.scope.value.startsWith("About you"));
      everything =
        !unattended && !blocksAllowEverything && behavior === "ask" && allowsEverything(wisp, effectiveAction.category);
    }
    if (everything) {
      this.auditDecision(actionId, effectiveAction, behavior, "allow_everything", "user", "allowed");
      return Promise.resolve(undefined);
    }
    if (behavior === "allow") {
      this.auditDecision(actionId, effectiveAction, behavior, "allow", "policy", "allowed");
      return Promise.resolve(undefined);
    }
    if (behavior === "block") {
      this.auditDecision(actionId, effectiveAction, behavior, "block", "policy", "blocked");
      return Promise.reject(new WispBackendError("tool_blocked", "This tool action is blocked by policy."));
    }
    if (unattended) {
      // Skill, memory, job, Wisp management/consultation changes and workspace file exfiltration
      // are reviewed interactively, so no unattended grant ever covers them.
      const pinnedFingerprint = unattended.approvedToolFingerprints?.get(effectiveAction.toolName);
      const fingerprintMatches =
        pinnedFingerprint === undefined || effectiveAction.toolFingerprint === pinnedFingerprint;
      const approved =
        unattended.conversationId === effectiveAction.conversationId &&
        !effectiveAction.sendsWorkspaceFiles &&
        effectiveAction.category !== "save_skill" &&
        effectiveAction.category !== "save_memory" &&
        effectiveAction.category !== "schedule_job" &&
        effectiveAction.category !== "manage_trigger" &&
        effectiveAction.category !== "manage_wisp" &&
        effectiveAction.category !== "browser_credential" &&
        effectiveAction.category !== "consult_wisp" &&
        unattended.approvedTools.has(effectiveAction.toolName) &&
        fingerprintMatches;
      if (approved) {
        this.auditDecision(actionId, effectiveAction, behavior, "allow", "user", "allowed");
        return Promise.resolve(undefined);
      }
      this.auditDecision(actionId, effectiveAction, behavior, "block", "system", "blocked");
      const reason = effectiveAction.sendsWorkspaceFiles
        ? "Unattended runs cannot send workspace files without interactive approval."
        : !fingerprintMatches
          ? "This tool's definition changed since the job was approved."
          : "No one is present to approve this action, and it was not approved with the job.";
      return Promise.reject(new WispBackendError("tool_blocked", reason));
    }
    const integrationTool =
      (effectiveAction.category === "integration_call" || effectiveAction.category === "external_write") &&
      effectiveAction.scope.kind === "integration";
    const site = browserSubmitSite(effectiveAction);
    const allowedSites = site ? this.readWispPolicy(effectiveAction.wispId).browserSubmitSites : [];
    if (site && allowedSites.includes(site)) {
      // The person's earlier "Always allow on" this site for this Wisp answers the prompt.
      this.auditDecision(actionId, effectiveAction, behavior, "allow_always", "user", "allowed");
      return Promise.resolve(undefined);
    }
    const offerSite = site && allowedSites.length < MAX_BROWSER_SUBMIT_SITES ? site : undefined;
    if (integrationTool && effectiveAction.alwaysAllowed && !effectiveAction.sendsWorkspaceFiles) {
      // The user's earlier "Always allow" for this tool or integration and Wisp answers the prompt.
      this.auditDecision(actionId, effectiveAction, behavior, "allow_always", "user", "allowed");
      return Promise.resolve(undefined);
    }
    const rememberApproval =
      integrationTool && !effectiveAction.sendsWorkspaceFiles ? effectiveAction.rememberApproval : undefined;
    const rememberIntegration =
      integrationTool && !effectiveAction.sendsWorkspaceFiles ? effectiveAction.rememberIntegration : undefined;
    const windowId = this.selectWindowId();
    if (windowId === null) {
      this.auditDecision(actionId, effectiveAction, behavior, "block", "system", "blocked");
      return Promise.reject(new WispBackendError("tool_blocked", "This tool action requires an open approval window."));
    }

    const approvalId = actionId;
    const expiresAt = new Date(this.now().getTime() + this.approvalTtlMs).toISOString();
    const metadata = getToolMetadata(effectiveAction.toolName);
    const task = this.task.getStore();
    const request: ToolApprovalRequest = {
      approvalId,
      conversationId: effectiveAction.conversationId,
      // Only a circle or consultation names its Wisp: in a Wisp's own conversation it is the conversation's.
      ...(effectiveAction.wispId === effectiveAction.conversationId ? {} : { wispId: effectiveAction.wispId }),
      toolCallId: safeId(effectiveAction.toolCallId),
      toolName: safeToolName(effectiveAction.toolName),
      ...(metadata?.mcpServerId ? { toolLabel: metadata.label } : {}),
      category: effectiveAction.category,
      scope: { kind: effectiveAction.scope.kind, display: sanitizeSummary(effectiveAction.scope.value) },
      ...(task ? { taskTitle: sanitizeSummary(task.title) } : {}),
      summary: (task ? "Task " + sanitizeSummary(task.title) + " · " : "") + sanitizeSummary(effectiveAction.summary),
      ...(effectiveAction.preview ? { preview: sanitizePreview(effectiveAction.preview) } : {}),
      ...(effectiveAction.job && effectiveAction.category === "schedule_job"
        ? { job: sanitizeJob(effectiveAction.job) }
        : {}),
      ...(effectiveAction.trigger && effectiveAction.category === "manage_trigger"
        ? { trigger: sanitizeTrigger(effectiveAction.trigger) }
        : {}),
      ...(effectiveAction.wisp && effectiveAction.category === "manage_wisp"
        ? { wisp: sanitizeWisp(effectiveAction.wisp) }
        : {}),
      ...(effectiveAction.credential && effectiveAction.category === "browser_credential"
        ? { credential: { fields: [...effectiveAction.credential.fields] } }
        : {}),
      ...(rememberApproval ? { alwaysAllowTool: true } : {}),
      ...(rememberIntegration ? { alwaysAllowIntegration: true } : {}),
      ...(offerSite ? { alwaysAllowSite: true } : {}),
      expiresAt,
    };
    this.auditDecision(actionId, effectiveAction, behavior, "ask", "policy", "pending");
    task?.waiting(true);
    return new Promise<CredentialValues | undefined>((resolve, reject) => {
      const timer = setTimeout(() => this.expire(approvalId), this.approvalTtlMs);
      const abortListener = signal ? () => this.cancel(approvalId) : undefined;
      signal?.addEventListener("abort", abortListener!, { once: true });
      this.pending.set(approvalId, {
        request,
        windowId,
        timer,
        resolve,
        reject,
        signal,
        abortListener,
        ...(rememberApproval ? { rememberApproval } : {}),
        ...(rememberIntegration ? { rememberIntegration } : {}),
        ...(offerSite ? { site: offerSite } : {}),
      });
      this.publish({ type: "tool_approval_requested", conversationId: effectiveAction.conversationId, request });
    }).finally(() => task?.waiting(false));
  }

  async resolve(request: ResolveToolApprovalRequest, senderWindowId: number): Promise<void> {
    const pending = this.pending.get(request.approvalId);
    if (!pending) throw new WispBackendError("not_found", "This approval request is no longer available.");
    if (
      pending.windowId !== senderWindowId ||
      pending.request.conversationId !== request.conversationId ||
      pending.request.toolCallId !== request.toolCallId
    ) {
      throw new WispBackendError("invalid_request", "The approval response does not match the pending action.");
    }
    const { category } = pending.request;
    const fileCategory =
      isWorkspaceFileCategory(category) && pending.request.scope.kind === "workspace_path" ? category : null;
    if (request.decision === "allow_always" && !fileCategory && !pending.rememberApproval && !pending.site) {
      throw new WispBackendError(
        "invalid_request",
        "Always allow is available only for workspace file changes, an integration tool, or a site that offers it.",
      );
    }
    if (request.decision === "allow_integration" && !pending.rememberIntegration) {
      throw new WispBackendError("invalid_request", "This integration cannot be always allowed.");
    }
    if (request.decision === "block" && !fileCategory) {
      throw new WispBackendError("invalid_request", "Always block is available only for workspace file changes.");
    }
    const credential = pending.request.credential;
    if (credential) {
      if (request.decision !== "allow_once" && request.decision !== "deny") {
        throw new WispBackendError("invalid_request", "A sign-in can only be filled in once or denied.");
      }
      if (request.decision === "allow_once" && !fillsEveryField(credential.fields, request.values)) {
        throw new WispBackendError("invalid_request", "Fill in every field the sign-in asks for.");
      }
    } else if (request.values) {
      throw new WispBackendError("invalid_request", "Only a sign-in card takes values.");
    }
    // Claim the approval before awaiting anything, so a repeated decision, an
    // expiry, or a cancellation during the policy write cannot settle it twice.
    this.pending.delete(request.approvalId);
    this.cleanup(pending);
    let policyError: unknown;
    const remember = (operation: () => Promise<unknown>) =>
      operation().catch((error: unknown) => {
        policyError = error;
      });
    // File changes are remembered for this Wisp only.
    if (request.decision === "block" && fileCategory) {
      await remember(() => this.wispPolicies.setFileBehavior(wispOf(pending.request), fileCategory, "block"));
    }
    if (request.decision === "allow_always" && fileCategory) {
      await remember(() => this.wispPolicies.setFileBehavior(wispOf(pending.request), fileCategory, "allow"));
    } else if (request.decision === "allow_always" && pending.rememberApproval) {
      await remember(pending.rememberApproval);
    } else if (request.decision === "allow_always" && pending.site) {
      const site = pending.site;
      await remember(() => this.wispPolicies.addBrowserSubmitSite(wispOf(pending.request), site));
    }
    if (request.decision === "allow_integration" && pending.rememberIntegration) {
      await remember(pending.rememberIntegration);
    }
    const allowed =
      request.decision === "allow_once" ||
      request.decision === "allow_always" ||
      request.decision === "allow_integration";
    this.audit.append({
      actionId: request.approvalId,
      conversationId: request.conversationId,
      ...(pending.request.wispId ? { wispId: pending.request.wispId } : {}),
      toolCallId: request.toolCallId,
      category: pending.request.category,
      scope: pending.request.scope.display,
      matchedPolicy: "ask",
      decision: request.decision,
      actor: "user",
      outcome: allowed ? "allowed" : "blocked",
      timestamp: this.now().toISOString(),
    });
    this.publish({
      type: "tool_approval_resolved",
      conversationId: request.conversationId,
      approvalId: request.approvalId,
      toolCallId: request.toolCallId,
      decision: request.decision,
    });
    if (allowed) pending.resolve(credential ? request.values : undefined);
    else pending.reject(new WispBackendError("tool_blocked", "The tool action was denied."));
    // The decision applies to this action either way; still report that the lasting rule was not saved.
    if (policyError !== undefined) throw policyError;
  }

  dispose(): void {
    for (const [approvalId, pending] of this.pending) {
      this.cleanup(pending);
      this.auditPending(pending, "cancelled", "system", "cancelled");
      pending.reject(new WispBackendError("disposed", "The approval request was cancelled."));
      this.pending.delete(approvalId);
    }
  }

  cancelConversation(conversationId: string): void {
    for (const [approvalId, pending] of this.pending) {
      if (pending.request.conversationId === conversationId) this.cancel(approvalId);
    }
  }

  private expire(approvalId: string): void {
    const pending = this.pending.get(approvalId);
    if (!pending) return;
    this.pending.delete(approvalId);
    this.cleanup(pending);
    this.publish({
      type: "tool_approval_resolved",
      conversationId: pending.request.conversationId,
      approvalId,
      toolCallId: pending.request.toolCallId,
      decision: "expired",
    });
    this.auditPending(pending, "expired", "system", "blocked");
    pending.reject(new WispBackendError("approval_expired", "The tool approval request expired."));
  }

  private cancel(approvalId: string): void {
    const pending = this.pending.get(approvalId);
    if (!pending) return;
    this.pending.delete(approvalId);
    this.cleanup(pending);
    this.publish({
      type: "tool_approval_resolved",
      conversationId: pending.request.conversationId,
      approvalId,
      toolCallId: pending.request.toolCallId,
      decision: "deny",
    });
    this.auditPending(pending, "cancelled", "system", "cancelled");
    pending.reject(new WispBackendError("aborted", "The tool action was cancelled."));
  }

  private cleanup(pending: PendingApproval): void {
    clearTimeout(pending.timer);
    if (pending.signal && pending.abortListener) {
      pending.signal.removeEventListener("abort", pending.abortListener);
    }
  }

  private auditDecision(
    actionId: string,
    action: ToolAuthorizationRequest,
    matchedPolicy: ToolPolicyBehavior,
    decision: "allow" | "ask" | "block" | "allow_always" | "allow_everything" | "cancelled",
    actor: "policy" | "user" | "system",
    outcome: "pending" | "allowed" | "blocked" | "cancelled",
  ): void {
    this.audit.append({
      actionId,
      conversationId: action.conversationId,
      ...(action.wispId === action.conversationId ? {} : { wispId: action.wispId }),
      toolCallId: action.toolCallId,
      category: action.category,
      scope: action.scope.value,
      matchedPolicy,
      decision,
      actor,
      outcome,
      timestamp: this.now().toISOString(),
    });
  }

  private auditPending(
    pending: PendingApproval,
    decision: "expired" | "cancelled",
    actor: "system",
    outcome: "blocked" | "cancelled",
  ): void {
    this.audit.append({
      actionId: pending.request.approvalId,
      conversationId: pending.request.conversationId,
      ...(pending.request.wispId ? { wispId: pending.request.wispId } : {}),
      toolCallId: pending.request.toolCallId,
      category: pending.request.category,
      scope: pending.request.scope.display,
      matchedPolicy: "ask",
      decision,
      actor,
      outcome,
      timestamp: this.now().toISOString(),
    });
  }
}

/** The host a browser form is sent on, when the action has a real one. */
function browserSubmitSite(action: ToolAuthorizationRequest): string | undefined {
  if (action.category !== "browser_submit" || action.scope.kind !== "browser") return undefined;
  return isBrowserSiteHost(action.scope.value) ? action.scope.value : undefined;
}

/** Values for exactly the fields a sign-in card asked for, each filled in. */
function fillsEveryField(fields: ReadonlyArray<CredentialFieldKind>, values: CredentialValues | undefined): boolean {
  if (!values) return false;
  const given = Object.keys(values);
  return given.length === fields.length && fields.every((field) => Boolean(values[field]));
}

export function evaluateToolPolicy(
  category: ToolActionCategory | string,
  scopeKind: string = "workspace_path",
): ToolPolicyBehavior {
  if (category === "shell") return "block";
  if (category === "read" || category === "search") return "allow";
  if (category === "create_file" || category === "modify_file") {
    // Workspace files are allowed by default; a Wisp's own policy can set ask or block.
    return scopeKind === "workspace_path" ? "allow" : "block";
  }
  if (category === "external_write" || category === "integration_call") {
    return scopeKind === "integration" ? "ask" : "block";
  }
  if (category === "host_command") {
    return scopeKind === "host" ? "allow" : "block";
  }
  if (category === "container_command") {
    return scopeKind === "container" ? "allow" : "block";
  }
  if (category === "browser_purchase") return "block";
  if (category === "browser_credential") return scopeKind === "browser" ? "ask" : "block";
  if (category === "browser" || category === "browser_submit") {
    if (scopeKind !== "browser") return "block";
    return category === "browser" ? "allow" : "ask";
  }
  if (category === "schedule_job") {
    return scopeKind === "job" ? "ask" : "block";
  }
  if (category === "manage_trigger") {
    return scopeKind === "trigger" ? "ask" : "block";
  }
  if (category === "save_skill") {
    return scopeKind === "skill" ? "ask" : "block";
  }
  if (category === "save_memory") {
    return scopeKind === "memory" ? "ask" : "block";
  }
  if (category === "manage_wisp" || category === "consult_wisp") {
    return scopeKind === "wisp" ? "ask" : "block";
  }
  return "block";
}

/**
 * The Wisp's own setting for a kind of file change overrides the default
 * (allow), so a Wisp can still be restricted to ask or block.
 */
export function applyWispToolPolicy(
  behavior: ToolPolicyBehavior,
  wisp: WispToolPolicy,
  category: ToolActionCategory | string,
  scopeKind: string,
): ToolPolicyBehavior {
  if (scopeKind === "workspace_path" && isWorkspaceFileCategory(category)) return wisp.files[category] ?? behavior;
  return behavior;
}

/** Autonomous mode covers only what it lists; scheduled jobs, Wisp/circle changes, and host shell stay gated. */
function allowsEverything(wisp: WispToolPolicy, category: ToolActionCategory): boolean {
  return wisp.allowEverything && ALLOW_EVERYTHING_CATEGORIES.includes(category);
}

const LEGACY_RULE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const LEGACY_BEHAVIORS = new Set<ToolPolicyBehavior>(["allow", "ask", "block"]);

/** Validates legacy `saveToolPolicy` payloads from older clients without persisting global rules. */
function assertLegacyToolPolicyPayload(value: unknown): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new WispBackendError("invalid_request", "The tool policy is invalid.");
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw.autoReview !== "boolean" || !Array.isArray(raw.rules) || raw.rules.length > 100) {
    throw new WispBackendError("invalid_request", "The tool policy is invalid.");
  }
  for (const item of raw.rules) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new WispBackendError("invalid_request", "The tool policy is invalid.");
    }
    const rule = item as Record<string, unknown>;
    if (
      typeof rule.id !== "string" ||
      !LEGACY_RULE_ID_PATTERN.test(rule.id) ||
      typeof rule.action !== "string" ||
      !rule.action.trim() ||
      rule.action.length > 240 ||
      typeof rule.behavior !== "string" ||
      !LEGACY_BEHAVIORS.has(rule.behavior as ToolPolicyBehavior) ||
      (rule.scope !== undefined && rule.scope !== "workspace" && rule.scope !== "integration")
    ) {
      throw new WispBackendError("invalid_request", "The tool policy is invalid.");
    }
  }
}

function sanitizePreview(value: string): string {
  const preview = value.replaceAll(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
  return preview.length > MAX_PREVIEW_LENGTH ? `${preview.slice(0, MAX_PREVIEW_LENGTH)}\n…` : preview;
}

function sanitizeJob(job: JobApprovalDetails): JobApprovalDetails {
  return {
    title: sanitizeSummary(job.title),
    schedule: sanitizeSummary(job.schedule),
    ...(job.nextRunAt ? { nextRunAt: job.nextRunAt } : {}),
    instructions: sanitizePreview(job.instructions),
    skills: job.skills.slice(0, 50).map(sanitizeSummary),
    tools: job.tools.slice(0, 100).map(sanitizeSummary),
  };
}

function sanitizeTrigger(trigger: TriggerApprovalDetails): TriggerApprovalDetails {
  return {
    title: sanitizeSummary(trigger.title),
    pluginName: sanitizeSummary(trigger.pluginName),
    triggerLabel: sanitizeSummary(trigger.triggerLabel),
    configSummary: trigger.configSummary.trim() ? sanitizeSummary(trigger.configSummary) : "",
    ...(trigger.interval ? { interval: sanitizeSummary(trigger.interval) } : {}),
    instructions: sanitizePreview(trigger.instructions),
    skills: trigger.skills.slice(0, 50).map(sanitizeSummary),
    tools: trigger.tools.slice(0, 100).map(sanitizeSummary),
  };
}

function sanitizeWisp(wisp: WispApprovalDetails): WispApprovalDetails {
  const changes = wisp.changes;
  return {
    ...(wisp.target ? { target: wisp.target } : {}),
    action: wisp.action,
    name: sanitizeSummary(wisp.name),
    ...(changes
      ? {
          changes: {
            ...(changes.name !== undefined ? { name: sanitizeSummary(changes.name) } : {}),
            // A role or description may be cleared, which the summary's fallback text would hide.
            ...(changes.role !== undefined ? { role: changes.role.trim() ? sanitizeSummary(changes.role) : "" } : {}),
            ...(changes.soul !== undefined ? { soul: sanitizePreview(changes.soul) } : {}),
            ...(changes.color !== undefined ? { color: sanitizeSummary(changes.color) } : {}),
            ...(changes.body !== undefined ? { body: sanitizeSummary(changes.body) } : {}),
            ...(changes.memory !== undefined ? { memory: changes.memory } : {}),
            ...(changes.model !== undefined ? { model: sanitizeSummary(changes.model) } : {}),
            ...(changes.fallback !== undefined ? { fallback: sanitizeSummary(changes.fallback) } : {}),
            ...(changes.description !== undefined
              ? { description: changes.description.trim() ? sanitizePreview(changes.description) : "" }
              : {}),
            ...(changes.members !== undefined ? { members: changes.members.slice(0, 100).map(sanitizeSummary) } : {}),
            ...(changes.lead !== undefined ? { lead: sanitizeSummary(changes.lead) } : {}),
            ...(changes.responder !== undefined ? { responder: changes.responder } : {}),
          },
        }
      : {}),
  };
}

function sanitizeSummary(value: string): string {
  const summary = value
    .replaceAll(/[\r\n\t]+/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  return summary.slice(0, MAX_SUMMARY_LENGTH) || "Perform a tool action";
}

function safeId(value: string): string {
  return /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value) ? value : "tool-call";
}

function safeToolName(value: string): string {
  return getToolMetadata(value) ? value : "unknown";
}

/** The Wisp asking for an approval: the one it names, or the one whose own conversation it is in. */
function wispOf(request: ToolApprovalRequest): string {
  return request.wispId ?? request.conversationId;
}
