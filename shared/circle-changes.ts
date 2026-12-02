import type {
  CircleChangeActor,
  CircleChangeMember,
  CircleChangeMessage,
  CircleChangeRemoval,
  WispId,
} from "./conversations.js";

/** What a circle change says, piece by piece; Wisp names are marked so the app can set them apart. */
export interface CircleChangeSegment {
  text: string;
  name?: true;
}

export type CircleChange = Pick<CircleChangeMessage, "actor" | "added" | "removed" | "deleted" | "lead" | "leadLeft">;

/**
 * The change between a circle's members before and after an edit, or null
 * when no one joined or left and the lead stayed. The lead is the first member.
 */
export function circleChangeBetween(
  before: ReadonlyArray<WispId>,
  after: ReadonlyArray<WispId>,
  nameOf: (wispId: WispId) => string,
  actor: CircleChangeActor,
  stoppedReplies: ReadonlySet<WispId> = new Set(),
): CircleChange | null {
  const member = (id: WispId): CircleChangeMember => ({ id, name: nameOf(id) });
  const added = after.filter((id) => !before.includes(id)).map(member);
  const removed = before
    .filter((id) => !after.includes(id))
    .map((id): CircleChangeRemoval => ({ ...member(id), ...(stoppedReplies.has(id) ? { stoppedReply: true } : {}) }));
  const formerLead = before[0];
  const lead = after[0];
  const leadChanged = lead !== undefined && lead !== formerLead;
  if (!added.length && !removed.length && !leadChanged) return null;
  return {
    actor,
    ...(added.length ? { added } : {}),
    ...(removed.length ? { removed } : {}),
    ...(leadChanged ? { lead: member(lead) } : {}),
    ...(leadChanged && formerLead !== undefined && !after.includes(formerLead) ? { leadLeft: true as const } : {}),
  };
}

/**
 * The change as a sentence, such as "You added Ada and Atlas and made Ada the
 * lead" or "Comet removed Zai · stopped its reply · approved by you".
 */
export function circleChangeSegments(change: CircleChange): CircleChangeSegment[] {
  const segments: CircleChangeSegment[] =
    change.actor.kind === "user" ? [{ text: "You" }] : [{ text: change.actor.name, name: true }];
  const clauses: CircleChangeSegment[][] = [];
  if (change.added?.length) clauses.push([{ text: "added " }, ...names(change.added)]);
  if (change.removed?.length) {
    clauses.push(
      change.deleted
        ? [{ text: change.removed.length === 1 ? "deleted the Wisp " : "deleted the Wisps " }, ...names(change.removed)]
        : [{ text: "removed " }, ...names(change.removed)],
    );
  }
  if (change.lead && !change.leadLeft)
    clauses.push([{ text: "made " }, ...names([change.lead]), { text: " the lead" }]);
  clauses.forEach((clause, index) => {
    const joiner = index === 0 ? " " : index === clauses.length - 1 ? " and " : ", ";
    segments.push({ text: joiner }, ...clause);
  });
  const stopped = change.removed?.filter(({ stoppedReply }) => stoppedReply) ?? [];
  if (stopped.length === 1 && change.removed?.length === 1) segments.push({ text: " · stopped its reply" });
  else if (stopped.length === 1) segments.push({ text: " · stopped " }, ...names(stopped), { text: "'s reply" });
  else if (stopped.length > 1) segments.push({ text: " · stopped the replies of " }, ...names(stopped));
  if (change.lead && change.leadLeft) segments.push({ text: " · " }, ...names([change.lead]), { text: " leads now" });
  if (change.actor.kind === "wisp") segments.push({ text: " · approved by you" });
  return merge(segments);
}

export function circleChangeText(change: CircleChange): string {
  return circleChangeSegments(change)
    .map(({ text }) => text)
    .join("");
}

/** "Ada", "Ada and Atlas", "Ada, Atlas and Comet". */
function names(members: ReadonlyArray<CircleChangeMember>): CircleChangeSegment[] {
  return members.flatMap(({ name }, index): CircleChangeSegment[] => {
    const separator = index === 0 ? [] : [{ text: index === members.length - 1 ? " and " : ", " }];
    return [...separator, { text: name, name: true }];
  });
}

/** Joins neighboring plain pieces, so the sentence has as few pieces as it has names. */
function merge(segments: ReadonlyArray<CircleChangeSegment>): CircleChangeSegment[] {
  const merged: CircleChangeSegment[] = [];
  for (const segment of segments) {
    const last = merged.at(-1);
    if (last && !last.name && !segment.name) merged[merged.length - 1] = { text: last.text + segment.text };
    else merged.push({ ...segment });
  }
  return merged;
}
