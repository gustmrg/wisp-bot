import { WISP_IPC_CHANNELS } from "../../shared/contracts.js";
import type { WorkspaceService } from "../workspace-service.js";
import { registerGuardedHandlers, type HandlerRouter, type SenderAuthorizer } from "./guarded-handlers.js";
import {
  parseAddWorkspaceProjectRequest,
  parseBrowserScreenshotRequest,
  parseConversationRequest,
  parseImportSkillRequest,
  parseOpenWorkspaceProjectFolderRequest,
  parseRemoveWorkspaceProjectRequest,
  parseSearchWorkspaceFilesRequest,
  parseSetWorkspaceProjectDirectoryRequest,
  parseSetWorkspaceQuotaRequest,
  parseSkillRequest,
} from "../validators.js";

export function registerWorkspaceHandlers(
  router: HandlerRouter,
  service: WorkspaceService,
  authorizeSender: SenderAuthorizer,
): { dispose: () => void } {
  return registerGuardedHandlers(router, authorizeSender, [
    [WISP_IPC_CHANNELS.getWorkspace, (payload) => service.getView(parseConversationRequest(payload).conversationId)],
    [
      WISP_IPC_CHANNELS.setWorkspaceQuota,
      (payload) => {
        const { conversationId, quotaBytes } = parseSetWorkspaceQuotaRequest(payload);
        return service.setQuota(conversationId, quotaBytes);
      },
    ],
    [
      WISP_IPC_CHANNELS.setWorkspaceProjectDirectory,
      (payload) => {
        const { conversationId, projectDirectory } = parseSetWorkspaceProjectDirectoryRequest(payload);
        return service.setProjectDirectory(conversationId, projectDirectory);
      },
    ],
    [
      WISP_IPC_CHANNELS.pickWorkspaceProjectDirectory,
      (payload) => service.pickProjectDirectory(parseConversationRequest(payload).conversationId),
    ],
    [
      WISP_IPC_CHANNELS.addWorkspaceProject,
      (payload) => {
        const { conversationId, directory, name } = parseAddWorkspaceProjectRequest(payload);
        return service.addProject(conversationId, directory, name);
      },
    ],
    [
      WISP_IPC_CHANNELS.pickWorkspaceProject,
      (payload) => service.pickProject(parseConversationRequest(payload).conversationId),
    ],
    [
      WISP_IPC_CHANNELS.removeWorkspaceProject,
      (payload) => {
        const { conversationId, projectId } = parseRemoveWorkspaceProjectRequest(payload);
        return service.removeProject(conversationId, projectId);
      },
    ],
    [
      WISP_IPC_CHANNELS.openWorkspaceProjectFolder,
      async (payload) => {
        const { conversationId, projectId } = parseOpenWorkspaceProjectFolderRequest(payload);
        await service.openProjectFolder(conversationId, projectId);
        return {};
      },
    ],
    [
      WISP_IPC_CHANNELS.openWorkspaceFolder,
      async (payload) => {
        await service.openWorkspace(parseConversationRequest(payload).conversationId);
        return {};
      },
    ],
    [
      WISP_IPC_CHANNELS.openSkillsFolder,
      async (payload) => {
        await service.openSkills(parseConversationRequest(payload).conversationId);
        return {};
      },
    ],
    [
      WISP_IPC_CHANNELS.attachWorkspaceFiles,
      (payload) => service.attach(parseConversationRequest(payload).conversationId),
    ],
    [
      WISP_IPC_CHANNELS.searchWorkspaceFiles,
      (payload) => service.searchFiles(parseSearchWorkspaceFilesRequest(payload)),
    ],
    [
      WISP_IPC_CHANNELS.getBrowserScreenshot,
      (payload) => service.readBrowserScreenshot(parseBrowserScreenshotRequest(payload)),
    ],
    [WISP_IPC_CHANNELS.listSkills, (payload) => service.listSkills(parseConversationRequest(payload).conversationId)],
    [
      WISP_IPC_CHANNELS.deleteSkill,
      (payload) => {
        const { conversationId, name } = parseSkillRequest(payload);
        return service.deleteSkill(conversationId, name);
      },
    ],
    [WISP_IPC_CHANNELS.importSkill, (payload) => service.importSkill(parseImportSkillRequest(payload))],
  ]);
}
