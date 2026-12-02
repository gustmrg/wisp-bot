import { useSyncExternalStore } from "react";

function subscribe(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange);
  window.addEventListener("focus", onChange);
  window.addEventListener("blur", onChange);
  return () => {
    document.removeEventListener("visibilitychange", onChange);
    window.removeEventListener("focus", onChange);
    window.removeEventListener("blur", onChange);
  };
}

/**
 * Whether the app's page is on screen: false in a background tab or a
 * minimized window. With `focused`, the window must also have focus, as a
 * desktop window can be visible behind other apps without being looked at.
 */
export function usePageVisible(focused = false): boolean {
  return useSyncExternalStore(
    subscribe,
    () => document.visibilityState === "visible" && (!focused || document.hasFocus()),
    () => true,
  );
}
