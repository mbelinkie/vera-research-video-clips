# Whole-window Research acceptance (#734)

A green crop or passing code review does not prove a usable whole window.
Keep the existing fidelity reference hashes, pixel/structure comparisons,
locked regions and named exceptions unchanged. This contract supplements them
with composition evidence from the built, signed-in, synthetic hosted app.

## Required Check and scope

The existing required **Check** job runs
`node scripts/capture-research-composition.mjs` after building the web app and
installing Chromium and bundled Inter. It captures full-window PNGs and
`out/composition/report.json`, including the actual checkout SHA, PR head and base identities, PNG SHA-256, actual
rendered role, viewport, geometry findings and visible control inventory.
Three browser mutations prove the gate on the live app: an oversized header, an
Add source button pushed past the edge, and a Kind filter moved onto it. The
same geometry assertion must reject each before the original style is restored. No mutation changes a design or becomes a screenshot baseline.

The manifest `composition.json` is an accountable first-batch map. Its
geometry-enforced entries cover header/navigation and Sources frame; it
also enrolls the remaining first-batch areas as pending, not as accepted.
Every area, enforced or pending, is captured at 1280×800, 1024×768,
1600×900, 760×768 and 760×768 with 125% zoom. In each, these fail the Check:

- the page is wider than the window;
- a control is cut off at the side by the window or a clipping container;
- two controls overlap;
- the area starts or runs outside the window, or could not be captured.

A pending area may carry `knownFindings`: defects that already exist, each
with its profile, exact finding and the open issue that owns it. They are
reported every run and are not passes. An enforced area cannot have any. The
list may only shrink against the accepted first parent, so a change cannot
enroll the defect it introduces. Once a fix lands the run names the entries to
delete. Cut-off and overlap are measured on the controls visible without
scrolling; text, spacing, type size and vertical clipping still need a person
to look at the pictures.
The proposed 88px toolbar diagnostic is deliberately pending #733:
it is a compactness investigation threshold, **not** a Producer-approved
pixel baseline. Existing Sources list-fill tests do not constrain that
toolbar's own height. Do not duplicate or preempt #733.

The continuity check compares the manifest to the accepted first parent in
CI. A removed area/profile, changed authority/selector/requirement, or changed
enforcement status fails; promotion requires an explicit reviewed policy
revision and independent evidence, not a new screenshot or exception.
The existing behavior-evidence names are pointers to tests, not current
results or a substitute for testing actual actions at the pinned SHA.

## Protected finish lane

For changes affecting rendered UI, independently identify affected manifest
areas (including surrounding shell, popovers and changed downstream
workflows). Download the composition artifact for the exact candidate and authenticated checkout SHA,
inspect actual full-window PNGs with an image-capable reviewer and exercise
ordinary controls with generated fixtures. Inspect both supported widths,
wide and narrow/large-text profiles. Review the matching design authority
and record actual geometry, scrolling, focus, wrapping and clipping.
A source-only reviewer cannot grant visual acceptance. A temporarily
waived independent **code** review does not waive this receipt.

The reviewer records each screen/control/workflow with the exact SHA,
renderer and role, actual action, expected/observed outcome, status and
evidence link. For mutations, include save/reopen and relevant downstream
results. Include refusal/disabled states and keyboard navigation. For each
FAIL, link the scoped fix issue or existing owner and regression; for each
BLOCKED, record the prerequisite and next action; for explicitly deferred
work, link the issue and authorized scope decision. Those states are not
PASS. Do not claim a comprehensive review from this initial inventory.

The receipt verifier is the finish-lane interface:

```sh
node scripts/verify-composition-review.mjs EXACT_SHA report.json receipt.json header navigation
```

For the PR Check merge checkout, use:

```sh
node scripts/verify-composition-review.mjs HEAD_SHA report.json receipt.json --merge-checkout CHECKOUT_SHA BASE_SHA header navigation
```

The capture verifies that the actual checkout equals the workflow-pinned
`GITHUB_SHA` and has exactly two distinct ordered parents, the second being
the event head. The event base can lag the synthetic merge, so record its
actual first parent rather than the stale event base. Report schema 2 keeps
`sha` as the checkout, `headSha` as the candidate, and `baseSha` as the
merge base parent (null for direct checkouts). The finish lane must obtain the checkout and base independently
from authenticated run/artifact metadata and the actual commit's ordered
parents, verify the candidate is the second parent, and pass those identities
explicitly; do not derive them from the supplied report or receipt. Reject
stale run/base linkage. Legacy reports cannot be relabeled as candidate evidence.

