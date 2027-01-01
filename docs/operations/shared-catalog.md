# Shared catalog: backup, update and restore for both services

Script to Timeline #1256. One PostgreSQL database holds the catalog (`public`)
and Authoring (`stt_authoring`). Shared mode is **off**. Nothing in this file has
been run on the Producer's Mac, and nothing here turns it on. One setting will:
`PILOT_SHARED_CATALOG=on`.

Research's credential listener for Authoring (#2055) is off when
`AUTHORING_RESEARCH_PORT` is unset in `pilot.env`. That one setting turns on both
sides: Research binds the listener to `127.0.0.1` on its own port, using the existing
`front-door.secret`, and the host tells Authoring where it is. Authoring then also
needs its media places in `shared.env`, or shared mode refuses to start and names
what is missing:

| Setting                         | Meaning                                                                     |
| ------------------------------- | --------------------------------------------------------------------------- |
| `SHARED_RESEARCH_PYTHON`        | The Python program with Authoring's locked packages                         |
| `SHARED_RESEARCH_MEDIA_ROOT`    | The folder that holds Authoring's verified copies of clips                  |
| `SHARED_RESEARCH_PREPARED_ROOT` | Optional. Prepared build inputs, in one folder per project, named by its ID |

Finished cuts are read from the folder Research writes them to (`CLIP_EXPORT_DIR`).
Without `AUTHORING_RESEARCH_PORT` these three are ignored. None of them is a
credential: Authoring proves which person is asking, for each read. A credential
lasts 30 seconds, and stops at once when the person leaves a project it was given
for, even if they are invited back.

Through this listener, any member can read, but only someone who can edit the
project can start a clip cut. Two cuts run at once; a third is told to try again
(`503`, `clip_cuts_busy`). A cut stops, and its files are removed, when everyone
waiting for it has gone or the service closes. The port must differ from every
other one, `PILOT_OWNER_PORT` included, or Research refuses to start and says why.

## The hourly backup (#1239)

Every hour at quarter past, one encrypted backup of both services and their files
is made **while people keep saving**. Nothing closes and nobody is signed out. It is
`sharedLiveBackup`, and `backup` runs the same thing by hand.

- **One moment.** Research and Authoring are in one PostgreSQL database, so one snapshot
  holds both. The dump and the list of files come from that snapshot. Stored files
  never change, and Authoring keeps a picture on disk before a script can mention it.
  So files copied a little later are still the right ones.
- **The journal** is not in the database. It has to be the same before and after the
  snapshot, and until the backup is recorded. If a member, a role or a project changes
  meanwhile, that backup is thrown away and tried once more after 3 minutes. The change
  itself goes through. The backup never takes the journal's writer lock.
- **Something deleted during the copy** also makes that backup fail and try again.
- **Edits typed in the last seconds** may not be in the script's history yet. They are in
  the backup, and Authoring finishes them when it starts after a restore. All pictures
  Authoring holds are copied, because such an edit may be the only thing naming one.
- **Cut off** (a crash, a power cut): nothing was closed, so there is nothing to recover.
  It was never listed, and the next backup removes what it left. Good backups are
  untouched.
- **Updates and restores** wait up to 2 minutes for a running backup. A backup and a drill
  wait up to 10 minutes for each other. `start`, `stop`, `connect` and `disconnect` do not
  wait.

