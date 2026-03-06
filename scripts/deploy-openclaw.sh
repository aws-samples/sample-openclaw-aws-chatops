#!/bin/bash
# deploy-openclaw.sh - Deploy OpenClaw to ECS Fargate
#
# Builds the container image, pushes to ECR, generates a gateway token
# if needed, forces a new ECS deployment, creates a Cognito user, and
# prints access details.
#
# Dynamic values (OPENCLAW_GATEWAY_TOKEN, MCPORTER_SERVERS) are resolved
# from SSM at task launch via the Secrets block in the CFN task definition.
# This script does NOT modify the task definition -- it only updates SSM
# parameters and forces a new deployment so ECS picks up current values.
#
# MCP servers run as separate ECS services discovered via Cloud Map.
# MCPORTER_SERVERS contains Cloud Map DNS names (e.g.,
# knowledge=http://knowledge.openclaw.local:8001/mcp).
#
# Prerequisite: Run deploy-mcp.sh first to deploy MCP server images.
# Without MCP services running, mcporter will have no servers to route to.
#
# Usage: ./scripts/deploy-openclaw.sh <environment>
# Example: ./scripts/deploy-openclaw.sh dev-ecs
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# shellcheck source=_lib.sh
source "${SCRIPT_DIR}/_lib.sh"

# ── Step 1: Pre-flight checks ───────────────────────────────────────────────
ENV="${1:?Usage: $0 <environment>}"
STACK_NAME="${PROJECT}-${ENV}"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

echo "[deploy] Pre-flight checks..."
echo "[deploy] Environment: ${ENV}"
echo "[deploy] Stack: ${STACK_NAME}"
echo "[deploy] Account: ${ACCOUNT_ID}"

# Check AWS credentials
aws sts get-caller-identity > /dev/null || { echo "ERROR: No AWS credentials"; exit 1; }

# Check jq
command -v jq > /dev/null || { echo "ERROR: jq is required. Install with: brew install jq"; exit 1; }

# Check Node.js
command -v node > /dev/null || { echo "ERROR: Node.js is required. Install with: brew install node@22"; exit 1; }

# Verify stack exists
aws cloudformation describe-stacks --stack-name "$STACK_NAME" --region "$REGION" > /dev/null 2>&1 || {
  echo "ERROR: Stack $STACK_NAME does not exist. Run deploy-infra.sh first."
  exit 1
}

echo "[deploy] Pre-flight checks passed."

# ── Step 2: Get stack outputs ────────────────────────────────────────────────
echo "[deploy] Reading stack outputs..."

ECR_URI=$(get_stack_output "$STACK_NAME" "ECRRepositoryUri")
ECS_CLUSTER=$(get_stack_output "$STACK_NAME" "ECSClusterName")
ECS_SERVICE=$(get_stack_output "$STACK_NAME" "ECSServiceName")
CLOUDFRONT_DOMAIN=$(get_stack_output "$STACK_NAME" "CloudFrontDomain")
COGNITO_POOL_ID=$(get_stack_output "$STACK_NAME" "UserPoolId")
COGNITO_CLIENT_ID=$(get_stack_output "$STACK_NAME" "UserPoolClientId")
COGNITO_DOMAIN=$(get_stack_output "$STACK_NAME" "CognitoDomain")

echo "[deploy] ECR:        ${ECR_URI}"
echo "[deploy] ECS:        ${ECS_CLUSTER} / ${ECS_SERVICE}"
echo "[deploy] CloudFront: ${CLOUDFRONT_DOMAIN}"
echo "[deploy] Cognito:    ${COGNITO_POOL_ID}"

# ── Step 3: Build and push image ────────────────────────────────────────────
echo "[deploy] Building and pushing container image..."
"${SCRIPT_DIR}/build-and-push.sh" "$ENV"

# ── Step 4: Generate gateway token ───────────────────────────────────────────
echo "[deploy] Checking gateway token..."

EXISTING_TOKEN=$(aws ssm get-parameter \
  --name "/${PROJECT}/${ENV}/gateway-token" \
  --with-decryption --query "Parameter.Value" \
  --output text --region "$REGION" 2>/dev/null || echo "")

if [ -n "$EXISTING_TOKEN" ] && [ "$EXISTING_TOKEN" != "None" ] && [[ "$EXISTING_TOKEN" != placeholder-* ]]; then
  GATEWAY_TOKEN="$EXISTING_TOKEN"
  echo "[deploy] Using existing gateway token from SSM"
else
  # Generate new token (Lesson #29 - use Node.js crypto, NOT openssl)
  GATEWAY_TOKEN=$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")
  # Store in SSM as SecureString (Lesson #36)
  aws ssm put-parameter \
    --name "/${PROJECT}/${ENV}/gateway-token" \
    --value "$GATEWAY_TOKEN" \
    --type SecureString \
    --overwrite \
    --region "$REGION"
  echo "[deploy] Generated and stored gateway token in SSM"
fi

