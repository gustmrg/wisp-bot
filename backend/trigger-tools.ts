import type { ToolDefinition } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import { z } from "zod";

import { PLUGIN_IDS, type PluginId } from "../shared/plugins.js";
import { describeTriggerInterval } from "../shared/plugin-triggers/index.js";
import { MAX_SKILL_NAME_LENGTH } from "../shared/skills.js";
import type { TriggerApprovalDetails } from "../shared/tool-policy.js";
import {
  DEFAULT_TRIGGER_INTERVAL_MS,
  formatTriggerInterval,
  MAX_TRIGGER_INSTRUCTIONS_LENGTH,
  MAX_TRIGGER_INTERVAL_MS,
  MAX_TRIGGER_SKILLS,
  MAX_TRIGGER_TITLE_LENGTH,
  MAX_TRIGGER_TOOLS,
  MAX_TRIGGERS_PER_WISP,
  MIN_TRIGGER_INTERVAL_MS,
  WEBHOOK_SOURCE_ID,
  WEBHOOK_TRIGGER_ID,
  type Trigger,
  type TriggerSourceId,
} from "../shared/triggers.js";
import { WispBackendError } from "./backend-error.js";
import type { ConversationAgentContext } from "./conversation-agent.js";
import type { AvailablePluginTrigger } from "./plugin-types.js";
import type { ToolAuthorizationBroker } from "./tool-authorization-broker.js";
import { defineWispTool } from "./tool-schema.js";
import type { NewTrigger, TriggerChanges } from "./trigger-scheduler.js";

/** The tools a Wisp manages its triggers with; never offered to a job or trigger run. */
export const TRIGGER_TOOL_NAMES: ReadonlySet<string> = new Set([
  "create_trigger",
  "list_triggers",
  "update_trigger",
  "delete_trigger",
]);

export interface TriggerToolHost {
  list(conversationId: string): Promise<ReadonlyArray<Trigger>>;
  create(trigger: NewTrigger): Promise<Trigger>;
  update(triggerId: string, changes: TriggerChanges): Promise<Trigger>;
  delete(triggerId: string): Promise<void>;
  listAvailable(wispId: string): Promise<ReadonlyArray<AvailablePluginTrigger>>;
  validate(
    wispId: string,
    pluginId: PluginId,
    triggerId: string,
    config: unknown,
  ): Promise<{
    pluginName: string;
    triggerLabel: string;
    minIntervalMs: number;
    defaultIntervalMs: number;
    config: Record<string, unknown>;
    configSummary: string;
  }>;
  recordChange(trigger: Trigger, change: "created" | "updated"): Promise<void>;
}

export interface TriggerToolOptions {
  host: TriggerToolHost;
  context: ConversationAgentContext;
  authorizationBroker: Pick<ToolAuthorizationBroker, "authorize">;
  hasSkill: (name: string) => Promise<boolean>;
  availableTools: () => Promise<ReadonlyArray<string>>;
}

/** What a webhook uses where a plugin trigger is validated; its interval only satisfies the stored record. */
const WEBHOOK_SOURCE = {
  pluginName: "Webhook",
  triggerLabel: "Delivery received",
  minIntervalMs: MIN_TRIGGER_INTERVAL_MS,
  defaultIntervalMs: MAX_TRIGGER_INTERVAL_MS,
  config: {},
  configSummary: "",
};

const WEBHOOK_NEXT_STEP =
  "The user creates the webhook's secret and copies its address in Settings → Automations, where its receiver must also be on.";

/** Builds the system-prompt section telling the Wisp which events it can react to. */
export function buildTriggerInstructions(available: ReadonlyArray<AvailablePluginTrigger>): string {
  const catalog = available
    .map(
      (item) =>
        `- ${item.pluginId} / ${item.id} (${item.label}): ${item.description} Default interval: ${formatTriggerInterval(item.defaultIntervalMs)} (min ${formatTriggerInterval(item.minIntervalMs)}). Config schema: ${JSON.stringify(item.parameters)}`,
    )
    .join("\n");
  return [
    "## Event triggers (Automations)",
    "You can create event triggers, which start a run when something happens without calling a model until then. Each event runs in its own isolated background session (one run per event), sending only its result to this conversation.",
    "Write instructions so they stand alone: each run receives the event payload as untrusted external data, never conversation history.",
    "In tools, list exactly the tools each event run needs; in skills, the skills it relies on. The user approves each trigger in a card that shows all details, so call create_trigger directly without repeating every field in chat. Use list_triggers, update_trigger, and delete_trigger to manage this conversation's triggers.",
    "Messages starting with [Your trigger ...] are results your triggers already delivered; you can follow up on them.",
    "",
    `Webhook (plugin_id ${WEBHOOK_SOURCE_ID}, trigger_id ${WEBHOOK_TRIGGER_ID}, no config or interval_minutes): starts a run for each HTTP request an external system sends, with the request's body as the event. Use it when that system can call an address itself. ${WEBHOOK_NEXT_STEP} You never see the secret, so do not ask for it or offer to keep it.`,
    ...(available.length
      ? [
          "",
          "Plugin triggers poll your granted plugins. The first check captures the current baseline silently without firing on older items. Available to you:",
          catalog,
        ]
      : []),
  ].join("\n");
}

