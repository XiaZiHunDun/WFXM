#!/usr/bin/env bash
# 镜像冒烟：启动容器、等待 /health、检查 PGlite 数据目录，重启后再次检查。
# 用法：bash scripts/cutover/smoke-docker-image.sh <image>
set -euo pipefail

IMAGE="${1:?usage: smoke-docker-image.sh <image>}"
PORT="${SMOKE_PORT:-3030}"
NAME="${SMOKE_CONTAINER:-butler-image-smoke}"
VOLUME="${SMOKE_VOLUME:-butler-image-smoke-data}"
API="http://127.0.0.1:${PORT}"

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker volume rm -f "$VOLUME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

wait_health() {
  for _ in $(seq 1 60); do
    if curl -fsS "$API/health" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  echo "FAIL: /health timeout for $IMAGE"
  docker logs "$NAME" 2>&1 | tail -n 80 || true
  exit 1
}

echo "docker-image-smoke: starting $IMAGE"
docker volume create "$VOLUME" >/dev/null
docker run -d --name "$NAME" \
  --read-only \
  --tmpfs /tmp \
  --tmpfs /app/.cache \
  -p "127.0.0.1:${PORT}:3000" \
  -e BUTLER_V5_MCP_ENABLED=0 \
  -e BUTLER_V5_RUN_NOTIFY_ENABLED=0 \
  -v "${VOLUME}:/app/data" \
  "$IMAGE" >/dev/null

wait_health
if ! docker exec "$NAME" sh -c 'test -n "$(ls -A /app/data/pglite)"'; then
  echo "FAIL: PGlite data directory is empty"
  docker logs "$NAME" 2>&1 | tail -n 80 || true
  exit 1
fi
echo "docker-image-smoke: first start ok"

docker restart "$NAME" >/dev/null
wait_health
echo "docker-image-smoke: PASS ($IMAGE)"
