#!/bin/bash
# ops-status.sh - Show full health picture of an OpenClaw environment
#
# Displays: ECS service status, running tasks, ALB target health,
# CloudWatch alarms, recent ECS events, and recent errors.
#
# Usage: ./scripts/ops-status.sh <environment>
# Example: ./scripts/ops-status.sh dev-container
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# shellcheck source=_lib.sh
source "${SCRIPT_DIR}/_lib.sh"

ENV="${1:?Usage: $0 <environment>}"
STACK_NAME="${PROJECT}-${ENV}"

echo "=== OpenClaw Status: ${ENV} ==="
echo ""

# ── Resolve stack outputs ────────────────────────────────────────────────────
CLUSTER=$(get_stack_output "$STACK_NAME" "ECSClusterName" 2>/dev/null || echo "")
SERVICE=$(get_stack_output "$STACK_NAME" "ECSServiceName" 2>/dev/null || echo "")

if [ -z "$CLUSTER" ] || [ -z "$SERVICE" ]; then
  echo "ERROR: Could not resolve ECS cluster/service from stack ${STACK_NAME}"
  echo "Is the stack deployed?"
  exit 0
fi

# ── 1. ECS Service Status ───────────────────────────────────────────────────
echo "── ECS Service ──────────────────────────────────────────"
SERVICE_JSON=$(aws ecs describe-services \
  --cluster "$CLUSTER" --services "$SERVICE" \
  --region "$REGION" 2>/dev/null || echo "{}")

if echo "$SERVICE_JSON" | jq -e '.services[0]' > /dev/null 2>&1; then
  echo "$SERVICE_JSON" | jq -r '.services[0] | "  Status:        \(.status)\n  Desired:       \(.desiredCount)\n  Running:       \(.runningCount)\n  Pending:       \(.pendingCount)"'
  echo ""
  echo "  Deployments:"
  echo "$SERVICE_JSON" | jq -r '.services[0].deployments[] | "    \(.status)  desired=\(.desiredCount) running=\(.runningCount) pending=\(.pendingCount)  \(.taskDefinition | split("/")[-1])"'
else
  echo "  N/A"
fi
echo ""

# ── 2. Running Tasks ────────────────────────────────────────────────────────
echo "── Running Tasks ────────────────────────────────────────"
TASK_ARNS=$(aws ecs list-tasks \
  --cluster "$CLUSTER" --service-name "$SERVICE" \
  --desired-status RUNNING \
  --region "$REGION" --query "taskArns" --output json 2>/dev/null || echo "[]")

if [ "$TASK_ARNS" != "[]" ] && [ -n "$TASK_ARNS" ]; then
  TASKS_JSON=$(aws ecs describe-tasks \
    --cluster "$CLUSTER" \
    --tasks $(echo "$TASK_ARNS" | jq -r '.[]') \
    --region "$REGION" 2>/dev/null || echo "{}")

  echo "$TASKS_JSON" | jq -r '.tasks[] | "  Task:    \(.taskArn | split("/")[-1])\n  Status:  \(.lastStatus)\n  Health:  \(.healthStatus // "N/A")\n  Started: \(.startedAt // "N/A")\n  CPU:     \(.cpu // "N/A")  Memory: \(.memory // "N/A")\n"' 2>/dev/null || echo "  N/A"
else
  echo "  No running tasks"
fi
echo ""

# ── 3. ALB Target Health ────────────────────────────────────────────────────
echo "── ALB Target Health ────────────────────────────────────"
VPC_ID=$(aws ecs describe-services \
  --cluster "$CLUSTER" --services "$SERVICE" \
  --region "$REGION" \
  --query "services[0].networkConfiguration.awsvpcConfiguration.subnets[0]" --output text 2>/dev/null || echo "")

TG_ARN=$(aws elbv2 describe-target-groups \
  --names "${PROJECT}-${ENV}-tg" \
  --region "$REGION" --query "TargetGroups[0].TargetGroupArn" --output text 2>/dev/null || echo "")

if [ -n "$TG_ARN" ] && [ "$TG_ARN" != "None" ]; then
  aws elbv2 describe-target-health \
    --target-group-arn "$TG_ARN" \
    --region "$REGION" \
    --query "TargetHealthDescriptions[].{IP:Target.Id,Port:Target.Port,State:TargetHealth.State,Reason:TargetHealth.Reason}" \
    --output table 2>/dev/null || echo "  N/A"
else
  echo "  N/A (target group not found)"
fi
echo ""

# ── 4. CloudWatch Alarms ────────────────────────────────────────────────────
echo "── CloudWatch Alarms ──────────────────────────────────────"
aws cloudwatch describe-alarms \
  --alarm-name-prefix "${PROJECT}-${ENV}-" \
  --region "$REGION" \
  --query "MetricAlarms[].{Name:AlarmName,State:StateValue,Updated:StateUpdatedTimestamp}" \
  --output table 2>/dev/null || echo "  N/A"
echo ""

# ── 5. Recent ECS Events (last 5) ───────────────────────────────────────────
echo "── Recent ECS Events ──────────────────────────────────────"
if echo "$SERVICE_JSON" | jq -e '.services[0].events' > /dev/null 2>&1; then
  echo "$SERVICE_JSON" | jq -r '.services[0].events[:5][] | "  [\(.createdAt)] \(.message)"' 2>/dev/null || echo "  N/A"
else
  echo "  N/A"
fi
echo ""

# ── 6. Recent Errors (last hour) ────────────────────────────────────────────
echo "── Recent Errors (last hour) ──────────────────────────────"
LOG_GROUP="/openclaw/${ENV}/engine"
# macOS-compatible epoch calculation (no date -d)
START_TIME=$(( $(date +%s) - 3600 ))000

aws logs filter-log-events \
  --log-group-name "$LOG_GROUP" \
  --filter-pattern "ERROR" \
  --start-time "$START_TIME" \
  --limit 5 \
  --region "$REGION" \
  --query "events[].{Time:timestamp,Message:message}" \
  --output table 2>/dev/null || echo "  No errors in the last hour (or log group does not exist)"

echo ""
echo "=== End of Status ==="
