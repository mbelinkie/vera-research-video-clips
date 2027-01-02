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
Browser mutations prove the gate on the live app: an oversized header, an
Add source button pushed past the edge, a Kind filter moved onto it, and the
Sources list moved over the toolbar, once blocking clicks and once letting them
through. The same geometry assertion must reject each before the original style is restored. No mutation changes a design or becomes a screenshot baseline.

The manifest `composition.json` is an accountable first-batch map. Its
geometry-enforced entries cover header/navigation and Sources frame; it
also enrolls the remaining first-batch areas as pending, not as accepted.
Every area, enforced or pending, is captured at 1280×800, 1024×768,
1600×900, 760×768 and 760×768 with 125% zoom. In each, these fail the Check:

- the page is wider than the window;
- a control is cut off at the side by the window or a clipping container;
- two controls overlap;
- something outside a control is drawn over it, even by 1px;
- the area starts or runs outside the window, or could not be captured.

A pending area may carry `knownFindings`: defects that already exist, each
with its profile, exact finding and the open issue that owns it. They are
reported every run and are not passes. An enforced area cannot have any. The
list may only shrink against the accepted first parent, so a change cannot
enroll the defect it introduces. Once a fix lands the run names the entries to
delete. Cut-off, overlap and cover are measured on the controls visible without
scrolling; text, spacing, type size and vertical clipping still need a person
to look at the pictures.
The proposed 88px toolbar diagnostic is still pending, now with #768. #733
rebuilt the toolbar and closed; it measures 56px, or 69px at 125% zoom. The
88px is a compactness investigation threshold, **not** a Producer-approved
pixel baseline. Existing Sources list-fill tests do not constrain that
toolbar's own height. #768 settles the area's status in a reviewed change.

The continuity check compares the manifest to the accepted first parent in
CI. A removed area/profile, changed authority/selector/requirement, or changed
enforcement status fails; promotion requires an explicit reviewed policy
revision and independent evidence, not a new screenshot or exception.
The existing behavior-evidence names are pointers to tests, not current
results or a substitute for testing actual actions at the pinned SHA.

## Controls that are drawn but switched off

`unavailableControls` in `composition.json` names every control that looks
finished but is off because nobody has connected it, with the open ticket that
will. `npm test` compares the list with the code: an unlisted one fails, and so
does an entry whose control now works. The nightly verifiers fail if a ticket is
closed. A control that is off for a role, a missing file or a running save is
not one of these.

The check finds these controls in three ways: the words they show, such as
"Coming later"; a control that is always off, whatever it says; and each Project
settings card that gives a reason. A new wording has to be added to `WORDINGS`
in `scripts/unavailable-controls.mjs`. Not caught: a control that looks on but
does nothing, and one switched off by a condition that is always true, unless
its words are known.

A ticket for a screen closes only when each control on it works, or has its own
open ticket here.

## Protected finish lane

A pull request changes a screen if it can change what people see or do in
Research. Workflow files under `.github/workflows/`, infrastructure under
`infra/`, plain Markdown documentation and recognized test files affect no
screen. Markdown that supplies in-app help or empty-screen text can change a
screen. A change to a file used by a known screen affects its listed areas.
Shared styles, shell code and any unclear path require review of every area.
Check both names when a file moves and the old name when it is deleted.

For affected screens, download the composition artifact for the exact
candidate and authenticated checkout SHA. Inspect actual full-window PNGs
with an image-capable reviewer and exercise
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

