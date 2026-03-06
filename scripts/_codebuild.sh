#!/bin/bash
# _codebuild.sh - CodeBuild helper functions for container image builds
# Sourced by build-and-push.sh and deploy-mcp.sh (not standalone)
#
# Requires: _lib.sh sourced first (provides get_stack_output, PROJECT, REGION)
# Requires: STACK_NAME, ACCOUNT_ID set by caller

# ── Pre-flight checks ─────────────────────────────────────────────────────────
command -v zip > /dev/null || { echo "ERROR: zip is required. Install with: brew install zip"; exit 1; }

# ── codebuild_build_and_push ──────────────────────────────────────────────────
# Build and push a Docker image using AWS CodeBuild (ARM64)
# Usage: codebuild_build_and_push <source_dir> <ecr_repo_name> <image_tag> [dockerfile]
codebuild_build_and_push() {
  local source_dir="$1"
  local ecr_repo_name="$2"
  local image_tag="$3"
  local dockerfile="${4:-Dockerfile}"
  local ecr_uri="${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com/${ecr_repo_name}"

  # Resolve CodeBuild project name from stack
  local codebuild_project
  codebuild_project=$(get_stack_output "$STACK_NAME" "CodeBuildProjectName" 2>/dev/null || echo "")
  if [ -z "$codebuild_project" ] || [ "$codebuild_project" = "None" ]; then
    echo "ERROR: CodeBuild project not found in stack outputs."
    echo "       Run deploy-infra.sh first to create the CodeBuild project."
    return 1
  fi

  # Resolve template bucket
  local template_bucket="${PROJECT}-${ENV}-container-templates-${ACCOUNT_ID}"
  local s3_key="builds/${ecr_repo_name}-${image_tag}.zip"

  echo "[codebuild] Packaging source from ${source_dir}..."

  # Create zip of source directory
  local zip_file
  zip_file=$(mktemp /tmp/codebuild-source-XXXXXX.zip)
  rm -f "$zip_file"  # mktemp creates empty file; zip needs fresh target
  (cd "$source_dir" && zip -qr "$zip_file" . -x '*.git*' 'node_modules/*' '.DS_Store')

  echo "[codebuild] Uploading source to s3://${template_bucket}/${s3_key}..."
  aws s3 cp "$zip_file" "s3://${template_bucket}/${s3_key}" --region "$REGION"
  rm -f "$zip_file"

  # Inline buildspec
  local buildspec
  buildspec="version: 0.2
phases:
  pre_build:
    commands:
      - aws ecr get-login-password --region \$AWS_DEFAULT_REGION | docker login --username AWS --password-stdin \$AWS_ACCOUNT_ID.dkr.ecr.\$AWS_DEFAULT_REGION.amazonaws.com
  build:
    commands:
      - docker build -t \$ECR_URI:\$IMAGE_TAG -f \$DOCKERFILE .
  post_build:
    commands:
      - docker push \$ECR_URI:\$IMAGE_TAG"

  echo "[codebuild] Starting CodeBuild for ${ecr_repo_name}..."
  local build_id
  build_id=$(aws codebuild start-build \
    --project-name "$codebuild_project" \
    --source-type-override S3 \
    --source-location-override "${template_bucket}/${s3_key}" \
    --buildspec-override "$buildspec" \
    --environment-variables-override \
      "name=ECR_URI,value=${ecr_uri},type=PLAINTEXT" \
      "name=IMAGE_TAG,value=${image_tag},type=PLAINTEXT" \
      "name=DOCKERFILE,value=${dockerfile},type=PLAINTEXT" \
    --query 'build.id' --output text \
    --region "$REGION")

  echo "[codebuild] Build started: ${build_id}"
  echo "[codebuild] Waiting for build to complete..."

  # Poll for completion
  local status="IN_PROGRESS"
  while [ "$status" = "IN_PROGRESS" ]; do
    sleep 10
    status=$(aws codebuild batch-get-builds \
      --ids "$build_id" \
      --query 'builds[0].buildStatus' --output text \
      --region "$REGION")
    echo "[codebuild]   Status: ${status}"
  done

  # Clean up S3 source
  aws s3 rm "s3://${template_bucket}/${s3_key}" --region "$REGION" 2>/dev/null || true

  if [ "$status" != "SUCCEEDED" ]; then
    echo "ERROR: CodeBuild failed with status: ${status}"
    echo "       Build ID: ${build_id}"
    echo "       View logs: aws codebuild batch-get-builds --ids ${build_id}"
    return 1
  fi

  echo "[codebuild] Image pushed: ${ecr_uri}:${image_tag}"
}
