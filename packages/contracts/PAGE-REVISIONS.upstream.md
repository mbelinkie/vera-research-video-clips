# Page revisions and Spotlight groups (#1031)

Code: `src/page-revision.ts` (export `@vera/contracts/page-revision`). Tests and fixtures:
`test/page-revision.test.ts`, `test/page-revision-scenario.ts`, `test/fixtures/page-revision/`.
Design authority: the accepted #61 final handoff (S15 r3, S16 Research r5, Authoring r6) under `docs/prototypes/issue-61/final`.

## Three distinct records

| Record | Owner | Identity | Mutable? |
| --- | --- | --- | --- |
| Capture | capture service (#38/#39) | `captureId` + `rasterDigest` (`sha256:…`) | never |
| Page revision | Research | `pageId` + `revision` (1..n) + `revisionHash` | never; each save appends |
| Placement pin | Timeline | `placementId` → `{pageId, revision, revisionHash, captureId, cuedGroupIds, placementVersion}` | revision by explicit apply; cues by conditional cue edit |

A revision is complete: capture reference, ordered groups, every region's geometry and the explicit
removals made by that save. Comments and Quote items are **not** in a revision. They stay separate and
share only `sourceId`, which never changes across revisions.

## Versioning

- Schemas `vera.page-revision.v1` and `vera.page-placement-pin.v1`. Added beside existing contracts;
  no existing schema, generated type or saved format changed.
- `revisionHash` = SHA-256 of key-sorted JSON of all other fields. Revision *n* names revision *n−1*'s
  hash, so history is a chain; `readPageHistory` checks numbering, chain, one raster per capture id,
  and that an id leaves a revision only through a recorded removal.
- An unknown `schema` is refused (`unsupported_schema`), never read as v1. A later v2 must be additive
  or add a new reader.
- Rects are integer capture pixels inside the capture, as in `spotlight-evidence-v1`. A text region keeps
  its `lineBoxes` and word range and a `box` enclosing them (selection ± 10 px, clamped:
  `oneBoxFromLines`); `shape` picks which is active, so switching back restores lines. A drawn region
  is one `box`.

## Old records

A placement with no `pagePin` is `legacy`: `classifyStoredPlacement(placement, placementId)` returns the same
object and nothing migrates or rewrites it. A present pin must name the containing placement's id, so a pin
copied onto another placement is refused rather than resolving the first placement's revision. Old Builds keep the capture/revision references they already hold. Adopting
pins is opt-in, per placement.

## Behaviour

- **Immutability.** Histories and revisions are deeply frozen when read or saved; pin resolution (which also checks the pin's capture id) returns
  the frozen stored revision only if every cued group belongs to that revision, so a later Build read
  cannot see changed pixels under the same hash or resolve a dangling group cue.
- **Stable ids.** An id leaves a revision only through a removal naming its exact parent group. A removed
  id is reserved for the whole history: it can return only in a revision that lists it in `restores`
  (explicit Undo) as the same kind of thing, so a deleted group id cannot be reused by an unrelated group.
- **Carried-over markers are never caller-supplied.** A revision that changes capture is a reviewed refresh:
  it adds and restores no ids, every text region carries a fresh `remap` from the parent revision for the
  same region id (so old-capture lines can never be stored on a new capture), and drawn boxes carry none.
  On an unchanged capture a marker must be one that region already carried on that capture **with the same
  line boxes and word range** (ordinary edits and same-capture Undo keep it; an actual geometry or
  word-range change drops it; a no-op retains it), and `restore_group` refuses any region that carries a marker.
- **One box.** A text region's box must equal its line boxes plus 10 px padding, clamped to the capture, so the stored geometry is validated, not trusted.
- **Autosave (Research).** `applyPageEdit` saves one complete revision per committed edit: add/rename/
  reorder/remove, `set_region_shape`, `set_region_geometry` and `move_region` (both keep the region id),
  `move_region` into an existing or new group (one edit), `restore_revision` (one-step Undo: groups come from a stored revision named by number and hash, same capture only, never from the caller) and `restore_group` (cue repair: re-create a removed group under its original id with geometry on the current capture). An unknown edit kind is `invalid_edit` and saves nothing. It needs the head the editor saw; if
  Research moved on it returns `stale_head` and the same history object. Undo is a new revision.
- **Reviewed refresh.** `commitRefresh` takes the review (each saved text region `carried_over`,
  `remapped`, `missing` or `ambiguous` on the new capture, per #41, with an optional word range). A found
  region's new line boxes come **only** from its #41 author confirmation (`confirmation`, the
  `packages/spotlight-evidence` record passed unchanged), read by `pageLinesFromSpotlightConfirmation`: an
  `ocr_proposal` confirmation of the exact new raster (capture id = `raster.captureRevisionId`, digest and
  size), rectangles of one granularity that are integer pixels inside the capture, and a matching
  `geometryDigest`; a `remapped` outcome (or a `carried_over` confirmation produced by remap) also needs
  a trusted `accept_remap` decision linking the old region’s confirmation to the new confirmation. Research
  supplies `TrustedRefreshEvidence` separately from the untrusted review: the exact Page and head,
  the old confirmation identity for each region, and the immutable #41 confirmation, proposal and decision records.
  Each found outcome must name exactly one independently loaded confirmation; its remap decision id
  and geometry digest must match the reviewed record. Both records must pass the raster/geometry
  adapter. Derive provenance and saved rectangles from the independently loaded confirmation, not
  the review copy; a review cannot erase remap provenance or substitute geometry under a genuine id.
  The proposal must name the old confirmation and exact destination raster; the decision must name
  that proposal and the new confirmation. Missing or inconsistent linkage refuses the refresh. The
  caller must obtain these records independently from the evidence service, never synthesize them from
  review outcomes. The
  marker's `evidenceId` is that confirmation's `recordId` and is required on every stored marker. Anything
  else, including malformed rectangles, is `invalid_review` with the previous history (never a throw).
  Conformance fixture: `test/fixtures/page-revision/spotlight-confirmations.json` (real #41 records).
  Removing a group's last region keeps the group (empty, same id) so a placement cueing it can still
  adopt; a group leaves only through an explicit group removal. and the author's commit: the head, the exact capture reference, every decision
  and `refreshConfirmationDigest(review, decisions)`. **Every region needs one explicit decision**: a found
  text region is `accept`ed (new lines replace the old; the word range is replaced or cleared and the one
  box is derived from the new lines), `remove`d or `redraw`n; a missing/ambiguous region and every drawn
  box (no evidence exists on a new capture) must be `remove`d or `redraw`n (a manual box, same id). The new
  capture, geometry and version land in one revision or not at all. Cancel, a moved head, a different
  capture or digest, a capture id reused with a different digest or size, an action other than `save` or `cancel`, an unknown
  or malformed outcome (found without line boxes, missing with them), an unknown decision value, a redraw without a box, an unchanged capture, a changed review or
  decision set, an undecided or disallowed decision, or invalid geometry all return the previous
  history. OCR/remap never auto-confirms.
- **New placements** (`pinNewPlacement`) pin the latest revision; cued groups must be distinct and exist in it.
- **Existing placement revisions** change only via `applyRevisionToPlacement` with an authorized `explicit_apply`
  that names the placement and the pin the author saw (`expectedPin`, including its `placementVersion` and exact ordered `cuedGroupIds` snapshot;
  otherwise `stale_pin`). `placementVersion` starts at 1 and increases on every applied change, so an
  approval cannot be replayed after the placement moves away and back to the same revision. A cue
  change invalidates an outstanding approval even at the same placement version; reapprove the new
  cue snapshot. Duplicate cues are refused rather than persisted. Apply
  refuses an update at the safe-integer version limit rather than writing an unreadable pin. A different
  capture also needs the exact reviewed pair (`comparison.fromCaptureId` = current, `toCaptureId` =
  target). A cued group missing from the target blocks the apply (remove the cue, or edit groups in
  Research, which saves a newer revision). No other function changes a pin's revision, so a refresh cannot alter
  other placements or earlier Builds.

## Ownership

Research stores Pages and revisions, assigns group/region ids and decides what a save is (#245
persistence). Each save must use an atomic compare-and-swap (conditional append) against the stored
head revision number and hash. The storage transaction must append only if that head still matches the
expected head; otherwise refuse as stale, preserve the winning revision and its pins, and recompute
against the current head. Never blindly replace a history calculated by another writer.
`createPage` is an atomic insert-if-absent for the Page id; on conflict refuse and preserve the
existing Page and its revisions. `applyPageEdit` (including Undo and cue repair) and `commitRefresh`
both use the conditional append above; cancellation or refusal writes nothing.

Timeline stores placements and pins and runs explicit apply.
`pinNewPlacement` is an atomic insert-if-absent for the placement id; on conflict refuse and preserve
the winning placement and pin. New pins may reference only a committed Research revision, identified
by Page id, revision number, hash and capture id, never a speculative append.
`applyRevisionToPlacement` requires an atomic compare-and-swap against the stored pin: compare
placement id, Page id, revision, revision hash, capture id, placementVersion and exact ordered
cuedGroupIds, then write the new pin only if all still match. A stale or conflicting stored pin must
be refused; preserve the winner, reload the stored pin and obtain fresh approval before recomputing.
An explicit apply target must also be a committed Research revision, not a losing local append.
Cue-only changes are Timeline-owned and use the same atomic conditional write against the stored pin
(including placementVersion and ordered cuedGroupIds), and validate distinct cue membership in the
pinned revision. Cue changes compete with other cue changes and explicit apply; on conflict refuse,
preserve the winner, reload and recompute against that pin. Cue-only changes may retain the version
but must compare the full cue snapshot, and invalidate approval when the ordered cues differ.
A pin and its placement must be persisted together; never expose a pin to a revision that did not
commit. Per-placement capture
switching UI is #319; composite materialisation is #165. This module does no storage, auth, UI or Resolve work.
Callers supply ids and timestamps. Authorization of who may apply stays with the caller.
