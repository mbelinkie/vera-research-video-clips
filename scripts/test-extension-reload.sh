#!/usr/bin/env bash
# #970: run the reload regression using the same disposable fixture as Extended CI.
set -euo pipefail
scratch=$(mktemp -d)
fixture=
cleanup() {
  local result=$?
  if [[ -n "$fixture" ]]; then
    kill "$fixture" 2>/dev/null || true
    wait "$fixture" 2>/dev/null || true
  fi
  if [[ $result != 0 ]]; then
    cat "$scratch/fixture.log" >&2 || true
  fi
  rm -rf "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
node --import tsx tests/e2e/extension-managed-fixture.ts > "$scratch/fixture.log" 2>&1 &
fixture=$!
for ((attempt=0; attempt<180; attempt++)); do
  kill -0 "$fixture" 2>/dev/null || exit 1
  if grep -q 'Disposable #275 extension fixture ready' "$scratch/fixture.log"; then
    break
  fi
  sleep 1
done
grep -q 'Disposable #275 extension fixture ready' "$scratch/fixture.log"
unset VERA_EXTENSION_PROFILE_DIR VERA_EXTENSION_DIR
export VERA_EXTENSION_DESTINATION_URL=http://127.0.0.1:43112
export VERA_EXTENSION_PROJECT_NAME='Synthetic reload CI'
export VERA_EXTENSION_PAIR=1 VERA_EXTENSION_CREATE_PROJECT=1
export PLAYWRIGHT_JSON_OUTPUT_NAME="$scratch/result.json"
npm run test:e2e:extension:headless -- --grep 'Research #275 captures an authenticated quote' --reporter=line,json --output="$scratch/results"
node -e 'const {stats}=require(process.argv[1]); if (stats.expected!==1 || stats.skipped || stats.unexpected || stats.flaky) { console.error(stats); process.exit(1); }' "$scratch/result.json"
