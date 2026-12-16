import { useEffect, useState } from "react";

/**
 * Re-renders the caller on a fixed interval so relative time labels stay current.
 * Pauses ticking while the document is hidden and refreshes immediately when visible again.
 */
export function useClock(intervalMs: number): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;

    function start() {
      if (timer !== undefined) return;
      timer = setInterval(() => setNow(new Date()), intervalMs);
    }

    function stop() {
      if (timer === undefined) return;
      clearInterval(timer);
      timer = undefined;
    }

    function handleVisibilityChange() {
      if (document.hidden) {
        stop();
      } else {
        setNow(new Date());
        start();
      }
    }

    if (!document.hidden) start();
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [intervalMs]);
  return now;
}
