#!/usr/bin/env bash
# Run the two #275 real-Chromium tests against the same disposable fixture as
# e2e-extended.yml. Never use a real account or a preexisting Chrome profile.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p test-results e2e-logs
report=test-results/extension-275.json
log=e2e-logs/extension-275-fixture.log
rm -f "$report"
export CI=true VERA_EXTENSION_REAL_CHROME=1 VERA_EXTENSION_HEADLESS=0
export VERA_EXTENSION_DESTINATION_URL=http://127.0.0.1:43112
export VERA_EXTENSION_PROJECT_NAME='Synthetic capture CI'
export VERA_EXTENSION_PAIR=1 VERA_EXTENSION_CREATE_PROJECT=1
export VITE_BROWSER_AUTH=false VITE_MANAGED_RESEARCH=false
unset VERA_EXTENSION_PROFILE_DIR
node --import tsx tests/e2e/extension-managed-fixture.ts >"$log" 2>&1 &
fixture=$!
cleanup() {
  kill "$fixture" 2>/dev/null || true
  wait "$fixture" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
ready=0
for _ in $(seq 1 90); do
  kill -0 "$fixture" 2>/dev/null || break
  if grep -Fq 'Disposable #275 extension fixture ready at http://127.0.0.1:43112/' "$log" && curl -sf --max-time 2 -o /dev/null "$VERA_EXTENSION_DESTINATION_URL/"; then
    ready=1
    break
  fi
  sleep 2
done
if [[ "$ready" != 1 ]]; then
  cat "$log"
  echo 'Disposable extension fixture not ready' >&2
  exit 1
fi
export VERA_EXTENSION_CHROME_PATH="$(node --input-type=module -e 'import { chromium } from "@playwright/test"; console.log(chromium.executablePath())')"
export PLAYWRIGHT_JSON_OUTPUT_FILE="$report"
xvfb-run -a node node_modules/@playwright/test/cli.js test -c playwright.extension.config.ts --grep 'Research #275' --reporter=line,json
node -e 'const s=require("./"+process.argv[1]).stats; if(s.expected!==2||s.skipped!==0||s.unexpected!==0||s.flaky!==0){console.error(s);process.exit(1)}' "$report"
