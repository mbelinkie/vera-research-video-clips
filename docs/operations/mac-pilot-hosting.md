# VERA Research #53: VERA-account pilot hosting on the Producer's MacBook

**What this is.** A few invited friends can use the Research website while the
Producer's MacBook is awake and online. There is **no uptime guarantee** and
**no paid always-on cloud compute**. When the Mac sleeps, restarts or is
offline, friends see a Cloudflare error page and an open tab shows
"Research is unavailable… the host's laptop may be asleep or offline; your
saved work is safe."

**What is not switched on by this work.** No tunnel, domain, Cloudflare
configuration, Cognito pool, metered storage or real Research data was
created, bought or exposed. Going live is the separate Producer-approved
checklist below.

## How it fits together

```
Browser / Chrome extension ──HTTPS──► Cloudflare Tunnel (outbound-only from the Mac;
                               │            no router ports are opened)
                               ▼
  Mac: cloudflared ──► 127.0.0.1:43211  Research API + built website
                        │   1. Cognito browser session or separately paired Chrome key
                        │   2. VERA account admission and project membership
                        │   3. bounded login, pairing, write and storage limits
                        ├──► PostgreSQL on 127.0.0.1 only (#50), never tunnelled
                        └──► private transcript folder (#50)
       127.0.0.1:43212  optional Producer website + Chrome capture, never tunnelled
       127.0.0.1:43114  operator port: health, maintenance, diagnostics.
                        Never tunnelled; refuses any proxy/Cloudflare header.
```