A missing look is a reminder, never a block (Matthew, December 27, 2026).
[Recording that you looked](#recording-that-you-looked) says what runs. The
reviewer still runs the full verifier below by hand, after the pictures are
available.

The verifier's interface:

```sh
node scripts/verify-composition-review.mjs EXACT_SHA report.json receipt.json --pr-author AUTHOR_LOGIN header navigation
```

For the PR Check merge checkout, use:

```sh
node scripts/verify-composition-review.mjs HEAD_SHA report.json receipt.json --pr-author AUTHOR_LOGIN --merge-checkout CHECKOUT_SHA BASE_SHA header navigation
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

Get `AUTHOR_LOGIN` from authenticated GitHub metadata for the pull request
under review. For a GitHub App author, include the `[bot]` suffix, for example
`'dependabot[bot]'`. The verifier requires a valid author login from the caller
and a valid user login in the receipt's `reviewer` field. It refuses missing or
malformed logins and compares the full logins case-insensitively.

Use `requiredCompositionReviewAreas` from `scripts/composition-review-scope.mjs`
with the complete changed-file list, including old and new paths, and the file
count from the diff source. Pass every resulting ID from `composition.json`'s
`areas` list to the verifier. For IDs in `separateAreas`, inspect the pictures
from each area's listed capture script. The caller skips the verifier when no
area from `areas` is affected. Passing an empty area list is a usage error.

The JSON receipt records `sha` (candidate), `checkoutSha` (actual inspected
commit), `reviewer`, `imageCapable: true`, `artifact`, and `cases`. Each case
has `area`, `profile`, `image`, `imageSha256`, `renderer`, `role`,
`visual`, `observedLayout`, `evidence`, `controls` and `workflow`.
Each control has its report inventory `index` and `name`, plus `action`,
`expected`, `observed`, `evidence`, `status`; the workflow has the same
action/outcome fields. The verifier rejects missing/duplicate cases,
incorrect hashes, missing controls, unresolved findings, non-PASS results
and stale SHA. A defect listed under `knownFindings` does not fail the receipt,
but the case must repeat its exact text in its own `knownFindings` list;
`visual: "PASS"` then means nothing else is wrong. Its control still needs a
passing action. The finish lane must independently authenticate reviewer
identity and actual artifact linkage; JSON assertions alone do not prove
independence.

Do not grant the protected review status for affected UI based solely on
the automatic geometry gate. Nothing in this repository calls the verifier
before that status is granted, and a missing receipt does not hold it back.
This repository does not install or mutate the live Conductor.

## Recording that you looked

When a pull request changes a screen and nobody but its author has recorded
looking at it, one comment on the pull request says so and names the affected
areas. It is not a required check, sets no status and never holds a merge.

The receipt is a comment on the pull request's **Conversation** tab, not a review
summary or a comment on a line. Post it from your own GitHub account, with
nothing before or after it:

````md
<!-- vera-visual-receipt -->

```json
{
  "sha": "FULL_HEAD_SHA",
  "reviewer": "YOUR_LOGIN",
  "imageCapable": true,
  "cases": [
    { "area": "sources", "visual": "PASS" },
    { "area": "sources-toolbar", "visual": "PASS" }
  ]
}
```
````

The full receipt for the verifier works here too, if it fits in one comment.
A receipt counts when:

- the account that posted it is not the pull request's author, matches
  `reviewer`, and is an owner, member or collaborator of this repository;
- `sha` is the pull request's current head commit, so a new push needs a new
  receipt;
- the area has a case with `"visual": "PASS"`. Several receipts add up.

The reminder checks who posted, the commit and the areas. It does **not** check
picture hashes, window sizes or controls; only the verifier does that. Agents
that post through the author's GitHub account count as the author, because
GitHub cannot tell them apart. It is a reminder, not proof: anyone with write
access can edit or delete comments.

`scripts/visual-receipt-warning.mjs` does the work. It runs in the "Docs-only
review status" job of `test.yml` on each push, and in `visual-receipt.yml` when
someone else posts, edits or deletes a receipt or the target branch changes. Both use `main`'s copy of the
script, never the pull request's. The affected areas come from the changed
files; if GitHub cannot list them all, every area is named. Pull requests from
forks get no reminder.

## Who owns the rest

Each screen family has its own recheck ticket. It owns the full-window review,
the other roles, Desktop, and save-and-reload proof for its rows in the
inventory below. #791, #792, #793, #796 and #797 were run again on December 26,
2026: [results](../../docs/evidence/recheck-734-closeout.md). Their areas stay
`pending`, and `pendingIssue` now names the "Fresh eyes" ticket that goes over
the same screens next: #768, #769 or #770.

| Family                                            | Captured now                                                           | Owner                                |
| ------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------ |
| Header, project switcher, account menu            | Every role, Web and Desktop, in the #791 recheck                       | #791                                 |
| Sources list                                      | Default list                                                           | #792, toolbar included               |
| Library list and item details                     | List and a clip's detail; every kind in the #793 recheck               | #793                                 |
| Video source and logging a clip                   | YouTube source, one selected passage                                   | #794                                 |
| Web page, saved Page, audio, PDF, image, typed    | Page picture, web page text, unreadable page, audio, image, typed, PDF | #795, `docs/evidence/recheck-795.md` |
| Add a source                                      | Empty Link tab; 21 states by their own script                          | #796                                 |
| Project settings                                  | Members                                                                | #735                                 |
| Sign-in, first visit, Home, no access             | 28 states, by their own script                                         | #797                                 |
| Someone other than the author looked              | Reminder on the pull request, never a block; verifier runs by hand     | #798                                 |
| Controls hidden behind another part of the screen | Checked in every area, since #792                                      | #792                                 |

Paid or live providers, native Resolve and real data need their own scoped
evidence. Route new gaps as bounded issues after checking for an existing one.

## Menu and control inventory

Read from the code at `682e1613` and compared with the controls the capture
found in the running app (hosted Web, Producer, synthetic project). It lists
what each menu offers; it does not say a person has accepted it.

- **Tested**: an existing browser test uses it. The number of roles and sizes varies.
- **Unit**: only its values or logic are tested, not a click in the app.
- **Off**: deliberately unavailable in this state.
- **Gap**: broken, misleading or a placeholder. The row names the ticket that fixes it, or its heading does.
- **None found**: no browser or unit test found by name. The owner checks it first.

Tests are in `tests/e2e/`: RC is `research-catalog.spec.ts`, BA is
`browser-auth.spec.ts`, WS is `workspace.spec.ts`, PDF is
`pdf-workspace.spec.ts`, TQ is `typed-quotes.spec.ts` and EP is
`export-preflight.spec.ts`.

### Header and account: #791

Results, sizes and roles: [`docs/evidence/recheck-791.md`](../../docs/evidence/recheck-791.md). "The
recheck" is `scripts/recheck-header.mjs`, run by hand and not in CI.

| Entry                                                             | State     | Evidence or gap                                                                                                          |
| ----------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------ |
| VERA home                                                         | Tested    | RC "Desktop Home and header refusal", BA "611 registered Home"                                                           |
| Research                                                          | Current   | The only mode; pressing it does nothing                                                                                  |
| Authoring                                                         | Off       | "Coming later" on hover and focus; RC "header refusal"                                                                   |
| Project switcher: each project                                    | Tested    | RC "desktop frame switches authorized projects", "#820 Tab follows the header as it is on screen", BA "title switcher"   |
| Project switcher: New project…, Project access…, Refresh projects | Tested    | BA "signed-in project actions live in the title switcher"; Web only                                                      |
| Role                                                              | Tested    | Each role in the recheck                                                                                                 |
| Sync state; Try again after a failed sync                         | Tested    | RC "#819 the header says when the project's reads fail and recovers by itself" (Desktop, and Web signed in); the recheck |
| Gear: Project settings                                            | Tested    | BA "dialog Project settings keyboard"                                                                                    |
| View settings                                                     | Off       | "Coming later"; RC "header refusal"                                                                                      |
| Account, Web: Sign out                                            | Tested    | BA "538", "573", "the account menu closes when Tab leaves it"                                                            |
| Account, Web: Planned downtime notice…                            | Not shown | In the design; the app turns it off (`isAdmin={false}`)                                                                  |
| Account, Desktop: Account and local setup, Sign out               | Tested    | RC "desktop frame", "the Desktop account menu follows the keyboard", "fields in Account and local setup"                 |
| Desktop Project tools: Project Settings                           | Tested    | RC "desktop retains live interim panels"                                                                                 |
| Tabs: Sources, Library                                            | Tested    | RC, throughout                                                                                                           |

### Before a project is open: #797

Results, pictures and roles are in `docs/evidence/recheck-797.md`. These areas
are under `separateAreas` in `composition.json`. `capture-recheck-797.mjs`
takes their pictures by hand; the required Check does not run it.

| Entry                                                              | State  | Evidence or gap                                                                                                         |
| ------------------------------------------------------------------ | ------ | ----------------------------------------------------------------------------------------------------------------------- |
| Sign in, Try again, Try now, Sign in again                         | Tested | BA "RS-DF-22", "631 unavailable session checks"; 12-hour time, BA "631" (#802)                                          |
| Session ended with a project open                                  | Tested | BA "RS-772"; a small notice over the project, with unsaved work listed (#772)                                           |
| Your name: Continue, Sign out                                      | Tested | BA "573 onboarding", "538"                                                                                              |
| New project: Name, Description, Cancel, Create                     | Tested | BA "611 Home dialog validates", "797 New project pressed while Home is loading"; does nothing if the list failed, #1061 |
| Project list: open a project, members list                         | Tested | BA "611 Home list, search, role"; 760px, BA "801 narrow Home" (#801)                                                    |
| Search projects, Clear search, Sort: Last update, Name             | Tested | BA "611 Home list, search, role"; shown from eight projects                                                             |
| Row ⋯: Mark as released, Archive, Delete                           | Tested | `project-closure.spec.ts` (#980); on a line of its own at 900px and narrower, #1060                                     |
| "New since you last opened it", for Research                       | Tested | BA "306 Home and the header"                                                                                            |
| Last update and Authoring columns: who and when                    | Tested | BA "306 Home and the header", shell-home.test.ts "1103" (#1103)                                                         |
| Projects didn't load: Try again                                    | Tested | BA "611 Home loading, definite list failure"                                                                            |
| No access: Go to your projects                                     | Tested | BA "Not a member: Go to your projects leaves the link"                                                                  |
| Access check failed: Retry, Go to your projects                    | Tested | BA "RS-DF-10 linked membership failure"; styled, BA "800 access check" (#800)                                           |
| Desktop: Active project, Connect, Sign in, Sign out                | Tested | WS "Desktop says the project list failed", RC "RS-DF-24 Desktop Home"                                                   |
| Desktop: Personal and local setup, first profile and first project | Tested | WS "onboards a first Cognito desktop user"; WS "803 Desktop with no project" (#803)                                     |

For Home’s Research and Authoring activity times, Matthew approved 12-hour
times with lowercase am/pm on December 29, 2026. In the TL1104 r2 comparison,
“Today 09:42” reads “Today 9:42 am” in the app. The date wording stays the same.
[Matthew’s approval on #1103](https://github.com/mbelinkie/vera-research-video-clips/issues/1103#issuecomment-8208469689)

### Project settings: #735

| Entry                                                              | State      | Evidence or gap                                                                      |
| ------------------------------------------------------------------ | ---------- | ------------------------------------------------------------------------------------ |
| Members                                                            | Tested     | BA "dialog Project settings"; r7 panel since #735                                    |
| General, Paid services, Research & script, Video & audio           | #735       | The r7 panel replaced the placeholders; #735 checks each setting                     |
| Invite: email, role (Producer, Editor, Researcher, Viewer), Invite | Tested     | BA "owner sharing"; no longer cut off at any size                                    |
| Pending invitation: Withdraw                                       | Unit       | `vera-project-settings-long-roster.test.ts`                                          |
| Member role: Producer, Editor, Researcher, Viewer                  | Tested     | BA "owner sharing"                                                                   |
| Member ⋯: Remove from project…                                     | Tested     | BA "owner sharing"                                                                   |
| Member ⋯: Leave project…                                           | Unit       | `vera-project-settings-values.test.ts`                                               |
| Hand ownership on…, Make owner                                     | None found | BA proves the server's transfer, not these buttons                                   |
| Open to join, Turn on                                              | Unit       | `vera-project-settings-values.test.ts`; the browser test only reaches it by keyboard |
| Close                                                              | Tested     | In reach at every size                                                               |

### Sources: #792

Rechecked in the running app. Results by role and size: `docs/evidence/recheck-792.md`.

| Entry                                                                | State  | Evidence or gap                                                                               |
| -------------------------------------------------------------------- | ------ | --------------------------------------------------------------------------------------------- |
| Text size: Standard, Large                                           | Tested | RC "text-size stress"; Large changes the toolbar only, #768                                   |
| Search, Topic                                                        | Tested | RC "pages mixed Sources, filters by Topic"; layout rebuilt by #733                            |
| Kind: Any, YouTube, Web page                                         | Tested | RC "Sources list: Kind, Hide with Undo", "Sources owns scrolling"                             |
| Kind: Image, Audio, Article, Book                                    | Tested | RC "pages mixed Sources" (Article); the others by the #792 recheck                            |
| Show hidden, Back to Sources, Hide, Show in Sources, Undo            | Tested | RC "Sources list: Kind, Hide with Undo", "RS-DF-20"                                           |
| + Add source                                                         | Tested | RC "Add dialog branches"                                                                      |
| Row title; Previous and Next page                                    | Tested | RC "pages mixed Sources"; paging stays in the window since #792                               |
| Row transcription: Retry, Cancel, Cancel batch…, Confirm language    | Tested | RC "exact failed-row Retry", "exact manual batch"; WS "RS-DF-12"; plain browser buttons, #768 |
| Old "YouTube URL or video ID / Load video" form and transcript panel | Gap    | Still below the list on hosted Web; Tab reaches it. #267 retires it                           |

### Library: #793

Results, sizes and roles: [`docs/evidence/recheck-793.md`](../../docs/evidence/recheck-793.md). "The
recheck" is `scripts/capture-library-recheck.mjs`, run by hand and not in CI.

| Entry                                                                             | State  | Evidence or gap                                                                                                        |
| --------------------------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------- |
| All, New, Mine; Search; chips; Show all                                           | Tested | RC "filters Library from the r14 toolbar", "Library New"                                                               |
| Kind: Any, Clips, Quotes, Stills, Audio, Pages                                    | Tested | RC "filters Library", "#808 a saved Page is in Library"; each option but Pages in the recheck                          |
| Sort: newest first, oldest first, Source title                                    | Tested | RC "Library sort is global"                                                                                            |
| Topic                                                                             | Tested | RC "filters Library"; whether this row stays is the Producer's call                                                    |
| Logger: All, each member                                                          | Tested | Each member in the recheck; `library-view-values.test.ts`                                                              |
| Export status: All, not requested, queued, processing, complete, failed, canceled | Tested | RC "export filter opens the exact clip"; each option in the recheck                                                    |
| Show hidden, Back to Library, Undo                                                | Tested | RC "hides a Library item from the ⋯ menu"                                                                              |
| Item ⋯: Hide, Unhide                                                              | Tested | RC "hides a Library item", "item menu closes on a press"; Off for a Viewer                                             |
| Item ⋯: Delete…                                                                   | Tested | RC "quote Delete"; Off with a reason for clips, stills and audio, #1058                                                |
| Previous, Next, Close, Play, Pause, Open source                                   | Tested | RC "opens each kind's detail", "opened far down the list", "Next and Previous carry the open item across pages" (#809) |
| Copy quote or excerpt + citation                                                  | Tested | Each kind in the recheck; `library-detail-values.test.ts`                                                              |
| Add or edit quoted person                                                         | Tested | RC "Offline source Type a quote"                                                                                       |
| Edit notes and Topics                                                             | Tested | RC "Library edits exact clip metadata"                                                                                 |
| Export, Web: preset, rights, Start export, Cancel, Try again                      | Tested | RC "#566 web Library export"                                                                                           |
| Export, Web: Open in Desktop                                                      | Off    | Says to open VERA Desktop by hand; #1057                                                                               |
| Export, Desktop: preset, Start export                                             | Tested | EP "desktop Library Export"; Cancel in the recheck; changing the destination is Off, #1059                             |

### Video source and new clip: #794

Every row was used in the running app, last on December 28, 2026. Results are
in `docs/evidence/recheck-794.md`.

| Entry                                                             | State  | Evidence or gap                                                      |
| ----------------------------------------------------------------- | ------ | -------------------------------------------------------------------- |
| ← Sources; Why this?: Edit, Save, Cancel                          | Tested | RC "Add existing Why retains a refused draft"                        |
| Search transcript, Previous and Next match, keyword chips         | Tested | RC "Find" tests, WS "desktop keyword worklist"                       |
| Play, Seek, Mute, Volume                                          | Tested | RC "plays, seeks and mutes a YouTube source"                         |
| In, Out, steppers, Clear, Preview, Log clip                       | Tested | RC "capture range and explicit refusal"                              |
| Copy with citation                                                | Tested | RC, by name                                                          |
| Speech status: Speech, No speech (attest), Transcript unavailable | Tested | WS "desktop preferred evidence", BA "hosted translated publication"  |
| Topics, Context                                                   | Tested | BA "Capture Frame logs a scoped native-English clip"; type size #771 |
| Logged clip: play its range; moment: cue, Start clip here         | Tested | RC "lists logged clips and moments in the rail"                      |
| Comments                                                          | Tested | RC "keeps Comments and Open transcript"                              |

### Other sources: #795

Every row was used in the running app, last on December 28, 2026. Results are
in `docs/evidence/recheck-795.md`.

| Entry                                                                                   | State                           | Evidence or gap                                                                                                          |
| --------------------------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Web page: Text, Page picture, Source details, Comments, New quote                       | Tested                          | RC "logs the exact article selection", "RS-DF-23"; type size #771                                                        |
| Web page: Show images                                                                   | Tested                          | Works since #1143; used in the #795 recheck                                                                              |
| Page: Fit, 100%                                                                         | Tested                          | RC "RS-DF-23 Page picture layout"                                                                                        |
| Page: Select words, Draw box                                                            | Tested                          | `saved-page-words.spec.ts` "a saved Page offers both"; Select words is Off, with a reason, on a page saved without words |
| Page: Spotlight preview                                                                 | Tested                          | RC "Research #574"; Off until a group is chosen                                                                          |
| Page group: choose, Rename, Remove group                                                | Tested                          | RC "Page group controls write the displayed head"                                                                        |
| Page region: Move to… (each group, New group…), Remove                                  | Tested                          | RC "Page group controls write the displayed head"                                                                        |
| Page region: Edit                                                                       | Tested                          | A drawn box: used and reopened in #795. A region of selected words is Off; #267                                          |
| Page: Add Page to Library                                                               | Tested                          | Off, and says the Page is already in the Library, which lists it since #808; RC "#808 a saved Page is in Library"        |
| Page: Review recapture (Redraw as box, Remove, Use as revision, Discard recapture)      | Tested                          | RC "RS-615 scoped replacement review"; used as Web Producer in #795. Desktop page and other roles still open there       |
| Unreadable page: Type a quote instead                                                   | Tested                          | RC "failed article keeps manual quote bound"                                                                             |
| Unreadable page: Try reading it again, Open original                                    | Tested                          | RC "failed article keeps manual quote bound"                                                                             |
| Audio: play, In and Out, handles, Name, Topics, Note, Log clip; words, search, keywords | Tested                          | RC "1006 every Sound control works"; by keyboard alone in #795                                                           |
| PDF: page, zoom, Find, keywords, Log quote, Copy with citation, Box a still             | Tested                          | PDF "adds a file in Sources", "search hits, light keywords"; by keyboard alone in #795, Desktop page too                 |
| PDF: Recognize text                                                                     | Implemented, acceptance pending | #1233 (split from #1005)                                                                                                 |
| Image: open, Crop, Edit metadata                                                        | Tested                          | RC "RS-DF-17", `stills.spec.ts`                                                                                          |
| Typed source: Type a quote, Edit quoted person, View in Library                         | Tested                          | RC "Offline source Type a quote", TQ                                                                                     |
| Location type: Page, Section, Paragraph, Other                                          | Tested                          | RC "#806 a typed page reads p. 12"; all four saved and reloaded                                                          |

### Add a source: #796

Results, pictures and roles are in `docs/evidence/recheck-796.md`.
`capture-recheck-796.mjs` takes their pictures by hand; the required Check does
not run it.

| Entry                                                    | State   | Evidence or gap                                                                      |
| -------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------ |
| Tabs: Link, File, Typed, PDF                             | Tested  | RC "Add dialog branches", "stays inside a short window"                              |
| Link: address, Why this source?, Add source, Cancel      | Tested  | RC "Add source sends the full link", "Add web page attaches Why"                     |
| Link: Bulk add                                           | Tested  | RC "explicit YouTube bulk review", "Bulk add menus sit side by side"; type size #768 |
| Link: YouTube search                                     | Tested  | WS "Add source search hands off", RC "YouTube search keeps one footer" (#776)        |
| File, Web: Open in Desktop                               | Off     | Says why on hover or focus; RC "Add dialog branches"; #1057                          |
| File, Web: File copy or preview                          | Tested  | RC "Add source sends the full link"; both saved and reopened in the #796 recheck     |
| File, Desktop: choose a file, Add by reference           | Tested  | WS "desktop staged file picker"                                                      |
| Typed: Article, Book, fields, Save, Save and add another | Tested  | RC "Typed Add Save and add another", TQ                                              |
| Typed: Page, Section, Paragraph, Other                   | Checked | Each saved and reopened in the #796 recheck; "p." #806                               |
| PDF: File or Public URL                                  | Tested  | PDF "adds a file in Sources"; RC "Add source sends the full link"                    |
| Viewer: + Add source                                     | Tested  | RC "a Sources viewer cannot launch Add intake", with the reason (#816)               |

**Checked** means the recheck's script did it in the built app. CI does not run it.

## Whole-screen findings (2026-12-22)

Found by looking at the full-window pictures at 1280×800 and 1024×768 (hosted
Web, Producer role, synthetic Urban Heat Research project), plus 760px. This
is the builder's own reading, not the independent review above.
Before and after pictures are in `docs/evidence/r-734-*.png`.

| Finding                                                                                                              | Status    | Owner                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------ |
| Page 804px wide in a 760px window; account menu off screen                                                           | Fixed     | This change; gate: page width, cut-off                                                                 |
| Clip, audio and quote detail headings read "Clip Clip"                                                               | Fixed     | This change; heading kept for screen readers                                                           |
| A still's detail heading still reads "Still Still"                                                                   | FAIL      | #769; that region is locked with the title as an accepted exception, so changing it is a lock decision |
| 8px indent before the name in every Library row                                                                      | Fixed     | This change                                                                                            |
| Item codes (Q-0010, RC-0131) missing from the catalog                                                                | FAIL      | #769; needs a catalog field, so a scope decision first                                                 |
| Library's first item started at 391px, now 273px (#812); r14 has 199px. Topic, Export status and Logger row above it | BLOCKED   | Producer decides whether those filters stay, then #769                                                 |
| Sources: two toolbar rows, Search and Topic cut off at the bottom, 16px type                                         | Fixed     | #733. Seen after the merge at all five sizes: one row, nothing cut off, 13px type. #792 rechecks it    |
| Text size takes its own row above Library and source detail too                                                      | Fixed     | #812; it shares a row in Library and every open source                                                 |
| Project settings: Invite cut off at every size; at 760px with 125% zoom, Close is out of reach                       | Fixed     | The r7 panel (#735). The Check found none of it on December 26                                         |
| "Bulk add" in larger type than the rest of Add a source                                                              | FAIL      | #768; r14 has no such button to match                                                                  |
| "Log to …", Topics and Context below New clip in larger type, tight under the rule                                   | FAIL      | #771                                                                                                   |
| Page picture: Text / Page picture / Details tabs in larger type than the header below them                           | FAIL      | #771                                                                                                   |
| No Report a problem button (shell r3)                                                                                | BLOCKED   | mbelinkie/vera-script-to-timeline#1395; this repository's gate is still r2                             |
| Old "Load video" form and transcript panel still below the Sources list on hosted Web                                | FAIL      | #267                                                                                                   |
| Page picture says to select words or draw a box, but both tools are switched off                                     | Fixed     | Draw box works, and the hint names only it when a page has no words                                    |
| Viewer or Sync failed header text at 760px                                                                           | Seen      | #791: both fit. Since #819 the Desktop app itself shows Sync failed, and it fits at every size         |
| Web page at 760px with 125% zoom: next match and keywords are under the side rail                                    | Fixed     | #807: RC "#807 nothing in a web page's text column is under the rail" checks what is on top            |
| Image and typed sources open on the citation form; the content is below the window                                   | Fixed     | #805: the citation is r14's one line. On an image source it comes after the picture                    |
| Other roles and Desktop                                                                                              | Part seen | #791 to #797 are recorded, #794 and #795 except the real Mac app; #735 for Project settings            |
