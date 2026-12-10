import { WISP_IPC_CHANNELS } from "../../shared/contracts.js";
import type { TriggerScheduler } from "../trigger-scheduler.js";
import { parseSetTriggerMemoryRequest, parseTriggerRequest } from "../validators.js";
import { registerGuardedHandlers, type HandlerRouter, type SenderAuthorizer } from "./guarded-handlers.js";

/**
 * The Automations triggers list: people see, pause, resume, check now, delete,
 * and toggle memory on triggers; only Wisps create or change what they watch.
 */
export function registerTriggerHandlers(
  router: HandlerRouter,
  triggers: TriggerScheduler,
  authorizeSender: SenderAuthorizer,
): { dispose: () => void } {
  const triggerIdOf = (payload: unknown) => parseTriggerRequest(payload).triggerId;
  return registerGuardedHandlers(router, authorizeSender, [
    [WISP_IPC_CHANNELS.getTriggers, () => triggers.getView()],
    [WISP_IPC_CHANNELS.getTriggerRuns, (payload) => triggers.listRuns(triggerIdOf(payload))],
    [
      WISP_IPC_CHANNELS.pauseTrigger,
      async (payload) => {
        await triggers.pause(triggerIdOf(payload));
        return triggers.getView();
      },
    ],
    [
      WISP_IPC_CHANNELS.resumeTrigger,
      async (payload) => {
        await triggers.resume(triggerIdOf(payload));
        return triggers.getView();
      },
    ],
    [
      WISP_IPC_CHANNELS.checkTriggerNow,
      async (payload) => {
        await triggers.checkNow(triggerIdOf(payload));
        return triggers.getView();
      },
    ],
    [
      WISP_IPC_CHANNELS.setTriggerMemory,
      async (payload) => {
        const { triggerId, useMemory } = parseSetTriggerMemoryRequest(payload);
        await triggers.setMemory(triggerId, useMemory);
        return triggers.getView();
      },
    ],
    [
      WISP_IPC_CHANNELS.deleteTrigger,
      async (payload) => {
        await triggers.delete(triggerIdOf(payload));
        return triggers.getView();
      },
    ],
  ]);
}
