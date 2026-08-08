#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# App/API/data plane region (prefer us-east-2 for latency). ACM for CloudFront stays in us-east-1.
REGION="${AWS_REGION:-us-east-2}"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
ARTIFACT_BUCKET="${ARTIFACT_BUCKET:-kindle-papers-deploy-${ACCOUNT}-${REGION}}"
STACK_CERT="${STACK_CERT:-kindle-papers-cert}"
STACK_APP="${STACK_APP:-kindle-papers-app}"
DOMAIN="${DOMAIN:-kindle.castrodavid.dev}"
HOSTED_ZONE_ID="${HOSTED_ZONE_ID:-Z09057602V6K42SQPOMLC}"
ADMIN_EMAIL="${ADMIN_EMAIL:-}"

echo "AppRegion=$REGION Account=$ACCOUNT (ACM cert always us-east-1)"

# Ensure artifact bucket
if ! aws s3api head-bucket --bucket "$ARTIFACT_BUCKET" 2>/dev/null; then
  echo "Creating artifact bucket s3://$ARTIFACT_BUCKET"
  if [[ "$REGION" == "us-east-1" ]]; then
    aws s3api create-bucket --bucket "$ARTIFACT_BUCKET" --region "$REGION"
  else
    aws s3api create-bucket --bucket "$ARTIFACT_BUCKET" --region "$REGION" \
      --create-bucket-configuration LocationConstraint="$REGION"
  fi
fi

echo "Packaging API Lambda…"
bash "$ROOT/infra/package-lambda.sh"
aws s3 cp "$ROOT/infra/.packaged/api-lambda.zip" "s3://$ARTIFACT_BUCKET/kindle-papers/api-lambda.zip"

echo "Building Python worker image…"
WORKER_IMAGE_URI="$(bash "$ROOT/infra/package-worker-image.sh" | tail -1)"
echo "WorkerImageUri=$WORKER_IMAGE_URI"

# CloudFormation does not redeploy when the S3 object bytes change under the same key.
# Always push the zip to the API Lambda after upload. Worker is an ECR image.
if aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK_APP" >/dev/null 2>&1; then
  echo "Updating API Lambda function code…"
  aws lambda update-function-code --region "$REGION" --function-name "${STACK_APP}-api" \
    --s3-bucket "$ARTIFACT_BUCKET" --s3-key kindle-papers/api-lambda.zip >/dev/null
  aws lambda wait function-updated --region "$REGION" --function-name "${STACK_APP}-api" || true
fi

echo "Deploying certificate stack (us-east-1)…"
aws cloudformation deploy \
  --region us-east-1 \
  --stack-name "$STACK_CERT" \
  --template-file "$ROOT/infra/certificate.yaml" \
  --parameter-overrides "DomainName=$DOMAIN" "HostedZoneId=$HOSTED_ZONE_ID" \
  --no-fail-on-empty-changeset

CERT_ARN="$(aws cloudformation describe-stacks --region us-east-1 --stack-name "$STACK_CERT" \
  --query "Stacks[0].Outputs[?OutputKey=='CertificateArn'].OutputValue" --output text)"
echo "CertificateArn=$CERT_ARN"

PARAMS=(
  "DomainName=$DOMAIN"
  "HostedZoneId=$HOSTED_ZONE_ID"
  "CertificateArn=$CERT_ARN"
  "ApiCodeS3Bucket=$ARTIFACT_BUCKET"
  "ApiCodeS3Key=kindle-papers/api-lambda.zip"
  "WorkerImageUri=$WORKER_IMAGE_URI"
)
if [[ -n "$ADMIN_EMAIL" ]]; then
  PARAMS+=("AdminEmail=$ADMIN_EMAIL")
fi

echo "Deploying app stack…"
aws cloudformation deploy \
  --region "$REGION" \
  --stack-name "$STACK_APP" \
  --template-file "$ROOT/infra/app.yaml" \
  --capabilities CAPABILITY_NAMED_IAM \
  --parameter-overrides "${PARAMS[@]}" \
  --no-fail-on-empty-changeset

# Ensure worker is on the image we just pushed (CFN may not replace if URI param unchanged on digest).
if aws lambda get-function --region "$REGION" --function-name "${STACK_APP}-worker" >/dev/null 2>&1; then
  echo "Updating worker Lambda image…"
  aws lambda update-function-code --region "$REGION" --function-name "${STACK_APP}-worker" \
    --image-uri "$WORKER_IMAGE_URI" >/dev/null
  aws lambda wait function-updated --region "$REGION" --function-name "${STACK_APP}-worker" || true
fi

API_URL="$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK_APP" \
  --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text)"
POOL_ID="$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK_APP" \
  --query "Stacks[0].Outputs[?OutputKey=='UserPoolId'].OutputValue" --output text)"
CLIENT_ID="$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK_APP" \
  --query "Stacks[0].Outputs[?OutputKey=='UserPoolClientId'].OutputValue" --output text)"
WEB_BUCKET="$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK_APP" \
  --query "Stacks[0].Outputs[?OutputKey=='WebBucketName'].OutputValue" --output text)"
DIST_ID="$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK_APP" \
  --query "Stacks[0].Outputs[?OutputKey=='DistributionId'].OutputValue" --output text)"

echo "Building web…"
npm run build -w @kindle-papers/web
cat > "$ROOT/apps/web/dist/config.json" <<EOF
{
  "apiUrl": "${API_URL}",
  "cognitoUserPoolId": "${POOL_ID}",
  "cognitoUserPoolClientId": "${CLIENT_ID}",
  "cognitoRegion": "${REGION}"
}
EOF

echo "Syncing SPA to s3://$WEB_BUCKET …"
aws s3 sync "$ROOT/apps/web/dist/" "s3://$WEB_BUCKET/" --delete
aws cloudfront create-invalidation --distribution-id "$DIST_ID" --paths "/*" >/dev/null

echo "Deployed https://$DOMAIN"
echo "UserPoolId=$POOL_ID ClientId=$CLIENT_ID ApiUrl=$API_URL"
