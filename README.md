# Kindle-Native Papers

Convert scientific/engineering PDFs (including scans) into high-quality Kindle-friendly EPUBs.

## MVP scope

- Personal tool behind Cognito at `kindle.castrodavid.dev`
- Engine: Amazon Textract (`LAYOUT`)
- First target: scanned Naur PDF
- Output: reflowable EPUB (sideload to e-ink Kindle)

## Quality spike (Phase 1)

```bash
npm install
export AWS_REGION=us-east-2
export SPIKE_BUCKET=kindle-papers-spike-<your-account-or-suffix>
# optional: NAUR_PDF=/path/to/Naur.pdf
npm run spike:naur
```

Outputs land in `artifacts/naur/` (gitignored): Textract JSON, IR, markdown dump, EPUB, figure crops.

## Repo layout

- `packages/converter` — Textract → IR → EPUB (TypeScript; local spikes / API zip still ships this)
- `apps/worker` — **Python Lambda container** convert worker (PyMuPDF figures) → ECR
- `scripts/spike-naur.ts` — local quality spike
- `apps/api` — API Lambda handlers (Node zip)
- `apps/web` — React SPA
- `infra/` — CloudFormation + worker image packaging

## Deploy

```bash
export AWS_REGION=us-east-2
bash infra/deploy.sh
```

CI/CD: pushes to `main` run typecheck/build then deploy via GitHub OIDC. See [`infra/README.md`](infra/README.md).
