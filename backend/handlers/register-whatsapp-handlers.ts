import { WISP_IPC_CHANNELS } from "../../shared/contracts.js";
import {
  parseConversationRequest,
  parseSaveWispWhatsAppAllowlistRequest,
  parseStartWispWhatsAppPairingRequest,
} from "../validators.js";
import type { WhatsAppService } from "../whatsapp-service.js";
import { registerGuardedHandlers, type HandlerRouter, type SenderAuthorizer } from "./guarded-handlers.js";

export function registerWhatsAppHandlers(
  router: HandlerRouter,
  service: WhatsAppService,
  authorizeSender: SenderAuthorizer,
): { dispose: () => void } {
  return registerGuardedHandlers(router, authorizeSender, [
    [
      WISP_IPC_CHANNELS.getWispWhatsApp,
      (payload) => service.getChannel(parseConversationRequest(payload).conversationId),
    ],
    [
      WISP_IPC_CHANNELS.startWispWhatsAppPairing,
      (payload) => service.startPairing(parseStartWispWhatsAppPairingRequest(payload)),
    ],
    [
      WISP_IPC_CHANNELS.cancelWispWhatsAppPairing,
      (payload) => service.cancelPairing(parseConversationRequest(payload).conversationId),
    ],
    [
      WISP_IPC_CHANNELS.disconnectWispWhatsApp,
      (payload) => service.disconnect(parseConversationRequest(payload).conversationId),
    ],
    [
      WISP_IPC_CHANNELS.saveWispWhatsAppAllowlist,
      (payload) => service.saveAllowlist(parseSaveWispWhatsAppAllowlistRequest(payload)),
    ],
  ]);
}
