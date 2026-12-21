# Research live-arrivals CI triage (#276)

The [Test workflow](../../.github/workflows/test.yml), job **Signed-in browser tests** (part of the required **Check**), step
**Signed-in Research #276 live arrivals (PGlite)** runs
`npm run test:research-276:ci`. This is synthetic signed-in collaboration
coverage for [#276](https://github.com/mbelinkie/vera-research-video-clips/issues/276),
not native PostgreSQL acceptance or production performance evidence.

## Four required cases

The [browser suite](../../tests/e2e/browser-auth.spec.ts) uses the describe
title `Research #276 live arrivals`. The
[report verifier](../../scripts/research-276-report.mjs) requires these exact
case titles, each once:

| Exact case title                                                                                        | Named timing receipts | What the browser checks                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------- | --------------------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| open video receives another member's clips without disturbing draft; hidden observer sends no refreshes |                     1 | Another member's clip and attribution appear; selected transcript text, Topics value, input selection, focus and scroll survive. A third member's clip stays out of the hidden observer's list until visibility/focus returns; the original draft survives again.                                                                                                                                                      |
| Library arrivals Show targets the exact record and preserves docked detail across page churn            |                     0 | Initial and self-save snapshots do not announce an arrival; Show focuses the exact collaborator record and marks it New without replacing wide docked detail, even as page membership changes. The scroll anchor moves at most 2 px; detail survives held responses to hide/edit changes. Compact Show closes detail and focuses the exact record; returning to a known item through filtering does not reannounce it. |
| open audio selection list refreshes while its name and bounds remain unsaved                            |                     1 | Another member's saved selection and attribution appear; the unsaved name, In/Out values and Out field focus stay unchanged.                                                                                                                                                                                                                                                                                           |
| open still source receives a collaborator crop without resetting selected still or draft                |                     1 | Another member's crop and attribution appear; the original still stays selected and the unsaved title and focus survive.                                                                                                                                                                                                                                                                                               |

Library is mandatory even though it produces no `live-arrivals` attachment.
It has its own browser assertions and timeouts, not a verified `arrivalMs`
receipt. Three receipts without the Library pass are not acceptance.

## Read the timing receipts

The [CI wrapper](../../scripts/test-research-276-ci.mjs) runs Playwright with
the auth config, suite grep, one worker and line/JSON reporters. A zero child
exit alone is insufficient. The verifier requires no runner errors, all four
exact cases under the named describe, a passing spec with exactly one
`chromium-auth` test, expected status `passed`, actual test status `expected`,
and exactly one result with status `passed`. Skipped, expected-failing,
flaky, retried, missing, duplicate or unexpected cases cannot count as a pass.

Video, audio and still must each have exactly one attachment named
`live-arrivals`; Library must have zero. Other attachment names do not count.
The named attachment must have content type `application/json` and an inline
base64-encoded string body that decodes to JSON, not a filesystem path.
Each decoded receipt must contain:

- `arrivalMs`: finite numeric milliseconds, from 0 through 10,000 inclusive.
  The clock starts after the fixture has observed the successful save and
  checked its source/creator identity, and stops after the observer sees the
  new row or count and the attribution. It includes browser waiting, not the
  preceding POST latency or the whole test duration.
- `savedId` and `creatorId`: nonempty strings for the saved record and its
  creator, taken from the save response. The verifier checks their shape,
  not their identity or UUID format; the browser checks the actual response
  and attribution. The still fixture uses Alice as the collaborator.
- `preservedDraft: true`: emitted after the browser's preservation assertions
  pass. The report verifier requires the literal boolean, not a truthy value.
- For video only, `hiddenRequests: []`: the observer makes no new matching
  project GET requests while synthetically hidden, from the request-count
  snapshot through the third member's save and a nine-second wait. The
  tracked paths are items, sources, item-count, source-counts, members,
  youtube-details and discussion. This does not assert zero network traffic
  of every kind.

The video receipt measures the first visible collaborator arrival; resumed
arrival is separately asserted in the browser, not measured by a second
receipt. The video producer also includes a `visibility` explanation, which
the report verifier does not independently validate. The visibility override
and dispatched events are not physical tab switching. The ten-second bound
is a synthetic test budget, not a service SLA.

### Invented example (not run evidence)

One illustrative stdout line, using invented IDs and elapsed time:

```text
EVIDENCE live-arrivals {"title":"open video receives another member's clips without disturbing draft; hidden observer sends no refreshes","receipt":{"arrivalMs":4200,"hiddenRequests":[],"visibility":"synthetic visibilitychange override; not physical tab switching","savedId":"example-clip-001","creatorId":"example-actor-002","preservedDraft":true}}
```

Here 4,200 ms is within the bound, the named draft flag is true, and no
matching hidden GETs are reported. The sample is not evidence that the
browser ran. In a successful real synthetic run, the wrapper prints three
`EVIDENCE live-arrivals` lines only after verification succeeds (do not
depend on their order), followed by:

```text
Research #276: all four named chromium-auth cases passed; three timing receipts verified.
```

## Locate and triage failures

1. Confirm the workflow run and commit SHA. Open the Signed-in browser tests job's exact
   live-arrivals step; if an earlier step failed or the run was cancelled
   before it ran, there is no live-arrivals result to interpret. Design
   fidelity is a separate job.
2. Start at the printed `COMMAND:` and first failing Playwright assertion or
   setup error. A nonzero browser exit stops the wrapper before verification.
   Check the named case, save status/identity, visible row or attribution,
   draft or detail assertion, and (for video) hidden-request assertion.
   Distinguish a timeout waiting for an arrival from a draft regression.
3. If the browser exited successfully but the wrapper fails, read the Node
   assertion/stack: report read/JSON errors, top-level report shape and
   runner errors, wrong/missing/duplicate cases, project/status/retry rules,
   or missing/extra/invalid named receipts are distinct causes. For an
   invalid receipt check its content type and inline body, finite timing
   bound, IDs, draft flag and video hidden-request list. Diagnostic wording
   for malformed top-level reports belongs to
   [#641](https://github.com/mbelinkie/vera-research-video-clips/issues/641);
   consult the verifier at the failing SHA rather than assuming a specific
   error message.
4. Save the relevant job log, exact SHA, case, assertion and observed values
   for follow-up. The wrapper's temporary `report.json` is removed in
   `finally`, including ordinary failure paths; the job step does not
   upload it as a durable artifact. Playwright's auth config retains traces
   on failure locally, but this step does not promise hosted trace uploads.
   Missing receipts or a missing final success line are not proof of a pass.
   Do not relax thresholds, skip cases, add retries or fabricate receipts to
   clear a failing check.

## Safe synthetic reproduction

In an isolated checkout of the failing SHA with the supported Node version,
locked dependencies, built web app and locked Chromium, reproduce the
ordinary CI invocation:

```sh
npm ci
npm run build:web
npx --no-install playwright install --with-deps chromium
npm run test:research-276:ci
```

Use the shared validation-slot procedure for browser work when running under
Conductor; do not launch competing browser/aggregate gates. The wrapper
accepts no arguments and removes `VERA274_NATIVE` and `VERA48_TEST_PG_URL`
from the child environment. The [auth config](../../playwright.auth.config.ts)
starts a fresh loopback HTTPS
[fixture server](../../tests/e2e/browser-auth-server.ts) with a fake identity
provider, temporary object store, generated fixtures and PGlite catalog.
Do not point it at real projects, production credentials, live providers or
a native database. Native #276 acceptance is a separate command and is not
a substitute for this CI step.

For report-verifier-only triage, the
[pure Node tests](../../scripts/research-276-report.test.mjs) can run without
a browser, build or database:

```sh
node --test scripts/research-276-report.test.mjs
```

These tests exercise invented report data and rejection rules; their success
does not establish actual browser arrival timing or draft preservation.
