import { afterEach, describe, expect, it, vi } from "vitest";

import { gmail } from "../backend/plugins/gmail.js";

function messageMetadata(id: string, subject: string, from: string) {
  return {
    id,
    threadId: `thread-${id}`,
    snippet: `Preview for ${subject}`,
    labelIds: ["INBOX", "UNREAD"],
    payload: {
      headers: [
        { name: "Subject", value: subject },
        { name: "From", value: from },
        { name: "To", value: "me@example.com" },
        { name: "Date", value: "Mon, 7 Dec 2026 12:00:00 +0000" },
      ],
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Gmail polling trigger (gmail_new_message)", () => {
  const trigger = (gmail.triggers ?? []).find((t) => t.id === "gmail_new_message")!;

  it("summarizes config cleanly", () => {
    expect(trigger.summarizeConfig({ query: "from:billing@acme.com", unreadOnly: true })).toBe(
      "from:billing@acme.com (unread only)",
    );
    expect(trigger.summarizeConfig({ unreadOnly: true })).toBe("Unread mail");
    expect(trigger.summarizeConfig({})).toBe("All incoming mail");
  });

  it("bootstraps with a single list call, then fetches metadata only for unseen messages", async () => {
    let listCall = 0;
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes("/messages?")) {
        listCall += 1;
        const messages =
          listCall === 1
            ? [{ id: "m1" }]
            : listCall === 2
              ? [{ id: "m3" }, { id: "m2" }, { id: "m1" }]
              : [{ id: "m3" }, { id: "m2" }, { id: "m1" }];
        return new Response(JSON.stringify({ messages }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/messages/m2")) {
        return new Response(JSON.stringify(messageMetadata("m2", "Invoice #2", "billing@acme.com")), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/messages/m3")) {
        return new Response(JSON.stringify(messageMetadata("m3", "Invoice #3", "billing@acme.com")), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const signal = new AbortController().signal;
    const boot = await trigger.poll({
      credential: "ya29.test",
      config: { query: "from:billing@acme.com", unreadOnly: true },
      isBootstrap: true,
      signal,
    });
    expect(boot.events).toEqual([]);
    // Bootstrap only lists IDs — zero metadata fetches.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("q=from%3Abilling%40acme.com+is%3Aunread");

    const poll1 = await trigger.poll({
      credential: "ya29.test",
      config: { query: "from:billing@acme.com", unreadOnly: true },
      cursor: boot.cursor,
      isBootstrap: false,
      signal,
    });
    // Oldest unseen first: m2 then m3.
    expect(poll1.events.map((e) => e.dedupeKey)).toEqual(["gmail:m2", "gmail:m3"]);
    expect(poll1.events[0]?.title).toBe("Invoice #2 — billing@acme.com");

    const callsBeforePoll2 = fetchMock.mock.calls.length;
    const poll2 = await trigger.poll({
      credential: "ya29.test",
      config: { query: "from:billing@acme.com", unreadOnly: true },
      cursor: poll1.cursor,
      isBootstrap: false,
      signal,
    });
    expect(poll2.events).toEqual([]);
    // Only the list call ran; zero extra metadata fetches.
    expect(fetchMock.mock.calls.length - callsBeforePoll2).toBe(1);
  });
});
