import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { DetailsPanel } from "@/components/details-panel";
import { wispChatView } from "@/test/chat-fixtures";

const chat = wispChatView("atlas", {
  wisp: { name: "Atlas", role: "Research", soul: "Finds relevant information" },
});

describe("DetailsPanel on the desktop", () => {
  it("opens straight on the Wisp's settings and switches tabs inside the panel", async () => {
    const user = userEvent.setup();
    Object.defineProperty(window, "wisp", {
      configurable: true,
      value: {
        getAiSettings: vi.fn(async () => ({ ok: false, error: { message: "No settings yet" } })),
        getConversationModel: vi.fn(async () => ({ ok: false, error: { message: "No model yet" } })),
        manageContext: vi.fn(async () => ({ ok: true, value: { tokens: 0 } })),
        subscribeToAgentEvents: vi.fn(() => () => undefined),
      },
    });
    render(
      <DetailsPanel
        chat={chat}
        voiceLanguage="auto"
        width={318}
        onChange={vi.fn()}
        onChangeWisp={vi.fn()}
        onClose={vi.fn()}
        onResizeStart={vi.fn()}
      />,
    );
    expect(screen.getByRole("heading", { name: "Wisp settings" })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Atlas");
    expect(screen.queryByRole("button", { name: "Back to profile" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Model" }));
    expect(screen.getByRole("tab", { name: "Model" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("heading", { name: "Wisp settings" })).toBeVisible();
    await user.click(screen.getByRole("tab", { name: "General" }));
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Atlas");
  });
});
