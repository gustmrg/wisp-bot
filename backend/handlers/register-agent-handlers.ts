import type { ContextView } from "../../shared/context-policy.js";

import {
  WISP_IPC_CHANNELS,
  type AbortConversationView,
  type BackendResult,
  type ConversationModelView,
  type EmptyResult,
} from "../../shared/contracts.js";
import type { AgentRegistry } from "../agent-registry.js";
import {
  registerAuthorizedHandlers,
  toBackendResult as toResult,
  type HandlerRouter,
  type SenderAuthorizer,
} from "./guarded-handlers.js";
import { parseContextRequest, parseConversationRequest, parseSendMessageRequest } from "../validators.js";

const emptyValue: Record<string, never> = {};

export class AgentIpcController {
  private readonly registry: AgentRegistry;

  constructor(
    registry: AgentRegistry,
    private readonly stop: (id: string) => Promise<AbortConversationView> = async (id) => {
      await registry.abort(id);
      return { followUps: [] };
    },
    private readonly loadModel: (id: string) => Promise<ConversationModelView> = async (id) =>
      registry.getModelView(id),
  ) {
    this.registry = registry;
  }

  async start(payload: unknown): Promise<EmptyResult> {
    return toResult(async () => {
      const { conversationId } = parseConversationRequest(payload);
      this.registry.get(conversationId);
      return emptyValue;
    });
  }

  async send(payload: unknown): Promise<EmptyResult> {
    return toResult(async () => {
      const request = parseSendMessageRequest(payload);
      this.registry.dispatch(request);
      return emptyValue;
    });
  }

  async abort(payload: unknown): Promise<BackendResult<AbortConversationView>> {
    return toResult(async () => {
      const { conversationId } = parseConversationRequest(payload);
      return this.stop(conversationId);
    });
  }

  async manageContext(payload: unknown): Promise<BackendResult<ContextView>> {
    return toResult(() => this.registry.manageContext(parseContextRequest(payload)));
  }

  async getModel(payload: unknown): Promise<BackendResult<ConversationModelView>> {
    return toResult(() => this.loadModel(parseConversationRequest(payload).conversationId));
  }

  async dispose(payload: unknown): Promise<EmptyResult> {
    return toResult(async () => {
      const { conversationId } = parseConversationRequest(payload);
      await this.registry.delete(conversationId);
      return emptyValue;
    });
  }
}

export function registerAgentHandlers(
  router: HandlerRouter,
  registry: AgentRegistry,
  authorizeSender: SenderAuthorizer,
  stop?: (id: string) => Promise<AbortConversationView>,
  loadModel?: (id: string) => Promise<ConversationModelView>,
): { dispose: () => void } {
  const controller = new AgentIpcController(registry, stop, loadModel);
  // The controller already returns BackendResults, so only the sender check is added here.
  return registerAuthorizedHandlers(router, authorizeSender, [
    [WISP_IPC_CHANNELS.startConversation, (payload) => controller.start(payload)],
    [WISP_IPC_CHANNELS.sendMessage, (payload) => controller.send(payload)],
    [WISP_IPC_CHANNELS.abortConversation, (payload) => controller.abort(payload)],
    [WISP_IPC_CHANNELS.manageContext, (payload) => controller.manageContext(payload)],
    [WISP_IPC_CHANNELS.getConversationModel, (payload) => controller.getModel(payload)],
    [WISP_IPC_CHANNELS.disposeConversation, (payload) => controller.dispose(payload)],
  ]);
}
