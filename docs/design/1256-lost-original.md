# #1256: restore when the original database is lost (Tier H design)

Status: **attacked by an independent reviewer on 2026-12-24, settled before code, and
built.** The switch (`PILOT_SHARED_CATALOG`) is still off and nothing has run on the
Producer's Mac.

An ordinary restore first asks the running database what was removed since the
backup. If that database is gone, nobody can answer. So:

**The restored copy lets nobody in except the one Owner the operator names for each
project. Everyone else is invited again.** Safety never depends on knowing who was
removed.

## Who confirms, and how

The operator: whoever holds this Mac's account, the PostgreSQL superuser password and
the backup key. `restore-lost FILE` runs in two steps.

1. **Look.** Both services stop. The file is checked, restored into a closed copy and
   compared row for row. The command prints when the backup was taken, the releases, every
   project with its Owner at the time, every account, newer backups (without the journal, all
   others, because their order cannot be known), what the journal
   recorded since, and a fingerprint. The copy is then removed.
2. **Confirm.** The fingerprint, `--old-host-stopped`, and `--owner PROJECT=USER` or
   `=nobody` for every project. The fingerprint covers all of step 1 and the server, so
   it cannot be known without looking and stops matching if anything changes.

## What the copy refuses until the change is committed

Its three service logins are off, the gate is shut and both services are stopped. One
transaction then:

- removes every membership and adds only the named Owners;
- cancels unanswered invitations, turns open joining off, and blocks everyone who was
  removed from joining an open project. Without the journal that is every account, because
  anyone may have been removed from anything;
- deletes Chrome pairings (saved sign-ins are deleted beside it);
- shuts out accounts the journal or the operator names;
- starts membership numbers above every number in the copy and the journal, which
  outdates every earlier session, pairing offer and build agent credential. Without the
  journal they start at a random place in the next 500 million, because an earlier restore
  of the same backup may already have used the next ones;
- clears the old journal's permits, which belong to the old journal and the old
  server's transaction numbers, and would make every later backup refuse.

## With and without the journal

The second journal folder is enough: it holds the key, a copy and the anchor, and a
record reaches it before anything that record allows. The reader accepts one signed
record beyond the anchor, which is what a power cut can leave, and counts unconfirmed
changes as done. It must vouch for this exact backup, and must know every shared backup
in the folder; otherwise it is an old copy, and refuses.

|                                   | With the journal                   | `--journal-lost`                                  |
| --------------------------------- | ---------------------------------- | ------------------------------------------------- |
| Accounts shut out since           | Shut out again                     | Every open account needs `--keep` or `--shut-out` |
| Someone removed or shut out since | Cannot be named Owner              | Only the operator can know                        |
| A project handed on since         | Its later Owner, or nobody         | Only the operator can know                        |
| A project deleted since (#286)    | Closed again, or left shut (below) | Only the operator can know                        |

A private project goes to its own Owner or to nobody.

**`--journal-snapshot` (#1238)** is for a Mac whose two journal folders were on one disk. It
reads the encrypted copy beside the backup in iCloud Drive. That copy may be days old, so it
counts as both: everything it records is applied as with the journal, and everything it does
not say is asked as without it (`--keep` or `--shut-out` for each account, everyone blocked
from joining an open project, membership numbers from a random place).

**Deleted projects (#286).** The journal records a deletion as the removal of everyone, the
Owner included. If it also has the database's receipt, the project is closed in the copy. If
not, the deletion may never have happened, and closing cannot be undone: the project is left
with nobody in it, and the preview says so. One already deleted in the backup stays closed.
None of the three needs `--owner`, and none accepts a person. Without the journal a project
deleted since opens again for the Owner named; the preview warns about it, and `=nobody`
keeps it shut.

## A new installation

The copy opens under a new installation id, with a new gate and a new journal in two
empty folders. The old gate and notes are kept beside the new ones, named
`….replaced-<operation>`, and the old journal is marked as replaced and refuses to be
used again. Every later backup, drill, update and restore is the ordinary one.

It refuses, before stopping anything, if this PostgreSQL server still has the database
last opened here, another one of the same installation that is not older than the
backup, or one it cannot read.

## If it stops part-way

The operation is written down before anything changes. `shared-recover` finishes it if
the new gate had opened. Otherwise it takes back all of it: logins off, the copy
dropped, the new journal moved into `abandoned-<operation>`, and the old gate and notes
returned. Tested by killing the command at five points.

## What cannot be known once the original is gone

- Everything after the backup is lost. Things deleted since then come back.
- Whether this is the newest backup, beyond the files in that folder.
- Whether the journal folder is current, if no newer backup gives it away.
- Whether an old Mac still runs. It would go on letting people in, removed people
  included.
- The sign-in name of an account made after the backup and removed or shut out since. With
  the journal the command counts them, without it nobody can. They could register again and
  join a project that is open to join. Block those people in Cloudflare Access or Cognito. The same is true of
  an ordinary restore.
- Whether queued work had already run. It may run, and bill, a second time.

## Accepted

- Structure and privileges are compared with the backup itself, not with a rehearsal.
  Whoever holds the backup key could forge one, and can already read everything in it.
- Without the journal, nothing can prove which numbers were used. A repeat is about a one in
  a hundred thousand chance after thousands of membership changes, and alone admits nobody:
  sessions and credentials issued after the backup are not in the copy.
- An account shut out here cannot be let back in while shared mode has no re-admission.

## The attack

Fifteen findings, each with its settlement, are on Script to Timeline #1256
(December 24). The ones that changed the design most: an ordinary restore also let
removed people rejoin an open project (fixed in `applyRestoredAuthority`); the first
opening's crash recovery could not be reused (it has [its own](1256-first-opening.md) now); an old copy of the journal verifies
perfectly; and requiring an Owner for every project would have handed private work to
someone else.

## The independent review

The review of #892 found five more faults, all fixed with tests: without the journal,
someone removed from a project the backup never listed them in could rejoin it, and
membership numbers could repeat; a new Mac was left stopped without saying so; file dates
decided which backup was newer; and the date shown ignored some kinds of saved work.

## As built

| Part                                          | Where (`scripts/pilot-host/`)                                         |
| --------------------------------------------- | --------------------------------------------------------------------- |
| The command, the transaction, undo and finish | `shared-lost.ts`                                                      |
| Reading the surviving folder                  | `readSurvivingJournal`, `changesSince` in `authority-journal.ts`      |
| Unpacking without a journal                   | `unpackSharedArchive` in `shared-historical-archive.ts`               |
| Rules for the operator's choices              | `lostChoiceProblems`; `shared-lost.test.ts`                           |
| Whole path on a new server; killed part-way   | `shared-lost.postgres.test.ts`, `shared-lost-faults.postgres.test.ts` |
