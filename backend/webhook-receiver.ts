import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { DEFAULT_WEBHOOK_PORT, MAX_TRIGGER_PAYLOAD_BYTES, type WebhookReceiverView } from "../shared/triggers.js";
import { writeFileAtomically } from "./atomic-file.js";
import { sanitizeBackendError, WispBackendError } from "./backend-error.js";
import type { StructuredLogger } from "./structured-logger.js";

const SETTINGS_FILE = "webhook-receiver.json";
const HEADERS_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_CONTENT_TYPE_LENGTH = 200;

export interface WebhookReceiverConfig {
  host: string;
  port: number;
  /** Set when the server's configuration decides; without it, a person turns the receiver on in Settings. */
  enabled?: boolean;
}

export const DEFAULT_WEBHOOK_RECEIVER: WebhookReceiverConfig = {
  host: "127.0.0.1",
  port: DEFAULT_WEBHOOK_PORT,
  enabled: false,
};

export interface WebhookDelivery {
  body: string;
  contentType: string;
  idempotencyKey?: string;
}

export type WebhookDeliveryOutcome =
  | { status: "accepted" | "duplicate" | "paused" | "unauthorized" }
  | { status: "busy"; retryAfterMs: number };

export interface WebhookReceiverOptions {
  dataDirectory: string;
  config: WebhookReceiverConfig;
  /** The secret's hash when it is the webhook's, or undefined, taking as long when there is no such webhook. */
  authorize: (triggerId: string, secret: string) => Promise<string | undefined>;
  accept: (triggerId: string, secretHash: string, delivery: WebhookDelivery) => Promise<WebhookDeliveryOutcome>;
  logger: Pick<StructuredLogger, "info" | "warn">;
}

/**
 * Takes webhook deliveries on a listener of its own, so a proxy can publish it
 * without publishing the server's API. It answers `POST /hooks/<id>` and
 * `GET /health`, and nothing else.
 */
