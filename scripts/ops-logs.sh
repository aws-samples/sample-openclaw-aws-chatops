#!/bin/bash
# ops-logs.sh - Tail CloudWatch Logs for the OpenClaw engine
#
# Usage: ./scripts/ops-logs.sh <environment> [--follow] [--since <duration>]
# Example: ./scripts/ops-logs.sh dev-container
# Example: ./scripts/ops-logs.sh dev-container --follow
# Example: ./scripts/ops-logs.sh dev-container --since 1h
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# shellcheck source=_lib.sh
source "${SCRIPT_DIR}/_lib.sh"

ENV="${1:?Usage: $0 <environment> [--follow] [--since <duration>]}"
shift

FOLLOW=false
SINCE="30m"

while [ $# -gt 0 ]; do
  case "$1" in
    --follow) FOLLOW=true; shift ;;
    --since)
      SINCE="${2:?--since requires a value (e.g., 5m, 1h, 2d)}"
      shift 2
      ;;
    *) echo "Unknown flag: $1"; exit 1 ;;
  esac
done

LOG_GROUP="/openclaw/${ENV}/engine"

if [ "$FOLLOW" = true ]; then
  echo "[logs] Tailing ${LOG_GROUP} (live, Ctrl+C to stop)..."
  aws logs tail "$LOG_GROUP" --follow --region "$REGION"
else
  echo "[logs] Last ${SINCE} of ${LOG_GROUP}..."
  aws logs tail "$LOG_GROUP" --since "$SINCE" --region "$REGION"
fi
