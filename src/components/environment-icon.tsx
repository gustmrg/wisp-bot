import { CloudIcon, createLucideIcon, LaptopIcon, type LucideIcon, MonitorIcon, ServerIcon } from "lucide-react";

import { LinuxIcon } from "@/components/linux-icon";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger } from "@/components/ui/select";

import {
  type ConnectionProfile,
  ENVIRONMENT_ICONS,
  type EnvironmentIconName,
  environmentIconOf,
  isEnvironmentIcon,
} from "../../shared/connections";

/** The mini PC and workstation shapes are adapted from T3 Code (MIT License, © 2026 T3 Tools Inc.). */
const MiniPcIcon = createLucideIcon("mini-pc", [
  ["rect", { width: "18", height: "12", x: "3", y: "6", rx: "2.5", key: "case" }],
  ["circle", { cx: "7.5", cy: "12", r: "1", fill: "currentColor", stroke: "none", key: "light" }],
]);

const WorkstationIcon = createLucideIcon("workstation", [
  ["rect", { width: "18", height: "14", x: "3", y: "5", rx: "2", key: "case" }],
  ["path", { d: "M7 15h.01M11 15h.01M15 15h.01", key: "ports" }],
]);

const ICONS: Record<EnvironmentIconName, { icon: LucideIcon; label: string }> = {
  server: { icon: ServerIcon, label: "Server" },
  cloud: { icon: CloudIcon, label: "Cloud VM" },
  linux: { icon: LinuxIcon, label: "Linux/WSL" },
  desktop: { icon: MonitorIcon, label: "Desktop" },
  laptop: { icon: LaptopIcon, label: "Laptop" },
  "mini-pc": { icon: MiniPcIcon, label: "Mini PC" },
  workstation: { icon: WorkstationIcon, label: "Workstation" },
};

function EnvironmentIcon({
  profile,
  className,
}: {
  profile: Pick<ConnectionProfile, "kind" | "icon">;
  className?: string;
}) {
  const Icon = ICONS[environmentIconOf(profile)].icon;
  return <Icon aria-hidden="true" className={className} />;
}

/** A menu of the offered icons, marking the one an environment of this kind has until another is picked. */
function EnvironmentIconPicker({
  kind,
  value,
  onChange,
}: {
  kind: ConnectionProfile["kind"];
  value: EnvironmentIconName;
  onChange: (icon: EnvironmentIconName) => void;
}) {
  const defaultIcon = environmentIconOf({ kind });
  const { icon: SelectedIcon, label: selectedLabel } = ICONS[value];
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        if (isEnvironmentIcon(next)) onChange(next);
      }}
    >
      <SelectTrigger aria-label="Icon" className="w-56 text-sm">
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <SelectedIcon aria-hidden="true" className="size-4 text-dim" />
          <span className="truncate">{selectedLabel}</span>
        </span>
      </SelectTrigger>
      <SelectContent align="start" alignItemWithTrigger={false}>
        <SelectGroup>
          {ENVIRONMENT_ICONS.map((name) => {
            const { icon: Icon, label } = ICONS[name];
            return (
              <SelectItem key={name} value={name} className="text-sm">
                <Icon aria-hidden="true" className="size-4 text-dim" />
                <span>{label}</span>
                {name === defaultIcon ? <span className="ml-auto text-xs text-dim">Default</span> : null}
              </SelectItem>
            );
          })}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}

export { EnvironmentIcon, EnvironmentIconPicker };
