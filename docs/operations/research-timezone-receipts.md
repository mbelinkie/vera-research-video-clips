# Research time-zone CI receipts

Pull requests run these tests once, in New York time, in the required Check's
**Core checks** job. The **Time zones** workflow runs `npm run test:timezones`
in UTC and Pacific/Chatham every night on `main`. It is advisory. For a change
that depends on time zones, start it by hand on the branch:
`gh workflow run timezones.yml --ref <branch>`.

In GitHub Actions, open the **Time zones** run for the commit under
investigation, then the **Run non-e2e Vitest tests in UTC and Pacific/Chatham**
step. Each zone starts with a `TZ=` heading.

## Where the evidence lives

For each zone the runner creates two files in a temporary directory:

- `zone-N.json`: Vitest's JSON report of test counts, suites and named assertions.
- `zone-N.json.guard.json`: supplemental receipt with the run-end `reason`,
  `unhandled` error count, `suiteErrors` (module and nested-suite errors),
  `modules` count and `known` file/name pairs for precisely matched exceptions.
  This reporter does not write actual assertion values or unrelated error payloads.

`N` is the zero-based zone index. The runner validates the main report first,
then the guard, including agreement between its module count and the main
report's result count. Both are required. The runner removes the temporary
directory in its `finally` block; the current
[Time zones workflow](../../.github/workflows/timezones.yml) has no receipt
artifact upload. Use the retained step log, final summary table and
zone-prefixed diagnostics, not a downloadable receipt. A canceled, timed-out
or setup-failed job may never produce the summary.

## Read the result, not just the failed count

- **Named assertion failure:** look below the table for the zone, suite path
  and full test name. Inspect the matching failure in the preceding Vitest log.
- **Missing or invalid receipt:** an absent, unreadable, malformed or
  inconsistent report/guard fails the zone. Inspect the receipt diagnostic and
  preceding output. A missing or invalid main report leaves counts as `?`;
  a valid main report can retain counts even when the guard is missing or invalid.
- **Suite/load failure:** a failed suite without a failed assertion is reported
  as `suite/load failure (no failing test name)`. Check collection, imports,
  module setup and hooks in the preceding output.
- **Unhandled, module/nested-suite or interrupted run:** the supplemental
  guard detects these even when no named assertion fails. The combined
  guard diagnostic does not identify which underlying error occurred; inspect
  the preceding Vitest output. Spawn failures, signals, empty test sets and
  unexpected child exit statuses can also fail the zone.

The Skipped column combines pending and todo counts. Neither zero failed
assertions nor a zero child exit status alone proves success. The overall
runner exits 1 if any zone has a problem, otherwise 0.

`KNOWN` is a narrow, temporary exception for specifically authorized Chatham
fixture assertions pending #276. It requires the exact recognized assertion
differences, matching zone/file/test identities and consistent receipts, the
expected child failure status and no other run problems. A `KNOWN` row can have
nonzero failed counts; a printed `KNOWN` detail can also accompany a `FAIL`
row. Use the row's result, not the presence of that word. New failures in the
same file or zone are not authorized. See the
[Producer authorization in #447](https://github.com/mbelinkie/vera-research-video-clips/issues/447#issuecomment-7739962408)
and the runner for the current exception list and exact checks.

## Synthetic example

Suppose UTC has one passing assertion and no failed assertions, but its
supplemental receipt records an unhandled error. The fictional guard is:

```json
{
  "reason": "failed",
  "unhandled": 1,
  "suiteErrors": 0,
  "modules": 1,
  "known": []
}
```

With child exit status 1 and the other zone passing, the runner's summary
would look like this (elapsed times invented; preceding Vitest output omitted):

```text
Time zone | Result | Passed | Failed | Skipped | Seconds
UTC | FAIL | 1 | 0 | 0 | 0.1
Pacific/Chatham | PASS | 1 | 0 | 0 | 0.1
[UTC] Vitest unhandled, suite, or interrupted run error
[UTC] exit status 1
[UTC] Vitest reported failure
```

The overall runner exits 1 despite the zero failed assertion count. The JSON
above illustrates the receipt; it is not itself printed in the Actions log.

For the exact rules, use the checked-in
[runner](../../scripts/test-timezones.mjs),
[supplemental reporter](../../scripts/timezone-guard-reporter.mjs) and
[synthetic runner tests](../../scripts/test-timezones.test.mjs).
