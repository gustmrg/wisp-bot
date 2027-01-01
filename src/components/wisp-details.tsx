import { useState } from "react";

import type { WispChanges, WispChatView } from "@/chat-data";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { WispSettingsSectionContent } from "@/components/wisp-settings";
import type { IntegrationSettingsTarget } from "@/lib/plugin-access";

interface WispDetailsProps {
  chat: WispChatView;
  onChangeWisp: (changes: WispChanges) => Promise<boolean> | void;
  onOpenSettings?: (target: IntegrationSettingsTarget) => void;
}

/** A Wisp's settings on the desktop. */
export function WispDetails({ chat, onChangeWisp, onOpenSettings }: WispDetailsProps) {
  const [tab, setTab] = useState("profile");
  const [conversationVisited, setConversationVisited] = useState(false);

  return (
    <Tabs
      value={tab}
      onValueChange={(value) => {
        if (typeof value !== "string") return;
        setTab(value);
        if (value === "conversation") setConversationVisited(true);
      }}
      className="min-h-0 flex-1 gap-0 overflow-hidden"
    >
      <div className="flex-none border-b border-border px-3.5 py-3">
        <TabsList className="w-full" aria-label="Wisp settings sections">
          <TabsTrigger value="profile">Profile</TabsTrigger>
          <TabsTrigger value="conversation">Conversation</TabsTrigger>
        </TabsList>
      </div>
      <TabsContent value="profile" keepMounted className="flex min-h-0 flex-col overflow-hidden">
        <WispSettingsSectionContent chat={chat} section="profile" onChangeWisp={onChangeWisp} />
      </TabsContent>
      <TabsContent value="conversation" keepMounted className="flex min-h-0 flex-col overflow-hidden">
        {conversationVisited ? (
          <WispSettingsSectionContent
            chat={chat}
            section="conversation"
            active={tab === "conversation"}
            onChangeWisp={onChangeWisp}
            onOpenSettings={onOpenSettings}
          />
        ) : null}
      </TabsContent>
    </Tabs>
  );
}
