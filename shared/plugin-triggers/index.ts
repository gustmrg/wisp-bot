import type { PluginId } from "../plugins.js";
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

export type { PluginTriggerMetadata } from "./types.js";