The public sign-in shell is reachable without an email invitation at Cloudflare
(#979). VERA's Cognito account admission, session/CSRF checks, separately
revocable Chrome pairing keys and project membership protect private data.
Public sign-up remains disabled. No Access JWT or email header authenticates
a VERA actor. The network-key limiter trusts a single validated connecting-IP
header only from the configured proxy peer, with a shared fallback and global
caps; verify Cloudflare's header overwrite behavior during authorized cutover.
The independent public-path security review (#278) must cover this boundary
before outsiders are invited. The separate account request page (#875) stays
disabled until its own approval.

**Discord sign-in (#1047) remains separately gated.**
The server foundation is disabled by default (`DISCORD_SIGN_IN_ENABLED` is
off unless exactly `true`); the Cognito pool, People operator and origin checks remain required. Do not
enable it on the pilot until the approved ingress cutover, screens #1045 and
security review #278 are complete. See [the gate decision](../research/discord-sign-in.md).
No public bypass, real Discord credentials or additional service is approved.

The pilot uses its own port (`CLOUD_API_PORT=43211`); the tools refuse the
development default 43111. The tunnel runs under a supervisor that starts
`cloudflared` only after confirming, on the operator port, that the pilot API
(with the expected public origin, dedicated port and explicit VERA mode) is what's running, and stops it within
about a minute if that stops being true. The development bearer API also
refuses any request carrying Cloudflare tunnel headers. Together these mean a
development server can never end up behind the tunnel.

Every request through the tunnel arrives from `127.0.0.1`, so "loopback" no
longer proves a request is local. That is why maintenance and diagnostics
moved to the separate operator port, why the public port no longer serves
`/__maintenance/*`, and why the tunnel config also 404s those paths.

## Open Research offline on the Producer’s Mac

The pilot API, local PostgreSQL and transcript folder must be running.
Keep the existing production Cognito and outbound tunnel configuration. The API
still protects the public website when the tunnel reconnects. Local sign-in
uses the existing catalog account without contacting either provider.

1. Set `PILOT_PEOPLE_PRODUCER_SUBJECT` in the private `pilot.env` before the
   Producer’s first hosted sign-in. Use the exact
   `cognito:<configured issuer>#<immutable sub>` from the Producer’s Cognito
   account. Sign in through the hosted site and save the Producer’s profile
   once before using the local launcher. No People operator token or
   management permissions are needed for local sign-in.
2. Set `PILOT_OWNER_PORT=43212` in the same file and restart the pilot API.
   Use a dedicated unused port distinct from the public and operator ports.
   **Never add this port to the tunnel.** Leave this setting absent to disable
   the local listener. Keep the pilot folder private (0700), outside the web
   root and any shared or synced folder.
3. Open `~/Library/Application Support/VERA Research Pilot/VERA Research.html`
   in Google Chrome, or find it beside the configured pilot environment file.
   Bookmark its **file URL in Chrome**, or set Chrome as the default browser
   before opening the file from Finder or the Dock. Safari may not retain
   the Secure loopback session cookie; use Chrome for this launcher. The file
   contains a private sign-in key that changes on API restart. Never share or
   copy it.
   Opening it starts a fresh local session and replaces the previous one.
   Reopen it after signing out, session expiry or a restart.
4. To pair Chrome, open the launcher in the same Chrome profile first. Enter
   `http://127.0.0.1:43212` (or the configured port) in Research Capture
   Options, then [approve the pairing code](../../apps/chrome-extension/README.md).
   The extension uses its own revocable key. Disconnect it separately.

For acceptance, use `npm run pilot -- disconnect` to close outside access
while keeping the API running. Turn off Wi-Fi, open the file from the Dock,
choose a project and log a passage from an already published transcript.
Reload the Library and confirm the clip persisted. After reconnecting, verify
the same project and clip attribution through hosted sign-in. Streaming a
YouTube video or fetching a new online source still needs internet access.

## Producer Controls (no Terminal)

Open **VERA Producer Controls** from Applications (a helper runs
`npm run controls -- install-app` once). It runs on this Mac only, keeps
working when the website or tunnel is down, and drives the commands below:
guided setup, status, Open/Pause access, backups, recovery tests, a restore
test with membership comparison, portable project export, and the #48 acceptance walkthrough. See
[Research #107](../../specs/completed/research-107-producer-controls.md).
`npm run controls -- --demo` shows the same screens with example data.

### People: invitation and removal (#280)

People is a separate, private Mac-only panel. It does not change the Open/Pause
access gates or the existing project sharing panel. The default installation
does **not** enable People administration. Configure it only after the new
release and matching Producer Controls have been installed, with the pilot
operator's explicit approval. Do not create new credentials or broaden the
existing pilot permissions just to make this panel work.

The existing private `pilot.env` must identify the same Cognito issuer,
HTTPS public origin and exact Producer subject as the running browser
service, with `PILOT_PUBLIC_AUTH_MODE=vera`. Both the People and queue private
operator clients require protocol 2; mixed versions refuse operations. The following additional settings are opt-in; values below are
descriptions, not credentials.

| Private setting                 | Meaning                                                                                                                                                                                                                      |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PILOT_PEOPLE_PRODUCER_SUBJECT` | Exact Producer subject, `cognito:<configured issuer>#<immutable sub>`. Set it before the first hosted sign-in. People operations require the Producer to own the selected shared project.                                    |
| `PILOT_PEOPLE_TOKEN_FILE`       | Absolute path to a separate owner-private regular file (0600), containing a random base64url token of 43–128 characters. The service and controls read it independently; never use a browser token or Cognito client secret. |
| `PILOT_PEOPLE_AWS_ACCOUNT`      | Expected 12-digit AWS account for the configured Cognito pool.                                                                                                                                                               |
| `PILOT_PEOPLE_AWS_PROFILE`      | Existing named, authorized AWS CLI profile on the Mac. The profile must be usable from the Finder-launched process; no automatic login or credential discovery.                                                              |
| `PILOT_PEOPLE_SOLE_WRITER`      | Set to `yes` only when the Producer confirms no other operator changes the same account or membership during People operations. Otherwise mutations are refused.                                                             |
| `PILOT_PEOPLE_AWS_CLI`          | Absolute path to the installed AWS CLI v2 executable.                                                                                                                                                                        |

Leave the private token file outside the repository, and do not paste their contents
into the panel, issue, acceptance comment, logs or shell arguments. The local
operator endpoint is separately authenticated on the existing loopback operator
port (default 43114); never tunnel it. The private token and Producer subject
must also be read by the running Mac pilot service. Configuration changes
require the normal operator-approved service update/restart, not a build-lane
deployment.

The AWS profile must already have the appropriate authority for the exact
pool: identity/pool and user reads, admin-create, enable/disable and global
sign-out. Incomplete pagination, malformed results, conflicting identities,
missing credentials and provider failures fail closed. Consult the current provider
documentation before configuring:

- [AWS Cognito admin-create-user](https://docs.aws.amazon.com/cli/latest/reference/cognito-idp/admin-create-user.html)
- [AWS Cognito admin-user-global-sign-out](https://docs.aws.amazon.com/cli/latest/reference/cognito-idp/admin-user-global-sign-out.html)
  No Cloudflare management token or policy-writing authority is needed.
  Compare-before-write and journal exclusion remain required for the account
  and catalog; do not concurrently change the same account or membership
  through another console.

Open People, press **Refresh** to load the eligible shared projects, choose
one, then refresh its roster. Ordinary status polling does not contact the
management providers. The roster is a dated private observation, not an
authorization token. Unknown is not absent; a mismatch is not proof that a
grant should be created or removed. Choose the exact email and role, check
the project and deployment in the confirmation, then Invite or Remove.
Editor and Researcher currently have the same Research permissions; Viewer is read-only.
No owner/admin invitation, password reset, automatic resend or self-sign-up
is offered. The initial Cognito account may require an initial password
change; the panel does not claim that the invitation email was received.

The configured VERA Administrator can grant or revoke **Can start projects** in
People. It applies to the account across projects, not its project role.
The Administrator always has permission. An unchecked invitation leaves existing
account permission unchanged; newly invited accounts default to off.
Checking the invitation box records the grant in the durable invite intent.
For an existing member, use the roster checkbox instead. Unknown account
permission cannot be edited; refresh to obtain a verified observation.

**Remove** takes a person out of VERA, not only out of the selected project.
Before you confirm, the panel names every project you will take over and every
other project they will leave. You become the owner of each project they owned,
including private and archived ones; their other memberships end, **Can start
projects** goes off and their sign-in is disabled. Projects and research stay.
Only the configured Administrator can do this, and never to themselves.

If the person starts, joins or leaves a project while you are reading, nothing
is removed; press **Retry** and confirm the new list. A removal that stops part
way never leaves a project without an owner:

- If it stopped before they were shut out, they keep working and you may already
  be a Producer in their projects. You stay one until you finish or leave.
- If it stopped after, they have no access and you own the projects. They can't
  be invited again until **Retry** has finished.

Retry works from any shared project you own. After the catalog, removal disables
the Cognito account, confirms its global sign-out. Research history and the account's identity are kept. Invitations the
person sent are revoked. Transcriptions they queued stay in the queue, where you
can cancel them.

A pending invitation or an ambiguous identity is still refused. If somebody
else's project has invited the person, ask its Producer to withdraw that first. The VERA catalog/session fence rejects the removed subject on its next request.
Already admitted work is not promised to be cancelled mid-request.

A failed operation stops at the recorded layer. Refresh and inspect the
recorded operation. Retrying an invitation uses the exact original target and
confirmed baseline. Retrying a removal continues from what it finds, because
taking access away twice is harmless. Undo reverses only the changes proven to belong to that invite.
If an account was created but grant failed, Undo first attempts the local
admission fence. For an invitation, a response lost after a provider write without independent
ownership proof, or a concurrent external edit, requires manual reconciliation;
never start a new invitation to circumvent an unresolved journal entry.
Only a previously confirmed, locally fenced disabled account with matching
recorded identity/revision is eligible for re-enable.

The private journal lives in `state/people/journal.json` under the pilot home
(0700 directory, 0600 file). It records personal identifiers and durable intent
but no credentials or raw responses. Do not share it or copy it into an
acceptance report. If a process crashes while holding `state/people/operation.lock`,
close the controls and establish that no People operation is still running
before removing **only the empty lock directory**. Do not delete or rewrite the
journal to clear a conflict; inspect both providers and retain the evidence.
If a record is corrupt, missing required evidence or the journal is full,
stop for operator reconciliation. The demo has an in-memory roster and
journal only; `partial@example.test` simulates a one-time membership failure,
`unknown@example.test` is refused as unknown, and
`producer@example.test` is protected.

**Separate live acceptance:** after merge and operator-approved deployment,
use a dedicated consenting guest and disposable shared project with synthetic
data. Verify an invite from another network, log a synthetic clip, keep two
tabs signed in, remove once, and confirm each tab's next protected request
is denied while unrelated guests remain unaffected. Reconcile all three
layers and clean up the dedicated guest using the confirmed removal flow.
Do not use an owner, existing collaborator, or account with other project
grants. The automated tests use synthetic providers and do not establish
live credentials, provider availability or real invitation delivery.

## Account request email

1. On the VERA Google account, use [2-Step Verification and create an app
   password](https://support.google.com/accounts/answer/185833) for VERA.
2. Add `VERA_SMTP_ADDRESS` and `VERA_SMTP_APP_PASSWORD` to the Mac’s private
   mode-0600 `pilot.env`, one `KEY=VALUE` per line. Use the full Gmail
   address and the generated app password. Research reads them at API
   startup. Keep both values in that file.
3. When the account owner is ready to check delivery, run
   `npm run pilot -- test-email` on the Mac and enter their email address
   at the hidden prompt. It submits one message from VERA. Check the inbox
   and spam folder to confirm it arrived. This command works with registration off.

Research uses the VERA Administrator’s verified sign-in address for new
account request alerts. If SMTP refuses a message before accepting it,
Research retries after 30 seconds, then doubles the delay up to an hour.
If Research stops after recording the attempt, or loses the SMTP reply after
transmitting the message, it holds that attempt to avoid a duplicate.
An approval link that arrived still works for seven days. With email delivery
configured, the owner can see approval delivery problems in **Review**, even
while new account requests are turned off.

## Commands (`npm run pilot -- <command>`)

With the shared catalog switched on (`PILOT_SHARED_CATALOG=on`, off today), several of
these cover Authoring too: see [shared-catalog.md](shared-catalog.md).

All commands read the private env file at
`~/Library/Application Support/VERA Research Pilot/pilot.env` (or
`PILOT_ENV_FILE`). It must be `chmod 600`; secrets never go in a plist,
command line or log.

| Command                                | What it does                                                                                                                                                                                                                             |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `check`                                | Preflight: settings valid, website built, PostgreSQL tools present, backup key private, destination present.                                                                                                                             |
| `status` (`--json`)                    | Friends can reach it now? API, PostgreSQL, worker and queue, tunnel, restarts in 24h, admission/sign-in failure counts, last good backup and drill, free disk, and a "Needs attention" list. Exit code 2 when something needs attention. |
| `update` (`--recover`)                 | Builds fetched `main` in a release folder and updates the pilot LaunchAgents. A failed startup restores the previous release and its catalog. `--recover` resumes an interrupted update.                                                 |
| `connect`                              | Saves open-access intent and requests the tunnel (requires the exact pilot API). Check status for observed reachability.                                                                                                                 |
| `disconnect`                           | **Stops outside access immediately**, and confirms the tunnel job is gone before saying so. Research keeps running locally.                                                                                                              |
| `stop` / `start`                       | Stops the tunnel, worker and API / starts the API and configured worker. Remote access follows saved consent; a stopped or paused tunnel stays closed.                                                                                   |
| `list-projects`                        | Lists local project names and UUIDs for an explicit export selection.                                                                                                                                                                    |
| `export-project PROJECT_UUID DIR`      | Exports one project to a new dated folder inside an existing absolute parent directory.                                                                                                                                                  |
| `backup`                               | Takes a consistent backup now (see below).                                                                                                                                                                                               |
| `drill`                                | Restores the newest off-device backup into a throwaway database and checks it.                                                                                                                                                           |
| `recover FILE DIR`                     | Disaster recovery into a new database and folder (see below).                                                                                                                                                                            |
| `install [--load\|--dry-run]`          | Writes the pilot LaunchAgents. `--load` starts the API and configured worker and schedules backup/drill. Remote access follows saved consent; never implicitly adopts a legacy tunnel.                                                   |
| `tunnel-config`                        | Writes the validated `cloudflared.yml`.                                                                                                                                                                                                  |
| `backup-key create\|show\|fingerprint` | Creates the backup key or shows it for your password manager.                                                                                                                                                                            |

## Portable project export (#272)

In Producer Controls, choose **Other controls → Export project**, select one
project (the UUID distinguishes duplicate names), and choose an existing parent
folder in the Mac dialog. Cancel either dialog to write nothing. The demo
only describes the operation and never writes an export. In Terminal:

```sh
npm run pilot -- list-projects
npm run pilot -- export-project 12345678-1234-4234-8234-123456789abc "/Users/me/Documents/Research Exports"
```

Replace the example UUID and directory with your own. This is a **private,
unencrypted** export: it can contain research notes, quotes and images. Choose a
private destination outside the pilot data, object store and backup folders.
It does not pause saves, change settings or replace encrypted backups. Each
export uses a separate dated directory, even when repeated.

Open `sources.csv` and `library.csv` in Numbers or Excel (UTF-8); the former
has one row per source, including hidden and empty sources, and the latter
one per unfiltered Library item (clips, quotes, stills and audio metadata).
Times are integer milliseconds. `pictures.csv` indexes original kept stills
and page pictures under `pictures/` with relative paths, IDs and checksums.
`README.txt` records the snapshot and counts; the command and Controls also
report counts. Compare total items and per-kind counts to the unfiltered
Library, not a filtered view. Video/audio media and import are not included.

Only a directory with a `COMPLETE` marker is finished. If export fails, check
the selected project, destination, database and retained pictures, then retry
explicitly. An interrupted export without the marker is not usable; after the
operation ends, remove only that incomplete export directory if desired. No
existing export is overwritten.

## Update the durable Mac install

Run the first cutover after the updater has merged into `main`. Use a regular
checkout that contains the merged updater and a Node installation outside the
repository. Keep the legacy worktree available until the first cutover passes.
Check that the backup destination is connected and choose a time when Research
can be briefly unavailable. Close Producer Controls and leave other pilot and
database commands idle while the update is running.

```bash
npm run pilot -- update
npm run pilot -- status
```

Once `status` passes, reinstall Producer Controls from the same durable
checkout, before the Producer next opens it:

```bash
npm run controls -- install-app
```

The app otherwise keeps running its old worktree, whose **Install services**
button would point all pilot LaunchAgents back at that old code. The reinstall
also stops a Producer Controls panel still running from the old copy.

After the move, the current Producer Controls offers **Start Research**, not
**Install services**, while the services exist. Re-offering Install services
after the move, and a test that `pilot install` keeps the release paths, were
cut from #295 and wait on the Producer (#316).

The updater fetches the current `origin/main` commit and builds its website in
`$PILOT_HOME/releases/<commit-prefix>-<suffix>`. Once that succeeds, it stops
the tunnel, backup and drill schedules, and API, then takes and verifies the
usual encrypted backup with the catalog offline. The API applies migrations
on startup. The public listener and background jobs stay paused until the
loopback operator listener reports the expected release, origin and port and
can query PostgreSQL. The updater resumes the tunnel only if the durable Producer intent authorizes
it, and loads the backup and drill schedules from the new release.
The existing `pilot.env`, database name and transcript folder stay in use.

Afterward, confirm `status` reports the expected full SHA on `Research API
release` and says `Nothing needs attention`. If the restore drill is overdue,
run `npm run pilot -- drill` and check status again. Sign in and check the
Producer's projects, memberships, and clips. Verify all five
`com.vera-research.pilot.*.plist` files in `~/Library/LaunchAgents` name the new
release in both `WorkingDirectory` and `ProgramArguments`. Previous release
folders can be removed once they are no longer referenced by any LaunchAgent
or an unfinished update. The encrypted backups follow the regular retention
policy.

### If an update fails or is interrupted

A build failure leaves the running services alone. A startup or health
failure stops the candidate, restores the offline backup's PostgreSQL
catalog, restores the previous plist files and schedules, and checks that
the previously authorized API answers again. The tunnel remains disabled
until the journal is removed, and resumes only under current saved consent. The rollback requires the pilot role to own
the dedicated database, with its standard `public` schema and no custom
schemas or extensions. It recreates the application schema and restores its
data in one PostgreSQL transaction. [PostgreSQL's `psql` transaction option](https://www.postgresql.org/docs/current/app-psql.html#APP-PSQL-OPTION-SINGLE-TRANSACTION)

If power loss or a rollback error interrupts the update, keep the same
`pilot.env` and backup destination available. Run `npm run pilot -- status`.
The lock also protects access changes. Confirm no update or access change
is running before removing an empty `$PILOT_HOME/state/update.lock` directory
with `rmdir`. Check `$PILOT_HOME/state/update.json` before continuing.

- If the journal exists, run `npm run pilot -- update --recover` from the checkout.
- If it is absent and you were updating, rerun `npm run pilot -- update`.
  If you were changing access, check the saved intent before retrying that change.

Verify `status` afterward. Recovery uses the private `state/update.json` journal
to finish an already committed release or restore the previous one. Preserve
that journal, both releases and the named backup until recovery finishes.

## Supervision, restarts, sleep and disk

- Per-user LaunchAgents (`com.vera-research.pilot.{api,worker,tunnel,backup,drill}`),
  no root. The API and tunnel start at login only when durable intent and
  explicit launchd enable overrides permit them. Enabled services restart
  after crashes (15 s throttle). The API start count includes deliberate
  starts, not just crashes. **FileVault stays on:** after a reboot, the
  Producer must unlock and log in at the Mac; nothing starts before login.
- Shutdown, logout and `stop` send SIGTERM: the API stops accepting
  requests, finishes in-flight ones and closes its PostgreSQL connections
  (30 s grace before a forced stop). PostgreSQL and transcript writes are
  crash-safe (#50: transactional catalog, fsync'd atomic object publish), so a
  power loss or lid close cannot leave a half-published transcript.
- While the authorized tunnel is ready on AC, its supervisor owns a
  `caffeinate -s -w <tunnel child PID>` system sleep assertion. Battery,
  unknown power, lost readiness, child exit or shutdown releases it. No
  display assertion, lid override, global power setting, root or auto-login.
  Sleep/offline time still interrupts access.
- API and tunnel logs rotate at 5 MB, keeping 5 files each, under `logs/` in
  the pilot home.
- **Log redaction:** API, Authoring and tunnel output is redacted one whole line at a time
  before it is written. Signed object links, URL queries and passwords,
  credential headers, tokens, private keys and the literal secrets in the pilot
  env file, and in the secret files Authoring and the shared API read, become
  `[redacted]`. A line over 16 KiB is withheld. When unsure it
  removes text. Logs written before this change are not rewritten: delete the
  old files in `logs/` once after updating.
- **Interrupted backup:** a backup killed mid-way (power loss) can leave the
  "saves paused" marker behind. On start, the API waits for a running backup,
  and removes a leftover marker only when the backup that recorded owning it
  is no longer running. A marker with no recorded owner (a manual backup) is
  left alone and reported.
- **Disk guard:** when free space on the transcript volume drops below
  `PILOT_DISK_PAUSE_BELOW_MB` (default 2 GB), saving is refused with a clear
  message while reading keeps working. `status` reports it.

- **Usage limits:** each person and each project has a rolling allowance for
  changes, stored bytes and work running at once. A project gets more than a
  person, so one member cannot use up a shared project, and only people who can
  write to a project count against it. Refusals answer 429, save nothing and say
  when to retry. One person has one allowance for Research and Authoring, over
  all their browsers. In Authoring reads need a running place too; when a person
  has none left, their next requests wait, up to 100, before any is refused.
  Live typing is never refused: past 20 edits a second it is slowed. How much
  Authoring stores as saved script versions is not counted yet.
  All numbers are in `apps/cloud-api/src/usage-limits.ts`.
  Counters are in memory and restart with the API. They limit how fast storage
  grows, not its lifetime total; the disk guard stays the final stop.

### Producer transcription on this Mac

The fifth LaunchAgent, `com.vera-research.pilot.worker`, uses the same
PostgreSQL catalog and private object store as the API. It opens no port.
Only the configured Producer's submissions are eligible. Keep the existing
browser restrictions and tunnel rules. Invited researchers' submissions
and per-person scheduling are introduced by #277. The configuration
foundation defines the following private `pilot.env` settings; do not enable
invited processing until the complete implementation has passed acceptance.

```dotenv
PILOT_INVITED_TRANSCRIPTION_ENABLED=false
PILOT_TRANSCRIPTION_PERSON_OUTSTANDING=5
PILOT_TRANSCRIPTION_PROJECT_OUTSTANDING=20
PILOT_TRANSCRIPTION_PERSON_DAILY=10
PILOT_TRANSCRIPTION_PROJECT_DAILY=50
```

The opt-in accepts only literal `true` or `false`; limits are positive integers
from 1 to 10,000. The intended enabled policy applies to the Producer and
invited writers alike, with per-person limits across pilot projects and
per-project limits across writers. Outstanding means queued (including
paused) plus claimed/processing work, including unsettled cancellations.
Daily admissions use UTC calendar days; each new executable job or explicit
retry consumes a slot, not duplicate attachment, reuse, or lease recovery.
Canceling or failing work does not refund daily admissions. Historical
admission backfill records only the known initial creation event, not
unverifiable retries; unknown historical submitters remain unattributed
and must not grant invited eligibility. New local YouTube admissions
retain their history even when the opt-in is off. Quotas apply only to
projects owned by the configured Producer; paused work still occupies
outstanding capacity. An automatic backlog resume or manual batch that
exceeds a limit is refused atomically, without changing the existing
policy or partially queuing the batch. Automatic backfill requires a
known, currently authorized original submitter when enabled; an unknown
or revoked submitter cannot be silently charged to the Producer.
Existing over-limit admissions are not removed. The existing worker
enable flag and disk/backup fences remain separate.

Producer Controls Overview has a private Transcription queue card: refresh
to inspect up to 100 outstanding jobs, including paused or no-longer-eligible
submissions. Cancel affects the selected job and all requests attached to it,
not its source video or completed transcripts. A running cancellation remains
pending until its worker/lease settles; refreshing shows the current state.
The private operator token, issuer, audience, origin and configured Producer
must match. Backup, release updates and disk pause refuse cancellation while
queue inspection remains available. No private queue endpoint is exposed by
the public Research API.

Existing installations default to disabled. To enable local transcription
in a reviewed release, first confirm that `PILOT_PEOPLE_PRODUCER_SUBJECT`
identifies the intended Producer under the configured Cognito issuer.
In the private `pilot.env`, configure the installed tools with absolute
paths. LaunchAgents do not inherit the interactive shell’s search path.

```dotenv
PILOT_TRANSCRIPTION_ENABLED=true
CAPTION_PROVIDER=yt-dlp
YT_DLP_PATH=/absolute/path/to/yt-dlp
```

For local speech recognition, configure `MEDIA_PROVIDER=yt-dlp-audio`,
`FFMPEG_PATH`, `FFPROBE_PATH`, `SPEECH_TO_TEXT_PROVIDER=whisper-cpp`,
`WHISPER_CPP_PATH`, `WHISPER_CPP_MODEL_PATH` and `WHISPER_CPP_MODEL_NAME`
for the installed model. Use `VERA_WORD_TIMING_PYTHON` for the configured
local aligner. To let people press **Translate to English** on a foreign video,
set `WHISPER_CPP_TRANSLATION_MODEL_PATH` to a full multilingual model such as
`ggml-large-v3-q5_0.bin`; `large-v3-turbo` cannot translate. Without it,
Research keeps the original transcript and says it can't translate it. Keep
hosted providers disabled. No worker bearer token
is required for the pilot.

Use the normal reviewed update procedure. Check `npm run pilot -- status --json`
for `jobs.worker` and `transcription`. A null count means the queue could not be read. Check actual completion with the acceptance steps below.
`disconnect` pauses remote access while local work continues. Use `stop`
to stop local processing too. Leave both the worker and API stopped during
offline backup and recovery.

### Mac transcription acceptance (#270)

Run this on a reviewed release during an approved maintenance window.
Use a disposable Producer project, an approved public test video and a
separate backup destination. Record the release SHA, worker status, queue
counts and results. Keep credentials, transcript contents and private URLs
out of the evidence. Streaming a test video, changing the installed release
or opening access requires separate authorization.

1. Verify the active release and a successful restore drill before the
   update. Keep the current remote access settings. Inspect the generated
   tunnel configuration and test its 404 rules with disposable fixtures.
   Verify that a browser session cannot claim a job or publish a transcript.
2. Paste the link as the Producer. Track it from queued work through an
   available, selectable transcript. If language confirmation is required,
   confirm it in Research. Log a short clip, restart the approved installation
   and reopen the same project. Check the saved range and transcript.
3. With a second job processing, start a backup. Check that saving and
   publication carry on while it runs, and that there is a single finished
   transcript. Restore the backup into an isolated drill database
   and verify all referenced objects. Never restore over the running pilot
   for this check.
4. In a disposable configuration with the required tool absent, verify
   that Research explains what is missing and stops showing progress.
   Repeat with an unavailable video. Do not remove installed tools or
   change a live project to simulate these failures.

## Reachability and operator acceptance (#279)

The private `state/access-intent.json` in the durable pilot home distinguishes
what the Producer wants from which jobs are actually loaded. Missing, invalid
or nonprivate state is not permission to expose Research. `disconnect` saves
closed remote intent, disables the tunnel for future logins and unloads it;
`stop` also stops the API. `start` does not reopen deliberately closed access.
A failed command is not proof that access has closed: check status and retry
the closure as appropriate. An interrupted update retains the existing
recovery procedure above. If saved intent is open but the job is disabled
after an interrupted promotion, confirm the exact active release and origin,
then explicitly `connect` only if access is still approved.

For the first upgrade from a release predating consent, use the **merged
#279 checkout's** CLI, not an old updater. Prefer an approved maintenance
window: explicitly `disconnect`, `start` if needed, then `update`. If retaining
an already-loaded legacy tunnel is expressly approved, `install --adopt-open`
is the one-time migration that verifies the exact origin before recording open
intent; it refuses an unloaded or invalid legacy state. Do not use it to
override a known pause. `install --dry-run` prints the five plists without
writing state or touching launchd. After migration and update, confirm
`status --json`, all five release paths, and that Producer Controls was
reinstalled from the durable checkout.

### Independent alerting (optional configuration, operator-owned)

Configure two distinct Healthchecks.io checks on an approved free account:
reachability, with a 60-second period and 900-second grace and **manual
resume / sticky pause enabled**; backup, with a 1-hour period and 2-hour grace
to match the `status` warning (daily and 36 hours with the shared catalog). Use one phone
integration per check (ntfy if supported, otherwise an approved push
integration), down/recovery transitions only, no periodic success reminders.
No monitoring account or subscription is created by the application.

Set the following in the private mode-0600 `pilot.env`; do not paste values
into chat, logs, plists or command lines:

- `PILOT_MONITOR_REACHABILITY_ID` and `PILOT_MONITOR_BACKUP_ID`: distinct
  check UUIDs, not URLs.
- `PILOT_MONITOR_MANAGEMENT_KEY`: the check-management API key for that
  dedicated monitor project.
  No Cloudflare service token, browser cookie or pairing key is needed. Remove
  the former `PILOT_MONITOR_ACCESS_CLIENT_ID` and
  `PILOT_MONITOR_ACCESS_CLIENT_SECRET` from the active private file.

After setting up the checks, explicitly `connect` to arm the reachability
monitor (including when access was already open). `disconnect` / `stop`
close access independently of the monitor and request sticky pause. If status
shows an unconfirmed command, verify the provider dashboard and correct
the monitor there; never reopen access just to silence an alert. A positive
heartbeat requires saved consent, exact origin **and** port, healthy
operator database, ready tunnel and a fresh, noncached HTTPS anonymous VERA session response
(`/cloud-api/api/session` returns both `authenticated: false` and
`registered: false`, with `Cache-Control: no-store`; redirects and cached
responses are refused). The external service detects loss of these heartbeats
even when the Mac is dead; it does not independently test each friend's
network, sign-in or permissions. The public observation is separate from alert configuration: a healthy
local API or tunnel alone never establishes public proof, even when no
alert monitor is configured. Status shows last proof and acknowledged
receipts, not proof of phone delivery. On battery or with the lid closed,
access is best effort. A backup alert follows only a recorded terminal
failure after the existing retry policy, or a missed backup; a later
verified success reports recovery. Uncertain transport may be retried;
provider transition deduplication is not an exactly-once phone guarantee.

### Planned downtime notice (TL1104 r2)

Only the VERA Administrator, the account in `PILOT_PEOPLE_PRODUCER_SUBJECT`,
may publish or remove the notice. With it unset nobody may. An earlier
`PILOT_NOTICE_ADMIN_SUBJECT` setting is no longer read and can be deleted
from `pilot.env`. The Administrator's Account action opens Planned downtime
notice. Enter the message and a future ISO timestamp with explicit offset or
Z; every signed-in person sees a gold strip below the header until they
dismiss it. A dismissal belongs to the person and the revision, so it holds on
every device; editing creates a new revision that everyone sees again. Remove or
expiry hides it for everyone. The private durable
`state/planned-downtime.json` survives release changes and normal reboot,
but is not restored from old project backups. This is informational:
it does not pause monitoring or appear on the Cloudflare error page while
the host is actually offline.

### Separate operator-only checklist — NOT yet accepted

After reviewed deployment, with explicit permission and a maintenance
window, no active backup/update, and an approved test identity:

- [ ] Record full release SHA, desired/observed access, configured jobs, backup
      health, FileVault and current configured worker state. Confirm
      `npm run pilot -- status --json` and the external dashboard; no secrets
      in evidence. In a disposable label/test config first, verify
      `launchctl print-disabled gui/$(id -u)`, generated plist syntax with
      `plutil -lint`, the `caffeinate` manual and `pmset -g assertions` /
      `pmset -g batt` behavior. Never modify another job or power preferences.
- [ ] Lid open on AC for 24 hours with approved open access: record
      start/end status, assertion and sleep-log summary and monitor history
      (no down events). Test battery release separately; never claim lid-close
      prevention.
- [ ] In a disposable pilot or explicitly approved live maintenance window,
      with no backup/update, terminate only the recorded API **child** with
      SIGKILL (not its supervisor, database or another process); time recovery
      to exact operator origin/port and healthy DB. Expect within 60 seconds
      and a new recorded start; a legitimate backup gate may delay startup.
- [ ] Unexpected outage: in the test pilot interrupt tunnel/network while
      keeping saved access open (do not use intentional Pause). Keep it
      unavailable for 20 minutes despite automatic restart, record one phone
      down alert, restore the same approved connection, record one recovery.
      Separately Pause access, verify closed consent and sticky monitor pause;
      verify a late heartbeat cannot rearm it, then explicitly open only if
      authorized.
- [ ] Use only a disposable synthetic backup destination to rehearse a
      terminal backup failure and verified recovery. Record one phone failure
      and one recovery and truthful status. Never damage a real backup.
- [ ] Reboot/login with FileVault enabled, no auto-login: before login
      unavailable; after login previously authorized API/tunnel and schedules
      return, exact release and data unchanged. Repeat while paused and while
      stopped: no unexpected reopen/start. Check worker state against the
      installed release and repeat the transcription checks below when
      enabled. Restore the original approved access state.
- [ ] With authorized synthetic admin/member browsers, check the notice
      action, validation, strip, independent dismissal, revised notice,
      remove/expiry and reload/reboot persistence; reject non-admin writes.
      Check actual font/geometry and controls at 1280×800 and 1024×768 against
      TL1104 r2. Explicit offset entry and the existing Research account
      disclosure differ intentionally from the prototype's mock time text
      and full shell menu.

No actual Mac, power assertion, launchd, 24-hour soak, unexpected 20-minute
outage, reboot/login, external monitor account or phone delivery was
exercised by the Linux build. Synthetic test evidence is separate from
these operator checks. Do not interpret a passing software gate as live
acceptance or an uptime promise.

## Backups

Every hour at quarter past, with reduced CPU/disk priority. If the Mac slept
through it, launchd runs one backup on wake; after a restart the next one is at
the next quarter past. With the shared catalog on, the backup closes both
services while it runs, so it stays nightly at `PILOT_BACKUP_HOUR` (default
3 am).

1. A PostgreSQL dump plus the exact transcript object versions and a
   checksummed manifest, copied **while people keep saving**: the dump and the
   inventory share one snapshot, and stored versions never change. If something
   is deleted before it is copied, the backup fails and is retried. Only the
   backup taken during `update`, when the services are stopped, takes the
   write gate.
2. Packed and **encrypted on the Mac** (AES-256-GCM, 1 MB authenticated chunks,
   per-file key from the master key). Tampering, truncation, reordering or the
   wrong key is detected; nothing is restored from a damaged file.
3. Copied to `PILOT_BACKUP_DESTINATION` (default: an iCloud Drive folder, so it
   leaves the Mac) as `vera-research-<UTC time>-<random>.verabk`, never
   replacing an existing file, with the folder entry flushed to disk, then
   **re-read and fully verified** at the destination before anything is
   pruned.
4. Retention: the newest 24, plus the newest of each of the last 24 hours, 30
   days, 8 ISO weeks and 12 months that have a backup. Time asleep does not
   shorten that history. Known limit (#1256): a manual backup made before that
   hour's scheduled one counts as that hour's backup, so the oldest hourly
   backup can be deleted early, normally less than an hour before the next
   scheduled run would delete it. The daily, weekly and monthly backups are not
   shortened. Only exact backup file names are ever deleted.
5. A failure is recorded, shown first in `status`, and pops a macOS
   notification. Nothing fails silently.

Weekly (`PILOT_DRILL_WEEKDAY`, default Sunday) the **restore drill** decrypts
the newest off-device backup, restores it into a brand-new
`vera50_test_drill_*` database and folder with all #50 integrity checks
(dump checksum, every pinned object hash, table counts and digests), then
deletes both. The drill reports the number of Library audio files verified,
and `status` retains that number in the last successful drill record.
`status` flags a backup older than 3 h (36 h with the shared catalog) or a drill
older than 8 days.

**Space:** about 70 files are kept, so allow 70 times the newest backup's size in
the destination (9.4 MB each on December 29, 2026: about 0.7 GB). Each hourly
upload is a full copy, about 0.23 GB a day at that size.

An install made before hourly backups stays nightly until `update` installs a
release that has this change. `install` checks the installed release, not the
checkout: an older one pauses saving for each backup, so `install` keeps it
nightly and says so. Until then `status` may report the nightly backup as old.
`install` without `--load` only rewrites the files, and `install --load` never
stops a restore drill.
If a backup is running it leaves that backup and its old schedule alone and says
so: run it again when the backup finishes. The drill's newest restored backup is
never pruned. Check the schedule with
`launchctl print gui/$(id -u)/com.vera-research.pilot.backup`.

### The backup key (Producer action)

The key lives at `PILOT_BACKUP_KEY_FILE` on the Mac, **never** in the backup
folder. After `backup-key create`, run `backup-key show` and save the key in
your password manager. If the Mac is lost and the key isn't saved elsewhere,
**no backup can be restored**. iCloud only ever holds encrypted files.

### Disaster recovery (new or repaired Mac)

Keep the tunnel disconnected throughout recovery. If it is running, use
`npm run pilot -- disconnect` before restoring.

1. Install Postgres.app and create the pilot and drill roles (setup step 2).
2. Restore the code checkout and `pilot.env`, and put the saved key back into
   `PILOT_BACKUP_KEY_FILE` (`chmod 600`).
3. `npm run pilot -- recover "<backup folder>/vera-research-<time>.verabk" "<new empty folder>"`
   verifies and restores into a new database named
   `vera50_test_recovered_<time>` and the new folder.
4. As the Postgres.app superuser:
   `ALTER DATABASE "vera50_test_recovered_<time>" RENAME TO vera_pilot;`
   `ALTER DATABASE vera_pilot OWNER TO vera_pilot;` then, connected to
   `vera_pilot`: `REASSIGN OWNED BY vera_drill TO vera_pilot;`
5. Point `PILOT_OBJECT_ROOT` at the new folder, run `npm run pilot -- check`,
   then `start`. Rehearsed on 2026-11-20 against PostgreSQL 18 (see PR).
6. Keep remote access closed while reconciling the restored project
   memberships with the Producer's current approvals. A backup predating a
   revocation or role change contains the old grant. Verify that those changes
   are reapplied and that the affected accounts are denied the corresponding
   access before making the pilot available to friends again. If the current
   grants cannot be verified, keep remote access closed.

## Going live: Producer checklist

None of these were done by #53. Each needs your explicit go-ahead.

1. **Turn on FileVault** (System Settings → Privacy & Security). It is
   required to remain **on**; the pilot stores transcripts and the database
   on this disk. The Producer reports it is enabled (#279); verify locally.
2. **PostgreSQL:** install Postgres.app (free; Homebrew can't supply
   ready-made PostgreSQL for this Intel Mac). Keep it on `localhost` only.
   Create a `vera_pilot` role and database (not superuser) and a `vera_drill`
   role with `CREATEDB` only.
3. **Domain:** a domain you own on Cloudflare (free plan), for example
   `research.<your-domain>`. Buying a domain costs money and needs approval.
4. **Public boundary:** keep the exact hostname free of an Access email
   gate; require cache bypass for private and API responses. The public
   shell is anonymous; Cognito remains admin-create-only. Confirm the new
   boundary in Producer Controls only after #278 and explicit approval.
5. **Cloudflare Tunnel:** `cloudflared tunnel login`, `cloudflared tunnel create vera-research`,
   `cloudflared tunnel route dns vera-research research.<your-domain>`.
6. **Cognito** (#51): admin-create-only user pool and a web client whose
   callback is exactly `https://research.<your-domain>/cloud-api/auth/callback`
   and logout `https://research.<your-domain>/`. Never a desktop custom scheme.
   Create the Producer’s account and copy its immutable `sub` from Cognito.
7. Fill in `pilot.env`, including `PILOT_PEOPLE_PRODUCER_SUBJECT` set to
   `cognito:<configured issuer>#<immutable sub>`. Run `npm run build:web`,
   `npm run pilot -- backup-key create`, `backup-key show` (save it), `check`,
   `tunnel-config`, then `install --load`.
8. Take a first `backup` and `drill`. While paused, Check again verifies
   local configuration and Cognito URLs, not public availability. Only
   with explicit Producer approval, run `connect`. It checks the actual
   anonymous public session response and pauses again if that fails.
9. **Acceptance test with two friends** on their own networks and devices:
   first sign in as the Producer and save the profile. Once admitted, each
   friend signs in and sees only their projects. An anonymous visitor can reach
   sign-in but cannot read protected data, and an unapproved account cannot
   sign in; pair Chrome and save a synthetic quote; you close the lid and they see the unavailable message; on wake it
   recovers. Then `disconnect` and confirm they're cut off.

## Cutover from the old email gate (#979)

This is a separate operator-authorized migration, not a deployment performed
by this ticket. Keep outside access paused throughout preparation. Do not
remove the live Access application or expose the public shell without
Matthew's explicit approval and the #278 review of the new boundary.

1. Record the currently installed release, exact origin, tunnel route,
   account pool and Producer identity. Run the existing release's
   `disconnect` and verify saved intent is closed and the tunnel is unloaded.
   Stop Producer Controls and any People/queue operations; confirm no owner
   is active. Make a verified backup and a private copy of the old environment
   and People journal (never put them in Git, logs or shared storage).
2. Prepare a separate mode-0600 new environment. Set
   `PILOT_PUBLIC_AUTH_MODE=vera`; remove `CF_ACCESS_TEAM_DOMAIN`,
   `CF_ACCESS_AUD`, the retired `PILOT_PEOPLE_CF_*` settings,
   and `PILOT_MONITOR_ACCESS_CLIENT_*`. Retain the explicit
   `PILOT_PEOPLE_SOLE_WRITER=yes` attestation only when the sole-writer
   prerequisite remains satisfied.
   Keep the outbound tunnel identity/credential, exact origin, ports,
   Cognito client/pool, immutable Producer identity, private operator token,
   AWS account/profile, backups and monitoring check IDs/management key.
3. If a v1 People journal exists, migrate it **offline** from the matching
   new release, with both private env files and the original journal intact.
   The old settings are required to prove the legacy deployment binding,
   not to contact Cloudflare. Use the following helper from the repository
   root; replace the example absolute paths with the private files. The
   pilot home must be the real journal's home.

   ```sh
   node --import tsx --input-type=module <<'TS'
   import { join } from "node:path";
   import { readPrivateEnvFile } from "./scripts/pilot-host/files.ts";
   import { FilePeopleJournal } from "./scripts/producer-controls/people-journal.ts";
   import { migrateLegacyPeopleJournal } from "./scripts/producer-controls/people-providers.ts";
   const oldEnv = await readPrivateEnvFile("/private/old-pilot.env");
   const newEnv = await readPrivateEnvFile("/private/new-pilot.env");
   const pilotHome = "/private/pilot-home";
   await migrateLegacyPeopleJournal(
     new FilePeopleJournal(join(pilotHome, "state", "people")),
     oldEnv,
     newEnv,
   );
   TS
   ```

   Only completed/undone v1 records with matching deployment and receipts
   migrate. Pending/undoing operations or mismatched identities/revisions
   require manual private reconciliation before retry. The helper archives
   original bytes as owner-private `journal.v1.json` before atomically
   writing v2. Do not delete the archive or journal to resolve a refusal.
   No provider calls or policy replay are made. Retain the old private
   configuration until reconciliation is complete.

4. Install matching API and Producer Controls from the reviewed release
   while closed; do not adopt old open consent. Generate the tunnel config
   anew and validate its one exact hostname, dedicated loopback API target,
   private-path refusal and catch-all 404. Confirm the private diagnostics
   report `pilotPublicAuthMode: "vera"` with exact origin and port.
   The old invite-list confirmation, old reachability sample and old #48
   walkthrough cannot certify the new boundary. Reconfirm the new checklist;
   keep historical evidence private.
5. With separate authorization, remove the exact site's edge Access gate,
   retain cache bypass and verify the proxy overwrites connecting-IP headers.
   Explicitly open access and check the real anonymous HTTPS response;
   failure pauses the tunnel. Verify anonymous protected-route refusal,
   private operator/owner/worker route denial, Cognito unapproved-account
   rejection, approved reviewer sign-in and Chrome pairing/quote save with
   synthetic data. #874's store submission and #875's request-page enablement
   remain separate. Pause access after testing unless separately approved.
   Revoke retired scoped management/service credentials only when approved.
6. On failure keep the tunnel paused. Reconcile the exact release, private
   settings and journal with the operator; do not restore old public consent,
   downgrade authentication, blindly replay an old journal, or reuse the
   retired Access approval. A rollback must use the matching old release,
   old private configuration and reconciled original journal; never discard
   new operations or their receipts.

## Security boundaries (unchanged guarantees)

- No router port forwarding; the tunnel is outbound-only and forwards one
  exact hostname to `127.0.0.1:43211`. Everything else gets 404.
- PostgreSQL, the operator port and `/local-agent` are never reachable
  through the tunnel. Forwarded headers are only accepted from loopback
  (#51), and the operator port refuses them entirely.
- No development bearer tokens in browser mode (#51). Production config
  refuses to start without browser auth, Mac-pilot mode and explicit `PILOT_PUBLIC_AUTH_MODE=vera` with no
  contradictory Access settings.
- Diagnostics counters keep no emails, IDs, URLs or tokens.

See `managed-migration.md` for moving off the laptop later.

## How long people stay signed in

Hosted sign-in lasts 30 days from the last full sign-in and survives restarts.
`state/sign-ins.enc` in the private pilot folder holds the signed-in browsers,
encrypted with a key derived from `COGNITO_CLIENT_SECRET`. It protects a copy of
that file, not a Mac account that can also read `pilot.env`.

- Sign-out, and removing or disabling a person, still end access at once.
- To sign everyone out, stop the API, delete `state/sign-ins.enc` and start it.
  Changing `COGNITO_CLIENT_SECRET` does the same.
- The file is deliberately not backed up, so everyone signs in again after a
  move to another Mac.
- `BROWSER_SESSION_IDLE_MS` and `BROWSER_SESSION_ABSOLUTE_MS` can shorten it.
- The Mac-only launcher keeps its limits: 30 minutes idle, 8 hours in total.

Each time a supervisor stops its service, `logs/*.log` has a `stopping` line with
the reason just before the `exited` line.
An "off" recorded by `stop` or `disconnect` stops the service at once. If the permission file or macOS's
own list just can't be read as a clear yes, the log gets a `doubtful permission
check` line saying what was read, and the service stops only after five such
checks in a row, about five seconds. When macOS does not answer at all, or
doubtful and unanswered checks alternate, it stops after one minute without a
clear yes, and the line repeats the last doubtful reading.
