import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ActiveConnectionContext } from "@/features/connections/active-connection";
import { createConversationRuntime } from "@/lib/conversation-stream";
import { testWisp } from "@/test/chat-fixtures";
import type { ConnectionEventMessage, ConnectionPhase, ConnectionsView } from "../../../shared/connections";
import type { ConversationStateView, WispsView } from "../../../shared/conversations";
import { applyDirectoryEvent, EnvironmentDirectoryProvider, useEnvironmentDirectory } from "./environment-directory";

function state(id: string, name: string): ConversationStateView {
  return {
    initialized: true,
    wisps: { [id]: testWisp(id, { name }) },
    chats: { [id]: { id, kind: "wisp", wispId: id, notifyOnUpdatesEnabled: true, preview: "", messages: [] } },
    statuses: { [id]: "idle" },
    liveMessages: {},
    agentEventSequence: 0,
    pendingToolApprovals: [],
    recoveredCorruptState: false,
  };
}

function view(homePhase: ConnectionPhase): ConnectionsView {
  return {
    activeId: "local",
    profiles: [
      { id: "local", kind: "local", name: "This computer", paired: true },
      { id: "home", kind: "url", name: "Home server", url: "https://test-host.invalid", paired: true },
    ],
    status: { profileId: "local", phase: "local", epoch: 1 },
    secureStorageAvailable: true,
    environments: {
      local: { profileId: "local", phase: "local" },
      home: { profileId: "home", phase: homePhase },
    },
  };
}

function Probe() {
  const { environments } = useEnvironmentDirectory();
  return (
    <ul>
      {environments.map((entry) => (
        <li key={entry.profile.id}>
          {`${entry.profile.name} (${entry.phase}): ${Object.values(entry.chats)
            .map((chat) => (chat.kind === "wisp" ? chat.wisp.name : chat.name))
            .join(", ")}`}
        </li>
      ))}
    </ul>
  );
}

const listeners = new Set<(event: ConnectionEventMessage) => void>();
const invokeConnectionOperation = vi.fn();

beforeEach(() => {
  listeners.clear();
  invokeConnectionOperation.mockReset().mockImplementation(async ({ connectionId }: { connectionId: string }) => ({
    ok: true,
    value: connectionId === "home" ? state("nova", "Nova") : state("atlas", "Atlas"),
  }));
  Object.defineProperty(window, "wisp", {
    configurable: true,
    value: {
      invokeConnectionOperation,
      subscribeToConnectionEvents: vi.fn((listener: (event: ConnectionEventMessage) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }),
    },
  });
});

function renderDirectory(initial: ConnectionsView) {
  const ui = (current: ConnectionsView) => (
    <ActiveConnectionContext.Provider value={current}>
      <EnvironmentDirectoryProvider>
        <Probe />
      </EnvironmentDirectoryProvider>
    </ActiveConnectionContext.Provider>
  );
  const { rerender } = render(ui(initial));
  return { update: (next: ConnectionsView) => rerender(ui(next)) };
}

function homeLoads(): number {
  return invokeConnectionOperation.mock.calls.filter(([request]) => request.connectionId === "home").length;
}

