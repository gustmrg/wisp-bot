import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { createRequire } from "node:module";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { contentSecurityPolicy } from "./electron/security-policy.js";

interface PackageMetadata {
  readonly name: string;
  readonly version: string;
}

const packageMetadata = createRequire(import.meta.url)("./package.json") as PackageMetadata;

export default defineConfig(({ command }) => ({
  base: "./",
  define: {
    __APP_PACKAGE_NAME__: JSON.stringify(packageMetadata.name),
    __APP_VERSION__: JSON.stringify(packageMetadata.version),
  },
  plugins: [
    {
      name: "wisp-content-security-policy",
      transformIndexHtml(html) {
        return html.replace("__WISP_CSP__", contentSecurityPolicy(command === "serve"));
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
              name: "vendor-icons",
              test: /[\\/]node_modules[\\/]lucide-react[\\/]/,
              priority: 20,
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
    port: 5173,
    strictPort: true,
  },
}));
