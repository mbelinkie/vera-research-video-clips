# Capture-crop verifier: reading failures

The capture-crop sensitivity verifier checks whether existing synthetic tests
detect deliberate removal of guards around cropping a saved capture picture.
It tests unchanged code first, temporarily applies one mutation at a time,
restores the file after each attempt, and retests the restored code.

Sources: [mutation verifier](../../scripts/test-capture-crop-mutations.mjs),
[baseline helper](../../scripts/capture-crop-baseline.mjs) and
[baseline helper tests](../../scripts/capture-crop-baseline.test.mjs).

## Identify the failure stage

The verifier prints the candidate SHA and, for each successfully parsed selected
test result, an `EXIT` line with the process exit code, elapsed milliseconds,
test title substring and selected test status. The three excerpts below are
invented examples, not actual run receipts. Times and error details are
illustrative.

### 1. Initial baseline fails

```text
Candidate SHA 1111111111111111111111111111111111111111
EXIT 1 elapsedMs 420 preview failures, stale retry and late role/source switch at 1280x800 failed
Error: Baseline failed: browser
browserType.launch: Executable doesn't exist
```

All six selected tests must pass on unchanged source before any mutation.
The baseline helper requires process exit 0 **and** selected status
`passed`. A skipped test or disagreement between exit and status fails.
The error identifies the suite key and includes the first nonblank string
from the selected test's messages, if present, limited to 4,000 characters.

Start with the unchanged test at the logged SHA. For the example above,
check the managed runner's locked Chromium installation and provisioning.
For an assertion failure, inspect the corresponding synthetic fixture and
test. Do not diagnose a surviving mutation or relax an assertion to get
past this stage.

### 2. A mutation survives or is not proved rejected

```text
EXIT 0 elapsedMs 210 selects only an unambiguous role passed
unambiguous capture role { code: 0, status: 'passed', messages: [] }
Error: Mutation was not rejected by an assertion: unambiguous capture role
```

All initial baselines passed. The selected test still passes with the
mutation applied: this is a surviving mutation. Find the named case in
the verifier and trace the exact changed guard to the selected test.
Check whether the synthetic fixture exercises the intended guard and
whether the assertion distinguishes its presence from its absence.

A qualifying rejection requires all three of the following:

- Process exit code exactly 1.
- Selected test status exactly `failed`.
- At least one selected failure message matching the verifier's assertion
  pattern: `/AssertionError:|expect\(.*\)\.|Error: expect\(/s`.

Only then does the script print `REJECTED` with the case label and first
message (which need not be the message matching the pattern). The same
mutation error can mean insufficient rejection evidence rather than a
passing mutant; read the logged result object. A crash, timeout, or
unrelated nonassertion failure is not proof that the guard was tested.
Inspect the actual assertion as well as the mechanical rejection criteria.

The verifier attempts to restore the original file in a `finally` block
even if the mutation test throws. An early failure stops the loop: the
restored baseline loop and final cleanliness check are not reached.
A hard interruption can prevent restoration itself.

### 3. Baseline fails after restoration

```text
EXIT 1 elapsedMs 145 requires writer, matching scope failed
Error: Restored baseline failed: ready
AssertionError: expected false to be true
```

All initial baselines passed and all mutations met the rejection predicate.
The script has restored the source after each mutation and begun the
second baseline loop. The same exit-0-and-passed requirement and error
detail limit apply. The restored test now fails; the entire verifier
fails even though the mutation loop succeeded.

Check the managed checkout against the logged SHA and inspect whether
original file contents, test isolation, fixture state, and runner
resources were preserved. Compare the unchanged selected test in a fresh
equivalent managed checkout if needed. Do not assume the final clean
status check ran or declare success based on the preceding `REJECTED`
lines.

## Find the selected test

The baseline prefixes identify a suite key; mutation errors identify a
case label. The verifier maps each label to one of these keys and selects
a single test by the title substring below.

