import type { SequencedConversationAgentEvent } from "./contracts.js";
import type { ConversationDelta, WispsView } from "./conversations.js";
import type { McpSettingsView } from "./mcp.js";
import type { PluginSettingsView } from "./plugins.js";
import type { MessageQueueView } from "./message-queue.js";
import type { JobsView } from "./jobs.js";
import type { TriggersView } from "./triggers.js";
import type { ScheduledMessagesView } from "./scheduled-messages.js";

/**
 * The HTTP protocol a persistent Wisp server speaks. Operations reuse the
 * desktop `WispApi` names and payloads: `POST /api/v1/rpc/<operation>` takes
 * the same request the IPC channel takes and answers its `BackendResult`.
 * Push channels arrive on one server-sent event stream.
 */
// Version 2 stores Wisps apart from conversations: conversation state carries
// `wisps`, and Wisps are created, changed, and deleted with their own operations.
// Version 3 has a single Wisp: operations to create or delete Wisps, conversations,
// and circles, and to give a Wisp its own model, are gone.
export const REMOTE_PROTOCOL_VERSION = 3;
export const REMOTE_API_PREFIX = "/api/v1";

/** Returned to paired devices only. */
export interface ServerDescriptor {
  /** Clients refuse a server whose protocol differs from their own `REMOTE_PROTOCOL_VERSION`. */
  protocolVersion: number;
  /** Stable for the lifetime of the data directory; clients pin it after pairing. */
  serverId: string;
  /** Changes on every start; event cursors from another boot require a resync. */
  bootId: string;
  version: string;
  /** The `WispApi` operations this server answers. */
  operations: string[];
}

/** Lightweight operational state returned by `GET /api/v1/summary` to paired devices. */
export interface ServerSummary {
  serverId: string;
  bootId: string;
  version: string;
  startedAt: string;
  uptimeSeconds: number;
  workingWisps: number;
  pendingApprovals: number;
  unreadConversations: number;
  activeEventStreams: number;
}

/**
 * `POST /api/v1/workspace-files?conversationId=<id>&name=<file name>` sends
 * one file into a Wisp's workspace inbox. The body is the file's raw bytes
 * with a `Content-Length`; the answer is a `BackendResult<WorkspaceAttachment>`.
 */
export const WORKSPACE_UPLOAD_PATH = "/workspace-files";

export interface PairRequest {
  code: string;
  deviceName: string;
}

/** A browser's view of its session: the tokens themselves stay in HttpOnly cookies. */
export interface WebSession {
  deviceId: string;
  serverId: string;
  accessExpiresAt: string;
}

export interface RefreshRequest {
  refreshToken: string;
}

export interface DeviceCredentials {
  deviceId: string;
  serverId: string;
  /** Sent as `Authorization: Bearer`; short-lived. */
  accessToken: string;
  accessExpiresAt: string;
  /** Exchanged once for new credentials; rotates on every use. */
  refreshToken: string;
}

/**
 * Something the server needs a screen for, asked of the desktop app running
 * on the same computer: a server only sends these to a local device. The
 * `oauth*` requests relay an OAuth redirect through the desktop app that
 * started a sign-in, wherever it runs:
 *
 * - `oauthListen` opens a loopback listener there; it answers `[listenerId, port]`.
 * - `oauthRedirect` opens the browser at `url` and answers `[query]`, the
 *   redirect's query string, once a redirect with `state` arrives.
 * - `oauthClose` stops the listener; a pending `oauthRedirect` fails.
 */
export type HostRequest =
  | { id: string; kind: "openPath"; path: string }
  | { id: string; kind: "openExternal"; url: string }
  | { id: string; kind: "selectFiles" }
  | { id: string; kind: "selectDirectory" }
  | { id: string; kind: "oauthListen" }
  | { id: string; kind: "oauthRedirect"; listenerId: string; url: string; state: string }
  | { id: string; kind: "oauthClose"; listenerId: string };

/** Requests a desktop app answers for a server on another computer too. */
export const REMOTE_HOST_REQUESTS: ReadonlySet<HostRequest["kind"]> = new Set([
  "oauthListen",
  "oauthRedirect",
  "oauthClose",
]);

/** The answer to a host request: `selectFiles` returns absolute paths, `oauth*` the values above; the others nothing. */
export type HostResponse = { ok: true; value?: ReadonlyArray<string> } | { ok: false; message: string };

export interface RemoteEventPayloads {
  agentEvent: SequencedConversationAgentEvent;
  conversationChanged: ConversationDelta;
  wispsChanged: WispsView;
  mcpSettingsChanged: McpSettingsView;
  pluginSettingsChanged: PluginSettingsView;
  scheduledMessagesChanged: ScheduledMessagesView;
  messageQueueChanged: MessageQueueView;
  jobsChanged: JobsView;
  triggersChanged: TriggersView;
  whatsappChannelChanged: import("./whatsapp.js").WhatsAppChannelView;
  /** Sent only to the device that asked for the operation; never replayed. */
  hostRequest: HostRequest;
  /** The client's cursor is unknown (another boot, or older than the buffer): reload state. */
  resync: Record<string, never>;
}
export type RemoteEventType = keyof RemoteEventPayloads;

/** Transport failures that are not operation results. */
export type RemoteTransportErrorCode =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "invalid_request"
  | "payload_too_large"
  | "rate_limited"
  | "unavailable"
  | "internal_error";
