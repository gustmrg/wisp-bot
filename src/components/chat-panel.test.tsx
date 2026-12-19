import { createElement } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Message } from "@/chat-data";
import { ChatPanel, type ChatPanelProps } from "@/components/chat-panel";
import type { MessageWindow } from "@/lib/message-windows";
import { circleChatView, testWisp, wispChatView } from "@/test/chat-fixtures";
import type { ToolApprovalRequest } from "../../shared/tool-policy";

// Counts how often each text's Markdown is rendered, which is the costly part of showing a message.
const markdownRenders = vi.hoisted(() => [] as string[]);
vi.mock("@/components/markdown-view", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/markdown-view")>();
  return {
    MarkdownView: (props: Parameters<typeof actual.MarkdownView>[0]) => {
      markdownRenders.push(props.text);
      return createElement(actual.MarkdownView, props);
    },
  };
});

const ROW_HEIGHT = 40;
const VIEWPORT_HEIGHT = 200;
let viewportHeight = VIEWPORT_HEIGHT;

const atlas = wispChatView("atlas", { wisp: { name: "Atlas", role: "Research", soul: "" } });

function messages(from: number, to: number): Message[] {
  return Array.from({ length: to - from }, (_, index) => ({
    id: `m${from + index}`,
    type: "incoming",
    text: `Message ${from + index}`,
  }));
}

function transcript(held: Message[], overrides: Partial<MessageWindow> = {}): MessageWindow {
  return { epoch: 1, messages: held, olderCursor: null, newerCursor: null, loading: false, ...overrides };
}

// jsdom lays nothing out, so every message row is given a fixed height and the
// scroll position is limited to the content, as a browser limits it.
function rowsOf(element: Element | null): Element[] {
  return [...(element?.querySelectorAll("[data-message-id]") ?? [])];
}

function bottomOf(rows: number): number {
  return Math.max(0, rows * ROW_HEIGHT - viewportHeight);
}

/** Scrolls the transcript as the person does, with the wheel, rather than as content moving under it. */
function scrollAsPerson(scroller: HTMLElement, top: number): void {
  fireEvent.wheel(scroller);
  scroller.scrollTop = top;
  fireEvent.scroll(scroller);
}

// jsdom has no ResizeObserver; the tests report resizes themselves.
let resized: () => void = () => {};
class FakeResizeObserver {
  constructor(callback: ResizeObserverCallback) {
    resized = () => callback([], this as unknown as ResizeObserver);
  }
  observe() {}
  disconnect() {}
}

