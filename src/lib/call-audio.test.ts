import { describe, expect, it } from "vitest";

import { CallPlayer, type CallPlayerOutput, Ducker } from "@/lib/call-audio";

class FakeSource {
  buffer: { duration: number } | null = null;
  startedAt: number | undefined;
  stopped = false;
  onended: (() => void) | null = null;

  connect(): void {}

  start(at: number): void {
    this.startedAt = at;
  }

  stop(): void {
    this.stopped = true;
  }
}

function createPlayer() {
  const sources: FakeSource[] = [];
  const reports: string[] = [];
  const output = {
    currentTime: 0,
    state: "running" as AudioContextState,
    createBuffer: (_channels: number, length: number, sampleRate: number) => {
      const data = new Float32Array(length);
      return { duration: length / sampleRate, getChannelData: () => data };
    },
    createBufferSource: () => {
      const source = new FakeSource();
      sources.push(source);
      return source;
    },
    async suspend() {
      output.state = "suspended";
    },
    async resume() {
      output.state = "running";
    },
  };
  const player = new CallPlayer(output as unknown as CallPlayerOutput, {} as AudioNode, (generation, state) =>
    reports.push(`${state}:${generation}`),
  );
  /** 100 ms of speech at 24 kHz. */
  const chunk = new Uint8Array(4800);
  return { player, output, sources, reports, chunk };
}

describe("CallPlayer", () => {
  it("plays a reply's chunks back to back and reports when it starts and finishes", () => {
    const { player, sources, reports, chunk } = createPlayer();

    player.play(1, chunk);
    player.play(1, chunk);
    player.control("end", 1);
    expect(sources.map((source) => source.startedAt)).toEqual([0.03, expect.closeTo(0.13)]);
    expect(reports).toEqual(["started:1"]);

    sources[0]!.onended?.();
    expect(reports).toEqual(["started:1"]);
    sources[1]!.onended?.();
    expect(reports).toEqual(["started:1", "idle:1"]);
  });

  it("drops a stopped reply, including audio of it that arrives late", () => {
    const { player, sources, reports, chunk } = createPlayer();
    player.play(1, chunk);

    player.control("stop", 1);
    player.play(1, chunk);
    player.play(2, chunk);

    expect(sources[0]!.stopped).toBe(true);
    expect(sources).toHaveLength(2);
    expect(reports).toEqual(["started:1", "started:2"]);
  });

  it("holds a paused reply where it is and says a reply without audio finished at once", () => {
    const { player, output, reports, chunk } = createPlayer();
    player.play(1, chunk);

    player.control("pause", 1);
    expect(output.state).toBe("suspended");
    expect(player.speaking).toBe(false);
    player.control("resume", 1);
    expect(output.state).toBe("running");

    player.control("stop", 1);
    player.control("end", 2);
    expect(reports).toEqual(["started:1", "idle:2"]);
  });
});

describe("Ducker", () => {
  it("lowers the Wisp only while the person keeps talking over it, and brings it back after a quiet second", () => {
    const ducker = new Ducker();

    expect(ducker.update(-20, true, 0)).toBeUndefined();
    expect(ducker.update(-20, true, 40)).toBeUndefined();
    expect(ducker.update(-20, true, 60)).toBe(0.2);
    expect(ducker.update(-60, true, 500)).toBeUndefined();
    expect(ducker.update(-60, true, 1100)).toBe(1);
    // A short sound is not speech.
    expect(ducker.update(-20, true, 2000)).toBeUndefined();
    expect(ducker.update(-60, true, 2020)).toBeUndefined();
    expect(ducker.update(-20, false, 3000)).toBeUndefined();
  });
});
