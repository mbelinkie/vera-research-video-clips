# VERA Research Video Clips

Shared-project research software for resolving English transcripts, navigating YouTube videos by transcript, logging candidate ranges, and exporting editing-ready clips.

The authoritative product and architecture plan is in [`PROJECT_GUIDE.md`](./PROJECT_GUIDE.md). The concise execution map is in [`outline.md`](./outline.md).

The separate authoring companion is
[`VERA Script to Timeline`](https://github.com/mbelinkie/vera-script-to-timeline).
It consumes versioned, authorized APIs and verified artifact descriptors; it
does not share this application's database or depend on this UI. The completed
research-side integration boundary is documented in
[`specs/completed/M6-06-authoring-client-handoff.md`](./specs/completed/M6-06-authoring-client-handoff.md).

## Current project state

As of 2026-08-24, the deterministic core pilot punch list is complete:
PUNCH-001 through PUNCH-008 and PUNCH-010 are implemented and linked to their
verification records in [`specs/completed`](./specs/completed). This includes
language-integrity and corrected-transcript workflows, the VERA Workbench and
canonical project-video worklist, project governance, keyword scans, manual
player-range logging, collaboration/comments, Topics, and immutable authoring
snapshots.

The separately integrated
[`PLATFORM-001`](./specs/completed/PLATFORM-001-youtube-search-source-foundation.md)
foundation adds provider-neutral source identities and official YouTube search
with an explicit candidate-to-preflight handoff. YouTube remains the only
supported ingest/playback platform. TikTok, Instagram, and Facebook are shown
honestly as disabled; no social or AI capability should be inferred from their
adapter seams or fixture-only acquisition spike.

PUNCH-009 remains proposed M8 expansion scope apart from that completed
foundation. Production AWS/Cognito proof, authorized live-source dogfood,
signing/notarization, cross-platform release publication, updates, diagnostics,
and independent QA remain external or later release gates. The bounded
post-punch keyword maintenance, project bookmarks, desktop mention
notifications, and provider-neutral YouTube search foundation are also
complete. No specification is currently active.

The current deterministic verification gate passes with 667 Vitest tests (4
optional skips), 19 Playwright flows, 35 local migrations, 43 cloud migrations,
typecheck, and web/desktop builds. Earlier release evidence also covers the real
30-second foreign-language FFmpeg fixture, Electron Forge packaging, and
packaged SQLite `PRAGMA quick_check`.

## Delivery workflow

Each implementation task has one bounded spec in [`specs/active`](./specs/active)
and one task/thread. The spec names the outcome, affected boundaries, focused
context, non-goals, acceptance criteria, failure states, and verification plan.
Start with narrow tests, then run broader checks appropriate to the risk; review
the full diff and record actual command output before committing.

When work is complete and verified, move its spec to
[`specs/completed`](./specs/completed) with decisions, checks/results, risks, and
commit IDs. Update product documentation only for completed work. External
research belongs in [`docs/research`](./docs/research); create a
[`docs/decisions`](./docs/decisions) record only when a durable architectural
decision needs its own rationale. After two unsuccessful evidence-based
debugging attempts, start a fresh task with the confirmed facts and a focused
reproduction.

For an **opt-in local Mac PostgreSQL/transcript-store pilot** (not friend-facing),
see [the #50 data and backup operator guide](./docs/operations/mac-pilot-data.md)
and [the #53 friends-only hosting runbook](./docs/operations/mac-pilot-hosting.md).
No service installation, live migration or external networking is performed by
the application defaults.

## Prerequisites

- Node.js 22 or newer
- npm 11 or newer
- SQLite 3 for inspection (the application uses Node's SQLite API)
- FFmpeg and FFprobe for media work

PostgreSQL and AWS are not required for the normal development test suite. Cloud migrations run against an embedded PostgreSQL-compatible test runtime, and object storage/queue tests use in-memory adapters.

## Start

### Single-command private Research (Mac)

After `npm install`, start the existing Research web screen, catalog, verified
local-agent cache **and continuously polling worker together**:

```bash
npm run dev:research
```

Open `http://127.0.0.1:43112/`. Paste a YouTube URL into the existing video
field; an immediate one-item project batch checks for a shared version, then
uses the worker to acquire authorized captions or speech recognition, publish
the immutable transcript and load it from the verified local-agent reader.
Click transcript text to seek. Job progress and safe one-sentence failures
appear in the same screen. There is no separate worker command, credential to
paste into the browser, or automatic substitution of demonstration text.
Fixtures are explicitly available only with `?fixture=english-word` or
`?fixture=auto-word-timed` for development tests.

This command runs **only on loopback**, creates an isolated private identity,
project and signed local object store under `~/.vera-research-managed` (or an
explicit private `DATA_DIR`), and stops all four child processes on shutdown.
It does **not** touch the separately configured PostgreSQL Mac pilot or enable
production sharing. The supervisor refuses incompatible ambient settings such
as `OBJECT_STORE_MODE=memory`, `WORKER_MODE=once`, remote hosts or a public
browser mode. The general `.env.example` settings below describe ordinary
development, not a file to source unchanged into the managed launcher.

Provider opt-ins are explicit; without caption acquisition enabled, a new
uncaptioned source terminates with a clear missing-recognizer message instead
of silently showing fixture text:

```bash
# First install yt-dlp on this Mac and confirm rights for the source.
export CAPTION_PROVIDER=yt-dlp
export YT_DLP_PATH=/absolute/path/to/yt-dlp
npm run dev:research
```

For **sources without downloadable captions**, also install `whisper.cpp` and
its local model, then opt into both source-audio acquisition and recognition:

```bash
export CAPTION_PROVIDER=yt-dlp
export MEDIA_PROVIDER=yt-dlp-audio
export YT_DLP_PATH=/absolute/path/to/yt-dlp
export SPEECH_TO_TEXT_PROVIDER=whisper-cpp
export WHISPER_CPP_PATH=/absolute/path/to/whisper-cli
export WHISPER_CPP_MODEL_PATH=/absolute/path/to/ggml-large-v3-turbo.bin
export WHISPER_CPP_MODEL_NAME=large-v3-turbo
npm run dev:research
```

The exported variables must be in the shell that starts npm; editing `.env`
alone does not load them automatically. Do not commit identities or provider
credentials. The audio download is ephemeral, restricted to authorized
sources, and checked for scratch cleanup before publication. Optional foreign
language translation stays **off** unless separately enabled (it uses a
remote billable service); unavailable translation fails terminally. Source
restrictions, missing executables/model, and unavailable videos may still fail.

### Local acoustic word timing

Use the audio acquisition settings above and install Timeline's
`packages/word-timing` in a Python 3.12 environment. Use a package that includes
[worker cancellation](https://github.com/mbelinkie/vera-script-to-timeline/pull/668).
Set `VERA_WORD_TIMING_PYTHON` to the Python executable in that environment.
Configure `VERA_TOOLS_PYTHON` for Silero VAD, `VERA_MFA_COMMAND` for the MFA
Python runtime, and `VERA_MFA_ROOT_DIR` for its installed models.

Captions are never timed as a whole. The worker times only the words of logged
clips, at 4 am local time, one video at a time, and trims each clip to its
measured words; an edge someone set by hand stays. It pauses between videos
when memory is short or the computer is busy, and catches up a missed night
only while the computer is idle. A clip whose words cannot be measured after
three attempts keeps its caption times and stays usable. Only clips from English
captions are timed, not translations.

Timing moves a clip's edges, so footage made before it no longer matches. If a
person made that footage and confirmed its source, the worker makes it again
after the night's timing, in the same place as Authoring's own cuts. It needs
the export source to be on (`EXPORT_SOURCE_PROVIDER=yt-dlp`), tries at
most three nights, and leaves the earlier footage in place.

If the worker reports unconfirmed aligner shutdown, the job audio is kept
under its private data directory in `jobs/transcription-scratch`. Confirm the
job's aligner has stopped before removing that scratch or retrying the job.
The local `.alignment-<job ID>` marker prevents another local attempt from
starting alignment. Restarting the worker clears the marker and that scratch.
The clip keeps its caption times meanwhile.

### Ordinary multi-service development

```bash
npm install
cp .env.example .env
npm run dev
```

### Start the packaged desktop app

Build a fresh unsigned Intel macOS package from the current worktree:

```bash
npm run desktop:package:x64
open "out/VERA-darwin-x64/VERA.app"
# For isolated unified owner acceptance, see docs/operations/unified-desktop-fixture.md
```

Managed sign-in requires the three approved public deployment values to be
exported together when the package is built: `PUBLIC_API_ORIGIN`,
`COGNITO_DOMAIN`, and `COGNITO_CLIENT_ID`. The desktop build embeds those public
connection identifiers in `desktop-config.json`; it never embeds a client
secret. Every build embeds the approved checksum-pinned Whisper model identity
independently. If the cloud values are absent, the app remains usable for local
setup and the approved model download but reports that cloud sign-in is not
configured instead of opening a browser. The current package embeds the
approved low-cost development deployment values. That
single-instance/PGlite/memory-adapter environment enables personal dogfood but
does not satisfy the separate M7-01 production acceptance gate.

The package is written to:

```text
out/VERA-darwin-x64/VERA.app
```

It is an unsigned, unnotarized x86_64 development/dogfood build, not a pilot
release for remote distribution. The last verified package, built under the
earlier name Research Video Clips, has the `app.asar` SHA-256
`ff1e09a0669bfaed15b9c0749800c792137929dbb29a3be8f41f81ee03e73ead`;
rebuilding changes the package and requires recording a new hash.

The default development ports are:

- web: `http://127.0.0.1:43112`
- local agent: `http://127.0.0.1:43110`
- cloud API: `http://127.0.0.1:43111`

The browser's transcription-queue panel connects through the Vite
`/cloud-api` same-origin proxy. Enter the current development bearer credential
there; it is kept only in React memory, then choose one of the projects returned
for that identity. A production web deployment must route `/cloud-api` to the
authenticated cloud API on the same origin (or replace this development
credential panel with the planned OIDC session shell).

Batch input accepts newline-separated URLs/video IDs or a CSV file up to 2 MB.
CSV import uses Papa Parse, asks which column contains the YouTube values, and
copies at most 500 nonempty values into the same editable preflight list. It
does not submit automatically; duplicates and unsupported rows remain visible
for the normal server preflight.

The ingest Search tab uses the official YouTube Data API v3 and is enabled only
when the cloud API has a backend-only key:

```bash
YOUTUBE_API_KEY=server-side-api-key
YOUTUBE_DAILY_SEARCH_LIMIT=100
```

The daily search allowance is shared by all users of the configured key in the cloud database, including pagination, and resets at midnight Pacific time.
Search and preview do not add project records or enqueue processing. Selected
results are reviewed in Check and add, which checks the selected inputs without
creating a batch. The user must explicitly confirm to create it. TikTok, Instagram, and Facebook remain visibly
disabled unless a future deployment configures a qualifying official search
adapter; they are not supported ingest platforms in this release.

The normal transcript-acquisition order is: reuse the exact verified shared
transcript when one exists; otherwise prefer a downloadable YouTube caption
(manual before automatic, and the target language before another language);
only then fall back to configured speech recognition. Local Whisper is a
captionless-source recovery path, not the primary path. `Force generation` is
the explicit exception.

Caption acquisition is disabled by default in an unconfigured source checkout.
To opt into the local `yt-dlp` adapter for sources you are authorized to
process, set:

```bash
CAPTION_PROVIDER=yt-dlp
YT_DLP_PATH=/absolute/path/to/yt-dlp
```

The adapter invokes the executable with argument arrays, ignores ambient
`yt-dlp` configuration, downloads only the selected VTT caption track into the
job scratch directory, and does not download source video during this step.

When the **original YouTube automatic-caption VTT** includes unambiguous
per-word timestamps, the normalizer preserves its source-reported word starts.
It estimates each word's end as the earliest of the next word start, 500 ms
after the word start, and the caption cue end. The end is labelled **derived**;
the resulting transcript and selections have `estimated` precision, **not**
acoustically aligned or frame-exact word ends. Seeking uses the reported start;
phrase selections retain the last derived end, with independently editable
export padding. Manual captions, generated whisper.cpp output and translated
English from foreign-language captions do **not** gain invented word timings.
The original foreign-language auto-caption track may retain word starts while
its separately stored English translation remains cue-timed. New timed tracks
have their own content identities and persist the derived-end label through
publication, verified caching, logged clips and export snapshots.

The explicit `/?fixture=auto-word-timed` demo after loading the API test video
illustrates exact caption starts, estimated ends, selection, preview and
queue/export payloads. Normal managed-local startup instead uses the live
shared-first batch/worker/verified-cache pipeline, never a fixture fallback.

Translation is also disabled by default because it sends transcript text to a
remote, billable service. To opt into the initial Amazon Translate adapter, set:

```bash
TRANSLATION_PROVIDER=aws-translate
AWS_PROFILE=research-video-dev
AWS_REGION=us-east-1
# Optional: AWS_TRANSLATE_TERMINOLOGY=research-project-terms
```

The implementation uses the official AWS SDK behind a provider-neutral typed
interface. Normal tests use a fake sender and make no AWS requests. Original
and translated tracks remain separate and time-linked.

The generated-transcript fallback is also opt-in. It uses `yt-dlp` to acquire
authorized source audio into job scratch storage and `whisper.cpp` for local
multilingual recognition:

```bash
MEDIA_PROVIDER=yt-dlp-audio
YT_DLP_PATH=/absolute/path/to/yt-dlp
SPEECH_TO_TEXT_PROVIDER=whisper-cpp
WHISPER_CPP_PATH=/absolute/path/to/whisper-cli
WHISPER_CPP_MODEL_PATH=/absolute/path/to/ggml-large-v3-turbo.bin
WHISPER_CPP_MODEL_NAME=large-v3-turbo
```

The adapters never enable themselves based on installed tools. The caller must
confirm source authorization, use isolated job scratch storage, and delete the
acquired audio after transcript publication or any terminal failure.

## Reopen logged material in Library

In the rebuilt Research browser workspace, open your project and choose
**Library**. Its list contains logged clips, quotes, stills, audio and saved Pages;
the source material is separate.

1. Choose **All** to clear filters, set **Kind** to **Quotes**, and use
   **Search Library** if needed. Select a quote's row to see its saved text and
   available citation. Choose **Open source** to return to its source.
2. To reopen a saved Page, set **Kind** to **Pages**, select it and choose
   **Open source**; it opens on its picture. You can also open its article in
   **Sources** and choose **Page picture**. If the
   article has a saved Page, choose a group under **Highlight groups** to see
   its outlines. Use **Spotlight preview** to preview a group with regions.
   The Page saves the captured picture and named groups of highlight regions,
   rather than fetching a fresh picture each time. If a newer saved revision
   is offered, choose **View latest saved revision** to open it.
3. With write access and the current saved picture loaded, use **Rename** or
   move a region with **Move to…** (including **New group…**). Choose
   **Remove** for a region or **Remove group** for a group and its regions,
   then confirm. Successful edits save a new Page revision without removing
   the picture, source or logged quotes.

With write access, to delete a logged quote, open its ⋯ menu in Library,
choose **Delete…** and confirm. This removes only that logged quote; its source
and other Library entries remain. Delete cannot be undone. **Hide** is a
separate, reversible action.

## Cut logged project clips to local files (#20)

Use this **foreground, opt-in** path on the Mac when a project clip is already
logged and its exact original/English transcript version is published in the
authorized project's verified cache. Install `yt-dlp`, `ffmpeg` and `ffprobe`
on that machine (for example using your local package manager); confirm you
have rights to process the selected video. These tools are not automatically
enabled and the service will never infer consent from a video URL.

```bash
EXPORT_SOURCE_PROVIDER=yt-dlp
YT_DLP_PATH=/absolute/path/to/yt-dlp
FFMPEG_PATH=/absolute/path/to/ffmpeg
FFPROBE_PATH=/absolute/path/to/ffprobe
# Optional: CLIP_EXPORT_DIR=/absolute/private/output/folder
```

Export the settings into the local shell before running the command or server;
editing `.env` alone does not make `npm` load it automatically. If you keep
the settings in an untracked `.env` file, use `set -a; . ./.env; set +a`
in the shell that starts the service (do not source untrusted files). The default
output folder is `DATA_DIR/exports` (by default `./data/exports`), and every
clip is placed in a directory named for its UUID. Start the authenticated
cloud API locally with `npm run dev:cloud-api`, using its documented project
member authorization. The clip cut command opens the local SQLite verified
cache directly; a running local-agent server is **not** required for the CLI.

```bash
export RESEARCH_AUTHORIZATION='Bearer <registered-project-member-credential>'
npm run clip:cut -- \
  --project-id <project-uuid> \
  --clip-id <logged-clip-uuid-1> \
  --clip-id <logged-clip-uuid-2> \
  --confirm-rights
```

`RESEARCH_AUTHORIZATION` is read **only from the environment**, never from
command-line flags or JSON request bodies. Keep it out of shell history and
logs (for an interactive shell, enter it privately with `read -rs RESEARCH_AUTHORIZATION`
and then `export RESEARCH_AUTHORIZATION`). This local path uses the existing
development project-member bearer API, not a browser Cognito cookie session;
do not expose the legacy development bearer endpoint to public networks.
The command exits nonzero with one concise error sentence if the source,
project membership, exact transcript version, required language track, media
tools or source rights are unavailable. Success writes JSON on stdout:

```json
{
  "clips": [
    {
      "clipId": "<logged-clip-uuid>",
      "videoId": "<youtube-video-id>",
      "folder": "<absolute-export-folder>/<logged-clip-uuid>",
      "mediaPath": "<folder>/<logged-clip-uuid>.mp4",
      "subtitlePaths": ["<folder>/<logged-clip-uuid>.en.srt"],
      "manifestPath": "<folder>/<logged-clip-uuid>.json"
    }
  ]
}
```

For the loopback API, run `npm run dev:local-agent` with the **same** provider
settings and the cloud API available. A Prep Media client can call:

```bash
curl --fail-with-body -X POST \
  'http://127.0.0.1:43110/api/projects/<project-uuid>/clips/cut' \
  -H "Authorization: ${RESEARCH_AUTHORIZATION}" \
  -H 'Content-Type: application/json' \
  --data '{"clipIds":["<logged-clip-uuid-1>","<logged-clip-uuid-2>"],"authorizationConfirmed":true}'
```

The endpoint accepts **1–20 distinct clip UUIDs**, an authenticated project
bearer and explicit rights confirmation; rejects caller-provided URLs or
paths; and responds `200` with the same `{ "clips": [...] }` payload. Errors
use `{ "error": { "code", "message", "retryable" } }` and non-2xx HTTP
status. A request with no valid bearer is rejected before catalog lookup or
acquisition. `EXPORT_SOURCE_PROVIDER=disabled` refuses cutting even if other
media adapters are enabled. This is a local file handoff, **not** a cloud
export queue update; existing `POST /api/exports` still enqueues as before.

Two or more clips from the **same video in one invocation** share a single
temporary full-source download. Each result is an editing H.264/AAC MP4, a
small hash/track/bounds manifest, English clip-relative SRT, and (for non-English
or uncertain language) a separate original-language SRT. Full-source scratch
is deleted and absence verified before success is reported. Later, independent
invocations may download the source again rather than retaining full videos.
Existing output folders are never overwritten. The final Mac acceptance check
should inspect codecs/duration with `ffprobe` and **listen** for the logged
first and last spoken words; subtitle metadata alone cannot prove audible
word-exact timing.

To let the local worker claim one shared job, also provide the development
authorization value for a registered project member:

```bash
WORKER_AUTHORIZATION='Bearer <user-uuid>|<external-subject>'
npm run dev:worker
```

The entrypoint processes one claim by default. Without `WORKER_AUTHORIZATION`
it remains in standby. To run it as a bounded service that stops claiming on
`SIGINT`/`SIGTERM` and drains active work before exit:

```bash
WORKER_MODE=continuous
WORKER_CONCURRENCY=2
WORKER_POLL_INTERVAL_MS=2000
WORKER_ERROR_BACKOFF_MS=5000
WORKER_LEASE_SECONDS=120
npm run dev:worker
```

Concurrency is limited to 1–8 complete claim/execution lanes. Use the smallest
value the machine and speech model can sustain; local GPU/model memory is
usually the real limit.

## Worker container

Build the same worker runtime for a local container or a later hosted runner:

```bash
docker build -f apps/worker/Dockerfile -t research-video-worker .
```

The image contains Node 22, FFmpeg, and pinned `yt-dlp`, runs as a non-root
user, defaults to continuous hosted mode, and does not bake in credentials or
large speech models. Mount a compatible `whisper-cli` installation and a
read-only GGML model, then configure the existing provider interface:

```bash
docker run --rm --env-file .env.worker \
  -e WHISPER_CPP_PATH=/opt/whisper/bin/whisper-cli \
  -e WHISPER_CPP_MODEL_PATH=/models/ggml-large-v3-turbo.bin \
  -v /host/whisper:/opt/whisper:ro \
  -v /host/models:/models:ro \
  research-video-worker
```

For a local container talking to services on the host, override
`WORKER_EXECUTION_LOCATION=local` and set `CLOUD_API_HOST` to the host gateway.
Keep `.env.worker` out of source control and inject AWS/worker credentials with
the deployment platform's secret mechanism.

## Checks

```bash
npm run check
npm run test:e2e
npm run test:help      # Help on, on made-up test text, and Help off (#840)
```

`npm run check` formats-checks, type-checks, runs unit/integration tests, builds the web app, and verifies both database migration paths without cloud credentials.

### Synthetic verifier failure handoff (Linux)

The [Research verifiers workflow](.github/workflows/verifiers.yml) runs PostgreSQL
verifiers on PRs, mutation verifiers nightly (03:30 UTC), and both on manual
dispatch. In the failed Actions run, record the tested SHA and run attempt. Find
the non-PASS row in the run summary (Script / Group / Result / Exit / Seconds).
Open **Verifiers (postgres)** or **Verifiers (mutations)** and the **Run selected
group in an isolated checkout** step; search the job log for `=== <script> ===`
and its child output. This workflow does not upload a separate verifier artifact;
download the job logs from Actions if needed. If the table or child banner is
missing, inspect setup, preflight or cancellation evidence rather than assuming
the script ran.

From the repository root, list registered verifiers without executing them:

```bash
node --input-type=module -e 'import { readFileSync } from "node:fs"; import { discover } from "./scripts/run-verifiers.mjs"; for (const {name} of discover(JSON.parse(readFileSync("package.json", "utf8")).scripts)) console.log(name);'
```

Replay the exact trusted committed SHA that failed, using the managed disposable
checkout setup on unprivileged Linux. Match the workflow's Node 22, `npm ci`,
PostgreSQL binaries and six PG binary overrides, FFmpeg/ffprobe paths, and locked
Chromium for mutations. The mutation runner requires a clean, detached, physical
Linux-local checkout under `/tmp/vera-validation-managed-*`, its own installed
Vitest and a nonempty `VERA_GATE_EXECUTION` identifying the execution. Use the
managed checkout provisioner; never bypass the guard, share a dependency tree,
or run mutations in a retained developer checkout, on the Mac or on real data.

In that checkout, choose one of these alternatives:

```bash
npm run test:verifiers -- --only test:page:postgres
npm run test:verifiers -- --only test:page:mutations
npm run test:verifiers -- --group postgres
npm run test:verifiers -- --group mutations
```

Replace the `--only` value with the failed registered name; use `--group` only
when a whole group is needed. Do not combine selectors. A bare invocation runs
both groups, not a list.

- `FAIL` alone does not diagnose an assertion failure. Check the named child log
  for setup/spawn errors, missing dependencies, database/browser startup, stale
  mutation anchors or missing receipts versus an actual failed assertion.
- `TIMEOUT`, `NOT RUN`, interruption and cleanup or checkout-integrity errors
  are incomplete or failed supervisor evidence, not proof of a failed product
  assertion. `FAIL` can have exit 0 after a cleanup failure; an em dash means no
  exit code was recorded.
- `REJECTED` is expected mutation evidence only with a passing baseline, the
  targeted assertion rejecting the mutation, and successful restoration. Require
  the expected assertion receipts, PASS, exit 0 and unchanged clean SHA, including
  the workflow's post-run checks.

If teardown or checkout integrity is uncertain, retain the logs and scratch
until its owner confirms process and PostgreSQL shutdown; do not delete another
execution's files or start a competing replay. Hand off the SHA, execution ID,
run/job/attempt, script, result/exit, relevant log excerpt, and exact replay
command and result (or why unavailable).

### Pinned Page reader mutation verifier (Linux)

From the root of a clean, committed Research checkout on unprivileged Linux
(Node 22+ and npm 11+), run:

```bash
node scripts/test-page-reader-mutations.mjs --local
```

This optional check clones the caller's exact committed HEAD into a private
temporary directory under `/tmp`, installs locked dependencies there with
`npm ci`, and runs the existing synthetic Page route regression. It requires
Git, access to the package registry for the fresh install, and sufficient
temporary disk space. It does not use the caller's dependency tree, ignored
files, or real project data, and does not edit the caller's checkout or Git
index. Use a trusted committed revision, just as for a normal dependency
installation.

Success means the unmodified regression passes, both latest-head substitutions
are rejected with their respective `Pinned Page JSON` and
`Pinned Page raster bytes` assertions, and the restored regression passes.
Dirty checkouts, missing or ambiguous mutation anchors, installation errors,
and unexpected test results fail with a nonzero exit. The private directory
(and its npm cache) is removed on success or ordinary failure; if the process
is forcibly interrupted, remove only the unique directory printed by the
command after it has stopped. The caller's files remain untouched.

Conductor's existing no-argument invocation remains restricted to its clean,
unprivileged managed Linux checkout with dependencies already installed.

### R1 invite-only browser authentication (#51, local implementation; external verification pending)

The external pilot uses a **same-origin Fastify browser backend-for-frontend** and Amazon Cognito Managed Login (authorization code + S256 PKCE). Never expose the existing development `Bearer <uuid>|<subject>` API, Vite development server, worker endpoints or `/local-agent` to friends. Production `NODE_ENV=production` fails startup unless `CLOUD_AUTH_MODE=browser`; both modes bind the cloud API to loopback. An approved HTTPS TLS ingress must forward **only** browser BFF traffic; the browser BFF serves the compiled web bundle and rewrites same-origin `/cloud-api/*` to its authenticated routes. For the Mac pilot (#979), set `PILOT_PUBLIC_AUTH_MODE=vera` explicitly: the outbound Cloudflare tunnel exposes the anonymous sign-in shell, not an Access email gate. VERA account admission, Cognito sign-in, project membership and revocable Chrome keys protect data. The independent public-path review (#278) and explicit Producer authorization are required before exposure; see the [cutover runbook](docs/operations/mac-pilot-hosting.md#cutover-from-the-old-email-gate-979).

Configure server-only `CLOUD_AUTH_MODE=browser`, `BROWSER_PUBLIC_ORIGIN`, `BROWSER_CALLBACK_URL` (exact `${BROWSER_PUBLIC_ORIGIN}/cloud-api/auth/callback`), `BROWSER_LOGOUT_URL` (exact origin root with slash), `COGNITO_ISSUER` (actual Cognito pool issuer), `COGNITO_DOMAIN` (Managed Login HTTPS origin), `COGNITO_CLIENT_ID` and `COGNITO_CLIENT_SECRET`; optionally `TRUSTED_PROXY_PEERS` (explicit loopback peers), `BROWSER_SESSION_IDLE_MS` (default 30 minutes) and `BROWSER_SESSION_ABSOLUTE_MS` (default eight hours). `.env.example` contains **placeholders only**, not real domains or credentials. Build the frontend with `npm run build:web`; the BFF serves `dist/web` on its internal loopback port. TLS termination belongs to the approved ingress; **do not deploy** without a real, Producer-approved external origin/callback and separate authorization.

The Cognito user pool must be **admin-create-only** (`AllowAdminCreateUserOnly=true`, self-service signup disabled), with a confidential server-side web client configured for authorization-code flow, S256 PKCE, and exact HTTPS callback/logout allowlists. Administrators invite new Cognito users outside this application; project owners grant access **only to already-registered VERA users**. The BFF never takes browser-supplied identity or role when registering. The local tests use fake identities; they **do not prove** real Cognito signup restriction, admin-created first-password challenge, live refresh or revocation. Before External acceptance, inspect the pool settings, negatively test public `SignUp`, use two specifically authorized invited test identities through real Managed Login, verify session renewal/revocation and review redacted network evidence. #53 owns the Cloudflare/Tunnel/outside-network pilot. Local Mac sleep/unavailability shows retry; in-memory sessions disappear on server restart and require login again; no authentication downgrade is permitted.

Local-only checks: `npm run check` and the separate secure browser fixture (`npm run build:web` then `npx playwright test --config playwright.auth.config.ts`, with Chromium/Playwright and OpenSSL installed). This fixture generates throwaway self-signed HTTPS certificates at runtime, mocks Cognito entirely and uses two isolated browser contexts. The existing plain HTTP Vite demo still supports its development test credentials **only** on loopback in explicit development mode.
