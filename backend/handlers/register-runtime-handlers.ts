import { WISP_IPC_CHANNELS } from "../../shared/contracts.js";
import { taskRequest } from "../background-tasks.js";
import { WispBackendError } from "../backend-error.js";
import { registerGuardedHandlers } from "./guarded-handlers.js";
import type { BackendRuntime } from "../runtime.js";
import type { HandlerRouter, SenderAuthorizer } from "./guarded-handlers.js";
import { registerAgentHandlers } from "./register-agent-handlers.js";
import { registerConversationHandlers } from "./register-conversation-handlers.js";
import { registerExecutionHandlers } from "./register-execution-handlers.js";
import { registerMcpHandlers } from "./register-mcp-handlers.js";
import { registerJobHandlers } from "./register-job-handlers.js";
import { registerTriggerHandlers } from "./register-trigger-handlers.js";
import { registerMessageQueueHandlers } from "./register-message-queue-handlers.js";
import { registerModelSettingsHandlers } from "./register-model-settings-handlers.js";
import { registerPluginHandlers } from "./register-plugin-handlers.js";
import { registerRuntimeEventHandlers } from "./register-runtime-event-handlers.js";
import { registerScheduledMessageHandlers } from "./register-scheduled-message-handlers.js";
import { registerSessionReportHandlers } from "./register-session-report-handlers.js";
import { registerStorageHandlers } from "./register-storage-handlers.js";
import { registerTemplateHandlers } from "./register-template-handlers.js";
import { registerToolPolicyHandlers } from "./register-tool-policy-handlers.js";
import { registerVoiceHandlers } from "./register-voice-handlers.js";
import { registerWhatsAppHandlers } from "./register-whatsapp-handlers.js";
import { registerWorkspaceHandlers } from "./register-workspace-handlers.js";

/**
 * Registers every runtime operation a client can call, whatever the transport.
 * Hosts add their own operations (updates, launch at login) separately.
 */
export function registerRuntimeHandlers(
  router: HandlerRouter,
  runtime: BackendRuntime,
  authorizeSender: SenderAuthorizer,
): { dispose: () => void } {
  const { conversations } = runtime;
  const registrations = [
    registerGuardedHandlers(router, authorizeSender, [
      [
        WISP_IPC_CHANNELS.backgroundTask,
        async (payload) => {
          const parsed = taskRequest.safeParse(payload);
          if (!parsed.success) throw new WispBackendError("invalid_request", "Invalid background task.");
          const request = parsed.data;
          if (request.action === "start")
            await runtime.tasks.start(
              request.conversationId,
              { title: request.text.slice(0, 100), instructions: request.text },
              true,
            );
          else runtime.tasks.stop(request.conversationId, request.taskId);
          return {};
        },
      ],
    ]),
    registerToolPolicyHandlers(router, runtime.toolAuthorization, authorizeSender),
    registerPluginHandlers(router, runtime.plugins, authorizeSender),
    registerMcpHandlers(router, runtime.mcp, authorizeSender),
    registerModelSettingsHandlers(router, runtime.models, authorizeSender, (selection) =>
      conversations.applyModel(selection),
    ),
    registerSessionReportHandlers(router, runtime.sessionReports, authorizeSender),
    registerRuntimeEventHandlers(
      router,
      runtime.runtimeEvents,
      {
        isRunning: (id) => runtime.registry.has(id),
        receive: (id, file, content) => runtime.workspace.receive(id, file, content),
      },
      authorizeSender,
    ),
    registerWorkspaceHandlers(router, runtime.workspace, authorizeSender),
    registerExecutionHandlers(router, runtime.execution, runtime.workspace, authorizeSender),
    registerWhatsAppHandlers(router, runtime.whatsapp, authorizeSender),
    registerStorageHandlers(router, runtime.storage, authorizeSender),
    registerTemplateHandlers(router, runtime.templates, authorizeSender),
    // A key added for voice input can make the saved chat model usable, so Wisps re-apply it.
    registerVoiceHandlers(router, runtime.transcription, authorizeSender, () => runtime.reapplySavedModel()),
    registerConversationHandlers(router, conversations, authorizeSender),
    registerScheduledMessageHandlers(router, runtime.scheduledMessages, authorizeSender),
    registerMessageQueueHandlers(router, runtime.messageQueue, authorizeSender),
    registerJobHandlers(router, runtime.jobs, authorizeSender),
    registerTriggerHandlers(router, runtime.triggers, runtime.webhooks, authorizeSender),
    registerAgentHandlers(
      router,
      runtime.registry,
      authorizeSender,
      (id, model) => runtime.applyConversationModel(id, model),
      (id, fallback) => runtime.applyConversationFallback(id, fallback),
      (id) => runtime.abortConversation(id),
      (id) => runtime.getConversationModel(id),
    ),
  ];
  return {
    dispose: () => {
      for (const registration of registrations) registration.dispose();
    },
  };
}
