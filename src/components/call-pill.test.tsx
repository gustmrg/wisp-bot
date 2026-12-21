import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { CallPill } from "@/components/call-pill";
import type { VoiceCallView } from "@/hooks/use-voice-call";

function callView(overrides: Partial<VoiceCallView> = {}): VoiceCallView {
  return {
    conversationId: "atlas",
    state: "listening",
    muted: false,
    startedAt: Date.now() - 12_000,
    caption: null,
    transcript: [],
    ...overrides,
  };
}

describe("CallPill", () => {
  it("renders evolving live transcript for both user and Wisp with speaker labels and toggle", () => {
    render(
      <CallPill
        call={callView({
          state: "speaking",
          transcript: [
            { id: 1, role: "user", text: "Como está o tempo hoje?", final: true },
            { id: 2, role: "wisp", text: "Hoje faz sol e...", final: false },
          ],
        })}
        wispName="Atlas"
        onInterrupt={vi.fn()}
        onToggleMute={vi.fn()}
        onEnd={vi.fn()}
      />,
    );

    const log = screen.getByRole("log");
    expect(log).toHaveTextContent("You:Como está o tempo hoje?");
    expect(log).toHaveTextContent("Atlas:Hoje faz sol e...");
    expect(log.querySelector('[data-role="user"]')).toHaveAttribute("data-final", "true");
    expect(log.querySelector('[data-role="wisp"]')).toHaveAttribute("data-final", "false");

    const toggle = screen.getByRole("button", { name: "Hide live transcript" });
    fireEvent.click(toggle);
    expect(screen.queryByRole("log")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show live transcript" }));
    expect(screen.getByRole("log")).toBeInTheDocument();
  });

  it("offers stop control while thinking, speaking, or paused, and hides it when idle listening", () => {
    const onInterrupt = vi.fn();
    const { rerender } = render(
      <CallPill
        call={callView({ state: "listening" })}
        wispName="Atlas"
        onInterrupt={onInterrupt}
        onToggleMute={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: /Stop/i })).toBeNull();

    rerender(
      <CallPill
        call={callView({ state: "thinking" })}
        wispName="Atlas"
        onInterrupt={onInterrupt}
        onToggleMute={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Stop reply" }));
    expect(onInterrupt).toHaveBeenCalledTimes(1);

    rerender(
      <CallPill
        call={callView({ state: "paused" })}
        wispName="Atlas"
        onInterrupt={onInterrupt}
        onToggleMute={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Stop talking" })).toBeInTheDocument();
  });
});
