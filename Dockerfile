# syntax=docker/dockerfile:1

# Layer order is the build's speed: dependencies change rarely and are cached, so an ordinary
# source change only re-runs `pnpm build` and copies its output over the cached packages.

# ---- manifests ---------------------------------------------------------------
FROM node:22-bookworm-slim AS manifests
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/curio-mcp/package.json packages/curio-mcp/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/export-worker/package.json apps/export-worker/
COPY apps/inspection-worker/package.json apps/inspection-worker/

# ---- production dependencies --------------------------------------------------
# Built from the manifests alone, so no source change can invalidate it: the server, the sandboxed
# export worker and the opt-in inspection worker (separate `network_mode: none` containers).
FROM manifests AS prod-deps
RUN pnpm --filter @curio/server --prod deploy /out \
 && pnpm --filter @curio/export-worker --prod deploy /out/export-worker \
 && pnpm --filter @curio/inspection-worker --prod deploy /out/inspection-worker

# ---- builder -----------------------------------------------------------------
FROM manifests AS builder
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build
# Compiled output only, laid out exactly as it lands in /app. Each app has its own copy of the
# shared package, whose real directory inside pnpm's store is resolved instead of assumed.
RUN --mount=type=bind,from=prod-deps,source=/out,target=/prod set -eu; \
    mkdir -p /overlay/export-worker /overlay/inspection-worker; \
    cp -r apps/server/dist apps/server/vendor /overlay/; \
    cp -r apps/web/dist /overlay/web-dist; \
    cp -r apps/export-worker/dist /overlay/export-worker/; \
    cp -r apps/inspection-worker/dist /overlay/inspection-worker/; \
    for app in "" /export-worker /inspection-worker; do \
      shared="$(readlink -e "/prod$app/node_modules/@curio/shared")"; \
      mkdir -p "/overlay${shared#/prod}"; \
      cp -r packages/shared/dist "/overlay${shared#/prod}/"; \
    done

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

COPY --from=prod-deps --chown=1000:1000 /out/ ./
COPY --from=builder --chown=1000:1000 /overlay/ ./
COPY --chown=1000:1000 docker/healthcheck.mjs ./docker/healthcheck.mjs
# The server resolves the SPA and shared package from the deployed layout.
RUN mkdir -p /data/export-queue /data/inspection-queue && chown 1000:1000 /data /data/export-queue /data/inspection-queue

USER 1000:1000
EXPOSE 3000
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "/app/docker/healthcheck.mjs"]

ENTRYPOINT ["/usr/bin/dumb-init", "--"]
CMD ["node", "dist/index.js"]
