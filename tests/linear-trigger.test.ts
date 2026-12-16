import { afterEach, describe, expect, it, vi } from "vitest";

import { linear } from "../backend/plugins/linear.js";

function issueNode(id: string, identifier: string, title: string, updatedAt: string) {
  return {
    id,
    identifier,
    title,
    url: `https://linear.app/acme/issue/${identifier}`,
    priority: 2,
    estimate: null,
    dueDate: null,
    updatedAt,
    team: { id: "team-1", name: "Engineering", key: "ENG" },
    state: { id: "state-1", name: "In Progress", type: "started" },
    assignee: { id: "user-1", name: "Ada" },
    project: null,
    parent: null,
    labels: { nodes: [{ id: "lbl-1", name: "Bug" }] },
  };
}

function mockGraphql(responses: Array<{ issues: { nodes: unknown[] } }>) {
  let index = 0;
  const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { variables?: Record<string, unknown> };
    const next = responses[Math.min(index, responses.length - 1)]!;
    index += 1;
    return new Response(JSON.stringify({ data: next }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Linear polling trigger (linear_issue_updated)", () => {
  const trigger = (linear.triggers ?? []).find((t) => t.id === "linear_issue_updated")!;

  it("summarizes config without exposing secrets", () => {
    expect(trigger.summarizeConfig({ assignee: "me", teamId: "team-1" })).toBe("Assigned to me · Team team-1");
    expect(trigger.summarizeConfig({})).toBe("All issues");
  });

  it("silently captures baseline on bootstrap, then emits only new or updated issues in chronological order", async () => {
    const fetchMock = mockGraphql([
      {
        issues: {
          nodes: [issueNode("id-1", "ENG-1", "Existing issue", "2026-12-07T10:00:00.000Z")],
        },
      },
      {
        issues: {
          nodes: [
            issueNode("id-1", "ENG-1", "Existing issue", "2026-12-07T10:00:00.000Z"),
            issueNode("id-3", "ENG-3", "Newer bug", "2026-12-07T10:06:00.000Z"),
            issueNode("id-2", "ENG-2", "Earlier bug", "2026-12-07T10:05:00.000Z"),
          ],
        },
      },
      {
        // Repeated poll with same timestamps produces zero events.
        issues: {
          nodes: [
            issueNode("id-3", "ENG-3", "Newer bug", "2026-12-07T10:06:00.000Z"),
            issueNode("id-2", "ENG-2", "Earlier bug", "2026-12-07T10:05:00.000Z"),
          ],
        },
      },
      {
        // Updating ENG-2 emits a fresh event keyed by the new updatedAt.
        issues: {
          nodes: [issueNode("id-2", "ENG-2", "Earlier bug (updated)", "2026-12-07T10:10:00.000Z")],
        },
      },
    ]);

    const signal = new AbortController().signal;
    const boot = await trigger.poll({
      credential: "lin_api_test",
      config: { assignee: "me" },
      isBootstrap: true,
      signal,
    });
    expect(boot.events).toEqual([]);
    expect(boot.cursor).toBeDefined();

    const poll1 = await trigger.poll({
      credential: "lin_api_test",
      config: { assignee: "me" },
      cursor: boot.cursor,
      isBootstrap: false,
      signal,
    });
    expect(poll1.events.map((e) => e.title)).toEqual(["ENG-2: Earlier bug", "ENG-3: Newer bug"]);
    expect(poll1.events.map((e) => e.dedupeKey)).toEqual([
      "linear:id-2:2026-12-07T10:05:00.000Z",
      "linear:id-3:2026-12-07T10:06:00.000Z",
    ]);

    const poll2 = await trigger.poll({
      credential: "lin_api_test",
      config: { assignee: "me" },
      cursor: poll1.cursor,
      isBootstrap: false,
      signal,
    });
    expect(poll2.events).toEqual([]);

    const poll3 = await trigger.poll({
      credential: "lin_api_test",
      config: { assignee: "me" },
      cursor: poll2.cursor,
      isBootstrap: false,
      signal,
    });
    expect(poll3.events.map((e) => e.dedupeKey)).toEqual(["linear:id-2:2026-12-07T10:10:00.000Z"]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
