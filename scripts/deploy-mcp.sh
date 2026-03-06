#!/bin/bash
# deploy-mcp.sh - MCP server lifecycle management via ECS Fargate
#
# Builds MCP server Docker images, pushes to ECR, updates MCPORTER_SERVERS
# in SSM, and manages ECS service deployments. MCP servers run as separate
# ECS Fargate services discovered via Cloud Map.
#
# Usage:
#   ./scripts/deploy-mcp.sh <env> build <name>        Build + push one MCP image
#   ./scripts/deploy-mcp.sh <env> build-all            Build all, deploy, restart gateway
#   ./scripts/deploy-mcp.sh <env> restart              Force new deployment of MCP services
#   ./scripts/deploy-mcp.sh <env> list                 List MCP services
#
# Examples:
#   ./scripts/deploy-mcp.sh dev-ecs build knowledge
#   ./scripts/deploy-mcp.sh dev-ecs build-all
#   ./scripts/deploy-mcp.sh dev-ecs restart
#   ./scripts/deploy-mcp.sh dev-ecs list
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

# shellcheck source=_lib.sh
source "${SCRIPT_DIR}/_lib.sh"

# shellcheck source=_codebuild.sh
source "${SCRIPT_DIR}/_codebuild.sh"

# ── Argument parsing ─────────────────────────────────────────────────────────
ENV="${1:?Usage: $0 <env> build|build-all|restart|list [name]}"
ACTION="${2:?Usage: $0 <env> build|build-all|restart|list [name]}"
NAME="${3:-}"

STACK_NAME="${PROJECT}-${ENV}"
SSM_SERVERS="/${PROJECT}/${ENV}/mcporter-servers"

# ── Pre-flight ───────────────────────────────────────────────────────────────
echo "[mcp] Pre-flight checks..."
aws sts get-caller-identity > /dev/null || { echo "ERROR: No AWS credentials"; exit 1; }
command -v jq > /dev/null || { echo "ERROR: jq is required. Install with: brew install jq"; exit 1; }

ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

# Get ECS cluster from stack outputs
ECS_CLUSTER=$(get_stack_output "$STACK_NAME" "ECSClusterName" 2>/dev/null || echo "")

# ── Helper: build and push one MCP image ─────────────────────────────────────
build_and_push_mcp() {
  local name="$1"
  local source_dir="${REPO_DIR}/mcp-${name}"
  local ecr_repo="${PROJECT}-${ENV}-mcp-${name}"

  [ -d "$source_dir" ] || { echo "ERROR: Source directory ${source_dir} not found"; return 1; }

  GIT_SHA=$(cd "$REPO_DIR" && git rev-parse --short HEAD)
  IMAGE_TAG="${GIT_SHA}"

  echo "[mcp] Building MCP image via CodeBuild: ${name}"
  codebuild_build_and_push "$source_dir" "$ecr_repo" "$IMAGE_TAG"
  echo "[mcp] Image pushed: ${ecr_repo}:${IMAGE_TAG}"
}

# ── Helper: update MCPORTER_SERVERS SSM with Cloud Map URLs ──────────────────
update_mcporter_servers_ssm() {
  echo "[mcp] Updating MCPORTER_SERVERS in SSM with Cloud Map service URLs..."
  local servers=""

  # Check which MCP services exist in the stack
  local knowledge_svc=$(get_stack_output "$STACK_NAME" "MCPKnowledgeServiceName" 2>/dev/null || echo "")
  local ops_svc=$(get_stack_output "$STACK_NAME" "MCPOpsServiceName" 2>/dev/null || echo "")
  local graphmem_svc=$(get_stack_output "$STACK_NAME" "MCPGraphMemServiceName" 2>/dev/null || echo "")

  if [ -n "$knowledge_svc" ]; then
    servers="knowledge=http://knowledge.${PROJECT}.local:8001/mcp"
  fi
  if [ -n "$ops_svc" ]; then
    servers="${servers:+${servers};}ops=http://ops.${PROJECT}.local:8002/mcp"
  fi
  if [ -n "$graphmem_svc" ]; then
    servers="${servers:+${servers};}graphmem=http://graphmem.${PROJECT}.local:8003/mcp"
  fi

  if [ -z "$servers" ]; then
    echo "[mcp] No MCP services found in stack outputs."
    return 0
  fi

  aws ssm put-parameter \
    --name "$SSM_SERVERS" \
    --value "$servers" \
    --type String \
    --overwrite \
    --region "$REGION"

  echo "[mcp] SSM updated: ${SSM_SERVERS} = ${servers}"
}

