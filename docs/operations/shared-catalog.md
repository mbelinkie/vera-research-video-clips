# Shared catalog: backup, update and restore for both services

Script to Timeline #1256. One PostgreSQL database holds the catalog (`public`)
and Authoring (`stt_authoring`). Shared mode is **off**. Nothing in this file has
been run on the Producer's Mac, and nothing here turns it on.

## What each operation promises

All four stop and drain both services first, under one fence. They live in
`scripts/pilot-host/shared-release.ts`.

| Operation                | Ends with                                                                                                                                       |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `runSharedNightlyBackup` | One encrypted backup of both services and their files; the same database reopened, row for row unchanged. `{ drill: true }` also test-restores. |
| `runSharedUpdate`        | Migrations run on a verified copy, and the copy opened. If anything fails, the untouched original reopens with its previous releases.           |
| `runSharedRestore`       | An earlier backup opened, after every later removal is applied and every old session, pairing and agent credential is outdated.                 |
| `reopenSharedOriginal`   | The way out of an interrupted operation: the database that was running, opened again.                                                           |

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
- A project closed for good after the backup needs the closing step from #286.
  Until that exists such a restore refuses.

The replaced database is left closed. Delete it by hand once it is not needed.

## If something stops part-way

- **A crash or power cut, then a normal restart:** nothing to do. The next
  operation proves the old process is gone and carries on.
- **"Both services stay closed":** a service stopped without finishing its drain.
  Run `reopenSharedOriginal` with the same operation id. It stops what is still
  running, proves every process is gone, closes the database itself, and reopens.
- **A membership change was interrupted:** the fence closes by itself. Run
  `runSharedNightlyBackup` with the operation id in `fence.json`. The change is
  recorded as either made or not made, never guessed.
- **`gate.lock` is left behind** by a process killed in the instant it held it:
  every operation refuses. With all four processes stopped, remove that empty
  folder by hand, then recover as above.

## Steps that must happen on the Producer's Mac

None of these is authorized by the change that added this file. They belong to
the cutover (#287, #288), with the Producer present.

1. Record where the Authoring database runs and what it holds: database name,
   table counts, migration receipts, live edits still waiting to be saved, and
   the quote-picture folder. Read only.
2. Choose two separate disks for the authority journal. One folder on each,
   private (0700), outside the pilot home, the object folder and every backup.
   The code refuses two folders on the same disk.
3. Take a normal backup of both current databases and pass a restore drill.
4. Stop both services. Copy the old Authoring records with
   `relocateAuthoringArchive` (Script to Timeline); it only reads the old
   database and compares every row afterwards.
5. As the PostgreSQL superuser run `provisionSharedRoles`, then
   `provisionSharedCatalog`. Set passwords for the four login roles with
   `\password` in `psql`, never on a command line.
6. Run each release's `npm run shared:migrate`. Compare the digests from
   `sharedReleaseDigests` with those from a rehearsal on a throwaway copy.
7. `activateSharedCatalog` opens it for the first time.

The front door itself is built (#287,
[design](../design/287-front-door.md)) and off. Still to be wired before it can be
switched on: the launchd entries for Authoring and the journal broker, the host
configuration that builds a `SharedHost`, and pointing the scheduled `pilot backup`,
`drill` and `update` commands at the functions above. Until then those commands
refuse a shared catalog instead of backing up half of it.

At the cutover, also:

- Make one secret for the two services, as a private file (0600) outside both
  checkouts, holding one random 43–128 character value. Research reads it from
  `AUTHORING_FRONT_DOOR_SECRET_FILE`, with `AUTHORING_PORT`; Authoring takes the
  same path as `frontDoorSecretFile`. To replace it, stop both, change it, start both.
- Leave `AUTHORING_THROUGH_TUNNEL` unset. Authoring then works only on the Mac-only
  listener, and every Authoring address through the tunnel is refused.
- Never add Authoring's port to the tunnel.

## Rehearsal

`npx vitest run scripts/pilot-host/shared-release.postgres.test.ts` runs the whole
story on a throwaway PostgreSQL cluster with synthetic people and scripts. It
needs the PostgreSQL 16 server programs and a second device at `/dev/shm`, so it
runs in CI and is skipped on a Mac. Set `VERA_AUTHORING_CHECKOUT` to a Script to
Timeline checkout to use the real Authoring services and migrations instead of
the stand-in.
