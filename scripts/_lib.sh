#!/bin/bash
# _lib.sh - Shared functions for deploy scripts
# Sourced by deploy-openclaw.sh and deploy-mcp.sh (not standalone)
set -euo pipefail

PROJECT="openclaw"
REGION="us-east-1"

# ── get_stack_output ─────────────────────────────────────────────────────────
# Retrieve a CloudFormation stack output by key
# Usage: get_stack_output <stack_name> <output_key>
get_stack_output() {
  local stack_name="$1" key="$2"
  aws cloudformation describe-stacks --stack-name "$stack_name" --region "$REGION" \
    --query "Stacks[0].Outputs[?OutputKey=='${key}'].OutputValue" --output text
}
