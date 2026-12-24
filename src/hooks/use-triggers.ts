import { useCallback, useEffect, useState } from "react";

import { useWispApi } from "@/lib/environment-api";
import type { BackendResult } from "../../shared/contracts";
import type { Trigger, TriggerRun, TriggersView, WebhookReceiverView } from "../../shared/triggers";

export interface TriggersController {
  /** False until the backend answers, and when it could not. */
  available: boolean;
  /** Every trigger of every Wisp, soonest next poll first. */
  triggers: ReadonlyArray<Trigger>;
  /** Absent on servers from before webhooks. */
  webhookReceiver?: WebhookReceiverView;
  /** Each resolves with an error message, or null when it worked. */
  pause: (triggerId: string) => Promise<string | null>;
  resume: (triggerId: string) => Promise<string | null>;
  checkNow: (triggerId: string) => Promise<string | null>;
  remove: (triggerId: string) => Promise<string | null>;
  setMemory: (triggerId: string, useMemory: boolean) => Promise<string | null>;
  setWebhookReceiver: (enabled: boolean) => Promise<string | null>;
  /** Resolves with the webhook's new secret, which is never available again, or an error message. */
  rotateWebhookSecret: (triggerId: string) => Promise<{ secret?: string; error?: string }>;
  /** A trigger's recent event runs, newest first, or an error message. */
  loadRuns: (triggerId: string) => Promise<ReadonlyArray<TriggerRun> | string>;
}

/** The backend's event triggers, kept current by its change events. */
export function useTriggers(): TriggersController {
  const api = useWispApi();
  const [available, setAvailable] = useState(false);
  const [{ triggers, webhookReceiver }, setView] = useState<TriggersView>({ triggers: [] });

  useEffect(() => {
    let cancelled = false;
    const unsubscribe = api.subscribeToTriggers((view) => {
      setAvailable(true);
      setView(view);
    });
    void api.getTriggers().then(
      (result) => {
        if (cancelled) return;
        setAvailable(result.ok);
        if (result.ok) setView(result.value);
      },
      () => {
        if (!cancelled) setAvailable(false);
      },
    );
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [api]);

  const run = useCallback(async (call: () => Promise<BackendResult<TriggersView>>) => {
    try {
      const result = await call();
      if (!result.ok) return result.error.message;
      setView(result.value);
      return null;
    } catch {
      return "The trigger could not be changed.";
    }
  }, []);

  const pause = useCallback((triggerId: string) => run(() => api.pauseTrigger({ triggerId })), [api, run]);
  const resume = useCallback((triggerId: string) => run(() => api.resumeTrigger({ triggerId })), [api, run]);
  const checkNow = useCallback((triggerId: string) => run(() => api.checkTriggerNow({ triggerId })), [api, run]);
  const remove = useCallback((triggerId: string) => run(() => api.deleteTrigger({ triggerId })), [api, run]);
  const setMemory = useCallback(
    (triggerId: string, useMemory: boolean) => run(() => api.setTriggerMemory({ triggerId, useMemory })),
    [api, run],
  );
  const setWebhookReceiver = useCallback(
    (enabled: boolean) => run(() => api.setWebhookReceiver({ enabled })),
    [api, run],
  );
  const rotateWebhookSecret = useCallback(
    async (triggerId: string) => {
      try {
        const result = await api.rotateWebhookSecret({ triggerId });
        return result.ok ? { secret: result.value.secret } : { error: result.error.message };
      } catch {
        return { error: "The secret could not be created." };
      }
    },
    [api],
  );
  const loadRuns = useCallback(
    async (triggerId: string) => {
      try {
        const result = await api.getTriggerRuns({ triggerId });
        return result.ok ? result.value.runs : result.error.message;
      } catch {
        return "The trigger's runs could not be loaded.";
      }
    },
    [api],
  );

  return {
    available,
    triggers,
    ...(webhookReceiver ? { webhookReceiver } : {}),
    pause,
    resume,
    checkNow,
    remove,
    setMemory,
    setWebhookReceiver,
    rotateWebhookSecret,
    loadRuns,
  };
}
