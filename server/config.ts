import os from "node:os";
import path from "node:path";

import { DEFAULT_WEBHOOK_RECEIVER } from "../backend/webhook-receiver.js";

export interface ServerConfig {
  dataDirectory: string;
  host: string;
  port: number;
  allowExternalBind: boolean;
  publicOrigin?: string;
  /** Serve the browser app, which phones install as a PWA; off by default. */
  web: boolean;
  /** The browser app's files; defaults to the `web/` folder of an installed server package. */
  webRoot?: string;
  keyFile?: string;
  agentMode: "pi" | "fake";
  /** Take webhook deliveries on a port of their own; off by default. The desktop app's Settings decide for its server. */
  webhooks: boolean;
  webhookHost: string;
  webhookPort: number;
  /**
   * Started by the desktop app: read the master key and a local pairing code
   * from the first stdin line, and stop when stdin closes.
   */
  bootstrapStdin: boolean;
}

const FLAGS: Record<string, keyof ServerConfig> = {
  "--data-dir": "dataDirectory",
  "--host": "host",
  "--port": "port",
  "--public-origin": "publicOrigin",
  "--web-root": "webRoot",
  "--key-file": "keyFile",
  "--agent-mode": "agentMode",
  "--webhook-host": "webhookHost",
  "--webhook-port": "webhookPort",
};

export function defaultDataDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.WISP_DATA_DIR?.trim() || path.join(os.homedir(), ".local/share/wisp"));
}

/** Reads command-line flags, falling back to `WISP_*` environment variables. */
export function parseServerConfig(args: readonly string[], env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const values = new Map<keyof ServerConfig, string>();
  let allowExternalBind = env.WISP_ALLOW_EXTERNAL_BIND === "1";
  let web = env.WISP_WEB === "1";
  let webhooks = env.WISP_WEBHOOKS === "1";
  let bootstrapStdin = false;
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]!;
    if (flag === "--allow-external-bind") {
      allowExternalBind = true;
      continue;
    }
    if (flag === "--web") {
      web = true;
      continue;
    }
    if (flag === "--webhooks") {
      webhooks = true;
      continue;
    }
    if (flag === "--bootstrap-stdin") {
      bootstrapStdin = true;
      continue;
    }
    const key = FLAGS[flag];
    const value = args[index + 1];
    if (!key || value === undefined || value.startsWith("--")) throw new Error(`Unknown or incomplete option ${flag}.`);
    values.set(key, value);
    index++;
  }
  const pick = (key: keyof ServerConfig, variable: string): string | undefined =>
    values.get(key) ?? (env[variable]?.trim() || undefined);
  const port = parsePort(pick("port", "WISP_PORT") ?? 8787);
  const agentMode = pick("agentMode", "WISP_AGENT_MODE") ?? "pi";
  if (agentMode !== "pi" && agentMode !== "fake") throw new Error("The agent mode must be pi or fake.");
  const keyFile = pick("keyFile", "WISP_MASTER_KEY_FILE");
  const publicOrigin = pick("publicOrigin", "WISP_PUBLIC_ORIGIN");
  const webRoot = pick("webRoot", "WISP_WEB_ROOT");
  return {
    dataDirectory: values.has("dataDirectory") ? path.resolve(values.get("dataDirectory")!) : defaultDataDirectory(env),
    host: pick("host", "WISP_HOST") ?? "127.0.0.1",
    port,
    allowExternalBind,
    web,
    ...(publicOrigin ? { publicOrigin } : {}),
    ...(webRoot ? { webRoot: path.resolve(webRoot) } : {}),
    ...(keyFile ? { keyFile: path.resolve(keyFile) } : {}),
    agentMode,
    webhooks,
    webhookHost: pick("webhookHost", "WISP_WEBHOOK_HOST") ?? DEFAULT_WEBHOOK_RECEIVER.host,
    webhookPort: parsePort(pick("webhookPort", "WISP_WEBHOOK_PORT") ?? DEFAULT_WEBHOOK_RECEIVER.port),
    bootstrapStdin,
  };
}

function parsePort(value: string | number): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("The port must be between 0 and 65535.");
  return port;
}
