# VERA Research #53: friends-only hosting on the Producer's MacBook

**What this is.** A few invited friends can use the Research website while the
Producer's MacBook is awake and online. There is **no uptime guarantee** and
**no paid always-on cloud compute**. When the Mac sleeps, restarts or is
offline, friends see a Cloudflare error page and an open tab shows
"Research is unavailable… the host's laptop may be asleep or offline; your
saved work is safe."

**What is not switched on by this work.** No tunnel, domain, Cloudflare
Access application, Cognito pool, metered storage or real Research data was
created, bought or exposed. Going live is the separate Producer-approved
checklist below.

## How it fits together

```
friend's browser ──HTTPS──► Cloudflare Access (invite list: emails)
                               │  signed Cf-Access-Jwt-Assertion
                               ▼
                         Cloudflare Tunnel (outbound-only from the Mac;
                               │            no router ports are opened)
                               ▼
  Mac: cloudflared ──► 127.0.0.1:43211  Research API + built website
                        │   1. verifies the Access token again (fails closed)
                        │   2. Cognito browser session (#51)
                        │   3. project membership on every request (#49/#52)
                        ├──► PostgreSQL on 127.0.0.1 only (#50), never tunnelled
                        └──► private transcript folder (#50)
       127.0.0.1:43114  operator port: health, maintenance, diagnostics.
                        Never tunnelled; refuses any proxy/Cloudflare header.
```

Defense in depth on the public path: Cloudflare Access at the edge,
`cloudflared` itself validating the Access token (`originRequest.access`),
the API validating it again with the Access signing keys, then Cognito and
project permissions. Removing or misconfiguring the Access application
therefore locks everyone out instead of exposing the sign-in page.

The pilot uses its own port (`CLOUD_API_PORT=43211`); the tools refuse the
development default 43111. The tunnel runs under a supervisor that starts
`cloudflared` only after confirming, on the operator port, that the pilot API
(with the expected public origin) is what's running, and stops it within
about a minute if that stops being true. The development bearer API also
refuses any request carrying Cloudflare tunnel headers. Together these mean a
development server can never end up behind the tunnel.

Every request through the tunnel arrives from `127.0.0.1`, so "loopback" no
longer proves a request is local. That is why maintenance and diagnostics
moved to the separate operator port, why the public port no longer serves
`/__maintenance/*`, and why the tunnel config also 404s those paths.

## Producer Controls (no Terminal)

