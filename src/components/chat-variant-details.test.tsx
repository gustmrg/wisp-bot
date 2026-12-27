import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { WispDetails } from "@/components/wisp-details";
import { WispSettingsSectionContent } from "@/components/wisp-settings";
import { wispChatView } from "@/test/chat-fixtures";

const wisp = wispChatView("atlas", { wisp: { name: "Atlas", role: "Research", soul: "Researches" } });

describe("Wisp details", () => {
  it("renders Wisp appearance editing and the soul", () => {
    render(<WispSettingsSectionContent voiceLanguage="auto" chat={wisp} section="profile" onChangeWisp={vi.fn()} />);
    for (const axis of ["Wisp trail", "Wisp body", "Wisp eyes"]) {
      expect(screen.getByRole("group", { name: axis })).toBeVisible();
    }
    expect(screen.getByRole("textbox", { name: "Role (optional)" })).toHaveValue("Research");
    // A written soul opens on its preview.
    expect(screen.getByText("Researches")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "Soul" })).not.toBeInTheDocument();
  });

  it("edits the soul after switching to Edit", async () => {
    const user = userEvent.setup();
    render(<WispSettingsSectionContent voiceLanguage="auto" chat={wisp} section="profile" onChangeWisp={vi.fn()} />);

    await user.click(screen.getByRole("radio", { name: "Edit" }));

    const soul = screen.getByRole("textbox", { name: "Soul" });
    expect(soul).toHaveValue("Researches");
    expect(soul).toHaveAttribute("maxlength", "10000");
  });

  it("opens an empty soul on its preview", () => {
    render(
      <WispSettingsSectionContent
        voiceLanguage="auto"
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
    render(<WispDetails voiceLanguage="auto" chat={wisp} onChangeWisp={vi.fn()} onChangeNotifications={vi.fn()} />);

    expect(screen.getByRole("radio", { name: "Preview" })).toBeChecked();
    expect(screen.queryByRole("textbox", { name: "Soul" })).not.toBeInTheDocument();
  });

  it("keeps Wisp edits local until they are saved", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn(async () => true);
    render(<WispSettingsSectionContent voiceLanguage="auto" chat={wisp} section="profile" onChangeWisp={onChange} />);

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
    render(<WispSettingsSectionContent voiceLanguage="auto" chat={wisp} section="profile" onChangeWisp={onChange} />);

    const name = screen.getByRole("textbox", { name: "Name" });
    await user.type(name, " II");
    await user.click(screen.getByRole("button", { name: "Discard" }));

    expect(name).toHaveValue("Atlas");
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("saves the General tab's profile edits on the desktop", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn(async () => true);
    const onChangeNotifications = vi.fn(async () => true);
    render(
      <WispDetails
        voiceLanguage="auto"
        chat={wisp}
        onChangeWisp={onChange}
        onChangeNotifications={onChangeNotifications}
      />,
    );

    const name = screen.getByRole("textbox", { name: "Name" });
    expect(screen.queryByRole("button", { name: "Save profile" })).not.toBeInTheDocument();

    await user.clear(name);
    await user.type(name, "Nova");

    expect(onChange).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Save profile" }));

    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ name: "Nova", role: "Research" }));
    expect(onChangeNotifications).not.toHaveBeenCalled();
  });

  it("saves the notification setting on the Wisp's conversation", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn(async () => true);
    const onChangeNotifications = vi.fn(async () => true);
    render(
      <WispDetails
        voiceLanguage="auto"
        chat={wisp}
        onChangeWisp={onChange}
        onChangeNotifications={onChangeNotifications}
      />,
    );

    await user.click(screen.getByRole("switch", { name: "Notifications" }));
    await user.click(screen.getByRole("button", { name: "Save profile" }));

    expect(onChange).not.toHaveBeenCalled();
    expect(onChangeNotifications).toHaveBeenCalledWith(false);
  });
});

it("loads model and usage data lazily and keeps model details across tabs", async () => {
  const user = userEvent.setup();
  const getAiSettings = vi.fn(async () => ({
    ok: true,
    value: {
      selection: { providerId: "test", modelId: "model" },
      fallback: { selection: null, unavailable: null },
      secureStorageAvailable: true,
      providers: [
        {
          id: "test",
          name: "Test",
          credentialConfigured: true,
          models: [{ id: "model", name: "Model", input: ["text", "image"], maxOutputTokens: 1000 }],
        },
      ],
    },
  }));
  const getSessionReport = vi.fn(async () => ({ ok: true, value: null }));
  Object.defineProperty(window, "wisp", {
    configurable: true,
    value: {
      getAiSettings,
      getSessionReport,
      getConversationModel: vi.fn(async () => ({
        ok: true,
        value: {
          override: null,
          effective: { providerId: "test", modelId: "model" },
          applied: { providerId: "test", modelId: "model" },
          pending: null,
          status: "idle",
          fallback: "global",
        },
      })),
      manageContext: vi.fn(async () => ({ ok: true, value: { tokens: 0 } })),
      subscribeToAgentEvents: vi.fn(() => () => undefined),
    },
  });
  const onChange = vi.fn();
  render(<WispDetails voiceLanguage="auto" chat={wisp} onChangeWisp={onChange} onChangeNotifications={onChange} />);
  expect(screen.getByRole("tab", { name: "General" })).toHaveAttribute("aria-selected", "true");
  expect(getAiSettings).not.toHaveBeenCalled();
  expect(getSessionReport).not.toHaveBeenCalled();
  await user.clear(screen.getByRole("textbox", { name: "Name" }));
  await user.type(screen.getByRole("textbox", { name: "Name" }), "Unsent name");
  await user.click(screen.getByRole("tab", { name: "Model" }));
  expect(await screen.findByText("Test · model")).toBeVisible();
  expect(screen.getByText("Global model")).toBeVisible();
  await user.click(screen.getByRole("tab", { name: "Usage" }));
  expect(await screen.findByText("No session yet")).toBeVisible();
  await user.click(screen.getByRole("tab", { name: "Model" }));
  expect(screen.getByText("Test · model")).toBeVisible();
  expect(getAiSettings).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole("tab", { name: "General" }));
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Unsent name");
  expect(onChange).not.toHaveBeenCalled();
});

it("supports keyboard navigation between settings tabs", async () => {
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
  render(<WispDetails voiceLanguage="auto" chat={wisp} onChangeWisp={vi.fn()} onChangeNotifications={vi.fn()} />);
  screen.getByRole("tab", { name: "General" }).focus();
  await user.keyboard("{ArrowRight}{Enter}");
  expect(screen.getByRole("tab", { name: "Model" })).toHaveFocus();
  expect(screen.getByRole("tab", { name: "Model" })).toHaveAttribute("aria-selected", "true");
});
