#!/bin/bash
# build-and-push.sh - Build gateway image via CodeBuild and push to ECR
#
# Usage: ./scripts/build-and-push.sh <environment>
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

# shellcheck source=_lib.sh
source "${SCRIPT_DIR}/_lib.sh"

# shellcheck source=_codebuild.sh
source "${SCRIPT_DIR}/_codebuild.sh"

ENV="${1:?Usage: $0 <environment>}"
STACK_NAME="${PROJECT}-${ENV}"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
GIT_SHA=$(cd "$REPO_DIR" && git rev-parse --short HEAD)
IMAGE_TAG="${OPENCLAW_VERSION:-${GIT_SHA}}"

echo "[build] Building gateway image via CodeBuild (ARM64)..."
codebuild_build_and_push "$REPO_DIR" "${PROJECT}-${ENV}-gateway" "$IMAGE_TAG"