Open **VERA Producer Controls** from Applications (a helper runs
`npm run controls -- install-app` once). It runs on this Mac only, keeps
working when the website or tunnel is down, and drives the commands below:
guided setup, status, Open/Pause access, backups, recovery tests, a restore
test with membership comparison, portable project export, and the #48 acceptance walkthrough. See
[Research #107](../../specs/completed/research-107-producer-controls.md).
`npm run controls -- --demo` shows the same screens with example data.

## Commands (`npm run pilot -- <command>`)

All commands read the private env file at
`~/Library/Application Support/VERA Research Pilot/pilot.env` (or
`PILOT_ENV_FILE`). It must be `chmod 600`; secrets never go in a plist,
command line or log.

| Command                                | What it does                                                                                                                                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `check`                                | Preflight: settings valid, website built, PostgreSQL tools present, backup key private, destination present.                                                                                                        |
| `status` (`--json`)                    | Friends can reach it now? API, PostgreSQL, tunnel, restarts in 24h, Access/sign-in failure counts, last good backup and drill, free disk, and a "Needs attention" list. Exit code 2 when something needs attention. |
| `update` (`--recover`)                 | Builds fetched `main` in a release folder and updates the four LaunchAgents. A failed startup restores the previous release and its catalog. `--recover` resumes an interrupted update.                             |
| `connect`                              | Starts the tunnel (refuses unless the pilot API is running). Invited friends can reach Research while the Mac is awake.                                                                                             |
| `disconnect`                           | **Stops outside access immediately**, and confirms the tunnel job is gone before saying so. Research keeps running locally.                                                                                         |
| `stop` / `start`                       | Stops tunnel and API / starts the API (local only; friends still need `connect`).                                                                                                                                   |
| `list-projects`                        | Lists local project names and UUIDs for an explicit export selection.                                                                                                                                               |
| `export-project PROJECT_UUID DIR`      | Exports one project to a new dated folder inside an existing absolute parent directory.                                                                                                                             |
| `backup`                               | Takes a consistent backup now (see below).                                                                                                                                                                          |
| `drill`                                | Restores the newest off-device backup into a throwaway database and checks it.                                                                                                                                      |
| `recover FILE DIR`                     | Disaster recovery into a new database and folder (see below).                                                                                                                                                       |
| `install [--load\|--dry-run]`          | Writes the four LaunchAgents; `--load` starts the API and schedules backup and drill, **not** the tunnel.                                                                                                           |
| `tunnel-config`                        | Writes the validated `cloudflared.yml`.                                                                                                                                                                             |
| `backup-key create\|show\|fingerprint` | Creates the backup key or shows it for your password manager.                                                                                                                                                       |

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
button would point all four LaunchAgents back at that old code. The reinstall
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
can query PostgreSQL. The updater resumes the tunnel if it was loaded before
the update, and loads the backup and drill schedules from the new release.
The existing `pilot.env`, database name and transcript folder stay in use.

Afterward, confirm `status` reports the expected full SHA on `Research API
release` and says `Nothing needs attention`. If the restore drill is overdue,
run `npm run pilot -- drill` and check status again. Sign in and check the
Producer's projects, memberships, and clips. Verify all four
`com.vera-research.pilot.*.plist` files in `~/Library/LaunchAgents` name the new
release in both `WorkingDirectory` and `ProgramArguments`. Previous release
folders can be removed once they are no longer referenced by any LaunchAgent
or an unfinished update. The encrypted backups follow the regular retention
policy.

### If an update fails or is interrupted

A build failure leaves the running services alone. A startup or health
failure stops the candidate, restores the offline backup's PostgreSQL
catalog, restores the previous plist files and loaded jobs, and checks that
the previous API answers again. The rollback requires the pilot role to own
the dedicated database, with its standard `public` schema and no custom
schemas or extensions. It recreates the application schema and restores its
data in one PostgreSQL transaction. [PostgreSQL's `psql` transaction option](https://www.postgresql.org/docs/current/app-psql.html#APP-PSQL-OPTION-SINGLE-TRANSACTION)

If power loss or a rollback error interrupts the update, keep the same
`pilot.env` and backup destination available. Confirm no updater is still
running before removing an empty `$PILOT_HOME/state/update.lock` directory
with `rmdir`. Then run `npm run pilot -- update --recover` from the checkout
and verify `status`. Recovery uses the private `state/update.json` journal
to finish an already committed release or restore the previous one. Preserve
that journal, both releases and the named backup until recovery finishes.

## Supervision, restarts, sleep and disk

- Per-user LaunchAgents (`com.vera-research.pilot.{api,tunnel,backup,drill}`),
  no root. The API and tunnel start at login and are restarted after a crash
  (15 s throttle). Each API start is recorded; `status` shows restarts in the
  last 24 h.
- Shutdown, logout and `stop` send SIGTERM: the API stops accepting
  requests, finishes in-flight ones and closes its PostgreSQL connections
  (30 s grace before a forced stop). PostgreSQL and transcript writes are
  crash-safe (#50: transactional catalog, fsync'd atomic object publish), so a
  power loss or lid close cannot leave a half-published transcript.
- Sleep simply pauses everything; on wake `cloudflared` reconnects on its own.
- API and tunnel logs rotate at 5 MB, keeping 5 files each, under `logs/` in
  the pilot home.
- **Interrupted backup:** a backup killed mid-way (power loss) can leave the
  "saves paused" marker behind. On start, the API waits for a running backup,
  and removes a leftover marker only when the backup that recorded owning it
  is no longer running. A marker with no recorded owner (a manual backup) is
  left alone and reported.
- **Disk guard:** when free space on the transcript volume drops below
  `PILOT_DISK_PAUSE_BELOW_MB` (default 2 GB), saving is refused with a clear
  message while reading keeps working. `status` reports it.
- **Transcription worker:** not run on the pilot. Friends can view, search
  and log against existing transcripts. New transcription happens on the
  Producer's own setup. `status` never claims a worker is running.

## Backups

Nightly at `PILOT_BACKUP_HOUR` (default 3 am), with reduced CPU/disk priority:

1. #50 consistent backup: the write gate pauses saves (they return "try again
   shortly"), in-flight writes drain via the operator port, then a PostgreSQL
   dump plus the exact transcript object versions and a checksummed manifest.
2. Packed and **encrypted on the Mac** (AES-256-GCM, 1 MB authenticated chunks,
   per-file key from the master key). Tampering, truncation, reordering or the
   wrong key is detected; nothing is restored from a damaged file.
3. Copied to `PILOT_BACKUP_DESTINATION` (default: an iCloud Drive folder, so it
   leaves the Mac) as `vera-research-<UTC time>-<random>.verabk`, never
   replacing an existing file, with the folder entry flushed to disk, then
   **re-read and fully verified** at the destination before anything is
   pruned.
4. Retention: newest 3, plus one per day for 14 days, one per ISO week for 8
   weeks and one per month for 12 months. Only exact backup file names are
   ever deleted.
5. A failure is recorded, shown first in `status`, and pops a macOS
   notification. Nothing fails silently.

Weekly (`PILOT_DRILL_WEEKDAY`, default Sunday) the **restore drill** decrypts
the newest off-device backup, restores it into a brand-new
`vera50_test_drill_*` database and folder with all #50 integrity checks
(dump checksum, every pinned object hash, table counts and digests), then
deletes both. The drill reports the number of Library audio files verified,
and `status` retains that number in the last successful drill record.
`status` flags a backup older than 36 h or a drill older than 8 days.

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
   currently **off** on this MacBook; the pilot stores transcripts and the
   database on this disk.
2. **PostgreSQL:** install Postgres.app (free; Homebrew can't supply
   ready-made PostgreSQL for this Intel Mac). Keep it on `localhost` only.
   Create a `vera_pilot` role and database (not superuser) and a `vera_drill`
   role with `CREATEDB` only.
3. **Domain:** a domain you own on Cloudflare (free plan), for example
   `research.<your-domain>`. Buying a domain costs money and needs approval.
4. **Cloudflare Zero Trust** (free for up to 50 users): create a self-hosted
   Access application for that exact hostname with an Allow policy listing
   your friends' emails. Copy the team name and the application's audience tag.
5. **Cloudflare Tunnel:** `cloudflared tunnel login`, `cloudflared tunnel create vera-research`,
   `cloudflared tunnel route dns vera-research research.<your-domain>`.
6. **Cognito** (#51): admin-create-only user pool and a web client whose
   callback is exactly `https://research.<your-domain>/cloud-api/auth/callback`
   and logout `https://research.<your-domain>/`. Never a desktop custom scheme.
7. Fill in `pilot.env`, then `npm run build:web`, `npm run pilot -- backup-key create`,
   `backup-key show` (save it), `check`, `tunnel-config`, `install --load`.
8. Take a first `backup` and `drill`, then `connect`.
9. **Acceptance test with two friends** on their own networks and devices:
   each signs in and sees only their projects; an uninvited email is refused by
   Access; you close the lid and they see the unavailable message; on wake it
   recovers. Then `disconnect` and confirm they're cut off.

## Security boundaries (unchanged guarantees)

- No router port forwarding; the tunnel is outbound-only and forwards one
  exact hostname to `127.0.0.1:43211`. Everything else gets 404.
- PostgreSQL, the operator port and `/local-agent` are never reachable
  through the tunnel. Forwarded headers are only accepted from loopback
  (#51), and the operator port refuses them entirely.
- No development bearer tokens in browser mode (#51). Production config
  refuses to start without browser auth, Mac-pilot mode and Cloudflare Access
  settings.
- Diagnostics counters keep no emails, IDs, URLs or tokens.

See `managed-migration.md` for moving off the laptop later.
