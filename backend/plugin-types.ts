import type { ToolDefinition } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { PluginToolMetadata } from "../shared/plugin-tools/types.js";
import type { PluginTriggerMetadata } from "../shared/plugin-triggers/types.js";
import type { PluginId } from "../shared/plugins.js";
import type { PluginOAuthConfig } from "./plugin-oauth.js";
import type { AgentScope } from "./integration-tool-source.js";

/** A bundled plugin tool; its name, labels and category come from the shared plugin tool metadata. */
export interface PluginToolSpec extends PluginToolMetadata {
  description: string;
  parameters: ToolDefinition["parameters"];
  access: "read" | "write";
  summarize: (params: unknown) => string;
  /**
   * `credential` is the API key, or the access token of a plugin that signs in.
   * `endpoint` is the instance address of a plugin that connects to one.
   */
  execute: (credential: string, params: unknown, signal?: AbortSignal, endpoint?: string) => Promise<string>;
}

export interface PluginTriggerEvent {
  /** Stable deduplication key within the trigger, e.g. `linear:<issueId>:<updatedAt>`. */
  dedupeKey: string;
  /** Short human-readable title shown in run history and event headers. */
  title: string;
  /** When the external event occurred (ISO 8601), when available. */
  occurredAt?: string;
  /** Structured event fields delivered to the Wisp as untrusted external data. */
  payload: Record<string, unknown>;
}

export interface PluginPollContext {
  credential: string;
  endpoint?: string;
  config: unknown;
  /** Opaque state saved by the previous poll (e.g. watermark, ETag, seen IDs). */
  cursor?: string;
  /**
   * True on the initial baseline poll: read current state to build `cursor`,
   * and return `events: []` so existing history does not flood the Wisp.
   */
  isBootstrap: boolean;
  signal: AbortSignal;
}

export interface PluginPollResult {
  events: ReadonlyArray<PluginTriggerEvent>;
  cursor?: string;
  notModified?: boolean;
}

/** A bundled plugin deterministic polling trigger. */
export interface PluginTriggerSpec extends PluginTriggerMetadata {
  /** JSON Schema for the trigger's `config` object, shown to Wisps. */
  parameters: ToolDefinition["parameters"];
  /** Parses and normalizes raw config; throws `WispBackendError("invalid_request", ...)` when invalid. */
  parseConfig: (raw: unknown) => Record<string, unknown>;
  /** Secret-free human summary of validated config for approval cards and settings. */
  summarizeConfig: (config: unknown) => string;
  poll: (ctx: PluginPollContext) => Promise<PluginPollResult>;
}

export interface AvailablePluginTrigger extends PluginTriggerMetadata {
  pluginName: string;
  parameters: ToolDefinition["parameters"];
}

export interface PluginAdapter {
  id: PluginId;
  tools: ReadonlyArray<PluginToolSpec>;
  /** Optional deterministic polling triggers offered by this plugin. */
  triggers?: ReadonlyArray<PluginTriggerSpec>;
  testConnection: (credential: string, signal?: AbortSignal, endpoint?: string) => Promise<string>;
  /** Present for plugins that sign in through the browser with the user's OAuth client. */
  oauth?: PluginOAuthConfig;
}

export interface PluginToolSource {
  getTools(scope: AgentScope): ToolDefinition[];
  getActiveToolNames(wispId: string): Promise<string[]>;
}
