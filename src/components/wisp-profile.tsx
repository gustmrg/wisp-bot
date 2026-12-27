import { ChevronLeftIcon, ChevronRightIcon, MessageCircleIcon, PencilIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { WispChatView } from "@/chat-data";
import { WispAvatar } from "@/components/chat-avatar";
import { Button } from "@/components/ui/button";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import type { WispState } from "@/components/wisp";
import {
  WISP_SETTINGS_MAIN,
  WISP_SETTINGS_MORE,
  type WispSettingsSection,
  type WispSettingsSectionInfo,
} from "@/components/wisp-settings";
import { useJobs } from "@/hooks/use-jobs";
import { wispAccentStyle, wispColor } from "@/lib/wisp-appearance";

interface WispProfileProps {
  chat: WispChatView;
  state: WispState;
  onOpenSection: (section: WispSettingsSection) => void;
  onChangeNotifications: (notifyOnUpdatesEnabled: boolean) => void;
}

/** The soul as plain text: its paragraphs without headings or Markdown marks. */
export function soulText(soul: string): string {
  return soul
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter((part) => part && !part.startsWith("#") && !part.startsWith("---"))
    .map((part) =>
      part
        .replace(/[*_`>#]/g, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .join("\n\n");
}

function useModelName(conversationId: string): string | null {
  const [model, setModel] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void window.wisp
      .getConversationModel({ conversationId })
      .then((result) => {
        if (!cancelled && result.ok) setModel(result.value.effective?.modelId ?? null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [conversationId]);
  return model;
}

function useSectionValues(chat: WispChatView): Partial<Record<WispSettingsSection, string>> {
  const model = useModelName(chat.id);
  const jobs = useJobs().jobs.filter((job) => job.conversationId === chat.id);
  return {
    model: model ?? undefined,
    jobs: jobs.length ? `${jobs.length} scheduled` : undefined,
  };
}

/** Who the Wisp is, on narrow/phone layouts: its picture, soul, and settings sections. */
export function WispProfile({
  chat,
  state,
  onBack,
  onOpenSection,
  onChangeNotifications,
}: WispProfileProps & { onBack: () => void }) {
  const { wisp } = chat;
  const titleRef = useRef<HTMLHeadingElement>(null);
  const values = useSectionValues(chat);
  const soul = soulText(wisp.soul);

  useEffect(() => {
    titleRef.current?.focus();
  }, []);

  const sectionRow = (info: WispSettingsSectionInfo) => (
    <li key={info.section}>
      <button type="button" onClick={() => onOpenSection(info.section)}>
        <info.icon aria-hidden="true" />
        <span>
          {info.label}
          <small>{values[info.section] ?? info.description}</small>
        </span>
        <ChevronRightIcon aria-hidden="true" className="wisp-profile-chevron" />
      </button>
    </li>
  );

  return (
    <section
      className="wisp-profile"
      aria-labelledby="wisp-profile-name"
      style={wispAccentStyle(wispColor(wisp.name, wisp.color))}
    >
      <div className="wisp-profile-hero">
        <div className="wisp-profile-bar">
          <Button variant="ghost" size="icon" type="button" aria-label="Back to conversation" onClick={onBack}>
            <ChevronLeftIcon aria-hidden="true" />
          </Button>
        </div>
        <div className="wisp-profile-picture">
          <WispAvatar wisp={wisp} size="xl" state={state} />
        </div>
        <h1 id="wisp-profile-name" ref={titleRef} tabIndex={-1}>
          {wisp.name}
        </h1>
        {wisp.role ? <p className="wisp-profile-role">{wisp.role}</p> : null}
        <div className="wisp-profile-actions">
          <button type="button" onClick={onBack}>
            <MessageCircleIcon aria-hidden="true" />
            Chat
          </button>
          {WISP_SETTINGS_MAIN.map((info) => (
            <button key={info.section} type="button" onClick={() => onOpenSection(info.section)}>
              {info.section === "profile" ? <PencilIcon aria-hidden="true" /> : <info.icon aria-hidden="true" />}
              {info.section === "profile" ? "Edit" : info.label}
            </button>
          ))}
        </div>
      </div>

      <div className="wisp-profile-body">
        <section className="wisp-profile-card" aria-label="Soul">
          <h2>Soul</h2>
          {soul ? (
            <p className="wisp-profile-soul">{soul}</p>
          ) : (
            <p className="wisp-profile-empty">No soul yet. Tap Edit to describe who {wisp.name} is and how it works.</p>
          )}
        </section>

        <div className="wisp-profile-card wisp-profile-toggle">
          <span>
            Notifications
            <small>Replies and questions</small>
          </span>
          <ToggleSwitch
            checked={chat.notifyOnUpdatesEnabled}
            label="Notifications"
            onChange={() => onChangeNotifications(!chat.notifyOnUpdatesEnabled)}
          />
        </div>

        <section className="wisp-profile-card" aria-labelledby="wisp-profile-more">
          <h2 id="wisp-profile-more">What {wisp.name} knows and does</h2>
          <ul className="wisp-profile-list">{WISP_SETTINGS_MORE.map(sectionRow)}</ul>
        </section>
      </div>
    </section>
  );
}
