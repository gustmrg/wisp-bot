import { useCallback, useEffect, useState } from "react";

import { useWispApi } from "@/lib/environment-api";
import type { BackendResult } from "../../shared/contracts";
import type { Trigger, TriggerRun, TriggersView } from "../../shared/triggers";

export interface TriggersController {
  /** False until the backend answers, and when it could not. */
  available: boolean;
  /** Every trigger of every Wisp, soonest next poll first. */
  triggers: ReadonlyArray<Trigger>;
  /** Each resolves with an error message, or null when it worked. */
  pause: (triggerId: string) => Promise<string | null>;
  resume: (triggerId: string) => Promise<string | null>;
  checkNow: (triggerId: string) => Promise<string | null>;
  remove: (triggerId: string) => Promise<string | null>;
  setMemory: (triggerId: string, useMemory: boolean) => Promise<string | null>;
  /** A trigger's recent event runs, newest first, or an error message. */
  loadRuns: (triggerId: string) => Promise<ReadonlyArray<TriggerRun> | string>;
}

/** The backend's plugin polling triggers, kept current by its change events. */
export function useTriggers(): TriggersController {
  const api = useWispApi();
  const [available, setAvailable] = useState(false);
  const [triggers, setTriggers] = useState<ReadonlyArray<Trigger>>([]);

  useEffect(() => {
    let cancelled = false;
    const unsubscribe = api.subscribeToTriggers((view) => {
      setAvailable(true);
      setTriggers(view.triggers);
    });
    void api.getTriggers().then(
      (result) => {
        if (cancelled) return;
        setAvailable(result.ok);
        if (result.ok) setTriggers(result.value.triggers);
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
      setTriggers(result.value.triggers);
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

  return { available, triggers, pause, resume, checkNow, remove, setMemory, loadRuns };
}
