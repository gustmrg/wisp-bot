import { readdir, readFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import path from "node:path";

import { describe, expect, it } from "vitest";

const root = path.join(__dirname, "..");

async function sources(directory: string): Promise<string[]> {
  const entries = await readdir(path.join(root, directory), { recursive: true });
  return entries.filter((file) => file.endsWith(".ts")).map((file) => path.join(directory, file));
}

async function importsOf(directories: string[]): Promise<Array<[string, string]>> {
  const found: Array<[string, string]> = [];
  for (const file of (await Promise.all(directories.map(sources))).flat()) {
    const source = await readFile(path.join(root, file), "utf8");
    for (const [, specifier] of source.matchAll(/\bfrom\s+["']([^"']+)["']/g)) found.push([file, specifier ?? ""]);
  }
  return found;
}

/** The local files `entry` loads at startup, and the packages they load: static value imports, followed through. */
async function startupGraph(entry: string): Promise<Set<string>> {
  const seen = new Set<string>();
  const pending = [entry];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    const source = await readFile(path.join(root, file), "utf8");
    for (const [, typeOnly, specifier] of source.matchAll(
      /^(?:import|export)\s+(type\s+)?[^;]*?\bfrom\s+["']([^"']+)["']/gm,
    )) {
      if (typeOnly || !specifier) continue;
      if (!specifier.startsWith(".")) {
        seen.add(specifier);
        continue;
      }
      pending.push(path.join(path.dirname(file), specifier.replace(/\.js$/, ".ts")));
    }
  }
  return seen;
}

describe("backend and server boundary", () => {
  it("never imports Electron or desktop code", async () => {
    const imports = await importsOf(["backend", "client", "server", "shared"]);
    expect(imports.length).toBeGreaterThan(0);
    const offenders = imports.filter(([, specifier]) =>
      /^electron(-updater)?$|\/electron\/|^\.\.\/src\//.test(specifier),
    );
    expect(offenders).toEqual([]);
  });

  it("keeps the memory module free of the rest of Wisp", async () => {
    const imports = await importsOf(["backend/memory"]);
    expect(imports.length).toBeGreaterThan(0);
    const offenders = imports.filter(([, specifier]) => !specifier.startsWith("./") && !specifier.startsWith("node:"));
    expect(offenders).toEqual([]);
  });

  it("only uses packages the server package installs", async () => {
    const manifest = JSON.parse(await readFile(path.join(root, "server/package.json"), "utf8"));
    const serverDependencies = Object.keys(manifest.dependencies as object);
    const external = (await importsOf(["backend", "client", "server", "shared"])).filter(
      ([, specifier]) => !specifier.startsWith(".") && !specifier.startsWith("node:"),
    );
    const missing = external.filter(([, specifier]) => {
      const name = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0]!;
      return !serverDependencies.includes(name) && !builtinModules.includes(name);
    });
    expect(missing).toEqual([]);
  });

  it("keeps the backend runtime out of the desktop main process", async () => {
    // The backend runs in a child process; loading it here only slows the app's start.
    const graph = [...(await startupGraph("electron/main.ts"))];
    expect(graph).toContain(path.join("electron", "create-backend.ts"));
    expect(
      graph.filter((file) => file === path.join("backend", "runtime.ts") || file.includes("handlers/register-runtime")),
    ).toEqual([]);
  });

  it("loads the MCP server SDK with the first Claude Code turn, not at server start", async () => {
    const graph = [...(await startupGraph("server/main.ts"))];
    expect(graph).toContain(path.join("backend", "runtime.ts"));
    expect(graph.filter((entry) => entry.startsWith("@modelcontextprotocol/sdk"))).toEqual([]);
  });
});
