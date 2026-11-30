import { useEffect, useState } from "react";

import {
  commandsEnabled,
  type ExecutionMode,
  type SaveWispExecutionRequest,
  type WispExecutionView,
} from "../../shared/execution";
import { Button } from "@/components/ui/button";
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldTitle } from "@/components/ui/field";
import { FormStatus } from "@/components/ui/form-status";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { useTransientMessage } from "@/hooks/use-transient-message";

/** The Commands & browser section of a Wisp's settings (ADR 052). */
export function WispExecutionSettings({ conversationId }: { conversationId: string }) {
  return <ExecutionPanel key={conversationId} conversationId={conversationId} />;
}

function ExecutionPanel({ conversationId }: { conversationId: string }) {
  const [view, setView] = useState<WispExecutionView | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useTransientMessage();
  const [loadRequest, setLoadRequest] = useState({ conversationId });

  useEffect(() => {
    let active = true;
    setError("");
    void window.wisp
      .getWispExecution(loadRequest)
      .then((result) => {
        if (!active) return;
        if (!result.ok) {
          setError(result.error.message);
          return;
        }
        setView(result.value);
      })
      .catch(() => {
        if (active) setError("Could not load command settings.");
      });
    return () => {
      active = false;
    };
  }, [loadRequest]);

  async function save(changes: Partial<Omit<SaveWispExecutionRequest, "conversationId">>, done: string) {
    if (!view) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const result = await window.wisp.saveWispExecution({
        conversationId,
        mode: view.mode,
        image: null,
        localNetwork: view.localNetwork,
        browser: view.browser,
        ...changes,
      });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setView(result.value);
      setNotice(done);
    } catch {
      setError("Could not save command settings.");
    } finally {
      setSaving(false);
    }
  }

  if (!view) {
    return error ? (
      <div className="flex flex-col items-start gap-2">
        <FieldError>{error}</FieldError>
        <Button variant="outline" size="sm" onClick={() => setLoadRequest({ conversationId })}>
          Retry
        </Button>
      </div>
    ) : (
      <FormStatus pending="Loading command settings…" />
    );
  }
  const commands = commandsEnabled(view.mode);
  return (
    <FieldGroup className="gap-3">
      <Field orientation="horizontal">
        <FieldContent>
          <FieldTitle>Run commands</FieldTitle>
          <FieldDescription>
            Lets this Wisp run shell commands such as git, builds, and tests directly on the server in its working
            directory, using the server's installed tools, SSH keys, and network.
          </FieldDescription>
        </FieldContent>
        <ToggleSwitch
          label="Run commands"
          checked={commands}
          disabled={saving}
          onChange={() => {
            const nextMode: ExecutionMode = commands ? "off" : "host";
            void save(
              { mode: nextMode },
              nextMode === "off" ? "Commands turned off." : "This Wisp can now run commands.",
            );
          }}
        />
      </Field>
      <Field orientation="horizontal">
        <FieldContent>
          <FieldTitle>Use a browser</FieldTitle>
          <FieldDescription>
            Opens pages in a headless browser container to follow links and fill in forms. Submitting forms and typing
            passwords ask you first unless Allow everything is on.
          </FieldDescription>
        </FieldContent>
        <ToggleSwitch
          label="Use a browser"
          checked={view.browser}
          disabled={saving || (!view.runtime.available && !view.browser)}
          onChange={() =>
            void save(
              { browser: !view.browser },
              view.browser ? "Browser turned off." : "This Wisp can now use a browser.",
            )
          }
        />
      </Field>
      {!view.runtime.available ? <FieldError>{view.runtime.message}</FieldError> : null}
      {view.browser ? (
        <Field orientation="horizontal">
          <FieldContent>
            <FieldTitle>Allow local network (browser)</FieldTitle>
            <FieldDescription>
              {view.localNetwork
                ? "The browser can reach devices and services on the server's network, such as a router or a NAS."
                : "The browser reaches the internet through a proxy that blocks local and private addresses. Changing this recreates its container."}
            </FieldDescription>
          </FieldContent>
          <ToggleSwitch
            label="Allow local network"
            checked={view.localNetwork}
            disabled={saving}
            onChange={() =>
              void save(
                { localNetwork: !view.localNetwork },
                view.localNetwork ? "Local network blocked." : "Local network allowed.",
              )
            }
          />
        </Field>
      ) : null}
      <FormStatus error={error} notice={notice} />
    </FieldGroup>
  );
}
