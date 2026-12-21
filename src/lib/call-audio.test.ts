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

  it("holds a paused reply where it is, resumes on a new generation, and says a reply without audio finished at once", () => {
    const { player, output, reports, chunk } = createPlayer();
    player.play(1, chunk);

    player.control("pause", 1);
    expect(output.state).toBe("suspended");
    expect(player.speaking).toBe(false);
    player.play(2, chunk);
    expect(output.state).toBe("running");

    player.control("pause", 2);
    player.control("resume", 2);
    expect(output.state).toBe("running");

    player.control("stop", 2);
    player.control("end", 3);
    expect(reports).toEqual(["started:1", "started:2", "idle:3"]);
  });
});

describe("Ducker", () => {
  it("lowers the Wisp only while sustained speech exceeds the threshold, and brings it back after silence", () => {
    const ducker = new Ducker();

    // Brief transients (keyboard tap, click, breath) stay below the hold time and never duck.
    expect(ducker.update(-18, true, 0)).toBeUndefined();
    expect(ducker.update(-18, true, 120)).toBeUndefined();
    expect(ducker.update(-55, true, 140)).toBeUndefined();

    // Sustained speech ducks once it crosses the hold duration and releases after quiet.
    expect(ducker.update(-18, true, 500)).toBeUndefined();
    expect(ducker.update(-18, true, 680)).toBe(0.25);
    expect(ducker.update(-55, true, 1000)).toBeUndefined();
    expect(ducker.update(-55, true, 1500)).toBe(1);

    expect(ducker.update(-18, false, 2000)).toBeUndefined();
  });

  it("adapts its threshold to steady background noise so fans or room hum do not duck playback", () => {
    const ducker = new Ducker();

    // Steady -30 dB ambient fan noise while listening raises the noise floor smoothly.
    for (let tick = 0; tick < 120; tick++) {
      expect(ducker.update(-30, false, tick * 20)).toBeUndefined();
    }
    expect(ducker.thresholdDb).toBeGreaterThan(-20);

    // The same ambient level while the Wisp speaks never ducks it.
    expect(ducker.update(-24, true, 3000)).toBeUndefined();
    expect(ducker.update(-24, true, 3300)).toBeUndefined();

    // Actual speech clearly above the room's noise floor still ducks it.
    expect(ducker.update(-10, true, 3400)).toBeUndefined();
    expect(ducker.update(-10, true, 3600)).toBe(0.25);
    expect(ducker.reset()).toBe(1);
  });
});