| Key      | Existing test file                                                          | Selected title substring                                              |
| -------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| api      | [Extension capture API](../../apps/cloud-api/src/extension-capture.test.ts) | crops pinned top and clean passage pixels                             |
| contract | [Still crop contract](../../packages/contracts/src/still-crop.test.ts)      | requires pinned identity                                              |
| target   | [Still workspace values](../../apps/web/src/still-workspace-values.test.ts) | selects only an unambiguous role                                      |
| ready    | [Still workspace values](../../apps/web/src/still-workspace-values.test.ts) | requires writer, matching scope                                       |
| abort    | [Still workspace values](../../apps/web/src/still-workspace-values.test.ts) | drops receipts after abort or replacement                             |
| browser  | [Research catalog browser](../../tests/e2e/research-catalog.spec.ts)        | preview failures, stale retry and late role/source switch at 1280x800 |

The API test uses synthetic in-process HTTP fixtures, not a deployed
endpoint. The browser selection is the 1280x800 case only.

## Recognize preflight and harness errors

A checkout rejection (such as
`Require Conductor's clean unprivileged disposable checkout`) is a
provisioning failure, not a baseline or mutation result.
`Mutation anchor missing or ambiguous: <label>` means the exact
source text was not found exactly once; inspect the named case against
the pinned source rather than counting it as a rejection.

Each selected test gets a fresh JSON report. A spawn error, signal or
missing report produces `No terminal test report for <title>`; invalid
JSON or an unexpected number of selected results also throws before
the `EXIT` line. These errors may have no baseline prefix, even when
they happen during a baseline. Use the preceding log context to locate
the stage. A final `Mutation checkout not clean` is a separate failure
after the restored baselines. The supervisor also checks SHA and
cleanliness around each verifier.

## Reproduce safely and retain evidence

The [Research verifiers workflow](../../.github/workflows/verifiers.yml)
runs PostgreSQL verifiers on pull requests, mutation verifiers on its
schedule, and both groups on manual dispatch. The ordinary
[Check workflow](../../.github/workflows/test.yml) runs the normal
test gate, including the pure baseline helper tests, not the full
capture-crop mutation campaign.

For the helper alone, from the repository root:

```sh
node --test scripts/capture-crop-baseline.test.mjs
```

For an authorized synthetic mutation investigation, use the existing
managed Linux provisioning path (Conductor or hosted verifier workflow),
not a retained worktree. It must supply a clean, detached, exact-SHA
checkout on Linux-local storage under `/tmp/vera-validation-managed-`,
a regular unprivileged user, an assigned `VERA_GATE_EXECUTION`, locked
dependencies installed inside the checkout and the matching Chromium
installation. Follow the workflow's setup for the synthetic fixtures and
tool versions. Once provisioned and admitted, run only the named
verifier from that checkout:

```sh
npm run test:verifiers -- --only test:capture-crop:mutations
```

Use the [supervisor](../../scripts/run-verifiers.mjs) rather than bypassing
its checks or inventing an execution receipt. It filters the child
environment, checks the mutation checkout and bounds process teardown.
Never run mutations in a retained Mac or Linux worktree, as root, against
live services or with real data. Do not delete failed scratch underneath
running processes; follow the managed runner's cleanup procedure.

The selected-test timeout is 180 seconds; the supervisor's per-verifier
timeout is 15 minutes. The `elapsedMs` field is diagnostic timing, not
a pass threshold. The supervisor's summary table reports the script,
group, result, exit and seconds; a `FAIL` or `TIMEOUT` row alone does not
identify a failure stage or prove rejection. Read the full job log under
`=== test:capture-crop:mutations ===`. Retain the candidate SHA, execution
or CI run ID, stage, suite key/title, mutation label if applicable, exit
code, selected status, elapsed time, first relevant error and supervisor
outcome. Record unavailable evidence explicitly and exclude secrets
or private data.
