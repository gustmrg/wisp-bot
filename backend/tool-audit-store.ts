import { createHash } from "node:crypto";

import type { ToolActionCategory, ToolPolicyBehavior } from "../shared/tool-policy.js";
import { RotatingLineFile } from "./rotating-line-file.js";

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;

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
  private readonly file: RotatingLineFile;

  constructor(filePath: string, options: ToolAuditStoreOptions = {}) {
    this.file = new RotatingLineFile(filePath, {
      maxFileBytes: options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
      fileMode: 0o600,
    });
  }

  append(event: ToolAuditEvent): void {
    const record = {
      schemaVersion: 1,
      ...event,
      scope: "[REDACTED]",
      scopeHash: createHash("sha256").update(event.scope).digest("hex"),
    };
    this.file.append(`${JSON.stringify(record)}\n`);
  }

  /** Resolves once every audit record appended so far is written to disk. */
  flush(): Promise<void> {
    return this.file.flush();
  }
}

export class NullToolAuditSink implements ToolAuditSink {
  append(_event: ToolAuditEvent): void {}
}
