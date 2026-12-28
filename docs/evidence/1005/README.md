# #1005: approved design beside the app

Each picture shows the approved RS248 r3 screen on the left and this branch on
the right, at 1280×800 and 1024×768. The app side is the built web app in
Chromium with made-up sources, people and pages. `prep-failed` and
`unavailable` use an altered preparation reply to reach those states.

These pictures are for review only; no check compares them.

| Picture         | State                                              |
| --------------- | -------------------------------------------------- |
| `sources`       | PDF rows: page count, scanned, preparing           |
| `reader`        | Reading a prepared PDF                             |
| `cross-confirm` | A selection across a page break, asking to confirm |
| `box-kbd`       | Drawing a still with the keyboard                  |
| `scanned`       | A file with no selectable text                     |
| `prep-failed`   | A page that failed to prepare                      |
| `unavailable`   | The file can't be opened                           |
| `library`       | A saved quote on its page picture                  |
| `view-larger`   | View larger                                        |
| `add-locked`    | A password-locked file refused when added          |

## Differences that remain

- A selection has no drag handles.
- Quotes already saved aren't highlighted on the page while reading.
- Pages have no "PDF page 16 · p. 12" caption above them.
- The citation editor still shows under the preparation screen.
- A refused file isn't shown as a red card, and its button sits above the text.
- A still needs a caption before it can be saved.
- "Too many pages" doesn't give the file's own page count.
- The source header has a Back to Sources button and a different title layout.
- On a scan, the side panel still shows the Select text hint.
- The line under the View larger picture is shorter than the design's, and its
  heading has no item number, because saved items have none yet.
