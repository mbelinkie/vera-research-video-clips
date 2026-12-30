# Research production performance budget (#450)

Run on an isolated Linux host with the locked dependencies, Node 22 and locked
headless Chromium. No live service or project data: the production app is built
once, previewed on loopback port 43118, and served synthetic, read-only browser
routes (2,000 mixed sources, 300 quotes and a 30,000-word, three-hour transcript).
The benchmark excludes backend, Internet and actual media latency.

```sh
npm ci
npx --no-install playwright install --with-deps chromium
npm run test:perf
```

The runner invokes the ordinary production build with an explicit metadata
opt-in: `npm run build:web -- --manifest`. The manifest is needed only to
measure the startup closure; no alternate Vite mode or runtime flags are added.
Normal `npm run build:web` (including desktop packaging, the ordinary check
and the refresh benchmark) omits `dist/web/.vite/manifest.json` and clears
any previous measurement manifest. Do not ship the measurement build; rebuild
normally for distribution.

To inspect bundle metrics manually without running the browser or updating
the baseline, use the same production environment as the perf runner:

```sh
TZ=UTC NODE_ENV=production VERA_RUNTIME_MODE= VITE_BROWSER_AUTH=false VITE_MANAGED_RESEARCH=false npm run build:web -- --manifest
node --import tsx --input-type=module -e 'import {measureBundle} from "./tests/perf/budget.ts"; console.log(measureBundle("dist/web"))'
```

Check mode requires a valid committed `baseline.json` and never writes it.
The initial measured baseline, or a deliberately justified change to it, uses
`npm run test:perf -- --update-baseline` on comparable Linux only. Include the
reason, environment, old/new evidence and the new JSON in the PR. No automatic
update or update in CI; a failed build, browser run, invalid receipt or failed
atomic write cannot replace the baseline. The initial tolerance is +25%; an
update preserves the existing tolerance. No invented values.

## Pull requests: head against base

The advisory workflow does not compare hosted runners with `baseline.json`
timings: 52 earlier CI runs put the `transcriptOpenMs` median anywhere from 498
to 863 ms depending on the machine. It compares two builds on one machine:

```sh
npm run test:perf -- --against origin/main
```

- Base is the commit the head branched from (merge base with the given ref), or
  the parent commit when the head is already on that ref. A manual workflow run
  takes the ref as its `base` input.
- The base is checked out to a temporary worktree with its own `npm ci`. Only
  its built `dist/web` is used; the head's harness and fixtures drive both.
- Ten runs per side alternate base, head, base, head. Each run is a new browser
  with five samples. The medians of all 50 samples per side are compared.
- A timing fails when head exceeds base by more than 10% or 20 ms, whichever is
  larger. The 20 ms covers one 16.7 ms paint frame, which is most of the change
  a short timing can show.
- A timing also fails above twice its `baseline.json` value, whatever the base
  did, so small regressions cannot add up unnoticed. Bundle sizes do not depend
  on the machine and keep their +25% budget against `baseline.json`.
- If the base is missing, does not install or build, or cannot be driven by the
  head's harness, the job fails as "Not compared". That is neither a pass nor
  evidence of a slowdown. The head's own limits are still checked.

The sample count and margin come from eight CI runs of unchanged app code on
three processor models (December 2026). The largest difference between two equal
builds in any group of consecutive pairs was:

| Pairs | transcriptOpenMs | sourcesColdMs | transcriptEndScrollMs |
| ----: | ---------------: | ------------: | --------------------: |
|     1 |             7.4% |          7.3% |       48.1% (16.6 ms) |
|     3 |             4.6% |          4.0% |       32.3% (16.1 ms) |
|     5 |             2.9% |          3.1% |         1.2% (0.4 ms) |
|    10 |             2.4% |          1.6% |         0.4% (0.2 ms) |

At ten pairs the 10% margin is about four times the largest difference seen.
Constants are in `compare.ts`; change them only with new measurements.

Without `--against`, `npm run test:perf` still checks one build against
`baseline.json` at +25%. Use that only on hardware like the baseline's.

## Metrics and evidence

- Bundle: sum of gzip level 9 bytes per emitted JS/CSS file, recursively from
  fresh `dist/web`, including lazy chunks and excluding maps and other assets.