describe("EnvironmentDirectoryProvider", () => {
  it("loads each connected environment once, keeps it live, and reloads it after a reconnect", async () => {
    const { update } = renderDirectory(view("connected"));
    expect(await screen.findByText("This computer (local): Atlas")).toBeVisible();
    expect(await screen.findByText("Home server (connected): Nova")).toBeVisible();
    expect(invokeConnectionOperation).toHaveBeenCalledWith({ connectionId: "home", operation: "getConversationState" });

    const renamed: WispsView = { ...state("nova", "Nova"), wisps: { nova: testWisp("nova", { name: "Nova 2" }) } };
    act(() => {
      for (const listener of listeners) listener({ connectionId: "home", type: "wispsChanged", payload: renamed });
    });
    expect(screen.getByText("Home server (connected): Nova 2")).toBeVisible();

    // Reconnecting keeps what it last saw; connected again, it loads afresh, since events may have been missed.
    update(view("reconnecting"));
    expect(screen.getByText("Home server (reconnecting): Nova 2")).toBeVisible();
    expect(homeLoads()).toBe(1);
    update(view("connected"));
    expect(await screen.findByText("Home server (connected): Nova")).toBeVisible();
    expect(homeLoads()).toBe(2);

    update(view("error"));
    await waitFor(() => expect(screen.queryByText(/Home server/)).not.toBeInTheDocument());
  });

  it("tracks nothing with a single environment", () => {
    const single: ConnectionsView = { ...view("connected"), profiles: view("connected").profiles.slice(0, 1) };
    renderDirectory(single);
    expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
    expect(invokeConnectionOperation).not.toHaveBeenCalled();
  });

  it("ignores streaming message deltas and never accumulates runtime messages", async () => {
    let renders = 0;
    function CountingProbe() {
      renders += 1;
      const { environments } = useEnvironmentDirectory();
      return (
        <ul>
          {environments.map((entry) => (
            <li key={entry.profile.id}>
              {`${entry.profile.id}:${entry.statuses.nova ?? entry.statuses.atlas}:${entry.activity.nova ?? ""}`}
            </li>
          ))}
        </ul>
      );
    }

    render(
      <ActiveConnectionContext.Provider value={view("connected")}>
        <EnvironmentDirectoryProvider>
          <CountingProbe />
        </EnvironmentDirectoryProvider>
      </ActiveConnectionContext.Provider>,
    );

    expect(await screen.findByText("local:idle:")).toBeVisible();
    expect(await screen.findByText("home:idle:")).toBeVisible();
    const rendersAfterLoad = renders;

    act(() => {
      for (const listener of listeners) {
        listener({
          connectionId: "home",
          type: "agentEvent",
          payload: {
            sequence: 1,
            type: "assistant_message_started",
            conversationId: "nova",
            requestId: "req-1",
            messageId: "msg-1",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        });
        for (let i = 2; i <= 50; i += 1) {
          listener({
            connectionId: "home",
            type: "agentEvent",
            payload: {
              sequence: i,
              type: "assistant_text_delta",
              conversationId: "nova",
              requestId: "req-1",
              messageId: "msg-1",
              delta: "chunk ",
            },
          });
        }
        listener({
          connectionId: "home",
          type: "agentEvent",
          payload: {
            sequence: 51,
            type: "assistant_message_completed",
            conversationId: "nova",
            requestId: "req-1",
            messageId: "msg-1",
          },
        });
      }
    });

    expect(renders).toBe(rendersAfterLoad);

    act(() => {
      for (const listener of listeners) {
        listener({
          connectionId: "home",
          type: "agentEvent",
          payload: {
            sequence: 52,
            type: "conversation_status",
            conversationId: "nova",
            status: "working",
          },
        });
        listener({
          connectionId: "home",
          type: "agentEvent",
          payload: {
            sequence: 53,
            type: "turn_item",
            conversationId: "nova",
            requestId: "req-1",
            groupId: "req-1:work",
            item: {
              id: "item-1",
              kind: "tool",
              toolName: "read_file",
              label: "Reading files…",
              status: "running",
              startedAt: "2026-01-01T00:00:01.000Z",
            },
          },
        });
      }
    });

    expect(screen.getByText("home:working:Reading files…")).toBeVisible();

    const base = {
      views: {},
      loading: false,
      error: null,
      chats: { nova: { id: "nova", kind: "wisp" as const, wispId: "nova", notifyOnUpdatesEnabled: true, preview: "" } },
      wisps: { nova: testWisp("nova", { name: "Nova" }) },
      runtime: createConversationRuntime(0, { nova: "idle" }),
    };
    const afterDelta = applyDirectoryEvent(base, "agentEvent", {
      sequence: 1,
      type: "assistant_text_delta",
      conversationId: "nova",
      requestId: "req-1",
      messageId: "msg-1",
      delta: "hello",
    });
    expect(afterDelta).toBe(base);

    const afterWork = applyDirectoryEvent(base, "agentEvent", {
      sequence: 2,
      type: "turn_item",
      conversationId: "nova",
      requestId: "req-1",
      groupId: "req-1:work",
      item: {
        id: "item-1",
        kind: "tool",
        toolName: "read_file",
        label: "Reading files…",
        status: "running",
        startedAt: "2026-01-01T00:00:01.000Z",
      },
    });
    expect(afterWork.runtime.activity.nova).toBe("Reading files…");
    expect(afterWork.runtime.messages).toEqual({});
  });
});
