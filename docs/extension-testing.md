# Testing Chrome capture

Use Chrome for Testing with a disposable browser profile and fresh managed Research projects. The suite uses a loopback Research server, synthetic browser media and a stub for the YouTube IFrame player. The managed server uses its normal YouTube oEmbed lookup for the public demo video ID. The existing #79 check opens the native extension toolbar action on a synthetic signed-in article, cancels once, saves once, and retrieves both saved PNGs by their immutable revisions. The #101 check uses two additional disposable projects and a local synthetic, seekable YouTube-shaped page. It verifies a blank general save, attributed reason creation and editing, two independently timed moments (one without a note), frozen playhead and mode drafts, unavailable and active-ad handling, retry after a committed response is lost, project isolation, the canonical source path/details endpoint, and an empty Library for both sources.

Start managed Research with a new private data directory, then leave that process running while the test executes. From the repository root:

```sh
research_data_dir="$(mktemp -d /private/tmp/vera-research-101.XXXXXX)"
DATA_DIR="$research_data_dir" npm run dev:research
```

Run the opt-in test against that instance. Supply the path to a Chrome for Testing executable that supports the DevTools Extensions.triggerAction command. Use a unique synthetic project name per run.

```sh
VERA_EXTENSION_REAL_CHROME=1 \
VERA_EXTENSION_DESTINATION_URL=http://127.0.0.1:43112 \
VERA_EXTENSION_CHROME_PATH='/path/to/Chrome for Testing' \
VERA_EXTENSION_PROJECT_NAME='Synthetic capture 01' \
VERA_EXTENSION_PAIR=1 VERA_EXTENSION_CREATE_PROJECT=1 \
VERA_EXTENSION_HEADLESS=1 \
npx playwright test tests/e2e/extension.spec.ts --config=playwright.config.ts
```

When the host does not provide Node 24.19.0, the same command can be pinned
without changing the checkout:

```sh
npx --yes node@24.19.0 node_modules/playwright/cli.js test tests/e2e/extension.spec.ts --config=playwright.config.ts
```

The #101 test names its projects `Synthetic capture 01 moments` and
`Synthetic capture 01 isolated`, derived from `VERA_EXTENSION_PROJECT_NAME`.
Use a unique base name with an empty managed data directory. Omit
`VERA_EXTENSION_PROFILE_DIR`; the test creates and removes its own temporary
Chrome profile and never touches a personal profile. `VERA_EXTENSION_HEADLESS=1`
is supported when the installed Chrome for Testing build exposes
`Extensions.triggerAction`.

The fixture pairs through Options and the VERA approval window, then closes every VERA tab. Its staging copy pregrants access only to the synthetic Research host, 127.0.0.1, so the operating system permission prompt needs no automation. The article uses localhost, a separate host. Chrome grants temporary access to that article when its toolbar action runs. The fixture disables browser traces, screenshots and video recording.

For producer acceptance, use the original unpacked manifest, approve its host permission in Chrome, and choose an authorized article and destination project. Check the top picture, the saved passage and its highlight against the original page. Exercise Save page, Save as still, Save audio and Send YouTube. For the video, first save without a timecode, then add and edit a shared reason. Save two different moments, one with a note and one without. Open the receipt to check the reason, both moments and their attribution on the same source. Record the outcome and any failure stage without sharing article text, image bytes, private URLs or credentials.

## Research #275 — synthetic metadata and contributor reuse

For #275 use the disposable **test-only** launcher instead of the normal
managed stack. It creates its own private catalog and starts only the managed
cloud API and Vite proxy, with fixture metadata for the demo video; no worker,
live YouTube metadata, or paid service is involved.

```sh
node --import tsx tests/e2e/extension-managed-fixture.ts
```

With that launcher running, use the Chrome command above with
`--grep 'Research #275'` and a fresh disposable profile. Stop only the fixture
launcher after acceptance. It owns its temporary catalog and child processes.
The two-member HTTPS browser fixture exercises separate authorized sessions,
canonical aliases, the shared job/source, contributor notes, and receipt
navigation against the actual backend:

```sh
npx playwright test --config=playwright.auth.config.ts --grep 'Research #275' --workers=1
```

For the native acceptance pass also supply an explicitly owned, empty loopback
`VERA48_TEST_PG_URL` database with the required `vera48_test_` name. The
fixture refuses an existing populated database. The actual browser acceptance
and native database run are separate from unit tests.

## Research #905: saving a whole page

These tests need no Research server and no display. Each opens its own Chromium with a copy of the extension and a synthetic page whose words have their own background colors, so the saved picture itself shows whether each word is in the right place. The fault tests have a control: the same check on a copy with one safeguard removed must fail.

```sh
npx playwright test -c playwright.long-page.config.ts
```

`save-window.spec.ts` uses the toolbar button and the extension's own permissions. The others run the capture directly, in a copy with wider access. In CI they are the **Whole page capture** jobs of the extended workflow.

## Hosted Chrome capture CI triage

