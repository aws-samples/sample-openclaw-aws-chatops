#!/bin/bash
# ops-scale.sh - Scale ECS service to 0 (stop) or N (start/scale out)
#
# Count 0 = stop (no running tasks, no compute cost except EFS/ALB)
# Count 1 = normal operation
# Count 2+ = scale out (max 4 per ScalableTarget)
#
# Usage: ./scripts/ops-scale.sh <environment> <count>
# Example: ./scripts/ops-scale.sh dev-container 0    # stop
# Example: ./scripts/ops-scale.sh dev-container 1    # start
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# shellcheck source=_lib.sh
source "${SCRIPT_DIR}/_lib.sh"

ENV="${1:?Usage: $0 <environment> <count>}"
COUNT="${2:?Usage: $0 <environment> <count>}"

# Validate count is a non-negative integer
if ! [[ "$COUNT" =~ ^[0-9]+$ ]]; then
  echo "ERROR: Count must be a non-negative integer, got: ${COUNT}"
  exit 1
fi

if [ "$COUNT" -gt 4 ]; then
  echo "WARN: Count ${COUNT} exceeds max capacity (4). Auto-scaling may override."
fi

STACK_NAME="${PROJECT}-${ENV}"

echo "[scale] Resolving stack outputs for ${ENV}..."
CLUSTER=$(get_stack_output "$STACK_NAME" "ECSClusterName")
SERVICE=$(get_stack_output "$STACK_NAME" "ECSServiceName")

# Get current count for messaging
CURRENT=$(aws ecs describe-services \
  --cluster "$CLUSTER" --services "$SERVICE" \
  --region "$REGION" --query "services[0].desiredCount" --output text 2>/dev/null || echo "?")

echo "[scale] Current desired count: ${CURRENT}"
echo "[scale] Scaling to: ${COUNT}"

aws ecs update-service \
  --cluster "$CLUSTER" \
  --service "$SERVICE" \
  --desired-count "$COUNT" \
  --region "$REGION" > /dev/null

echo "[scale] Service scaled to ${COUNT}."

if [ "$COUNT" -eq 0 ]; then
  echo "[scale] Service stopped. EFS data and ALB are preserved."
elif [ "$CURRENT" = "0" ] && [ "$COUNT" -gt 0 ]; then
  echo "[scale] Service starting. Use ops-status.sh to monitor."
fi
