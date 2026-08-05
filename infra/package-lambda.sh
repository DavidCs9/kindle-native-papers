#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

npm run build -w @kindle-papers/converter
npm run build -w @kindle-papers/api

STAGE_DIR="$ROOT/apps/api/dist/lambda-pack"
rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR"
cp "$ROOT/apps/api/dist/bundle/api.js" "$STAGE_DIR/api.js"
cp "$ROOT/apps/api/dist/bundle/worker.js" "$STAGE_DIR/worker.js"
# optional source maps
cp "$ROOT/apps/api/dist/bundle/api.js.map" "$STAGE_DIR/" 2>/dev/null || true
cp "$ROOT/apps/api/dist/bundle/worker.js.map" "$STAGE_DIR/" 2>/dev/null || true

OUT="$ROOT/infra/.packaged/api-lambda.zip"
mkdir -p "$(dirname "$OUT")"
rm -f "$OUT"
(
  cd "$STAGE_DIR"
  zip -qr "$OUT" .
)
echo "Wrote $OUT ($(wc -c < "$OUT") bytes)"
