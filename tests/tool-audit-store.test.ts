import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ToolAuditStore } from "../backend/tool-audit-store.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("ToolAuditStore", () => {
  it("appends ordered redacted records without retaining resource paths", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-tool-audit-"));
    directories.push(directory);
    const filePath = path.join(directory, "audit.jsonl");
    const audit = new ToolAuditStore(filePath);
    const base = {
      actionId: "action-1",
      conversationId: "one",
      toolCallId: "tool-1",
      category: "create_file" as const,
      scope: "secret/customer-list.txt",
      matchedPolicy: "ask" as const,
      timestamp: "2026-09-02T12:00:00.000Z",
    };

    audit.append({ ...base, decision: "ask", actor: "policy", outcome: "pending" });
    audit.append({ ...base, decision: "deny", actor: "user", outcome: "blocked" });
    await audit.flush();

    const contents = await readFile(filePath, "utf8");
    const records = contents
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(records.map(({ decision }) => decision)).toEqual(["ask", "deny"]);
    expect(records[0]).toMatchObject({ scope: "[REDACTED]", scopeHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(contents).not.toContain("customer-list");
  });

  it("rotates the audit log to .1 when maxFileBytes is exceeded", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "wisp-tool-audit-rotate-"));
    directories.push(directory);
    const filePath = path.join(directory, "nested", "audit.jsonl");
    // Each redacted record is ~340 bytes, so 750 bytes fits 2 records before rotating to `.1`.
    const audit = new ToolAuditStore(filePath, { maxFileBytes: 750 });
    const event = (index: number) => ({
      actionId: `action-${index}`,
      conversationId: "one",
      toolCallId: `tool-${index}`,
      category: "create_file" as const,
      scope: `secret/file-${index}.txt`,
      matchedPolicy: "allow" as const,
      decision: "allow" as const,
      actor: "policy" as const,
      outcome: "allowed" as const,
      timestamp: "2026-09-02T12:00:00.000Z",
    });

    for (let index = 1; index <= 4; index += 1) audit.append(event(index));
    await audit.flush();

    const rotated = (await readFile(`${filePath}.1`, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { actionId: string });
    const active = (await readFile(filePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { actionId: string });
    expect(rotated.map(({ actionId }) => actionId)).toEqual(["action-1", "action-2"]);
    expect(active.map(({ actionId }) => actionId)).toEqual(["action-3", "action-4"]);
  });
});