- Startup JS: the union of static imports from every JS entry in the Vite
  manifest and both immediate runtime boot alternatives of the HTML dispatcher
  (hosted and desktop). Count each physical emitted JS file once. Arbitrary
  dynamic imports are deferred, including the PDF viewer and its lazy data.
  This is a conservative union across shipped modes, not a per-session transfer
  measurement. Missing manifest/boot roots or invalid startup outputs fail
  closed. Startup and overall JS have independent limits; the deferred
  difference is informational only.
- Five serial fresh contexts at 1280×800, DPR 1, en-US, UTC. Node monotonic time
  includes browser-driver and local stub overhead; median of five positive raw
  samples per timing, no outlier trimming.
- Cold Sources: navigation to populated exact first page, counts and paint.
- Sources filter: one fill of late-only search term, including debounce, actual
  request and settled expected rows/paint.
- Transcript open: source click to visible first words and paint.
- End scroll: one direct jump on the actual transcript scroll container to the
  final visible word/paint.
- Next match: Ctrl+F, query and first match are setup; time Enter to distant
  second match, correct count, exact stub seek, visible word and paint.
- Threshold: unrounded current value <= baseline × (1 + tolerance). Display
  rounding is not used for decisions.

Every invocation retains a unique ignored `out/perf/run-*` evidence directory
with subprocess statuses, raw receipt (if completed), comparison JSON and
Markdown table, and Playwright failure diagnostics. Environment and reference
runner appear in the table report; compare like-for-like Linux runs, not Mac
or noisy concurrent jobs. The separate advisory workflow runs the base
comparison above and can be rerun on the same SHA; it uploads evidence even on
failure.

For acceptance retain three consecutive local tables and three CI tables at
the same PR head without updating between runs. For each of the five timing
metrics compute spread = (max of three medians − min) / median of those medians;
each must be strictly below 15%. Retain all raw samples as well. In a disposable
checkout prove a real one-second Sources render slowdown exceeds the budget,
then restore the exact code and confirm green without updating the baseline.
Record measured findings on #450. These checks are separate from the ordinary
`npm run check` and must not be inferred from unit tests or workflow syntax.

## Baseline provenance

The committed `baseline.json` was measured by `npm run test:perf -- --update-baseline`
in a Claude Code cloud session on Linux 6.18.44-fc / x64 / Intel Xeon @ 2.10GHz,
Node v22.23.2, Chromium 151.0.7922.34 (the `runner` field in the file). CI
refuses baseline updates by design. GitHub-hosted runs use its timings only for
the ceiling of twice the baseline, and its bundle sizes with the +25% tolerance.
Refresh it from comparable hardware in a PR that says why; never loosen the
check. At 1280x800 the transcript pane extends
below the window fold, so the end-scroll metric checks the last word within the
transcript scroller, not the window.

### Bundle change for PDF sources (#85)

`jsGzipBytes` moved from 337,616 to 2,387,755 (gzip-9 sum of `dist/web/**/*.js`,
same lockfile; bundle bytes do not depend on runner hardware, so only that
field changed and the timing metrics keep their original Linux reference).
All of the growth is lazy: PDF.js loads in its own chunk only when a PDF source
opens (about 139 KB), and its CMaps (about 1.07 MB), standard fonts (about
0.62 MB) and JBIG2/OpenJPEG/QCMS decoders (about 0.21 MB) load one file at a time,
only when a PDF asks for them. They ship as inline JS modules because the desktop
`rvc:` renderer scheme does not support `fetch`. The initial Sources load is
unchanged.

### Independent startup budget (#549)

Measured on Linux x64 with locked dependencies, Node v22.23.2 and zlib
1.3.1-e00f703, using the production perf environment (UTC, production,
managed runtime disabled, VITE_BROWSER_AUTH=false, VITE_MANAGED_RESEARCH=false).
The build source was commit c083cee37ff0b8022496be23dbc1b2c1fe44831b.
The manifest's index.html entry immediately imports both hosted-main and
desktop-main; their static closures share the dispatcher, JSX runtime and
project-governance chunks. The five unique startup files total 351,181 gzip-9
bytes. The independent recursive walk found 192 JS files totaling 2,386,969
bytes (2,035,788 deferred); PDF workspace and all 187 PDF-related manifest
records were outside startup. Current CSS was 13,896 gzip bytes. Only the new
startup reference is added: the existing overall JS (2,387,755), CSS (13,139),
five timings, original reference identity/environment and +25% tolerance are
unchanged. The startup limit is 438,976.25 bytes; the overall JS limit remains
2,984,693.75 bytes.

