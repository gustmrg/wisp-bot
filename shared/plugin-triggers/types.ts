import type { PluginId } from "../plugins.js";

/**
 * Shared metadata for a plugin's deterministic polling trigger.
 * Lives in `shared/` so the renderer, approval cards, and settings UI can name
 * and describe triggers without importing backend adapters.
 */
export interface PluginTriggerMetadata {
  /** Globally unique trigger identifier, e.g. `linear_issue_updated`. */
  id: string;
  pluginId: PluginId;
  label: string;
  description: string;
  defaultIntervalMs: number;
  minIntervalMs: number;
}