# ── Step 5: Update task definition with correct image tag + start deployment ──
# On fresh deploys, CFN task definitions reference a placeholder image tag.
# Register a new revision with the actual image tag before restarting.
echo "[deploy] Updating task definition with current image tag..."

GIT_SHA=$(cd "${SCRIPT_DIR}/.." && git rev-parse --short HEAD)
TASK_DEF_ARN=$(aws ecs describe-services \
  --cluster "$ECS_CLUSTER" --services "$ECS_SERVICE" \
  --region "$REGION" --query "services[0].taskDefinition" --output text)

CURRENT_IMAGE=$(aws ecs describe-task-definition \
  --task-definition "$TASK_DEF_ARN" --region "$REGION" \
  --query "taskDefinition.containerDefinitions[0].image" --output text)
NEW_IMAGE="${CURRENT_IMAGE%:*}:${GIT_SHA}"

echo "[deploy] Image: ${NEW_IMAGE}"

TMPFILE=$(mktemp)
aws ecs describe-task-definition \
  --task-definition "$TASK_DEF_ARN" --region "$REGION" \
  --query "taskDefinition" | \
jq --arg img "$NEW_IMAGE" '
  del(.taskDefinitionArn, .revision, .status, .requiresAttributes, .compatibilities, .registeredAt, .registeredBy) |
  .containerDefinitions[0].image = $img
' > "$TMPFILE"
NEW_TASK_DEF_ARN=$(aws ecs register-task-definition --region "$REGION" \
  --cli-input-json "file://${TMPFILE}" \
  --query "taskDefinition.taskDefinitionArn" --output text)
rm -f "$TMPFILE"

echo "[deploy] New task definition: ${NEW_TASK_DEF_ARN}"
echo "[deploy] Starting ECS deployment..."

# Disable circuit breaker before deploying. On fresh deploys, the placeholder
# :initial image causes task failures that trigger circuit breaker rollback,
# which then blocks the real image from deploying. Disabling it unconditionally
# is safe — we re-enable after the service stabilizes.
echo "[deploy] Disabling circuit breaker for deployment..."
aws ecs update-service \
  --cluster "$ECS_CLUSTER" --service "$ECS_SERVICE" --region "$REGION" \
  --deployment-configuration "deploymentCircuitBreaker={enable=false,rollback=false},maximumPercent=200,minimumHealthyPercent=0" \
  --query "service.serviceName" --output text > /dev/null
sleep 5

UPDATE_RESULT=$(aws ecs update-service \
  --cluster "$ECS_CLUSTER" \
  --service "$ECS_SERVICE" \
  --task-definition "$NEW_TASK_DEF_ARN" \
  --desired-count 1 \
  --force-new-deployment \
  --region "$REGION" \
  --query "service.taskDefinition" --output text)

echo "[deploy] Service updated to: ${UPDATE_RESULT}"

echo "[deploy] ECS deployment started. Waiting for service stable..."

# ── Step 6: Wait for service stable ──────────────────────────────────────────
aws ecs wait services-stable \
  --cluster "$ECS_CLUSTER" \
  --services "$ECS_SERVICE" \
  --region "$REGION"

echo "[deploy] Service is stable."

# Re-enable circuit breaker now that service is stable
echo "[deploy] Re-enabling deployment circuit breaker..."
aws ecs update-service \
  --cluster "$ECS_CLUSTER" --service "$ECS_SERVICE" --region "$REGION" \
  --deployment-configuration "deploymentCircuitBreaker={enable=true,rollback=true},maximumPercent=200,minimumHealthyPercent=100" \
  --query "service.serviceName" --output text > /dev/null
echo "[deploy] Circuit breaker re-enabled."

# Verify task is running
RUNNING_COUNT=$(aws ecs describe-services \
  --cluster "$ECS_CLUSTER" --services "$ECS_SERVICE" \
  --region "$REGION" --query "services[0].runningCount" --output text)

if [ "$RUNNING_COUNT" -lt 1 ]; then
  echo "ERROR: No tasks running after deployment."
  echo "Check CloudWatch logs: /openclaw/${ENV}/engine"
  echo "Debug with: aws ecs describe-services --cluster $ECS_CLUSTER --services $ECS_SERVICE --region $REGION"
  exit 1
fi

echo "[deploy] ${RUNNING_COUNT} task(s) running."

# ── Step 7: Create Cognito user (Lesson #20, #37) ───────────────────────────
echo "[deploy] Configuring Cognito user..."

COGNITO_USER="admin@openclaw.local"

USER_EXISTS=$(aws cognito-idp admin-get-user \
  --user-pool-id "$COGNITO_POOL_ID" \
  --username "$COGNITO_USER" \
  --region "$REGION" 2>/dev/null && echo "yes" || echo "no")

