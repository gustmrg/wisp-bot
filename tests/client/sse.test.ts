import { describe, expect, it } from "vitest";

import { readServerSentEvents, type SseMessage } from "../../client/sse.js";

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

describe("readServerSentEvents", () => {
  it("parses events split across chunks, with CRLF and multi-line data", async () => {
    const messages: SseMessage[] = [];
    let activity = 0;
    await readServerSentEvents(
      streamOf([
        "retry: 2000\n\nid: b:1\nev",
        'ent: agentEvent\ndata: {"a"',
        ":1}\n\n: keep-alive\n\n",
        "event: x\r\ndata: one\r\ndata: two\r\n\r\n",
      ]),
      (message) => messages.push(message),
      () => activity++,
    );
    expect(messages).toEqual([
      { id: "b:1", event: "agentEvent", data: '{"a":1}' },
      { event: "x", data: "one\ntwo" },
    ]);
    expect(activity).toBe(4);
  });

  it("reports a block with only an id as the cursor, not as an event", async () => {
    const messages: SseMessage[] = [];
    const cursors: string[] = [];
    await readServerSentEvents(
      streamOf(["retry: 2000\n\nid: b:7\n\n", "id: b:8\nevent: x\ndata: {}\n\n"]),
      (message) => messages.push(message),
      () => undefined,
      (id) => cursors.push(id),
    );
    expect(cursors).toEqual(["b:7"]);
    expect(messages).toEqual([{ id: "b:8", event: "x", data: "{}" }]);
  });

  it("handles CRLF split across chunk boundaries and leading-space rules", async () => {
    const messages: SseMessage[] = [];
    await readServerSentEvents(
      streamOf(["id: 1\r", "\nevent: delta\r", "\ndata:  keeps-second-space\r", "\ndata:no-space\r", "\n\r", "\n"]),
      (message) => messages.push(message),
    );
    expect(messages).toEqual([{ id: "1", event: "delta", data: " keeps-second-space\nno-space" }]);
  });

  it("parses large replay bursts in a single chunk cleanly", async () => {
    const count = 5_000;
    const parts: string[] = [];
    for (let index = 0; index < count; index++) {
      const eol = index % 2 === 0 ? "\n" : "\r\n";
      parts.push(`id: b:${index}${eol}event: agentEvent${eol}data: {"i":${index}}${eol}${eol}`);
    }
    const messages: SseMessage[] = [];
    await readServerSentEvents(streamOf([parts.join("")]), (message) => messages.push(message));
    expect(messages.length).toBe(count);
    expect(messages[0]).toEqual({ id: "b:0", event: "agentEvent", data: '{"i":0}' });
    expect(messages[count - 1]).toEqual({
      id: `b:${count - 1}`,
      event: "agentEvent",
      data: `{"i":${count - 1}}`,
    });
  });
});