On the [Extended browser tests workflow](https://github.com/mbelinkie/vera-research-video-clips/actions/workflows/e2e-extended.yml)
(#449), select the run for the PR head SHA and attempt, then the **Chrome
extension capture** job. The [workflow definition](../.github/workflows/e2e-extended.yml)
runs on pull requests and manual dispatch, on Linux with synthetic fixtures
only. This extended workflow is not a required check. It is separate from
the required **Check** job in the Test workflow; `npm run check` does not
execute these browser specs.

Unlike the local commands above, the hosted job uses Node 22, locked
Playwright Chromium in headed mode under Xvfb, and
[`playwright.extension.config.ts`](../playwright.extension.config.ts).
That config runs only `extension.spec.ts`, with one worker, no retries and no
web server of its own. The disposable managed launcher owns port 43112;
do not substitute the default Playwright config, a personal Chrome profile,
or a live Research instance.

### Identify the first failing stage

Use the job's step logs and, if available, the report to locate the first
failure. A timeout alone does not distinguish infrastructure from product
behavior.

1. **Runner and setup:** inspect checkout, Node setup, `npm ci` and
   **Install locked Playwright Chromium**. An install failure is not a
   capture verdict.
2. **Managed fixture startup:** the **Capture extension in real Chromium
   against a disposable local fixture** step launches
   [`extension-managed-fixture.ts`](../tests/e2e/extension-managed-fixture.ts)
   and polls the loopback web endpoint before launching Playwright.
   Inspect `e2e-logs/fixture.log`, also printed on `fixture exited` or
   `fixture not ready`. Check port conflicts (43110–43112), private catalog
   setup, cloud health on 43111, web readiness on 43112, and the first
   unexpected child exit or `Fixture service not ready` message. The
   launcher starts only the real managed cloud API and Vite proxy in a
   private temporary directory, with isolated environment and
   [synthetic metadata](../tests/e2e/extension-metadata-fixture.ts), no
   worker or live metadata lookup. It cleans up its own children and
   directory; the workflow's exit trap stops and waits for the launcher.
3. **Browser and extension bootstrap:** the capture step obtains the
   executable from `chromium.executablePath()` and runs the dedicated config
   via `xvfb-run -a` with line, HTML and JSON reporters. Check executable,
   libraries, display, staged manifest and extension service worker/ID
   errors before diagnosing pairing. Later, distinguish a missing source
   tab, unsupported `Extensions.triggerAction`, popup readiness, and
   confirmation failures using the failing operation. The spec reports
   `Chrome did not open <kind> confirmation` with capture status if it can
   retrieve it; inspect that status rather than assuming a browser install
   problem.
4. **Managed pairing and destination setup:** the two #275 tests in
   [`extension.spec.ts`](../tests/e2e/extension.spec.ts) use the real
   disposable managed API. Hosted sets `VERA_EXTENSION_PAIR=1` and
   `VERA_EXTENSION_CREATE_PROJECT=1`. In `pairThroughOptions`, check Options initialization,
   the approval window, the eight-digit code and both Connected statuses
   (including Check connection). In `ensureProject`, check the Create a
   project form and Created project confirmation. These failures precede
   capture/save assertions; do not bypass them by seeding a real connection.
5. **Capture assertions:** inspect the failing test name, source line and
   expected/actual values. The two managed tests check authenticated quote
   capture, immutable PNG retrieval, page reuse, YouTube playhead, attributed
   reasons and moments, retry and project isolation. The five #95 tests use
   the separate [`extension-fixture.ts`](../tests/e2e/extension-fixture.ts)
   HTTP server on an ephemeral loopback port for synthetic source pages and
   stub project/capture endpoints. The managed tests also use that server
   for synthetic article content, but the #95 tests use its stub destination
   and a fixture-only preseeded connection instead of real managed pairing.
   Their assertions cover long document and nested scrolling, short-page
   fallback, mismatched seams, passage pixels, rectangles, scroll and
   selection restoration. A failing receipt or pixel assertion is not
   automatically an infrastructure failure.
6. **Report completeness:** after a successful capture step, **Every
   extension test ran** checks the JSON report with:

   ```sh
   jq -e '.stats.expected >= 8 and .stats.skipped == 0 and .stats.unexpected == 0 and .stats.flaky == 0' test-results/extension.json
   ```

   The current inventory is two managed tests, five #95 tests and one #743 print capability test. A green
   Playwright exit with skipped cases is insufficient; missing or malformed
   JSON, missing stats or a failing predicate is not a passing completeness
   check. This step may not run if the capture step fails. Do not relax the
   gate or infer execution from a test listing.

### Locate and retain evidence

Open the run Summary and download **extension-report** under Artifacts if
present. **Upload the Playwright report** is attempted on non-cancelled runs,
with 14-day retention and warnings for missing files. Its configured paths
are:

- `playwright-report` (HTML report configured at
  `playwright-report/extension`).
- `test-results` (JSON report at `test-results/extension.json`).
- `e2e-logs/fixture.log` (managed fixture stdout and stderr).

Use the Actions step logs if the artifact or an individual report is missing.
Early setup or fixture failures may precede report creation; cancellation,
upload failure or expiration can leave no archive. The spec disables
Playwright traces, screenshots and video recording. Capture PNG bytes are
checked within the tests, not promised as separate uploaded artifacts.

Record the head SHA, run/job/attempt, first failed step, test name and source
line when applicable, redacted error and fixture readiness evidence, and JSON
stats if produced. For a synthetic Linux reproduction, use the same disposable
launcher, locked browser, environment flags and dedicated config from the
workflow, not the normal managed stack or the Producer acceptance procedure.
Keep credentials, personal profiles, private URLs, research data and raw
capture payloads out of triage records.
