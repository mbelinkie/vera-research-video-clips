# R716: caption-first publication and timing handoff

## Controlled evidence (2026-12-20)

This is synthetic Linux test evidence, not a measurement of YouTube, Mac playback, or live provider performance. Existing sources are opened in a browser fixture with mocked network and player; the alignment completion is deliberately held until captions are visible. One passing observation, not a percentile:

| Observation                 | Milliseconds |
| --------------------------- | -----------: |
| Open to player observed     |          842 |
| Open to captions observed   |          852 |
| Captions to timing observed |         1965 |
| Controlled alignment hold   |          606 |
| Release to timing observed  |         1359 |

The #716 Chromium case passed (8.8 s total), observed two full reads and two status reads, kept the player mounted, and preserved Find and draft context. The first run failed on an ambiguous text locator matching both visible and accessible status; the corrected exact-visible locator passed without relaxing product assertions. Adjacent #714 and no-publication playback cases passed. Evidence: `phase4-transaction-browser.log`, `phase4-browser-repaired.log` in the ticket folder. These are observation bounds, not paste-to-play measurements.

The real PostgreSQL 16 test used a fresh loopback database, independent connection pools, and a disposable unprivileged Linux user. The four initial scenarios (promote, competing pointer, cancel, reclaim), expanded with malformed base rejection and transactional rollback after event insertion, passed. The same expanded catalog selector passed five PGlite tests. Evidence: `phase4-native-postgres.log`, `phase4-transaction-browser.log`. The expanded five-scenario native verifier, including membership revocation, exact replay manifest and DB constraints, passed on `330e20ccdb3d8777d1e8b8be117f90ea51522888` (one named integration test, 2.25 s; `phase4-mutations.log`). Later commits change only test diagnostics, the mutation runner and this document. Prior phase worker and reader focused receipts were 167 and 175 passing tests respectively, not final-head receipts.

## Remaining acceptance

- Repeat #695 worker, shared-store and five-repeat Chromium benchmark. The first shared-slot attempt exited 75 without executing tests (`phase4-benchmark.log`); it is not a benchmark failure or a pass.
- Mutation evidence: on `330e20cc`, all 22 independent mutants made the selected tests fail, with nine baseline tests passing before and after restoration. The runner exited 1 because the base-active mutation failed at the pending timing receipt rather than matching its initial error pattern. On `8bb21487`, the diagnostic-only repair and added source-cache/selection-predecessor mutations all failed at their specific assertions; three baseline tests passed before and after, runner exit 0. Both detached checkouts were clean after restoration. Logs: `phase4-mutations.log` and `phase4-mutations-repair.log`. A single complete sweep on the final exact SHA, independent immutable-publication/concurrency review, standard preflight and unchanged `npm run check` remain pending before protected delivery.
- Actual Mac live measurements (paste to audible/visible playback, cold captions, and caption-to-word timing) remain **unavailable**. #270 Mac worker installation/provider readiness and #489 hosted YouTube CSP are open; the Mac bridge trust window is inactive and no authorized live fixture/test project was established for this execution. No live provider, production data, paid services, or native deployment was exercised. No actual p95 or target claim is made (3 s playback / 10 s cold captions targets remain to be measured).

## Rollout and invariants

Migration 0091 preserves existing uploads as `standard`, adds phase-keyed grants and pins checkpoint/upgrade immutable version IDs and attempts. Deploy migration before the compatible API, then upgrade worker/client. Caption base publication keeps its job and lease alive; only an independently verified exact, complete acoustic successor may replace it via active-pointer CAS. Reclaim uses the verified checkpoint rather than downloading the base again. Old readers retain the standard response shape; opt-in readers poll pending timing receipts and independently verify a successor before preserving draft context. No previously saved clip pin is rewritten. A terminal alignment failure leaves valid base captions available.
