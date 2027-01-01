import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { ConversationStore } from "../backend/conversation-store.js";
import type { EncryptionService } from "../backend/encrypted-credential-store.js";
import { createBackendRuntime } from "../backend/runtime.js";
import { StructuredLogger } from "../backend/structured-logger.js";
import type { ConversationRecord, WispRecord } from "../backend/workspace-actions.js";
import type { ModelSelection } from "../shared/contracts.js";
import { DEFAULT_WISP_APPEARANCE } from "../shared/wisp-appearance.js";

const createdAt = "2026-09-01T00:00:00.000Z";
const own = { providerId: "anthropic", modelId: "claude-sonnet-5", thinkingLevel: "high" } as const;
const fallback = { providerId: "openrouter", modelId: "openai/gpt-oss-120b" };

function testEncryption(): EncryptionService {
  return {
    isAvailable: () => true,
    encrypt: (value: string) => Buffer.from(`enc:${Buffer.from(value, "utf8").toString("base64")}`, "utf8"),
    decrypt: (value: Buffer) => Buffer.from(value.toString("utf8").slice(4), "base64").toString("utf8"),
  };
}

/** An environment whose Wisp has a model of its own, as stored before **AI Model** set it. */
async function environmentWithOwnModel(): Promise<string> {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "wisp-own-model-"));
  const wisp: WispRecord = {
    wisp: { id: "one", name: "One", role: "", soul: "Helps.", appearance: DEFAULT_WISP_APPEARANCE },
    storageId: "one-storage",
    modelOverride: own,
    fallback,
    createdAt,
    updatedAt: createdAt,
  };
  const conversation: ConversationRecord = {
    chat: {
      id: "one",
      kind: "wisp",
      wispId: "one",
      notifyOnUpdatesEnabled: true,
      preview: "",
      lastActivityAt: createdAt,
    },
    storageId: "one-storage",
    sessions: { one: { sessionId: "one-session", piSessionId: null, piSessionFile: null } },
    createdAt,
    updatedAt: createdAt,
  };
  const store = ConversationStore.open(path.join(dataDirectory, "conversations.sqlite"));
  store.transaction(() =>
    store.replaceAll({ initialized: true, wisps: { one: wisp }, conversations: { one: conversation } }),
  );
  store.close();
  return dataDirectory;
}

/** Starts the backend, lets `change` use it, and returns the models it ends with. */
async function start(dataDirectory: string, change?: ModelSelection) {
  const runtime = await createBackendRuntime({
    dataDirectory,
    encryption: testEncryption(),
    logger: new StructuredLogger({ info: () => undefined, warn: () => undefined }),
    agentMode: "fake",
    appVersion: "0.32.0",
    allowModelNetwork: false,
    selectApprovalWindowId: () => 1,
    openExternal: async () => undefined,
    openPath: async () => undefined,
    selectFiles: async () => [],
    onAgentEvent: () => undefined,
    onConversationChanged: () => undefined,
    onMcpSettingsChanged: () => undefined,
    onScheduledMessagesChanged: () => undefined,
    onMessageQueueChanged: () => undefined,
    onJobsChanged: () => undefined,
  });
  try {
    await runtime.conversations.initialize();
    // AI Model shows a saved model only while its provider has a key.
    await runtime.models.saveVoiceKey(own.providerId, "fake-key");
    if (change) await runtime.models.save({ selection: change, apiKey: "fake-key" });
    const view = await runtime.models.getView();
    return { selection: view.selection, fallback: view.fallback.selection };
  } finally {
    await runtime.dispose();
  }
}

describe("a Wisp's own model", () => {
  it("moves to AI Model on start, once", async () => {
    const dataDirectory = await environmentWithOwnModel();
    expect(await start(dataDirectory)).toEqual({ selection: own, fallback });

    // A model chosen afterwards is not replaced by the old one on the next start.
    const chosen = { providerId: "openrouter", modelId: "openai/gpt-oss-120b" };
    expect((await start(dataDirectory, chosen)).selection).toEqual(chosen);
    expect((await start(dataDirectory)).selection).toEqual(chosen);
  });
});