beforeEach(() => {
  markdownRenders.length = 0;
  viewportHeight = VIEWPORT_HEIGHT;
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
    return rowsOf(this.parentElement).indexOf(this) * ROW_HEIGHT;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(ROW_HEIGHT);
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
    return rowsOf(this).length * ROW_HEIGHT;
  });
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(() => viewportHeight);
  const positions = new WeakMap<Element, number>();
  vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (this: Element) {
    return Math.min(positions.get(this) ?? 0, bottomOf(rowsOf(this).length));
  });
  vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (this: Element, value: number) {
    positions.set(this, Math.max(0, value));
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderPanel(held: MessageWindow | undefined, overrides: Partial<ChatPanelProps> = {}) {
  const props: ChatPanelProps = {
    chat: atlas,
    transcript: held,
    status: "idle",
    acknowledging: false,
    approvals: [],
    onAnswerPrompt: vi.fn(),
    onAbort: vi.fn(),
    onLoadOlder: vi.fn(),
    onLoadNewer: vi.fn(),
    onShowLatest: vi.fn(),
    onOpenDetails: vi.fn(),
    onRetry: vi.fn(),
    onResolveApproval: vi.fn(),
    onSend: vi.fn(),
    ...overrides,
  };
  const view = render(<ChatPanel {...props} />);
  return {
    props,
    scroller: screen.getByLabelText("Atlas conversation"),
    show: (next: MessageWindow | undefined, more: Partial<ChatPanelProps> = {}) =>
      view.rerender(<ChatPanel {...props} {...more} transcript={next} />),
  };
}

describe("ChatPanel transcript", () => {
  it("renders only the reply that is streaming as its text arrives", async () => {
    const user = userEvent.setup();
    const earlier: Message = { id: "earlier", type: "incoming", text: "Earlier reply", status: "complete" };
    const failed: Message = { id: "failed", type: "incoming", text: "Half", status: "failed", retryable: true };
    const reply = (text: string): Message => ({ id: "reply", type: "incoming", text, status: "streaming" });
    const { show } = renderPanel(transcript([earlier, failed, reply("Hel")]), { status: "working" });
    const onRetry = vi.fn();

    // Each piece of text arrives with new handlers, as the app passes them on every render.
    show(transcript([earlier, failed, reply("Hello")]), { status: "working", onAnswerPrompt: vi.fn(), onRetry });

    expect(markdownRenders.filter((text) => text === "Earlier reply")).toHaveLength(1);
    expect(markdownRenders).toContain("Hello");
    // A message that did not render again still reaches the latest handler.
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledWith("failed");
  });

  it("shows tool execution only in the chat, then removes it when the reply starts", () => {
    const request: Message = { id: "request", type: "outgoing", text: "Search the web", status: "complete" };
    const reply: Message = { id: "reply", type: "incoming", text: "", status: "streaming" };
    const { scroller, show } = renderPanel(transcript([request, reply]), {
      status: "working",
      activity: "Searching the web…",
    });

    // The header says it on screen; beside the bubble only a screen reader hears it.
    expect(within(scroller).getByText("Searching the web…")).toHaveClass("sr-only");
    expect(screen.queryByText("Atlas is working…")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();

    show(transcript([request, { ...reply, text: "Here is what I found." }]), {
      status: "working",
      activity: undefined,
    });
    expect(screen.getByText("Here is what I found.")).toBeInTheDocument();
    expect(screen.queryByText("Searching the web…")).not.toBeInTheDocument();
    expect(screen.queryByText("Atlas is working…")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();

    show(transcript([request, { ...reply, text: "Here is what I found.", status: "complete" }]), { status: "idle" });
    expect(screen.queryByRole("list", { name: "Recent tool activity" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Search web — completed/)).not.toBeInTheDocument();
  });

  it("keeps the execution indicator below text the Wisp wrote before using a tool", () => {
    const { scroller } = renderPanel(
      transcript([
        { id: "request", type: "outgoing", text: "Search the web", status: "complete" },
        { id: "request:assistant", type: "incoming", text: "Let me look that up.", status: "complete" },
      ]),
      { status: "working", activity: "Searching the web…" },
    );
    expect(screen.getByText("Let me look that up.")).toBeInTheDocument();
    expect(within(scroller).getByText("Searching the web…")).toBeInTheDocument();
  });

  it("leaves the Wisp's avatar to the header while it works", () => {
    const { scroller } = renderPanel(
      transcript([{ id: "request", type: "outgoing", text: "Search the web", status: "complete" }]),
      { status: "working" },
    );
    const indicator = within(scroller).getByRole("status");
    expect(indicator).toHaveTextContent("Atlas is working…");
    expect(indicator.querySelector("svg")).toBeNull();
  });

  it("keeps the execution indicator hidden when a message is queued during the reply", () => {
    const { scroller } = renderPanel(
      transcript([
        { id: "reply", type: "incoming", text: "Here is what I found.", status: "streaming" },
        { id: "queued", type: "outgoing", text: "Next question", status: "queued" },
      ]),
      { status: "working", activity: "Searching the web…" },
    );
    expect(within(scroller).queryByText("Searching the web…")).not.toBeInTheDocument();
    expect(screen.queryByText("Atlas is working…")).not.toBeInTheDocument();
  });

  it("opens at the newest message once the first page arrives", () => {
    const { scroller, show, props } = renderPanel(undefined);
    expect(screen.queryByText("Message 9")).not.toBeInTheDocument();

    show(transcript(messages(0, 10)));

    expect(screen.getByText("Message 9")).toBeInTheDocument();
    expect(scroller.scrollTop).toBe(bottomOf(10));
    expect(props.onLoadOlder).not.toHaveBeenCalled();
  });

  it("loads an older page when the top comes into view, and keeps the view in place when it arrives", () => {
    const held = transcript(messages(5, 15), { olderCursor: "5" });
    const { scroller, show, props } = renderPanel(held);

    scrollAsPerson(scroller, 60);
    expect(props.onLoadOlder).toHaveBeenCalledTimes(1);

    // While the page is on its way, scrolling does not ask for it again.
    show({ ...held, loading: true });
    fireEvent.scroll(scroller);
    expect(props.onLoadOlder).toHaveBeenCalledTimes(1);

    show(transcript(messages(0, 15)));
    // Five rows arrived above: the view moves down by their height, not to the bottom.
    expect(scroller.scrollTop).toBe(60 + 5 * ROW_HEIGHT);
  });

  it("keeps loading older pages while the transcript does not fill the view", () => {
    const { show, props } = renderPanel(transcript(messages(8, 10), { olderCursor: "8" }));
    expect(props.onLoadOlder).toHaveBeenCalledTimes(1);

    show(transcript(messages(6, 10), { olderCursor: "6" }));
    expect(props.onLoadOlder).toHaveBeenCalledTimes(2);

    // A page that failed leaves the window unchanged, and is not asked for again on its own.
    show(transcript(messages(6, 10), { olderCursor: "6" }));
    expect(props.onLoadOlder).toHaveBeenCalledTimes(2);
  });

  it("follows new messages and a streaming reply in an attached window", () => {
    const { scroller, show } = renderPanel(transcript(messages(0, 10)));
    scroller.scrollTop = 100;

    show(transcript([...messages(0, 10), { id: "reply", type: "incoming", text: "Hi", status: "streaming" }]));
    expect(scroller.scrollTop).toBe(bottomOf(11));

    scroller.scrollTop = 100;
    show(transcript([...messages(0, 10), { id: "reply", type: "incoming", text: "Hi there", status: "streaming" }]));
    expect(scroller.scrollTop).toBe(bottomOf(11));
  });

  it("does not force offsetTop layout reads when only streaming tail text grows", () => {
    const offsetTopSpy = vi.spyOn(HTMLElement.prototype, "offsetTop", "get");
    const held = messages(0, 10);
    const { show } = renderPanel(
      transcript([...held, { id: "reply", type: "incoming", text: "H", status: "streaming" }]),
      { status: "working" },
    );
    offsetTopSpy.mockClear();

    show(transcript([...held, { id: "reply", type: "incoming", text: "Hello", status: "streaming" }]), {
      status: "working",
    });
    show(transcript([...held, { id: "reply", type: "incoming", text: "Hello world", status: "streaming" }]), {
      status: "working",
    });

    expect(offsetTopSpy).not.toHaveBeenCalled();
  });

  it("offers a way to the newest messages once the reader scrolls up, and back down hides it", () => {
    const { scroller } = renderPanel(transcript(messages(0, 10)));
    expect(screen.queryByRole("button", { name: "Jump to latest" })).not.toBeInTheDocument();

    scrollAsPerson(scroller, 40);
    expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();

    scrollAsPerson(scroller, bottomOf(10));
    expect(screen.queryByRole("button", { name: "Jump to latest" })).not.toBeInTheDocument();
  });

  it("keeps a reader's place when a reply arrives, and marks the way to it", async () => {
    const user = userEvent.setup();
    const { scroller, show, props } = renderPanel(transcript(messages(0, 10)));
    scrollAsPerson(scroller, 40);

    show(transcript([...messages(0, 10), { id: "reply", type: "incoming", text: "Hi", status: "streaming" }]));
    expect(scroller.scrollTop).toBe(40);

    await user.click(screen.getByRole("button", { name: "Jump to latest, new messages below" }));
    // The window already holds the newest messages, so nothing is loaded.
    expect(props.onShowLatest).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(bottomOf(11));
    expect(screen.queryByRole("button", { name: "Jump to latest" })).not.toBeInTheDocument();
  });

  it("keeps following when the view moves without the person scrolling", () => {
    const { scroller, show } = renderPanel(transcript(messages(0, 10)));
    // Content changing size moved the view away from the bottom; no wheel, key or touch did.
    scroller.scrollTop = 40;
    fireEvent.scroll(scroller);
    expect(scroller.scrollTop).toBe(bottomOf(10));

    show(transcript([...messages(0, 10), { id: "reply", type: "incoming", text: "Done", status: "complete" }]));
    expect(scroller.scrollTop).toBe(bottomOf(11));
  });

  it("follows the reply to the person's own message even after they had scrolled up", () => {
    const { scroller, show } = renderPanel(transcript(messages(0, 10)));
    scrollAsPerson(scroller, 40);
    const sent = { id: "sent", type: "outgoing" as const, text: "And then?", status: "queued" as const };

    show(transcript([...messages(0, 10), sent]));
    show(transcript([...messages(0, 10), sent, { id: "reply", type: "incoming", text: "Then", status: "streaming" }]));
    expect(scroller.scrollTop).toBe(bottomOf(12));
  });

  it("always shows the person's own message", () => {
    const { scroller, show } = renderPanel(transcript(messages(0, 10)));
    scrollAsPerson(scroller, 40);

    show(transcript([...messages(0, 10), { id: "sent", type: "outgoing", text: "And then?", status: "queued" }]));
    expect(scroller.scrollTop).toBe(bottomOf(11));
  });

  it("stays at the newest messages when the view shrinks, as when a keyboard opens", () => {
    const { scroller } = renderPanel(transcript(messages(0, 10)));
    expect(scroller.scrollTop).toBe(bottomOf(10));

    viewportHeight = 120;
    resized();
    expect(scroller.scrollTop).toBe(bottomOf(10));

    // A reader further up is left where they are.
    scrollAsPerson(scroller, 40);
    viewportHeight = 80;
    resized();
    expect(scroller.scrollTop).toBe(40);
  });

  it("centers and highlights the message a window was opened on", () => {
    const { scroller, props } = renderPanel(
      transcript(messages(0, 14), { olderCursor: null, newerCursor: "13", targetMessageId: "m6" }),
    );

    expect(scroller.scrollTop).toBe(6 * ROW_HEIGHT - (VIEWPORT_HEIGHT - ROW_HEIGHT) / 2);
    expect(rowsOf(scroller).filter((row) => row.getAttribute("data-highlighted") === "true")).toEqual([
      screen.getByText("Message 6").closest("[data-message-id]"),
    ]);
    expect(props.onLoadNewer).not.toHaveBeenCalled();
  });

  it("stays put in a detached window, loads newer pages at the bottom, and offers a way back", async () => {
    const user = userEvent.setup();
    const held = transcript(messages(0, 14), { newerCursor: "13", targetMessageId: "m6" });
    const { scroller, show, props } = renderPanel(held, { status: "working" });
    const opened = scroller.scrollTop;
    // The work in progress belongs to the newest messages, which this window does not show.
    expect(screen.queryByText("Atlas is working…")).not.toBeInTheDocument();

    scroller.scrollTop = bottomOf(14);
    fireEvent.scroll(scroller);
    expect(props.onLoadNewer).toHaveBeenCalledTimes(1);

    // The newer page reaches the end: the window reattaches without jumping there.
    scroller.scrollTop = opened;
    show({ ...held, messages: messages(0, 20), newerCursor: "19" });
    expect(scroller.scrollTop).toBe(opened);
    show({ ...held, messages: messages(0, 22), newerCursor: null });
    expect(scroller.scrollTop).toBe(opened);
    // Reattaching to a visible reply must not add an execution indicator below it.
    expect(screen.queryByText("Atlas is working…")).not.toBeInTheDocument();

    show(held);
    await user.click(screen.getByRole("button", { name: "Jump to latest" }));
    expect(props.onShowLatest).toHaveBeenCalledTimes(1);

    // The latest page is a new window, so the view goes to its newest message.
    show(transcript(messages(12, 22), { epoch: 2, olderCursor: "12" }));
    expect(scroller.scrollTop).toBe(bottomOf(10));
  });
});

describe("ChatPanel approvals", () => {
  it("shows small cards on a phone, with the whole request in a sheet", async () => {
    const user = userEvent.setup();
    const asked: ToolApprovalRequest = {
      approvalId: "one",
      conversationId: "atlas",
      toolCallId: "one-call",
      toolName: "write",
      category: "create_file",
      scope: { kind: "workspace_path", display: "one.txt" },
      summary: "Create one.txt",
      expiresAt: "2026-10-11T12:01:00.000Z",
    };
    const { props } = renderPanel(transcript(messages(0, 2)), { approvals: [asked], onBack: vi.fn() });

    expect(screen.queryByRole("region", { name: "Tool approval required" })).not.toBeInTheDocument();
    const card = screen.getByRole("article", { name: "Atlas: Create one.txt" });
    await user.click(within(card).getByRole("button", { name: "Allow once" }));
    expect(props.onResolveApproval).toHaveBeenCalledWith(asked, "allow_once");

    await user.click(within(card).getByRole("button", { name: /Show details/ }));
    const sheet = screen.getByRole("dialog", { name: "Atlas wants to create a file" });
    expect(within(sheet).getByRole("button", { name: "Always allow creating files" })).toBeVisible();
    // Already in the conversation, so the sheet has no way into it.
    expect(within(sheet).queryByRole("button", { name: "Open conversation" })).not.toBeInTheDocument();
  });

  it("allows every waiting approval at once from the conversation", async () => {
    const user = userEvent.setup();
    const approval = (approvalId: string): ToolApprovalRequest => ({
      approvalId,
      conversationId: "atlas",
      toolCallId: `${approvalId}-call`,
      toolName: "write",
      category: "create_file",
      scope: { kind: "workspace_path", display: `${approvalId}.txt` },
      summary: `Create ${approvalId}.txt`,
      expiresAt: "2026-10-11T12:01:00.000Z",
    });
    const { props } = renderPanel(transcript(messages(0, 2)), { approvals: [approval("one"), approval("two")] });

    expect(screen.getAllByRole("region", { name: "Tool approval required" })).toHaveLength(2);
    // The view rests on the end of the transcript, so the bar must not scroll away with it.
    expect(screen.getByRole("button", { name: "Allow all 2 once" }).closest(".chat-transcript")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Allow all 2 once" }));
    expect(props.onResolveApproval).toHaveBeenCalledTimes(2);
    expect(props.onResolveApproval).toHaveBeenCalledWith(expect.objectContaining({ approvalId: "two" }), "allow_once");
  });
});

describe("ChatPanel identity", () => {
  it("takes on the Wisp's color and says what it does under its name", () => {
    renderPanel(transcript(messages(0, 1)));
    expect(document.querySelector("main")?.style.getPropertyValue("--wisp")).toMatch(/#[0-9a-f]{6}/i);
    expect(screen.getByText("Research")).toBeInTheDocument();
  });

  it("says in the header when the Wisp runs without memory, and opens its settings from there (SWE-228)", async () => {
    const { props, show } = renderPanel(transcript(messages(0, 1)));
    expect(screen.queryByRole("button", { name: "Memory off" })).not.toBeInTheDocument();
    show(transcript(messages(0, 1)), {
      chat: wispChatView("atlas", { wisp: { name: "Atlas", memoryOff: true } }),
    });
    await userEvent.setup().click(screen.getByRole("button", { name: "Memory off" }));
    expect(props.onOpenDetails).toHaveBeenCalled();
  });

  it("keeps the default composer button for a gray Wisp", () => {
    const { show } = renderPanel(transcript(messages(0, 1)), {
      chat: wispChatView("atlas", { wisp: { name: "Atlas", color: "#262626" } }),
    });
    expect(document.querySelector("main")).toHaveAttribute("data-neutral-accent");
    show(transcript(messages(0, 1)), { chat: wispChatView("atlas", { wisp: { name: "Atlas", color: "#3c82f6" } }) });
    expect(document.querySelector("main")).not.toHaveAttribute("data-neutral-accent");
  });

  it("says when the Wisp is working, waiting, or failed", () => {
    const { show } = renderPanel(transcript(messages(0, 1)), { status: "working" });
    expect(screen.getByText("Working…")).toBeInTheDocument();
    show(transcript([{ id: "f", type: "incoming", text: "", status: "failed" }]), { status: "idle" });
    expect(screen.getByText("Couldn't reply")).toBeInTheDocument();
  });

  it("keeps the bubble while a tool runs, with the tool named only in its step and the header", () => {
    const withStep = (status: "running" | "completed"): Message => ({
      id: "r:work",
      type: "incoming",
      text: "",
      status: "streaming",
      steps: [
        { id: "1", toolName: "linear_create_issue", status, startedAt: "2026-10-22T10:00:00.000Z", type: "tool" },
      ],
    });
    const { scroller, show } = renderPanel(transcript([withStep("running")]), {
      status: "working",
      activity: "Creating a Linear issue…",
    });

    expect(document.querySelector(".chat-activity-bubble")).toBeInTheDocument();
    expect(document.querySelector(".message-steps-label")).toHaveTextContent("Creating a Linear issue…");
    expect(document.querySelector(".chat-subline")).toHaveTextContent("Creating a Linear issue…");
    // Beside the bubble only a screen reader hears it.
    expect(within(scroller).getByRole("status")).toHaveTextContent("Creating a Linear issue…");
    expect(within(within(scroller).getByRole("status")).getByText("Creating a Linear issue…")).toHaveClass("sr-only");

    show(transcript([withStep("completed")]), { status: "working", activity: undefined });
    expect(document.querySelector(".chat-activity-bubble")).toBeInTheDocument();
    expect(within(scroller).getByText("Atlas is working…")).toHaveClass("sr-only");
  });

  it("says a notice in the header, not beside the bubble", () => {
    const notice = "The model failed. Answering with the fallback model…";
    const { scroller } = renderPanel(
      transcript([{ id: "request", type: "outgoing", text: "Hello", status: "complete" }]),
      {
        status: "working",
        activity: notice,
      },
    );

    expect(document.querySelector(".chat-subline")).toHaveTextContent(notice);
    expect(document.querySelector(".chat-activity-bubble")).toBeInTheDocument();
    expect(within(scroller).getByText(notice)).toHaveClass("sr-only");
  });

  it("shows no typing bubble while the Wisp waits for an approval", () => {
    const { scroller } = renderPanel(
      transcript([{ id: "request", type: "outgoing", text: "Hello", status: "complete" }]),
      {
        status: "working",
        approvals: [
          {
            approvalId: "approval-1",
            conversationId: "atlas",
            toolCallId: "tool-1",
            toolName: "write",
            category: "create_file",
            scope: { kind: "workspace_path", display: "notes.txt" },
            summary: "Create notes.txt",
            expiresAt: "2026-10-22T10:30:00.000Z",
          },
        ],
      },
    );

    expect(document.querySelector(".chat-activity-bubble")).not.toBeInTheDocument();
    expect(within(scroller).getByRole("status")).toHaveTextContent("Waiting for your approval");
  });

  it("says under its name what the Wisp is doing while it works", () => {
    renderPanel(transcript(messages(0, 1)), { status: "working", activity: "Searching the web" });
    expect(document.querySelector(".chat-subline")).toHaveTextContent("Searching the web");
  });

  it("introduces a Wisp with nothing said yet and sends a suggested first message", async () => {
    const { props } = renderPanel(transcript([]));
    expect(screen.getByRole("heading", { name: "Hi, I'm Atlas" })).toBeInTheDocument();
    const starters = within(screen.getByRole("list", { name: "Suggested messages" })).getAllByRole("button");
    expect(starters.map((button) => button.textContent)).toEqual([
      "What can you help me with?",
      "Help me plan my week",
      "Every morning, send me a short summary of the news",
      "How can I connect you to my email or calendar?",
    ]);
    await userEvent.click(starters[1]!);
    expect(props.onSend).toHaveBeenCalledWith("Help me plan my week");
  });

  it("suggests building the team first when the Wisp is the person's only one", () => {
    renderPanel(transcript([]), { soleWisp: true });
    const starters = within(screen.getByRole("list", { name: "Suggested messages" })).getAllByRole("button");
    expect(starters.map((button) => button.textContent)).toEqual([
      "Help me build a team of Wisps",
      "Create an assistant Wisp for me",
      "What can you help me with?",
      "Help me plan my week",
    ]);
  });

  it("offers no suggestion to send until the Wisp can take a message", () => {
    renderPanel(transcript([]), { status: "configuration_required" });
    for (const button of within(screen.getByRole("list", { name: "Suggested messages" })).getAllByRole("button")) {
      expect(button).toBeDisabled();
    }
  });

  it("does not introduce the Wisp once there are messages", () => {
    renderPanel(transcript(messages(0, 1)));
    expect(screen.queryByRole("heading", { name: "Hi, I'm Atlas" })).not.toBeInTheDocument();
  });
});

describe("ChatPanel circles", () => {
  const quill = testWisp("quill", { name: "Quill" });
  const forge = testWisp("forge", { name: "Forge" });
  const suggested = () =>
    within(screen.getByRole("list", { name: "Suggested messages" }))
      .getAllByRole("button")
      .map((button) => button.textContent);

  it("introduces an empty circle with its members and sends a suggestion that mentions one", async () => {
    const onSend = vi.fn();
    renderPanelIn(
      circleChatView("crew", [quill, forge], { name: "Launch crew", description: "Ships the release" }),
      [],
      {
        onSend,
      },
    );
    expect(screen.getByRole("heading", { name: "Launch crew", level: 2 })).toBeInTheDocument();
    expect(screen.getByText("Ships the release")).toBeInTheDocument();
    const members = within(screen.getByRole("list", { name: "Members" })).getAllByRole("listitem");
    expect(members.map((member) => member.textContent)).toEqual(["Quill", "Forge"]);
    expect(within(members[0]!).getByRole("img", { name: "Lead" })).toBeInTheDocument();
    expect(within(members[1]!).queryByRole("img", { name: "Lead" })).not.toBeInTheDocument();
    expect(suggested()).toEqual([
      "What can this team help me with?",
      "@Forge, what can you do?",
      "Where should we start?",
      "Help me split a task between you",
    ]);
    await userEvent.click(screen.getByRole("button", { name: "@Forge, what can you do?" }));
    expect(onSend).toHaveBeenCalledWith("@Forge, what can you do?");
  });

  it("introduces an older circle in place of the line that marks its beginning, until something is said", () => {
    const beginning: Message = {
      id: "start",
      status: "complete",
      type: "time",
      text: "This is the beginning of the circle",
    };
    const { unmount } = renderPanelIn(circleChatView("crew", [quill, forge]), [beginning]);
    expect(screen.getByRole("list", { name: "Suggested messages" })).toBeInTheDocument();
    expect(screen.queryByText("This is the beginning of the circle")).not.toBeInTheDocument();
    unmount();

    renderPanelIn(circleChatView("crew", [quill, forge]), [
      beginning,
      { id: "1", type: "incoming", text: "Hello.", authorId: "quill" },
    ]);
    expect(screen.queryByRole("list", { name: "Suggested messages" })).not.toBeInTheDocument();
    expect(screen.getByText("This is the beginning of the circle")).toBeInTheDocument();
  });

  it("shows a change to the members as one line, and changes in a row as one line that opens", async () => {
    const said: Message = { id: "1", type: "incoming", text: "Hello.", authorId: "quill" };
    const change = (id: string, name: string): Message => ({
      id,
      type: "circle_change",
      actor: { kind: "user" },
      added: [{ id, name }],
      text: `You added ${name}`,
    });
    const { unmount } = renderPanelIn(circleChatView("crew", [quill, forge]), [said, change("vega", "Vega")]);
    expect(screen.getByText("Vega")).toBeInTheDocument();
    expect(document.querySelector("[data-circle-change]")?.textContent).toBe("You added Vega");
    unmount();

    renderPanelIn(circleChatView("crew", [quill, forge]), [
      said,
      change("vega", "Vega"),
      change("zai", "Zai"),
      change("comet", "Comet"),
    ]);
    const group = screen.getByRole("button", { name: "3 changes to members · Show" });
    expect(screen.queryByText("Zai")).not.toBeInTheDocument();
    await userEvent.click(group);
    expect(group).toHaveAttribute("aria-expanded", "true");
    expect([...document.querySelectorAll("[data-circle-change]")].map((line) => line.textContent)).toEqual([
      "You added Vega",
      "You added Zai",
      "You added Comet",
    ]);
  });

  it("hides a Wisp's context lines and offers to undo its latest new topic, as it starts or on its first message", async () => {
    const user = userEvent.setup();
    const onRestoreContext = vi.fn(async () => "This topic can no longer be restored.");
    const at = "2026-12-01T22:00:00.000Z";
    const topic: Message = {
      id: `context:${at}`,
      type: "time",
      text: "New topic · History preserved",
      createdAt: at,
      context: "new_topic",
    };
    const sent = (id: string): Message => ({ id, type: "outgoing", text: `Said ${id}`, status: "complete" });
    const { show } = renderPanel(
      transcript([
        { id: "context:2026-11-30T09:00:00.000Z", type: "time", text: "Context summarized · History preserved" },
        sent("before"),
        topic,
      ]),
      { onRestoreContext },
    );
    expect(screen.queryByText(/History preserved/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Restore context" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(onRestoreContext).toHaveBeenCalledWith("atlas", at);
    expect(await screen.findByText("This topic can no longer be restored.")).toBeInTheDocument();

    show(transcript([sent("before"), topic, sent("first"), sent("second")]));
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    const first = document.querySelector('[data-message-id="first"]') as HTMLElement;
    expect(within(first).getByRole("button", { name: "Restore context" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Restore context" })).toHaveLength(1);

    show(transcript([sent("before"), { ...topic, restored: true }, sent("first")]));
    expect(screen.queryByRole("button", { name: "Restore context" })).not.toBeInTheDocument();
  });

  it("draws a new topic across the conversation, apart from other lines", () => {
    renderPanelIn(circleChatView("crew", [quill, forge]), [
      { id: "1", type: "incoming", text: "Hello.", authorId: "quill" },
      { id: "context:2026-12-01T22:00:00.000Z", type: "time", text: "New topic · History preserved" },
      { id: "job-paused", type: "time", text: "Job paused" },
    ]);
    expect(screen.getByRole("separator", { name: "New topic · History preserved" })).toBeInTheDocument();
    expect(screen.queryByRole("separator", { name: "Job paused" })).not.toBeInTheDocument();
    expect(screen.getByText("Job paused")).toBeInTheDocument();
  });

  it("does not introduce a circle while its window holds only a part of the transcript", () => {
    render(
      <ChatPanel
        chat={circleChatView("crew", [quill, forge])}
        transcript={transcript([{ id: "start", status: "complete", type: "time", text: "Earlier" }], {
          olderCursor: "older",
        })}
        status="idle"
        acknowledging={false}
        approvals={[]}
        onAnswerPrompt={vi.fn()}
        onAbort={vi.fn()}
        onLoadOlder={vi.fn()}
        onLoadNewer={vi.fn()}
        onShowLatest={vi.fn()}
        onOpenDetails={vi.fn()}
        onRetry={vi.fn()}
        onResolveApproval={vi.fn()}
        onSend={vi.fn()}
      />,
    );
    expect(screen.queryByRole("list", { name: "Suggested messages" })).not.toBeInTheDocument();
  });

  it("suggests no purpose question for a circle without a description", () => {
    renderPanelIn(circleChatView("crew", [quill, forge], { description: "  " }), []);
    expect(suggested()).not.toContain("Where should we start?");
    expect(suggested()).toHaveLength(3);
  });

  it("offers a circle of one no mention or handoff, and no crown", () => {
    renderPanelIn(circleChatView("crew", [quill]), []);
    expect(suggested()).toEqual(["What can you help me with?"]);
    expect(screen.queryByRole("img", { name: "Lead" })).not.toBeInTheDocument();
  });

  it("offers nothing to send in a circle with no members", () => {
    renderPanelIn(circleChatView("crew", []), []);
    expect(screen.getByRole("heading", { name: "crew", level: 2 })).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Suggested messages" })).not.toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Members" })).not.toBeInTheDocument();
  });

  it("does not introduce a circle once there are messages", () => {
    renderPanelIn(circleChatView("crew", [quill, forge]), [
      { id: "1", type: "incoming", text: "Hello.", authorId: "quill" },
    ]);
    expect(screen.queryByRole("list", { name: "Members" })).not.toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Suggested messages" })).not.toBeInTheDocument();
  });

  it("disables a circle's suggestions until it can take a message", () => {
    renderPanelIn(circleChatView("crew", [quill, forge]), [], { status: "configuration_required" });
    for (const button of within(screen.getByRole("list", { name: "Suggested messages" })).getAllByRole("button")) {
      expect(button).toBeDisabled();
    }
  });

  it("names the Wisp above each run of its replies", () => {
    const crew = circleChatView("crew", [testWisp("quill", { name: "Quill" }), testWisp("forge", { name: "Forge" })], {
      name: "Launch crew",
    });
    renderPanelIn(crew, [
      { id: "1", type: "outgoing", text: "What's left?" },
      { id: "2", type: "incoming", text: "Changelog is up.", authorId: "quill" },
      { id: "3", type: "incoming", text: "And the blog post.", authorId: "quill" },
      { id: "4", type: "incoming", text: "Tests are green.", authorId: "forge" },
    ]);
    expect(screen.getAllByText("Quill")).toHaveLength(1);
    expect(screen.getAllByText("Forge")).toHaveLength(1);
  });

  it("names the working member above its typing bubble, in its color", () => {
    const crew = circleChatView("crew", [
      testWisp("quill", { name: "Quill", color: "#d94f8a" }),
      testWisp("forge", { name: "Forge", color: "#3a7bd5" }),
    ]);
    renderPanelIn(crew, [{ id: "1", type: "outgoing", text: "What's left?" }], {
      status: "working",
      activity: "Quill is working…",
      workingMembers: ["quill"],
    });

    const entry = document.querySelector<HTMLElement>(".chat-activity-entry");
    expect(entry).toHaveAttribute("data-authored");
    expect(entry?.style.getPropertyValue("--wisp")).not.toBe("");
    expect(within(entry!).getByText("Quill")).toHaveClass("message-author");
    expect(entry?.querySelector(".chat-activity-bubble")).toBeInTheDocument();
    expect(screen.queryByText("Forge")).not.toBeInTheDocument();
    // The name is drawn for the eye; the status already says who works.
    expect(document.querySelector(".chat-activity")).toHaveTextContent("Quill is working…");
  });

  it("gives each working member a bubble of its own", () => {
    const crew = circleChatView("crew", [testWisp("quill", { name: "Quill" }), testWisp("forge", { name: "Forge" })]);
    renderPanelIn(crew, [{ id: "1", type: "outgoing", text: "Both of you, please." }], {
      status: "working",
      workingMembers: ["quill", "forge"],
    });

    const entries = [...document.querySelectorAll(".chat-activity-entry")];
    expect(entries.map((entry) => entry.querySelector(".message-author")?.textContent)).toEqual(["Quill", "Forge"]);
  });

  it("keeps a member's bubble while another member writes its reply", () => {
    const crew = circleChatView("crew", [testWisp("quill", { name: "Quill" }), testWisp("forge", { name: "Forge" })]);
    renderPanelIn(
      crew,
      [
        { id: "1", type: "outgoing", text: "Both of you, please." },
        { id: "2", type: "incoming", text: "Drafting the notes", status: "streaming", authorId: "quill" },
      ],
      { status: "working", workingMembers: ["quill", "forge"] },
    );

    const entries = [...document.querySelectorAll(".chat-activity-entry")];
    expect(entries.map((entry) => entry.querySelector(".message-author")?.textContent)).toEqual(["Forge"]);
  });

  it("does not name the working member again right below its own message", () => {
    const crew = circleChatView("crew", [testWisp("quill", { name: "Quill" }), testWisp("forge", { name: "Forge" })]);
    renderPanelIn(
      crew,
      [{ id: "1", type: "incoming", text: "Let me check the tests.", status: "complete", authorId: "quill" }],
      {
        status: "working",
        workingMembers: ["quill"],
      },
    );

    expect(screen.getAllByText("Quill")).toHaveLength(1);
    expect(document.querySelector(".chat-activity-entry")).toHaveAttribute("data-authored");
  });

  it("names the working member while its reply has only started", () => {
    const crew = circleChatView("crew", [testWisp("quill", { name: "Quill" }), testWisp("forge", { name: "Forge" })]);
    renderPanelIn(
      crew,
      [
        { id: "1", type: "outgoing", text: "Draft the notes." },
        { id: "2", type: "incoming", text: "", status: "streaming", authorId: "quill" },
      ],
      { status: "working", workingMembers: ["quill"] },
    );

    expect(document.querySelector(".chat-activity-entry .message-author")).toHaveTextContent("Quill");
  });

  it("keeps a plain typing bubble until a member's turn starts", () => {
    const crew = circleChatView("crew", [testWisp("quill", { name: "Quill" }), testWisp("forge", { name: "Forge" })]);
    renderPanelIn(crew, [{ id: "1", type: "outgoing", text: "Who takes this?" }], { status: "working" });

    expect(document.querySelector(".chat-activity-bubble")).toBeInTheDocument();
    expect(document.querySelector(".chat-activity-entry")).not.toBeInTheDocument();
    expect(screen.queryByText("Quill")).not.toBeInTheDocument();
  });

  it("sets apart the members messages and replies mention, each opening its Wisp, and keeps only the settings button", async () => {
    const user = userEvent.setup();
    const onOpenWisp = vi.fn();
    const crew = circleChatView("crew", [testWisp("quill", { name: "Quill" }), testWisp("forge", { name: "Forge" })]);
    renderPanelIn(
      crew,
      [
        { id: "1", type: "outgoing", text: "@quill draft it, then @Forge and @Nobody review" },
        { id: "2", type: "incoming", text: "Done, over to @Forge.", authorId: "quill" },
      ],
      { onOpenWisp },
    );

    // The mention keeps what was typed; a name that is no member stays plain text.
    expect(screen.queryByRole("button", { name: "@Nobody" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "@quill" }));
    const [sent, replied] = screen.getAllByRole("button", { name: "@Forge" });
    await user.click(sent!);
    await user.click(replied!);
    expect(onOpenWisp.mock.calls).toEqual([["quill"], ["forge"], ["forge"]]);
    expect(screen.queryByRole("button", { name: /View circle participants/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open circle settings" })).toBeInTheDocument();
  });

  it("keeps the name and mentions of a Wisp that has left the circle", async () => {
    const user = userEvent.setup();
    const onOpenWisp = vi.fn();
    const quill = testWisp("quill", { name: "Quill" });
    const lumi = testWisp("lumi", { name: "Lumi" });
    const nova = testWisp("nova", { name: "Nova" });
    renderPanelIn(
      circleChatView("crew", [quill]),
      [
        { id: "1", type: "outgoing", text: "@Lumi are you free? Not you, @Nova." },
        { id: "2", type: "incoming", text: "Sure, what do you need?", authorId: "lumi" },
      ],
      { onOpenWisp, wisps: { quill, lumi, nova } },
    );

    expect(screen.getByText("Lumi")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "@Lumi" }));
    expect(onOpenWisp).toHaveBeenCalledWith("lumi");
    // Only Wisps that took part are set apart, not every Wisp the person has.
    expect(screen.queryByRole("button", { name: "@Nova" })).not.toBeInTheDocument();
  });

  it("names a deleted Wisp's replies by the name they kept, marked deleted", () => {
    renderPanelIn(circleChatView("crew", [testWisp("quill", { name: "Quill" })]), [
      { id: "1", type: "incoming", text: "Still here.", authorId: "quill" },
      { id: "2", type: "incoming", text: "Before I left.", authorId: "lumi", authorName: "Lumi" },
      { id: "3", type: "incoming", text: "From long ago.", authorId: "old" },
    ]);

    const named = [...document.querySelectorAll(".message-author")].map((author) => author.textContent);
    // The label sits beside the name, so their text runs together.
    expect(named).toEqual(["Quill", "Lumideleted", "Deleted Wispdeleted"]);
  });

  it("crowns the lead in the header, not above its replies, and moves the crown when the lead changes", () => {
    const quill = testWisp("quill", { name: "Quill" });
    const forge = testWisp("forge", { name: "Forge" });
    const held: Message[] = [
      { id: "1", type: "incoming", text: "Changelog is up.", authorId: "quill" },
      { id: "2", type: "incoming", text: "Tests are green.", authorId: "forge" },
    ];
    const crowned = () =>
      within(document.querySelector(".chat-subline") as HTMLElement).getByRole("img", { name: "Lead" }).previousSibling
        ?.textContent;
    const { rerender } = renderPanelIn(circleChatView("crew", [quill, forge]), held);

    expect(crowned()).toBe("Quill");
    expect(document.querySelector(".chat-subline")?.textContent).toBe("Quill, Forge");
    expect(document.querySelectorAll(".message-author")).toHaveLength(2);
    expect(document.querySelector(".message-author .lead-mark")).toBeNull();

    rerender(
      <ChatPanel
        chat={circleChatView("crew", [forge, quill])}
        transcript={transcript(held)}
        status="idle"
        acknowledging={false}
        approvals={[]}
        onAnswerPrompt={vi.fn()}
        onAbort={vi.fn()}
        onLoadOlder={vi.fn()}
        onLoadNewer={vi.fn()}
        onShowLatest={vi.fn()}
        onOpenDetails={vi.fn()}
        onRetry={vi.fn()}
        onResolveApproval={vi.fn()}
        onSend={vi.fn()}
      />,
    );
    expect(crowned()).toBe("Forge");
  });

  it("crowns no one in a circle of one or in a Wisp's own conversation", () => {
    const { unmount } = renderPanelIn(circleChatView("crew", [testWisp("quill", { name: "Quill" })]), [
      { id: "1", type: "incoming", text: "Still here.", authorId: "quill" },
    ]);
    expect(screen.queryByRole("img", { name: "Lead" })).not.toBeInTheDocument();
    unmount();

    renderPanelIn(atlas, [{ id: "1", type: "incoming", text: "All quiet.", authorId: "atlas", authorName: "Atlas" }], {
      wisps: { atlas: atlas.wisp },
    });
    expect(screen.queryByRole("img", { name: "Lead" })).not.toBeInTheDocument();
  });

  it("leaves the replies in a Wisp's own conversation unnamed, though they keep their author", () => {
    renderPanelIn(
      atlas,
      [
        { id: "1", type: "outgoing", text: "Anything new, @Atlas?" },
        { id: "2", type: "incoming", text: "All quiet.", authorId: "atlas", authorName: "Atlas" },
      ],
      { wisps: { atlas: atlas.wisp } },
    );

    expect(document.querySelector(".message-author")).toBeNull();
    expect(document.querySelector(".message-row[data-authored]")).toBeNull();
    expect(screen.queryByRole("button", { name: "@Atlas" })).not.toBeInTheDocument();
  });
});

function renderPanelIn(chat: ChatPanelProps["chat"], held: Message[], props: Partial<ChatPanelProps> = {}) {
  return render(
    <ChatPanel
      chat={chat}
      transcript={transcript(held)}
      status="idle"
      acknowledging={false}
      approvals={[]}
      onAnswerPrompt={vi.fn()}
      onAbort={vi.fn()}
      onLoadOlder={vi.fn()}
      onLoadNewer={vi.fn()}
      onShowLatest={vi.fn()}
      onOpenDetails={vi.fn()}
      onRetry={vi.fn()}
      onResolveApproval={vi.fn()}
      onSend={vi.fn()}
      {...props}
    />,
  );
}

describe("ChatPanel steps", () => {
  const toolMessage: Message = {
    id: "work",
    type: "incoming",
    text: "",
    status: "complete",
    authorId: "atlas",
    steps: [
      {
        id: "read",
        toolName: "read",
        status: "completed",
        startedAt: "2026-10-22T10:00:00Z",
        type: "file_read",
        paths: ["notes.txt"],
      },
    ],
  };

  it("hides circle steps without losing replies or their author, and restores them with Always", () => {
    const held = transcript([
      toolMessage,
      { id: "reply", type: "incoming", text: "Here are the notes.", status: "complete", authorId: "atlas" },
    ]);
    const { show } = renderPanel(held, { chat: circleChatView("Atlas", [atlas.wisp]) });
    expect(screen.getByRole("region", { name: "Steps" })).toBeInTheDocument();
    show(held, { toolCalls: "never" });
    expect(screen.queryByRole("region", { name: "Steps" })).not.toBeInTheDocument();
    expect(document.querySelector('[data-message-id="work"]')).toBeNull();
    expect(screen.getByText("Here are the notes.")).toBeInTheDocument();
    expect(document.querySelector(".message-author")).toHaveTextContent("Atlas");
    show(held, { toolCalls: "always" });
    expect(screen.getByRole("region", { name: "Steps" })).toBeInTheDocument();
  });

  it("shows Wisp conversation steps only while they stream with While working", () => {
    const { show } = renderPanel(transcript([{ ...toolMessage, status: "streaming" }]), {
      toolCalls: "running",
      status: "working",
    });
    expect(screen.getByRole("region", { name: "Steps" })).toBeInTheDocument();
    show(transcript([toolMessage]), { toolCalls: "running", status: "idle" });
    expect(screen.queryByRole("region", { name: "Steps" })).not.toBeInTheDocument();
  });

  it("keeps circle approvals, activity, failure and retry available with hidden tool steps", () => {
    const held = transcript([toolMessage]);
    const { show } = renderPanel(held, {
      chat: circleChatView("Atlas", [atlas.wisp]),
      toolCalls: "never",
      status: "working",
      workingMembers: ["atlas"],
    });
    expect(document.querySelector(".chat-activity-bubble")).toBeInTheDocument();
    show(held, {
      approvals: [
        {
          approvalId: "approval",
          conversationId: "Atlas",
          wispId: "atlas",
          toolCallId: "write",
          toolName: "write",
          category: "create_file",
          scope: { kind: "workspace_path", display: "notes.txt" },
          summary: "Create notes.txt",
          expiresAt: "2099-10-22T10:30:00Z",
        },
      ],
    });
    expect(screen.getByText("Create notes.txt")).toBeInTheDocument();
    show(
      transcript([
        toolMessage,
        {
          id: "failed-reply",
          type: "incoming",
          text: "",
          status: "failed",
          retryable: true,
          error: { code: "provider_error", message: "The model could not reply." },
          authorId: "atlas",
        },
      ]),
      { status: "idle" },
    );
    expect(screen.getByText("Failed · The model could not reply.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("folds the steps between two parts of a reply into one line, and opens them one per line", async () => {
    const user = userEvent.setup();
    const at = "2026-10-22T10:00:00.000Z";
    const held: Message[] = [
      {
        id: "r:work",
        type: "incoming",
        text: "",
        status: "complete",
        steps: [
          { id: "1", toolName: "read", status: "completed", startedAt: at, type: "file_read", paths: ["src/a.ts"] },
          {
            id: "2",
            toolName: "edit",
            status: "completed",
            startedAt: at,
            type: "file_change",
            path: "src/a.ts",
            additions: 3,
            deletions: 1,
            diff: "+secret diff line",
          },
          {
            id: "3",
            toolName: "run_command",
            status: "failed",
            startedAt: at,
            type: "command_execution",
            command: "npm test",
            exitCode: 1,
            output: "1 failing",
          },
          {
            id: "4",
            toolName: "process",
            status: "completed",
            startedAt: at,
            type: "background_process",
            action: "start",
            processId: "0a1b2c3d",
            command: "npm run dev",
            state: "running",
          },
        ],
      },
      { id: "r:assistant", type: "incoming", text: "Fixed it.", status: "complete" },
      {
        id: "r2:work",
        type: "incoming",
        text: "",
        status: "complete",
        steps: [
          {
            id: "5",
            toolName: "process",
            status: "completed",
            startedAt: at,
            type: "background_process",
            action: "kill",
            processId: "0a1b2c3d",
            state: "stopped",
          },
        ],
      },
    ];
    renderPanel(transcript(held), { status: "idle" });

    const [first] = screen.getAllByRole("region", { name: "Steps" });
    const summary = within(first!).getByRole("button", { expanded: false });
    // Two kinds of work by name, the rest counted; the last command failed, so the group did.
    expect(summary).toHaveTextContent("Edited 1 file, ran 1 command +2 more4 steps1 failed");
    expect(first).toHaveAttribute("data-status", "failed");

    await user.click(summary);
    const rows = within(first!).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      "Read src/a.ts",
      "Edited src/a.ts+3−1",
      "Ran npm testexit 1, failedOutput",
      // A later step stopped the process, so it no longer shows as running.
      "Started npm run devstoppedBackground process #0a1b2c3d",
    ]);
    // Diffs are never shown, only their counts.
    expect(first).not.toHaveTextContent("secret diff line");

    await user.click(within(rows[2]!).getByRole("button", { name: "Output" }));
    expect(within(rows[2]!).getByLabelText("Output")).toHaveTextContent("1 failing");
  });

  it("does not mark a group failed when a later run passed", () => {
    const at = "2026-10-22T10:00:00.000Z";
    const run = (id: string, status: "completed" | "failed", exitCode: number) => ({
      id,
      toolName: "run_command",
      status,
      startedAt: at,
      type: "command_execution" as const,
      command: "npm test",
      exitCode,
    });
    const held: Message[] = [
      {
        id: "r:work",
        type: "incoming",
        text: "",
        status: "complete",
        steps: [
          run("1", "failed", 1),
          { id: "2", toolName: "edit", status: "completed", startedAt: at, type: "file_change", path: "src/a.ts" },
          run("3", "completed", 0),
          { id: "4", toolName: "read", status: "completed", startedAt: at, type: "file_read", paths: ["src/b.ts"] },
        ],
      },
    ];
    renderPanel(transcript(held), { status: "idle" });

    const group = screen.getByRole("region", { name: "Steps" });
    expect(group).toHaveAttribute("data-status", "completed");
    expect(group).toHaveTextContent("Edited 1 file, ran 2 commands +1 more4 steps1 failed");
  });

  it("says what the running step does while the steps go on", () => {
    const held: Message[] = [
      {
        id: "r:work",
        type: "incoming",
        text: "",
        status: "streaming",
        steps: [
          {
            id: "1",
            toolName: "run_command",
            status: "running",
            startedAt: "2026-10-22T10:00:00.000Z",
            type: "command_execution",
            command: "npm run build",
          },
        ],
      },
    ];
    renderPanel(transcript(held), { status: "working" });
    expect(screen.getByRole("region", { name: "Steps" })).toHaveTextContent("Running npm run build…");
  });
});
