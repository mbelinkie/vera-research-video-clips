#!/usr/bin/env bash
set -eu
catalog_cases='original owner to close pinned failures|after more than one hundred older incompatible|authorized bounded Clip Library|bounded authorized artifact history|legacy success with unknown origin|authorizes retry writers|cancels queued unaccepted'
pinned_cases='original owner to close pinned failures'
test_file=packages/catalog/src/index.test.ts
failed=0

measure() {
  local label="$1"
  shift
  local exit_code=0
  printf '\nRUN %s: ' "$label"
  printf '%q ' "$@"
  printf '\n'
  /usr/bin/time -p "$@" > "$RUNNER_TEMP/$label.log" 2>&1 || exit_code=$?
  awk '!/ ↓ /' "$RUNNER_TEMP/$label.log"
  printf 'RESULT %s exit=%d\n' "$label" "$exit_code"
  if [[ $label == repair-* && $exit_code != 0 ]]; then failed=1; fi
}

for revision in base repair; do
  if [[ $revision == base ]]; then sha=$BASE; else sha=$REPAIR; fi
  git -C "$GITHUB_WORKSPACE" worktree add --detach "$RUNNER_TEMP/research-$revision" "$sha"
  cd "$RUNNER_TEMP/research-$revision"
  printf '\nREVISION %s\n' "$revision"
  git rev-parse HEAD
  git status --porcelain
  uname -sm
  nproc
  node --version
  npm --version
  npm ci
  docker exec "$PG_CONTAINER" createdb -U fixture "vera49_test_$revision"
done

for revision in base repair; do
  cd "$RUNNER_TEMP/research-$revision"
  measure "$revision-focused" npx --no-install vitest run --maxWorkers=1 "$test_file" -t "$catalog_cases" --reporter=verbose
  measure "$revision-catalog" env "VERA49_TEST_PG_URL=postgresql://fixture@127.0.0.1:$PG_PORT/vera49_test_$revision" VERA49_TEST_PG_ALLOW_SCHEMA_CREATE=1 npx --no-install vitest run --maxWorkers=1 packages/catalog
  measure "$revision-adjacent" npx --no-install vitest run --maxWorkers=1 apps/cloud-api/src/app.test.ts apps/cloud-api/src/library.test.ts apps/cloud-api/src/stills.test.ts apps/cloud-api/src/web-page-import.test.ts apps/web/src/transcription-action-batch.test.ts
done

docker pull node:22-bookworm
docker image inspect node:22-bookworm --format '{{index .RepoDigests 0}}'
cd "$RUNNER_TEMP/research-base"
measure base-cpu-limited docker run --rm --cpus=0.40 -e NO_COLOR=1 -v "$PWD:/repo" -w /repo node:22-bookworm ./node_modules/.bin/vitest run --maxWorkers=1 "$test_file" -t "$pinned_cases" --reporter=verbose
git apply "$GITHUB_WORKSPACE/split-catalog.patch"
measure split-only-cpu-limited docker run --rm --cpus=0.40 -e NO_COLOR=1 -v "$PWD:/repo" -w /repo node:22-bookworm ./node_modules/.bin/vitest run --maxWorkers=1 "$test_file" -t "$pinned_cases" --reporter=verbose
cd "$RUNNER_TEMP/research-repair"
measure repair-cpu-limited docker run --rm --cpus=0.40 -e NO_COLOR=1 -v "$PWD:/repo" -w /repo node:22-bookworm ./node_modules/.bin/vitest run --maxWorkers=1 "$test_file" -t "$pinned_cases" --reporter=verbose
exit "$failed"
