import { useContext } from "react";
import {
  BarChart3Icon,
  BotIcon,
  CableIcon,
  CalendarClockIcon,
  MessageSquarePlusIcon,
  PhoneIcon,
  PlugIcon,
  SearchIcon,
  ServerIcon,
  SettingsIcon,
  ZapIcon,
  type LucideIcon,
} from "lucide-react";

import type { SettingsEntrySection } from "@/components/app-settings-dialog";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ActiveConnectionContext } from "@/features/connections/active-connection";
import { cn } from "@/lib/utils";

interface QuickSidebarProps {
  wispName: string;
  canStartTopic: boolean;
  onNewTopic?: () => void;
  onOpenSearch?: () => void;
  canStartCall: boolean;
  onStartCall?: () => void;
  onOpenSettings?: (section: SettingsEntrySection) => void;
}

const SETTINGS_SHORTCUTS: ReadonlyArray<{ section: SettingsEntrySection; label: string; icon: LucideIcon }> = [
  { section: "model", label: "AI Model", icon: BotIcon },
  { section: "plugins", label: "Plugins", icon: PlugIcon },
  { section: "mcp", label: "MCP servers", icon: CableIcon },
  { section: "jobs", label: "Jobs", icon: CalendarClockIcon },
  { section: "automations", label: "Automations", icon: ZapIcon },
  { section: "usage", label: "Token usage", icon: BarChart3Icon },
];

const railButton =
  "size-9 rounded-xl border-0 text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground dark:hover:bg-foreground/[0.1]";

function RailButton({
  label,
  ariaLabel,
  disabled,
  icon: Icon,
  onClick,
}: {
  label: string;
  ariaLabel?: string;
  disabled?: boolean;
  icon: LucideIcon;
  onClick: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            className={railButton}
            variant="ghost"
            size="icon-sm"
            type="button"
            disabled={disabled}
            aria-label={ariaLabel ?? label}
            onClick={onClick}
          />
        }
      >
        <Icon className="size-[18px]" aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}

/** Slim left icon rail for quick conversation actions and App Settings shortcuts. */
export function QuickSidebar({
  wispName,
  canStartTopic,
  onNewTopic,
  onOpenSearch,
  canStartCall,
  onStartCall,
  onOpenSettings,
}: QuickSidebarProps) {
  const connectionsView = useContext(ActiveConnectionContext);
  const hasMultipleEnvironments = Boolean(
    connectionsView && connectionsView.canManage !== false && connectionsView.profiles.length > 1,
  );
  const activeEnvironmentName = connectionsView?.profiles.find((p) => p.id === connectionsView.activeId)?.name;

  return (
    <aside
      aria-label="Quick navigation"
      className={cn(
        "quick-sidebar flex w-[52px] flex-none flex-col items-center border-r border-black/[0.045] bg-background/80 px-1.5 py-3 dark:border-white/[0.05]",
      )}
    >
      <div className="flex flex-col items-center gap-1">
        {onNewTopic ? (
          <RailButton label="New topic" icon={MessageSquarePlusIcon} disabled={!canStartTopic} onClick={onNewTopic} />
        ) : null}
        {onOpenSearch ? <RailButton label="Search messages" icon={SearchIcon} onClick={onOpenSearch} /> : null}
        {canStartCall && onStartCall ? (
          <RailButton label={`Call ${wispName}`} icon={PhoneIcon} onClick={onStartCall} />
        ) : null}
      </div>

      {onOpenSettings ? (
        <>
          <div className="my-2.5 h-px w-6 bg-border/60" aria-hidden="true" />
          <div className="flex flex-col items-center gap-1">
            {SETTINGS_SHORTCUTS.map(({ section, label, icon }) => (
              <RailButton key={section} label={label} icon={icon} onClick={() => onOpenSettings(section)} />
            ))}
          </div>

          <div className="mt-auto flex flex-col items-center gap-1 pt-2">
            {hasMultipleEnvironments ? (
              <RailButton
                label={activeEnvironmentName ? `Connections (${activeEnvironmentName})` : "Connections"}
                ariaLabel="Open connections"
                icon={ServerIcon}
                onClick={() => onOpenSettings("connections")}
              />
            ) : null}
            <RailButton
              label="App settings"
              ariaLabel="Open app settings"
              icon={SettingsIcon}
              onClick={() => onOpenSettings("general")}
            />
          </div>
        </>
      ) : null}
    </aside>
  );
}
