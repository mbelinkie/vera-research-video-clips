# Transcript creation and reuse — #695

## Reproduce

Use the locked dependencies, generated fixtures and a supported Node version.
No live media, network providers, paid processing or production data are needed.

- Worker fixture: `npm run test:transcript-speed -- apps/worker/src/pipeline.test.ts apps/worker/src/worker.test.ts apps/worker/src/transcript-timing.test.ts`.
- Loopback catalog, worker and shared/local verified reuse:
  `npm run test:transcript-speed -- tests/integration/shared-transcript-store.local.test.ts`.
- Rebuilt Sources, background processing and saved-video Find:
  `npx playwright test tests/e2e/research-catalog.spec.ts -g '#695 admits transcription promptly' --repeat-each=5 --workers=1 --reporter=line,./tests/e2e/transcript-speed-reporter.ts`.
  The dedicated reporter emits all five raw samples, p50/p95 and acknowledgment
  target misses to the durable validation log, separately from the backend.
- Production worker diagnostics are opt-in with `VERA_TRANSCRIPT_TIMINGS=1`.
  They emit only fixed stage names, durations and outcomes, not IDs, transcript
  text, URLs, paths, error objects or credentials.

Use the shared validation slot for heavy integration/browser verification.
The managed loopback result below is from the prior candidate; the browser
command must still pass on the final candidate.

## Generated fixture baseline

Phase 1, Linux Node 24.19.0, candidate following base `4f237ce2`. Five serial
repeats per path and length; two concurrent items in each mixed run. These are
wall-clock measurements for synthetic in-process adapters, not real STT or
provider speeds. Nearest-rank percentiles with this small sample are descriptive,
not a service-level guarantee.

| Fixture length | Path                  | p50 ms | p95 ms | Items/sec |
| -------------- | --------------------- | -----: | -----: | --------: |
| 30 s           | Caption only          |  16.09 |  17.99 |     59.03 |
| 30 s           | STT, align, translate |  32.44 |  33.93 |     30.11 |
| 30 s           | Mixed two lanes       |      — |      — |     51.70 |
| 30 min         | Caption only          | 137.52 | 199.79 |      6.25 |
| 30 min         | STT, align, translate | 237.71 | 280.16 |      4.10 |
| 30 min         | Mixed two lanes       |      — |      — |      6.13 |

Raw observations and per-stage percentile summaries are retained in the ticket
folder as `phase1-transcript-benchmark.json` and
`phase1-transcript-benchmark.log`. Each generated adapter's injected wait is
measured separately; subtracting it from elapsed time is not CPU profiling.
Claim RPC duration is separate from first-claim age (creation to claim, including
admission/scheduling) and retry-claim age (also includes prior attempts/backoff).
Do not interpret either age as an exact queue-only duration. Publication timing
includes encoding, upload grant, uploads and durable finalization; the loopback
fixture measures claim-through-ready visibility and verified reopen separately.

## Before/after operation-count guard

The same two focused regression assertions on unchanged pinned main failed
for the intended reasons (raw `phase1-baseline-red.log`):

| Operation                                                          | Pinned main | Candidate |
| ------------------------------------------------------------------ | ----------: | --------: |
| SRT generation when claimed translation already supplied artifacts |           2 |         1 |
| FLAC duration read on the local-only recognition path              |           1 |         0 |

Only absent artifacts are encoded for upload; cloud admission still reads
duration when required. Caption-first avoids unnecessary media/STT, and
caption retry and recognition fallback retain their existing safety boundaries.
The benchmark asserts per-path provider invocation counts, including zero
unnecessary stages. No provider ordering, paid policy, authorization, queue
concurrency or publication transaction is changed. No cross-attempt reuse of
partial media is introduced. Baseline wall-clock speedup is not established;
these are demonstrated redundant-operation reductions.

## Remaining verification and authorized follow-up

Initial controlled-fixture acknowledgment target: **p95 < 500 ms**. The
loopback fixture reports actual acknowledgment, five verified reuse requests,
five warm cache reopens, provider counts and explicit target misses. The browser
fixture records acknowledgment and progress while Find/seek works on a different
saved video before the background job completes.

Managed Linux Node 24.19.0 at `a98547a6`: worker benchmark and loopback
commands passed. Loopback acknowledgment p95 was 120.00 ms (2 samples),
verified reuse p95 59.86 ms (5 samples), warm cache reopen p95 22.84 ms
(5 samples), and claim-through-ready 246.99 ms (1 sample). Both measured
acknowledgment targets were met; provider counts remained 1 metadata, 1
caption discovery and 1 acquisition across reuse. The browser test timed
out in all five repetitions on the legacy Back to Sources selector, after
background progress and saved-video Find/seek assertions. The rebuilt video
header exposes `← Sources`; the corrected test still requires all five
completed timing samples and reports target misses. Repeat exact-SHA managed
verification; no browser target result is established yet. The normal aggregate
gate and independent final-head review remain required.

External bottlenecks still include caption discovery/download, media acquisition,
recognizer/model startup and inference, alignment, translation, network transfer
and queue contention. A separately authorized benchmark should use representative
30-second and 30-minute captioned and uncaptioned media, documented hardware,
providers, language and cache state, and repeat each condition with queue/load
recorded. Proposed targets for that later review (not observed or approved):
warm verified reopen p95 < 500 ms; caption-only end-to-end p95 < 10 s on a
controlled network; uncaptioned STT/alignment/translation end-to-end real-time
factor <= 1 (elapsed divided by media duration). Record actual wall-clock p50/p95,
provider time, queue time, publication and misses; do not change provider policy
or concurrency merely to achieve a target.
