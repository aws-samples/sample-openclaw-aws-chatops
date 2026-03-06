#!/bin/bash
# ops-shell.sh - Open an interactive shell into the running OpenClaw container
#
# Uses ECS Exec (enableExecuteCommand is already set on the Fargate service).
# Requires the session-manager-plugin installed locally.
#
# Usage: ./scripts/ops-shell.sh <environment>
# Example: ./scripts/ops-shell.sh dev-container
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# shellcheck source=_lib.sh
source "${SCRIPT_DIR}/_lib.sh"

ENV="${1:?Usage: $0 <environment>}"
STACK_NAME="${PROJECT}-${ENV}"

# Check for session-manager-plugin
if ! command -v session-manager-plugin > /dev/null 2>&1; then
  echo "ERROR: session-manager-plugin is required for ECS Exec."
  echo ""
  echo "Install on macOS:"
  echo "  brew install --cask session-manager-plugin"
  echo ""
  echo "Install on Linux:"
  echo "  https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html"
  exit 1
fi

echo "[shell] Resolving stack outputs for ${ENV}..."
CLUSTER=$(get_stack_output "$STACK_NAME" "ECSClusterName")
SERVICE=$(get_stack_output "$STACK_NAME" "ECSServiceName")

echo "[shell] Looking for a running task..."
TASK_ARN=$(aws ecs list-tasks \
  --cluster "$CLUSTER" \
  --service-name "$SERVICE" \
  --desired-status RUNNING \
  --region "$REGION" \
  --query "taskArns[0]" --output text 2>/dev/null || echo "None")

if [ -z "$TASK_ARN" ] || [ "$TASK_ARN" = "None" ]; then
  echo "ERROR: No running tasks found for service ${SERVICE}."
  echo "Start the service first: ./scripts/ops-scale.sh ${ENV} 1"
  exit 1
fi

TASK_ID=$(echo "$TASK_ARN" | awk -F/ '{print $NF}')
echo "[shell] Connecting to task ${TASK_ID}..."

aws ecs execute-command \
  --cluster "$CLUSTER" \
  --task "$TASK_ID" \
  --container openclaw \
  --interactive \
  --command /bin/sh \
  --region "$REGION"
