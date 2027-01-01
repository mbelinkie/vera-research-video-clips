# Research design fidelity gate (RS-DF-01, #249)

The approved designs are the specification. The rule is **design beats code**.
This folder holds the hash locks for the accepted Research designs and the
gate that compares the running Research app against them. It is a port of the
Timeline gate (`mbelinkie/vera-script-to-timeline`, DF-01) with the same
formats, the same zero-tolerance comparison and the same evidence.

| File                               | What it is                                                                                                |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `references.json`                  | Every accepted design: who accepted it, the link, its role, and the size and SHA-256 of every file.       |
| `regions.json`                     | The region map: each region of the app, the one design that owns it, and how to find it on both sides.    |
| `exceptions.json`                  | Differences the Producer has accepted. Every entry links to the Producer's comment.                       |
| `fonts/Inter.ttc`, `fonts/OFL.txt` | Inter 4.001 (the same file the Timeline gate bundles) and its licence. Nothing loads Google Fonts.        |
| `runtime/react.js`, `react-dom.js` | The React builds the designs load from unpkg, locked by hash and served to the design instead of the CDN. |

The gate is `scripts/visual-fidelity.mjs` (checks, formats, command line) and
`scripts/visual-fidelity-capture.mjs` (browser capture). The app side is the
real cloud API and the built web app (`dist/web`) on in-memory PGlite, behind a
loopback TLS front door, signed in through a fake identity provider, seeded
with fixed synthetic data: `tests/fidelity/fidelity-app-host.ts` and
`tests/fidelity/sample-data.ts`. No live AWS, YouTube or user data.

## Locked designs

The designs are committed byte for byte in `docs/design/claude-design/r14/`:

