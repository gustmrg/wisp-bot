import { open, realpath, stat, type FileHandle } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import { HttpError } from "./errors.js";
import { acceptedEncoding, type ContentEncoding, compress, MIN_COMPRESSED_BYTES } from "./http-compression.js";

/**
 * The browser app's policy: like the desktop renderer's, plus what a web app
 * served by the Wisp server needs (its own API, manifest, and service worker).
 */
export function webContentSecurityPolicy(): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

/** Text formats, which compress to a third or less of their size. */
const COMPRESSIBLE = new Set([".html", ".js", ".css", ".json", ".webmanifest", ".svg"]);
/** The built app is a few megabytes; anything far larger is not one of its files. */
const MAX_COMPRESSED_FILE_BYTES = 4 * 1024 * 1024;
const MAX_COMPRESSED_FILES = 256;

/** Each file's compressed forms, made on first request and kept while the file is unchanged. */
const compressedFiles = new Map<
  string,
  { version: string; variants: Map<ContentEncoding, Promise<Buffer | undefined>> }
>();

/**
 * Serves the browser app from `root`. Unknown paths get `index.html`, so the
 * app handles its own routes; nothing outside `root` is ever read. Text files
 * are sent compressed when the browser accepts it, and a browser that already
 * has the current version of a file gets 304 Not Modified.
 */
export async function serveWeb(
  request: IncomingMessage,
  response: ServerResponse,
  root: string,
  pathname: string,
  head: boolean,
): Promise<void> {
  const base = await realpath(root);
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new HttpError(400, "invalid_request", "The path is invalid.");
  }
  if (decoded.includes("\0")) throw new HttpError(400, "invalid_request", "The path is invalid.");
  let file = path.resolve(base, `.${decoded}`);
  if (!(await isFileWithin(base, file))) file = path.join(base, "index.html");
  const resolved = await realpath(file).catch(() => {
    throw new HttpError(404, "not_found", "Not found.");
  });
  if (!(await isFileWithin(base, resolved))) throw new HttpError(404, "not_found", "Not found.");
  const extension = path.extname(resolved).toLowerCase();
  const relative = path.relative(base, resolved).split(path.sep).join("/");
  let handle: FileHandle;
  try {
    handle = await open(resolved, "r");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new HttpError(404, "not_found", "Not found.");
    throw new HttpError(500, "internal_error", "Could not read the requested file.");
  }
  let streaming = false;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new HttpError(404, "not_found", "Not found.");
    const compressible = COMPRESSIBLE.has(extension);
    const etag = `W/"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`;
    const headers = {
      ETag: etag,
      // Built assets carry a content hash; everything else must be revalidated so updates show up.
      "Cache-Control": relative.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache",
      ...(compressible ? { Vary: "Accept-Encoding" } : {}),
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      ...(extension === ".html"
        ? { "Content-Security-Policy": webContentSecurityPolicy() }
        : extension === ".svg"
          ? { "Content-Security-Policy": "default-src 'none'; sandbox" }
          : {}),
      ...(relative === "sw.js" ? { "Service-Worker-Allowed": "/" } : {}),
    };
    if (matchesEtag(request.headers["if-none-match"], etag)) {
      response.writeHead(304, headers);
      response.end();
      return;
    }
    const encoding =
      compressible && info.size >= MIN_COMPRESSED_BYTES && info.size <= MAX_COMPRESSED_FILE_BYTES
        ? acceptedEncoding(request)
        : undefined;
    const compressed = encoding ? await compressedFile(resolved, etag, handle, encoding) : undefined;
    const contentType = TYPES[extension] ?? "application/octet-stream";
    if (compressed) {
      response.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": compressed.length,
        "Content-Encoding": encoding,
        ...headers,
      });
      response.end(head ? undefined : compressed);
      return;
    }
    response.writeHead(200, { "Content-Type": contentType, "Content-Length": info.size, ...headers });
    if (head) {
      response.end();
      return;
    }
    /** A failed compression attempt may have already read the entire file. */
    const stream = handle.createReadStream({ start: 0 });
    streaming = true;
    try {
      await pipeline(stream, response);
    } catch {
      response.destroy();
    }
  } finally {
    if (!streaming) await handle.close().catch(() => undefined);
  }
}

function matchesEtag(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  // Weak comparison, as If-None-Match uses: the W/ prefix does not count.
  const opaque = (tag: string) => tag.trim().replace(/^W\//, "");
  return header.split(",").some((tag) => tag.trim() === "*" || opaque(tag) === opaque(etag));
}

/** The file compressed with `encoding`, made once per version; undefined when it cannot be. */
function compressedFile(
  file: string,
  version: string,
  handle: FileHandle,
  encoding: ContentEncoding,
): Promise<Buffer | undefined> {
  let entry = compressedFiles.get(file);
  if (entry?.version !== version) {
    if (!entry && compressedFiles.size >= MAX_COMPRESSED_FILES) {
      compressedFiles.delete(compressedFiles.keys().next().value!);
    }
    entry = { version, variants: new Map() };
    compressedFiles.set(file, entry);
  }
  const cached = entry.variants.get(encoding);
  if (cached) return cached;
  const variants = entry.variants;
  const made = handle
    .readFile()
    .then((contents) => compress(contents, encoding, "static"))
    .catch(() => {
      // Sent as it is this time, and tried again on the next request.
      variants.delete(encoding);
      return undefined;
    });
  variants.set(encoding, made);
  return made;
}

async function isFileWithin(base: string, file: string): Promise<boolean> {
  const relative = path.relative(base, file);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return false;
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}