### CSS reference refresh (#881)

The previous 13,139 gzip-byte CSS reference (16,423.75-byte limit) predates
the merged YouTube Search and Check and add panels (#776, PR #823,
merge `10b1930d`). Those are wanted feature styles, not an unused bundle:
the shared `styles.css` grew by 502 lines and 1,344 gzip-9 bytes when
minified in isolation with the locked Lightning CSS 1.33.0 (13,343 to
14,687 bytes). Subsequent desktop PDF and responsive layout changes
(PR #844, merge `268df9e3`) added another 333 gzip-9 bytes to that file.
These per-file numbers explain growth; they are not the production bundle
total. The Linux CI base bundle reported in #881 (runs 51557315606,
51527032232 and 51522197882) is 16,645 gzip bytes. Adopt that measured
CSS-only reference, leaving the existing 25% tolerance, JS references,
timings and their provenance unchanged. The new CSS ceiling is 20,806.25
bytes. No renderer, stylesheet, fidelity reference or comparison logic is
changed. Future growth remains subject to the same budget rule.

### CSS reference refresh (#1018)

The 16,645 gzip-byte reference (20,806.25-byte ceiling) predates the
approved Project settings, Members, archive, Help and saved-page styles
merged since PR #883. Main has almost no CSS budget left. Hosted Linux CI
measurements reported in #1018 on 2026-12-26:

