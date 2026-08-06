#!/usr/bin/env bash
# Build and push the Python worker image to ECR.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REGION="${AWS_REGION:-us-east-2}"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
STACK_APP="${STACK_APP:-kindle-papers-app}"
REPO_NAME="${WORKER_ECR_REPO:-${STACK_APP}-worker}"
TAG="${WORKER_IMAGE_TAG:-$(git -C "$ROOT" rev-parse --short HEAD)}"
IMAGE_URI="${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/${REPO_NAME}:${TAG}"

echo "Ensuring ECR repository $REPO_NAME …"
aws ecr describe-repositories --region "$REGION" --repository-names "$REPO_NAME" >/dev/null 2>&1 \
  || aws ecr create-repository --region "$REGION" --repository-name "$REPO_NAME" \
       --image-scanning-configuration scanOnPush=true >/dev/null

echo "Logging in to ECR…"
aws ecr get-login-password --region "$REGION" \
  | docker login --username AWS --password-stdin "${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com"

echo "Building $IMAGE_URI …"
docker build --platform linux/amd64 -t "$IMAGE_URI" "$ROOT/apps/worker"
docker push "$IMAGE_URI"

# Also tag as latest for convenience
LATEST_URI="${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/${REPO_NAME}:latest"
docker tag "$IMAGE_URI" "$LATEST_URI"
docker push "$LATEST_URI"

echo "$IMAGE_URI"
