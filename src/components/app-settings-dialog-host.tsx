import { forwardRef, useImperativeHandle, useState } from "react";

import type { SettingsPluginId } from "@/lib/plugin-access";

import {
  AppSettingsDialog,
  type AppSettingsDialogProps,
  type SettingsEntrySection,
} from "@/components/app-settings-dialog";

export interface AppSettingsDialogHandle {
  open(section: SettingsEntrySection, pluginId?: SettingsPluginId, environmentId?: string): void;
}

type AppSettingsDialogHostProps = Omit<
  AppSettingsDialogProps,
  "open" | "initialSection" | "initialEnvironmentId" | "initialPluginId" | "onOpenChange"
>;

/**
 * Owns the open state for the settings dialog so that opening or closing it does
 * not re-render the workspace tree the dialog is hosted beside.
 */
export const AppSettingsDialogHost = forwardRef<AppSettingsDialogHandle, AppSettingsDialogHostProps>(
  function AppSettingsDialogHost({ onOpenConversations, ...dialogProps }, ref) {
    const [section, setSection] = useState<SettingsEntrySection | null>(null);
    const [pluginId, setPluginId] = useState<SettingsPluginId | undefined>();
    const [environmentId, setEnvironmentId] = useState<string | undefined>();
    useImperativeHandle(
      ref,
      () => ({
        open: (next, nextPluginId, nextEnvironmentId) => {
          setSection(next);
          setPluginId(nextPluginId);
          setEnvironmentId(nextEnvironmentId);
        },
      }),
      [],
    );
    return (
      <AppSettingsDialog
        {...dialogProps}
        open={section !== null}
        initialSection={section ?? "general"}
        initialEnvironmentId={environmentId}
        initialPluginId={pluginId}
        onOpenChange={(nextOpen) => {
          setSection(nextOpen ? "general" : null);
          setPluginId(undefined);
          setEnvironmentId(undefined);
        }}
        onOpenConversations={() => {
          setSection(null);
          onOpenConversations?.();
        }}
      />
    );
  },
);

export type { AppSettingsDialogProps };