# ── Helper: update task definition with correct image tag and deploy ──────────
# Registers a new task definition revision with the actual ECR image tag,
# then updates the ECS service to use it. Handles both fresh deploys (count 0)
# and running services.
update_and_deploy_service() {
  local service_name="$1"
  local image_tag="$2"

  if [ -z "$ECS_CLUSTER" ] || [ -z "$service_name" ]; then
    echo "[mcp] WARN: Cannot deploy — cluster or service name missing."
    return 0
  fi

  # Get current task definition ARN from the service
  local task_def_arn
  task_def_arn=$(aws ecs describe-services \
    --cluster "$ECS_CLUSTER" --services "$service_name" \
    --region "$REGION" --query "services[0].taskDefinition" --output text 2>/dev/null || echo "")

  if [ -z "$task_def_arn" ] || [ "$task_def_arn" = "None" ]; then
    echo "[mcp] WARN: No task definition found for ${service_name}."
    return 1
  fi

  # Get current image, replace tag
  local container_image
  container_image=$(aws ecs describe-task-definition \
    --task-definition "$task_def_arn" --region "$REGION" \
    --query "taskDefinition.containerDefinitions[0].image" --output text)
  local new_image="${container_image%:*}:${image_tag}"

  echo "[mcp] Registering task definition with image: ${new_image}"

  # Register new revision with correct image tag
  local new_task_def_arn
  local tmpfile
  tmpfile=$(mktemp)
  aws ecs describe-task-definition \
    --task-definition "$task_def_arn" --region "$REGION" \
    --query "taskDefinition" | \
  jq --arg img "$new_image" '
    del(.taskDefinitionArn, .revision, .status, .requiresAttributes, .compatibilities, .registeredAt, .registeredBy) |
    .containerDefinitions[0].image = $img
  ' > "$tmpfile"
  new_task_def_arn=$(aws ecs register-task-definition --region "$REGION" \
    --cli-input-json "file://${tmpfile}" \
    --query "taskDefinition.taskDefinitionArn" --output text)
  rm -f "$tmpfile"

  echo "[mcp] New revision: ${new_task_def_arn}"

  # Update service with the new task definition
  local running_count
  running_count=$(aws ecs describe-services \
    --cluster "$ECS_CLUSTER" --services "$service_name" \
    --region "$REGION" --query "services[0].runningCount" --output text 2>/dev/null || echo "0")

  if [ "$running_count" -gt 0 ] 2>/dev/null; then
    echo "[mcp] Updating service: ${service_name}..."
    aws ecs update-service \
      --cluster "$ECS_CLUSTER" \
      --service "$service_name" \
      --task-definition "$new_task_def_arn" \
      --force-new-deployment \
      --region "$REGION" > /dev/null
  else
    echo "[mcp] Starting service: ${service_name} (desired=1)..."
    aws ecs update-service \
      --cluster "$ECS_CLUSTER" \
      --service "$service_name" \
      --task-definition "$new_task_def_arn" \
      --desired-count 1 \
      --force-new-deployment \
      --region "$REGION" > /dev/null
  fi
}

# ── Helper: wait for service stable ──────────────────────────────────────────
wait_for_service() {
  local service_name="$1"
  echo "[mcp] Waiting for ${service_name} to stabilize..."
  aws ecs wait services-stable \
    --cluster "$ECS_CLUSTER" --services "$service_name" --region "$REGION"
  echo "[mcp] Service ${service_name} is stable."
}

# ── Sub-command: build ───────────────────────────────────────────────────────
if [ "$ACTION" = "build" ]; then
  [ -n "$NAME" ] || { echo "ERROR: Server name required. Usage: $0 <env> build <name>"; exit 1; }
  build_and_push_mcp "$NAME"

  # Restart the specific MCP service
  # Special case: graphmem uses MCPGraphMemServiceName (not MCPGraphmemServiceName)
  if [ "$NAME" = "graphmem" ]; then
    local_svc_name=$(get_stack_output "$STACK_NAME" "MCPGraphMemServiceName" 2>/dev/null || echo "")
  else
    CAPITALIZED_NAME="$(echo "$NAME" | awk '{print toupper(substr($0,1,1)) tolower(substr($0,2))}')"
    local_svc_name=$(get_stack_output "$STACK_NAME" "MCP${CAPITALIZED_NAME}ServiceName" 2>/dev/null || echo "")
  fi
  if [ -n "$local_svc_name" ] && [ -n "$ECS_CLUSTER" ]; then
    update_and_deploy_service "$local_svc_name" "$GIT_SHA"
    wait_for_service "$local_svc_name"
  fi

  echo "[mcp] Build complete for '${NAME}'."