if [ "$USER_EXISTS" = "no" ]; then
  echo "[deploy] Creating Cognito user '${COGNITO_USER}'..."

  # Generate passwords (Lesson #37 - auto-generated, never hardcoded)
  # Prefix guarantees uppercase, special char, and digit to satisfy Cognito policy
  TEMP_PASS=$(node -e "console.log('Tmp1!' + require('crypto').randomBytes(16).toString('base64url'))")
  PERM_PASS=$(node -e "console.log('P!u2' + require('crypto').randomBytes(16).toString('base64url'))")

  # Step 1: Create user with temporary password
  aws cognito-idp admin-create-user \
    --user-pool-id "$COGNITO_POOL_ID" \
    --username "$COGNITO_USER" \
    --temporary-password "$TEMP_PASS" \
    --message-action SUPPRESS \
    --region "$REGION" > /dev/null

  # Step 2: Initiate auth to get challenge (Lesson #20)
  AUTH_RESULT=$(aws cognito-idp initiate-auth \
    --auth-flow USER_PASSWORD_AUTH \
    --client-id "$COGNITO_CLIENT_ID" \
    --auth-parameters "USERNAME=${COGNITO_USER},PASSWORD=${TEMP_PASS}" \
    --region "$REGION")

  SESSION=$(echo "$AUTH_RESULT" | jq -r '.Session')
  CHALLENGE=$(echo "$AUTH_RESULT" | jq -r '.ChallengeName')

  # Step 3: Complete NEW_PASSWORD_REQUIRED challenge
  if [ "$CHALLENGE" = "NEW_PASSWORD_REQUIRED" ]; then
    aws cognito-idp respond-to-auth-challenge \
      --challenge-name NEW_PASSWORD_REQUIRED \
      --client-id "$COGNITO_CLIENT_ID" \
      --session "$SESSION" \
      --challenge-responses "USERNAME=${COGNITO_USER},NEW_PASSWORD=${PERM_PASS}" \
      --region "$REGION" > /dev/null
    echo "[deploy] Cognito challenge completed."
  fi

  # Step 4: Store credentials in SSM
  aws ssm put-parameter \
    --name "/${PROJECT}/${ENV}/cognito-username" \
    --value "$COGNITO_USER" \
    --type String \
    --overwrite --region "$REGION"

  aws ssm put-parameter \
    --name "/${PROJECT}/${ENV}/cognito-password" \
    --value "$PERM_PASS" \
    --type SecureString \
    --overwrite --region "$REGION"

  echo "[deploy] Cognito user '${COGNITO_USER}' created and credentials stored in SSM"
  COGNITO_PASS="$PERM_PASS"
else
  # Retrieve existing password from SSM
  COGNITO_PASS=$(aws ssm get-parameter \
    --name "/${PROJECT}/${ENV}/cognito-password" \
    --with-decryption --query "Parameter.Value" \
    --output text --region "$REGION" 2>/dev/null || echo "<stored in SSM>")
  echo "[deploy] Cognito user '${COGNITO_USER}' already exists"
fi

# ── Step 8: Update Cognito callback URLs ────────────────────────────────────
echo "[deploy] Updating Cognito callback URLs..."

CALLBACK_URL="https://${CLOUDFRONT_DOMAIN}/oauth2/callback"
LOGOUT_URL="https://${CLOUDFRONT_DOMAIN}/"

aws cognito-idp update-user-pool-client \
  --user-pool-id "$COGNITO_POOL_ID" \
  --client-id "$COGNITO_CLIENT_ID" \
  --callback-urls "$CALLBACK_URL" \
  --logout-urls "$LOGOUT_URL" \
  --allowed-o-auth-flows code \
  --allowed-o-auth-scopes openid email profile \
  --allowed-o-auth-flows-user-pool-client \
  --supported-identity-providers COGNITO \
  --region "$REGION" > /dev/null

echo "[deploy] Cognito callback URLs updated."

# ── Step 9: Print access details (Lesson #38) ──────────────────────────────
echo ""
echo "========================================================"
echo "  OpenClaw Deployment Complete"
echo "========================================================"
echo "  Dashboard URL:  https://${CLOUDFRONT_DOMAIN}/"
echo "  Gateway Token:  ${GATEWAY_TOKEN}"
echo "  Cognito User:   ${COGNITO_USER}"
echo "  Cognito Pass:   ${COGNITO_PASS}"
echo ""
CURRENT_TASK_DEF=$(aws ecs describe-services \
  --cluster "$ECS_CLUSTER" --services "$ECS_SERVICE" \
  --region "$REGION" --query "services[0].taskDefinition" --output text)
echo "  ECS Cluster:    ${ECS_CLUSTER}"
echo "  ECS Service:    ${ECS_SERVICE}"
echo "  Task Def:       ${CURRENT_TASK_DEF}"
echo "  Running Tasks:  ${RUNNING_COUNT}"
echo ""
echo "  SSM Parameters:"
echo "    /${PROJECT}/${ENV}/gateway-token"
echo "    /${PROJECT}/${ENV}/cognito-username"
echo "    /${PROJECT}/${ENV}/cognito-password"
echo "    /${PROJECT}/${ENV}/mcporter-servers"
echo "========================================================"
