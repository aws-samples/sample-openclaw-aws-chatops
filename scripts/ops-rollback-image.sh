#!/bin/bash
# ops-rollback-image.sh - Roll back to a previous container image in ECR
#
# Creates a new task definition revision pointing to the specified image tag,
# then forces a new ECS deployment.
#
# Usage: ./scripts/ops-rollback-image.sh <environment> [tag]
# Example: ./scripts/ops-rollback-image.sh dev-container abc1234
# Example: ./scripts/ops-rollback-image.sh dev-container   # lists images, prompts
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# shellcheck source=_lib.sh
source "${SCRIPT_DIR}/_lib.sh"

ENV="${1:?Usage: $0 <environment> [tag]}"
TAG="${2:-}"
STACK_NAME="${PROJECT}-${ENV}"

# Check jq
command -v jq > /dev/null || { echo "ERROR: jq is required. Install with: brew install jq"; exit 1; }

echo "[rollback] Resolving stack outputs for ${ENV}..."
CLUSTER=$(get_stack_output "$STACK_NAME" "ECSClusterName")
SERVICE=$(get_stack_output "$STACK_NAME" "ECSServiceName")
ECR_URI=$(get_stack_output "$STACK_NAME" "ECRRepositoryUri")

ECR_REPO="${PROJECT}-${ENV}-gateway"

# List recent images
echo "[rollback] Recent images in ${ECR_REPO}:"
echo ""
aws ecr describe-images \
  --repository-name "$ECR_REPO" \
  --region "$REGION" \
  --query "imageDetails | sort_by(@, &imagePushedAt) | [-5:].[imageTags[0], imagePushedAt, imageDigest]" \
  --output table 2>/dev/null || echo "  No images found"
echo ""

# Prompt for tag if not provided
if [ -z "$TAG" ]; then
  read -r -p "Enter image tag to roll back to: " TAG
  if [ -z "$TAG" ]; then
    echo "ERROR: No tag provided."
    exit 1
  fi
fi

# Verify image exists
echo "[rollback] Verifying image tag: ${TAG}..."
aws ecr describe-images \
  --repository-name "$ECR_REPO" \
  --image-ids imageTag="$TAG" \
  --region "$REGION" > /dev/null 2>&1 || {
  echo "ERROR: Image with tag '${TAG}' not found in ${ECR_REPO}."
  exit 1
}

# Get current task definition
echo "[rollback] Getting current task definition..."
TASK_DEF_ARN=$(aws ecs describe-services \
  --cluster "$CLUSTER" --services "$SERVICE" \
  --region "$REGION" --query "services[0].taskDefinition" --output text)

TASK_DEF_JSON=$(aws ecs describe-task-definition \
  --task-definition "$TASK_DEF_ARN" --region "$REGION" \
  --query "taskDefinition")

CURRENT_IMAGE=$(echo "$TASK_DEF_JSON" | jq -r '.containerDefinitions[0].image')
echo "[rollback] Current image: ${CURRENT_IMAGE}"
echo "[rollback] Target image:  ${ECR_URI}:${TAG}"

# Create new task definition with the rollback image
UPDATED=$(echo "$TASK_DEF_JSON" | jq --arg image "${ECR_URI}:${TAG}" '
  del(.taskDefinitionArn, .revision, .status, .requiresAttributes,
      .compatibilities, .registeredAt, .registeredBy) |
  .containerDefinitions[0].image = $image
')

NEW_ARN=$(echo "$UPDATED" | aws ecs register-task-definition \
  --cli-input-json file:///dev/stdin \
  --region "$REGION" --query "taskDefinition.taskDefinitionArn" --output text)

echo "[rollback] Registered new task definition: ${NEW_ARN}"

# Update service with new task definition
echo "[rollback] Updating service and forcing new deployment..."
aws ecs update-service \
  --cluster "$CLUSTER" \
  --service "$SERVICE" \
  --task-definition "$NEW_ARN" \
  --force-new-deployment \
  --region "$REGION" > /dev/null

echo "[rollback] Waiting for service to stabilize..."
aws ecs wait services-stable \
  --cluster "$CLUSTER" \
  --services "$SERVICE" \
  --region "$REGION"

echo "[rollback] Rolled back to image tag: ${TAG}"