| Build                      | CSS gzip bytes | Run                                                                                                          |
| -------------------------- | -------------: | ------------------------------------------------------------------------------------------------------------ |
| main `f171e47d`            |         20,616 | [51914065934 (base bundle)](https://github.com/mbelinkie/vera-research-video-clips/actions/runs/51914065934) |
| #1012 PDF reader           |         21,815 | [51914065934](https://github.com/mbelinkie/vera-research-video-clips/actions/runs/51914065934)               |
| #1016 keywords in settings |         21,039 | [51917977692](https://github.com/mbelinkie/vera-research-video-clips/actions/runs/51917977692)               |
| #1017 Text / Page picture  |         21,149 | [51918272085](https://github.com/mbelinkie/vera-research-video-clips/actions/runs/51918272085)               |

The local PDF reader repair `14d15e9e` reportedly measured 22,529 total CSS gzip
bytes, including 1,884 in a PDF-only file. The three feature PRs together
are estimated at about 23,500, not a measured combined build. Adopt the
measured main value of 20,616 as the CSS-only reference. Keep the +25%
tolerance, giving a ceiling of 25,770 bytes. All emitted CSS, including
deferred styles, still counts; 25,771 fails. JS and timing references,
their environment/provenance, stylesheets and comparison logic are
unchanged. Feature PRs pick up the reference by merging main after this
refresh, not by adjusting their own budgets.

### CSS reference refresh (#1131)

The 20,616 gzip-byte reference (25,770-byte ceiling) predates the approved
Sound screen (#1075), PDF reader and settings styles. Main itself is now over
the ceiling, so every pull request that merges main fails. Hosted Linux CI
measurements, 2026-12-27:

| Measured with           | CSS gzip bytes | Run (base bundle)                                                                              |
| ----------------------- | -------------: | ---------------------------------------------------------------------------------------------- |
| no PDF reader, no #1075 |         21,812 | [52153963381](https://github.com/mbelinkie/vera-research-video-clips/actions/runs/52153963381) |
| PDF reader, no #1075    |         24,685 | [52154483247](https://github.com/mbelinkie/vera-research-video-clips/actions/runs/52154483247) |
| both (main `6c61bd35`)  |         27,543 | [52155157937](https://github.com/mbelinkie/vera-research-video-clips/actions/runs/52155157937) |
| both (main `18f097ca`)  |         27,543 | [52160561654](https://github.com/mbelinkie/vera-research-video-clips/actions/runs/52160561654) |

Adopt the measured main value of 27,543 as the CSS-only reference. Keep the
+25% tolerance, giving a ceiling of 34,428.75 bytes; 34,429 fails. All emitted
CSS, including deferred styles, still counts. JS and timing references, their
environment/provenance, stylesheets and comparison logic are unchanged.

## Live catalog refresh comparison (#491)

Run `npm run test:perf:refresh` separately on the same isolated Linux runner as
`npm run test:perf`. It uses the existing production-preview route allowlist,
a distinct 300-source/300-quote fixture, and five fresh contexts each for Sources,
Library and narrowed Library. After the first authoritative snapshot and visible
list settle, the Playwright page clock advances one polling interval per sample
to run the existing reader timers together. Each context measures a warm
baseline, an unchanged tick, and a tick after one collaborator addition. The
pre-optimization benchmark required every full snapshot page, including the
terminal empty page. The optimized benchmark requires each complete atomic
compact snapshot, including the narrowed Library snapshot, and rejects any
passive 100-row full-catalog walk. Both use the exact displayed first-page
identities, correct counts, and the Library arrival notice. The benchmark
reports all project request paths, full/compact row counts, exact UTF-8 JSON
payload bytes, and real elapsed time from the first request through the
completed list and two paint frames. The timing excludes the quiet boundary
check unless further traffic is observed.

The `REFRESH COST` JSON contains the raw samples; `REFRESH COMPARISON` contains
the nine median/max summaries and the exact limits derived from the unmodified
#481 baseline. #481 did not measure refresh itself: its Sources-filter metric
plus the committed tolerance is the engineering comparison for warm list work;
the cold Sources limit is also reported for context. A median above the filter
limit is a failing comparison requiring changed-only refresh work. Do not
rebaseline #481 or interpret synthetic local browser results as real backend
latency. Retain the logs, runner environment, exact SHA and measured values in
the PR. If no production refresh code changes, the same measured mechanism is
both the before and candidate mechanism; otherwise rerun the identical workload.

The first completed pre-optimization receipt (SHA
`5dfda582b4698499060d83d5a73d7bb6be0b2d39`) showed repeated full catalog
bodies in all nine scenarios. Its raw timestamps also showed independently
scheduled project readers spanning more than one polling interval. The reported
wall span includes scheduling delays after the first request. Use the raw row
and byte totals when comparing that receipt with the current benchmark.

## Project switching comparison (#700)

Run `npm run test:perf:switch` on isolated Linux with the locked dependencies.
This is independent of the original performance budgets and refresh test.
It uses the real hosted production preview with two generated 2,000-source,
300-item projects, separate project and row IDs, and one synthetic user whose
roles differ (Producer/Viewer). No service, actual account or external data is
contacted. Each of five fresh contexts per delay condition opens Alpha from
Home, switches to never-opened Beta, switches back to each warmed project,
back-switches while an Alpha Sources response is held, and reopens Alpha from
Home. A stale Beta Home row is then refused with a synthetic membership 403.
The refusal must not trigger Beta catalog reads or choose another project.

The receipt reports wall time from the Playwright action invocation through
correct first-page IDs and a paint opportunity, then through a real Library
navigation with correct first-page IDs and enabled search. These include
browser automation overhead. API paths, methods, statuses, request counts,
settlement timestamps, and UTF-8 **fixture JSON payload** bytes (not compressed
wire bytes) are recorded, with canceled requests distinguished from completed
ones. Request totals include the Library action and settling reads. The race
case includes both attempted switches' requests; the timer begins at the
back-switch. The held response is released only after Beta has painted, and
its handler must finish before rechecking Beta. Delay-free and 150 ms per
catalog read conditions have separate nearest-rank p50/p95 summaries. The
refusal has its own wall-time records, not a fabricated first-page latency.
Retain the attached `project-switch-receipt` JSON, command logs, pinned SHA,
runner identity, and compare like-for-like with the same fixture. Do not infer
real backend latency or a speedup merely from passing identity assertions.
If no independently owned measured redundancy is demonstrated, leave shared
navigation and authorization intact and report the baseline without an
optimization claim. Cross-app handoff and native desktop are out of scope.

## Library image workload (#699)

In a fresh pinned Linux checkout with locked dependencies, Chromium and the
bundled Inter font installed, run the focused checks in this order:

```sh
npm exec --offline -- vitest run --maxWorkers=1 apps/web/src/library-thumbnail-visibility.test.tsx apps/web/src/lifted/library-row-values.test.ts
npm run build:web
npm run fidelity:gate -- --region research.library.row,research.library.detail.still --viewport 1280x800,1024x768
npm run test:perf:images
```

The explicit normal web build is required before fidelity: the app host serves
`dist/web` and a clean checkout or successful typecheck does not create it.
The image benchmark then builds its pinned baseline and candidate separately
with identical performance-preview flags. Run both variants under the same
validation slot, using generated pictures only. Retain both
`IMAGE_PERFORMANCE_RECEIPT` records from stdout; a unit-only result is not a
browser measurement, and pending design regions are not visual approval.

## Long-session soak (#698)

Opt-in, separate from the five-fresh-context benchmark and its baseline:

```sh
npm run test:perf:soak
```

Run in an isolated Linux production-preview checkout with locked Chromium.
One page and context complete 100 source-open / transcript Find / stub
play-pause / source-close / visibility / Library photo / Home cycles. The
existing synthetic large project is reused; the scoped Library visit
acknowledgement, revision-aware quote detail and generated quote PNG are
additional soak-only fixture routes.
External HTTP and WebSockets fail closed. This is not a live media or
backend test. Hidden/visible events exercise the app policy, not actual OS
background throttling. Sampled hidden and disposed intervals cross the
four-second polling tick in real time.

The raw JSON in Playwright output includes every cycle's timings, native
Chromium DOM/listener counts (including detached nodes), active timer IDs,
object URL and stub player lifetime counts, request counts and idle checks,
and post-GC heap when supported. The harness stores no DOM/callback/player
references in its counters; it retains only pending requests and scalar
counts. Warm cycles 6–10 and late cycles 96–100 provide median timings.
Compare same-run Home checkpoints after the warm-up with fixed allowances
for transient DOM/timer noise, strict resource balance and a broad latency
guard; heap checks require substantial persistent growth, not equality.
These are investigative bounds, not a production SLA or a replacement for
the ordinary gate. Preserve partial output on failure and diagnose before
changing a product path or any threshold. Keep picture-cache, playback,
queue and migration changes owned by their existing tickets.

### Active transcript playback (#694)

`npm run test:perf:playback` builds the production web app and runs a separate
Linux Chromium scenario with the unchanged #450 30,000-word, three-hour fixture
and an additional saved video in the same synthetic project. No external
requests or live media are permitted. Only the synthetic clip log endpoint is
writable; it checks the exact canonical publication and selection.

Each of five fresh contexts measures click-to-painted saved open/switch, actual
input-to-seek intent, typed Find-to-painted match count, report-to-painted
playing-word highlight, frame intervals and long tasks at idle and while
playing. The controllable player advances one word per real provider poll; its
poll intervals are reported separately. Distant Find jumps, the exact seek
history, active follow scroll, retained keyboard selection and a synthetic log
receipt, and the distinct second video are correctness assertions. No target
is inferred from a dropped or superseded continuous playback report. The
receipt retains raw samples, median, nearest-rank p95 and worst case; any
missed active-playback target fails the new budget, including a single active
or switched long task of 500 ms or more. A saved open median of 550 ms or more, or a
saved switch median of 500 ms or more, fails it too (#777). The open limit was
500 ms until hosted runners repeatedly measured 509 to 515 ms (#1236). A long transcript draws its first screens before the rest,
so the receipt also reports, without a limit, when the last word is in the page.
This is not a real-provider dogfood check.

Recording continues past the project refresh that logging a clip causes: the
active window closes only after the transcript read in that refresh has finished
and eight more player reports have passed. The unchanged transcript must not be
downloaded there. That count is a target of its own, so a repeated download
fails on any machine, however fast it validates the result.
The original #450 fixture, timing endpoints and budgets remain unchanged.

A second test scrolls the same transcript while playback advances. Playback
crosses the edge of what the window shows, a wheel scrolls further down and
back, and playback catches up with the reader. The text must stay where the
reader left it, each reported word must be highlighted on screen or off, and
following must resume. Wheel response, highlight, frames and long tasks have
the same limits as active playback.

The before and after samples for #694 are in
[docs/evidence/694-playback](../../docs/evidence/694-playback/README.md).

For a paired before/after or slowdown control, use the same #694 harness and
runner, locked browser, fixture, viewport and toolchain against production
`dist/web` from each pinned revision. Run
`node node_modules/playwright/cli.js test --config playwright.playback.config.ts --workers=1 --output <fresh-evidence-directory>`
after each build (do not run a build command from a different revision over the
harness). Retain the complete receipts and failed-test diagnostics. A scratch
negative control that delays playing-word rendering by more than 150 ms must
fail the same budget or continuous-report assertion; restore the scratch source
and confirm the original tree without changing the gate. Record open/switch,
Find, seek, highlight and frame target misses explicitly rather than adjusting
the existing baseline or claiming real YouTube acceptance.
