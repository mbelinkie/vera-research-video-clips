# Sources list recheck (#792)

**Since then:** #812 is fixed on `claude/809-library-header-faults`. The rows below
are as they were seen at the commit named here.

Run on 2026-12-23 (UTC) with `scripts/recheck-sources.mjs`, on the built app
against the synthetic fidelity host. **300 of 300 checks pass**: 12 rows, 5
lanes, 5 window sizes. The first full run passed 298. The other two were a
timing fault in the script's Search row; both passed after the script was fixed,
with no app change.

The commit is the one that adds this file; the app code in it is `9cde507e`.

- **Lanes:** Web as Producer, Editor and Viewer; Desktop as Producer and Viewer.
  Desktop is the app's Desktop entry point in Chromium with a stand-in bridge,
  not the packaged app.
- **Sizes:** 1280×800, 1024×768, 1600×900, 760×768, and 760×768 at 125%. The last
  is real browser zoom (a 608×614 page). The required Check also covers it with
  CSS zoom.
- **Pictures:** the builder looked at a sample of the full-window pictures across
  lanes and sizes, not all of them. This is not the independent visual review.

## Results

Every row below passed in every lane and size, except where a role is named.

| Entry                                               | What was done                                                  | What happened                                                                                                                                                                            |
| --------------------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Default list                                        | Opened Sources; measured with the Check's rules                | 10 rows, "10 sources". Hide shows for the Producer only                                                                                                                                  |
| Kind, all 7 options                                 | Chose each, then went back to Any by keyboard                  | Any 10, YouTube 3, Web page 4, Image 1, Audio 1, Article 0, Book 1. Count line agrees; focus stays on Kind                                                                               |
| Search, Topic                                       | Typed "shade", cleared it; chose Canopy, cleared it            | 2 sources, then 1; all 10 come back each time; Search keeps focus                                                                                                                        |
| Text size                                           | Large, then Library and back, then a reload                    | Large fits and survives Library and back. A reload returns to Standard. It enlarges the toolbar only (#768)                                                                              |
| Hide, Undo, Show hidden, Show in Sources (Producer) | By keyboard and mouse, with reloads                            | Hide moves focus to Undo; Undo moves it to the row. Hide and Show in Sources are both still there after a reload                                                                         |
| The same (Editor, Viewer)                           | Producer hid a source; opened Show hidden                      | Sees it, has no button to hide or show, goes back to 9                                                                                                                                   |
| Row title                                           | Enter on the last row, then ← Sources                          | The source opens; focus returns to a row title                                                                                                                                           |
| + Add source                                        | Enter, Tab 25 times, Escape                                    | Focus stays in the dialog and returns to the button. A Viewer can open it but cannot add                                                                                                 |
| Empty, loading, failed, Try again                   | No-match search; held, failed, then restored the requests      | Each state shows; Try again (Enter) brings back 10 rows                                                                                                                                  |
| Transcription controls                              | Synthetic running, failed and needs-language jobs on real rows | Cancel, Cancel batch…, Retry and Confirm language fit. Confirm needs a language. Cancel batch… asks first. A Viewer sees statuses and no controls. They are plain browser buttons (#768) |
| Previous and Next page                              | 46 sources; Next by keyboard, Previous by mouse                | 30 rows, then 16, from the top of the list. Paging is inside the window                                                                                                                  |
| Article past the first page                         | 35 newer books and one article; chose Article                  | The article is found                                                                                                                                                                     |
| Tab order and scrolling                             | Tab from Search; wheel over the list; focus the last row       | Search, Topic, Text size, Kind, Show hidden if any, + Add source. The list scrolls, and a focused row comes into view                                                                    |
| Old Load video form                                 | Looked for it below the list                                   | **FAIL, #267.** Still there on Web for every role; absent on Desktop, where other older panels are still below the list                                                                  |

Pictures: `r-792-*.png` in this folder. The script writes the rest, and a
`report.json`, to `out/recheck-792/`.

## Defects

| Defect                                                                                                | Status                                          | Test that failed first                                                                                             |
| ----------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| The Check could not see a control covered by something outside it                                     | Fixed here                                      | Five live controls and a unit test. On the page from before #733 it now reports Search and Topic at all five sizes |
| Previous and Next were below the window                                                               | Fixed here                                      | RC "pages mixed Sources"                                                                                           |
| Next and Previous lost keyboard focus after each press                                                | Fixed here                                      | RC "pages mixed Sources"                                                                                           |
| Kind: Article and Book searched only the loaded page, so "No sources match this view" could be false  | Fixed here; adds `subtype` to the sources query | `library-queries.test.ts`, `sources-list-values.test.ts`                                                           |
| Video source at 760px and 125%: the rail covered the transcript's right side and both match buttons   | Fixed here                                      | The Check's new rule                                                                                               |
| Under CSS zoom only, the project switcher sat over the Research button. Browser zoom was not affected | Fixed here                                      | The Check's new rule                                                                                               |
| Text size has its own row above Library and an open source                                            | #812                                            |                                                                                                                    |
| Transcription buttons and Try again are unstyled; Large does not reach the list                       | #768                                            |                                                                                                                    |
| Old Load video form and panels below the list                                                         | #267                                            |                                                                                                                    |

## Not proven

- Retry, Cancel, Cancel batch… and Confirm language were not saved to a real
  server here: the synthetic host has no transcription routes. Existing browser
  tests cover each request against a stand-in.
- The packaged Desktop app, live providers and real research.
- An independent person's look at the pictures. `sources-toolbar` therefore stays
  pending in `composition.json`, still pointing to #792. Before #792 closes, its
  status has to be settled or moved to another open ticket.
- A new app talking to an older server: the Article and Book options would be
  refused there, because the older server rejects `subtype`.
