# Synthetic clip-range PostgreSQL verifier

The [clip-range verifier](../../scripts/test-clip-range-postgres.mjs) runs the
[catalog integration test](../../packages/catalog/src/clip-range-revisions.postgres.integration.test.ts)
against a fresh native PostgreSQL cluster. It checks transaction snapshots,
membership and clip locks, and competing range edits and export requests. It
does not download video, render clips, transcribe audio, or contact a provider.
The [package scripts](../../package.json) register it as
`test:clip-range:postgres`, separate from the clip-range mutation verifier.

## Safe reproduction and setup

Use a clean, disposable Linux checkout of the commit under investigation, as a
non-root user, with Node 22 (the hosted version), the locked dependencies and
installed PostgreSQL server/client binaries. Prefer the
[verifier supervisor](../../scripts/run-verifiers.mjs) to the direct package
script:

```sh
npm ci
npm run test:verifiers -- --only test:clip-range:postgres
```

The runner detects PostgreSQL under `/usr/lib/postgresql`. If necessary, set
`VERA_RANGE_PG_BIN` to the actual installation's bin directory (containing
`initdb`, `pg_ctl` and `createdb`). The supervisor allowlists child environment
variables, including that override, but not configured database URLs or provider
and cloud credentials. Do not supply a pilot or production URL or manually
enable schema creation against an existing database.

The runner:

1. Refuses root, checks for `initdb`, and selects a free loopback TCP port
   (released before PostgreSQL starts).
2. Creates a fresh `vera121-pg-*` temporary directory and initializes its
   `data` subdirectory with UTF-8, no locale and user `vera_range_test`.
   Trust authentication is only for this disposable fixture. PostgreSQL listens
   on `127.0.0.1` with a socket directory inside the temporary root and writes
   `postgres.log` there.
3. Creates `vera49_test_range_revision` on that port and supplies its fresh URL
   and the schema-create opt-in flag to the selected Vitest file. The test
   independently requires both opt-ins, a loopback host and a
   `vera49_test_` database name prefix. It rejects an existing public table
   before applying cloud migrations.

## Synthetic data and what is asserted

The test uses two independent PostgreSQL pools and connection-affine catalog
clients, an in-memory transcript object store, generated owner/project and
track/segment/token identifiers, fixture video metadata, notes and idempotency
keys. The initial clip is a manual player-time range without a transcript;
its source and export bounds are the same one-second interval. Separate race
projects use synthetic English transcript selections, word timing and language
evidence. They create a logged export, simulate worker registration and
delivery, and record a synthetic provider-unconfigured failure with source
cleanup marked `not_started`. No actual worker renders or acquires media.

The single named integration test checks several scenarios:

- A history read sees one consistent snapshot even when a second client commits
  a revision after the first client reads the clip row. During a subsequent
  save, an independent membership-row lock probe must fail with PostgreSQL
  `55P03` (lock not available). A fresh history read must show the three
  ordered ranges and their clip-version boundaries.
- Both winner orders in a save-versus-retry race are exercised. A separate
  `FOR UPDATE NOWAIT` probe verifies the exact clip row is locked; backend
  blocking information proves the contender actually waits before the winner
  completes. The losing operation must conflict with status 409.
  Save winning leaves the revised range with `not_requested`, an incremented
  range revision, two history entries and no retry child. Retry winning leaves
  the original range queued, one history entry and exactly one retry child
  carrying the parent's selection; another save is rejected while export is
  in progress. Both cases increment the clip version once and preserve the
  failed parent request/job/failure/delivery evidence and expected row counts.
- After the save wins, a further revision with synthetic no-speech attestation
  races new export requests. A same-key contender replays the admitted request;
  a different-key contender conflicts with 409. The test checks the saved
  selection snapshot, exactly one new export request, unchanged old failure
  evidence and no orphan export jobs, then cancels the admitted request.

