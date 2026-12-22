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
A browser mutation temporarily gives the header an oversized minimum width;
the same geometry assertion must reject it before the original style is
restored. No mutation changes a design or becomes a screenshot baseline.

The manifest `composition.json` is an accountable first-batch map. Its
geometry-enforced entries cover header/navigation and Sources frame; it
also enrolls the remaining first-batch areas as pending, not as accepted.
The 760px / 125% zoom profile is diagnostic until independently reviewed.
At 1280×800, 1024×768 and 1600×900, an enforced geometry violation is a
failure. The proposed 88px toolbar diagnostic is deliberately pending #733:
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

| Family                                 | Current coverage                                           | Outstanding work                                                                                                  |
| -------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Shared header, tabs, project switcher  | Geometry, locked header regions, existing keyboard tests   | Full-window image review and actual role/route matrix                                                             |
| Sources default                        | Geometry, existing list scrolling and row controls         | #733 owns search/topic wrapping; verify search, filters, hide/undo, paging, reload and retry                      |
| Library                                | Pending full-window capture, existing filter/detail tests  | Filter/search, saved range, detail actions, metadata and persistence; split by kind                               |
| Video/audio/article/Page source detail | Pending video/Page capture, existing route and range tests | Separate audio, article/refusal and grouped Page captures and actual saved-range evidence                         |
| Add source                             | Pending Link full window, existing locked Web File region  | Typed/File/PDF/YouTube variations, saved results, role restrictions and native boundary                           |
| Account and settings                   | Pending full-window capture and existing keyboard tests    | Inventory all entries, access roles, settings completeness separately owned; no claim of support for placeholders |

Other renderer/role pairs, native acceptance, paid/live providers and real
data require their own scoped evidence. Route unowned gaps as bounded
Zodex issues after deduplicating against the roadmap. This is the first
batch, not a declaration that all screen families are accepted.
