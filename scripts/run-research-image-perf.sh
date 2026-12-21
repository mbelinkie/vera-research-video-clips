#!/usr/bin/env bash
# Both variants run the identical generated browser workload in one validation
# slot. Only the historical production source is taken from the baseline.
set -euo pipefail
baseline=4faba383872e4b543e8deeda27cc2e2bdb1906f6
root=$(pwd -P)
[[ $(uname -s) == Linux && -d "$root/node_modules" ]]
git merge-base --is-ancestor "$baseline" HEAD
# Reuse only the same installed lockfile/workspace packages. Fail rather than
# accidentally benchmarking a different dependency graph.
git diff --quiet "$baseline" HEAD -- package-lock.json packages
scratch=$(mktemp -d /tmp/vera-image-baseline.XXXXXXXX)
trap 'rm -rf -- "$scratch"' EXIT
git archive "$baseline" | tar -x -C "$scratch"
ln -s "$root/node_modules" "$scratch/node_modules"
export VITE_BROWSER_AUTH=false VITE_MANAGED_RESEARCH=false VERA_RUNTIME_MODE= TZ=UTC
printf 'IMAGE_PERFORMANCE baseline=%s candidate=%s\n' "$baseline" "$(git rev-parse HEAD)"
(cd "$scratch" && npm run build:web)
VERA_IMAGE_VARIANT=baseline VERA_IMAGE_PREVIEW_ROOT="$scratch" \
  node node_modules/playwright/cli.js test --config playwright.images.config.ts --workers=1 --reporter=line --output "$scratch/results"
npm run build:web
VERA_IMAGE_VARIANT=candidate VERA_IMAGE_PREVIEW_ROOT="$root" \
  node node_modules/playwright/cli.js test --config playwright.images.config.ts --workers=1 --reporter=line
