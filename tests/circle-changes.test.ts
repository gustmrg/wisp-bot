import { describe, expect, it } from "vitest";

import { circleChangeBetween, circleChangeSegments, circleChangeText } from "../shared/circle-changes.js";

const names: Record<string, string> = { ada: "Ada", atlas: "Atlas", comet: "Comet", zai: "Zai" };
const nameOf = (id: string) => names[id]!;
const user = { kind: "user" } as const;

describe("circleChangeBetween", () => {
  it("finds who joined, who left, and a new lead, and nothing for a reorder that keeps the lead", () => {
    expect(circleChangeBetween(["ada", "atlas"], ["ada", "atlas"], nameOf, user)).toBeNull();
    expect(circleChangeBetween(["ada", "atlas", "zai"], ["ada", "zai", "atlas"], nameOf, user)).toBeNull();
    expect(circleChangeBetween(["ada", "atlas"], ["atlas", "comet"], nameOf, user, new Set(["ada"]))).toEqual({
      actor: user,
      added: [{ id: "comet", name: "Comet" }],
      removed: [{ id: "ada", name: "Ada", stoppedReply: true }],
      lead: { id: "atlas", name: "Atlas" },
      leadLeft: true,
    });
  });
});

describe("circleChangeText", () => {
  const change = (before: string[], after: string[], stopped: string[] = []) =>
    circleChangeText(circleChangeBetween(before, after, nameOf, user, new Set(stopped))!);

  it("says each change in one sentence", () => {
    expect(change(["ada"], ["ada", "zai"])).toBe("You added Zai");
    expect(change(["ada"], ["ada", "zai", "atlas", "comet"])).toBe("You added Zai, Atlas and Comet");
    expect(change(["ada", "zai"], ["ada"])).toBe("You removed Zai");
    expect(change(["ada", "zai"], ["zai", "ada"])).toBe("You made Zai the lead");
    expect(change(["ada", "zai", "atlas"], ["comet", "ada", "zai"])).toBe(
      "You added Comet, removed Atlas and made Comet the lead",
    );
  });

  it("says which replies leaving stopped, and who leads when the lead left", () => {
    expect(change(["ada", "zai"], ["ada"], ["zai"])).toBe("You removed Zai · stopped its reply");
    expect(change(["ada", "zai", "atlas"], ["ada"], ["zai"])).toBe("You removed Zai and Atlas · stopped Zai's reply");
    expect(change(["ada", "zai", "atlas"], ["ada"], ["zai", "atlas"])).toBe(
      "You removed Zai and Atlas · stopped the replies of Zai and Atlas",
    );
    expect(change(["ada", "zai"], ["zai"])).toBe("You removed Ada · Zai leads now");
  });

  it("names a Wisp that made the change, and that the person approved it", () => {
    const byComet = circleChangeBetween(["ada"], [], nameOf, { kind: "wisp", id: "comet", name: "Comet" })!;
    expect(circleChangeText({ ...byComet, deleted: true })).toBe("Comet deleted the Wisp Ada · approved by you");
    expect(circleChangeSegments({ ...byComet, deleted: true })).toEqual([
      { text: "Comet", name: true },
      { text: " deleted the Wisp " },
      { text: "Ada", name: true },
      { text: " · approved by you" },
    ]);
  });
});
