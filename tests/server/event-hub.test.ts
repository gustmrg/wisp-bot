import { describe, expect, it } from "vitest";

import { EventHub, formatSseFrame, type HubEvent } from "../../server/event-hub.js";

const delta = (id: string) => ({ chat: { id } }) as never;

describe("EventHub", () => {
  it("delivers new events in order with one sequence", () => {
    const hub = new EventHub();
    const received: HubEvent[] = [];
    hub.subscribe(undefined, (event) => received.push(event));
    hub.publish("conversationChanged", delta("a"));
    hub.publish("mcpSettingsChanged", { servers: [] } as never);
    expect(received.map((event) => event.id)).toEqual([`${hub.bootId}:1`, `${hub.bootId}:2`]);
    expect(received.map((event) => event.type)).toEqual(["conversationChanged", "mcpSettingsChanged"]);
  });

  it("replays what a reconnecting client missed", () => {
    const hub = new EventHub();
    hub.publish("conversationChanged", delta("a"));
    const cursor = hub.cursor;
    hub.publish("conversationChanged", delta("b"));
    hub.publish("conversationChanged", delta("c"));
    const subscription = hub.subscribe(cursor, () => undefined);
    expect(subscription.resync).toBe(false);
    expect(subscription.replay.map((event) => event.payload)).toEqual([delta("b"), delta("c")]);
    expect(hub.subscribe(hub.cursor, () => undefined).replay).toEqual([]);
  });

  it("asks for a resync when the cursor is from another boot, malformed, or older than the buffer", () => {
    const hub = new EventHub(2);
    const start = hub.cursor;
    for (const id of ["a", "b", "c"]) hub.publish("conversationChanged", delta(id));
    expect(hub.subscribe(start, () => undefined).resync).toBe(true);
    expect(hub.subscribe(`${hub.bootId}:1`, () => undefined).resync).toBe(false);
    expect(hub.subscribe(new EventHub().cursor, () => undefined).resync).toBe(true);
    expect(hub.subscribe("garbage", () => undefined).resync).toBe(true);
    expect(hub.subscribe(`${hub.bootId}:99`, () => undefined).resync).toBe(true);
  });

  it("preserves exact replay order across multiple ring buffer wraparounds", () => {
    const hub = new EventHub(3);
    for (let index = 1; index <= 10; index++) {
      hub.publish("conversationChanged", delta(`e${index}`));
    }
    // Buffer holds sequences 8, 9, 10.
    expect(hub.subscribe(`${hub.bootId}:6`, () => undefined)).toMatchObject({ resync: true, replay: [] });

    const from7 = hub.subscribe(`${hub.bootId}:7`, () => undefined);
    expect(from7.resync).toBe(false);
    expect(from7.replay.map((event) => event.id)).toEqual([`${hub.bootId}:8`, `${hub.bootId}:9`, `${hub.bootId}:10`]);
    expect(from7.replay.map((event) => event.payload)).toEqual([delta("e8"), delta("e9"), delta("e10")]);

    const from8 = hub.subscribe(`${hub.bootId}:8`, () => undefined);
    expect(from8.resync).toBe(false);
    expect(from8.replay.map((event) => event.payload)).toEqual([delta("e9"), delta("e10")]);

    const from9 = hub.subscribe(`${hub.bootId}:9`, () => undefined);
    expect(from9.resync).toBe(false);
    expect(from9.replay.map((event) => event.payload)).toEqual([delta("e10")]);

    const from10 = hub.subscribe(`${hub.bootId}:10`, () => undefined);
    expect(from10.resync).toBe(false);
    expect(from10.replay).toEqual([]);
  });

  it("handles exact capacity boundary before and after first overwrite", () => {
    const hub = new EventHub(3);
    const initialCursor = hub.cursor;
    hub.publish("conversationChanged", delta("e1"));
    hub.publish("conversationChanged", delta("e2"));
    hub.publish("conversationChanged", delta("e3"));

    // Exactly full: cursor :0 still replays all 3 events.
    const fullReplay = hub.subscribe(initialCursor, () => undefined);
    expect(fullReplay.resync).toBe(false);
    expect(fullReplay.replay.map((event) => event.payload)).toEqual([delta("e1"), delta("e2"), delta("e3")]);

    // One more publish evicts sequence 1: cursor :0 must resync, cursor :1 replays [2, 3, 4].
    hub.publish("conversationChanged", delta("e4"));
    expect(hub.subscribe(initialCursor, () => undefined)).toMatchObject({ resync: true, replay: [] });
    const afterEvict = hub.subscribe(`${hub.bootId}:1`, () => undefined);
    expect(afterEvict.resync).toBe(false);
    expect(afterEvict.replay.map((event) => event.payload)).toEqual([delta("e2"), delta("e3"), delta("e4")]);
  });

  it("handles capacity 1, capacity 0, and unsubscribe cleanly", () => {
    const one = new EventHub(1);
    one.publish("conversationChanged", delta("a"));
    one.publish("conversationChanged", delta("b"));
    expect(one.subscribe(`${one.bootId}:0`, () => undefined)).toMatchObject({ resync: true, replay: [] });
    const latest = one.subscribe(`${one.bootId}:1`, () => undefined);
    expect(latest.resync).toBe(false);
    expect(latest.replay.map((event) => event.payload)).toEqual([delta("b")]);

    const zero = new EventHub(0);
    expect(zero.subscribe(zero.cursor, () => undefined)).toMatchObject({ resync: false, replay: [] });
    const before = zero.cursor;
    zero.publish("conversationChanged", delta("a"));
    expect(zero.subscribe(before, () => undefined)).toMatchObject({ resync: true, replay: [] });
    expect(zero.subscribe(zero.cursor, () => undefined)).toMatchObject({ resync: false, replay: [] });

    const seen: string[] = [];
    const sub = one.subscribe(undefined, (event) => seen.push(event.id));
    one.publish("conversationChanged", delta("c"));
    sub.unsubscribe();
    one.publish("conversationChanged", delta("d"));
    expect(seen).toEqual([`${one.bootId}:3`]);
  });

  it("lazily encodes each SSE frame once across multiple subscribers and replay", () => {
    const hub = new EventHub();
    const startCursor = hub.cursor;
    let serializations = 0;
    const payload = {
      chat: { id: "a" },
      toJSON() {
        serializations += 1;
        return { chat: { id: "a" } };
      },
    };

    // Publishing with no subscribers does not serialize until a frame is needed.
    hub.publish("conversationChanged", payload as never);
    expect(serializations).toBe(0);

    const liveFrames: string[][] = [[], [], []];
    for (const frames of liveFrames) {
      hub.subscribe(undefined, (event) => frames.push(formatSseFrame(event)));
    }
    let liveSerializations = 0;
    const livePayload = {
      chat: { id: "b" },
      toJSON() {
        liveSerializations += 1;
        return { chat: { id: "b" } };
      },
    };
    hub.publish("conversationChanged", livePayload as never);
    expect(liveSerializations).toBe(1);
    const expectedLive = `id: ${hub.bootId}:2\nevent: conversationChanged\ndata: {"chat":{"id":"b"}}\n\n`;
    expect(liveFrames).toEqual([[expectedLive], [expectedLive], [expectedLive]]);

    // Replaying both events serializes the first event once and reuses the cached frame for the second.
    const replaySub = hub.subscribe(startCursor, () => undefined);
    expect(replaySub.resync).toBe(false);
    expect(replaySub.replay.map((event) => formatSseFrame(event))).toEqual([
      `id: ${hub.bootId}:1\nevent: conversationChanged\ndata: {"chat":{"id":"a"}}\n\n`,
      expectedLive,
    ]);
    expect(serializations).toBe(1);
    expect(liveSerializations).toBe(1);
  });

  it("buffers 15,000 events by default before requiring a resync", () => {
    const hub = new EventHub();
    const initial = hub.cursor;
    for (let index = 0; index < 15_000; index++) {
      hub.publish("conversationChanged", delta(`e${index}`));
    }
    const full = hub.subscribe(initial, () => undefined);
    expect(full.resync).toBe(false);
    expect(full.replay.length).toBe(15_000);

    hub.publish("conversationChanged", delta("overflow"));
    expect(hub.subscribe(initial, () => undefined)).toMatchObject({ resync: true, replay: [] });
  });
});
