#!/bin/bash
# deploy-infra.sh - Deploy CloudFormation infrastructure only
#
# Pure CFN deployment — creates/updates the master stack and all nested stacks.
# Does NOT build Docker images or deploy containers. Run the other scripts
# after this one completes:
#
#   1. ./scripts/deploy-infra.sh dev-ecs          # CFN only (~25min)
#   2. ./scripts/deploy-mcp.sh dev-ecs build-all  # MCP images + ECS services
#   3. ./scripts/deploy-openclaw.sh dev-ecs        # Gateway image + ECS + Cognito
#
# Usage: ./scripts/deploy-infra.sh <environment> [--enable-graphmem|--disable-graphmem]
# Example: ./scripts/deploy-infra.sh dev-ecs
# Example: ./scripts/deploy-infra.sh dev-ecs --enable-graphmem
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

# shellcheck source=_lib.sh
source "${SCRIPT_DIR}/_lib.sh"

# ── Step 1: Pre-flight checks ─────────────────────────────────────────────────
ENV="${1:?Usage: $0 <environment>}"
STACK_NAME="${PROJECT}-${ENV}"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

# Parse optional flags
ENABLE_GRAPHMEM=""
for arg in "${@:2}"; do
  case "$arg" in
    --enable-graphmem)  ENABLE_GRAPHMEM="true"  ;;
    --disable-graphmem) ENABLE_GRAPHMEM="false" ;;
  esac
done

# If no flag passed, preserve existing stack value (idempotent)
if [ -z "$ENABLE_GRAPHMEM" ]; then
  ENABLE_GRAPHMEM=$(aws cloudformation describe-stacks \
    --stack-name "$STACK_NAME" --region "$REGION" \
    --query "Stacks[0].Outputs[?OutputKey=='GraphMemEnabled'].OutputValue" \
    --output text 2>/dev/null || echo "false")
  # Normalize: if query returned "None" or empty, default to false
  if [ "$ENABLE_GRAPHMEM" = "None" ] || [ -z "$ENABLE_GRAPHMEM" ]; then
    ENABLE_GRAPHMEM="false"
  fi
fi
TEMPLATE_BUCKET="${PROJECT}-${ENV}-container-templates-${ACCOUNT_ID}"

echo "╔══════════════════════════════════════════════════════════╗"
echo "║  OpenClaw Infrastructure Deploy (CFN only)               ║"
echo "╠══════════════════════════════════════════════════════════╣"
echo "║  Environment:  ${ENV}"
echo "║  Stack:        ${STACK_NAME}"
echo "║  Account:      ${ACCOUNT_ID}"
echo "║  Region:       ${REGION}"
echo "╚══════════════════════════════════════════════════════════╝"
echo ""

echo "[infra] Step 1: Pre-flight checks..."

# AWS credentials
aws sts get-caller-identity > /dev/null || { echo "ERROR: No AWS credentials"; exit 1; }

# jq
command -v jq > /dev/null || { echo "ERROR: jq is required. Install with: brew install jq"; exit 1; }

echo "[infra] Pre-flight checks passed."

# ── Step 2: Create OpenSearch Service-Linked Role ──────────────────────────────
echo "[infra] Step 2: Creating OpenSearch service-linked role (if needed)..."

aws iam create-service-linked-role \
  --aws-service-name es.amazonaws.com 2>/dev/null || \
  echo "[infra] OpenSearch SLR already exists (OK)."

# ── Step 3: Upload CFN templates to S3 ────────────────────────────────────────
echo "[infra] Step 3: Uploading CFN templates to S3..."

# Ensure template bucket exists (it's created outside CFN)
if ! aws s3 ls "s3://${TEMPLATE_BUCKET}" --region "$REGION" > /dev/null 2>&1; then
  echo "[infra] Creating template bucket: ${TEMPLATE_BUCKET}"
  aws s3 mb "s3://${TEMPLATE_BUCKET}" --region "$REGION"
fi

aws s3 sync "${REPO_DIR}/infrastructure/cloudformation/" \
  "s3://${TEMPLATE_BUCKET}/templates/" \
  --exclude "openclaw-master.yaml" \
  --region "$REGION"

echo "[infra] Templates uploaded."

# ── Step 4: Deploy master CFN stack ────────────────────────────────────────────
echo "[infra] Step 4: Deploying master CFN stack..."

