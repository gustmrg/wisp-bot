import { WISP_IPC_CHANNELS, type ModelSelection } from "../../shared/contracts.js";
import type { ModelService } from "../model-service.js";
import { registerGuardedHandlers, type HandlerRouter, type SenderAuthorizer } from "./guarded-handlers.js";
import {
  parseFinishProviderSignInRequest,
  parseGetAiSettingsRequest,
  parseProviderSignInRequest,
  parseRemoveProviderCredentialRequest,
  parseSaveAiSettingsRequest,
  parseSaveAuxiliaryModelRequest,
  parseSaveFallbackModelRequest,
  parseSaveProviderKeyRequest,
} from "../validators.js";

export function registerModelSettingsHandlers(
  router: HandlerRouter,
  modelService: ModelService,
  authorizeSender: SenderAuthorizer,
  onSelectionChange?: (selection: ModelSelection | null) => Promise<void>,
): { dispose: () => void } {
  return registerGuardedHandlers(router, authorizeSender, [
    [WISP_IPC_CHANNELS.getAiSettings, (payload) => modelService.getView(parseGetAiSettingsRequest(payload))],
    [
      WISP_IPC_CHANNELS.saveAiSettings,
      async (payload) => {
        const view = await modelService.save(parseSaveAiSettingsRequest(payload));
        await onSelectionChange?.(view.selection);
        return view;
      },
    ],
    [
      WISP_IPC_CHANNELS.saveAuxiliaryModel,
      (payload) => {
        const { task, selection } = parseSaveAuxiliaryModelRequest(payload);
        return modelService.saveAuxiliary(task, selection);
      },
    ],
    [
      WISP_IPC_CHANNELS.saveProviderKey,
      (payload) => {
        const { providerId, apiKey } = parseSaveProviderKeyRequest(payload);
        return modelService.saveProviderKey(providerId, apiKey);
      },
    ],
    [
      WISP_IPC_CHANNELS.saveFallbackModel,
      (payload) => modelService.saveFallback(parseSaveFallbackModelRequest(payload).selection),
    ],
    [
      WISP_IPC_CHANNELS.removeProviderCredential,
      async (payload) => {
        const view = await modelService.removeCredential(parseRemoveProviderCredentialRequest(payload).providerId);
        await onSelectionChange?.(view.selection);
        return view;
      },
    ],
    [
      WISP_IPC_CHANNELS.startProviderSignIn,
      (payload) => modelService.startSignIn(parseProviderSignInRequest(payload).providerId),
    ],
    [
      WISP_IPC_CHANNELS.cancelProviderSignIn,
      (payload) => modelService.cancelSignIn(parseProviderSignInRequest(payload).providerId),
    ],
    [WISP_IPC_CHANNELS.updateClaudeCode, () => modelService.updateClaudeCode()],
    [
      WISP_IPC_CHANNELS.finishProviderSignIn,
      (payload) => {
        const { providerId, redirectUrl } = parseFinishProviderSignInRequest(payload);
        return modelService.finishSignIn(providerId, redirectUrl);
      },
    ],
  ]);
}