const NAMES_PARAMETER = (description: string, maxItems: number, maxLength: number, what: string) =>
  z
    .array(z.string().min(1).max(maxLength))
    .max(maxItems, `List at most ${maxItems} ${what} by name.`)
    .describe(description);

const MIN_INTERVAL_MINUTES = Math.ceil(MIN_TRIGGER_INTERVAL_MS / 60_000);
const MAX_INTERVAL_MINUTES = Math.floor(MAX_TRIGGER_INTERVAL_MS / 60_000);

const TRIGGER_FIELDS = {
  title: z
    .string()
    .trim()
    .min(1, `A trigger's title needs 1 to ${MAX_TRIGGER_TITLE_LENGTH} characters.`)
    .max(MAX_TRIGGER_TITLE_LENGTH, `A trigger's title needs 1 to ${MAX_TRIGGER_TITLE_LENGTH} characters.`)
    .describe("A short title."),
  plugin_id: z
    .enum([...PLUGIN_IDS, WEBHOOK_SOURCE_ID])
    .describe(`Plugin ID that owns the trigger, or ${WEBHOOK_SOURCE_ID}.`),
  trigger_id: z.string().trim().min(1).max(128).describe("Canonical trigger ID listed under Event triggers."),
  config: z
    .record(z.string(), z.unknown())
    .describe("Plugin-specific filter/configuration matching the trigger's config schema."),
  interval_minutes: z
    .int()
    .min(MIN_INTERVAL_MINUTES, `Check interval must be at least ${MIN_INTERVAL_MINUTES} minutes.`)
    .max(MAX_INTERVAL_MINUTES, `Check interval must be at most ${MAX_INTERVAL_MINUTES} minutes.`)
    .describe(
      `How often to check the plugin in minutes (minimum ${MIN_INTERVAL_MINUTES}, default ${DEFAULT_TRIGGER_INTERVAL_MS / 60_000}).`,
    ),
  instructions: z
    .string()
    .trim()
    .min(1, `Instructions need 1 to ${MAX_TRIGGER_INSTRUCTIONS_LENGTH} characters.`)
    .max(MAX_TRIGGER_INSTRUCTIONS_LENGTH, `Instructions need 1 to ${MAX_TRIGGER_INSTRUCTIONS_LENGTH} characters.`)
    .describe("Self-contained instructions executed once per detected event."),
  skills: NAMES_PARAMETER(
    "Names of your skills every event run loads.",
    MAX_TRIGGER_SKILLS,
    MAX_SKILL_NAME_LENGTH,
    "skills",
  ),
  tools: NAMES_PARAMETER(
    "Names of your tools every event run may use, exactly as you see them.",
    MAX_TRIGGER_TOOLS,
    128,
    "tools",
  ),
};

const TRIGGER_ROW_ID = z.string().min(1);

export const CREATE_TRIGGER_PARAMETERS = z.strictObject({
  title: TRIGGER_FIELDS.title,
  plugin_id: TRIGGER_FIELDS.plugin_id,
  trigger_id: TRIGGER_FIELDS.trigger_id,
  config: TRIGGER_FIELDS.config.optional(),
  interval_minutes: TRIGGER_FIELDS.interval_minutes.optional(),
  instructions: TRIGGER_FIELDS.instructions,
  skills: TRIGGER_FIELDS.skills.optional(),
  tools: TRIGGER_FIELDS.tools.optional(),
});
export const LIST_TRIGGERS_PARAMETERS = z.strictObject({});
export const UPDATE_TRIGGER_PARAMETERS = z.strictObject({
  id: TRIGGER_ROW_ID.describe("ID of the trigger from list_triggers."),
  title: TRIGGER_FIELDS.title.optional(),
  config: TRIGGER_FIELDS.config.optional(),
  interval_minutes: TRIGGER_FIELDS.interval_minutes.optional(),
  instructions: TRIGGER_FIELDS.instructions.optional(),
  skills: TRIGGER_FIELDS.skills.optional(),
  tools: TRIGGER_FIELDS.tools.optional(),
});
export const DELETE_TRIGGER_PARAMETERS = z.strictObject({
  id: TRIGGER_ROW_ID.describe("ID of the trigger from list_triggers."),
});