export class WebhookReceiver {
  private server: Server | undefined;
  private enabled = false;
  private port: number;
  private error: string | undefined;
  private changing: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: WebhookReceiverOptions) {
    this.port = options.config.port;
  }

  /** Opens the listener if it is on. A port that cannot open is reported in the view, never thrown. */
  async start(): Promise<void> {
    this.enabled = this.options.config.enabled ?? (await this.readSetting());
    if (this.enabled) await this.open().catch(() => undefined);
  }

  view(): WebhookReceiverView {
    const { host, enabled } = this.options.config;
    const reachable = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    return {
      enabled: this.enabled,
      managed: enabled !== undefined,
      baseUrl: `http://${reachable.includes(":") ? `[${reachable}]` : reachable}:${this.port}/hooks/`,
      port: this.port,
      ...(this.error ? { error: this.error } : {}),
    };
  }

  setEnabled(enabled: boolean): Promise<void> {
    const change = this.changing.then(async () => {
      if (this.options.config.enabled !== undefined) {
        throw new WispBackendError(
          "invalid_request",
          "The server's configuration turns its webhook receiver on or off.",
        );
      }
      if (enabled) await this.open();
      else await this.close();
      this.enabled = enabled;
      await writeFileAtomically(this.settingsFile(), `${JSON.stringify({ version: 1, enabled })}\n`);
    });
    this.changing = change.catch(() => undefined);
    return change;
  }

  async dispose(): Promise<void> {
    await this.changing;
    await this.close();
  }

  private async open(): Promise<void> {
    if (this.server) return;
    const { host, port } = this.options.config;
    const server = createServer(
      { headersTimeout: HEADERS_TIMEOUT_MS, requestTimeout: REQUEST_TIMEOUT_MS, connectionsCheckingInterval: 5_000 },
      (request, response) => {
        this.handle(request, response).catch((error: unknown) => {
          // A sender that hung up while its body arrived is not a failure here.
          if (!request.destroyed || request.complete) {
            this.options.logger.warn("webhook_delivery_failed", { code: sanitizeBackendError(error).code });
          }
          if (!response.headersSent) reply(request, response, 500, { error: "internal_error" });
        });
      },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
    } catch (error) {
      this.error =
        (error as NodeJS.ErrnoException).code === "EADDRINUSE"
          ? `Another program already uses port ${port}.`
          : `Wisp could not listen on port ${port}.`;
      this.options.logger.warn("webhook_receiver_failed", { host, port });
      throw new WispBackendError("unavailable", this.error);
    }
    this.server = server;
    this.error = undefined;
    this.port = (server.address() as AddressInfo).port;
    this.options.logger.info("webhook_receiver_started", { host, port: this.port });
  }

  private async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.error = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const route = (request.url ?? "").split("?", 1)[0]!;
    if (route === "/health") {
      if (request.method !== "GET") return methodNotAllowed(request, response, "GET");
      return reply(request, response, 200, { status: "ok" });
    }
    const triggerId = /^\/hooks\/([^/]+)$/.exec(route)?.[1];
    if (!triggerId) return reply(request, response, 404, { error: "not_found" });
    if (request.method !== "POST") return methodNotAllowed(request, response, "POST");

    const secret = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? "")?.[1] ?? "";
    const secretHash = await this.options.authorize(triggerId, secret);
    if (!secretHash) return unauthorized(request, response);

    const bytes = await readBody(request, MAX_TRIGGER_PAYLOAD_BYTES);
    if (!bytes) return reply(request, response, 413, { error: "payload_too_large" });
    let body: string;
    try {
      body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return reply(request, response, 415, { error: "body_is_not_text" });
    }
    const idempotencyKey = request.headers["idempotency-key"];
    const outcome = await this.options.accept(triggerId, secretHash, {
      body,
      contentType: (request.headers["content-type"] ?? "").slice(0, MAX_CONTENT_TYPE_LENGTH),
      ...(typeof idempotencyKey === "string" && idempotencyKey ? { idempotencyKey } : {}),
    });
    switch (outcome.status) {
      case "accepted":
        return reply(request, response, 202, { status: "accepted" });
      case "duplicate":
        return reply(request, response, 200, { status: "duplicate" });
      case "paused":
        return reply(request, response, 409, { error: "trigger_paused" });
      case "unauthorized":
        return unauthorized(request, response);
      case "busy":
        return reply(
          request,
          response,
          429,
          { error: "too_many_deliveries" },
          { "Retry-After": String(Math.ceil(outcome.retryAfterMs / 1_000)) },
        );
    }
  }

  private settingsFile(): string {
    return path.join(this.options.dataDirectory, SETTINGS_FILE);
  }

  /** An absent or unreadable file leaves the receiver off. */
  private async readSetting(): Promise<boolean> {
    try {
      const stored = JSON.parse(await readFile(this.settingsFile(), "utf8")) as { enabled?: unknown } | null;
      return stored?.enabled === true;
    } catch {
      return false;
    }
  }
}

/** The body, or undefined once it is larger than `limit`, which leaves the rest unread. */
async function readBody(request: IncomingMessage, limit: number): Promise<Buffer | undefined> {
  if (Number(request.headers["content-length"] ?? 0) > limit) return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  // Leaving the loop must not destroy the request: its socket still carries the answer.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += (chunk as Buffer).length;
    if (size > limit) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function unauthorized(request: IncomingMessage, response: ServerResponse): void {
  reply(request, response, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
}

function methodNotAllowed(request: IncomingMessage, response: ServerResponse, allow: string): void {
  reply(request, response, 405, { error: "method_not_allowed" }, { Allow: allow });
}

function reply(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  body: Record<string, string>,
  headers: Record<string, string> = {},
): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    // Answered before the body was read: end the connection instead of reading the rest.
    ...(request.complete ? {} : { Connection: "close" }),
    ...headers,
  });
  response.end(text);
}
