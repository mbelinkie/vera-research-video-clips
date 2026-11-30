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
  measure "$revision-catalog" npx --no-install vitest run --maxWorkers=1 packages/catalog
  measure "postgres-$revision" env "VERA49_TEST_PG_URL=postgresql://fixture@127.0.0.1:$PG_PORT/vera49_test_$revision" VERA49_TEST_PG_ALLOW_SCHEMA_CREATE=1 npx --no-install vitest run --maxWorkers=1 packages/catalog/src/membership.postgres.integration.test.ts
done

node_image=node:22-bookworm@sha256:7c400d78797d8cbe3f6bb21d2227b86af4cd24b0014cc9f62ff989cc16de988e
docker pull "$node_image"
docker run --rm "$node_image" node --version
for revision in base repair; do
  cd "$RUNNER_TEMP/research-$revision"
  measure "$revision-cpu-limited" docker run --rm --cpus=0.40 -e NO_COLOR=1 -v "$PWD:/repo" -w /repo "$node_image" ./node_modules/.bin/vitest run --maxWorkers=1 "$test_file" -t "$pinned_cases" --reporter=verbose
done
exit "$failed"
