import { useEffect, useState } from "react";

import type { CircleExecutionView } from "../../shared/execution";
import type { Wisp } from "@/chat-data";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldTitle } from "@/components/ui/field";
import { FormStatus } from "@/components/ui/form-status";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { useTransientMessage } from "@/hooks/use-transient-message";

/** Whether a circle's members may run commands in its workspace (ADR 052). Turning it on asks first. */
export function CircleExecutionSettings({
  conversationId,
  members,
}: {
  conversationId: string;
  members: ReadonlyArray<Wisp>;
}) {
  const [view, setView] = useState<CircleExecutionView | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useTransientMessage();

  useEffect(() => {
    let active = true;
    setError("");
    void Promise.resolve()
      .then(() => window.wisp.getCircleExecution({ conversationId }))
      .then((result) => {
        if (!active) return;
        if (result.ok) setView(result.value);
        else setError(result.error.message);
      })
      .catch(() => {
        if (active) setError("Could not load command settings.");
      });
    return () => {
      active = false;
    };
  }, [conversationId]);

  async function save(commands: boolean) {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const result = await window.wisp.saveCircleExecution({ conversationId, commands });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setView(result.value);
      setNotice(result.value.commands ? "Members can now run commands here." : "Commands turned off in this circle.");
    } catch {
      setError("Could not save command settings.");
    } finally {
      setSaving(false);
    }
  }

  if (!view) return error ? <FieldError>{error}</FieldError> : <FormStatus pending="Loading command settings…" />;
  const able = members.filter(({ id }) => view.memberIdsWithCommands.includes(id)).map(({ name }) => name);
  return (
    <FieldGroup className="gap-3">
      <Field orientation="horizontal">
        <FieldContent>
          <FieldTitle>Run commands</FieldTitle>
          <FieldDescription>
            Lets members run shell commands such as git, builds, and tests directly on the server in this circle's
            shared workspace.
          </FieldDescription>
        </FieldContent>
        <ToggleSwitch
          label="Run commands in this circle"
          checked={view.commands}
          disabled={saving}
          onChange={() => (view.commands ? void save(false) : setConfirming(true))}
        />
      </Field>
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Turn on commands in this circle?</DialogTitle>
            <DialogDescription>
              Every member whose own Run commands setting is on can then run shell commands here. They run directly on
              the server as its user, with its SSH keys, git access, and network, in this circle's shared workspace.
              Members share files and background processes, so one can change what another runs. Turn this on only for
              Wisps you trust together, working on repositories you trust.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
            <DialogClose render={<Button type="button" onClick={() => void save(true)} />}>
              Turn on commands
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <FieldDescription>
        Turn this on only for Wisps you trust together. Members share the same files and background processes (such as
        dev servers on localhost) on the server.
      </FieldDescription>
      {view.commands ? (
        <FieldDescription>
          {able.length
            ? `Can run commands here: ${able.join(", ")}.`
            : "No member can run commands yet. Turn on Run commands in each Wisp's settings."}
        </FieldDescription>
      ) : null}
      <FormStatus error={error} notice={notice} />
    </FieldGroup>
  );
}