# ── Sub-command: build-all ───────────────────────────────────────────────────
elif [ "$ACTION" = "build-all" ]; then
  echo "[mcp] Building all MCP server images..."

  # Auto-detect graphmem from stack
  GRAPHMEM_ENABLED=$(get_stack_output "$STACK_NAME" "GraphMemEnabled" 2>/dev/null || echo "false")

  # Build knowledge and ops
  for name in knowledge ops; do
    if [ -d "${REPO_DIR}/mcp-${name}" ]; then
      build_and_push_mcp "$name" || {
        echo "WARN: Failed to build ${name}. Continuing..."
      }
    else
      echo "WARN: mcp-${name}/ directory not found. Skipping."
    fi
  done

  # Build graphmem if enabled in the stack
  if [ "$GRAPHMEM_ENABLED" = "true" ]; then
    echo "[mcp] GraphMem enabled — building mcp-graphmem..."
    if [ -d "${REPO_DIR}/mcp-graphmem" ]; then
      build_and_push_mcp "graphmem" || echo "WARN: Failed to build graphmem. Continuing..."
    else
      echo "WARN: mcp-graphmem/ directory not found. Skipping."
    fi
  else
    echo "[mcp] GraphMem not enabled in stack — skipping mcp-graphmem build"
  fi

  # Deploy MCP services first (Architect recommendation: MCP first, then gateway)
  echo "[mcp] Deploying MCP services..."
  KNOWLEDGE_SVC=$(get_stack_output "$STACK_NAME" "MCPKnowledgeServiceName" 2>/dev/null || echo "")
  OPS_SVC=$(get_stack_output "$STACK_NAME" "MCPOpsServiceName" 2>/dev/null || echo "")
  GRAPHMEM_SVC=$(get_stack_output "$STACK_NAME" "MCPGraphMemServiceName" 2>/dev/null || echo "")

  GIT_SHA=$(cd "$REPO_DIR" && git rev-parse --short HEAD)

  # Register new task definitions with correct image tag and deploy
  if [ -n "$KNOWLEDGE_SVC" ] && [ -n "$ECS_CLUSTER" ]; then
    update_and_deploy_service "$KNOWLEDGE_SVC" "$GIT_SHA"
  fi
  if [ -n "$OPS_SVC" ] && [ -n "$ECS_CLUSTER" ]; then
    update_and_deploy_service "$OPS_SVC" "$GIT_SHA"
  fi
  if [ -n "$GRAPHMEM_SVC" ] && [ -n "$ECS_CLUSTER" ]; then
    update_and_deploy_service "$GRAPHMEM_SVC" "$GIT_SHA"
  fi

  # Wait for MCP services to stabilize
  if [ -n "$KNOWLEDGE_SVC" ] && [ -n "$ECS_CLUSTER" ]; then
    wait_for_service "$KNOWLEDGE_SVC"
  fi
  if [ -n "$OPS_SVC" ] && [ -n "$ECS_CLUSTER" ]; then
    wait_for_service "$OPS_SVC"
  fi
  if [ -n "$GRAPHMEM_SVC" ] && [ -n "$ECS_CLUSTER" ]; then
    wait_for_service "$GRAPHMEM_SVC"
  fi

  # Update MCPORTER_SERVERS in SSM with Cloud Map DNS names
  update_mcporter_servers_ssm

  # Restart gateway so it picks up updated MCPORTER_SERVERS (skip on first deploy)
  GATEWAY_SVC=$(get_stack_output "$STACK_NAME" "ECSServiceName" 2>/dev/null || echo "")
  if [ -n "$GATEWAY_SVC" ] && [ -n "$ECS_CLUSTER" ]; then
    GATEWAY_RUNNING=$(aws ecs describe-services --cluster "$ECS_CLUSTER" --services "$GATEWAY_SVC" \
      --query "services[0].runningCount" --output text --region "$REGION" 2>/dev/null || echo "0")
    if [ "$GATEWAY_RUNNING" != "0" ] && [ "$GATEWAY_RUNNING" != "None" ]; then
      echo "[mcp] Restarting gateway to pick up new MCP server URLs..."
      restart_ecs_service "$GATEWAY_SVC"
      wait_for_service "$GATEWAY_SVC"
    else
      echo "[mcp] Gateway has no running tasks (first deploy). Skipping restart — run deploy-openclaw.sh next."
    fi
  fi

  echo "[mcp] All MCP services deployed and gateway restarted."

