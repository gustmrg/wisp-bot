import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

import { webContentSecurityPolicy } from "./server/web-assets.js";

interface PackageMetadata {
  readonly name: string;
  readonly version: string;
}

const packageMetadata = createRequire(import.meta.url)("./package.json") as PackageMetadata;
const repository = fileURLToPath(new URL(".", import.meta.url));

/**
 * The browser app: the same renderer as the desktop app, with `window.wisp`
 * talking to the Wisp server that serves it. The server serves `dist-web`.
 */
export default defineConfig(({ command }) => ({
  root: fileURLToPath(new URL("./web", import.meta.url)),
  base: "/",
  define: {
    __APP_PACKAGE_NAME__: JSON.stringify(packageMetadata.name),
    __APP_VERSION__: JSON.stringify(packageMetadata.version),
  },
  plugins: [
    {
      name: "mingcute-license",
      apply: "build",
      async generateBundle() {
        const fileName = "mingcute-license.txt";
        this.emitFile({ type: "asset", fileName, source: await readFile(path.join(repository, "public", fileName)) });
      },
    },
    {
      name: "wisp-web-content-security-policy",
      transformIndexHtml(html) {
        // Vite's development server injects inline scripts; the built app needs none.
        const policy = webContentSecurityPolicy();
        return html.replace(
          "__WISP_CSP__",
          command === "serve" ? policy.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'") : policy,
        );
      },
    },
    {
      name: "wisp-web-service-worker",
      apply: "build",
      async writeBundle(options, bundle) {
        // The service worker installs this build's files up front, so a cold
        // open with a slow or missing network has every file the app needs.
        const assets = Object.keys(bundle)
          .filter((fileName) => fileName.startsWith("assets/"))
          .sort()
          .map((fileName) => `/${fileName}`);
        const hash = createHash("sha256");
        for (const fileName of Object.keys(bundle).sort()) {
          const output = bundle[fileName]!;
          hash.update(fileName).update(output.type === "chunk" ? output.code : output.source);
        }
        const file = path.join(options.dir!, "sw.js");
        const source = await readFile(file, "utf8");
        /** A worker-only update also needs its own cache until installation succeeds. */
        hash.update(source);
        const built = source
          .replace('const VERSION = "dev";', `const VERSION = ${JSON.stringify(hash.digest("hex").slice(0, 12))};`)
          .replace("const ASSETS = [];", `const ASSETS = ${JSON.stringify(assets)};`);
        if (!built.includes('const ASSETS = ["'))
          throw new Error("sw.js no longer has the placeholders the build fills in.");
        await writeFile(file, built);
      },
    },
    {
      name: "wisp-web-preload-app",
      apply: "build",
      transformIndexHtml: {
        order: "post",
        handler(_html, { bundle, chunk }) {
          // The entry loads the app with `import()`, so it can say so if the app fails to load. Without
          // these hints the browser finds the app's files only after the entry has run: one more round trip.
          if (!bundle || !chunk) return [];
          const app = chunk.dynamicImports
            .map((fileName) => bundle[fileName])
            .find((output) => output?.type === "chunk" && output.facadeModuleId?.endsWith("/src/main.tsx"));
          if (app?.type !== "chunk") throw new Error("The web entry no longer imports src/main.tsx.");
          const scripts = new Set<string>();
          const styles = new Set<string>();
          const visit = (fileName: string): void => {
            const output = bundle[fileName];
            if (output?.type !== "chunk" || scripts.has(fileName)) return;
            scripts.add(fileName);
            for (const css of output.viteMetadata?.importedCss ?? []) styles.add(css);
            for (const imported of output.imports) visit(imported);
          };
          visit(app.fileName);
          // The entry and its own imports are already in the page.
          for (const loaded of [chunk.fileName, ...chunk.imports]) scripts.delete(loaded);
          return [
            // Fetched early but applied only when the app starts, so the splash still shows at once.
            ...[...styles].map((href) => ({
              tag: "link",
              attrs: { rel: "preload", as: "style", href: `/${href}` },
              injectTo: "head" as const,
            })),
            ...[...scripts].map((href) => ({
              tag: "link",
              attrs: { rel: "modulepreload", crossorigin: true, href: `/${href}` },
              injectTo: "head" as const,
            })),
          ];
        },
      },
    },
    react(),
    tailwindcss(),
  ],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  build: {
    outDir: fileURLToPath(new URL("./dist-web", import.meta.url)),
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "vendor-react",
              test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
              priority: 40,
            },
            {
              name: "vendor-markdown",
              test: /[\\/]node_modules[\\/](?:react-markdown|remark-|rehype-|unified|mdast-|micromark|hast-|unist-|vfile|property-information|comma-separated-tokens|space-separated-tokens|decode-named-character-reference|character-entities|bail|trough|is-plain-obj|devlop|ccount|escape-string-regexp|markdown-table|longest-streak|trim-lines|zwitch|html-url-attributes|estree-util-)/,
              priority: 30,
            },
            {
              name: "vendor-ui",
              test: /[\\/]node_modules[\\/](?:@base-ui|@floating-ui|clsx|tailwind-merge|class-variance-authority)[\\/]/,
              priority: 10,
            },
          ],
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5174,
    strictPort: true,
    fs: { allow: [repository] },
  },
}));
