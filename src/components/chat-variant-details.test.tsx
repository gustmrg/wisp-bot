import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { WispDetails } from "@/components/wisp-details";
import { WispSettingsSectionContent } from "@/components/wisp-settings";
import { wispChatView } from "@/test/chat-fixtures";
import { DEFAULT_CONTEXT_POLICY } from "../../shared/context-policy";

const wisp = wispChatView("atlas", { wisp: { name: "Atlas", role: "Research", soul: "Researches" } });

describe("Wisp details", () => {
  it("shows the profile and soul, without the appearance choices", () => {
    render(<WispSettingsSectionContent chat={wisp} section="profile" onChangeWisp={vi.fn()} />);
    expect(screen.queryByRole("group", { name: "Wisp body" })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Role (optional)" })).toHaveValue("Research");
    // A written soul opens on its preview.
    expect(screen.getByText("Researches")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "Soul" })).not.toBeInTheDocument();
  });

  it("saves the appearance from its dialog, apart from unsaved profile edits", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn(async () => true);
    render(<WispSettingsSectionContent chat={wisp} section="profile" onChangeWisp={onChange} />);
    await user.type(screen.getByRole("textbox", { name: "Name" }), " II");

    await user.click(screen.getByRole("button", { name: "Edit appearance" }));
    const dialog = await screen.findByRole("dialog", { name: "Customize Atlas" });
    await user.click(within(dialog).getByRole("button", { name: "Cloud" }));
    // The form behind the dialog also saves on this shortcut.
    await user.keyboard("{Control>}s{/Control}");
    expect(onChange).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    expect(onChange).toHaveBeenCalledExactlyOnceWith({
      appearance: { ...wisp.wisp.appearance, body: "cloud" },
      color: wisp.wisp.color,
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Atlas II");
  });

  it("edits the soul after switching to Edit", async () => {
    const user = userEvent.setup();
    render(<WispSettingsSectionContent chat={wisp} section="profile" onChangeWisp={vi.fn()} />);

    await user.click(screen.getByRole("radio", { name: "Edit" }));

    const soul = screen.getByRole("textbox", { name: "Soul" });
    expect(soul).toHaveValue("Researches");
    expect(soul).toHaveAttribute("maxlength", "10000");
  });

  it("opens an empty soul on its preview", () => {
    render(
      <WispSettingsSectionContent
        chat={wispChatView("nova", { wisp: { soul: "" } })}
        section="profile"
        onChangeWisp={vi.fn()}
      />,
    );

    expect(screen.getByRole("radio", { name: "Preview" })).toBeChecked();
    expect(screen.queryByRole("textbox", { name: "Soul" })).not.toBeInTheDocument();
    expect(screen.getByText("Nothing written yet.")).toBeVisible();
  });

  it("opens a written soul on its preview in the details panel too", () => {
    render(<WispDetails chat={wisp} onChangeWisp={vi.fn()} />);

    expect(screen.getByRole("radio", { name: "Preview" })).toBeChecked();
    expect(screen.queryByRole("textbox", { name: "Soul" })).not.toBeInTheDocument();
  });

  it("keeps Wisp edits local until they are saved", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn(async () => true);
    render(<WispSettingsSectionContent chat={wisp} section="profile" onChangeWisp={onChange} />);

    const name = screen.getByRole("textbox", { name: "Name" });
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();

    await user.clear(name);
    await user.type(name, "Nova");

    expect(onChange).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ name: "Nova", role: "Research" }));
  });

  it("discards unsaved profile edits", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn(async () => true);
    render(<WispSettingsSectionContent chat={wisp} section="profile" onChangeWisp={onChange} />);

    const name = screen.getByRole("textbox", { name: "Name" });
    await user.type(name, " II");
    await user.click(screen.getByRole("button", { name: "Discard" }));

    expect(name).toHaveValue("Atlas");
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("saves the profile edits on the desktop", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn(async () => true);
    render(<WispDetails chat={wisp} onChangeWisp={onChange} />);

    const name = screen.getByRole("textbox", { name: "Name" });
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();

    await user.clear(name);
    await user.type(name, "Nova");

    expect(onChange).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ name: "Nova", role: "Research" }));
  });
});

function mockConversationApi() {
  const getSessionReport = vi.fn(async () => ({ ok: true, value: null }));
  Object.defineProperty(window, "wisp", {
    configurable: true,
    value: {
      getSessionReport,
      getRuntimeEvents: vi.fn(async () => ({ ok: false, error: { message: "No events yet" } })),
      getConversationModel: vi.fn(async () => ({ ok: false, error: { message: "No model yet" } })),
      manageContext: vi.fn(async () => ({ ok: true, value: { tokens: 0, policy: DEFAULT_CONTEXT_POLICY } })),
      subscribeToAgentEvents: vi.fn(() => () => undefined),
    },
  });
  return { getSessionReport };
}

it("loads the conversation's usage only once opened, and keeps unsaved profile edits across tabs", async () => {
  const user = userEvent.setup();
  const { getSessionReport } = mockConversationApi();
  const onChange = vi.fn();
  render(<WispDetails chat={wisp} onChangeWisp={onChange} />);
  expect(screen.getByRole("tab", { name: "Profile" })).toHaveAttribute("aria-selected", "true");
  await user.clear(screen.getByRole("textbox", { name: "Name" }));
  await user.type(screen.getByRole("textbox", { name: "Name" }), "Unsent name");
  expect(getSessionReport).not.toHaveBeenCalled();
  await user.click(screen.getByRole("tab", { name: "Conversation" }));
  expect(await screen.findByText("No session yet")).toBeVisible();
  await user.click(screen.getByRole("tab", { name: "Profile" }));
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Unsent name");
  expect(onChange).not.toHaveBeenCalled();
});

it("supports keyboard navigation between settings tabs", async () => {
  const user = userEvent.setup();
  mockConversationApi();
  render(<WispDetails chat={wisp} onChangeWisp={vi.fn()} />);
  screen.getByRole("tab", { name: "Profile" }).focus();
  await user.keyboard("{ArrowRight}{Enter}");
  expect(screen.getByRole("tab", { name: "Conversation" })).toHaveFocus();
  expect(screen.getByRole("tab", { name: "Conversation" })).toHaveAttribute("aria-selected", "true");
});
