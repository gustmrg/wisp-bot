import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ChatViewCollection } from "@/chat-data";
import { SearchDialog } from "@/components/search-dialog";
import type { WispApi } from "../../shared/contracts";
import type { MessageSearchHit } from "../../shared/conversations";
import { wispChatView } from "@/test/chat-fixtures";

const chats: ChatViewCollection = {
  atlas: wispChatView("atlas", {
    wisp: { name: "Wisp", role: "Personal assistant", soul: "Helps with everything" },
    chat: { preview: "Latest message" },
  }),
};

const hits: MessageSearchHit[] = [
  { conversationId: "atlas", messageId: "newer", snippet: "The launch banner is ready." },
  { conversationId: "atlas", messageId: "older", snippet: "Review the launch checklist." },
  { conversationId: "deleted", messageId: "orphan", snippet: "A launch nobody can open." },
];

const searchMessages = vi.fn<WispApi["searchMessages"]>();

function renderDialog() {
  const handlers = { onOpenChange: vi.fn(), onSelectMessage: vi.fn() };
  render(<SearchDialog chats={chats} open {...handlers} />);
  return handlers;
}

describe("SearchDialog", () => {
  beforeEach(() => {
    searchMessages.mockReset();
    searchMessages.mockResolvedValue({ ok: true, value: hits });
    (window as unknown as { wisp: Pick<WispApi, "searchMessages"> }).wisp = { searchMessages };
  });

  it("prompts for characters before searching", () => {
    renderDialog();
    expect(screen.getByText("Type at least 3 characters to search earlier messages.")).toBeVisible();
    expect(searchMessages).not.toHaveBeenCalled();
  });

  it("finds messages through the backend, newest first, and opens one at its message", async () => {
    const user = userEvent.setup();
    const handlers = renderDialog();

    await user.type(screen.getByRole("textbox", { name: "Search messages" }), " launch ");

    const results = await screen.findAllByRole("button", { name: /launch/ });
    expect(results.map((result) => result.textContent)).toEqual([
      "The launch banner is ready.",
      "Review the launch checklist.",
    ]);
    expect(searchMessages).toHaveBeenCalledTimes(1);
    expect(searchMessages).toHaveBeenCalledWith({ query: "launch" });

    await user.click(results[1]!);
    expect(handlers.onSelectMessage).toHaveBeenCalledWith("atlas", "older");
    expect(handlers.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("asks for three characters before it searches messages", async () => {
    const user = userEvent.setup();
    renderDialog();

    await user.type(screen.getByRole("textbox", { name: "Search messages" }), "at");

    expect(screen.getByText("Type at least 3 characters to search messages.")).toBeVisible();
    expect(searchMessages).not.toHaveBeenCalled();
  });

  it("says when nothing matches", async () => {
    const user = userEvent.setup();
    searchMessages.mockResolvedValue({ ok: true, value: [] });
    renderDialog();

    await user.type(screen.getByRole("textbox", { name: "Search messages" }), "zebra");

    expect(await screen.findByText("No matching messages found.")).toBeVisible();
  });
});
