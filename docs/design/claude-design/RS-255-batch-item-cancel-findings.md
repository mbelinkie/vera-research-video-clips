# RS#255: cancel one batch item: what r14 draws (findings, 2026-12-10)

Task: build per-item cancel for a running batch (the batch half of RS#6, folded
into RS#255 on 2026-12-09) to match r14 exactly. Rule: if r14 draws no cancel
control for a batch item, stop before writing UI. New UI needs an approved design.

## What r14 draws

Searched every r14 source in `docs/design/claude-design/r14/` (`Research App
r14`, `Capture Frame r13`, both `Pages Spotlight` r5 files, the `Final review`).

- The word "batch" does not appear in any r14 file. r14 has no batch screen, no
  batch list and no per-item progress bar.
- A pasted link in r14 becomes a single Sources row with a pending status:
  `Transcript queued` (YouTube) or `Text pending` (web page), with the detail
  text "Transcript capture opens here when the transcript is ready." No control
  on that row or its detail stops, cancels or removes the pending work.
- Every `Cancel`/`stop` in r14 belongs to something else: the Add dialog's
  Cancel (`data-f="addcancel"`, closes the dialog), Delete's Cancel, the Why
  note and quote editors' Cancel, export Cancel, and preview `pv-stop` (Pause).
- r14 draws no `Canceling` or `Canceled` item state.

PR #329 recorded the same: r14 has no search, batch, language or rights screens
inside the Add dialog, so batch progress is existing behaviour to keep, not a
state to measure. The state book lists no batch state for RS-DF-12.

## What the app already has (pre-r14 screens)

- Server: `POST /api/projects/:projectId/transcription-batches/:batchId/items/:itemId/cancel`
  (`apps/cloud-api/src/app.ts`, `CancelTranscriptionBatchItemRequestSchema`,
  outcome `canceled | canceling | already_canceled`). No contract or schema
  change is needed for per-item cancel.
- Desktop batch workspace (`apps/web/src/desktop-batch-workspace.tsx`): a
  `Cancel` button on every item row, showing `Canceling…` while the worker stops
  and `Canceled` after.
- Hosted web batch workspace (`apps/web/src/batch-workspace.tsx`, the one the
  Add dialog hands off to on the web): only the batch-level `Cancel unstarted`.
  A running item cannot be cancelled there.

## Recommendation (Producer to choose)

1. **Design first (matches the rule as written).** Ask for an r14 revision that
   draws, for a batch item (or a pending Sources row): the cancel control, its
   place, and the `Canceling` and `Canceled` states. Then build it against that.
2. **Or rule it out of r14's scope.** If batch progress stays existing
   behaviour outside r14 (as #329 found), port the desktop per-item `Cancel`
   control as it already looks to the hosted batch workspace. That is a
   small change (no new endpoint, no schema change) but it is a visible control
   r14 does not draw, so it needs the Producer's say-so first.

Planned test once the design is settled: start a batch of 3, cancel the 2nd
while it runs, check the 1st and 3rd finish and no source is created for the 2nd.
