import type { IncomingMessage } from "node:http";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

export type ContentEncoding = "br" | "gzip";

/** Smaller bodies fit in a packet or two either way, so they are sent as they are. */
export const MIN_COMPRESSED_BYTES = 1024;

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/**
 * How hard to work: a static file is compressed once and kept, so it gets a
 * smaller result; a response is compressed each time, so it gets a fast one.
 */
const QUALITY = {
  static: { br: 9, gzip: 9 },
  dynamic: { br: 4, gzip: 6 },
} as const;

/** The encoding to answer `request` with, preferring Brotli; none when the client asks for neither. */
export function acceptedEncoding(request: IncomingMessage): ContentEncoding | undefined {
  const header = request.headers["accept-encoding"];
  if (!header) return undefined;
  const accepted = new Set<string>();
  for (const part of (Array.isArray(header) ? header.join(",") : header).split(",")) {
    const [name = "", ...parameters] = part.trim().toLowerCase().split(";");
    const q = parameters.map((parameter) => parameter.trim()).find((parameter) => parameter.startsWith("q="));
    if (q && Number(q.slice(2)) === 0) continue;
    accepted.add(name.trim());
  }
  if (accepted.has("br")) return "br";
  if (accepted.has("gzip")) return "gzip";
  return undefined;
}

/** Compresses on zlib's thread pool, so the event loop keeps serving while it runs. */
export function compress(body: Buffer, encoding: ContentEncoding, kind: keyof typeof QUALITY): Promise<Buffer> {
  return encoding === "br"
    ? brotli(body, {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: QUALITY[kind].br,
          [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
          [constants.BROTLI_PARAM_SIZE_HINT]: body.length,
        },
      })
    : gzipAsync(body, { level: QUALITY[kind].gzip });
}
