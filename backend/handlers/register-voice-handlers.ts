import { WISP_IPC_CHANNELS } from "../../shared/contracts.js";
import type { TranscriptionService } from "../transcription-service.js";
import { registerGuardedHandlers, type HandlerRouter, type SenderAuthorizer } from "./guarded-handlers.js";
import {
  parseRemoveVoiceCredentialRequest,
  parseSaveCallCredentialRequest,
  parsePreviewCallVoiceRequest,
  parseSaveCallVoiceRequest,
  parseSaveVoiceCredentialRequest,
  parseTranscribeAudioRequest,
} from "../validators.js";

export function registerVoiceHandlers(
  router: HandlerRouter,
  service: TranscriptionService,
  authorizeSender: SenderAuthorizer,
  onCredentialChange?: () => Promise<void>,
): { dispose: () => void } {
  return registerGuardedHandlers(router, authorizeSender, [
    [WISP_IPC_CHANNELS.getVoiceSettings, () => service.getView()],
    [
      WISP_IPC_CHANNELS.saveVoiceCredential,
      async (payload) => {
        const view = await service.saveCredential(parseSaveVoiceCredentialRequest(payload));
        await onCredentialChange?.();
        return view;
      },
    ],
    [
      WISP_IPC_CHANNELS.removeVoiceCredential,
      async (payload) => {
        const view = await service.removeCredential(parseRemoveVoiceCredentialRequest(payload));
        await onCredentialChange?.();
        return view;
      },
    ],
    [WISP_IPC_CHANNELS.transcribeAudio, (payload) => service.transcribe(parseTranscribeAudioRequest(payload))],
    [
      WISP_IPC_CHANNELS.saveCallCredential,
      (payload) => service.saveCallCredential(parseSaveCallCredentialRequest(payload)),
    ],
    [WISP_IPC_CHANNELS.removeCallCredential, () => service.removeCallCredential()],
    [WISP_IPC_CHANNELS.listCallVoices, () => service.listCallVoices()],
    [WISP_IPC_CHANNELS.saveCallVoice, (payload) => service.saveCallVoice(parseSaveCallVoiceRequest(payload))],
    [WISP_IPC_CHANNELS.previewCallVoice, (payload) => service.previewCallVoice(parsePreviewCallVoiceRequest(payload))],
  ]);
}
