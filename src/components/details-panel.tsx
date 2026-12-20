import { CheckIcon, ChevronLeftIcon, Share2Icon, Trash2Icon, XIcon } from "@/components/icons";
import { type PointerEvent as ReactPointerEvent, useEffect, useRef } from "react";

import type { ChatChanges, ChatView, WispChanges, WispCollection } from "@/chat-data";
import { CircleDetails } from "@/components/circle-details";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { WispDetails, type WispSettingsTab } from "@/components/wisp-details";
import {
  type WispSettingsSection,
  WispSettingsSectionContent,
  wispSettingsSectionLabel,
} from "@/components/wisp-settings";
import { useCopyFeedback } from "@/hooks/use-copy-feedback";
import { chatName } from "@/lib/chat-schema";
import { detailsLayoutStyle } from "@/lib/layout";
import type { IntegrationSettingsTarget } from "@/lib/plugin-access";
import { panelResizer } from "@/lib/ui-classes";
import { cn } from "@/lib/utils";
import { SaveAsTemplateButton } from "@/components/save-as-template-button";
import type { VoiceLanguage } from "../../shared/voice";
import { serializeWispTemplate, wispTemplateFrom } from "../../shared/wisp-template";

interface DetailsPanelProps {
  mobile?: boolean;
  chat: ChatView;
  /** On a phone, the page of a Wisp's settings shown. */
  section?: WispSettingsSection;
  /** On the desktop, the settings tab the panel opens first. */
  initialTab?: WispSettingsTab;
  /** On a phone, names where the back button goes. */
  backLabel?: string;
  wisps: WispCollection;
  /** This device's call language, which picks the language of voice samples. */
  voiceLanguage: VoiceLanguage;
  width: number;
  onChange: (changes: ChatChanges) => Promise<boolean> | void;
  onChangeWisp: (wispId: string, changes: WispChanges) => Promise<boolean> | void;
  onOpenSettings?: (target: IntegrationSettingsTarget) => void;
  onClose: () => void;
  onDelete: () => void;
  onResizeStart: (event: ReactPointerEvent<HTMLDivElement>) => void;
}

function DetailsPanel({
  chat,
  wisps,
  voiceLanguage,
  width,
  onChange,
  onChangeWisp,
  onOpenSettings,
  onClose,
  onDelete,
  onResizeStart,
  mobile = false,
  section = "profile",
  initialTab,
  backLabel = "Back to conversation",
}: DetailsPanelProps) {
  const copyFeedback = useCopyFeedback(chat.id);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const focusChatId = mobile ? chat.id : null;
  useEffect(() => {
    if (focusChatId) titleRef.current?.focus();
  }, [focusChatId]);

  /** Copies the Wisp's soul and the model it runs on, so it can be pasted when creating a Wisp. */
  async function shareTemplate(): Promise<void> {
    if (chat.kind !== "wisp") return;
    const model = await window.wisp.getConversationModel({ conversationId: chat.id }).catch(() => null);
    await copyFeedback.copy(
      serializeWispTemplate(wispTemplateFrom(chat.wisp, model?.ok ? model.value.effective : null)),
    );
  }

  const name = chatName(chat);
  // On a phone the profile's page is where it is edited, as the button that opens it says.
  const pageTitle = section === "profile" ? "Edit" : wispSettingsSectionLabel(section);
  const title = mobile && chat.kind === "wisp" ? pageTitle : "Settings";
  const deleteControl = (
    <Dialog>
      {/* A Wisp's panel has three actions in a row, so this one is only its icon. */}
      {chat.kind === "circle" ? (
        <DialogTrigger render={<Button variant="destructive" type="button" />}>Delete circle</DialogTrigger>
      ) : (
        <Tooltip>
          <TooltipTrigger
            render={
              <DialogTrigger
                render={
                  <Button
                    variant="destructive"
                    size="icon"
                    type="button"
                    className="ml-auto"
                    aria-label="Delete Wisp"
                  />
                }
              />
            }
          >
            <Trash2Icon aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent>Delete Wisp</TooltipContent>
        </Tooltip>
      )}
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Delete {name}?</DialogTitle>
          <DialogDescription>
            This permanently deletes this {chat.kind === "circle" ? "circle" : "Wisp"}, including its conversation
            history and settings. This action cannot be undone.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
          <DialogClose render={<Button variant="destructive" type="button" onClick={onDelete} />}>
            Confirm deletion
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
  const shareControl = (
    <>
      <span
        className="sr-only"
        role={copyFeedback.status === "error" ? "alert" : "status"}
        aria-live={copyFeedback.status === "error" ? "assertive" : "polite"}
      >
        {copyFeedback.message}
      </span>
      <Button variant="secondary" type="button" onClick={() => void shareTemplate()}>
        {copyFeedback.status === "success" ? <CheckIcon /> : <Share2Icon />}
        {copyFeedback.status === "copying"
          ? "Copying template…"
          : copyFeedback.status === "success"
            ? "Template copied"
            : copyFeedback.status === "error"
              ? "Could not copy template"
              : "Share as template"}
      </Button>
    </>
  );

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
          {mobile && chat.kind === "wisp" ? <small className="details-crumb">{name}</small> : null}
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

      {chat.kind === "wisp" && mobile ? (
        <WispSettingsSectionContent
          key={`${chat.id}:${section}`}
          chat={chat}
          section={section}
          voiceLanguage={voiceLanguage}
          onChangeWisp={(changes) => onChangeWisp(chat.wispId, changes)}
          onOpenSettings={onOpenSettings}
        />
      ) : chat.kind === "wisp" ? (
        <WispDetails
          key={chat.id}
          chat={chat}
          initialTab={initialTab ?? "general"}
          voiceLanguage={voiceLanguage}
          onChangeWisp={(changes) => onChangeWisp(chat.wispId, changes)}
          onChangeNotifications={(notifyOnUpdatesEnabled) => onChange({ kind: "wisp", notifyOnUpdatesEnabled })}
          onOpenSettings={onOpenSettings}
          generalActions={
            <>
              {shareControl}
              <SaveAsTemplateButton conversationId={chat.id} wisp={chat.wisp} />
              {deleteControl}
            </>
          }
        />
      ) : (
        <CircleDetails
          key={chat.id}
          chat={chat}
          wisps={wisps}
          onChange={onChange}
          onOpenSettings={onOpenSettings}
          actions={deleteControl}
        />
      )}
    </aside>
  );
}

export type { DetailsPanelProps };
export { DetailsPanel };
