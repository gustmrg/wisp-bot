import { BarChart3Icon, ChevronLeftIcon, MessageCircleIcon, PencilIcon, SettingsIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import type { WispChatView } from "@/chat-data";
import { WispAvatar } from "@/components/chat-avatar";
import { Button } from "@/components/ui/button";
import type { WispState } from "@/components/wisp";
import type { WispSettingsSection } from "@/components/wisp-settings";
import { wispAccentStyle, wispColor } from "@/lib/wisp-appearance";

interface WispProfileProps {
  chat: WispChatView;
  state: WispState;
  onOpenSection: (section: WispSettingsSection) => void;
  onOpenSettings: () => void;
}

/** The soul as plain text: its paragraphs without headings or Markdown marks. */
export function soulText(soul: string): string {
  return soul
    .replace(/^#.*$/gm, "\n")
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter((part) => part && !part.startsWith("---"))
    .map((part) =>
      part
        .replace(/[*_`>#]/g, "")
        .replace(/\n(?!- )/g, " ")
        .trim(),
    )
    .join("\n\n");
}

/** Who the Wisp is, on narrow/phone layouts: its picture and soul, with the way to its settings. */
export function WispProfile({
  chat,
  state,
  onBack,
  onOpenSection,
  onOpenSettings,
}: WispProfileProps & { onBack: () => void }) {
  const { wisp } = chat;
  const titleRef = useRef<HTMLHeadingElement>(null);
  const soul = soulText(wisp.soul);

  useEffect(() => {
    titleRef.current?.focus();
  }, []);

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
          <button type="button" onClick={() => onOpenSection("profile")}>
            <PencilIcon aria-hidden="true" />
            Edit
          </button>
          <button type="button" onClick={() => onOpenSection("conversation")}>
            <BarChart3Icon aria-hidden="true" />
            Usage
          </button>
          <button type="button" onClick={onOpenSettings}>
            <SettingsIcon aria-hidden="true" />
            Settings
          </button>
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
      </div>
    </section>
  );
}
