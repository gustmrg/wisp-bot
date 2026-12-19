import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

import type { SequencedConversationAgentEvent } from "../../shared/contracts";
import type { MemoryEntryView, MemoryView } from "../../shared/memory";
import { UserMemorySettings, WispMemorySettings } from "./wisp-memory-settings";

function entry(
  id: string,
  text: string,
  scope: "user" | "wisp",
  extra: Partial<MemoryEntryView> = {},
): MemoryEntryView {
  return {
    id,
    scope,
    wispId: scope === "wisp" ? "lumi" : null,
    text,
    source: "owner",
    status: "active",
    replaces: null,
    observedAt: "2026-10-23T12:00:00.000Z",
    expiresAt: null,
    createdAt: "2026-10-23T12:00:00.000Z",
    updatedAt: "2026-10-23T12:00:00.000Z",
    ...extra,
  };
}

const view: MemoryView = {
  entries: [
    entry("m1", "Prefers short answers.", "user"),
    entry("m2", "Works on Wisp Bot.", "wisp", { source: "agent" }),
    entry("m3", "Old fact.", "wisp", { status: "removed" }),
  ],
  usage: [
    { scope: "user", used: 22, limit: 1500 },
    { scope: "wisp", used: 18, limit: 4000 },
  ],
};

function mockWisp(overrides: Record<string, unknown> = {}) {
  let listener: ((event: SequencedConversationAgentEvent) => void) | undefined;
  const api = {
    getMemory: vi.fn(async () => ({ ok: true as const, value: view })),
    applyMemory: vi.fn(async () => ({ ok: true as const, value: view })),
    exportMemory: vi.fn(async () => ({
      ok: true as const,
      value: { fileName: "MEMORY.md", markdown: "# MEMORY.md\n\n- Works on Wisp Bot.\n" },
    })),
    subscribeToAgentEvents: (next: typeof listener) => {
      listener = next;
      return () => undefined;
    },
    ...overrides,
  };
  Object.defineProperty(window, "wisp", { configurable: true, value: api });
  return { api, emit: (event: SequencedConversationAgentEvent) => listener?.(event) };
}

const props = {
  conversationId: "one",
  memoryOff: false,
  onChangeMemoryOff: vi.fn(),
  dreamingOff: false,
  onChangeDreamingOff: vi.fn(),
};

function aiSettings(dreaming?: { selection: { providerId: string; modelId: string } | null }) {
  return vi.fn(async () => ({ ok: true as const, value: { auxiliary: { dreaming } } }));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("lists the Wisp's own memory with its use, origin and history, and points to About you", async () => {
  const user = userEvent.setup();
  mockWisp();
  const onOpenAboutYou = vi.fn();
  render(<WispMemorySettings {...props} onOpenAboutYou={onOpenAboutYou} />);

  const wisp = await screen.findByRole("region", { name: "This Wisp" });
  expect(within(wisp).getByText("Works on Wisp Bot.")).toBeInTheDocument();
  expect(within(wisp).getByText("18 / 4,000 characters")).toBeInTheDocument();
  expect(within(wisp).getByText(/^Wisp · /)).toBeInTheDocument();
  expect(within(wisp).getByText("Removed and replaced (1)")).toBeInTheDocument();
  // What every Wisp knows about the person is kept in Settings → General.
  expect(screen.queryByRole("region", { name: "About you" })).not.toBeInTheDocument();
  expect(screen.queryByText("Prefers short answers.")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Open About you" }));
  expect(onOpenAboutYou).toHaveBeenCalled();
});

it("lists what every Wisp knows about the person without a Wisp", async () => {
  const { api } = mockWisp();
  render(<UserMemorySettings />);

  const about = await screen.findByRole("region", { name: "About you" });
  expect(api.getMemory).toHaveBeenCalledWith({});
  expect(within(about).getByText("Prefers short answers.")).toBeInTheDocument();
  expect(within(about).getByText("22 / 1,500 characters")).toBeInTheDocument();
  expect(within(about).getByText(/^You · /)).toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "This Wisp" })).not.toBeInTheDocument();
});

