# syntax=docker/dockerfile:1.7
# ---------- Stage 1: build (install + bundle) ----------
FROM node:22-bookworm-slim AS build
WORKDIR /repo

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable \
    && corepack prepare pnpm@9.15.0 --activate

COPY . .
RUN pnpm install --frozen-lockfile --ignore-scripts
RUN pnpm build

# ---------- Stage 2: runtime (single bundled entrypoint) ----------
FROM node:22-bookworm-slim AS runtime
WORKDIR /app

# Runtime system deps (tini for signal handling; python3 for the mail IMAP adapter; no Postgres client required)
RUN apt-get update && apt-get install -y --no-install-recommends \
    tini ca-certificates python3 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 1001 butler \
    && useradd --system --uid 1001 --gid butler --no-create-home butler \
    && mkdir -p /app/data && chown butler:butler /app/data

ARG BUTLER_VERSION=dev
ENV NODE_ENV=production \
    BUTLER_V5_DB=pglite \
    BUTLER_V5_PGLITE_DATA_DIR=/app/data/pglite \
    BUTLER_V5_MEMORY_PATH=/app/data/memory/memory.json \
    BUTLER_V5_ATTACHMENTS_DIR=/app/data/attachments \
    BUTLER_V5_ILINK_SYNC_BUF_PATH=/app/data/ilink/ilink-sync.json \
    BUTLER_VERSION=${BUTLER_VERSION} \
    HOST=0.0.0.0

# 构建产物已包含 workspace 源码、第三方依赖与 PGlite WASM 资源。
COPY --from=build --chown=butler:butler /repo/cli/dist /app/cli/dist
COPY --from=build --chown=butler:butler /repo/config /app/config

USER butler

# PGlite 数据默认落在可写卷；Docker Compose 会挂载 butler-data。
VOLUME ["/app/data"]

# Readiness probe: db check + version + uptime.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT||3000) + '/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

EXPOSE 3000

# tini for proper signal handling (SIGTERM → app shutdown)
ENTRYPOINT ["/usr/bin/tini", "--"]

CMD ["node", "cli/dist/index.js", "start"]
