# Infrastructure

CloudFormation stacks for Kindle Native Papers.

## Stacks

1. `infra/certificate.yaml` — ACM cert for `kindle.castrodavid.dev` (deploy in **us-east-1** for CloudFront)
2. `infra/app.yaml` — Cognito, S3, DynamoDB, SQS, Lambdas, HTTP API, CloudFront, DNS (deploy in **us-east-2**)

## Deploy

```bash
export AWS_REGION=us-east-2          # app/API/data plane (default)
export ADMIN_EMAIL=you@example.com   # optional; creates Cognito user (temp password emailed)
bash infra/deploy.sh
```

Deploy builds:

1. API Lambda **zip** (Node) → S3
2. Worker Lambda **container image** (Python + PyMuPDF) → ECR `kindle-papers-app-worker`
3. CloudFormation app stack with `WorkerImageUri`
4. SPA sync to S3 / CloudFront

Creates/uses:

- ACM stack `kindle-papers-cert` in **us-east-1** (CloudFront requirement)
- App stack `kindle-papers-app` in **us-east-2** (API, Cognito, Lambdas, DynamoDB, data S3)
- Artifact bucket `kindle-papers-deploy-<account>-us-east-2` (same region as Lambdas)
- ECR repo `kindle-papers-app-worker` (Python convert worker)

### Worker (Python ECR)

The convert worker runs as a Lambda container so figure cropping can use PyMuPDF + Pillow:

```bash
bash infra/package-worker-image.sh
```

Source: [`apps/worker/`](../apps/worker/) (handler + `converter/` Python port of `packages/converter`).

### GitHub Actions CI/CD

Pushes to `main` run quality checks then deploy via OIDC (no long-lived AWS keys).

```bash
# one-time: deploy the GitHub OIDC role (local admin credentials)
aws cloudformation deploy \
  --region us-east-2 \
  --stack-name kindle-papers-github-deploy \
  --template-file infra/github-deploy-role.yaml \
  --capabilities CAPABILITY_NAMED_IAM
```

Workflow: [`.github/workflows/ci-cd.yml`](../.github/workflows/ci-cd.yml)  
Role: `arn:aws:iam::225989371926:role/kindle-papers-github-deploy` (trusted only for `refs/heads/main` on this repo)

### Branch protection

`main` requires a pull request and a passing `quality` check before merge.

## Create a user manually

```bash
aws cognito-idp admin-create-user \
  --user-pool-id <UserPoolId> \
  --username you@example.com \
  --user-attributes Name=email,Value=you@example.com Name=email_verified,Value=true \
  --temporary-password 'TempPass1234!'

aws cognito-idp admin-set-user-password \
  --user-pool-id <UserPoolId> \
  --username you@example.com \
  --password 'YourLongPassword1' \
  --permanent
```

## Observability

Lambdas use Powertools **Logger** + **Tracer** (X-Ray Active tracing).

- Structured JSON logs with `service`, `cold_start`, and request context
- X-Ray annotations: `userId`, `jobId`, `ColdStart`, `Service`
- AWS SDK v3 clients (DynamoDB, S3, SQS) are patched via `captureAWSv3Client`


```bash
npm run spike:naur
# EPUB: artifacts/naur/Naur.epub
```
