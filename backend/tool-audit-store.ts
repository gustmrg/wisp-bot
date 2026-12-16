import { createHash } from "node:crypto";
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";

import type { ToolActionCategory, ToolPolicyBehavior } from "../shared/tool-policy.js";

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const ROTATED_SUFFIX = ".1";

export interface ToolAuditEvent {
  actionId: string;
  conversationId: string;
  /** The Wisp acting, when it is not the conversation's own. */
  wispId?: string;
  toolCallId: string;
  category: ToolActionCategory;
  scope: string;
  matchedPolicy: ToolPolicyBehavior;
  decision:
    | "allow"
    | "ask"
    | "block"
    | "allow_once"
    | "allow_always"
    | "allow_integration"
    | "allow_everything"
    | "deny"
    | "expired"
    | "cancelled";
  actor: "policy" | "user" | "system";
  outcome: "pending" | "allowed" | "blocked" | "cancelled";
  timestamp: string;
}

export interface ToolAuditSink {
  append(event: ToolAuditEvent): void;
}

export interface ToolAuditStoreOptions {
  /** Maximum size of the active audit log before it rotates to `<file>.1`. */
  maxFileBytes?: number;
}

export class ToolAuditStore implements ToolAuditSink {
  private readonly rotatedPath: string;
  private readonly maxFileBytes: number;
  private dirEnsured: Promise<void> | undefined;
  private currentSize: number | null = null;
  /** Serializes writes so lines stay ordered and only one write rotates at a time. */
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly filePath: string,
    options: ToolAuditStoreOptions = {},
  ) {
    this.rotatedPath = `${filePath}${ROTATED_SUFFIX}`;
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  }

  append(event: ToolAuditEvent): void {
    const record = {
      schemaVersion: 1,
      ...event,
      scope: "[REDACTED]",
      scopeHash: createHash("sha256").update(event.scope).digest("hex"),
    };
    const line = `${JSON.stringify(record)}\n`;
    this.queue = this.queue.then(() => this.write(line));
  }

  /** Resolves once every audit record appended so far is written to disk. */
  flush(): Promise<void> {
    return this.queue;
  }

  private async write(line: string): Promise<void> {
    try {
      await this.ensureDirectory();
      const bytes = Buffer.byteLength(line);
      const size = this.currentSize ?? (await this.measureCurrentSize());
      if (size > 0 && size + bytes > this.maxFileBytes) {
        await rename(this.filePath, this.rotatedPath).catch(() => undefined);
        this.currentSize = 0;
      }
      await appendFile(this.filePath, line, { encoding: "utf8", mode: 0o600 });
      this.currentSize = (this.currentSize ?? size) + bytes;
    } catch {
      this.currentSize = null;
    }
  }

  private ensureDirectory(): Promise<void> {
    this.dirEnsured ??= mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 })
      .then(() => undefined)
      .catch((error) => {
        this.dirEnsured = undefined;
        throw error;
      });
    return this.dirEnsured;
  }

  private async measureCurrentSize(): Promise<number> {
    const info = await stat(this.filePath).catch(() => undefined);
    this.currentSize = info?.size ?? 0;
    return this.currentSize;
  }
}

export class NullToolAuditSink implements ToolAuditSink {
  append(_event: ToolAuditEvent): void {}
}