Supply affected area IDs independently of the receipt. JSON receipt fields:
`sha` (candidate), `checkoutSha` (actual inspected commit), `reviewer`, `imageCapable: true`, `artifact`, and `cases`. Each case
has `area`, `profile`, `image`, `imageSha256`, `renderer`, `role`,
`visual`, `observedLayout`, `evidence`, `controls` and `workflow`.
Each control has its report inventory `index` and `name`, plus `action`,
`expected`, `observed`, `evidence`, `status`; the workflow has the same
action/outcome fields. The verifier rejects missing/duplicate cases,
incorrect hashes, missing controls, unresolved findings, non-PASS results
and stale SHA. The finish lane must independently authenticate reviewer
identity and actual artifact linkage; JSON assertions alone do not prove
independence. A missing receipt is non-pass for affected UI, not a blanket
block on unrelated backend or plain-Markdown changes.

Do not grant the protected review status for affected UI based solely on
the automatic geometry gate. The shared cross-repo finisher must call this
interface or apply an equivalent verified policy before granting status.
This repository does not install or mutate the live Conductor.

## First-batch continuation

| Family                                 | Current coverage                                                     | Outstanding work                                                                                                  |
| -------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Shared header, tabs, project switcher  | Geometry, locked header regions, existing keyboard tests             | Full-window image review and actual role/route matrix                                                             |
| Sources default                        | Geometry, existing list scrolling and row controls                   | #733 owns search/topic wrapping; verify search, filters, hide/undo, paging, reload and retry                      |
| Library                                | Pending list and docked-detail capture, existing filter/detail tests | Filter/search, saved range, detail actions, metadata and persistence; split by kind                               |
| Video/audio/article/Page source detail | Pending video/Page capture, existing route and range tests           | Separate audio, article/refusal and grouped Page captures and actual saved-range evidence                         |
| Add source                             | Pending Link full window, existing locked Web File region            | Typed/File/PDF/YouTube variations, saved results, role restrictions and native boundary                           |
| Account and settings                   | Pending full-window capture and existing keyboard tests              | Inventory all entries, access roles, settings completeness separately owned; no claim of support for placeholders |

Other renderer/role pairs, native acceptance, paid/live providers and real
data require their own scoped evidence. Route unowned gaps as bounded
Zodex issues after deduplicating against the roadmap. This is the first
batch, not a declaration that all screen families are accepted.

## Whole-screen findings (2026-12-22)

Found by looking at the full-window pictures at 1280×800 and 1024×768 (hosted
Web, Producer role, synthetic Urban Heat Research project), plus 760px. This
is the builder's own reading, not the independent review above.
Before and after pictures are in `docs/evidence/r-734-*.png`.

| Finding                                                                                           | Status   | Owner                                                                                                  |
| ------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------ |
| Page 804px wide in a 760px window; account menu off screen                                        | Fixed    | #734; gate: page width, cut-off                                                                        |
| Clip, audio and quote detail headings read "Clip Clip"                                            | Fixed    | #734; heading kept for screen readers                                                                  |
| A still's detail heading still reads "Still Still"                                                | FAIL     | #769; that region is locked with the title as an accepted exception, so changing it is a lock decision |
| 8px indent before the name in every Library row                                                   | Fixed    | #734                                                                                                   |
| Item codes (Q-0010, RC-0131) missing from the catalog                                             | FAIL     | #769; needs a catalog field, so a scope decision first                                                 |
| Library's first item starts at 391px; r14 has 199px. Topic, Export status and Logger row above it | BLOCKED  | Producer decides whether those filters stay, then #769                                                 |
| Sources: two toolbar rows, Search and Topic cut off at the bottom, 16px type                      | FAIL     | #733                                                                                                   |
| Text size takes its own row above Library and source detail too                                   | FAIL     | #733                                                                                                   |
| Project settings: Invite cut off at every size; at 760px with 125% zoom, Close is out of reach    | FAIL     | #735; listed as `knownFindings`                                                                        |
| "Bulk add" in larger type than the rest of Add a source                                           | FAIL     | #768; r14 has no such button to match                                                                  |
| "Log to …", Topics and Context below New clip in larger type, tight under the rule                | FAIL     | #771                                                                                                   |
| Page picture: Text / Page picture / Details tabs in larger type than the header below them        | FAIL     | #771                                                                                                   |
| No Report a problem button (shell r3)                                                             | BLOCKED  | mbelinkie/vera-script-to-timeline#1395; this repository's gate is still r2                             |
| Other roles, Desktop, and Viewer or Sync failed header text at 760px                              | Not seen | Later batches of #734                                                                                  |
