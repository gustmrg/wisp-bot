import { useState } from "react";
import { ChevronLeftIcon, SearchIcon } from "lucide-react";

import type { ChatId, ChatViewCollection } from "@/chat-data";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { canSearchMessages, useMessageSearch } from "@/hooks/use-message-search";
import { useTimeFormat, useTimeZone } from "@/hooks/use-time-zone";
import type { TimeFormat } from "@/lib/clock-time";
import { chatActivityLabel } from "@/lib/date-dividers";
import { MIN_MESSAGE_SEARCH_LENGTH } from "../../shared/message-search";

const resultRow =
  "flex w-full items-center gap-2.5 rounded-lg border-0 bg-transparent p-2 text-left hover:bg-secondary";

function hitTime(createdAt: string | undefined, timeZone: string, timeFormat: TimeFormat): string | null {
  if (!createdAt) return null;
  const date = new Date(createdAt);
  return Number.isNaN(date.getTime()) ? null : chatActivityLabel(date, new Date(), timeZone, timeFormat);
}

interface SearchDialogProps {
  chats: ChatViewCollection;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelectMessage: (chatId: ChatId, messageId: string) => void;
}

function SearchDialog({ chats, open, onOpenChange, onSelectMessage }: SearchDialogProps) {
  const [query, setQuery] = useState("");
  const timeZone = useTimeZone();
  const timeFormat = useTimeFormat();
  const trimmedQuery = query.trim();
  const searchesMessages = Boolean(trimmedQuery);
  const messageSearch = useMessageSearch(
    open && searchesMessages && canSearchMessages(trimmedQuery) ? trimmedQuery : null,
  );
  const messageMatches = messageSearch.hits.flatMap((hit) => {
    const chat = chats[hit.conversationId];
    return chat ? [{ hit, chat }] : [];
  });
  const needsMoreCharacters = searchesMessages && !canSearchMessages(trimmedQuery);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        onOpenChange(nextOpen);
        if (!nextOpen) setQuery("");
      }}
    >
      <DialogContent
        mobileFullscreen
        backdropClassName="data-open:animate-none data-closed:animate-none"
        className="search-dialog mt-[9vh] max-w-[620px] gap-0 self-start overflow-hidden p-0 data-open:animate-none data-closed:animate-none"
        showCloseButton={false}
      >
        <DialogHeader className="sr-only">
          <DialogTitle>Search messages</DialogTitle>
          <DialogDescription>Search your conversation history.</DialogDescription>
        </DialogHeader>
        <div className="mobile-search-header">
          <DialogClose render={<Button variant="ghost" size="icon" type="button" aria-label="Back to conversation" />}>
            <ChevronLeftIcon aria-hidden="true" />
          </DialogClose>
          <h2>Search messages</h2>
        </div>
        <div className="flex h-[50px] items-center gap-[9px] border-b border-black/[0.07] px-3.5 dark:border-white/[0.07]">
          <SearchIcon aria-hidden="true" className="size-[15px] text-dim" />
          <input
            className="min-w-0 flex-1 border-0 bg-transparent text-foreground outline-none"
            autoFocus
            aria-label="Search messages"
            enterKeyHint="search"
            placeholder="Search conversation history"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
          <kbd className="rounded-[5px] border border-border px-1.5 py-0.5 text-2xs text-dim [font-family:inherit]">
            esc
          </kbd>
        </div>
        <div className="search-results max-h-[360px] overflow-y-auto px-1.5 pt-1.5 pb-2">
          {!trimmedQuery ? (
            <p className="m-0 px-2.5 py-5 text-center text-sm text-dim">
              Type at least {MIN_MESSAGE_SEARCH_LENGTH} characters to search earlier messages.
            </p>
          ) : needsMoreCharacters ? (
            <p className="m-0 px-2.5 py-5 text-center text-sm text-dim">
              Type at least {MIN_MESSAGE_SEARCH_LENGTH} characters to search messages.
            </p>
          ) : messageSearch.searching && messageMatches.length === 0 ? (
            <p className="m-0 px-2.5 py-5 text-center text-sm text-dim">Searching messages…</p>
          ) : messageMatches.length === 0 ? (
            <p className="m-0 px-2.5 py-5 text-center text-sm text-dim">No matching messages found.</p>
          ) : (
            messageMatches.map(({ hit, chat }) => {
              const time = hitTime(hit.createdAt, timeZone, timeFormat);
              return (
                <button
                  type="button"
                  key={`${hit.conversationId}:${hit.messageId}`}
                  className={resultRow}
                  onClick={() => {
                    onSelectMessage(chat.id, hit.messageId);
                    onOpenChange(false);
                  }}
                >
                  <span className="min-w-0 flex-1">
                    <span className="line-clamp-2 block break-words text-sm text-foreground">{hit.snippet}</span>
                  </span>
                  {time ? <span className="flex-none text-xs text-dim">{time}</span> : null}
                </button>
              );
            })
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export { SearchDialog };
export type { SearchDialogProps };
