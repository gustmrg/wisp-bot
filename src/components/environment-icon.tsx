import {
  BriefcaseIcon,
  BuildingIcon,
  CloudIcon,
  CpuIcon,
  DatabaseIcon,
  FlaskConicalIcon,
  GlobeIcon,
  HouseIcon,
  LaptopIcon,
  type LucideIcon,
  RocketIcon,
  ServerIcon,
  TerminalIcon,
} from "lucide-react";

import { cn } from "@/lib/utils";

import {
  type ConnectionProfile,
  ENVIRONMENT_ICONS,
  type EnvironmentIconName,
  environmentIconOf,
} from "../../shared/connections";

const ICONS: Record<EnvironmentIconName, { icon: LucideIcon; label: string }> = {
  laptop: { icon: LaptopIcon, label: "Laptop" },
  server: { icon: ServerIcon, label: "Server" },
  cloud: { icon: CloudIcon, label: "Cloud" },
  house: { icon: HouseIcon, label: "House" },
  building: { icon: BuildingIcon, label: "Office" },
  briefcase: { icon: BriefcaseIcon, label: "Briefcase" },
  cpu: { icon: CpuIcon, label: "Chip" },
  database: { icon: DatabaseIcon, label: "Database" },
  globe: { icon: GlobeIcon, label: "Globe" },
  flask: { icon: FlaskConicalIcon, label: "Flask" },
  rocket: { icon: RocketIcon, label: "Rocket" },
  terminal: { icon: TerminalIcon, label: "Terminal" },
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

/** A row of the offered icons, one of them chosen. */
function EnvironmentIconPicker({
  value,
  onChange,
}: {
  value: EnvironmentIconName;
  onChange: (icon: EnvironmentIconName) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1" role="group" aria-label="Icon">
      {ENVIRONMENT_ICONS.map((name) => {
        const { icon: Icon, label } = ICONS[name];
        const checked = name === value;
        return (
          <button
            key={name}
            type="button"
            aria-pressed={checked}
            aria-label={label}
            title={label}
            className={cn(
              "grid size-8 place-items-center rounded-md border border-transparent text-dim transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
              checked && "border-border bg-muted text-foreground",
            )}
            onClick={() => onChange(name)}
          >
            <Icon aria-hidden="true" className="size-4" />
          </button>
        );
      })}
    </div>
  );
}

export { EnvironmentIcon, EnvironmentIconPicker };