it("turns the Wisp's memory off and on, keeping its entries, and says when it could not (SWE-228)", async () => {
  const user = userEvent.setup();
  mockWisp();
  const onChangeMemoryOff = vi.fn(async () => true);
  const { rerender } = render(<WispMemorySettings {...props} onChangeMemoryOff={onChangeMemoryOff} />);
  await screen.findByRole("region", { name: "This Wisp" });

  const toggle = screen.getByRole("switch", { name: "Use memory" });
  expect(toggle).toHaveAttribute("aria-checked", "true");
  await user.click(toggle);
  expect(onChangeMemoryOff).toHaveBeenLastCalledWith(true);

  rerender(<WispMemorySettings {...props} memoryOff onChangeMemoryOff={onChangeMemoryOff} />);
  expect(screen.getByRole("switch", { name: "Use memory" })).toHaveAttribute("aria-checked", "false");
  expect(screen.getByText(/Every entry is kept for when you turn it back on/)).toBeInTheDocument();
  // The entries stay, to read and edit while memory is off.
  expect(screen.getByText("Works on Wisp Bot.")).toBeInTheDocument();

  onChangeMemoryOff.mockResolvedValueOnce(false);
  await user.click(screen.getByRole("switch", { name: "Use memory" }));
  expect(onChangeMemoryOff).toHaveBeenLastCalledWith(false);
  expect(await screen.findByText("Could not change memory. Please try again.")).toBeInTheDocument();
});

it("turns dreaming off and on while memory is on, and says it needs a dreaming model (SWE-154)", async () => {
  const user = userEvent.setup();
  mockWisp({ getAiSettings: aiSettings({ selection: null }) });
  const onChangeDreamingOff = vi.fn(async () => true);
  const { rerender } = render(<WispMemorySettings {...props} onChangeDreamingOff={onChangeDreamingOff} />);

  const toggle = await screen.findByRole("switch", { name: "Dreaming" });
  expect(toggle).toHaveAttribute("aria-checked", "true");
  expect(screen.getByText(/Needs a dreaming model, chosen in Settings → AI Model/)).toBeInTheDocument();
  await user.click(toggle);
  expect(onChangeDreamingOff).toHaveBeenLastCalledWith(true);

  rerender(<WispMemorySettings {...props} dreamingOff onChangeDreamingOff={onChangeDreamingOff} />);
  expect(screen.getByRole("switch", { name: "Dreaming" })).toHaveAttribute("aria-checked", "false");
  expect(screen.getByText(/saves to memory only when you ask/)).toBeInTheDocument();

  onChangeDreamingOff.mockResolvedValueOnce(false);
  await user.click(screen.getByRole("switch", { name: "Dreaming" }));
  expect(await screen.findByText("Could not change dreaming. Please try again.")).toBeInTheDocument();

  // Without memory there is nothing to dream into.
  rerender(<WispMemorySettings {...props} memoryOff />);
  expect(screen.queryByRole("switch", { name: "Dreaming" })).not.toBeInTheDocument();
});

it("hides dreaming on a server from before it", async () => {
  mockWisp({ getAiSettings: aiSettings() });
  render(<WispMemorySettings {...props} />);
  await screen.findByRole("region", { name: "This Wisp" });
  expect(screen.queryByRole("switch", { name: "Dreaming" })).not.toBeInTheDocument();
});

it("adds, edits, removes and restores entries", async () => {
  const user = userEvent.setup();
  const { api } = mockWisp();
  render(<WispMemorySettings {...props} />);
  const wisp = await screen.findByRole("region", { name: "This Wisp" });

  await user.type(within(wisp).getByRole("textbox", { name: "New entry for This Wisp" }), "Ships on Fridays.");
  await user.click(within(wisp).getByRole("button", { name: "Add" }));
  expect(api.applyMemory).toHaveBeenLastCalledWith({
    conversationId: "one",
    operations: [{ op: "add", scope: "wisp", text: "Ships on Fridays." }],
  });
  expect(within(wisp).getByRole("textbox", { name: "New entry for This Wisp" })).toHaveValue("");

  await user.click(within(wisp).getByRole("button", { name: "Edit Works on Wisp Bot." }));
  const text = within(wisp).getByRole("textbox", { name: "Entry text" });
  await user.clear(text);
  await user.type(text, "Works on Wisp Bot and Aura.");
  await user.click(within(wisp).getByRole("button", { name: "Save" }));
  expect(api.applyMemory).toHaveBeenLastCalledWith({
    conversationId: "one",
    operations: [{ op: "patch", id: "m2", text: "Works on Wisp Bot and Aura." }],
  });

  await user.click(within(wisp).getByRole("button", { name: "Remove Works on Wisp Bot." }));
  expect(api.applyMemory).toHaveBeenLastCalledWith({ conversationId: "one", operations: [{ op: "remove", id: "m2" }] });

  await user.click(within(wisp).getByText("Removed and replaced (1)"));
  await user.click(within(wisp).getByRole("button", { name: "Restore" }));
  expect(api.applyMemory).toHaveBeenLastCalledWith({
    conversationId: "one",
    operations: [{ op: "restore", id: "m3" }],
  });
});

