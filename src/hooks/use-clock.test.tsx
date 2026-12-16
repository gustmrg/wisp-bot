import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useClock } from "@/hooks/use-clock";

function ClockProbe({ intervalMs }: { intervalMs: number }) {
  const now = useClock(intervalMs);
  return <span data-testid="clock">{now.getTime()}</span>;
}

describe("useClock", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
  });

  it("pauses while hidden and refreshes immediately when visible again", () => {
    render(<ClockProbe intervalMs={30_000} />);
    const initial = Number(screen.getByTestId("clock").textContent);

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(Number(screen.getByTestId("clock").textContent)).toBe(initial + 30_000);

    act(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(vi.getTimerCount()).toBe(0);

    act(() => {
      vi.advanceTimersByTime(90_000);
    });
    expect(Number(screen.getByTestId("clock").textContent)).toBe(initial + 30_000);

    act(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: false });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(Number(screen.getByTestId("clock").textContent)).toBe(initial + 120_000);
    expect(vi.getTimerCount()).toBe(1);
  });
});