For illustration only (not the fixture's literal values), suppose range A is
10,000–11,000 ms, B is 12,000–13,000 ms and C is 14,000–15,000 ms.
A read that starts on A must still return A if B commits during that read.
A fresh read after C commits returns A, B and C in order. In a separate
failed-export example, a save from A to B winning against retry leaves B
current without a retry child; retry winning leaves A queued and the competing
save conflicts. Neither outcome rewrites the old failed export's evidence.

## Read the first failure, then the receipt

These are operator triage stages, not distinct exit codes.

| Stage                         | What to inspect                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prerequisites / cluster setup | Root refusal, missing binaries, temp-directory permissions or space, `initdb`, port selection/bind (including a port race), `pg_ctl` startup or `createdb` failure. If Vitest never starts, this is not a failed range assertion. Read the command output and any retained PostgreSQL log.                                                                |
| Fixture safety / migration    | Missing opt-ins can skip the suite; a wrong host/name, existing public tables, connection or migration failure prevents the intended test. Use the disposable runner; never bypass its safeguards.                                                                                                                                                        |
| Assertions                    | Read the first Vitest assertion and stack for the specific snapshot, lock, version, selection, request/history count or preserved-evidence mismatch. An expected `55P03` or 409 inside an assertion is positive evidence, not itself a failure. A missing expected conflict, unexpected error or inability to observe the blocked contender is a failure. |
| Subprocess / receipt          | A spawn error, signal or nonzero Vitest exit fails before receipt validation. A missing or unreadable JSON report, malformed JSON, unsuccessful report or missing/duplicate/wrong-file/non-passing required assertion is a separate failure even if the console looks green.                                                                              |
| Cleanup / supervisor          | Check earlier errors before a shutdown/cleanup error; the latter can obscure the first failure. A timeout, unreaped process group or unverified PostgreSQL shutdown is not a passing run. Retain the evidence and do not kill arbitrary PIDs or delete unverified directories.                                                                            |

The runner limits each PostgreSQL utility command to 60 seconds, with a
30-second `pg_ctl` wait. The Vitest case has a 120-second timeout, and the
supervisor has a separate 15-minute per-script deadline. Do not raise these
limits simply to hide a failed lock or timing assertion.

The [native receipt helper](../../scripts/native-postgres-verifier.mjs) invokes
the explicit Vitest file with one worker and default and JSON reporters. Only
after a successful exit and a report with `success: true` containing exactly
one passing assertion with the expected title in the exact resolved file does
it print:

```text
VERIFIED ASSERTION: keeps a history read on one snapshot and holds membership authority through a save
```

That one title covers all scenarios above. A skipped test, a different passing
test, or the ordinary test gate alone is not native evidence. The
[supervisor's receipt unit tests](../../scripts/run-verifiers.test.mjs) check
that false-green reports are rejected; they do not themselves execute PostgreSQL.

The integration test closes its pools in a finally block. The runner attempts
a waited fast stop if the cluster started or has a postmaster PID file, then
removes its temporary root. A stop error can prevent removal. Under the
supervisor, each child has its own `vera-verifier-*` temporary directory.
The supervisor manages its owned process group and verifies ownership, data
path, executable and loopback identity before stopping a remaining native
cluster; it also checks for detached PostgreSQL processes on Linux. If safe
cleanup cannot be established, it retains scratch, fails the run and marks
remaining selected verifiers `NOT RUN`. Otherwise it can continue after an
ordinary child failure. Neither `postgres.log` nor `native-results.json`
is guaranteed to survive normal teardown, so preserve the console output and
summary rather than relying on those temporary files.

## Hosted evidence

In [Research verifiers](../../.github/workflows/verifiers.yml), pull requests
run the PostgreSQL group on Ubuntu; the nightly run selects mutations, and
manual dispatch runs both groups. The hosted step verifies the expected
checkout SHA, non-root Linux environment and executable PostgreSQL utilities,
then installs locked dependencies in an isolated detached checkout and runs
`npm run test:verifiers -- --group "$VERIFIER_GROUP"`. The workflow has a
180-minute job limit.

For a PR, open Actions → Research verifiers → Verifiers (postgres) →
Run selected group in an isolated checkout. Confirm the logged SHA matches the
candidate, find the `=== test:clip-range:postgres ===` header and exact
`VERIFIED ASSERTION:` line, and check the supervisor summary table for the
`test:clip-range:postgres` row with result `PASS` and exit `0`. Also check
the terminal job result: the supervisor succeeds only when all selected
verifiers pass and the run was not interrupted. The Actions step summary
contains the supervisor table, not the temporary native JSON report. A
failure, timeout, missing receipt or `NOT RUN` row is not acceptance evidence.
The hosted workflow can retain a failed isolated checkout for disposable
runner cleanup rather than remove files under a potentially live process.

The separate [Test / Check workflow](../../.github/workflows/test.yml) runs
`npm run check` and its existing browser checks. Keep that ordinary CI gate
as well as the native verifier evidence; neither substitutes for the other.
