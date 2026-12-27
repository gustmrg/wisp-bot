import { ChevronLeftIcon, XIcon } from "lucide-react";
import { type PointerEvent as ReactPointerEvent, useEffect, useRef } from "react";

import type { ChatChanges, WispChanges, WispChatView } from "@/chat-data";
import { Button } from "@/components/ui/button";
import { WispDetails, type WispSettingsTab } from "@/components/wisp-details";
import {
  type WispSettingsSection,
  WispSettingsSectionContent,
  wispSettingsSectionLabel,
} from "@/components/wisp-settings";
import { detailsLayoutStyle } from "@/lib/layout";
import type { IntegrationSettingsTarget } from "@/lib/plugin-access";
import { panelResizer } from "@/lib/ui-classes";
import { cn } from "@/lib/utils";
import type { VoiceLanguage } from "../../shared/voice";

interface DetailsPanelProps {
  mobile?: boolean;
  chat: WispChatView;
  /** On a phone, the page of the Wisp's settings shown. */
  section?: WispSettingsSection;
  /** On the desktop, the settings tab the panel opens first. */
  initialTab?: WispSettingsTab;
  /** On a phone, names where the back button goes. */
  backLabel?: string;
  /** This device's call language, which picks the language of voice samples. */
  voiceLanguage: VoiceLanguage;
  width: number;
  onChange: (changes: ChatChanges) => Promise<boolean> | void;
  onChangeWisp: (wispId: string, changes: WispChanges) => Promise<boolean> | void;
  onOpenSettings?: (target: IntegrationSettingsTarget) => void;
  onClose: () => void;
  onResizeStart: (event: ReactPointerEvent<HTMLDivElement>) => void;
}

function DetailsPanel({
  chat,
  voiceLanguage,
  width,
  onChange,
  onChangeWisp,
  onOpenSettings,
  onClose,
  onResizeStart,
  mobile = false,
  section = "profile",
  initialTab,
  backLabel = "Back to conversation",
}: DetailsPanelProps) {
  const titleRef = useRef<HTMLHeadingElement>(null);
  const focusChatId = mobile ? chat.id : null;
  useEffect(() => {
    if (focusChatId) titleRef.current?.focus();
  }, [focusChatId]);

  const name = chat.wisp.name;
  const pageTitle = section === "profile" ? "Edit" : wispSettingsSectionLabel(section);
  const title = mobile ? pageTitle : "Wisp settings";

  return (
    <aside
      className={cn(
        "wisp-details-panel relative flex min-h-0 animate-panel-in flex-none flex-col bg-panel",
        mobile
          ? "w-full min-w-0"
          : "min-w-(--details-min-width) w-(--details-width) border-l border-black/[0.055] max-[900px]:absolute max-[900px]:inset-y-0 max-[900px]:right-0 max-[900px]:z-[8] max-[900px]:shadow-[-20px_0_50px_rgba(0,0,0,0.114)] dark:border-white/[0.055] dark:max-[900px]:shadow-[-20px_0_50px_rgba(0,0,0,0.38)]",
      )}
      style={detailsLayoutStyle(width)}
      aria-label={`${name} settings`}
    >
      {!mobile ? (
        <div
          className={cn(panelResizer, "-left-1")}
          role="separator"
          aria-orientation="vertical"
          onPointerDown={onResizeStart}
        />
      ) : null}
      <header className="details-header grid h-[52px] flex-none grid-cols-[28px_1fr_28px] items-center border-b border-black/[0.04] px-[9px] dark:border-white/[0.04]">
        <div className="col-start-2 row-start-1 flex min-w-0 flex-col items-center leading-tight">
          {mobile ? <small className="details-crumb">{name}</small> : null}
          <h2 ref={titleRef} tabIndex={-1} className="truncate text-sm font-semibold outline-none">
            {title}
          </h2>
        </div>
        <Button
          className={mobile ? "details-back" : undefined}
          variant="ghost"
          size="icon-sm"
          type="button"
          aria-label={mobile ? backLabel : "Close details"}
          onClick={onClose}
        >
          {mobile ? <ChevronLeftIcon aria-hidden="true" /> : <XIcon />}
        </Button>
      </header>

      {mobile ? (
        <WispSettingsSectionContent
          key={`${chat.id}:${section}`}
          chat={chat}
          section={section}
          voiceLanguage={voiceLanguage}
          onChangeWisp={(changes) => onChangeWisp(chat.wispId, changes)}
          onOpenSettings={onOpenSettings}
        />
      ) : (
        <WispDetails
          key={chat.id}
          chat={chat}
          initialTab={initialTab ?? "general"}
          voiceLanguage={voiceLanguage}
          onChangeWisp={(changes) => onChangeWisp(chat.wispId, changes)}
          onChangeNotifications={(notifyOnUpdatesEnabled) => onChange({ kind: "wisp", notifyOnUpdatesEnabled })}
          onOpenSettings={onOpenSettings}
        />
      )}
    </aside>
  );
}

export type { DetailsPanelProps };
export { DetailsPanel };
