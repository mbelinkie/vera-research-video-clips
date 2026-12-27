# #1256: a first opening that was cut off (Tier H design)

Status: **attacked by an independent reviewer on 2026-12-27, settled before code, and
built.** The switch (`PILOT_SHARED_CATALOG`) is still off and nothing has run on the
Producer's Mac.

`shared-activate` makes the journal, the shut gate, one change in the catalog (the
highest membership number allowed, and enforcement on), a signed proof, turns three
logins on, and last opens the gate. Before this, a stop in between left a state that
`shared-recover` could neither finish nor take back.

## The rule

**The gate decides, as in [restore-lost](1256-lost-original.md).** If it opened for this
operation, recovery finishes. Otherwise it takes all of it back.

**Undo runs only while there is no release record.** No service starts without one, and it
is written only after the gate opened, so without one nobody has ever been in. Once it
exists, the ordinary recovery applies, because people may already be working.

## What recovery does

1. Takes a lock inside the catalog. The opening runs every statement on the connection
   that holds it, so a statement PostgreSQL was still finishing for a dead process is
   settled first. Only then does it read the note, record and gate again, and decide.
2. **Finish:** checks that the catalog names this installation, makes the open gate durable,
   removes the "not ready" marker, writes the record and starts what the saved consent
   allows.
3. **Take back:** logins off with their right to connect; the changed values as the note
   recorded them; then the gate's files to `gate.abandoned-<operation>`, `fence.json`
   first; then both journals to `abandoned-<operation>`; then the note. Every folder is
   made durable before the note is forgotten. Each step can be repeated.

This is the real catalog, not a copy: it is never dropped, and no person, project,
member or script row is touched.

An error without a crash goes through the same recovery at once, before and after the gate
opened. Only if that fails too does the operator have to run `shared-recover`.

## When it refuses, and changes nothing but a dead process's gate lock

- The gate belongs to another operation, or cannot be read.
- Enforcement is on under another installation, or a membership permit exists for this one.
- Another opening or recovery still holds the lock.
- This is another PostgreSQL server. If it is the same one and the catalog was dropped,
  the logins go off and the files are taken back, also if the gate had just opened. If
  that server is lost for good, there is a step by hand in the
  [runbook](../operations/shared-catalog.md).

**Outside access must be off first:** no saved tunnel consent and no loaded tunnel, checked
again under the note. launchd starts a tunnel by itself while consent is saved, so skipping
it in recovery would not be enough. `connect` is refused while the note exists.

The gate folder and both journal folders must be empty before the note is written, so
everything found there later is this opening's own. `restore-lost` refuses while such a
note is unfinished.

## Also changed for every shared operation

- The note is written beside its place and linked into it: never half written, and still
  refused if one exists.
- The first `fence.json` is never half written, so an unreadable gate means damage.
- The opening checks that both of its changes in the catalog happened.

## Known limit

Between "logins on" and "gate open" a stop leaves the three logins on until
`shared-recover` runs. They need passwords only this Mac's account can read, and every
service still refuses to start.

## The independent review

A second agent reviewed the code and found four faults, each fixed with a test: recovery
turned the tunnel on if the stop came after the record (its fix check then showed that
launchd would do so anyway, hence the rule above); a catalog dropped just after its
gate opened could not be let go; recovery's finishing half was not cut off in the tests;
and a failure after the gate opened did not say what to run. The pull request's own review
then found that such a failure was not recovered at once, as promised above.

## Tests

`shared-opening-faults.postgres.test.ts` needs only this repository, so CI runs it. It
counts the real steps and kills a real process before each file change and statement,
halfway through each file, and just after each COMMIT was sent; then recovery itself, at
each of its steps. A full dump, the logins, the privileges and the files must equal those
from before. `shared-opening.postgres.test.ts` does it with the real commands and both
services. Not proven: a real power cut (only the order of syncs is checked), macOS,
PostgreSQL 18.