export function createTriggerTools(options: TriggerToolOptions): ToolDefinition[] {
  const { host, context, authorizationBroker } = options;

  const ownTrigger = async (id: string): Promise<Trigger> => {
    const trigger = (await host.list(context.conversationId)).find((item) => item.id === id);
    if (!trigger) {
      throw new WispBackendError(
        "not_found",
        `No trigger with ID ${JSON.stringify(id)} exists here; call list_triggers.`,
      );
    }
    return trigger;
  };

  const validateSource = async (
    pluginId: TriggerSourceId,
    triggerId: string,
    config: Record<string, unknown>,
    intervalMinutes: number | undefined,
  ): ReturnType<TriggerToolHost["validate"]> => {
    if (pluginId !== WEBHOOK_SOURCE_ID) return host.validate(context.wispId, pluginId, triggerId, config);
    if (triggerId !== WEBHOOK_TRIGGER_ID) {
      throw new WispBackendError("invalid_request", `A webhook's trigger_id is ${WEBHOOK_TRIGGER_ID}.`);
    }
    if (Object.keys(config).length > 0 || intervalMinutes !== undefined) {
      throw new WispBackendError("invalid_request", "A webhook takes no config or interval_minutes.");
    }
    return WEBHOOK_SOURCE;
  };

  const checkNames = async (fields: { skills?: ReadonlyArray<string>; tools?: ReadonlyArray<string> }) => {
    for (const name of fields.skills ?? []) {
      if (!(await options.hasSkill(name))) {
        throw new WispBackendError("invalid_request", `You have no skill named ${JSON.stringify(name)}.`);
      }
    }
    if (fields.tools?.length) {
      const available = new Set(await options.availableTools());
      const missing = fields.tools.filter((name) => !available.has(name));
      if (missing.length) {
        throw new WispBackendError(
          "invalid_request",
          `A trigger cannot use ${missing.map((name) => JSON.stringify(name)).join(", ")}. Tools it can use: ${[...available].join(", ") || "none"}.`,
        );
      }
    }
  };

  const approve = (toolCallId: string, summary: string, details: TriggerApprovalDetails, signal?: AbortSignal) =>
    authorizationBroker.authorize(
      {
        conversationId: context.conversationId,
        wispId: context.wispId,
        toolCallId,
        toolName: "create_trigger",
        category: "manage_trigger",
        scope: { kind: "trigger", value: details.title },
        summary,
        trigger: details,
      },
      signal,
    );

  return [
    defineWispTool({
      name: "create_trigger",
      label: "Create trigger",
      description:
        "Create an event trigger that runs an isolated turn for each event a granted plugin reports or a webhook receives. The user approves it in a card.",
      parameters: CREATE_TRIGGER_PARAMETERS,
      execute: async (toolCallId, params, signal) => {
        const validated = await validateSource(
          params.plugin_id,
          params.trigger_id,
          params.config ?? {},
          params.interval_minutes,
        );
        const intervalMs =
          params.interval_minutes !== undefined ? params.interval_minutes * 60_000 : validated.defaultIntervalMs;
        if (intervalMs < validated.minIntervalMs || intervalMs > MAX_TRIGGER_INTERVAL_MS) {
          throw new WispBackendError(
            "invalid_request",
            `This trigger requires an interval between ${Math.ceil(validated.minIntervalMs / 60_000)} and ${MAX_INTERVAL_MINUTES} minutes.`,
          );
        }
        await checkNames(params);
        const existing = await host.list(context.conversationId);
        if (existing.length >= MAX_TRIGGERS_PER_WISP) {
          throw new WispBackendError(
            "invalid_request",
            `This Wisp already has ${MAX_TRIGGERS_PER_WISP} triggers, the most it can hold.`,
          );
        }
        const skills = unique(params.skills ?? []);
        const tools = unique(params.tools ?? []);
        await approve(
          toolCallId,
          `Create trigger: ${params.title}`,
          {
            title: params.title,
            pluginName: validated.pluginName,
            triggerLabel: validated.triggerLabel,
            configSummary: validated.configSummary,
            ...intervalOf(params.plugin_id, intervalMs),
            instructions: params.instructions,
            skills,
            tools,
          },
          signal,
        );
        const created = await host.create({
          conversationId: context.conversationId,
          title: params.title,
          pluginId: params.plugin_id,
          triggerId: params.trigger_id,
          config: validated.config,
          configSummary: validated.configSummary,
          intervalMs,
          instructions: params.instructions,
          skills,
          tools,
        });
        await host.recordChange(created, "created");
        return jsonResult({
          id: created.id,
          title: created.title,
          pluginId: created.pluginId,
          triggerId: created.triggerId,
          configSummary: created.configSummary,
          ...intervalOf(created.pluginId, created.intervalMs),
          ...(created.pluginId === WEBHOOK_SOURCE_ID ? { nextStep: WEBHOOK_NEXT_STEP } : {}),
        });
      },
    }),
    defineWispTool({
      name: "list_triggers",
      label: "List triggers",
      description: "List this conversation's event triggers and their latest status.",
      parameters: LIST_TRIGGERS_PARAMETERS,
      execute: async () => {
        const triggers = await host.list(context.conversationId);
        return jsonResult({
          triggers: triggers.map((trigger) => ({
            id: trigger.id,
            title: trigger.title,
            pluginId: trigger.pluginId,
            triggerId: trigger.triggerId,
            config: trigger.config,
            configSummary: trigger.configSummary,
            ...intervalOf(trigger.pluginId, trigger.intervalMs),
            paused: trigger.paused ?? null,
            bootstrapped: trigger.bootstrapped,
            lastPollAt: trigger.lastPollAt ?? null,
            lastPollError: trigger.lastPollError ?? null,
            pendingEventCount: trigger.pendingEventCount ?? 0,
            lastRun: trigger.lastRun ?? null,
            instructions: trigger.instructions,
            skills: trigger.skills,
            tools: trigger.tools,
          })),
        });
      },
    }),
    defineWispTool({
      name: "update_trigger",
      label: "Update trigger",
      description:
        "Change one of this conversation's triggers. Changing config, instructions, or adding tools asks the user to approve again.",
      parameters: UPDATE_TRIGGER_PARAMETERS,
      execute: async (toolCallId, params, signal) => {
        const current = await ownTrigger(params.id);
        const validated = await validateSource(
          current.pluginId,
          current.triggerId,
          params.config ?? current.config,
          params.interval_minutes,
        );
        const intervalMs =
          params.interval_minutes !== undefined ? params.interval_minutes * 60_000 : current.intervalMs;
        if (intervalMs < validated.minIntervalMs || intervalMs > MAX_TRIGGER_INTERVAL_MS) {
          throw new WispBackendError(
            "invalid_request",
            `This trigger requires an interval between ${Math.ceil(validated.minIntervalMs / 60_000)} and ${MAX_INTERVAL_MINUTES} minutes.`,
          );
        }
        await checkNames(params);
        const nextTitle = params.title ?? current.title;
        const nextInstructions = params.instructions ?? current.instructions;
        const nextSkills = params.skills ? unique(params.skills) : [...current.skills];
        const nextTools = params.tools ? unique(params.tools) : [...current.tools];
        const configChanged =
          params.config !== undefined && JSON.stringify(validated.config) !== JSON.stringify(current.config);
        const instructionsChanged = params.instructions !== undefined && params.instructions !== current.instructions;
        const addedTools = nextTools.some((tool) => !current.tools.includes(tool));
        if (configChanged || instructionsChanged || addedTools) {
          await approve(
            toolCallId,
            `Update trigger: ${nextTitle}`,
            {
              title: nextTitle,
              pluginName: validated.pluginName,
              triggerLabel: validated.triggerLabel,
              configSummary: validated.configSummary,
              ...intervalOf(current.pluginId, intervalMs),
              instructions: nextInstructions,
              skills: nextSkills,
              tools: nextTools,
            },
            signal,
          );
        }
        const updated = await host.update(current.id, {
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.config !== undefined ? { config: validated.config, configSummary: validated.configSummary } : {}),
          ...(params.interval_minutes !== undefined ? { intervalMs } : {}),
          ...(params.instructions !== undefined ? { instructions: params.instructions } : {}),
          ...(params.skills !== undefined ? { skills: nextSkills } : {}),
          ...(params.tools !== undefined ? { tools: nextTools } : {}),
        });
        await host.recordChange(updated, "updated");
        return jsonResult({
          id: updated.id,
          title: updated.title,
          configSummary: updated.configSummary,
          ...intervalOf(updated.pluginId, updated.intervalMs),
        });
      },
    }),
    defineWispTool({
      name: "delete_trigger",
      label: "Delete trigger",
      description: "Delete one of this conversation's triggers and cancel any pending events.",
      parameters: DELETE_TRIGGER_PARAMETERS,
      execute: async (_toolCallId, params) => {
        const current = await ownTrigger(params.id);
        await host.delete(current.id);
        return jsonResult({ deleted: true, id: current.id, title: current.title });
      },
    }),
  ] as unknown as ToolDefinition[];
}

function intervalOf(pluginId: TriggerSourceId, intervalMs: number): { interval?: string } {
  const interval = describeTriggerInterval({ pluginId, intervalMs });
  return interval ? { interval } : {};
}

function unique(names: ReadonlyArray<string>): string[] {
  return [...new Set(names)];
}

function jsonResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {} };
}
