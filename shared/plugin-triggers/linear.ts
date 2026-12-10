import { DEFAULT_TRIGGER_INTERVAL_MS, MIN_TRIGGER_INTERVAL_MS } from "../triggers.js";
import type { PluginTriggerMetadata } from "./types.js";

export const LINEAR_TRIGGER_METADATA = {
  issueUpdated: {
    id: "linear_issue_updated",
    pluginId: "linear",
    label: "Issue updated",
    description: "Fires when a matching Linear issue is created or updated.",
    defaultIntervalMs: DEFAULT_TRIGGER_INTERVAL_MS,
    minIntervalMs: MIN_TRIGGER_INTERVAL_MS,
  },
} as const satisfies Record<string, PluginTriggerMetadata>;

export const LINEAR_TRIGGER_CATALOG: ReadonlyArray<PluginTriggerMetadata> = Object.values(LINEAR_TRIGGER_METADATA);
