import { afterEach, describe, expect, it, vi } from "vitest";

import { decodeRemoteJson, encodeRemoteJson } from "../../shared/remote-codec.js";

describe("remote JSON codec", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["in Node", false],
    ["in a browser, without Buffer", true],
  ])("round-trips byte arrays, including Buffers and large recordings, %s", (_where, browser) => {
    const audio = new Uint8Array(200_000).map((_, index) => index % 251);
    const nested = Buffer.from("hi");
    const offset = new Uint8Array([9, 1, 2, 9]).subarray(1, 3);
    if (browser) vi.stubGlobal("Buffer", undefined);
    const encoded = encodeRemoteJson({ audio, nested: [nested], offset, text: "plain", empty: new Uint8Array(0) });
    const decoded = decodeRemoteJson(encoded) as Record<string, unknown>;
    expect(decoded.audio).toBeInstanceOf(Uint8Array);
    expect(decoded.audio).toEqual(audio);
    expect(decoded.nested).toEqual([new Uint8Array([104, 105])]);
    expect(decoded.offset).toEqual(new Uint8Array([1, 2]));
    expect(decoded.empty).toEqual(new Uint8Array(0));
    expect(decoded.text).toBe("plain");
  });

  it("leaves ordinary objects that only resemble the byte encoding alone", () => {
    expect(decodeRemoteJson('{"$bytes":1}')).toEqual({ $bytes: 1 });
    expect(decodeRemoteJson('{"$bytes":"AA==","other":true}')).toEqual({ $bytes: "AA==", other: true });
    expect(decodeRemoteJson('{"note":"$bytes"}')).toEqual({ note: "$bytes" });
  });
});