# Resolve managed prefix lists (required by Foundation stack)
S3_PL=$(aws ec2 describe-managed-prefix-lists \
  --filters "Name=prefix-list-name,Values=com.amazonaws.${REGION}.s3" \
  --query "PrefixLists[0].PrefixListId" --output text --region "$REGION")

CF_PL=$(aws ec2 describe-managed-prefix-lists \
  --filters "Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing" \
  --query "PrefixLists[0].PrefixListId" --output text --region "$REGION")

echo "[infra] S3 prefix list:         ${S3_PL}"
echo "[infra] CloudFront prefix list:  ${CF_PL}"

# Check if stack already exists — if so, preserve DesiredCount and VpcCidr to avoid replacing resources
EXTRA_PARAMS=""
EXISTING_VPC_CIDR=""
if aws cloudformation describe-stacks --stack-name "$STACK_NAME" --region "$REGION" > /dev/null 2>&1; then
  echo "[infra] Existing stack detected. Adding DesiredCount=1 to preserve running services."
  EXTRA_PARAMS="DesiredCount=1"
  EXISTING_VPC_CIDR=$(aws cloudformation describe-stacks --stack-name "$STACK_NAME" --region "$REGION" \
    --query "Stacks[0].Parameters[?ParameterKey=='VpcCidr'].ParameterValue" --output text 2>/dev/null || echo "")
  if [ -n "$EXISTING_VPC_CIDR" ]; then
    echo "[infra] Preserving existing VPC CIDR: ${EXISTING_VPC_CIDR}"
  fi
fi

aws cloudformation deploy \
  --stack-name "$STACK_NAME" \
  --template-file "${REPO_DIR}/infrastructure/cloudformation/openclaw-master.yaml" \
  --parameter-overrides \
    Environment="$ENV" \
    ProjectName="$PROJECT" \
    VpcCidr="${VPC_CIDR:-${EXISTING_VPC_CIDR:-10.150.0.0/16}}" \
    TemplateBucketName="${TEMPLATE_BUCKET}" \
    S3PrefixListId="${S3_PL}" \
    CloudFrontPrefixListId="${CF_PL}" \
    EnableCloudTrail="${ENABLE_CLOUDTRAIL:-false}" \
    EnableGraphMem="${ENABLE_GRAPHMEM}" \
    $EXTRA_PARAMS \
  --capabilities CAPABILITY_NAMED_IAM CAPABILITY_AUTO_EXPAND \
  --region "$REGION" \
  --no-fail-on-empty-changeset

echo "[infra] CFN stack deployed successfully."

# ── Step 5: Print stack outputs ───────────────────────────────────────────────
echo "[infra] Step 5: Reading stack outputs..."

echo ""
echo "╔══════════════════════════════════════════════════════════╗"
echo "║  Infrastructure Deployment Complete                      ║"
echo "╠══════════════════════════════════════════════════════════╣"
echo "║  Stack:           ${STACK_NAME}"
echo "║  ECR (Gateway):   $(get_stack_output "$STACK_NAME" "ECRRepositoryUri" 2>/dev/null || echo 'pending')"
echo "║  ECR (Knowledge): $(get_stack_output "$STACK_NAME" "MCPKnowledgeECRRepositoryUri" 2>/dev/null || echo 'pending')"
echo "║  ECR (ChatOps):   $(get_stack_output "$STACK_NAME" "MCPChatopsECRRepositoryUri" 2>/dev/null || echo 'pending')"
echo "║  ECS Cluster:     $(get_stack_output "$STACK_NAME" "ECSClusterName" 2>/dev/null || echo 'pending')"
echo "║  ALB DNS:         $(get_stack_output "$STACK_NAME" "GatewayALBDns" 2>/dev/null || echo 'pending')"
echo "║  CloudFront:      $(get_stack_output "$STACK_NAME" "CloudFrontDomain" 2>/dev/null || echo 'pending')"
echo "║  GraphMem:        ${ENABLE_GRAPHMEM} (pass --enable-graphmem to enable)"
echo "╚══════════════════════════════════════════════════════════╝"
echo ""
echo "Next steps:"
echo "  1. ./scripts/deploy-mcp.sh ${ENV} build-all"
echo "  2. ./scripts/deploy-openclaw.sh ${ENV}"
