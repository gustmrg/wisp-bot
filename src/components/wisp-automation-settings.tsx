import { ZapIcon } from "@/components/icons";

import { Button } from "@/components/ui/button";
import { useTimeFormat, useTimeZone } from "@/hooks/use-time-zone";
import { useTriggers } from "@/hooks/use-triggers";
import { clockTimeOptions } from "@/lib/clock-time";
import type { IntegrationSettingsTarget } from "@/lib/plugin-access";
import { pluginCatalogEntry } from "../../shared/plugins";
import { getPluginTriggerMetadata } from "../../shared/plugin-triggers/index";
import { formatTriggerInterval } from "../../shared/triggers";

/** A Wisp's event triggers at a glance, with a link to Settings → Automations. */
export function WispAutomationSettings({
  conversationId,
  onOpenSettings,
}: {
  conversationId: string;
  onOpenSettings?: (target: IntegrationSettingsTarget) => void;
}) {
  const { available, triggers } = useTriggers();
  const timeZone = useTimeZone();
  const timeFormat = useTimeFormat();
  const own = triggers.filter((trigger) => trigger.conversationId === conversationId);

  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-xs leading-relaxed text-dim">
        Event triggers that watch granted plugins in the background and run when something new arrives. Ask this Wisp in
        its conversation to create or change one.
      </p>
      {own.length ? (
        <ul className="m-0 flex list-none flex-col gap-2 p-0 text-sm">
          {own.map((trigger) => {
            const pluginName = pluginCatalogEntry(trigger.pluginId)?.name ?? trigger.pluginId;
            const triggerLabel = getPluginTriggerMetadata(trigger.triggerId)?.label ?? trigger.triggerId;
            return (
              <li key={trigger.id} className="flex flex-col gap-0.5">
                <span className="font-medium">{trigger.title}</span>
                <span className="text-xs text-dim">
                  {`${pluginName} · ${triggerLabel} · ${formatTriggerInterval(trigger.intervalMs)}`}
                </span>
                <span className="text-xs text-dim">
                  {trigger.paused
                    ? "Paused"
                    : trigger.nextPollAt
                      ? `Next check ${new Date(trigger.nextPollAt).toLocaleString([], {
                          timeZone,
                          weekday: "short",
                          month: "short",
                          day: "numeric",
                          ...clockTimeOptions(timeFormat),
                        })}`
                      : "Active"}
                </span>
              </li>
            );
          })}
        </ul>
      ) : (
        <p role="status" className="m-0 text-xs text-dim">
          {available ? "No triggers yet." : "Loading automations…"}
        </p>
      )}
      {onOpenSettings ? (
        <Button
          className="self-start"
          variant="outline"
          size="sm"
          onClick={() => onOpenSettings({ section: "automations" })}
        >
          <ZapIcon aria-hidden="true" />
          Manage automations
        </Button>
      ) : null}
    </div>
  );
}
