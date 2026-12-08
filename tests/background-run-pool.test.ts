import { describe, expect, it } from "vitest";

import { BackgroundRunPool } from "../backend/background-run-pool.js";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("BackgroundRunPool", () => {
  it("caps global concurrency while serializing tasks with the same ownerKey", async () => {
    const pool = new BackgroundRunPool(2);
    const gates = [deferred(), deferred(), deferred()];
    const started: string[] = [];

    pool.enqueue({
      ownerKey: "trigger:a",
      execute: async () => {
        started.push("a1");
        await gates[0]!.promise;
      },
    });
    pool.enqueue({
      ownerKey: "trigger:a",
      execute: async () => {
        started.push("a2");
        await gates[1]!.promise;
      },
    });
    pool.enqueue({
      ownerKey: "job:b",
      execute: async () => {
        started.push("b1");
        await gates[2]!.promise;
      },
    });

    await Promise.resolve();
    // Same ownerKey ("trigger:a") does not run twice concurrently; "job:b" takes the second slot.
    expect(started).toEqual(["a1", "b1"]);
    expect(pool.isActive("trigger:a")).toBe(true);
    expect(pool.isActiveOrQueued("trigger:a")).toBe(true);

    gates[0]!.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(started).toEqual(["a1", "b1", "a2"]);

    gates[1]!.resolve();
    gates[2]!.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(pool.isActiveOrQueued("trigger:a")).toBe(false);
    expect(pool.isActiveOrQueued("job:b")).toBe(false);
  });

  it("cancels only matching prefixes on cancelByPrefix", async () => {
    const pool = new BackgroundRunPool(2);
    const jobGate = deferred();
    const triggerGate = deferred();
    let jobAborted = false;
    let triggerAborted = false;

    pool.enqueue({
      ownerKey: "job:1",
      execute: async (signal) => {
        signal.addEventListener("abort", () => {
          jobAborted = true;
          jobGate.resolve();
        });
        await jobGate.promise;
      },
    });
    pool.enqueue({
      ownerKey: "trigger:1",
      execute: async (signal) => {
        signal.addEventListener("abort", () => {
          triggerAborted = true;
          triggerGate.resolve();
        });
        await triggerGate.promise;
      },
    });

    await Promise.resolve();
    await pool.cancelByPrefix("job:", new Error("stop jobs"));
    expect(jobAborted).toBe(true);
    expect(triggerAborted).toBe(false);
    expect(pool.isActive("trigger:1")).toBe(true);

    await pool.cancelByPrefix("trigger:", new Error("stop triggers"));
    expect(triggerAborted).toBe(true);
  });
});
