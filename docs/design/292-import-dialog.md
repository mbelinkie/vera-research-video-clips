# RS#292 — Research import dialog (Tier H)

## Authority and scope

Producer-approved TL1258 r3, 2026-12-08, is the dialog authority. The locked
Timeline ZIP is `docs/prototypes/issue-1258/tl1258-import-r3-approved.zip`,
SHA-256 `92274ef69c0cc00a54f453818a554cd13addc117e1d6f28a07aa2f36db6bf104`;
the source HTML SHA-256 is
`9826d4587bbfe3b75a57da6f7e2c0dbfe45e5925452a8f4413c4c837fc0220b6`.
RS#292 has no dependencies; the existing record-copy backend is on main
(#1014). Authoring placement/playback, #293's separate provenance/arrivals
acceptance, and changing locked designs are outside this ticket. Coordinate
with #293 rather than start its own work.

## Phase 1: scoped read

`GET /api/projects/:projectId/library/import-search` is private/no-store.
It is distinct from the general `GET /api/research/search`, which is unchanged.
The registered actor is taken from authentication. Within a read-only
repeatable-read transaction, check target membership/read first (unknown or
nonmember gets the same refusal), then active state, before reading any
target provenance. The snapshot is advisory, not authority for a later write.

Strict query: optional `originProjectId`, `kind` (clip/quote/still/audio),
`q`, `logger` (UUID), `sort` (new/old/src/proj), bounded `limit`/ `offset`
and independent `loggerOffset`. Project and role choices are only the actor's
active other memberships, even if empty. Logger choices are distinct actual
creators of visible eligible-kind records across those memberships, independent
of filters, ordered by name and ID, returned in pages of 100 with
`hasMoreLoggers`; follow subsequent offsets if needed. Imported records use
their actual stored creator (the importer), not a guessed original logger.
No global people lookup. No explicit inaccessible origin or logger yields
records. Text uses the existing item/source fields and additionally matches
topic names, the visible origin project name and the item UUID. All four sorts
have stable composite project/item tie-breaks. A page observes one snapshot;
the client deduplicates composite keys across changing page reads.

Exclude target, closed/archived projects, hidden items **and items whose
source is hidden**, before paging. Both hide guards apply to the new write
variant as well; old general search and old strict import retain their own
semantics. A Viewer here can search and preview without import; Viewer
origins remain in choices and results, with one reason in the UI, never
tickable. Owner/administrator (Producer), Editor and Researcher use the same
existing write-permission matrix as import. Result includes current
target role, current origin role, logger name, source/item card data and
advisory `canImport`; this is false for either Viewer or an already-here
item. The historical import provenance of an origin item is deliberately
omitted from dialog search: it can name a third project outside the viewer's
membership. Ordinary Library item/detail/provenance behavior is unchanged.

Compute copy status only for the authorized target and the visible origin's
composite identity: a live non-Page target record with equal origin version
wins (`already`); otherwise a live strictly earlier origin version gives
`earlier`; otherwise `new`. A hidden target copy is still a durable copy.
Deleted target mappings do not count. An item brought back from B into its
original project A is a new copy of B's own identity; not a reverse
provenance match. Do not disclose target copy IDs or counts. An older copy
is importable if both current roles permit it. No phase-1 write path.

## Phase 2: transactional writes

The dialog selects composite origin/item UUIDs and originally observed
versions, at most 500 raw selections across all origins. Normalize case,
collapse exact repeats, reject conflicting versions for the same key. Keep
the legacy single-origin request and receipts unchanged. New discriminated
request and receipt shape shares the existing route/charging and operation
namespace; its fingerprint includes the discriminator, authenticated actor,
target and canonical frozen body. Cross-shape or different-body reuse of an
operation ID conflicts. Replay checks current access first and returns the
original durable receipt, not a second charge or re-resolution.

One transaction locks all distinct origin/target membership and identity
rows in global sorted order. Require write in both projects at import time.
Recheck active state and current item/source hide state inside the transaction;
missing visible origin record is deleted, hidden is unavailable, never copied,
future version refused. Changed items copy the latest version unless a live
copy of that version exists. Use existing record/source/evidence copy helpers,
global 500 cap and shared capture budget, deferred charging, original source
deduplication, topic merge, media references, no comments. No partial commits
or per-origin pseudo-atomic requests. Receipt reports exact durable outcomes
and target IDs; actor-bound status read reauthorizes involved projects and
never invents rollback from an absent receipt or connection error.

Implemented API: the same private/no-store
`POST /api/projects/:projectId/library/imports` accepts either the old strict
single-origin body or `{ kind: "dialog", operationId, items: [{ originProjectId,
itemId, version }] }`. The dialog response is `DialogImportReceiptSchema`:
`kind`, `operationId`, `targetProjectId`, `importedBy`, `importedAt`,
`imported`, `already`, `deleted`, `unavailable`, `changed` and `items`.
Each outcome carries its composite origin identity and `requestedVersion`;
`imported` and `already` also have `originVersion`, `targetItemId`,
`targetVersion`. Only newly imported later versions contribute to `changed`.
No actual version or target identity is emitted for unavailable/deleted rows.
The receipt schema rejects duplicate identities and inconsistent counts; the
client must also match every outcome to its frozen canonical request.

`GET /api/projects/:projectId/library/imports/:operationId` returns
`DialogImportStatusSchema`: `{ status: "committed", receipt }` or
`{ status: "unknown" }`. Only the original actor, currently writable in
the target and every recorded origin, may read a committed dialog receipt.
An old-variant, other-actor, missing or still-in-flight operation is unknown.
This read has no write charge. Both POST variants share the existing lookup
limit and deferred record/byte charge; the destination is charged after
transaction authorization even if ingress observed a previous non-write role.
No migration is needed; both variants share the existing receipt key and
provenance table. Item hide/show now takes the existing project identity lock
to protect the absent-hide-row race; source visibility is read under its row
lock, and active project state is held under a shared project row lock.

## Later phases and evidence

Maintain tick versions across searches, Show ticked, range/tick-all excluding
disabled items, freeze while import/check runs, keep exact operation on
ambiguous transport, true receipt counts, successful close and exact new IDs
in Imported just now, no Done screen or Undo. Scope reads and responses to
current account/target; revoked access removes that project's ticks and
results. Match r3 Research states and keyboard/VoiceOver at both approved
sizes under Claude ownership. Aggregate check, mutation/restored passes,
browser/real service evidence, independent exact-SHA final review and
protected publication remain final-phase requirements.

### An import cut off by a lost connection

A failed request hides the whole signed-in page and drops its state; that
privacy rule is unchanged. The dialog puts the sent import (operation ID, item
IDs and versions, and the search filters, never item words) in the same
in-memory draft registry other editors use. The registry gives it back only to
the same account and admission after a fresh server check, and drops it on a
confirmed sign-out, another account, a lost or changed admission, or Close.
The dialog then reopens at **Check again** with the same operation.

## r3 comparison and exceptions requested

The approved r3 governs the Research import dialog. Authoring placement and
Research arrivals and provenance outside the dialog have their own acceptance.
Use the two-size synthetic pairs to review the dialog. Native pointer,
keyboard and VoiceOver still need their separate checks.

### Requested exceptions for the Producer

- **Origin UUIDs.** The results and preview show the catalog's actual origin
  UUID in place of the prototype's short display code. The UUID can wrap
  within the heading while Back, Close and the kind tag stay alongside it.
- **Already-imported status.** The row says “Already in this Library”. The
  search contract provides the status without disclosing the target item ID or
  target counts. It does not support the prototype's “as Q-0047” suffix.
- **Clip posters.** The prototype supplies posters for clips. The import
  search contract does not supply them. An available still or a saved quote
  reference picture uses its existing authorized read. Clip previews show the
  available text, source and timecode.
- **Refusal and reconnection messages.** The banner follows the prototype's
  layout and emphasises the lead sentence. Its detail reports the server
  reason or the outcome that is actually known. When the account reconnects,
  retry and Check again use the original submitted operation under the
  admission rules above.

These differences are proposed for review. The Producer's acceptance of each
is pending. Synthetic items and matching prototype states can use different
content. Such pairs support comparison of the controls and layout, and
full matched-data pixel parity remains unverified.

## Independent pre-code design review

Read-only Opus review on base `b37760ce8a22ae1809c919f84ea53123fda9552b`
returned REQUEST CHANGES (2026-12-29). It confirmed the actual catalog and
import code but could not open the issue or approved spec outside its
workspace; builder verified both locked hashes and read the r3 spec and
HTML. The review required explicit two-sided permission/Viewer behavior,
omitting third-party historical provenance, and matching hidden source
semantics in both phases. Its other findings were exact live-copy precedence,
hidden/deleted target treatment, text placeholder and supported kinds,
stable order, bounded logger options, distinct origin parameter, membership
before active-state check, leaf role schema, and shape-separated fingerprints.
All are specified above; the focused tests exercise the phase-1 guards.
The independent design fix check and final independent code review are
distinct; do not treat this record as an acceptance verdict.

Independent Opus design fix check (2026-12-29) **APPROVE** on
`8172dfab72e5d031e3c4d5861fb9b5842ebe8188`: all 12 prior findings
resolved in the design and phase-1 code. Read/search-only review; the reviewer
relied on the clean worktree snapshot and builder's r3 hash verification and
did not rerun tests. Nonblocking final-code-review follow-ups: legacy blank
logger-name fallback, contract-level exclusion of historical provenance as
additional defense, and explicit tests for simultaneous current/older copies
and a reverse-origin import. These are not final acceptance evidence.
