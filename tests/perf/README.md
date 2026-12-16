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

Check mode requires a valid committed `baseline.json` and never writes it.
The initial measured baseline, or a deliberately justified change to it, uses
`npm run test:perf -- --update-baseline` on comparable Linux only. Include the
reason, environment, old/new evidence and the new JSON in the PR. No automatic
update or update in CI; a failed build, browser run, invalid receipt or failed
atomic write cannot replace the baseline. The initial tolerance is +25%; an
update preserves the existing tolerance. No invented values.

## Metrics and evidence

- Bundle: sum of gzip level 9 bytes per emitted JS/CSS file, recursively from
  fresh `dist/web`, including lazy chunks and excluding maps and other assets.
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
or noisy concurrent jobs. The separate advisory workflow runs once per PR
invocation and can be rerun on the same SHA; it uploads evidence even on failure.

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
refuses baseline updates by design, so the GitHub-hosted runner is compared
against that reference with the +25% tolerance. If the hosted runner is
systematically slower, refresh the baseline from comparable hardware in a PR
that says why; never loosen the check. At 1280x800 the transcript pane extends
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
