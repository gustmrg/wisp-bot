import type { ConnectionPhase, ConnectionsView } from "../../../shared/connections";

/** Live connection phase of one profile in `view`, falling back to active status or pairing state. */
export function environmentPhase(view: ConnectionsView, profileId: string): ConnectionPhase {
  const summary = view.environments?.[profileId];
  if (summary) return summary.phase;
  if (profileId === view.activeId) return view.status.phase;
  const profile = view.profiles.find(({ id }) => id === profileId);
  if (profile && profile.kind !== "local" && !profile.paired) return "pairing_required";
  return "choosing";
}

export function isEnvironmentConnected(phase: ConnectionPhase): boolean {
  return phase === "local" || phase === "connected";
}
