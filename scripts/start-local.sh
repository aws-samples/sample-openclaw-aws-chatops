#!/bin/bash
set -euo pipefail

# ─── Phase 0: Local PoC — Build, Start, and Print Access Details ─────────────
# Usage: ./scripts/start.sh [--rebuild]
#   --rebuild    Force rebuild images (no cache)

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
COMPOSE_FILE="${PROJECT_DIR}/docker-compose.test.yml"

cd "${PROJECT_DIR}"

# ─── Parse flags ─────────────────────────────────────────────────────────────
REBUILD=false
CLEAN=false
for arg in "$@"; do
  case "$arg" in
    --rebuild) REBUILD=true ;;
    --clean) CLEAN=true ;;
  esac
done

# ─── Clean if requested ─────────────────────────────────────────────────────
if [ "$CLEAN" = true ]; then
  echo "[start] Cleaning up (removing containers + volumes)..."
  docker compose -f "${COMPOSE_FILE}" down -v 2>/dev/null || true
fi

# ─── Build ───────────────────────────────────────────────────────────────────
if [ "$REBUILD" = true ]; then
  echo "[start] Building images (no cache)..."
  docker compose -f "${COMPOSE_FILE}" build --no-cache
else
  echo "[start] Building images..."
  docker compose -f "${COMPOSE_FILE}" build
fi

# ─── Start ───────────────────────────────────────────────────────────────────
echo "[start] Starting containers..."
docker compose -f "${COMPOSE_FILE}" up -d

# ─── Wait for healthy ────────────────────────────────────────────────────────
echo "[start] Waiting for containers to be healthy (up to 90s)..."
for i in $(seq 1 18); do
  RUNNING=$(docker compose -f "${COMPOSE_FILE}" ps --status running -q 2>/dev/null | wc -l | tr -d ' ')
  HEALTHY=$(docker compose -f "${COMPOSE_FILE}" ps 2>/dev/null | grep -c "(healthy)" || true)

  if [ "$HEALTHY" -ge 2 ]; then
    break
  fi

  if [ "$i" -eq 18 ]; then
    echo "[start] ERROR: Containers did not become healthy in 90 seconds."
    docker compose -f "${COMPOSE_FILE}" ps
    docker compose -f "${COMPOSE_FILE}" logs openclaw --tail=20
    exit 1
  fi

  sleep 5
done

# ─── Retrieve token ──────────────────────────────────────────────────────────
TOKEN=$(docker compose -f "${COMPOSE_FILE}" exec -T openclaw \
  node -e "const c = JSON.parse(require('fs').readFileSync('/home/openclaw/.openclaw/openclaw.json','utf8')); console.log(c.gateway.auth.token)" 2>/dev/null)

MODEL=$(docker compose -f "${COMPOSE_FILE}" exec -T openclaw \
  node -e "const c = JSON.parse(require('fs').readFileSync('/home/openclaw/.openclaw/openclaw.json','utf8')); console.log(c.agents?.defaults?.model?.primary || 'unknown')" 2>/dev/null)

# ─── Print access details ────────────────────────────────────────────────────
echo ""
echo "╔══════════════════════════════════════════════════════════════╗"
echo "║  OpenClaw Local PoC — Ready                                 ║"
echo "╠══════════════════════════════════════════════════════════════╣"
echo "║                                                              ║"
echo "║  Dashboard:  http://localhost:18789                          ║"
echo "║  Token:      ${TOKEN}  ║"
echo "║  Model:      ${MODEL}  ║"
echo "║                                                              ║"
echo "║  Test MCP:   http://localhost:8000/health                    ║"
echo "║                                                              ║"
echo "╚══════════════════════════════════════════════════════════════╝"
echo ""
echo "Paste the token into the dashboard when prompted."
echo ""
