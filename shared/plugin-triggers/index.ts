import type { PluginId } from "../plugins.js";
import type { PluginTriggerMetadata } from "./types.js";

/** Metadata for every bundled plugin trigger; individual plugins register theirs here. */
export const PLUGIN_TRIGGER_CATALOG: ReadonlyArray<PluginTriggerMetadata> = [];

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
