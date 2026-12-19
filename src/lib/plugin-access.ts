import {
  PLUGIN_CATALOG,
  WEB_CAPABILITIES,
  isWebProvider,
  pluginCatalogEntry,
  type PluginAccess,
  type PluginGrant,
  type PluginId,
  type PluginSummary,
  type SaveWispPluginAccessRequest,
  type WebCapability,
  type WispPluginAccessView,
  type WispWebProviders,
} from "../../shared/plugins";
import type { McpPresetId } from "../../shared/mcp-presets";
import type { WispAppearance } from "../../shared/wisp-appearance";

/** A Wisp that can receive plugin access from Settings. */
export interface WispOption {
  id: string;
  name: string;
  /** How the Wisp is drawn, for lists that show its picture. */
  appearance?: WispAppearance;
  color?: string;
}

/** Where the Access tab sends the user to connect or fix a service. */
/** A plugin in Settings → Plugins: a bundled plugin or one that runs over an MCP connection. */
export type SettingsPluginId = PluginId | McpPresetId;

export type IntegrationSettingsTarget =
  | { section: "plugins"; pluginId?: SettingsPluginId }
  | { section: "mcp" }
  | { section: "storage"; conversationId: string }
  | { section: "jobs" }
  | { section: "automations" }
  | { section: "usage" }
  | { section: "profile" }
  | { section: "voice" }
  | { section: "general" };

export function isPluginAvailable(plugin: PluginSummary | undefined): boolean {
  // A sign-in plugin whose access expired cannot be granted until it signs in again.
  return Boolean(plugin?.configured && plugin.enabled && !plugin.needsSignIn);
}

/**
 * Builds a save request in which a web provider is granted `read` only while one of
 * the Wisp's capabilities uses it, so access never outlives the provider choice.
 */
export function buildAccessRequest(
  view: Pick<WispPluginAccessView, "conversationId" | "revision">,
  grants: ReadonlyArray<PluginGrant>,
  webProviders: WispWebProviders,
): SaveWispPluginAccessRequest {
  const used = new Set<string | null>(Object.values(webProviders));
  return {
    conversationId: view.conversationId,
    revision: view.revision,
    grants: PLUGIN_CATALOG.map(({ id }): PluginGrant => {
      if (isWebProvider(id)) return { pluginId: id, access: used.has(id) ? "read" : "none" };
      const grant = grants.find((entry) => entry.pluginId === id);
      // What the Wisp may do without asking travels with the grant, so saving another choice keeps it.
      return {
        pluginId: id,
        access: grant?.access ?? "none",
        ...(grant?.alwaysAllowAll ? { alwaysAllowAll: true } : {}),
        ...(grant?.alwaysAllowedTools ? { alwaysAllowedTools: grant.alwaysAllowedTools } : {}),
      };
    }),
    webProviders,
  };
}

/** Per-plugin choice in Settings: an access level, or the capabilities a web provider serves. */
export function pluginChoice(view: WispPluginAccessView, pluginId: PluginId): string {
  if (!isWebProvider(pluginId)) return view.grants.find((grant) => grant.pluginId === pluginId)?.access ?? "none";
  const capabilities = WEB_CAPABILITIES.filter(({ id }) => view.webProviders[id] === pluginId).map(({ id }) => id);
  return capabilities.length ? capabilities.join("+") : "none";
}

export function pluginChoiceOptions(pluginId: PluginId): Array<{ value: string; label: string }> {
  const plugin = pluginCatalogEntry(pluginId);
  if (!isWebProvider(pluginId))
    return [
      { value: "none", label: "No access" },
      { value: "read", label: "Read only" },
      ...(plugin.supportsWrite ? [{ value: "write", label: "Read and write" }] : []),
    ];
  const capabilities = WEB_CAPABILITIES.filter(({ id }) => plugin.capabilities.includes(id));
  return [
    { value: "none", label: "No access" },
    ...(capabilities.length > 1
      ? [{ value: capabilities.map(({ id }) => id).join("+"), label: "Search and reading" }]
      : []),
    ...capabilities.map(({ id, shortName }) => ({
      value: id,
      label: capabilities.length > 1 ? `${shortName} only` : shortName,
    })),
  ];
}

/** Applies a Settings choice for one plugin to a Wisp's access. */
export function applyPluginChoice(
  view: WispPluginAccessView,
  pluginId: PluginId,
  choice: string,
): SaveWispPluginAccessRequest {
  if (!isWebProvider(pluginId))
    return buildAccessRequest(
      view,
      view.grants.map((grant) => (grant.pluginId === pluginId ? { ...grant, access: choice as PluginAccess } : grant)),
      view.webProviders,
    );
  const selected = new Set(choice === "none" ? [] : (choice.split("+") as WebCapability[]));
  const webProviders = { ...view.webProviders };
  for (const { id } of WEB_CAPABILITIES) {
    if (selected.has(id)) webProviders[id] = pluginId;
    else if (webProviders[id] === pluginId) webProviders[id] = null;
  }
  return buildAccessRequest(view, view.grants, webProviders);
}

/** Providers a Settings choice would replace, such as "Brave Search for search". */
export function replacedProviders(
  view: WispPluginAccessView,
  pluginId: PluginId,
  choice: string,
  plugins: ReadonlyArray<PluginSummary>,
): string[] {
  if (!isWebProvider(pluginId) || choice === "none") return [];
  return WEB_CAPABILITIES.filter(({ id }) => {
    const current = view.webProviders[id];
    return choice.split("+").includes(id) && current && current !== pluginId;
  }).map(
    ({ id, shortName }) =>
      `${plugins.find((plugin) => plugin.id === view.webProviders[id])?.name ?? "another provider"} for ${shortName.toLowerCase()}`,
  );
}
