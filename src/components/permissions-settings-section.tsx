import type { ReactNode } from "react";

import { SettingsCard, SettingsGroup } from "@/components/settings/settings-primitives";
import { SettingsPanelTitle } from "@/components/settings/settings-scope";
import { WispExecutionSettings } from "@/components/wisp-execution-settings";
import { WispPluginSettings } from "@/components/wisp-plugin-settings";
import type { IntegrationSettingsTarget } from "@/lib/plugin-access";

/** What the Wisp may use, and what it may do without asking. */
export function PermissionsSettingsSection({
  conversationId,
  onOpenSettings,
}: {
  /** The Wisp's conversation; undefined while it loads. */
  conversationId: string | undefined;
  onOpenSettings: (target: IntegrationSettingsTarget) => void;
}) {
  let content: ReactNode = (
    <p role="status" className="text-sm text-dim">
      Loading permissions…
    </p>
  );
  if (conversationId) {
    content = (
      <div className="animate-panel-in">
        <SettingsGroup label="Commands & browser" className="mb-5">
          <SettingsCard className="px-3.5 py-3.5">
            <WispExecutionSettings conversationId={conversationId} />
          </SettingsCard>
        </SettingsGroup>
        <WispPluginSettings conversationId={conversationId} onOpenSettings={onOpenSettings} />
      </div>
    );
  }
  return (
    <section
      className="overflow-y-auto px-[30px] py-6 max-[620px]:px-4 max-[620px]:py-5 [&>*]:max-w-[760px]"
      id="permissions-settings-panel"
      aria-labelledby="permissions-settings-title"
    >
      <SettingsPanelTitle id="permissions-settings-title" scope="environment">
        Permissions
      </SettingsPanelTitle>
      <p className="mb-4 text-xs leading-relaxed text-dim">
        What your Wisp can use, and what it can do without asking you. It starts with no access.
      </p>
      {content}
    </section>
  );
}
