import { pluginCatalogEntry, type PluginId } from "../plugins.js";
import { formatTriggerInterval, WEBHOOK_SOURCE_ID, type Trigger } from "../triggers.js";
import { GMAIL_TRIGGER_CATALOG } from "./gmail.js";
import { LINEAR_TRIGGER_CATALOG } from "./linear.js";
import type { PluginTriggerMetadata } from "./types.js";

/** Metadata for every bundled plugin trigger; individual plugins register theirs here. */
export const PLUGIN_TRIGGER_CATALOG: ReadonlyArray<PluginTriggerMetadata> = [
  ...LINEAR_TRIGGER_CATALOG,
  ...GMAIL_TRIGGER_CATALOG,
];

const triggersById = new Map<string, PluginTriggerMetadata>(
  PLUGIN_TRIGGER_CATALOG.map((trigger) => [trigger.id, trigger]),
);

export function getPluginTriggerMetadata(triggerId: string): PluginTriggerMetadata | undefined {
  return triggersById.get(triggerId);
}

export function listPluginTriggerMetadata(pluginId: PluginId): ReadonlyArray<PluginTriggerMetadata> {
  return PLUGIN_TRIGGER_CATALOG.filter((trigger) => trigger.pluginId === pluginId);
}

/** What a trigger watches, in words, e.g. "Linear · Issue updated (Assigned to me)". */
export function describeTriggerSource(trigger: Pick<Trigger, "pluginId" | "triggerId" | "configSummary">): string {
  if (trigger.pluginId === WEBHOOK_SOURCE_ID) return "Webhook";
  const pluginName = pluginCatalogEntry(trigger.pluginId)?.name ?? trigger.pluginId;
  const label = getPluginTriggerMetadata(trigger.triggerId)?.label ?? trigger.triggerId;
  return trigger.configSummary ? `${pluginName} · ${label} (${trigger.configSummary})` : `${pluginName} · ${label}`;
}

/** How often a trigger checks its plugin, in words; undefined for a webhook, which never checks. */
export function describeTriggerInterval(trigger: Pick<Trigger, "pluginId" | "intervalMs">): string | undefined {
  return trigger.pluginId === WEBHOOK_SOURCE_ID ? undefined : formatTriggerInterval(trigger.intervalMs);
}

export type { PluginTriggerMetadata } from "./types.js";