Retention and space are as in [the hosting guide](mac-pilot-hosting.md#backups): about 70
files. `status` warns when the newest is older than 3 hours. The **weekly drill** still
closes both services, because its throwaway copy needs the shared logins switched off.
A release from before this change also closes both for a backup, so it stays nightly.

With `SHARED_JOURNAL_SAME_DISK=on`, the journal broker makes the journal copy for a backup
within about 10 seconds. If the Mac is lost in those seconds, `restore-lost
--journal-snapshot` names the newest backup as one the journal has never seen. Move that
one file out of the folder, and restore the backup from an hour earlier.

## What each of the other operations promises

All four stop and drain both services first, under one fence. They live in
`scripts/pilot-host/shared-release.ts`.

| Operation                | Ends with                                                                                                                                                                  |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runSharedNightlyBackup` | Only for the weekly drill. One encrypted backup of both services and their files; the same database reopened, row for row unchanged. `{ drill: true }` also test-restores. |
| `runSharedUpdate`        | Migrations run on a verified copy, and the copy opened. If anything fails, the untouched original reopens with its previous releases.                                      |
| `runSharedRestore`       | An earlier backup opened, after every later removal is applied and every old session, pairing and agent credential is outdated.                                            |
| `reopenSharedOriginal`   | The way out of an interrupted operation: the database that was running, opened again.                                                                                      |

If a step cannot be proved, both services stay closed. That is deliberate.

## After a restore

- Anyone removed, or whose role changed, after the backup is not a member. Invite
  them again.
- Unanswered invitations are cancelled and "open to join" is off, because
  cancelling them after the backup leaves no record to replay.
- Everyone signs in again, and build agents and Chrome extensions are paired
  again.
- If a project changed owner after the backup, the restore refuses until the
  operator names its owner (`owners: { projectId: userId }`).
- Anyone removed cannot join again when the project is opened to join. Invite them.
- If the command says some accounts were made after the backup and removed or shut out
  since, the restored copy has never heard of them. First check that none of them was
  invited back, because the journal does not record invitations, or is still in another
  project, because leaving one project is enough to be counted. Then block the others in
  Cognito and reconcile VERA account admission.
- A project deleted after the backup is closed in the restored copy too, whoever
  was in it. It needs no owner named (#286).
- A project archived, restored or renamed after the backup has its earlier state
  or name again. Archive or rename it again if needed.

The replaced database is left closed. Delete it by hand once it is not needed.

Once any project has been deleted, do not go back to a release from before #286: it
cannot read that journal record, so its maintenance refuses.

## Commands

All are `npm run pilot -- <command>`, and need `PILOT_SHARED_CATALOG=on`.

| Command                                    | What it does                                                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `backup`, `drill`                          | Both services in one backup; a drill also restores it into a throwaway copy and compares every row            |
| `status`                                   | Adds both services, the releases open together, an unfinished operation, and the backups that can be restored |
| `restore OPERATION [--owner PROJECT=USER]` | Opens a listed backup. See "After a restore"                                                                  |
| `restore-lost FILE …`                      | Only when the original database is gone. See below                                                            |
| `update`                                   | Builds both `main` branches, rehearses, and installs them together                                            |
| `update --recover`, `update --undo`        | Only while an update is open but unfinished: try the start again, or go back                                  |
| `shared-recover`                           | Finishes whatever stopped part-way                                                                            |
| `shared-activate DATABASE PICTURES`        | The first opening, at the cutover                                                                             |
| `start`, `stop`, `install`, `check`        | As before, for both services and the broker                                                                   |

Both services are closed while a drill, an update or a restore runs, not while a backup
does. People stay signed in after a drill or an update, except in the Mac-only launcher,
which is opened again. A restore signs everyone out: it deletes
`state/sign-ins.enc`.

Authoring writes retained quote pictures into the folder the active shared release
backs up. When the build agent or Prep Media runs on the same Mac and under the
same login, set `VERA_SHARED_RELEASE_FILE` in that process's environment to the
absolute path of `$PILOT_HOME/state/shared-release.json`. That file follows updates
and restores. Without this setting the build uses the standalone home folder.

Countdown clips (`SHARED_COUNTDOWN_ROOT`) are **not** in the backup. A restore on the
same Mac finds them, because they never change. A new Mac would not have them, so
people keep their own copies.

## The journal without a second disk (#1238)

`SHARED_JOURNAL_SAME_DISK=on` in `shared.env` lets both journal folders sit on this Mac's own
disk. They must still be private, separate, and outside iCloud Drive, Desktop, Documents, the
pilot home and the backup folder. Nothing else about the journal changes.

VERA then also makes an encrypted copy of the whole journal, a `vera-journal-….verabk` file: at
the first opening, after every membership change and project deletion, after every backup, and
after `restore-lost`. The same `backup.key` opens it. Each copy is first queued in the second
journal folder (`outbox`), so none is lost by a crash. The journal broker then sends the queue,
oldest first, to `PILOT_BACKUP_DESTINATION`, from a process of its own that is stopped after two
minutes and tried again every minute. Neither a change, a backup nor a start waits for iCloud.
While the broker is stopped, copies stay queued. `restore-lost` alone makes one try itself, of at
most 30 seconds, because on a new Mac the broker may not run yet. A copy that could not even be
queued (a full disk) is not made again once a later one succeeds, which holds everything it had.

`PILOT_BACKUP_DESTINATION` must then be a folder in iCloud Drive. The first opening and
`restore-lost` refuse if macOS does not sync it, or if `backup.key` does not work. They cannot
know whether you saved a copy of that key elsewhere: without one, no copy can ever be opened.

A copy is never changed afterwards. Old ones are removed only once a newer one is known to be uploaded.
VERA keeps at least 24, and each grows by about 1 KB per backup: after a year of hourly backups
roughly 10 MB each.

`status` says which copy is newest and whether iCloud has uploaded it. It warns when a change
is not copied after 15 minutes, or a copy has waited 24 hours for its upload.

**What can still be lost.** VERA cannot make iCloud upload. If the Mac is lost while it is
asleep, offline, or iCloud Drive is full, these are gone, and that can be **days** of them:

- every script, edit, picture and row saved since the newest backup that was uploaded. The
  journal never holds any of these;
- the record of who was removed, whose role changed and which projects were deleted since the
  newest uploaded copy. `restore-lost` cannot see that they are missing, so it asks about
  every account and every project. **A deleted project opens again if you name an Owner for
  it, and a removed person can be invited again by mistake.**

With two disks, only a loss of both disks loses that record.

## If the database itself is gone

A dead disk, a new Mac, or a database damaged beyond use. The
[design](../design/1256-lost-original.md) says why it works this way. **Never tried on a
Mac.** Everything saved after the backup is lost, and only the Owners you name get in.

1. If the old Mac or its disk can still start, switch it off. Replace the tunnel's
   credential, so an old copy cannot go on serving people.
2. If the old database is there but damaged, keep its PostgreSQL folder and start a new,
   empty server. Use the same superuser name, major version, encoding and locale.
3. On a new Mac, set up `pilot.env`, `shared.env`, the folders and the secrets first, and
   put back `backup.key` from its recovery copy.
4. Find the **newest** copy of the second journal folder. Never edit or empty it.
5. Look: `npm run pilot -- restore-lost /path/vera-shared-….verabk --journal /old/second/folder`.
   If the journal was on the lost disk (`SHARED_JOURNAL_SAME_DISK=on`), first put every
   `vera-shared-…` and `vera-journal-…` file from iCloud Drive in one folder, let them all
   finish downloading, and use `--journal-snapshot` instead. It uses the newest copy or
   refuses. It never falls back to an older one: it names a file that is damaged or
   conflicting, and moving that file away is your decision. Only a `.partial` file, which the lost
   Mac never finished, is passed over with a warning: a newer change is then missing. With neither, use `--journal-lost`. A new server first asks for the four
   passwords. This stops both services and opens nothing.
6. Check what it prints: when the backup was taken, newer backups, projects and people.
   Without the journal it cannot say which other backup is newer: look at each. Nor can it
   say which projects were deleted since: answer `nobody` for those, or they open again.
7. Point `SHARED_JOURNAL_PRIMARY` and `SHARED_JOURNAL_SECOND` in `shared.env` at two new,
   empty folders on two disks, or on one with `SHARED_JOURNAL_SAME_DISK=on`. Look once more if anything else changed.
8. Repeat step 5 with `--confirm FINGERPRINT --old-host-stopped` and, for every project,
   `--owner PROJECT=USER` or `--owner PROJECT=nobody`. Projects it lists as deleted need
   none. Without the journal, or from
   a snapshot, also `--keep`
   or `--shut-out` for every account it lists. **Shutting someone out cannot be undone yet.**
9. If it says that nothing was started or a schedule is not loaded, as on a new Mac, run
   `npm run pilot -- install --load`.
   If it says that the new journal was **not copied** to the backup folder, never restore from the
   old `vera-journal-…` files again, and wait until `status` says the new copy is uploaded.
10. Take a backup at once. Invite everyone else again.

Without the journal, membership numbers restart at a random place in a range of 500 million,
so old ones are not met again in practice. There is room for at least four such restores.

If it is cut off, run `shared-recover`: it finishes the restore or takes all of it back.
Countdown clips are not in the backup, so a new Mac does not have them.

## If something stops part-way

Run `npm run pilot -- status`. It names the problem and the command.

- **A crash or power cut during an operation:** both services stay closed. Run
  `shared-recover`. It stops what launchd started again, proves every process is gone,
  clears the locks they left, and reopens the database that was running.
- **The very first opening (`shared-activate`) was cut off:** the same command. If the
  gate had opened, it finishes. Otherwise it takes everything back, and you run
  `shared-activate` again. Nobody can get in meanwhile, and the catalog's people,
  projects and scripts are not touched. What it had made is kept in folders named
  `abandoned-…`. It must be the same
  PostgreSQL server. Only if that server is lost for good and `state/shared-release.json`
  does not exist: move the contents of `shared/gate` and both journal folders, and
  `state/shared-operation.json`, to a folder of their own, and begin the cutover again.
- **A membership change was interrupted:** the same command. The change is recorded
  as either made or not made, never guessed.
- **An update opened but did not start:** saving is still closed. Use
  `update --recover` or `update --undo`.
- **"Still running outside launchd (pid N)":** nothing was closed. Find out what that
  process is before stopping it, then run `shared-recover`.
- **"Do not belong together", or a journal whose copies differ:** nothing was changed.
  Keep both closed and look at the named files. Never delete the journal.

## Steps that must happen on the Producer's Mac

None of these is authorized by the change that added this file. They belong to
the cutover (#287, #288), with the Producer present.

1. Record where the Authoring database runs and what it holds: database name,
   table counts, migration receipts, live edits still waiting to be saved, and
   the quote-picture folder. Read only.
2. Choose two separate disks for the authority journal. One folder on each,
   private (0700), outside the pilot home, the object folder and every backup.
   The code refuses two folders on the same disk, unless `SHARED_JOURNAL_SAME_DISK=on`.
   With that setting, do the practice below before the switch.
3. Take a normal backup of both current databases and pass a restore drill.
4. Stop both services. Copy the old Authoring records with
   `relocateAuthoringArchive` (Script to Timeline); it only reads the old
   database and compares every row afterwards.
5. As the PostgreSQL superuser run `provisionSharedRoles`, then
   `provisionSharedCatalog`. Set passwords for the four login roles with
   `\password` in `psql`, never on a command line.
6. Run each release's `npm run shared:migrate`. Compare the digests from
   `sharedReleaseDigests` with those from a rehearsal on a throwaway copy.
7. Run `npm run pilot -- shared-activate DATABASE "$HOME/.local/state/vera/research-quote-pictures"`
   as the account that runs Authoring. Replace `DATABASE` with the catalog name.
   The pictures folder must already exist, be private (0700) and contain every
   saved picture. Use that folder even before the first picture is saved.
   Keep backups in a separate folder. Neither folder can contain the other.
   The gate folder and both journal folders must be empty, and outside access
   off (`disconnect`). Only afterwards, when people may come in, run `connect`.

### Settings for the switch

`shared.env` beside `pilot.env` (0600) holds the nine required places listed in
[section 13.1 of the design](../design/287-front-door.md). Also make, each 0700:
`shared/gate` and `shared/run` in the pilot home, the secrets folder, both journal
folders, the assets folder and the countdown folder. The secrets folder holds
`research.password`, `authoring.password`, `broker.password`, `maintenance.password`,
`operator.password` (the four logins and the superuser, 16 characters or more) and
`front-door.secret` (one random value of 43 to 128 characters), each 0600. Never type
one on a command line.

- For "Report a problem" also save the intake token Authoring uses today as
  `intake.token` (0600) in the secrets folder. The `Report a problem` line in
  `status` says whether the running Authoring service can read the GitHub intake repository.
  Restart both services after changing it. `check` names a file that is unusable.
- PostgreSQL must check passwords on 127.0.0.1 (`scram-sha-256`). Postgres.app trusts
  local connections until `pg_hba.conf` is changed.
- `PILOT_PG_BIN` must hold `initdb` and `pg_ctl` of the server's own version, and Node
  must be 24.19 or later.
- Leave `AUTHORING_THROUGH_TUNNEL` unset. Never add Authoring's port to a tunnel.
- To replace a secret: `stop`, change the file, `start`.

With all of that in place and the catalog provisioned, the switch is
`PILOT_SHARED_CATALOG=on`, then `shared-activate`, `install --load` and `check`. It
cannot be set back to `off` after the first opening.

### Practice: losing the Mac

Needed before the switch when `SHARED_JOURNAL_SAME_DISK=on`. Use a throwaway installation with
test data, its own PostgreSQL server, backup key and iCloud Drive folder. Nothing live.

1. Set the setting, open the shared catalog, and add a second person and a second project.
   Save the backup key where you would really keep it.
2. Run `backup`. Wait until `status` shows that verified backup as uploaded and the latest
   journal copy, which vouches for it, as uploaded with no changes still to copy. Then remove
   the person and delete the project. Wait for `status` to show that the new journal copy is
   uploaded with no changes still to copy.
3. Pretend the Mac is gone: stop everything, and use none of its folders again. Best is another
   Mac. Otherwise make a new pilot home, new empty folders and a new, empty PostgreSQL server.
4. Download the backup and every `vera-journal-…` file from iCloud.com into a new folder. Take
   the backup key from where you saved it. Use nothing else.
5. Run `restore-lost … --journal-snapshot`, look, then confirm.
6. Check: the script, its history and its pictures are as in the backup; the removed person
   cannot get in; the deleted project is closed; `status` shows a new journal copy.
7. Check that it refuses, and names the file: with the newest copy cut short, with a file
   called `… 2.verabk`, and with no `vera-journal-…` file at all.
8. Do steps 1 to 5 again, but turn Wi-Fi off only after `status` confirms both baseline files
   are uploaded, as in step 2. Remove the person and delete the project while offline, then
   continue to step 3. The look must say that later decisions are unknown and ask about the
   person. It cannot know about the deletion: answer `nobody` for that project.
9. Write down how long uploads took and what step 8 lost. Matthew accepts that, or the switch
   waits.

### Short check on the Mac, before the switch

Run this in a Terminal on the Mac as the pilot's login user, from the Research
checkout. Use Node 24.19 or later in the Node 24 series. Install dependencies
in Research and in a separate Script to Timeline checkout first.

1. Set the Authoring checkout and run the default checks.

   ```sh
   export VERA_AUTHORING_CHECKOUT=/absolute/path/to/vera-script-to-timeline
   npm run pilot:mac-check
   ```

   The command prints its checks and estimated disk use before creating scratch.
   It uses invented people and scripts, the newest installed PostgreSQL server
   tools including Postgres.app, and a separate cluster with password
   authentication. It runs at reduced priority with a private home under
   `/var/tmp`, the `com.vera-research.mac-check.` label prefix, loopback ports
   27171–27176 and a 64 MiB disk image for the second journal. Ordinary runs
   remove the image and scratch on exit. macOS retains disabled overrides for
   the run's unique labels.

2. To repeat a single check, use the matching command. Each starts from a
   fresh catalog and runs its prerequisites.

   ```sh
   npm run pilot:mac-check -- --only activate
   npm run pilot:mac-check -- --only install
   npm run pilot:mac-check -- --only launchctl
   npm run pilot:mac-check -- --only ps
   npm run pilot:mac-check -- --only stop
   npm run pilot:mac-check -- --only kill
   npm run pilot:mac-check -- --only backup
   npm run pilot:mac-check -- --only drill
   npm run pilot:mac-check -- --only restore
   npm run pilot:mac-check -- --only backup-time
   ```

   The install check runs `install --dry-run` then `plutil -lint` on all
   seven plists. The launchd check reads `print` and `print-disabled`. The
   stop check adds three seconds inside the Research drain and waits for the
   original child to record successful shutdown on exit. The kill check observes that child's exit and the
   front door's return. The restore check saves a synthetic edit after the
   backup, reads it back, then verifies that restore recovers the backed-up
   history. The timing check requires both synthetic listeners to stay
   up during a backup, and measures when they are down during a drill.

3. For the update, prepare two release folders. Use a Research release that
   supports rehearsal launchctl protocol 2, with dependencies and built
   `dist/web`. Use Authoring with dependencies installed. Each folder needs a
   release manifest or Git HEAD. The command refuses older Research releases
   and stages independent copies without Git metadata or local Python
   environments. Links in each copy must resolve inside that release. The
   rehearsal launcher checks the identity and contents of each generated plist
   before forwarding it to launchctl, including across the update.

   ```sh
   npm run pilot:mac-check -- --only update \
     --research-release /absolute/path/to/research-release \
     --authoring-release /absolute/path/to/authoring-release
   ```

4. Rehearse a lost host with the same prepared pair. Use a Research release
   that includes the lost-host check.

   ```sh
   npm run pilot:mac-check -- --only lost-host \
     --research-release /absolute/path/to/research-release \
     --authoring-release /absolute/path/to/authoring-release
   ```

   The first synthetic host backs up both apps and then permanently closes
   a project. After that host is removed, a fresh home and PostgreSQL cluster
   restore the backup and the surviving journal. The check verifies the script
   history and that the deleted project has no members. Both labs are cleaned up.
   For the same-disk variant, first get approval to create a new folder inside
   `VERA Synthetic Recovery Rehearsals` in the login user's iCloud Drive.
   Run the same prepared pair with `--only lost-host-snapshot` in place of
   `--only lost-host`. The check uses two same-disk journals in each private lab.
   It retains only encrypted synthetic artifacts in the run folder, waits for
   native upload receipts, and re-downloads the objects before opening a fresh
   host. The key stays outside iCloud. It also previews the older uploaded
   baseline without disconnecting the Mac and checks that the later removal
   and closure survive the confirmed recovery of the newest snapshot.
   The prepared Research release must include this variant.

5. With the Producer ready to restart the Mac, run the first command and wait
   for `before-restart PASSED`. The drill stays paused inside its dump, with
   the synthetic PostgreSQL cluster running and the journal image mounted.
   Restart the Mac to interrupt that drill, then log back in as the same user
   and return to the same Research checkout. The second command remounts the
   image, reloads the rehearsal jobs, runs `shared-recover`, and checks that
   both apps reopen at the recorded backup fence.

   ```sh
   npm run pilot:mac-check -- --before-restart
   # Restart the Mac and log back in.
   npm run pilot:mac-check -- --after-restart
   ```

6. To discard a paused rehearsal or clean up after an interrupted run, use
   the cleanup command from the same checkout and login. The ownership record
   stays in place until scratch deletion finishes, so cleanup can be retried
   if interrupted.

   ```sh
   npm run pilot:mac-check -- --clean
   ```

The PostgreSQL CI job runs the full flow with the Linux launchd stand-in,
`/dev/shm` and a simulated restart. The public GitHub Mac job runs
`npm run pilot:mac-check -- --platform-only` to check plist syntax, process
start times, and disk image mount and detach without a service login. The
Producer's Mac run still needs to record the actual GUI-domain output,
graceful bootout and process-group cleanup, real reboot recovery, and the
operations on the Mac's installed PostgreSQL version and the two supplied
releases. The timing applies to the synthetic fixture. The live catalog's
backup duration still needs its own measurement.

## Rehearsal

`npx vitest run scripts/pilot-host/shared-release.postgres.test.ts` runs the whole
story on a throwaway PostgreSQL cluster with synthetic people and scripts. It
needs the PostgreSQL 16 server programs and a second device at `/dev/shm`, so it
runs in CI and is skipped on a Mac. Set `VERA_AUTHORING_CHECKOUT` to a Script to
Timeline checkout to use the real Authoring services and migrations instead of
the stand-in.

`shared-opening-faults.postgres.test.ts` stops the first opening at every step, and
needs only this repository.

`shared-opening.postgres.test.ts`, `shared-lost.postgres.test.ts`, `shared-lost-snapshot.postgres.test.ts`, `shared-lost-faults.postgres.test.ts`,
`shared-live-backup.postgres.test.ts`, `shared-host.postgres.test.ts`, `shared-host-faults.postgres.test.ts` and
`shared-host-update.postgres.test.ts` run the real commands from the generated
LaunchAgents. They need the same, plus `VERA_AUTHORING_CHECKOUT` and Node 24. The
three `shared-host` files also run in the PostgreSQL verifier job:

    VERA_AUTHORING_CHECKOUT=/path/to/timeline node node_modules/vitest/vitest.mjs run scripts/pilot-host/shared-host scripts/pilot-host/shared-lost scripts/pilot-host/shared-opening
