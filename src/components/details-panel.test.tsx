import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { DetailsPanel } from "@/components/details-panel";
import { wispChatView } from "@/test/chat-fixtures";
import { DEFAULT_CONTEXT_POLICY } from "../../shared/context-policy";

const chat = wispChatView("atlas", {
  wisp: { name: "Atlas", role: "Research", soul: "Finds relevant information" },
});

describe("DetailsPanel on the desktop", () => {
  it("opens straight on the Wisp's settings and switches tabs inside the panel", async () => {
    const user = userEvent.setup();
    Object.defineProperty(window, "wisp", {
      configurable: true,
      value: {
        getSessionReport: vi.fn(async () => ({ ok: true, value: null })),
        getRuntimeEvents: vi.fn(async () => ({ ok: false, error: { message: "No events yet" } })),
        getConversationModel: vi.fn(async () => ({ ok: false, error: { message: "No model yet" } })),
        manageContext: vi.fn(async () => ({ ok: true, value: { tokens: 0, policy: DEFAULT_CONTEXT_POLICY } })),
        subscribeToAgentEvents: vi.fn(() => () => undefined),
      },
    });
    render(<DetailsPanel chat={chat} width={318} onChangeWisp={vi.fn()} onClose={vi.fn()} onResizeStart={vi.fn()} />);
    expect(screen.getByRole("heading", { name: "Wisp settings" })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Atlas");
    expect(screen.queryByRole("button", { name: "Back to profile" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Conversation" }));
    expect(screen.getByRole("tab", { name: "Conversation" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("heading", { name: "Wisp settings" })).toBeVisible();
    await user.click(screen.getByRole("tab", { name: "Profile" }));
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Atlas");
  });
});
