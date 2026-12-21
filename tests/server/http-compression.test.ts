import { createServer, type IncomingMessage, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { acceptedEncoding } from "../../server/http-compression.js";
import { sendCompressibleJson } from "../../server/http-util.js";

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

function withAccept(header?: string): IncomingMessage {
  return { headers: header === undefined ? {} : { "accept-encoding": header } } as IncomingMessage;
}

async function serve(body: unknown): Promise<string> {
  const server = createServer((request, response) => void sendCompressibleJson(request, response, 200, body));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

function rawGet(url: string, headers: Record<string, string>): Promise<{ headers: IncomingMessage["headers"] }> {
  return new Promise((resolve, reject) => {
    httpRequest(url, { headers }, (response) => {
      response.resume();
      response.on("end", () => resolve({ headers: response.headers }));
    })
      .on("error", reject)
      .end();
  });
}

describe("acceptedEncoding", () => {
  it("prefers Brotli, falls back to gzip, and skips what the client refuses", () => {
    expect(acceptedEncoding(withAccept("gzip, deflate, br"))).toBe("br");
    expect(acceptedEncoding(withAccept("gzip;q=1.0, br;q=0"))).toBe("gzip");
    expect(acceptedEncoding(withAccept("deflate"))).toBeUndefined();
    expect(acceptedEncoding(withAccept())).toBeUndefined();
  });
});

describe("sendCompressibleJson", () => {
  it("compresses a large response for a client that accepts it, which fetch reads as JSON", async () => {
    const value = { ok: true, value: { messages: Array.from({ length: 100 }, (_, index) => ({ id: `m${index}` })) } };
    const url = await serve(value);

    // Node's fetch, which the desktop app's remote client uses, asks for gzip.
    const response = await fetch(url);
    expect(response.headers.get("content-encoding")).toBe("gzip");
    expect(await response.json()).toEqual(value);
    expect((await rawGet(url, {})).headers["content-encoding"]).toBeUndefined();
  });

  it("sends a small response as it is", async () => {
    const url = await serve({ ok: true, value: {} });
    const { headers } = await rawGet(url, { "Accept-Encoding": "br, gzip" });
    expect(headers["content-encoding"]).toBeUndefined();
    expect(headers["content-length"]).toBe(String(JSON.stringify({ ok: true, value: {} }).length));
  });
});
