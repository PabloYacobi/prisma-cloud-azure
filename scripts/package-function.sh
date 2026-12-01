#!/usr/bin/env bash
# Build the deployment zip for the Azure Function app (queue trigger).
#   ./scripts/package-function.sh            -> .build/function.zip
#
# The zip holds: host.json, package.json, compiled dist/, migrations/ and the
# production node_modules WITHOUT the optional embedding model package
# (@xenova/transformers is only used by the ingest container, not the Function).
# All remaining dependencies are pure JavaScript, so a zip built on macOS or in
# CI runs unchanged on the Linux Function host.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$HERE/.build"
STAGE="$OUT/function"

cd "$HERE"
[ -d node_modules ] || npm ci --no-audit --no-fund
npm run build >/dev/null
rm -rf "$STAGE" "$OUT/function.zip"
mkdir -p "$STAGE"
cp host.json package.json package-lock.json "$STAGE/"
cp -R dist migrations "$STAGE/"
(cd "$STAGE" && npm ci --omit=dev --omit=optional --no-audit --no-fund --ignore-scripts >/dev/null)
(cd "$STAGE" && rm -f package-lock.json && zip -qr "$OUT/function.zip" .)
echo "$OUT/function.zip ($(du -h "$OUT/function.zip" | cut -f1))"
