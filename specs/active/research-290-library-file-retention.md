# Research #290 — published Library file retention (Tier H)

The Producer released this narrow guard on December 24. Existing Library
removal operations must remain record-only: hiding an item, deleting a quote
or source/quote reference picture, and discarding a pending capture must not
reach either physical object-store deletion method. There is no generic
item/source deletion or project-closing API on this revision. Do not add one.

Guard the invariant at the existing catalog boundary with synthetic storage and
migrated database fixtures. Verify bytes and pinned versions survive removal,
and spy on both deletion methods so an attempted deletion is caught even when
it fails or is swallowed. Keep existing partial-upload cleanup tests unchanged.
A shared-reference fixture exercises record cascades with two projects pointing
at the same immutable object versions. Existing still readers deliberately
validate project-scoped keys; this is a storage-level future-import fixture, not
an implementation of cross-project import or a claim that the UI can read it.
The #286 closing path and future import implementation must extend this guard
with their real entry points; no change to authorization or key validation.

No storage wrapper, reclamation, migration, provider calls or UI changes.
Mutation evidence and the aggregate gate belong to the verification phase;
independent Claude Opus review and fix check remain required.
