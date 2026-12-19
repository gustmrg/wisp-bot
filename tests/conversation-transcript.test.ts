import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ConversationRepository } from "../backend/conversation-repository.js";
import { recentTranscript, searchHistory } from "../backend/conversation-transcript.js";
import type { Message, MessagePage } from "../shared/conversations.js";
import { seedConversations } from "./helpers/seed-conversations.js";

const message = (type: "incoming" | "outgoing", text: string, id = text) => ({ id, type, text }) as Message;
const page = (messages: Message[]): MessagePage => ({ messages, olderCursor: null, newerCursor: null });

describe("recentTranscript", () => {
  it("writes the latest text messages oldest first, leaving out the rest", () => {
    const transcript = recentTranscript(
      page([
        message("outgoing", "What's the weather?"),
        { id: "t", type: "time", time: "Today" } as unknown as Message,
        message("incoming", "Sunny and 24°C."),
        message("incoming", "   "),
      ]),
    );

    expect(transcript).toBe("User: What's the weather?\n\nWisp: Sunny and 24°C.");
  });

  it("names the other members' replies in a circle, so the Wisp does not read them as its own", () => {
    const transcript = recentTranscript(
      page([
        message("outgoing", "@Nova @Atlas plan it"),
        { ...message("incoming", "A draft."), authorId: "nova" } as Message,
        { ...message("incoming", "Looks good."), authorId: "atlas" } as Message,
      ]),
      {
        wispId: "atlas",
        names: new Map([
          ["nova", "Nova"],
          ["atlas", "Atlas"],
        ]),
      },
    );

    expect(transcript).toBe("User: @Nova @Atlas plan it\n\nNova: A draft.\n\nWisp: Looks good.");
  });

  it("names a reply by the name it kept once its Wisp is no longer in the circle", () => {
    const transcript = recentTranscript(
      page([
        { ...message("incoming", "Gone now."), authorId: "lumi", authorName: "Lumi" } as Message,
        { ...message("incoming", "Never named."), authorId: "old" } as Message,
      ]),
      { wispId: "atlas", names: new Map([["atlas", "Atlas"]]) },
    );

    expect(transcript).toBe("Lumi: Gone now.\n\nWisp: Never named.");
  });

  it("writes only the messages after a time when given one", () => {
    const at = (text: string, createdAt: string) => ({ ...message("outgoing", text), createdAt }) as Message;
    const transcript = recentTranscript(
      page([
        at("Before", "2026-10-06T11:59:00.000Z"),
        message("outgoing", "Undated"),
        at("After", "2026-10-06T12:01:00.000Z"),
      ]),
      undefined,
      "2026-10-06T12:00:00.000Z",
    );

    expect(transcript).toBe("User: After");
  });

  it("keeps the newest messages when the page does not fit", () => {
    const transcript = recentTranscript(
      page([message("outgoing", "old ".repeat(2_500), "a"), message("incoming", "newest", "b")]),
    );

    expect(transcript).toBe("Wisp: newest");
    expect(recentTranscript(page([message("outgoing", "x".repeat(9_000))])).length).toBe(8_000);
  });
});

