import type { ReactNode } from "react";
import { MessageCircleIcon, SettingsIcon, type LucideIcon } from "lucide-react";

interface MobileNavigationProps {
  current: "chat" | "settings";
  onConversations: () => void;
  onSettings: () => void;
  unreadCount?: number;
}

/** The mobile bottom bar: Chat and Settings. */
export function MobileNavigation({ current, onConversations, onSettings, unreadCount = 0 }: MobileNavigationProps) {
  const widest = "Settings";
  return (
    <nav className="mobile-navigation" aria-label="Main navigation">
      <Tab
        icon={MessageCircleIcon}
        label="Chat"
        widest={widest}
        current={current === "chat"}
        onClick={onConversations}
        badge={badge(unreadCount, "unread")}
      />
      <Tab icon={SettingsIcon} label="Settings" widest={widest} current={current === "settings"} onClick={onSettings} />
    </nav>
  );
}

interface TabBadge {
  count: number;
  description: string;
  tone?: "warning";
}

function badge(count: number, description: string, tone?: "warning"): TabBadge | undefined {
  return count > 0 ? { count, description, ...(tone ? { tone } : {}) } : undefined;
}

function Tab({
  icon: Icon,
  label,
  widest,
  current,
  onClick,
  badge,
}: {
  icon: LucideIcon;
  label: string;
  widest: string;
  current: boolean;
  onClick: () => void;
  badge?: TabBadge;
}): ReactNode {
  return (
    <button type="button" aria-current={current ? "page" : undefined} data-widest={widest} onClick={onClick}>
      <span className="mobile-navigation-tab">
        <span className="mobile-navigation-icon">
          <Icon aria-hidden="true" />
          {badge ? (
            <span className="mobile-navigation-badge" data-tone={badge.tone} aria-hidden="true">
              {badge.count > 99 ? "99+" : badge.count}
            </span>
          ) : null}
        </span>
        <span className="mobile-navigation-label">{label}</span>
      </span>
      {badge ? <span className="sr-only">{`, ${badge.count} ${badge.description}`}</span> : null}
    </button>
  );
}
