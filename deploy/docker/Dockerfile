# Build from the repository root:
#   docker build -f deploy/docker/Dockerfile -t wisp-server .
# Add --build-arg WISP_BROWSER=1 to give Wisps a browser (see docs/browser.md).
ARG WISP_BROWSER=0

# Keep in step with .node-version.
FROM node:22.23.4-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
# Only the TypeScript toolchain is needed here; skip Electron's binary download.
RUN npm ci --ignore-scripts
COPY . .
RUN npm run package:server

# Keep in step with .node-version.
FROM node:22.23.4-bookworm-slim AS runtime-base
ENV NODE_ENV=production \
    WISP_DATA_DIR=/data \
    WISP_HOST=0.0.0.0 \
    WISP_ALLOW_EXTERNAL_BIND=1 \
    WISP_PORT=8787

FROM runtime-base AS runtime-0

FROM runtime-base AS runtime-1
# Chromium, the fonts pages draw with (Latin, CJK, emoji), and Playwright to drive it.
# Keep in step with PLAYWRIGHT_VERSION in backend/browser-driver.ts.
ARG PLAYWRIGHT_VERSION=1.65.1
ENV WISP_PLAYWRIGHT_PATH=/opt/wisp-browser/node_modules/playwright-core
RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-core fonts-noto-cjk \
      fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --prefix /opt/wisp-browser --omit=dev "playwright-core@${PLAYWRIGHT_VERSION}" \
    && npm cache clean --force

FROM runtime-${WISP_BROWSER}
WORKDIR /opt/wisp
COPY --from=build /src/release/server ./
# Claude Code Wisps run the person's own `claude`; the SDK's bundled binaries are never used.
RUN npm install --omit=dev && npm cache clean --force \
    && rm -rf node_modules/@anthropic-ai/claude-agent-sdk-* \
    && chmod 755 server/cli.js && ln -s /opt/wisp/server/cli.js /usr/local/bin/wispctl \
    && mkdir -m 700 /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s \
  CMD node -e "fetch('http://127.0.0.1:8787/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "server/main.js"]
