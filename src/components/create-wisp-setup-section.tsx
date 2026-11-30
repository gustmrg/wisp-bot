import type { WispApi } from "../../shared/contracts";
import { commandsEnabled, type ExecutionMode, type WispSetupView } from "../../shared/execution";
import {
  SettingsCard,
  SettingsRow,
  SettingsRowCopy,
  SettingsRowDescription,
  SettingsRowTitle,
} from "@/components/settings/settings-primitives";
import { FormStatus } from "@/components/ui/form-status";
import { Input } from "@/components/ui/input";
import { ToggleSwitch } from "@/components/ui/toggle-switch";

/** What a new Wisp is given besides its profile and model. */
export interface WispSetupDraft {
  executionMode: ExecutionMode;
  /** Optional absolute folder on the server to bind as this Wisp's project directory. */
  projectDirectory: string;
}

export const DEFAULT_WISP_SETUP: WispSetupDraft = { executionMode: "off", projectDirectory: "" };

/**
 * Applies the setup to a Wisp that was just created. Resolves with what could
 * not be applied, as a sentence fragment, or an empty string when all of it was.
 */
export async function applyWispSetup(
  conversationId: string,
  setup: WispSetupDraft,
  api: WispApi = window.wisp,
): Promise<string> {
  const failures: string[] = [];
  const projectDirectory = setup.projectDirectory.trim();
  if (projectDirectory) {
    const result = await api.setWorkspaceProjectDirectory({ conversationId, projectDirectory }).catch(() => null);
    if (!result?.ok) failures.push(`its project folder (${result ? result.error.message : "no answer"})`);
  }
  if (setup.executionMode !== DEFAULT_WISP_SETUP.executionMode) {
    const result = await api
      .saveWispExecution({ conversationId, mode: setup.executionMode, image: null, localNetwork: false })
      .catch(() => null);
    if (!result?.ok) failures.push(`its commands (${result ? result.error.message : "no answer"})`);
  }
  return failures.join(" and ");
}

interface CreateWispSetupSectionProps {
  view: WispSetupView | null;
  /** Why the view could not be loaded. */
  loadError: string;
  draft: WispSetupDraft;
  onChange: (draft: WispSetupDraft) => void;
}

/** Project folder and commands: the step that gives a new Wisp somewhere to work. */
export function CreateWispSetupSection({ view, loadError, draft, onChange }: CreateWispSetupSectionProps) {
  if (!view) return <FormStatus pending="Checking the server…" error={loadError} />;
  const commands = commandsEnabled(draft.executionMode);
  return (
    <SettingsCard>
      <div className="space-y-1.5 p-[11px]">
        <SettingsRowTitle htmlFor="create-wisp-project-directory">Project folder (optional)</SettingsRowTitle>
        <SettingsRowDescription>
          Bind this Wisp to an existing folder on the server to work directly in a repository and load its AGENTS.md or
          CLAUDE.md. Leave blank to use a private managed workspace.
        </SettingsRowDescription>
        <Input
          id="create-wisp-project-directory"
          value={draft.projectDirectory}
          onChange={(event) => onChange({ ...draft, projectDirectory: event.target.value })}
          placeholder="/path/to/project"
          className="font-mono text-xs"
        />
      </div>
      <SettingsRow className="min-h-0 p-[11px]">
        <SettingsRowCopy>
          <SettingsRowTitle>Run commands</SettingsRowTitle>
          <SettingsRowDescription>
            Lets this Wisp run shell commands such as git, builds, and tests directly on the server in its workspace.
          </SettingsRowDescription>
        </SettingsRowCopy>
        <ToggleSwitch
          checked={commands}
          label="Run commands"
          onChange={() => onChange({ ...draft, executionMode: commands ? "off" : "host" })}
        />
      </SettingsRow>
    </SettingsCard>
  );
}
