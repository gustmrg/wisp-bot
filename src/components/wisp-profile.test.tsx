import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { soulText, WispProfile } from "@/components/wisp-profile";
import { wispChatView } from "@/test/chat-fixtures";

const atlas = wispChatView("atlas", {
  wisp: {
    name: "Atlas",
    role: "Research",
    soul: "# Atlas\n\nCurious, **careful** with sources.\n\nShort answers first.",
  },
});

describe("soulText", () => {
  it("keeps the soul's paragraphs without headings or Markdown marks", () => {
    expect(soulText(atlas.wisp.soul)).toBe("Curious, careful with sources.\n\nShort answers first.");
    expect(soulText("# Identity\nHelps with\nresearch.\n\n# Rules\n- Be brief.\n- Cite sources.")).toBe(
      "Helps with research.\n\n- Be brief.\n- Cite sources.",
    );
  });
});

function renderProfile(overrides: Partial<Parameters<typeof WispProfile>[0]> = {}) {
  const props = {
    chat: atlas,
    state: "idle" as const,
    onBack: vi.fn(),
    onOpenSection: vi.fn(),
    onOpenSettings: vi.fn(),
    ...overrides,
  };
  render(<WispProfile {...props} />);
  return props;
}

describe("WispProfile", () => {
  it("shows who the Wisp is", () => {
    renderProfile();
    const profile = screen.getByRole("region", { name: "Atlas" });
    expect(within(profile).getByText("Research")).toBeVisible();
    expect(within(profile).getByRole("region", { name: "Soul" })).toHaveTextContent("Curious, careful with sources.");
  });

  it("goes back to the chat, into a page of its settings, or to the app's settings", async () => {
    const user = userEvent.setup();
    const props = renderProfile();
    await user.click(screen.getByRole("button", { name: "Chat" }));
    expect(props.onBack).toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(props.onOpenSection).toHaveBeenLastCalledWith("profile");
    await user.click(screen.getByRole("button", { name: "Usage" }));
    expect(props.onOpenSection).toHaveBeenLastCalledWith("conversation");
    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(props.onOpenSettings).toHaveBeenCalled();
  });
});
