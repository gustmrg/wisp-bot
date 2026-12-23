import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConnectionsView } from "../../shared/connections";
import type { WispApi } from "../../shared/contracts";
import { rankFilePaths } from "../../shared/file-mentions";
import { messageWithAttachments, type AttachWorkspaceFilesOptions } from "../../shared/workspace";
import type { ChatView } from "@/chat-data";
import { circleChatView, wispChatView } from "@/test/chat-fixtures";
import { ChatComposer } from "@/components/chat-composer";
import { ActiveConnectionContext } from "@/features/connections/active-connection";
import { notifyProviderCredentialsChanged } from "@/lib/voice-credentials";

function wisp(id: string, name = id): ChatView {
  return wispChatView(id, { wisp: { name } });
}

const defaultProps = {
  status: "idle" as const,
  acknowledging: false,
  onAbort: vi.fn(),
  onSend: vi.fn(),
};

describe("ChatComposer", () => {
  it("starts a new topic from the + menu only after confirmation", async () => {
    const user = userEvent.setup();
    const onNewTopic = vi
      .fn<() => Promise<string | null>>()
      .mockResolvedValueOnce("Wait for the Wisp to finish before changing its context.")
      .mockResolvedValueOnce(null);
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} onNewTopic={onNewTopic} />);
    await user.click(screen.getByRole("button", { name: "Attach, schedule or new topic" }));
    await user.click(await screen.findByRole("button", { name: "New topic" }));
    expect(onNewTopic).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(await screen.findByRole("button", { name: "New topic" }));
    await user.click(screen.getByRole("button", { name: "Start new topic" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/finish/);
    await user.click(screen.getByRole("button", { name: "Start new topic" }));
    expect(onNewTopic).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Start new topic" })).toBeNull());
  });

  it("offers a new topic only for an idle Wisp", async () => {
    const user = userEvent.setup();
    const onNewTopic = vi.fn(async () => null);
    const { rerender } = render(
      <ChatComposer {...defaultProps} status="working" chat={wisp("one", "One")} onNewTopic={onNewTopic} />,
    );
    await user.click(screen.getByRole("button", { name: "Attach, schedule or new topic" }));
    expect(await screen.findByRole("button", { name: "New topic" })).toBeDisabled();
    rerender(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
    expect(screen.queryByRole("button", { name: "New topic" })).toBeNull();
  });

  it("offers only a new topic in a circle, once it has members and they are idle", async () => {
    const user = userEvent.setup();
    const onNewTopic = vi.fn(async () => null);
    const atlas = wispChatView("atlas", { wisp: { name: "Atlas" } }).wisp;
    const { rerender } = render(
      <ChatComposer {...defaultProps} chat={circleChatView("crew", [], { name: "Crew" })} onNewTopic={onNewTopic} />,
    );
    await user.click(screen.getByRole("button", { name: "Start a new topic" }));
    expect(await screen.findByRole("button", { name: "New topic" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Attach files" })).toBeNull();

    rerender(
      <ChatComposer
        {...defaultProps}
        chat={circleChatView("crew", [atlas], { name: "Crew" })}
        onNewTopic={onNewTopic}
      />,
    );
    await user.click(screen.getByRole("button", { name: "New topic" }));
    expect(screen.getByText(/Every Wisp here answers your next message/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Start new topic" }));
    expect(onNewTopic).toHaveBeenCalledOnce();
  });

  it("keeps the unsent draft when it remounts, as after a reconnect", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
    await user.type(screen.getByRole("combobox", { name: "Message One" }), "Half a thought");
    unmount();

    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
    expect(screen.getByRole("combobox", { name: "Message One" })).toHaveValue("Half a thought");
  });

  it("keeps each conversation's draft apart and forgets one once sent", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const { rerender } = render(<ChatComposer {...defaultProps} key="one" chat={wisp("one", "One")} onSend={onSend} />);
    await user.type(screen.getByRole("combobox", { name: "Message One" }), "Hello{Enter}");
    expect(onSend).toHaveBeenCalledWith("Hello");
    await user.type(screen.getByRole("combobox", { name: "Message One" }), "Unsent");

    rerender(<ChatComposer {...defaultProps} key="two" chat={wisp("two", "Two")} onSend={onSend} />);
    expect(screen.getByRole("combobox", { name: "Message Two" })).toHaveValue("");
    rerender(<ChatComposer {...defaultProps} key="one" chat={wisp("one", "One")} onSend={onSend} />);
    expect(screen.getByRole("combobox", { name: "Message One" })).toHaveValue("Unsent");
  });

  it("schedules the draft from the shortcut instead of sending it", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const onSchedule = vi.fn(async () => null);
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} onSend={onSend} onSchedule={onSchedule} />);
    const input = screen.getByRole("combobox", { name: "Message One" });
    await user.type(input, "Good morning");
    await user.keyboard("{Control>}{Shift>}{Enter}{/Shift}{/Control}");
    await user.click(await screen.findByRole("button", { name: /Tomorrow morning/ }));

    expect(onSchedule).toHaveBeenCalledWith("Good morning", expect.any(Date));
    const at = (onSchedule.mock.calls[0] as unknown as [string, Date])[1];
    expect([at.getHours(), at.getMinutes()]).toEqual([9, 0]);
    expect(onSend).not.toHaveBeenCalled();
    await waitFor(() => expect(input).toHaveValue(""));
  });

  it("schedules at a custom time without submitting the message", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const onSchedule = vi.fn(async () => "This Wisp already has too many scheduled messages.");
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} onSend={onSend} onSchedule={onSchedule} />);
    const input = screen.getByRole("combobox", { name: "Message One" });
    await user.type(input, "Later");
    await user.click(screen.getByRole("button", { name: "Attach, schedule or new topic" }));
    await user.click(await screen.findByRole("button", { name: "Schedule send" }));
    await user.click(await screen.findByRole("button", { name: "Set time" }));
    // Picking a time from the + menu only marks the draft; the main button schedules it.
    expect(onSchedule).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Schedule message" }));

    expect(onSchedule).toHaveBeenCalledWith("Later", expect.any(Date));
    expect(onSend).not.toHaveBeenCalled();
    // A failure keeps the draft and says why.
    expect(await screen.findAllByText("This Wisp already has too many scheduled messages.")).not.toHaveLength(0);
    expect(input).toHaveValue("Later");
  });

  it("offers scheduling only when the backend supports it", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
    expect(screen.getByRole("button", { name: "Attach files" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Attach, schedule or new topic" })).toBeNull();
    rerender(<ChatComposer {...defaultProps} chat={wisp("one", "One")} onSchedule={vi.fn(async () => null)} />);
    await user.click(screen.getByRole("button", { name: "Attach, schedule or new topic" }));
    expect(await screen.findByRole("button", { name: "Schedule send" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Attach files" })).toBeEnabled();
  });

  it("lets a time be picked before writing and dropped again", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const onSchedule = vi.fn(async () => null);
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} onSend={onSend} onSchedule={onSchedule} />);
    await user.click(screen.getByRole("button", { name: "Attach, schedule or new topic" }));
    await user.click(await screen.findByRole("button", { name: "Schedule send" }));
    await user.click(await screen.findByRole("button", { name: /Tomorrow morning/ }));

    expect(screen.getByRole("button", { name: "Schedule message" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Remove the scheduled time" }));
    await user.type(screen.getByRole("combobox", { name: "Message One" }), "Now{enter}");

    expect(onSend).toHaveBeenCalledWith("Now");
    expect(onSchedule).not.toHaveBeenCalled();
  });

  it("schedules from the send button's menu", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const onSchedule = vi.fn(async () => null);
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} onSend={onSend} onSchedule={onSchedule} />);
    await user.type(screen.getByRole("combobox", { name: "Message One" }), "Good morning");
    await user.pointer({ keys: "[MouseRight]", target: screen.getByRole("button", { name: "Send message" }) });
    await user.click(await screen.findByRole("menuitem", { name: /Tomorrow morning/ }));

    expect(onSchedule).toHaveBeenCalledWith("Good morning", expect.any(Date));
    expect(onSend).not.toHaveBeenCalled();
  });

  it("keeps the send button's menu open when a long press ends", async () => {
    const onSend = vi.fn();
    render(
      <ChatComposer
        {...defaultProps}
        chat={wisp("one", "One")}
        onSend={onSend}
        onSchedule={vi.fn(async () => null)}
        mobile
      />,
    );
    fireEvent.change(screen.getByRole("combobox", { name: "Message One" }), { target: { value: "Later" } });
    vi.useFakeTimers();
    try {
      const send = screen.getByRole("button", { name: "Send message" });
      fireEvent.touchStart(send, { touches: [{ clientX: 10, clientY: 10 }] });
      act(() => vi.advanceTimersByTime(600));
      expect(screen.getByRole("menu", { name: "Schedule send" })).toBeInTheDocument();
      // A prevented touchend stops the browser's follow-up click, which would close the menu or send.
      expect(fireEvent.touchEnd(send)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    expect(onSend).not.toHaveBeenCalled();
  });

  it("puts voice input in the main button on a phone until there is something to send", async () => {
    const user = userEvent.setup();
    const onAbort = vi.fn();
    const { rerender } = render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} mobile />);
    expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Start voice input" })).toHaveLength(1);

    await user.type(screen.getByRole("combobox", { name: "Message One" }), "Hi");
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    expect(screen.getAllByRole("button", { name: "Start voice input" })).toHaveLength(1);

    // While the Wisp works, the main button queues the draft and stop moves into the field.
    rerender(<ChatComposer {...defaultProps} chat={wisp("one", "One")} mobile status="working" onAbort={onAbort} />);
    expect(screen.getByRole("button", { name: "Queue message" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Start voice input" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Stop response" }));
    expect(onAbort).toHaveBeenCalledOnce();
  });

  it("stops background tasks without stopping the response, and says when the response's stop ends both", async () => {
    const user = userEvent.setup();
    const onAbort = vi.fn();
    const backgroundTask = vi
      .fn<WispApi["backgroundTask"]>()
      .mockResolvedValueOnce({ ok: false, error: { code: "unavailable", message: "Try again.", retryable: true } })
      .mockResolvedValue({ ok: true, value: {} });
    vi.stubGlobal("wisp", { ...window.wisp, backgroundTask });
    const chat = { ...wisp("one", "One"), hasTasks: true };
    render(<ChatComposer {...defaultProps} chat={chat} status="working" onAbort={onAbort} />);
    // With nothing typed, one button stops everything.
    expect(screen.queryByRole("button", { name: "Stop all background tasks" })).toBeNull();
    await user.type(screen.getByRole("combobox", { name: "Message One" }), "Next");

    await user.click(screen.getByRole("button", { name: "Stop all background tasks" }));
    expect(backgroundTask).toHaveBeenCalledWith({ action: "stop", conversationId: "one" });
    expect(await screen.findByText("Try again.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Stop all background tasks" }));
    await waitFor(() => expect(screen.queryByText("Try again.")).toBeNull());
    expect(onAbort).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Stop response and background tasks" }));
    expect(onAbort).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("uses Enter for newlines on mobile and sends only through the send control", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    render(
      <ChatComposer
        {...defaultProps}
        chat={wisp("one", "One")}
        onSend={onSend}
        autoFocus={false}
        enterToSend={false}
      />,
    );
    const input = screen.getByRole("combobox", { name: "Message One" });
    expect(input).not.toHaveFocus();
    await user.type(input, "First line{enter}Second line");
    expect(onSend).not.toHaveBeenCalled();
    expect(input).toHaveValue("First line\nSecond line");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenCalledWith("First line\nSecond line");
  });
  it("attaches workspace files, lets one be removed, and lists the rest in the sent message", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const attachWorkspaceFiles = vi.fn(async () => ({
      ok: true as const,
      value: {
        files: [
          { name: "a.txt", path: "inbox/a.txt", size: 1 },
          { name: "b.csv", path: "inbox/b.csv", size: 2 },
        ],
        workspace: { usedBytes: 3, quotaBytes: 1024 },
      },
    }));
    Object.defineProperty(window, "wisp", { configurable: true, value: { attachWorkspaceFiles } });
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} onSend={onSend} />);

    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Attach files" }));
    expect(attachWorkspaceFiles).toHaveBeenCalledWith(
      { conversationId: "one" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    await user.click(await screen.findByRole("button", { name: "Remove b.csv from this message" }));
    await user.click(screen.getByRole("button", { name: "Send message" }));

    expect(onSend).toHaveBeenCalledWith("Attached to the workspace:\n- `inbox/a.txt`");
    expect(screen.queryByRole("list", { name: "Attached files" })).not.toBeInTheDocument();
  });

  it("offers attaching files when Wisps run on a server elsewhere", () => {
    const remote: ConnectionsView = {
      activeId: "home",
      profiles: [],
      status: { profileId: "home", phase: "connected", epoch: 1 },
      secureStorageAvailable: true,
    };
    render(
      <ActiveConnectionContext.Provider value={remote}>
        <ChatComposer {...defaultProps} chat={wisp("one", "One")} />
      </ActiveConnectionContext.Provider>,
    );
    expect(screen.getByRole("button", { name: "Attach files" })).toBeVisible();
  });

  it("shows why files could not be attached", async () => {
    const user = userEvent.setup();
    const attachWorkspaceFiles = vi.fn(async () => ({
      ok: false as const,
      error: { code: "invalid_request" as const, message: "This Wisp's workspace is full.", retryable: false },
    }));
    Object.defineProperty(window, "wisp", { configurable: true, value: { attachWorkspaceFiles } });
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);

    await user.click(screen.getByRole("button", { name: "Attach files" }));

    expect(await screen.findByText("This Wisp's workspace is full.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(attachWorkspaceFiles).toHaveBeenCalledTimes(2);
  });

  it("attaches any files dropped on the composer and keeps the draft", async () => {
    const user = userEvent.setup();
    const attachWorkspaceFiles = vi.fn(async () => ({
      ok: true as const,
      value: {
        files: [
          { name: "photo.png", path: "inbox/photo.png", size: 3 },
          { name: "bill.pdf", path: "inbox/bill.pdf", size: 1 },
        ],
        workspace: {},
      },
    }));
    Object.defineProperty(window, "wisp", { configurable: true, value: { attachWorkspaceFiles } });
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
    const input = screen.getByRole("combobox", { name: "Message One" });
    await user.type(input, "Look at this");

    fireEvent.dragEnter(input, { dataTransfer: { types: ["Files"] } });
    expect(screen.getByText("Drop files to attach")).toBeVisible();
    fireEvent.drop(input, {
      dataTransfer: {
        types: ["Files"],
        files: [new File([new Uint8Array([1, 2, 3])], "photo.png"), new File([new Uint8Array([4])], "bill.pdf")],
      },
    });

    expect(screen.queryByText("Drop files to attach")).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Remove bill.pdf from this message" })).toBeVisible();
    expect(attachWorkspaceFiles).toHaveBeenCalledWith(
      {
        conversationId: "one",
        files: [
          { name: "photo.png", content: new Uint8Array([1, 2, 3]) },
          { name: "bill.pdf", content: new Uint8Array([4]) },
        ],
      },
      expect.anything(),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(input).toHaveValue("Look at this");
  });

  it("tries the same dropped files again, and takes none in a circle", async () => {
    const user = userEvent.setup();
    const attachWorkspaceFiles = vi.fn(async () => ({
      ok: false as const,
      error: { code: "invalid_request" as const, message: "This Wisp's workspace is full.", retryable: false },
    }));
    Object.defineProperty(window, "wisp", { configurable: true, value: { attachWorkspaceFiles } });
    const { rerender } = render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
    const drop = { dataTransfer: { types: ["Files"], files: [new File(["a"], "a.JPG"), new File(["b"], "b.webp")] } };

    fireEvent.drop(screen.getByRole("combobox"), drop);
    expect(await screen.findByText("This Wisp's workspace is full.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(attachWorkspaceFiles).toHaveBeenCalledTimes(2);
    expect(attachWorkspaceFiles).toHaveBeenLastCalledWith(
      {
        conversationId: "one",
        files: [expect.objectContaining({ name: "a.JPG" }), expect.objectContaining({ name: "b.webp" })],
      },
      expect.anything(),
    );

    rerender(<ChatComposer {...defaultProps} chat={circleChatView("team", [wispChatView("atlas").wisp])} />);
    fireEvent.dragEnter(screen.getByRole("combobox"), drop);
    fireEvent.drop(screen.getByRole("combobox"), drop);
    expect(screen.queryByText("Drop files to attach")).not.toBeInTheDocument();
    expect(attachWorkspaceFiles).toHaveBeenCalledTimes(2);
  });

  it("shows a message being queued on the send button, not in a line above the composer", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
    await user.type(screen.getByRole("combobox", { name: "Message One" }), "Hello");
    rerender(<ChatComposer {...defaultProps} chat={wisp("one", "One")} acknowledging />);

    const send = screen.getByRole("button", { name: "Send message" });
    expect(send).toHaveAttribute("aria-busy", "true");
    expect(send).toBeDisabled();
    expect(send.querySelector("svg")).toHaveClass("animate-spin");
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    expect(screen.getByText("Queueing your message…")).toHaveClass("sr-only");
  });

  it("says which file is being sent and cancels an attach that does not finish", async () => {
    const user = userEvent.setup();
    let signal: AbortSignal | undefined;
    const attachWorkspaceFiles = vi.fn(
      (_request: unknown, options: AttachWorkspaceFilesOptions) =>
        new Promise<never>(() => {
          signal = options.signal;
          options.onProgress?.({ phase: "sending", name: "photo.jpg", index: 1, count: 2 });
        }),
    );
    Object.defineProperty(window, "wisp", { configurable: true, value: { attachWorkspaceFiles } });
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);

    await user.click(screen.getByRole("button", { name: "Attach files" }));
    // The progress is a chip in the composer, not a line above it.
    const box = document.querySelector(".composer-box") as HTMLElement;
    expect(await within(box).findByText("Sending photo.jpg (2 of 2)…")).toBeVisible();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    expect(screen.getByRole("button", { name: "Attach files" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Cancel attaching" }));
    expect(signal?.aborted).toBe(true);
    expect(screen.queryByText("Sending photo.jpg (2 of 2)…")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Attach files" })).toBeEnabled();
  });

  it.each([
    [["text"], "photo.png", /won't be able to read the attached image/, false],
    [["text"], "scan.pdf", /can read the text of PDFs, but not scanned pages/, false],
    [["text", "image"], "photo.png", null, false],
    [["text"], "notes.txt", null, false],
    [["text"], "photo.png", /Vision \(Provider\) will read the attached image for it/, true],
    [["text"], "scan.pdf", /Vision \(Provider\) reads any scanned pages for it/, true],
    [["text", "image"], "photo.png", null, true],
  ] as const)(
    "with %j input, says what the model misses in %s (image model: %s)",
    async (input, name, hint, withImageModel) => {
      const user = userEvent.setup();
      const selection = { providerId: "provider", modelId: "model" };
      Object.defineProperty(window, "wisp", {
        configurable: true,
        value: {
          attachWorkspaceFiles: vi.fn(async () => ({
            ok: true as const,
            value: { files: [{ name, path: `inbox/${name}`, size: 1 }], workspace: { usedBytes: 1, quotaBytes: 1024 } },
          })),
          getConversationModel: vi.fn(async () => ({
            ok: true,
            value: { override: null, effective: selection, applied: selection, pending: null, status: "idle" },
          })),
          getAiSettings: vi.fn(async () => ({
            ok: true,
            value: {
              providers: [
                {
                  id: "provider",
                  name: "Provider",
                  models: [
                    { id: "model", name: "Model", input, reasoning: false, contextWindow: 1, maxOutputTokens: 1 },
                    {
                      id: "vision",
                      name: "Vision",
                      input: ["text", "image"],
                      reasoning: false,
                      contextWindow: 1,
                      maxOutputTokens: 1,
                    },
                  ],
                },
              ],
              ...(withImageModel
                ? {
                    auxiliary: {
                      imageUnderstanding: {
                        selection: { providerId: "provider", modelId: "vision" },
                        unavailable: null,
                      },
                    },
                  }
                : {}),
            },
          })),
          subscribeToAgentEvents: vi.fn(() => () => undefined),
        },
      });
      render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);

      await user.click(screen.getByRole("button", { name: "Attach files" }));
      await screen.findByRole("button", { name: `Remove ${name} from this message` });

      if (hint) expect(await screen.findByText(hint)).toBeVisible();
      else expect(screen.queryByText(/can't see images/)).not.toBeInTheDocument();
    },
  );

  it("submits Enter, preserves Shift+Enter, and clears a submitted draft", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} onSend={onSend} />);
    const input = screen.getByRole("combobox", { name: "Message One" });

    await user.type(input, "First line{shift>}{enter}{/shift}Second line");
    expect(onSend).not.toHaveBeenCalled();
    await user.type(input, "{enter}");

    expect(onSend).toHaveBeenCalledWith("First line\nSecond line");
    expect(input).toHaveValue("");
  });

  it("resets and focuses when the keyed conversation changes", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<ChatComposer key="one" {...defaultProps} chat={wisp("one", "One")} />);
    await user.type(screen.getByRole("combobox", { name: "Message One" }), "unsent");

    rerender(<ChatComposer key="two" {...defaultProps} chat={wisp("two", "Two")} />);

    const next = screen.getByRole("combobox", { name: "Message Two" });
    expect(next).toHaveValue("");
    expect(next).toHaveFocus();
  });

  it("disables a circle with no members and exposes the active stop control", () => {
    const onAbort = vi.fn();
    const circle = circleChatView("crew", [], { name: "Crew" });
    const { rerender } = render(<ChatComposer {...defaultProps} chat={circle} />);
    expect(screen.getByRole("combobox", { name: "Message Crew" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Add Wisps to this circle");

    rerender(<ChatComposer {...defaultProps} chat={wisp("one", "One")} status="working" onAbort={onAbort} />);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    screen.getByRole("button", { name: "Stop response" }).click();
    expect(onAbort).toHaveBeenCalledOnce();
  });

  it("sends to a circle and completes mentions of its members", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const atlas = wispChatView("atlas", { wisp: { name: "Atlas", role: "Research" } }).wisp;
    const nova = wispChatView("nova", { wisp: { name: "Nova Lee", role: "Writing" } }).wisp;
    render(
      <ChatComposer {...defaultProps} onSend={onSend} chat={circleChatView("crew", [atlas, nova], { name: "Crew" })} />,
    );
    const input = screen.getByRole("combobox", { name: "Message Crew" });

    await user.type(input, "Ask @");
    const list = screen.getByRole("listbox", { name: "Mention a Wisp" });
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "AtlasResearch",
      "Nova LeeWriting",
    ]);
    expect(input).toHaveAttribute("aria-expanded", "true");
    await user.type(input, "n");
    expect(screen.getAllByRole("option")).toHaveLength(1);
    await user.keyboard("{Enter}");
    expect(input).toHaveValue("Ask @Nova Lee ");
    expect(list).not.toBeInTheDocument();

    await user.type(input, "and @at{Tab}to check{Enter}");
    expect(onSend).toHaveBeenCalledWith("Ask @Nova Lee and @Atlas to check");

    // Escape leaves what was typed; an @ inside a word is no mention.
    await user.type(input, "@x{Escape}");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    await user.clear(input);
    await user.type(input, "ada@");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("completes mentions of the files the Wisp's workspace finds for what follows the @", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const files = ["notes.md", "docs/plan.md", "inbox/meeting notes.md"];
    const searchWorkspaceFiles = vi.fn<WispApi["searchWorkspaceFiles"]>(async ({ query }) => ({
      ok: true,
      value: { paths: rankFilePaths(files, query), empty: false },
    }));
    Object.defineProperty(window, "wisp", { configurable: true, value: { searchWorkspaceFiles } });
    render(<ChatComposer {...defaultProps} onSend={onSend} chat={wisp("atlas", "Atlas")} />);
    const input = screen.getByRole("combobox", { name: "Message Atlas" });

    await user.type(input, "Compare @");
    const list = await screen.findByRole("listbox", { name: "Mention a workspace file" });
    expect(searchWorkspaceFiles).toHaveBeenLastCalledWith({ conversationId: "atlas", query: "" });
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "notes.md",
      "plan.mddocs",
      "meeting notes.mdinbox",
    ]);
    await user.type(input, "me");
    expect(searchWorkspaceFiles).toHaveBeenLastCalledWith({ conversationId: "atlas", query: "me" });
    await waitFor(() =>
      expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["meeting notes.mdinbox"]),
    );
    await user.keyboard("{Enter}");
    expect(input).toHaveValue('Compare @"inbox/meeting notes.md" ');
    expect(list).not.toBeInTheDocument();

    await user.type(input, "with @pla");
    expect(await screen.findByRole("option", { name: "plan.mddocs" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
    await user.keyboard("{Tab}{Enter}");
    expect(onSend).toHaveBeenCalledWith('Compare @"inbox/meeting notes.md" with @docs/plan.md');
  });

  it("says when the workspace has no files or none match, and still sends on Enter", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const searchWorkspaceFiles = vi
      .fn<WispApi["searchWorkspaceFiles"]>()
      .mockResolvedValueOnce({ ok: true, value: { paths: [], empty: true } })
      .mockResolvedValue({ ok: true, value: { paths: [], empty: false } });
    Object.defineProperty(window, "wisp", { configurable: true, value: { searchWorkspaceFiles } });
    render(<ChatComposer {...defaultProps} onSend={onSend} chat={wisp("atlas", "Atlas")} />);
    const input = screen.getByRole("combobox", { name: "Message Atlas" });

    await user.type(input, "Read @");
    expect(await screen.findByText("No files in the workspace yet")).toBeInTheDocument();
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(input).toHaveAttribute("aria-expanded", "false");
    await user.keyboard("{Escape}");
    expect(screen.queryByText("No files in the workspace yet")).not.toBeInTheDocument();

    await user.type(input, " or @zz");
    expect(await screen.findByText("No files match")).toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(onSend).toHaveBeenCalledWith("Read @ or @zz");
  });

  it("puts follow-ups the stopped turn never read back into the draft, after what is typed", async () => {
    const user = userEvent.setup();
    const onAbort = vi.fn(async () => [
      {
        id: "q1",
        conversationId: "steer",
        createdAt: "2026-10-18T12:00:00.000Z",
        text: messageWithAttachments("Only the summary", [{ path: "inbox/notes.md" }]),
        followUp: true as const,
      },
      { id: "q2", conversationId: "steer", createdAt: "2026-10-18T12:00:01.000Z", text: "In Portuguese" },
    ]);
    render(<ChatComposer {...defaultProps} chat={wisp("steer", "Steer")} status="working" onAbort={onAbort} />);
    const input = screen.getByRole("combobox", { name: "Message Steer" });
    await user.type(input, "Draft");

    await user.click(screen.getByRole("button", { name: "Stop response" }));

    await waitFor(() => expect(input).toHaveValue("Draft\n\nOnly the summary\n\nIn Portuguese"));
    expect(screen.getByText("notes.md")).toBeInTheDocument();
  });

  it("keeps draft updates below unrelated siblings", async () => {
    const user = userEvent.setup();
    const renderSibling = vi.fn();
    function UnrelatedSidebar() {
      renderSibling();
      return <aside>Sidebar</aside>;
    }
    render(
      <>
        <UnrelatedSidebar />
        <ChatComposer {...defaultProps} chat={wisp("one", "One")} />
      </>,
    );

    await user.type(screen.getByRole("combobox", { name: "Message One" }), "local draft");

    expect(renderSibling).toHaveBeenCalledOnce();
  });
});

it("blocks first-run sends without losing the draft and offers configuration", async () => {
  const user = userEvent.setup();
  const onSend = vi.fn();
  const onConfigure = vi.fn();
  const props = { ...defaultProps, chat: wisp("new", "New"), onSend, onConfigure };
  const { rerender } = render(<ChatComposer {...props} status="configuration_required" />);
  const input = screen.getByRole("combobox", { name: "Message New" });
  await user.type(input, "First task{enter}");
  expect(onSend).not.toHaveBeenCalled();
  expect(input).toHaveValue("First task");
  expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Configure AI model" }));
  expect(onConfigure).toHaveBeenCalledOnce();
  rerender(<ChatComposer {...props} status="idle" />);
  expect(input).toHaveValue("First task");
  await user.click(screen.getByRole("button", { name: "Send message" }));
  expect(onSend).toHaveBeenCalledWith("First task");
});

describe("ChatComposer voice input", () => {
  class FakeMediaRecorder extends EventTarget {
    static isTypeSupported = (type: string) => type === "audio/webm;codecs=opus";
    state: RecordingState = "inactive";
    mimeType = "audio/webm;codecs=opus";
    start() {
      this.state = "recording";
    }
    // Like the real one, it stops at once and reports it later.
    stop() {
      this.state = "inactive";
      setTimeout(() => {
        this.dispatchEvent(Object.assign(new Event("dataavailable"), { data: new Blob(["voice"]) }));
        this.dispatchEvent(new Event("stop"));
      });
    }
  }
  const track = Object.assign(new EventTarget(), { stop: vi.fn() });
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [track] }) as unknown as MediaStream);
  const microphone = { kind: "audioinput", deviceId: "default", label: "" } as MediaDeviceInfo;
  const enumerateDevices = vi.fn(async () => [microphone]);
  let mediaDevices: EventTarget;
  const getVoiceSettings = vi.fn<WispApi["getVoiceSettings"]>();
  function voiceSettings(credentialConfigured: boolean): Awaited<ReturnType<WispApi["getVoiceSettings"]>> {
    return {
      ok: true,
      value: {
        secureStorageAvailable: true,
        providers: [{ id: "groq", name: "Groq", credentialConfigured }],
        calls: { credentialConfigured: false },
      },
    };
  }

  type TranscribeAudio = ReturnType<typeof vi.fn<WispApi["transcribeAudio"]>>;
  function setup(
    transcribeAudio: TranscribeAudio = vi.fn<WispApi["transcribeAudio"]>(async () => ({
      ok: true,
      value: { text: "dictated words" },
    })),
  ): TranscribeAudio {
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    enumerateDevices.mockReset().mockResolvedValue([microphone]);
    mediaDevices = Object.assign(new EventTarget(), { getUserMedia, enumerateDevices });
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: mediaDevices });
    getVoiceSettings.mockReset().mockResolvedValue(voiceSettings(true));
    Object.defineProperty(window, "wisp", { configurable: true, value: { transcribeAudio, getVoiceSettings } });
    return transcribeAudio;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    getUserMedia.mockClear();
    track.stop.mockClear();
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined });
  });

  it("blocks clicks and the shortcut without a speech-to-text key and explains why on hover", async () => {
    const user = userEvent.setup();
    setup();
    getVoiceSettings.mockResolvedValue(voiceSettings(false));
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
    await waitFor(() => expect(getVoiceSettings).toHaveBeenCalledOnce());
    const button = screen.getByRole("button", { name: "Start voice input" });
    await waitFor(() => expect(button).toBeDisabled());
    await user.click(button.parentElement!);
    await user.keyboard("{Control>} {/Control}");
    expect(getUserMedia).not.toHaveBeenCalled();
    await user.unhover(button.parentElement!);
    await user.hover(button.parentElement!);
    expect(await screen.findByText("Add a speech-to-text API key in Settings to use voice input.")).toBeVisible();
  });

  it("enables voice input once a key is saved in Settings", async () => {
    setup();
    getVoiceSettings.mockResolvedValue(voiceSettings(false));
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
    const button = screen.getByRole("button", { name: "Start voice input" });
    await waitFor(() => expect(getVoiceSettings).toHaveBeenCalledOnce());
    expect(button).toBeDisabled();
    getVoiceSettings.mockResolvedValue(voiceSettings(true));
    act(() => notifyProviderCredentialsChanged());
    await waitFor(() => expect(button).toBeEnabled());
  });

  it("blocks clicks and the shortcut without a microphone and explains why on hover", async () => {
    const user = userEvent.setup();
    setup();
    enumerateDevices.mockResolvedValue([{ kind: "audiooutput" } as MediaDeviceInfo]);
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
    await waitFor(() => expect(enumerateDevices).toHaveBeenCalledOnce());
    const button = screen.getByRole("button", { name: "Start voice input" });
    expect(button).toBeDisabled();
    await user.click(button.parentElement!);
    await user.keyboard("{Control>} {/Control}");
    expect(getUserMedia).not.toHaveBeenCalled();
    await user.unhover(button.parentElement!);
    await user.hover(button.parentElement!);
    expect(await screen.findByText("No microphone was found. Connect a microphone to use voice input.")).toBeVisible();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("updates the button when microphones are connected or removed", async () => {
    setup();
    enumerateDevices.mockResolvedValue([]);
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
    await waitFor(() => expect(enumerateDevices).toHaveBeenCalledOnce());
    const button = screen.getByRole("button", { name: "Start voice input" });
    expect(button).toBeDisabled();
    enumerateDevices.mockResolvedValue([microphone]);
    await act(async () => mediaDevices.dispatchEvent(new Event("devicechange")));
    expect(button).toBeEnabled();
    enumerateDevices.mockResolvedValue([]);
    await act(async () => mediaDevices.dispatchEvent(new Event("devicechange")));
    expect(button).toBeDisabled();
  });

  it("blocks voice input until device detection finishes", async () => {
    const user = userEvent.setup();
    setup();
    let resolveDevices!: (devices: MediaDeviceInfo[]) => void;
    enumerateDevices.mockReturnValue(
      new Promise((resolve) => {
        resolveDevices = resolve;
      }),
    );
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
    const button = screen.getByRole("button", { name: "Start voice input" });
    expect(button).toBeDisabled();
    await user.keyboard("{Control>} {/Control}");
    expect(getUserMedia).not.toHaveBeenCalled();
    await act(async () => resolveDevices([microphone]));
    expect(button).toBeEnabled();
  });

  it("allows requesting microphone access if enumeration fails", async () => {
    setup();
    enumerateDevices.mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Start voice input" })).toBeEnabled());
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("disables recording if the microphone disappears before it starts", async () => {
    const user = userEvent.setup();
    setup();
    getUserMedia.mockRejectedValueOnce(new DOMException("missing", "NotFoundError"));
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
    const button = screen.getByRole("button", { name: "Start voice input" });
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
    expect(await screen.findByText("No microphone was found.")).toBeInTheDocument();
    expect(button).toBeDisabled();
    await user.keyboard("{Control>} {/Control}");
    expect(getUserMedia).toHaveBeenCalledOnce();
  });

  it("records, transcribes, and inserts the text at the cursor without sending", async () => {
    const user = userEvent.setup();
    const transcribeAudio = setup();
    const onSend = vi.fn();
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} onSend={onSend} />);
    const input = screen.getByRole("combobox", { name: "Message One" });
    await user.type(input, "Please  now");
    (input as HTMLTextAreaElement).setSelectionRange(7, 7);

    await user.click(screen.getByRole("button", { name: "Start voice input" }));
    // Screen readers hear it; on screen the field turns into the recording meter.
    expect(await screen.findByText(/Recording… Press Ctrl\+Space/)).toHaveClass("sr-only");
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    // The main button stops the recording instead of sending.
    expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Stop recording and transcribe" }));

    await waitFor(() => expect(input).toHaveValue("Please dictated words now"));
    expect(transcribeAudio).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "groq",
        modelId: "whisper-large-v3-turbo",
        language: "auto",
        mimeType: "audio/webm",
        audio: expect.any(Uint8Array),
      }),
    );
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(track.stop).toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("fills the composer width with meter bars", async () => {
    const user = userEvent.setup();
    setup();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly callback: ResizeObserverCallback) {}
        observe() {
          this.callback([{ contentRect: { width: 597 } } as ResizeObserverEntry], this as unknown as ResizeObserver);
        }
        disconnect() {}
      },
    );
    const { container } = render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);

    await user.click(screen.getByRole("button", { name: "Start voice input" }));
    await screen.findByRole("button", { name: "Stop recording and transcribe" });

    // 3px bars with 3px gaps: (597 + 3) / 6.
    expect(container.querySelector("[data-voice-meter]")?.children).toHaveLength(100);
  });

  it("sends the transcript right away when auto-send is on", async () => {
    const user = userEvent.setup();
    setup();
    const onSend = vi.fn();
    render(
      <ChatComposer
        {...defaultProps}
        chat={wisp("one", "One")}
        onSend={onSend}
        voice={{
          deviceId: "default",
          providerId: "groq",
          modelId: "whisper-large-v3-turbo",
          language: "auto",
          autoSend: true,
          shortcut: "Ctrl+Space",
        }}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Start voice input" }));
    await user.click(await screen.findByRole("button", { name: "Stop recording and transcribe" }));

    await waitFor(() => expect(onSend).toHaveBeenCalledWith("dictated words"));
    expect(screen.getByRole("combobox", { name: "Message One" })).toHaveValue("");
  });

  it("toggles recording with the shortcut and discards it with Escape", async () => {
    const user = userEvent.setup();
    const transcribeAudio = setup();
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);

    await user.keyboard("{Control>} {/Control}");
    expect(await screen.findByRole("button", { name: "Stop recording and transcribe" })).toBeInTheDocument();
    await user.keyboard("{Escape}");

    expect(await screen.findByRole("button", { name: "Start voice input" })).toBeInTheDocument();
    expect(transcribeAudio).not.toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalled();
  });

  it("ignores the shortcut while the composer is not on screen", async () => {
    const user = userEvent.setup();
    setup();
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} voiceShortcutEnabled={false} />);

    await user.keyboard("{Control>} {/Control}");

    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("points to voice settings when the provider key is missing", async () => {
    const user = userEvent.setup();
    setup(
      vi.fn(async () => ({
        ok: false as const,
        error: {
          code: "configuration_required" as const,
          message: "Add a Groq API key in Settings to use voice input.",
          retryable: false,
        },
      })),
    );
    const onConfigureVoice = vi.fn();
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} onConfigureVoice={onConfigureVoice} />);

    await user.click(screen.getByRole("button", { name: "Start voice input" }));
    await user.click(await screen.findByRole("button", { name: "Stop recording and transcribe" }));
    await user.click(await screen.findByRole("button", { name: "Set up voice input" }));

    expect(screen.getByText("Add a Groq API key in Settings to use voice input.")).toBeInTheDocument();
    expect(onConfigureVoice).toHaveBeenCalledOnce();
  });

  it("keeps a recording that failed to transcribe and sends it again on Try again, with the fallback", async () => {
    const user = userEvent.setup();
    const transcribeAudio = setup(
      vi
        .fn<WispApi["transcribeAudio"]>()
        .mockResolvedValueOnce({
          ok: false,
          error: {
            code: "model_unavailable",
            message: "None of your voice providers could transcribe the recording (Groq, OpenAI). Try again.",
            retryable: true,
          },
        })
        .mockResolvedValueOnce({ ok: true, value: { text: "second try", providerId: "openai", modelId: "whisper-1" } }),
    );
    const fallbacks = [{ providerId: "openai" as const, modelId: "whisper-1" }];
    render(
      <ChatComposer
        {...defaultProps}
        chat={wisp("one", "One")}
        voice={{
          deviceId: "default",
          providerId: "groq",
          modelId: "whisper-large-v3-turbo",
          fallbacks,
          language: "auto",
          autoSend: false,
          shortcut: "Ctrl+Space",
        }}
      />,
    );

    await user.click(await screen.findByRole("button", { name: "Start voice input" }));
    await user.click(await screen.findByRole("button", { name: "Stop recording and transcribe" }));
    expect(await screen.findByText(/None of your voice providers/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Try again" }));

    const input = screen.getByRole("combobox", { name: "Message One" });
    await waitFor(() => expect(input).toHaveValue("second try"));
    // The same recording went again, without recording anew.
    expect(getUserMedia).toHaveBeenCalledOnce();
    const [first, second] = transcribeAudio.mock.calls.map(([request]) => request);
    expect(second?.audio).toEqual(first?.audio);
    expect(first).toMatchObject({ providerId: "groq", fallbacks });
  });

  it("drops a recording the provider could not read, since sending it again would fail the same way", async () => {
    const user = userEvent.setup();
    setup(
      vi.fn(async () => ({
        ok: false as const,
        error: {
          code: "invalid_configuration" as const,
          message: "Groq could not transcribe this recording.",
          retryable: false,
        },
      })),
    );
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);

    await user.click(await screen.findByRole("button", { name: "Start voice input" }));
    await user.click(await screen.findByRole("button", { name: "Stop recording and transcribe" }));
    expect(await screen.findByText("Groq could not transcribe this recording.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  describe("when a recording is cut short", () => {
    const autoSendVoice = {
      deviceId: "default",
      providerId: "groq" as const,
      modelId: "whisper-large-v3-turbo",
      language: "auto" as const,
      autoSend: true,
      shortcut: "Ctrl+Space",
    };

    async function startRecording(user: ReturnType<typeof userEvent.setup>): Promise<void> {
      await user.click(await screen.findByRole("button", { name: "Start voice input" }));
      await screen.findByRole("button", { name: "Stop recording and transcribe" });
    }

    it("keeps it when the composer remounts, as after a reconnect that missed events", async () => {
      const user = userEvent.setup();
      const transcribeAudio = setup();
      const first = render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
      await startRecording(user);

      first.unmount();
      render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);

      expect(await screen.findByText(/The recording stopped early/)).toBeVisible();
      expect(track.stop).toHaveBeenCalled();
      expect(transcribeAudio).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Transcribe" }));
      await waitFor(() => expect(screen.getByRole("combobox", { name: "Message One" })).toHaveValue("dictated words"));
      expect(screen.queryByText(/The recording stopped early/)).toBeNull();
      expect(transcribeAudio).toHaveBeenCalledOnce();
    });

    it("stops when the system takes the microphone, and leaves the text for review despite auto-send", async () => {
      const user = userEvent.setup();
      const transcribeAudio = setup();
      const onSend = vi.fn();
      render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} onSend={onSend} voice={autoSendVoice} />);
      await startRecording(user);

      act(() => void track.dispatchEvent(new Event("mute")));

      expect(await screen.findByText(/The recording stopped early/)).toBeVisible();
      expect(transcribeAudio).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Transcribe" }));
      await waitFor(() => expect(screen.getByRole("combobox", { name: "Message One" })).toHaveValue("dictated words"));
      expect(onSend).not.toHaveBeenCalled();
    });

    it("treats a recorder that stops by itself the same way", async () => {
      const user = userEvent.setup();
      const stops: FakeMediaRecorder[] = [];
      setup();
      vi.stubGlobal(
        "MediaRecorder",
        class extends FakeMediaRecorder {
          constructor() {
            super();
            stops.push(this);
          }
        },
      );
      render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
      await startRecording(user);

      act(() => stops[0]?.stop());

      expect(await screen.findByText(/The recording stopped early/)).toBeVisible();
    });

    it("lets go of it on Discard", async () => {
      const user = userEvent.setup();
      const transcribeAudio = setup();
      const first = render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
      await startRecording(user);
      first.unmount();
      const second = render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);

      await user.click(await screen.findByRole("button", { name: "Discard" }));

      expect(screen.queryByText(/The recording stopped early/)).toBeNull();
      second.unmount();
      render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
      await screen.findByRole("button", { name: "Start voice input" });
      expect(screen.queryByText(/The recording stopped early/)).toBeNull();
      expect(transcribeAudio).not.toHaveBeenCalled();
    });

    it("keeps it with its conversation and its connection only", async () => {
      const user = userEvent.setup();
      setup();
      const connection = (activeId: string) =>
        ({
          activeId,
          profiles: [],
          status: { profileId: activeId, phase: "connected", epoch: 1 },
        }) as unknown as ConnectionsView;
      const composer = (activeId: string, id: string) => (
        <ActiveConnectionContext.Provider value={connection(activeId)}>
          <ChatComposer {...defaultProps} key={id} chat={wisp(id, id)} />
        </ActiveConnectionContext.Provider>
      );
      const view = render(composer("server", "one"));
      await startRecording(user);
      view.unmount();
      const elsewhere = render(composer("server", "two"));
      await screen.findByRole("button", { name: "Start voice input" });
      await act(async () => new Promise((resolve) => setTimeout(resolve)));
      expect(screen.queryByText(/The recording stopped early/)).toBeNull();
      elsewhere.unmount();

      const otherConnection = render(composer("local", "one"));
      await screen.findByRole("button", { name: "Start voice input" });
      expect(screen.queryByText(/The recording stopped early/)).toBeNull();
      otherConnection.unmount();

      render(composer("server", "one"));
      expect(await screen.findByText(/The recording stopped early/)).toBeVisible();
    });

    it("keeps one whose transcription had not finished when the composer remounted", async () => {
      const user = userEvent.setup();
      const transcribeAudio = setup(
        vi
          .fn<WispApi["transcribeAudio"]>()
          .mockReturnValueOnce(new Promise(() => undefined))
          .mockResolvedValueOnce({ ok: true, value: { text: "dictated words" } }),
      );
      const first = render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
      await startRecording(user);
      await user.click(screen.getByRole("button", { name: "Stop recording and transcribe" }));
      await waitFor(() => expect(transcribeAudio).toHaveBeenCalledOnce());

      first.unmount();
      render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);

      expect(await screen.findByText("This recording was not transcribed.")).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(screen.getByRole("combobox", { name: "Message One" })).toHaveValue("dictated words"));
    });

    it("still discards a recording cancelled with Escape", async () => {
      const user = userEvent.setup();
      setup();
      const first = render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
      await startRecording(user);
      await user.keyboard("{Escape}");
      await screen.findByRole("button", { name: "Start voice input" });

      first.unmount();
      render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
      await screen.findByRole("button", { name: "Start voice input" });
      await act(async () => new Promise((resolve) => setTimeout(resolve)));
      expect(screen.queryByText(/The recording stopped early/)).toBeNull();
      expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();
    });
  });

  it("keeps the screen on only while recording", async () => {
    const user = userEvent.setup();
    setup();
    const sentinel = { released: false, release: vi.fn(async () => undefined) };
    const request = vi.fn(async () => sentinel);
    Object.defineProperty(navigator, "wakeLock", { configurable: true, value: { request } });
    try {
      render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);
      const start = await screen.findByRole("button", { name: "Start voice input" });
      await waitFor(() => expect(start).toBeEnabled());
      expect(request).not.toHaveBeenCalled();

      await user.click(start);
      await waitFor(() => expect(request).toHaveBeenCalledWith("screen"));

      await user.click(await screen.findByRole("button", { name: "Stop recording and transcribe" }));
      await waitFor(() => expect(sentinel.release).toHaveBeenCalled());
    } finally {
      Reflect.deleteProperty(navigator, "wakeLock");
    }
  });

  it("explains a denied microphone", async () => {
    const user = userEvent.setup();
    setup();
    getUserMedia.mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
    render(<ChatComposer {...defaultProps} chat={wisp("one", "One")} />);

    await user.click(screen.getByRole("button", { name: "Start voice input" }));

    expect(await screen.findByText("Microphone access was denied.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start voice input" })).toBeEnabled();
  });
});
