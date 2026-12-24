# Sources and Library lists with extreme content (#746)

**Result:** the builder's own checks pass. An independent reviewer still has to
look at these pictures; this is not visual acceptance.

- **App commit:** `751408f6556539ac82fdb0331c66ef5905ee2f22`. Later commits change only a test's wait, this record
  and its pictures.
- **Data:** synthetic, on one machine. No real research, accounts or paid calls.
- **Renderer:** Chromium on Linux. `r-746-<state>-web-owner-<size>.png` is the
  development Web entry with stubbed replies, as Owner. `r-746-hosted-*` is the
  hosted app on its real cloud API, from `scripts/capture-library-recheck.mjs`
  (96 of 96 checks passed); its "desktop" picture is the Desktop entry in
  Chromium, not the Mac app.
- **Design:** `docs/design/claude-design/r14/Research App r14.dc.html`, locked as
  `research-r14`.
- **Tests:** "R746 …" in `tests/e2e/research-catalog.spec.ts`, at 1280×800,
  1152×768 and 1024×768.

## Does r14's Library list scroll inside its own area?

Yes. The view is `height:100%` with rows `auto auto minmax(0,1fr)`; `bodyGrid`
is `min-height:0` with one `minmax(0,1fr)` row; `listColStyle` is
`min-height:0;overflow:auto`; and `saveScroll` and `closeDetail` keep and
restore `listRef.scrollTop`. The app set `overflow:auto` but no height, so the
page scrolled instead.

## What the pictures show

| Picture              | Expected from r14                       | Seen at all three sizes                                                                                       |
| -------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `sources-long-title` | Title clamps; Hide and Status stay put  | Two-line title with an ellipsis; metadata wraps under it; Hide, Status and Add source on screen               |
| `sources-long-url`   | The same for an address used as a title | Two lines with an ellipsis, inside its column                                                                 |
| `sources-single`     | One row; the frame keeps its height     | As expected                                                                                                   |
| `library-dense`      | Text wraps or clamps inside the row     | Mixed scripts draw; quote and title clamp, speaker wraps; the broken still shows its placeholder              |
| `library-bottom`     | Last card reachable, toolbar in place   | Last card whole at the window's bottom edge; toolbar has not moved                                            |
| `library-detail`     | Detail beside the list, or filling 1024 | Open card marked, title wraps in its card. At 1280 and 1152 the narrower list cuts the open card's last lines |
| `library-single`     | One row; the frame keeps its height     | As expected                                                                                                   |
| `hosted-*`           | The same in the hosted app              | List ends at the window's edge; last card and docked detail together. Paging is below the window while docked |

Two faults were found by looking, then fixed with checks that failed first: the
open detail was 4405 px too wide (`library-detail-before`), and a one-item list
shrank and showed older tools beneath it (`library-single-before`).

## Differences from r14 that remain

- The detail is still as tall as the window, not the space beside the list, so
  the page can scroll a little while one is open. Matching r14 would shorten the
  still detail to 527 px, against the 564 px approved for its locked picture.
- The Topic, Export status and Logger row is extra (#769).
- Leaving Library for Sources and coming back starts the list at the top. r14
  keeps the place. Main does the same.

## Not proven

The packaged Mac app, other browsers, real data, and independent acceptance.
