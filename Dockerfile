# syntax=docker/dockerfile:1

# ---- builder -----------------------------------------------------------------
FROM node:22-bookworm-slim AS builder
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /app

# Install with the full lockfile first (layer cache), then build every workspace.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/curio-mcp/package.json packages/curio-mcp/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/export-worker/package.json apps/export-worker/
COPY apps/inspection-worker/package.json apps/inspection-worker/
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm build

# Pruned production deployments: the server (plus workspace deps and the SPA) and the
# sandboxed export worker, which runs as a separate `network_mode: none` container.
RUN pnpm --filter @curio/server --prod deploy /out && cp -r apps/web/dist /out/web-dist
RUN pnpm --filter @curio/export-worker --prod deploy /out-worker
# Opt-in offline inspection worker: queue-only, no-network deployment (separate container).
RUN pnpm --filter @curio/inspection-worker --prod deploy /out-inspection-worker

# ---- runtime -----------------------------------------------------------------
FROM node:22-bookworm-slim AS runtime
# No database is baked in: set DATABASE_URL (Postgres) or SQLITE_PATH (SQLite) per
# deployment. docker-compose.dev.yml, scripts/docker-smoke.sh and README.md set
# SQLITE_PATH explicitly, so a baked-in default would collide with DATABASE_URL.
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    WEB_DIST_PATH=/app/web-dist \
    VENDOR_DIR=/app/vendor \
    EXPORT_WORKER_ENTRY=/app/export-worker/dist/index.js \
    INSPECTION_WORKER_ENTRY=/app/inspection-worker/dist/index.js \
    CHROMIUM_PATH=/usr/bin/chromium \
    INSPECT_CHROMIUM_PATH=/usr/bin/chromium \
    EXPORT_QUEUE_DIR=/data/export-queue \
    INSPECTION_QUEUE_DIR=/data/inspection-queue \
    HOME=/tmp \
    XDG_CONFIG_HOME=/tmp \
    XDG_CACHE_HOME=/tmp
WORKDIR /app

# dumb-init for correct signal handling on PID 1; Chromium + fonts power PDF exports.
RUN apt-get update \
 && apt-get install -y --no-install-recommends dumb-init chromium chromium-sandbox fonts-liberation fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/*

COPY --from=builder --chown=1000:1000 /out/ ./
COPY --from=builder --chown=1000:1000 /out-worker/ /app/export-worker/
COPY --from=builder --chown=1000:1000 /out-inspection-worker/ /app/inspection-worker/
COPY --chown=1000:1000 docker/healthcheck.mjs ./docker/healthcheck.mjs
# The server resolves the SPA and shared package from the deployed layout.
RUN mkdir -p /data/inspection-queue && chown 1000:1000 /data /data/inspection-queue

USER 1000:1000
EXPOSE 3000
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "/app/docker/healthcheck.mjs"]

ENTRYPOINT ["/usr/bin/dumb-init", "--"]
CMD ["node", "dist/index.js"]
