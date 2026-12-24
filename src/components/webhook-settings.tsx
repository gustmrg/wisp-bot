import { useState } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";

import {
  ConfirmAction,
  SettingsCard,
  SettingsGroup,
  SettingsRow,
  SettingsRowCopy,
  SettingsRowDescription,
  SettingsRowTitle,
} from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import type { TriggersController } from "@/hooks/use-triggers";
import { copyText } from "@/lib/clipboard";
import type { Trigger, WebhookReceiverView } from "../../shared/triggers";

/** Whether this environment takes webhook deliveries, and what turning it on opens. */
export function WebhookReceiverCard({
  receiver,
  controller,
}: {
  receiver: WebhookReceiverView;
  controller: TriggersController;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const problem = error ?? receiver.error;
  const reach = `port ${receiver.port} to programs on the computer that runs these Wisps. Each request needs a webhook's secret. Nothing on the internet reaches it unless you forward the port with a proxy or Tailscale Funnel.`;

  async function toggle() {
    setBusy(true);
    setError(await controller.setWebhookReceiver(!receiver.enabled));
    setBusy(false);
  }

  return (
    <SettingsGroup label="Webhooks">
      <SettingsCard>
        <SettingsRow>
          <SettingsRowCopy>
            <SettingsRowTitle>Receive webhooks</SettingsRowTitle>
            <SettingsRowDescription className="leading-relaxed">
              {receiver.managed
                ? receiver.enabled
                  ? `On, at port ${receiver.port}. The server's configuration turns it on.`
                  : "Off. Set WISP_WEBHOOKS=1 in the server's configuration and restart it to receive webhooks."
                : receiver.enabled
                  ? `On. This opens ${reach}`
                  : `Off. Turning this on opens ${reach}`}
            </SettingsRowDescription>
            {problem ? (
              <p role="alert" className="m-0 text-xs text-destructive">
                {problem}
              </p>
            ) : null}
          </SettingsRowCopy>
          {receiver.managed ? null : (
            <ToggleSwitch
              label="Receive webhooks"
              checked={receiver.enabled}
              disabled={busy}
              onChange={() => void toggle()}
            />
          )}
        </SettingsRow>
      </SettingsCard>
    </SettingsGroup>
  );
}

/** A webhook's address and secret. The secret is shown only right after it is created here. */
export function WebhookAccess({
  trigger,
  receiver,
  controller,
  format,
}: {
  trigger: Trigger;
  receiver: WebhookReceiverView;
  controller: TriggersController;
  format: (time: string) => string;
}) {
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function rotate() {
    setBusy(true);
    setSecret(null);
    const result = await controller.rotateWebhookSecret(trigger.id);
    setSecret(result.secret ?? null);
    setError(result.error ?? null);
    setBusy(false);
  }

  return (
    <div className="flex flex-col gap-3 px-3.5 pb-3 text-xs">
      <div>
        <span className="text-dim">Address</span>
        <CopyField label="address" value={`${receiver.baseUrl}${trigger.id}`} />
        <p className="m-0 mt-1.5 leading-relaxed text-faint">
          With a proxy or Tailscale Funnel in front, replace {new URL(receiver.baseUrl).origin} with its public address.
        </p>
      </div>
      {secret ? (
        <div role="group" aria-label="New secret" className="rounded-md border border-border bg-muted/40 p-3">
          <p className="m-0 font-medium">Copy this secret now. You will not see this again.</p>
          <CopyField label="secret" value={secret} />
          <p className="m-0 mt-1.5 leading-relaxed text-dim">
            Send it with each delivery in the header <code>Authorization: Bearer</code>, followed by the secret.
          </p>
          <Button className="mt-2" size="sm" variant="outline" onClick={() => setSecret(null)}>
            Done
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="min-w-[200px] flex-1 text-dim">
            {trigger.webhookSecretAt
              ? `Secret created ${format(trigger.webhookSecretAt)}`
              : "No secret yet. Deliveries are refused until you create one."}
          </span>
          {trigger.webhookSecretAt ? (
            <ConfirmAction
              label="Replace secret"
              confirmLabel="Replace secret"
              variant="outline"
              disabled={busy}
              description="The current secret stops working at once. Update every system that uses it."
              onConfirm={() => void rotate()}
            />
          ) : (
            <Button size="sm" disabled={busy} onClick={() => void rotate()}>
              Create secret
            </Button>
          )}
        </div>
      )}
      {error ? (
        <p role="alert" className="m-0 text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function CopyField({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-1 flex items-center gap-2 rounded-md border border-border bg-card py-1 pr-1 pl-2.5">
      <code className="min-w-0 flex-1 [overflow-wrap:anywhere]">{value}</code>
      <Button
        size="sm"
        variant="ghost"
        aria-label={copied ? `Copied ${label}` : `Copy ${label}`}
        onClick={() => void copyText(value).then(setCopied)}
      >
        {copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}
