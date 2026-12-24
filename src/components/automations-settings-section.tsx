import { useEffect, useState } from "react";
import { ChevronDownIcon, PauseIcon, PlayIcon, RefreshCwIcon, Trash2Icon } from "lucide-react";

import { Wisp } from "@/components/wisp";
import {
  SettingsCard,
  SettingsGroup,
  SettingsRow,
  SettingsRowCopy,
  SettingsRowDescription,
  SettingsRowTitle,
} from "@/components/settings/settings-primitives";
import { SettingsPanelTitle } from "@/components/settings/settings-scope";
import { Button } from "@/components/ui/button";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { WebhookAccess, WebhookReceiverCard } from "@/components/webhook-settings";
import { useTimeFormat, useTimeZone } from "@/hooks/use-time-zone";
import { useTriggers, type TriggersController } from "@/hooks/use-triggers";
import { clockTimeOptions } from "@/lib/clock-time";
import type { WispOption } from "@/lib/plugin-access";
import { cn } from "@/lib/utils";
import { describeTriggerInterval, describeTriggerSource } from "../../shared/plugin-triggers/index";
import {
  WEBHOOK_SOURCE_ID,
  type Trigger,
  type TriggerPauseReason,
  type TriggerRun,
  type TriggerRunStatus,
} from "../../shared/triggers";

const STATUS_LABELS: Record<TriggerRunStatus, string> = {
  delivered: "Delivered",
  silent: "Nothing to report",
  failed: "Failed",
};

const PAUSE_LABELS: Record<TriggerPauseReason, string> = {
  person: "Paused",
  poll_failures: "Paused after repeated check failures",
  run_failures: "Paused after repeated run failures",
  access_revoked: "Paused: Wisp lost access to this plugin",
  plugin_unavailable: "Paused: plugin is disabled or disconnected",
};

const ERROR_LABELS: Record<string, string> = {
  timed_out: "took longer than 15 minutes",
  empty_response: "finished without a message",
  configuration_required: "no model is set up",
  model_unavailable: "the model is unavailable",
  not_found: "something it needs no longer exists",
  aborted: "stopped",
  disposed: "the app stopped",
  interrupted: "Wisp stopped while it ran, and it will not run again",
};

function errorText(code: string | undefined): string | undefined {
  return code ? (ERROR_LABELS[code] ?? code.replaceAll("_", " ")) : undefined;
}

/**
 * Every Wisp's event triggers: what each watches, when it checks next, its last
 * poll status, a webhook's address and secret, and its recent event runs.
 */
export function AutomationsSettingsSection({ wisps = [] }: { wisps?: ReadonlyArray<WispOption> }) {
  const controller = useTriggers();
  const wispsById = new Map(wisps.map((wisp) => [wisp.id, wisp]));
  const groups = new Map<string, Trigger[]>();
  for (const trigger of controller.triggers) {
    groups.set(trigger.conversationId, [...(groups.get(trigger.conversationId) ?? []), trigger]);
  }
  return (
    <section
      id="automations-settings-panel"
      aria-labelledby="automations-settings-title"
      className="min-w-0 overflow-y-auto px-[30px] py-6 max-[620px]:px-4 max-[620px]:py-5 [&>*]:max-w-[760px]"
    >
      <SettingsPanelTitle id="automations-settings-title" scope="environment">
        Automations
      </SettingsPanelTitle>
      <p className="mb-4 text-xs leading-relaxed text-dim">
        Event triggers that watch granted plugins or wait for webhooks, without calling a model until something new
        arrives. To create or change one, ask a Wisp.
      </p>
      {controller.webhookReceiver ? (
        <WebhookReceiverCard receiver={controller.webhookReceiver} controller={controller} />
      ) : null}
      {controller.triggers.length === 0 ? (
        <p role="status" className="mx-0.5 mt-4 text-xs text-dim">
          {!controller.available
            ? "Loading automations…"
            : "No triggers yet. Try asking a Wisp with Linear or Gmail access: “Watch Linear issues assigned to me every 5 minutes and summarize new ones.” Or any Wisp: “When my form sends a reply to a webhook, draft an answer.”"}
        </p>
      ) : (
        [...groups].map(([conversationId, triggers]) => {
          const wisp = wispsById.get(conversationId);
          return (
            <SettingsGroup
              key={conversationId}
              label={
                <span className="flex items-center gap-1.5">
                  <Wisp
                    aria-hidden="true"
                    className="flex-none"
                    appearance={wisp?.appearance}
                    color={wisp?.color}
                    name={wisp?.name ?? "Wisp"}
                    size="sm"
                  />
                  {wisp?.name ?? "Wisp"}
                </span>
              }
            >
              <SettingsCard variant="stacked">
                {triggers.map((trigger) => (
                  <TriggerRow key={trigger.id} trigger={trigger} controller={controller} />
                ))}
              </SettingsCard>
            </SettingsGroup>
          );
        })
      )}
    </section>
  );
}