# ── Sub-command: restart ─────────────────────────────────────────────────────
elif [ "$ACTION" = "restart" ]; then
  echo "[mcp] Restarting all MCP services..."

  KNOWLEDGE_SVC=$(get_stack_output "$STACK_NAME" "MCPKnowledgeServiceName" 2>/dev/null || echo "")
  OPS_SVC=$(get_stack_output "$STACK_NAME" "MCPOpsServiceName" 2>/dev/null || echo "")
  GRAPHMEM_SVC=$(get_stack_output "$STACK_NAME" "MCPGraphMemServiceName" 2>/dev/null || echo "")

  if [ -n "$KNOWLEDGE_SVC" ]; then
    restart_ecs_service "$KNOWLEDGE_SVC"
  fi
  if [ -n "$OPS_SVC" ]; then
    restart_ecs_service "$OPS_SVC"
  fi
  if [ -n "$GRAPHMEM_SVC" ]; then
    restart_ecs_service "$GRAPHMEM_SVC"
  fi

  # Wait for stability
  if [ -n "$KNOWLEDGE_SVC" ] && [ -n "$ECS_CLUSTER" ]; then
    wait_for_service "$KNOWLEDGE_SVC"
  fi
  if [ -n "$OPS_SVC" ] && [ -n "$ECS_CLUSTER" ]; then
    wait_for_service "$OPS_SVC"
  fi
  if [ -n "$GRAPHMEM_SVC" ] && [ -n "$ECS_CLUSTER" ]; then
    wait_for_service "$GRAPHMEM_SVC"
  fi

  echo "[mcp] All MCP services restarted."

# ── Sub-command: list ────────────────────────────────────────────────────────
elif [ "$ACTION" = "list" ]; then
  CURRENT_SERVERS=$(aws ssm get-parameter \
    --name "$SSM_SERVERS" \
    --query "Parameter.Value" \
    --output text --region "$REGION" 2>/dev/null || echo "")

  echo ""
  echo "MCP services for ${ENV}:"
  echo "------------------------------------------------------"

  # Show ECS service status
  for name in knowledge ops graphmem; do
    if [ "$name" = "graphmem" ]; then
      SVC_NAME=$(get_stack_output "$STACK_NAME" "MCPGraphMemServiceName" 2>/dev/null || echo "")
    else
      CAP_NAME="$(echo "$name" | awk '{print toupper(substr($0,1,1)) tolower(substr($0,2))}')"
      SVC_NAME=$(get_stack_output "$STACK_NAME" "MCP${CAP_NAME}ServiceName" 2>/dev/null || echo "")
    fi
    if [ -n "$SVC_NAME" ] && [ -n "$ECS_CLUSTER" ]; then
      STATUS=$(aws ecs describe-services \
        --cluster "$ECS_CLUSTER" --services "$SVC_NAME" \
        --region "$REGION" --query "services[0].{running:runningCount,desired:desiredCount,status:status}" \
        --output text 2>/dev/null || echo "unknown")
      printf "  %-15s %-30s %s\n" "$name" "$SVC_NAME" "$STATUS"
    fi
  done

  echo "------------------------------------------------------"
  if [ -n "$CURRENT_SERVERS" ] && [ "$CURRENT_SERVERS" != "None" ] && [ "$CURRENT_SERVERS" != "none" ]; then
    echo "MCPORTER_SERVERS (SSM): ${CURRENT_SERVERS}"
  else
    echo "MCPORTER_SERVERS (SSM): not set"
  fi
  echo ""

else
  echo "ERROR: Unknown action '${ACTION}'"
  echo "Usage: $0 <env> build|build-all|restart|list [name]"
  exit 1
fi
