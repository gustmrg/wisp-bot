import { DEFAULT_TRIGGER_INTERVAL_MS, MIN_TRIGGER_INTERVAL_MS } from "../triggers.js";
import type { PluginTriggerMetadata } from "./types.js";

export const GMAIL_TRIGGER_METADATA = {
  newMessage: {
    id: "gmail_new_message",
    pluginId: "gmail",
    label: "New email",
    description: "Fires when a new Gmail message matches your filter.",
    defaultIntervalMs: DEFAULT_TRIGGER_INTERVAL_MS,
    minIntervalMs: MIN_TRIGGER_INTERVAL_MS,
  },
} as const satisfies Record<string, PluginTriggerMetadata>;

export const GMAIL_TRIGGER_CATALOG: ReadonlyArray<PluginTriggerMetadata> = Object.values(GMAIL_TRIGGER_METADATA);