describe("searchHistory", () => {
  const repositories: ConversationRepository[] = [];
  afterEach(async () => {
    await Promise.all(repositories.splice(0).map((repository) => repository.close()));
  });

  async function repositoryWith(chats: Record<string, Message[]>): Promise<ConversationRepository> {
    const repository = new ConversationRepository({
      dataDirectory: await mkdtemp(path.join(os.tmpdir(), "wisp-history-")),
    });
    repositories.push(repository);
    await repository.load();
    await seedConversations(
      repository,
      Object.fromEntries(
        Object.entries(chats).map(([id, messages]) => [
          id,
          {
            id,
            kind: "wisp",
            name: id,
            label: "",
            description: "",
            notifyOnUpdatesEnabled: true,
            preview: "",
            timestamp: "Now",
            messages,
          },
        ]),
      ),
    );
    return repository;
  }

  const at = (day: number, hour = 12) => new Date(Date.UTC(2026, 11, day, hour)).toISOString();
  const search = (repository: ConversationRepository, request: { query: string; from?: string; to?: string }) =>
    searchHistory(repository, "mine", request, { timeZone: "America/Sao_Paulo" });

  it("finds this conversation's matches however many other conversations match", async () => {
    const others = Array.from(
      { length: 60 },
      (_, index): Message => ({ id: `o${index}`, type: "incoming", text: `invoice ${index}`, createdAt: at(10) }),
    );
    const repository = await repositoryWith({
      mine: [{ id: "a", type: "outgoing", text: "Is the invoice paid?", createdAt: at(1) }],
      other: others,
    });

    expect(await search(repository, { query: "invoice" })).toContain("Is the invoice paid?");
  });

  it("matches every word in any order, accents aside, then any word when none has them all", async () => {
    const repository = await repositoryWith({
      mine: [
        { id: "a", type: "outgoing", text: "Book the hotel for the Lisboa trip", createdAt: at(1) },
        { id: "b", type: "incoming", text: "Booked: Hotel Avenida, 3 nights.", createdAt: at(1) },
        { id: "c", type: "outgoing", text: "Renew the passport", createdAt: at(2) },
      ],
    });

    const both = await search(repository, { query: "lisbôa HOTEL" });
    expect(both).toContain("Book the hotel for the Lisboa trip");
    expect(both).not.toContain("passport");
    const either = await search(repository, { query: "passport visa" });
    expect(either).toContain("Renew the passport");
    expect(await search(repository, { query: "to a" })).toMatch(/3 or more characters/);
    expect(await search(repository, { query: "nothing here" })).toBe("No earlier messages match.");
  });

  it("shows each match with the other half of its exchange, oldest first, in the user's time zone", async () => {
    const repository = await repositoryWith({
      mine: [
        { id: "a", type: "outgoing", text: "Which database should we use?", createdAt: at(1, 13) },
        { id: "b", type: "incoming", text: "Use SQLite; the migration stays pending.", createdAt: at(1, 14) },
        { id: "c", type: "outgoing", text: "Is the SQLite migration done?", createdAt: at(3, 13) },
        { id: "d", type: "incoming", text: "Not yet.", createdAt: at(3, 14) },
      ],
    });

    expect(await search(repository, { query: "sqlite" })).toBe(
      [
        "[2026-12-01 10:00] User: Which database should we use?",
        "[2026-12-01 11:00] Wisp: Use SQLite; the migration stays pending.",
        "",
        "[2026-12-03 10:00] User: Is the SQLite migration done?",
        "[2026-12-03 11:00] Wisp: Not yet.",
      ].join("\n"),
    );
  });

  it("keeps to the days asked for, in the user's time zone", async () => {
    const repository = await repositoryWith({
      mine: [
        // 23:30 on 1 December in São Paulo, though 2 December in UTC.
        { id: "a", type: "outgoing", text: "budget draft one", createdAt: at(2, 2) },
        { id: "b", type: "outgoing", text: "budget draft two", createdAt: at(2, 15) },
        { id: "c", type: "outgoing", text: "budget draft three", createdAt: at(3, 15) },
      ],
    });

    const result = await search(repository, { query: "budget", from: "2026-12-02", to: "2026-12-02" });
    expect(result).toContain("draft two");
    expect(result).not.toContain("draft one");
    expect(result).not.toContain("draft three");
  });

  it("cuts long messages around the match", async () => {
    const repository = await repositoryWith({
      mine: [{ id: "a", type: "incoming", text: `${"filler ".repeat(400)}the key is 42 ${"filler ".repeat(400)}` }],
    });

    const result = await search(repository, { query: "key is 42" });
    expect(result).toContain("the key is 42");
    expect(result.length).toBeLessThan(1_000);
  });
});