function TriggerRow({ trigger, controller }: { trigger: Trigger; controller: TriggersController }) {
  const timeZone = useTimeZone();
  const timeFormat = useTimeFormat();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [runs, setRuns] = useState<ReadonlyArray<TriggerRun> | string | null>(null);
  const [expanded, setExpanded] = useState(false);

  const format = (time: string) =>
    new Date(time).toLocaleString([], {
      timeZone,
      weekday: "short",
      month: "short",
      day: "numeric",
      ...clockTimeOptions(timeFormat),
    });

  async function act(action: (triggerId: string) => Promise<string | null>) {
    setBusy(true);
    setError(await action(trigger.id));
    setBusy(false);
  }

  const { loadRuns } = controller;
  // biome-ignore lint/correctness/useExhaustiveDependencies: an event arriving or a run ending reloads an open list.
  useEffect(() => {
    if (!expanded) return;
    let current = true;
    void loadRuns(trigger.id).then((loaded) => {
      if (current) setRuns(loaded);
    });
    return () => {
      current = false;
    };
  }, [expanded, loadRuns, trigger.id, trigger.updatedAt, trigger.pendingEventCount]);

  const isWebhook = trigger.pluginId === WEBHOOK_SOURCE_ID;
  const receiver = controller.webhookReceiver;
  const receiving = Boolean(receiver?.enabled && !receiver.error);
  const pausedError = Boolean(trigger.paused && trigger.paused.reason !== "person");
  const scheduleStatus = trigger.paused
    ? PAUSE_LABELS[trigger.paused.reason]
    : isWebhook
      ? !receiving
        ? "The webhook receiver is off, so nothing arrives."
        : trigger.webhookSecretAt
          ? "Waiting for deliveries"
          : "Waiting for its secret"
      : !trigger.bootstrapped
        ? "Waiting for initial baseline check"
        : trigger.nextPollAt
          ? `Next check ${format(trigger.nextPollAt)}`
          : "Active";

  const pollDetails = isWebhook
    ? trigger.pendingEventCount
      ? `${trigger.pendingEventCount} pending`
      : undefined
    : trigger.lastPollError
      ? `Last check failed: ${trigger.lastPollError}`
      : trigger.lastPollAt
        ? `Last checked ${format(trigger.lastPollAt)}${
            trigger.pendingEventCount ? ` · ${trigger.pendingEventCount} pending` : ""
          }`
        : "Has not checked yet.";

  const lastRunText = trigger.lastRun
    ? `Last run ${format(trigger.lastRun.endedAt)} (${trigger.lastRun.eventTitle}): ${STATUS_LABELS[trigger.lastRun.status]}${
        trigger.lastRun.errorCode ? `, ${errorText(trigger.lastRun.errorCode)}` : ""
      }${trigger.lastRun.deliveryErrorCode ? `, the message could not be added (${errorText(trigger.lastRun.deliveryErrorCode)})` : ""}`
    : isWebhook
      ? "No deliveries yet."
      : "No event runs yet.";

  const runsId = `trigger-runs-${trigger.id}`;

  return (
    <div>
      <SettingsRow className="flex-wrap items-start">
        <SettingsRowCopy className="min-w-[200px]">
          <SettingsRowTitle>{trigger.title}</SettingsRowTitle>
          <SettingsRowDescription>
            {[describeTriggerSource(trigger), describeTriggerInterval(trigger)].filter(Boolean).join(" · ")}
          </SettingsRowDescription>
          <SettingsRowDescription className={cn(pausedError && "text-destructive")}>
            {scheduleStatus}
          </SettingsRowDescription>
          {pollDetails ? (
            <SettingsRowDescription className={cn(trigger.lastPollError && "text-destructive")}>
              {pollDetails}
            </SettingsRowDescription>
          ) : null}
          <SettingsRowDescription className={cn(trigger.lastRun?.status === "failed" && "text-destructive")}>
            {lastRunText}
          </SettingsRowDescription>
          <div className="mt-1.5 flex items-center gap-2 text-xs text-dim">
            <ToggleSwitch
              checked={trigger.useMemory === true}
              label={`Use memory in ${trigger.title}`}
              disabled={busy}
              onChange={() => void act((triggerId) => controller.setMemory(triggerId, !trigger.useMemory))}
            />
            <span>{trigger.useMemory ? "Uses the Wisp's memory" : "Runs without the Wisp's memory"}</span>
          </div>
          {error ? (
            <p role="alert" className="m-0 text-xs text-destructive">
              {error}
            </p>
          ) : null}
        </SettingsRowCopy>
        <div className="flex flex-wrap items-center justify-end gap-1">
          {!trigger.paused && !isWebhook ? (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act(controller.checkNow)}>
              <RefreshCwIcon aria-hidden="true" />
              Check now
            </Button>
          ) : null}
          {trigger.paused ? (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act(controller.resume)}>
              <PlayIcon aria-hidden="true" />
              Resume
            </Button>
          ) : (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act(controller.pause)}>
              <PauseIcon aria-hidden="true" />
              Pause
            </Button>
          )}
          {confirmingDelete ? (
            <>
              <Button size="sm" variant="ghost" onClick={() => setConfirmingDelete(false)}>
                Keep
              </Button>
              <Button size="sm" variant="destructive" disabled={busy} onClick={() => void act(controller.remove)}>
                Delete trigger
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              aria-label={`Delete ${trigger.title}`}
              disabled={busy}
              onClick={() => setConfirmingDelete(true)}
            >
              <Trash2Icon aria-hidden="true" />
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={expanded}
            aria-controls={runsId}
            onClick={() => setExpanded(!expanded)}
          >
            {isWebhook ? "Deliveries" : "Runs"}
            <ChevronDownIcon aria-hidden="true" className={cn("transition-transform", expanded && "rotate-180")} />
          </Button>
        </div>
      </SettingsRow>
      {isWebhook && receiver ? (
        <WebhookAccess trigger={trigger} receiver={receiver} controller={controller} format={format} />
      ) : null}
      {expanded ? (
        <div id={runsId} className="px-3.5 pb-3">
          {runs === null ? (
            <p role="status" className="m-0 text-xs text-dim">
              Loading runs…
            </p>
          ) : typeof runs === "string" ? (
            <p role="alert" className="m-0 text-xs text-destructive">
              {runs}
            </p>
          ) : runs.length === 0 ? (
            <p className="m-0 text-xs text-dim">{isWebhook ? "No deliveries yet." : "No runs yet."}</p>
          ) : (
            <ul
              className="m-0 flex list-none flex-col gap-1.5 p-0 text-xs"
              aria-label={`Recent runs of ${trigger.title}`}
            >
              {runs.map((run) => (
                <TriggerRunItem key={run.id} run={run} format={format} />
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}

function TriggerRunItem({ run, format }: { run: TriggerRun; format: (time: string) => string }) {
  const details = [
    run.eventTitle,
    run.skipReason,
    errorText(run.errorCode),
    run.deliveryErrorCode ? `message not added: ${errorText(run.deliveryErrorCode)}` : undefined,
    run.usage ? `${run.usage.totalTokens.toLocaleString("en-US")} tokens` : undefined,
  ].filter(Boolean);
  return (
    <li className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
      <span className="tabular-nums text-dim">{format(run.startedAt)}</span>
      <span className={cn("font-medium", run.status === "failed" && "text-destructive")}>
        {run.status ? STATUS_LABELS[run.status] : "Running…"}
      </span>
      <span className="w-full text-faint">{details.join(" · ")}</span>
    </li>
  );
}
