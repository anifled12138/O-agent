FROM node:22-bookworm-slim AS build
WORKDIR /opt/o-agent
COPY package.json package-lock.json tsconfig*.json ./
COPY packages packages
COPY apps apps
RUN ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --ignore-scripts --no-audit --no-fund && npm run build \
 && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium bubblewrap fonts-noto-cjk ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && install -d -o node -g node -m 0700 /var/lib/o-agent /var/backups/o-agent
WORKDIR /opt/o-agent
COPY --from=build /opt/o-agent/node_modules node_modules
COPY --from=build /opt/o-agent/packages packages
COPY --from=build /opt/o-agent/apps/server apps/server
COPY --from=build /opt/o-agent/apps/web/dist apps/web/dist
COPY deploy/*.mjs deploy/
ENV HARNESS_RUNTIME_KIND=cloud HARNESS_HOST=0.0.0.0 HARNESS_PORT=8787 HARNESS_DATA_DIR=/var/lib/o-agent \
    HARNESS_BROWSER_PATH=/usr/bin/chromium HARNESS_BWRAP_EMPTY_PROC=1 NODE_ENV=production HOME=/tmp LANG=C.UTF-8
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --start-period=40s --timeout=8s --retries=3 CMD ["node","deploy/probe.mjs","health"]
CMD ["sh","-ec","node deploy/probe.mjs preflight && exec node apps/server/dist/index.js"]