- **`research-r14`**: Research r14 (accepted in
  https://github.com/mbelinkie/vera-research-video-clips/issues/75#issuecomment-7051072032).
  Entries: `app` (`Research App r14.dc.html`) and `review`
  (`VERA Research r14 - Final review.dc.html`).
- **`research-pages-r5`**: Pages Spotlight r5 (accepted in
  https://github.com/mbelinkie/vera-script-to-timeline/issues/61#issuecomment-7383877849).
  Entries: `default` (`Pages Spotlight Research App r5.dc.html`) and
  `page-workspace` (`Pages Spotlight Page workspace r5.dc.html`). It shares
  `support.js` and the three assets with r14.

The source of record for every file is the design archive _VERA design
feedback.zip_ (576,814,228 bytes, SHA-256
`8c297e7f678397734c225233f8a2e542499356e79a29ebe0c018da04bd20c668`). The
hashes are listed in `docs/design/claude-design/RESEARCH-R14-HANDOFF.md`.

A locked file is never edited (`.prettierignore` keeps the formatter off it).
A revision is a new entry with a new id. The check:

- every design file in `references.json` must have a row in the handoff note
  with the same SHA-256;
- the bytes on disk must match that size and SHA-256;
- the locked React runtime and Inter must match theirs.

`npm run fidelity:verify` runs it; add `-- --archive <zip>` to also check the
archive. It also runs inside `npm test` (`scripts/visual-fidelity.test.mjs`),
so the required **Check** job fails on one changed byte, a missing file or a
missing or disagreeing handoff row.

## Making an approved improvement the locked look

For a deliberate improvement from the fresh-eyes passes
([TL#1933](https://github.com/mbelinkie/vera-script-to-timeline/issues/1933)),
when the app should now look better than the locked design (TL#1934). Ordinary
work still matches the design. Use one entry per PR, not one per tweak.
Authoring has
[its own version of these steps](https://github.com/mbelinkie/vera-script-to-timeline/blob/main/design/fidelity/README.md#making-an-approved-improvement-the-locked-look);
the files and the approval rule differ here.

**Research can't lock an improvement yet.** `accepted.link` must be a link to a
Producer comment, and on December 26, 2026 TL#1933 had no comment from him giving
the go-ahead. His go-ahead is only quoted in that ticket's description, which
Authoring's check accepts and this one doesn't. Never write that comment for him,
link one that doesn't cover the improvement, or loosen the check. Without a
comment that covers it, stop before step 2.

1. **Copy, then edit the copy.** Copy the design file that the region renders
   (`reference`) under a new name in the same folder and change only the improved
   part. If the region renders the r14 `review` page, copy that too and point its
   `dc-import` at the new app file.
2. **Lock it.** Add a `feature` entry with a new id to `references.json`, listing
   every file it loads, and a row for each new file in
   `RESEARCH-R14-HANDOFF.md`. `authority` names only the improved part.
   `accepted.link` is the Producer's go-ahead comment on TL#1933, or his own
   comment for anything on that ticket's "Ask Matthew first" list. Never describe
   an improvement as seen by him if it wasn't. Add the entry to the inventory
   tests in `scripts/visual-fidelity.test.mjs`. A copy of a VERA shell or Project
   settings design also joins the `shell` list in `openDesign`
   (`scripts/visual-fidelity-capture.mjs`).
3. **Point the region at it:** set `authority` and `reference.design` to the new
   id. Keep it `locked`, or lock it. Do the same for every other region that
   shows the improved part. `validateRegionMap` ties some
   settings, such as `plainBackdrop`, to a design id that several regions share.
   Don't replace that id, because the other regions still use it. Accept the new
   id beside it for this one region, keep every other condition, and add a test
   that no other region may use it.
4. **Change the app.** For lifted parts, point the region in `design/lift.json` at
   the new design and file, then run `npm run design:lift`. Don't edit generated
   files, because the next run overwrites them.
5. **Prove it both ways.** `fidelity:verify` and the region's gate pass at both
   sizes. Put the old look back in the app, rebuild, and the same gate must fail.
6. **Record it** beside the new handoff rows: before and after pictures, the rule
   it follows or the exception it adds
   ([design rules](https://github.com/mbelinkie/vera-script-to-timeline/blob/main/docs/design-rules.md),
   TL#1952), and the decision link. The PR's independent reviewer checks the
   record.

Don't add or widen a mask, size or ignored property to make an improvement pass,
and don't set a locked region back to `pending` without Matthew's own word for
that region ([the only three so far](#sources-pictures-not-compared-for-now)). The old entry stays, because
other regions still use it. A later improvement to the same part starts from the
newest entry. Research has no committed example; Authoring's is
[the row menu](https://github.com/mbelinkie/vera-script-to-timeline/blob/main/docs/prototypes/issue-1934/README.md).

## Whole-window composition evidence

The required Check job also captures actual hosted whole-window evidence
under [the #734 composition review contract](composition-review.md).
The separate [coverage manifest](composition.json) names enforced geometry
and pending areas. This does not change crop locks, accepted exceptions or
the need for an independent image-capable review.

## Scope of authority

**Each region is measured only against the design that owns it.** Every region
names an `authority` (the accepted design that owns it) and a `reference` (the
design file the gate renders), which must be the authority itself or a core
design that carries it unchanged. Both Research designs are feature designs
and carry nothing. An `overview` region shows a whole window for the contact
sheet; it spans several parts of the screen, so it can never be locked.
`validateRegionMap` enforces this and the tests prove it.

### Sources pictures not compared for now

`research.sources.list`, `research.sources.row` and
`research.sources.hidden-row` are `pending` since #1046, because its approved
keyword row and Hits column replace what they show. Matthew agreed on December
28, 2026, 1:37 pm: "Yes, accept the recommendation." The gate still measures
them but they can't fail it. A ticket in the polish pass locks them again with
the new look. Every other locked region stays locked.

The full-width Sources references use the r14 `review` frames (`#F1280` and
`#F1024`) under Producer decision rs519-sources-geometry (#519).
`research.sources.row` checks "Shade: A Civic History" in the unfiltered list
(#251). It focuses the next row's Hide, then Shade's, to scroll the row into
view on both sides. `research.sources.list` covers the Book-filtered toolbar,
headings and row (#325). Playwright checks the full list height below the
live controls. `research.sources.hide-status` measures the full Undo notice,
including the r14 canvas behind its rounded corners, but remains `pending`
(not enforced). `research.sources.hide-status.content` remains `locked` with
the existing `hide-status-subpixel-text` exception.

For the default list, `research.sources.list.desktop` and
`research.sources.list.web` measure the list inside the state book's r14
`review` frames at both sizes. Both open the real Sources catalog. The Web
reference selects the limited mode in the review harness. The app fixture
uses the same signed-in account for both. These comparisons remain pending
for Producer review of the page gutters, scrolling height, fixture order,
media and metadata. The corresponding state overviews show the entire frame.
No exceptions have been applied to these measurements.

Another locked region is
`research.source.video.head` (RS-DF-13, #256): the video source view's head
(Back, title, length, Why added) from Capture Frame r13, measured in the r14
review page's own Desktop frames (`#F1280`, and the compact `#F1024`), with a
route that opens the Why added note. `research.source.video.capture-tools`
(RS-DF-14, #257) is the video's New clip tools from Capture Frame r13, in the
same frames, with the first transcript word selected by the design's own
Shift+ArrowRight on both sides. A locked region fails the gate on any
different pixel or structure difference.

`research.library.row` (r14 `app`, the book quote Q-0011 "A street tree is
the cheapest air conditioner…"; in the app, the same quote in Library) is
lifted too (RS-DF-19, #262) and stays `pending`: the catalog has no short item
codes ("Q-0011") yet, and the row's sub-pixel page offset differs until the
frame above it matches the design. Both are listed for the Producer in #262.
Library's list scrolls inside itself (#746) and would cut this row, its newest-first
last, so the app side sorts oldest first to measure the row whole.

All ten Add a source regions now have an app side (#917; RS-DF-12, #255;
RS-DF-16, #259): `research.add.link`, `research.add.file`,
`research.add.typed`, `research.add.typed.filled`, and the six whole-overlay
regions `research.add.{link,file,typed}.{1280,1024}`. All remain `pending`.
The [#917 image review](https://github.com/mbelinkie/vera-research-video-clips/issues/917#issuecomment-8060163694)
at `a0f01094` passed the secondary-button repair at both viewports, not exact
visual equivalence. The corrected difference inventory in PR #922 includes:

- **Link (all three regions):** live Search YouTube and enabled PDF tabs
  instead of r14's PDF · later, extra Bulk add (431 px dialog vs 387 px),
  and the gold focused Link field border in the app against the unfocused
  reference. The focus is intentional; the whole-overlay regions also differ
  in underlying header, search row and sample data.
- **File (all three regions):** the same live tab differences, native picker
  instead of the sample file list (276 px dialog vs 499 px), no unsupported
  shared Why this source? field, Add by reference rather than Add file, and
  different sharing note. Whole overlays also differ in backdrop and sample
  data. The historical #264 inner native-panel geometry is not an approval
  of these overlays; the current inner panel was not measured.
- **Typed (all four regions):** the live tab differences, the app's Typed tab
  focus ring, reference sticky-header occlusion, extra Choose an existing
  source or another offline type button, and missing Why this source? field
  (shared Why notes are Link-only). The whole overlays also differ in header,
  search row and sample data. Filled Typed additionally disables the chooser
  and displays Clear the typed draft before choosing another source.
  Neither draft-protection difference appears in r14.

The historical 2026-12-09 comparison reported 0 structure differences; it
is not a current match claim. At that time, pixel differences were attributed to:

- **The frame behind the modal.** The whole-overlay regions included the r14
  app frame under the 70% backdrop, and the r14 top bar drew over the top
  65 px of the 760 px Typed dialog in the December 9 comparison. This is
  historical Typed context, not a description of the current hosted frame.
- **The review page's sub-pixel offset.** The r14 review page puts `#F1280`
  and `#F1024` at y = 938.265625 and 1760.265625, so the dialog lands at a different
  fraction of a pixel than in a real 1280×800 or 1024×768 window. Borders
  snap to whole pixels from page coordinates, so the Link field, the Cancel
  and Add source buttons and some text rows land one row apart.
- **The four rounded corners**, where the backdrop shows the frame behind.

Each is listed for the Producer in the RS-DF-12 PR; none is in
`exceptions.json`.

**Historical Add Link remeasurement (2026-12-14, after #372).** The hosted
app mounted the shell r2 frame for this comparison. The preceding 2026-12-09
measurement describes the older frame. Neither measurement is a current Link
baseline (see the 2026-12-18 paragraph below). Against r14, the whole-overlay
Link regions differed by 457,145 pixels (1280×800) and 342,805 pixels (1024×768),
with four structure differences at each size: the Link field's four focused
border colors. The 480×387 dialog alone differed by 6,325 pixels at each size,
with zero structure differences. The focus-Link route had matching focus and
ARIA but still differed by 6,325 and 6,331 pixels, respectively. The design
self-captures were identical. Frame/backdrop, review-page pixel-grid and corner
differences remain pending; the focused-border difference is measured, not
approved. All three Link regions remain `pending`, with no new exception.
This measurement does not revise the Typed or File evidence.

**Historical Add Link measurement (2026-12-18, #601, main 2f3bc1a4).** Linux CI
`fidelity:verify`, `build:web` and `fidelity:gate` (Design fidelity run
50224553583, Chromium 151, bundled Inter). The design self-captures are
identical in all three renders at both sizes, and the focus-Link route's design
side is identical. Against r14:

| Region                               | Size                | Changed px       | Structure differences    |
| ------------------------------------ | ------------------- | ---------------- | ------------------------ |
| `research.add.link.1280` (overlay)   | 1280×800            | 452,236 (44.16%) | 19                       |
| `research.add.link.1024` (overlay)   | 1024×768            | 338,698 (43.07%) | 19                       |
| `research.add.link` (480×387 dialog) | 1280×800            | 6,769 (3.64%)    | 15                       |
| `research.add.link` (480×387 dialog) | 1024×768            | 6,772 (3.65%)    | 15                       |
| `research.add.link` focus-Link route | 1280×800 / 1024×768 | 6,769 / 6,778    | focus same, ARIA differs |

Fourteen of the structure differences in every row are the PDF tab: the app
draws an enabled "PDF" tab, while r14 draws a dimmed "PDF · later" (text, width,
and five color properties on the tab and its label); a fifteenth is the tab
row's width, 197.33 px against 233.2 px, which follows from that. The overlay
rows add the Link field's four border colors, because the app focuses the Link
field when the dialog opens (#c49b50) and the r14 overlay capture is unfocused.
That focus is intentional and is not changed. The remaining overlay pixels are
the frame and backdrop behind the modal. Nothing measures 0 px, so all three
Link regions stay `pending` with no new exception; the PDF tab and frame
differences are for the Producer.

Files on your Mac (RS-DF-21, #264) has two regions, one for each state the
state book gives it. `research.local-files.web` is VERA Web's File panel
(r14 review, Web, `add-file`; in the app, Add a source on File in any window
without the desktop bridge). It is the lifted `add-source-web-file` panel and
is `locked` at 0 px at both sizes. It names its review frame
(`design.frame`: `#F1280`, `#F1024`), and the gate moves that frame to the
nearest whole pixel before capturing. Without that, the review page's
sub-pixel offset above put the second text line and the Open in Desktop
button on other pixel rows (3,787 px, measured on 2026-12-10).
`research.local-files.add` is the desktop panel (`local-file-add`). Its app
state `add-file-desktop` opens the actual Add dialog in the isolated hosted
renderer, with a page-scoped synthetic native boundary installed after boot.
It picks the design's first fixture basename through the real File panel,
checks that Add by reference is disabled before picking and enabled afterward,
and never confirms Add. The bridge permits only authenticated reads from the
fixture host; it cannot register a source or access an original. The Web
opener does not install it. The Producer approved the exact 438×167 design /
438×117 app geometry at both sizes (RS-DF-21, #264); the named exception records only that size.
Desktop remains `pending` because the simulated radio list and real native
picker have different structure and pixels beyond the size comparison. The
scoped report verifier requires the exact approved geometry and element counts;
the remaining differences are visible to the PR reviewer, not blanket masked.
Native acceptance is deferred to the #99 friends pilot by the Producer. The
ticket's other states (original missing, the relink prompt, relink refused for a different
file, and the shared preview other members see) have no region: neither the
state book nor any accepted design draws them (r14's map lists them only as
the unaccepted Media Pilot Frame, "Relink is simulated"). They stay as the
app's existing behaviour, covered by the stubbed e2e cases in
`tests/e2e/research-catalog.spec.ts`.

**Standalone Sources toolbar (#733).** The locked Sources list selectors
cover lifted Kind/header/rows, not Search, Topic or Text size; the overview is
informational and default Desktop/Web list regions remain pending. The required
workspace browser lane runs the real catalog fixture's standalone toolbar
geometry contract in development Web and simulated Desktop bridge modes; the
required signed-in browser lane also exercises the synthetic authenticated Web
session. None of these fixtures is a live hosted or native Desktop run. It checks
actual control boxes, alignment, wrapping, focus clearance, list placement and
filter/scale behavior at standard, wide and narrow sizes. The #519 report
verifier bounds the PNG region height independently; the live browser checks
prove its precise viewport remainder. No lock or comparator changes are
authorized by this contract. Retain and independently inspect full-window
and toolbar captures at both standard desktop sizes; bridge evidence is not
native Desktop acceptance.

**The VERA header (RS-DF-10, #253).** `tl1104-shell-r2` (TL1104 VERA shell
r2, the same bytes vera-script-to-timeline locks) governs header row 1, Research
row 2 (Sources | Library), the account menu and the dark panels. Its
`tl1104.*` states are the TL state book's own, reached with the design's
harness and its `select` step. The header is lifted by `design/lift.json`
(`vera-header`, with the three popovers as slots, and `vera-account-menu`).
Six header and account regions are `locked`: `research.frame.row1`,
`research.frame.row2`, `research.frame.row1.home`, `.role`, `.end` and
`research.frame.account-menu`. They retain the five explicit exceptions in
`exceptions.json` approved in
[the Producer's #253 comment](https://github.com/mbelinkie/vera-research-video-clips/issues/253#issuecomment-7575870570).
Since #848, `tl1104-shell-r2-research-848` owns `research.frame.row1` and
`.row1.home` (the VERA logo and the two-color mode switch), and the four
full-page sign-in regions (the logo and full name). It starts from the #802
file, so it also holds the #631 and #802 words. Those three earlier files stay
locked. `design/logo/` holds the logo itself.
Since #1170, `tl1104-shell-r2-research-1170` owns
`research.frame.account-menu`: the #848 file plus the "Your settings" entry.
The refusal page, Project settings and New project are separate `pending`
regions. Their sample account, project/member data and corner-background
differences (A/B/C) are not covered by those approvals. Re-measure both
viewports and obtain explicit Producer acceptance of any residual before
locking them; do not substitute the design sample for real app data.

**Members views (#632, #735, #516).** All 21 Members views are `locked` at
both sizes against `tl1106-settings-r7`, the approved 920-wide Project settings
window. r7 has one Members state, so its own controls reach each view. The app
keeps its own words in ten places, each a named exception that masks only its
lines of text: `members-735-editor-description`, the six `members-632-*` ones
the Producer signed off on 2026-12-23, and three `members-516-*` ones. These regions set `plainBackdrop: true`:
before capture, both sides replace the page behind the floating panel with one
flat colour and square off the design's simulated window, because both show in
the pixels around the panel's rounded corners. The panel, its corners, border
and shadow are still compared exactly. `validateRegionMap` limits the setting to
these panels and the separately approved session-expired notice (#1077).

`members-516-reader-privacy` covers the Editor, Researcher and Viewer views,
which show no email addresses and no ⋯ button on the person's own row. The
button is the one use of `structure.absent`, which names a single design control
by its exact path, tag, text and label. It must be missing from the app, and
everything else is still compared.

The two first sign-in views (`onb-new-account`, `onb-empty-name`) are `locked`
against `tl1104-shell-r2-research-516`, which draws the app's general welcome
and Sign out. Claude made the #516 decisions while the Producer was away, and
the Producer asked on 2026-12-29 for them to be recorded.

Four of the locked views,
`members-20`, `members-long`, `members-owner-long` and `members-pending`, show
rosters that the r7 file still draws but its State menu does not list. They
set `design.membersRosterPreset`, which calls the design's own `apply(name)`
before the usual setup steps. `validateRegionMap` allows only those four names,
each for its own region, and the capture fails if the roster does not appear.

**Home and New project (#916).** The app side reaches a focused row, the
Members popup and the two name errors with the focus ring on. The design's
State menu draws them without it, so those five regions end their design setup
with one focus or key step on the same control. `research.frame.not-member`
signs in as the design's Sam Ortiz. Home's rows stay `pending`: the app
now shows who last changed a project, and when (#1103), and no paired capture
of them has been reviewed since.

The gate promotes a region to its own layer and lets the compositor commit it
before the first screenshot: screenshotting at the moment of promotion fixed
the layer's raster phase at one of two values for a region at a fractional
offset, so TL1104 at 1024×768 did not render the same three times.

Source comments and hiding (RS-DF-20, #263) measures the hidden row and
full Undo notice against r14 `review`, like the Sources row. The separate
Undo content region uses r14 `app`. The review page's frames draw the
view edge to edge (1280 wide), but the app keeps the `app` page's 8 px
margin (Producer, 2026-12-07, #251), so in the review frames the app is
always 16 px narrower. `research.sources.hidden-row` is the hidden Shade row
in Show hidden, with "Show in Sources" (Owner and Producers only). It was
`locked` at 0 px at both sizes until #1046. Its setup hides Shade and the older Ortiz
interview, so Shade is not the last row: the design frame (radius 10) rounds
the corners of whatever comes last. `research.sources.hide-status` is the
note after Hide with Undo. The whole note is `pending` (measured, not enforced; #558):
[PR #577](https://github.com/mbelinkie/vera-research-video-clips/pull/577)
records 15 differing pixels at 1280×800 and 19 at 1024×768 in CI, with zero
structure differences. The Sources-only radius-10 frame uses the complete
1px border and r14's content-box origin. Earlier measured raw pairs
at 1264×47 and 1008×47 have zero structure differences and zero differing
corner pixels. The only 2,177 raw differences at each size are inside the
already approved text rectangle, translated to x=21, y=17, width=473,
height=14; no corner or structure exception was added.
`research.sources.hide-status.content` is the same note's text
and Undo, which leave the corners out. It is `locked` with one named
difference, `hide-status-subpixel-text`: the r14 top bar's fractional height
puts the text half a pixel away from the app's, masked over the text rows
only (x 1–473, y 6–19 of the 539×26 box). r14 draws no comment
thread, mention or draft for a source (its comments belong to Library items,
RS-DF-19) and no confirmation before Hide (the note and Undo are the
confirmation), so those states have no region. They stay as the app's
existing behaviour, covered by the RS-DF-20 e2e cases.

`research.stills.detail` is the still detail (RS-DF-17, #260), the r14
`review` frames' detail after "jump: detail-still", against the app's
`library-still` state. It is `locked` at both sizes with the seven
`rs-df-17-*` differences the Producer accepted (2026-12-09), each pinned by a
test. The design's trailing comments block (five elements; Library comments
are another slice) is accepted by `rs-df-17-still-comments` at exactly 40
design and 35 app elements (Producer, 2026-12-10, #413).

Typed quotes and offline sources (RS-DF-16, #259, slice 1) has three regions,
all `pending`, each reached on both sides with the design's own steps (Add,
Typed, `A` in the title, `Q` in the quote) and the review frame snapped to
whole pixels. `research.add.typed.filled` is the filled Typed Add; it does
not match structurally. Along with the live tabs, Typed tab focus ring,
reference header occlusion, extra chooser and missing shared Why field
listed above, the filled app draft disables the chooser and displays
“Clear the typed draft before choosing another source.” r14 has neither
of these draft-protection differences. The four rounded corners and the
historical 65 px header occlusion are not the complete difference list.
`research.source.offline.status` and `research.source.offline.quotes` are
the offline source after Save, with the new quote focused. The status
differs by 15 px on the pill's top corners: inside the snapped frame the r14
top bar still puts the design at y = 1101.9375, the app at a whole pixel. The
quotes differ only in the meta line and label: the design's short item code
(`Q-0012`, not in the catalog yet) and its sample date (20 Nov; the host's
clock says 4 Dec), and `aria-disabled` on the unwired View in Library. Each is
listed for the Producer in the RS-DF-16 PR; none is in `exceptions.json`.

There are also three overview regions, all `pending`:

| Region                            | Design                               | App                                                 |
| --------------------------------- | ------------------------------------ | --------------------------------------------------- |
| `research.sources.overview`       | `research-r14` `app`                 | Sources, signed in                                  |
| `research.pages.sources-overview` | `research-pages-r5` `default`        | Sources, signed in                                  |
| `research.pages.page-workspace`   | `research-pages-r5` `page-workspace` | `source-page-workspace` (isolated empty saved Page) |

## The lift tool (RS-DF-04, #252)

Regions are lifted, not retyped. `npm run design:lift` turns each region in
`design/lift.json` into `apps/web/src/lifted/<id>.generated.{tsx,css}` (and
`<id>-code.generated.ts` for copied value code); `npm test` fails when one is
stale or hand edited. Lifted today: the Sources row (`sources-row`), the
whole r14 app frame (`research-app`, with the Sources rows as a slot),
Capture Frame r13 (`capture-frame`), the video source head and player and
transport (`video-source-head`, `video-transport`) and the Library row
(`library-row`).

A region names its `design` and locked `file`, the unique `start` text of its
first tag (`<x-dc>` for a whole file) and its `component`. Optional:
`props` / `types` (hand-written types for some values), `slots` (a subtree
replaced by a ReactNode prop, by its start text), `imports` (prop name for a
`<dc-import>`, default the PascalCase name), `fills` (unique literal markup
lifted as the same markup with a `{{ fill }}`, for a value the design
hard-codes, such as its video's length) and `code` / `codeParameters`
(design code copied verbatim; an `expression` starts at its first string, or
at its `from` text when it begins with a condition). A region may start at an `<sc-if>`; its
blocks render as one fragment. Every other value is a prop typed from how the
template reads it. A text fill renders the design's `sc-interp` span, or the
React node the app passes in. An imported component renders the design's
host `<div>` and the component the app passes in, usually one that fills
another lifted region. Hover and focus rules are a generated CSS file, so
nothing is injected at runtime.
`apps/web/src/lifted/lift-structure.test.ts` renders each whole-frame region
and compares its tags, attributes and text with the design
(`scripts/design-lift/structure.mjs`).

**Reuse (Timeline, milestone 3).** `scripts/design-lift/core.mjs` and
`structure.mjs` hold no Research paths. Copy them, write a `lift.json` for
the Timeline designs (same `references.json` format) and a ten-line entry
like `scripts/design-lift.mjs`. DF-05 becomes "adopt the Research lift tool".

## Formats

A region (`regions.json`):

```json
{
  "id": "research.sources.overview",
  "kind": "region | overview",
  "status": "pending | locked",
  "authority": "research-r14",
  "reference": { "design": "research-r14", "entry": "app" },
  "viewports": ["1280x800", "1024x768"],
  "design": { "selector": null, "setup": [] },
  "app": { "state": "sources", "selector": null, "setup": [] },
  "routes": [
    {
      "name": "focus Add source",
      "steps": [
        {
          "action": "focus",
          "design": { "role": "button", "name": "Add source" },
          "app": { "role": "button", "name": "Add source" }
        }
      ]
    }
  ]
}
```

`selector: null` means the whole window. `design.frame` (optional, a
selector or one per viewport) names the design element that stands for the
app's window on a page that shows several, such as `#F1280`; the gate moves
it to the nearest whole pixel (a relative offset, never a transform) after
setup, so it lands on the same pixel grid as a real window. The design side's `selector` and
`setup` may instead be objects keyed by viewport, as in the state book, for a
design that shows each width in its own frame; route steps take `viewport`.
State-book entries with `alignFrame: true` also align their captured frame
to the whole-pixel grid (as the named TL1104 regions do). `app: null` means the screen is not in
the app yet; the gate still checks the design against itself. App states are
named in `scripts/visual-fidelity.mjs` (`APP_STATES`): `sources`, `library`,
`source-video` (the design's video source, "Cooling cities"), `add` (the Add menu, open),
and `add-file-desktop` (File panel after a synthetic native selection).
`APP_STATE_OPENERS` in `scripts/visual-fidelity-capture.mjs` reaches each one.
Step actions are `click`, `hover`, `press` (with `key`) and `focus`. Targets
are `{ "selector" }` or `{ "role", "name", "nth" }`. There is no state book
yet; RS-DF-02 adds it.

### Saved web-page body frame (#1009)

The article and failed web-page bodies stay locked to r14 at both nominal
viewports. Approved r5 adds the shared Source view strip above that same
body. Only these two locks use `design.frameHeight`: 737.9375 px for 1280 × 800
and 701.9375 px for 1024 × 768. The gate reflows the sized child of the r14 review
frame before pixel alignment, then moves the aligned frame down by the difference
between the rounded and fractional height (0.0625 px) so the body starts on a
whole pixel, as it does in the app. Both sides are captured inside the window:
the app now fits it exactly, and Chromium's capture beyond the viewport, which
the tall review page would otherwise use alone, picks another monospace font and
re-rasters rounded corners one level apart. The real app viewport, body selectors
and comparison rules are unchanged. The existing 9 × 9 bottom-corner allowances
move with the body edge; no allowance grows and none is added.

### Frame size versus browser content (RS-DF-22, #537)

A nominal viewport key names the design's outer frame, not necessarily its
content box or the review harness window. TL1104 r2 draws a 1 px border on
each edge and a 30 px titlebar (including its bottom border). Its 1280 × 800
and 1024 × 768 frames therefore contain 1278 × 768 and 1022 × 736 of app
content respectively. The two onboarding regions use the same content size:
their design root is 1278 × 768 / 1022 × 736. In #537 the app root was
50 px shorter because Sign out and its margin sat below it. #573 moves the
real action inside the captured main; the historical difference was a product
difference, not a capture setting. Managed Linux measurements on #573 candidate 44f79a60 matched both root
sizes, but the profile regions remained pending until #516 (truthful copy, real
Sign out and focus outline). The first-project card measured identical at both sizes;
its lock is checked again after main reconciliation. The 1600 × 1000 review harness is unchanged.

A named region with a design frame may specify `app.contentViewport`, an
object with exactly one positive integer `{ width, height }` pair per declared
nominal viewport, no larger than that frame. The gate sets that browser
viewport **before** the real app state opener. Otherwise it uses the nominal
size. The nominal keys, design setup, capture selectors and raw comparisons
remain unchanged; this is capture configuration, not an accepted-size
exception or a crop/mask. Only the two profile onboarding regions still use
it. State-book overviews, members and the first-project card retain their
existing configuration. The real onboarding Sign out
control remains present inside the main; any root-size or other differences
must still be reported, not normalized away. Lock only after measured matches
at both sizes.

**Full browser sign-in canvas (#616).** The five named sign-in regions opt
into `design.browserViewport: true`. The review frame keeps its designed
1280 × 800 / 1024 × 768 dimensions, but its simulated titlebar, border,
rounded window clipping and shadow are removed for these captures only. The
real browser opens at the same nominal size. The gate requires the design
frame, its app canvas and the selected region to share that exact geometry.
An absent or incorrectly sized app measurement blocks the gate for these five
regions even when pending; measured visual differences remain report-only.
This does not modify the locked design files, other region captures, app
content or raw pixel/structure comparisons. Main CI run 50298814168
confirmed the previous four reduced captures had equal geometry but
remaining differences; welcome and returning differed by 57 pixels at the
simulated frame's bottom corners alone. The expiry design depicts a notice
over a project, so #772 compares the notice itself on both sides at the nominal
browser sizes; its fixture types real Research drafts before the session ends.
The box is 560 × 230 on both sides at both sizes. Four lines of text differ,
because the approved words name an Authoring script, its two sample edits, an
email address the Research session does not carry, and "this browser" where the
drafts live in one tab. The Producer approved those four lines on #903, and
`session-expired-research-words` accepts exactly them. The remaining 92 pixels
were at the notice's four rounded corners, where the page behind shows through.
For #1077, the Producer approved `plainBackdrop` on December 28, 2026 for this
notice alone. With the page behind blanked on both sides, both nominal sizes
measured 0 changed pixels and 0 structural differences, so expiry is locked.
The existing wording exceptions remain unchanged; the notice, border and corners
are still compared exactly. Welcome and returning were locked by #616;
failed and unavailable by #631, against its approved copy revision; #802 locked
unavailable again with 12-hour time.

An exception (`exceptions.json`):

```json
{
  "id": "council-hearing-poster",
  "region": "research.sources.overview",
  "viewport": "1280x800",
  "difference": "The YouTube poster picture",
  "reason": "Real media differs from the design's placeholder",
  "approval": {
    "by": "Producer",
    "link": "https://github.com/mbelinkie/vera-research-video-clips/issues/249#issuecomment-…"
  },
  "pixels": { "rectangles": [{ "x": 12, "y": 40, "width": 96, "height": 54 }] },
  "structure": { "ignoreProperties": ["box.width"] }
}
```

There are no tolerances. An exception's rectangles are the only masks.

Three narrower forms (RS-DF-10, #253):

- `structure.ignore`: `[{ "path": "div>h1:2", "subtree": true, "properties": ["text"] }]`
  ignores those properties on one element (its structure path) or, with
  `subtree`, on it and everything inside it. `ignoreProperties` ignores a
  property on every element of the region.
  Two exact forms accept less (#632). With one property, `values`
  (`[{ "design": "old words", "app": "new words" }]`) accepts only those
  pairs, and `by` (`[16.09, 16.1]`) only those app-minus-design offsets
  (two, because boxes are rounded to 0.01 px). Prefer them to a bare property.
- `size`: `{ "design": { "width": 1250, "height": 42 }, "app": { "width": 1252, "height": 42 } }`,
  with a `viewport`. Only when both sides measure exactly these sizes are the
  top-left pixels of the larger side compared with the other; any other size
  still fails.
- `applies`: one accepted difference that spans several regions or sizes
  lists each `{ region, viewport?, difference?, pixels?, structure?, size? }`
  in place of a top-level `region`; `difference`, `reason` and `approval`
  stay at the top.

## The three levels

1. **Structure.** For each element: tag, role, text, `aria-*`, box and a fixed
   list of computed styles. Any difference is reported with the element path
   and property.
2. **Pixels.** An exact RGBA comparison at device scale 1. Zero tolerance.
3. **Routes.** Each route step runs on both sides; after each step the gate
   compares pixels, the focused element and the accessibility snapshot.

## Design versus itself

Every capture is deterministic: Playwright and Chromium from this repository's
lockfile, software rendering with whole-tile redraws (`--disable-gpu
--disable-partial-raster`), sRGB, no LCD text or hinting, reduced motion, a
fixed clock paused at 2026-12-04 3:00 pm UTC before the page loads (advanced
20 s for start-up, then 2 s after every step), images decoded before each
screenshot, React from the locked copies, and no network beyond 127.0.0.1.
The app side gets a stand-in for YouTube's player that is ready and paints
nothing, because the designs draw the player's box with no video in it. The
message shown when a player fails is in no accepted design; the stubbed e2e
cases cover it.
A region with a selector is painted on its own compositing layer
(`will-change: opacity`, on both sides) before its screenshot, so where the
page puts it cannot change its pixels: without it, a rounded corner could
anti-alias one level differently at another page offset (RS-DF-03, #251).

Each design region is rendered **three times**, each in a fresh browser
context, and every repeat must equal the first: 0 differing pixels, 0
structure differences, and every route identical. There is no retry and no
tie-breaker. A Timeline flake (TL #1245, a design that did not render the same
twice) was answered there with a third render that picks a winner; this gate
does not do that, so a render that is not exact fails the run.

The r14 design asks for a few image URLs that are still raw template text
(`{{ d.img }}`, `{{ r.t.img }}`, …) and get 404 from the local server. They are
the design's own bug, the same on every render, and do not change a pixel; the
report lists them as `templatePlaceholders`. Any other failed or unmapped
request fails the self-check.

## What blocks

- A locked design file, the runtime or Inter drifted (also fails `npm test`).
- Inter is not installed.
- The design does not render the same three times, or asked for an unlocked
  resource.
- A `locked` region does not match its design.

A `pending` region only reports. Today every region is pending, so the gate
reports the app's differences and blocks nothing in the app. RS-DF-02 and later
tickets lock regions one by one.

## Running it

CI runs the **Design fidelity** job in the Test workflow on every pull request,
and on `main` about every three hours (`.github/workflows/main-test.yml`). It is
not a required check. Four **Fidelity** jobs each measure half of the regions at one viewport (`fidelity:gate -- --viewport
1280x800 --shard 1/2`), then `scripts/merge-fidelity-shards.mjs` joins them and
fails unless every region was measured exactly once and every shard passed. Its
summary is in the run, and the `design-fidelity` artifact holds the contact
sheets (`contact-sheet.html` per viewport), every image, `metrics.json` and
`report.json`. The `fidelity-shard-*` artifacts are only inputs to that merge
and expire after a day.

To compare two saved CI Research Page workspace reports offline (including
partial or failed runs), use their extracted `report.json` files directly:

```bash
node scripts/compare-page-fidelity-reports.mjs "before/report.json" "after/report.json"
```

Run from the repository root with exactly two JSON file paths: baseline first,
candidate second. Each report must have numeric `schemaVersion: 1`, a `results`
array and nonblank region and viewport strings on every row. Neither report
needs to have passed CI or to cover every Page region or viewport. The command
lists the union of the Page pairs, matching exact region and viewport IDs, not
row positions or actual image dimensions. It reads no images and does not
change the artifacts.

### Reading a Page comparison

Synthetic output excerpt (not actual CI measurements):

```text
Region | Viewport | Pixels before | Pixels after | Pixel direction | Structure before | Structure after | Structure direction | Verdict | Warnings
research.page.workspace | 1280x800 | 12.5% | 8% | improved | 8 | 10 | regressed | mixed | none
research.page.workspace.new | 1280x800 | missing (pair absent from report) | 0% | n/a | missing (pair absent from report) | 0 | n/a | missing before | none
research.page.workspace.reviewed | 1280x800 | 0% | missing (pair absent from report) | n/a | 0 | missing (pair absent from report) | n/a | missing after | none
```

- The first pair is measured in both reports. The changed-pixel percentage
  falls from 12.5% to 8%, but the structure difference count rises from 8 to 10.
  Lower is better for each raw metric, so the opposing directions give a
  `mixed` verdict. These are each run's app-versus-design measurements, not a
  direct pixel diff between the before and after app screenshots.
- The `.new` pair is present only in the after report (`missing before`), and
  `.reviewed` only in the before report (`missing after`). These verdicts
  describe report coverage, not proof that an app state was added or removed.
  The recorded `0%` and `0` are real measurements; the absent side has no
  number to compare. Check the selected regions, viewports and saved results
  of both runs. A different viewport ID is a different pair.
- A present row can instead be `unmeasured` or `capture failed`, with a reason.
  Even a measured row can have `n/a` for an unavailable metric (for example,
  mismatched pixel geometry) while the other metric remains usable. For matched
  measured rows, this gives `not comparable (partial)` unless a capture/basis
  warning takes precedence. Available raw directions remain visible.
- Check `Warnings` for unsettled app comparisons, failed design self-checks,
  changed references or changed exception IDs. Matched measured rows with such
  warnings have verdict `not comparable (capture/basis warning)`. Even `none`
  does not establish that the capture environments or comparison bases match.

Exit 0 means the comparison was produced, even with missing, unmeasured or
regressed pairs. Exit 1 means invalid usage or input (including a missing or
unreadable file, malformed JSON, invalid report schema or row identities,
duplicate Page pairs, or no Page pairs in either report); read stderr rather
than interpreting it as a visual regression. A missing file is not a missing
pair. This is a raw metric diagnostic, not a fidelity gate or visual approval.
Use the original reports, capture evidence and existing gate and review for
approval.

Locally, install Inter first (macOS: open `fonts/Inter.ttc`; Linux: copy it to
`~/.local/share/fonts` and run `fc-cache -f`), build the web app, then:

```bash
npm run build:web
npm run fidelity:gate -- --region research.sources.overview --viewport 1280x800
```

`--region` accepts a comma-separated list of exact region IDs, not glob
patterns. For example, `--region research.frame.row1,research.frame.row2`
selects both header rows. `--viewport` likewise accepts comma-separated exact
viewport IDs; omit it to run both sizes.

`--no-app` checks only the designs. The evidence goes to `out/fidelity`
(`--evidence <dir>` to change it).

## Known gaps

- Linux system fonts differ from the Mac. Only Inter is fixed, so text in
  another family can differ between a Mac run and CI.
- The app has not been rebuilt to the designs yet, so the app-versus-design
  numbers today are close to 100% different. That is expected.
