import { pluginCatalogEntry } from "../shared/plugins.js";
import { getPluginTriggerMetadata } from "../shared/plugin-triggers/index.js";
import { formatTriggerInterval, type Trigger, type TriggerEventRecord } from "../shared/triggers.js";
import { formatTime } from "./job-host.js";

/** The card a created or changed trigger leaves in its conversation. */
export function triggerCardItems(
  trigger: Trigger,
  change: "created" | "updated",
): Array<{ label: string; text: string }> {
  const pluginName = pluginCatalogEntry(trigger.pluginId)?.name ?? trigger.pluginId;
  const triggerLabel = getPluginTriggerMetadata(trigger.triggerId)?.label ?? trigger.triggerId;
  return [
    { label: change === "created" ? "New trigger" : "Trigger changed", text: trigger.title },
    {
      label: "Source",
      text: trigger.configSummary
        ? `${pluginName} · ${triggerLabel} (${trigger.configSummary})`
        : `${pluginName} · ${triggerLabel}`,
    },
    { label: "Check interval", text: formatTriggerInterval(trigger.intervalMs) },
  ];
}

/**
 * What the Wisp's own session receives when a trigger run delivers, so it knows
 * what the person was told and can follow up.
 */
export function triggerResultContext(
  trigger: Pick<Trigger, "title">,
  event: Pick<TriggerEventRecord, "title">,
  text: string,
  deliveredAt: Date,
  timeZone: string,
): string {
  return `[Your trigger "${trigger.title}" fired on ${formatTime(deliveredAt, timeZone)} for "${event.title}" and sent the user this message:]\n\n${text}`;
}
