#!/bin/bash
# ops-restart.sh - Force a new ECS deployment (rolling restart)
#
# Does NOT change the task definition -- just forces a new deployment of
# the current one. Old task drains while new task starts.
#
# Usage: ./scripts/ops-restart.sh <environment> [--wait]
# Example: ./scripts/ops-restart.sh dev-container --wait
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# shellcheck source=_lib.sh
source "${SCRIPT_DIR}/_lib.sh"

ENV="${1:?Usage: $0 <environment> [--wait]}"
WAIT=false
shift
for arg in "$@"; do
  case "$arg" in
    --wait) WAIT=true ;;
    *) echo "Unknown flag: $arg"; exit 1 ;;
  esac
done

STACK_NAME="${PROJECT}-${ENV}"

echo "[restart] Resolving stack outputs for ${ENV}..."
CLUSTER=$(get_stack_output "$STACK_NAME" "ECSClusterName")
SERVICE=$(get_stack_output "$STACK_NAME" "ECSServiceName")

echo "[restart] Forcing new deployment..."
aws ecs update-service \
  --cluster "$CLUSTER" \
  --service "$SERVICE" \
  --force-new-deployment \
  --region "$REGION" > /dev/null

echo "[restart] Deployment started. New task will launch and old task will drain."

if [ "$WAIT" = true ]; then
  echo "[restart] Waiting for service to stabilize..."
  aws ecs wait services-stable \
    --cluster "$CLUSTER" \
    --services "$SERVICE" \
    --region "$REGION"
  echo "[restart] Service is stable."
fi

# Print summary
SVCINFO=$(aws ecs describe-services \
  --cluster "$CLUSTER" --services "$SERVICE" \
  --region "$REGION" --query "services[0]" 2>/dev/null || echo "{}")

RUNNING=$(echo "$SVCINFO" | jq -r '.runningCount // "?"')
DESIRED=$(echo "$SVCINFO" | jq -r '.desiredCount // "?"')
echo "[restart] Running: ${RUNNING}/${DESIRED}"