it("edits a scope as text after showing what changes", async () => {
  const user = userEvent.setup();
  const { api } = mockWisp();
  render(<UserMemorySettings />);
  const about = await screen.findByRole("region", { name: "About you" });

  await user.click(within(about).getByRole("button", { name: "Edit as text" }));
  const text = within(about).getByRole("textbox", { name: "About you as text" });
  expect(text).toHaveValue("Prefers short answers.");
  await user.type(text, "{Enter}Lives in Recife.");
  await user.click(within(about).getByRole("button", { name: "Review changes" }));
  expect(within(about).getByRole("status")).toHaveTextContent("1 added");
  expect(api.applyMemory).not.toHaveBeenCalled();

  await user.click(within(about).getByRole("button", { name: "Save changes" }));
  expect(api.applyMemory).toHaveBeenCalledWith({
    operations: [{ op: "add", scope: "user", text: "Lives in Recife." }],
  });
  expect(within(about).queryByRole("textbox", { name: "About you as text" })).not.toBeInTheDocument();
});

it("shows why a change was refused", async () => {
  const user = userEvent.setup();
  mockWisp({
    applyMemory: vi.fn(async () => ({
      ok: false as const,
      error: { code: "invalid_request", message: "Memory already has this as m1." },
    })),
  });
  render(<WispMemorySettings {...props} />);
  const wisp = await screen.findByRole("region", { name: "This Wisp" });
  await user.type(within(wisp).getByRole("textbox", { name: "New entry for This Wisp" }), "x");
  await user.click(within(wisp).getByRole("button", { name: "Add" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Memory already has this as m1.");
  expect(within(wisp).getByRole("textbox", { name: "New entry for This Wisp" })).toHaveValue("x");
});

it("exports a scope as a Markdown file", async () => {
  const user = userEvent.setup();
  const createObjectURL = vi.fn(() => "blob:memory");
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  const { api } = mockWisp();
  render(<WispMemorySettings {...props} />);
  const wisp = await screen.findByRole("region", { name: "This Wisp" });

  await user.click(within(wisp).getByRole("button", { name: "Export MEMORY.md" }));
  expect(api.exportMemory).toHaveBeenCalledWith({ conversationId: "one", scope: "wisp" });
  expect(createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
  expect(click).toHaveBeenCalled();
});

it("reloads when the Wisp saves a memory", async () => {
  const { api, emit } = mockWisp();
  render(<WispMemorySettings {...props} />);
  await screen.findByRole("region", { name: "This Wisp" });
  expect(api.getMemory).toHaveBeenCalledTimes(1);
  await act(async () => {
    emit({
      type: "turn_item",
      conversationId: "one",
      requestId: "request",
      groupId: "request:work",
      item: {
        id: "tool",
        toolName: "save_memory",
        status: "completed",
        startedAt: "2026-10-22T10:00:00.000Z",
        type: "tool",
      },
      sequence: 1,
    });
  });
  expect(api.getMemory).toHaveBeenCalledTimes(2);
});

it("reloads About you when any Wisp saves a memory", async () => {
  const { api, emit } = mockWisp();
  render(<UserMemorySettings />);
  await screen.findByRole("region", { name: "About you" });
  expect(api.getMemory).toHaveBeenCalledTimes(1);
  await act(async () => {
    emit({
      type: "turn_item",
      conversationId: "circle:team",
      requestId: "request",
      groupId: "request:work",
      item: {
        id: "tool",
        toolName: "save_memory",
        status: "completed",
        startedAt: "2026-10-22T10:00:00.000Z",
        type: "tool",
      },
      sequence: 1,
    });
  });
  expect(api.getMemory).toHaveBeenCalledTimes(2);
});
