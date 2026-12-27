# The five rechecks, run again (#734, #791, #792, #793, #796, #797)

Run on December 26, 2026, on main `7872a30b` plus `claude/734-recheck-closeout`.
Built app, synthetic data, Chromium on Linux. "Desktop" is the Desktop page in
Chromium with a stand-in for the native bridge, not the Mac app.

All five December 23 branches reached main whole: #791 to #793 in PR #824, and
#796 and #797 in PR #844. Nothing had to be brought over.

| Recheck | Command (after `npm run build:web`)             | December 23                | Now                  |
| ------- | ----------------------------------------------- | -------------------------- | -------------------- |
| #791    | `node scripts/recheck-header.mjs`               | 550 of 625                 | 625 of 625           |
| #792    | `node scripts/recheck-sources.mjs`              | 300 of 300                 | 300 of 300           |
| #793    | `node scripts/capture-library-recheck.mjs`      | 96 of 97                   | 96 of 96             |
| #796    | `node scripts/check-recheck-796.mjs`            | One failed, #813           | All pass             |
| #796    | `node scripts/capture-recheck-796.mjs`          | 105 pictures               | 110, no findings     |
| #797    | `node scripts/check-recheck-797.mjs`            | All passed                 | 11 of 11             |
| #797    | `node scripts/capture-recheck-797.mjs`          | 140 pictures               | 140, no findings     |
| #734    | `node scripts/capture-research-composition.mjs` | 60 of 60, 13 known defects | 85 of 90, none known |

The five missing whole-window pictures are the PDF source. The PDF tools in
this container refuse the sample PDF, and they do the same in the unit tests.
CI takes those pictures, and passed on main `7872a30b`.

## Why the scripts needed changes

On main as it was, four of them failed. Each failure but one was the script
describing an older app:

- The sample host did not serve `/p/<project>/research`, so every reload of an
  open project was a 404. It now uses the same code as production.
- The sample items lost their Topics on December 25, so there was none to pick.
  The scripts add one.
- A Viewer's + Add source is off (#816), an ended session is a small notice
  (#772), a reload stays in the project (#810), and a closed window gives focus
  back to the button that opened it (#914).

The other one was a fault in the app, below.

## Tickets filed on December 23

Closed, and seen fixed here: #800, #801, #802, #803, #809, #810, #811, #812,
#813, #814, #815, #816, #819 and #820. Closed, with their fixes tested by
others: #804, #805.

## Found this time

| Fault                                                                                                           | Result                                                         |
| --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Home: New project did nothing if pressed while the list was loading                                             | Fixed here; BA "797 New project pressed while Home is loading" |
| Home: New project does nothing, and says nothing, when the list failed                                          | #1061                                                          |
| Projects list at 900px and narrower: ⋯ drops to its own line                                                    | #1060 ([picture](r-734c-home-menu-760-large.png))              |
| Drawn but switched off with no ticket: Open in Desktop; Delete…; export destination; two "Later" settings cards | #1057, #1058, #1059, #1065, now in `unavailableControls`       |

## Looked at

Full-window pictures, on contact sheets, by a session that wrote none of these
screens except the one-line New project fix: every #796 and #797 state and every
whole-window area at 1280×800 and at 760 with 125% zoom; Library and Sources as
Producer and Viewer; the header, menus and dialogs at 760 with 125% zoom on Web
and Desktop. Not the 1024, 1600 and plain 760 pictures, which only the geometry
check covers.

![Home](r-734c-home-1280.png)
![Session ended](r-734c-session-ended-1280.png)
![Sources](r-734c-sources-1280.png)
![A Viewer is told why + Add source is off](r-734c-viewer-add-off-1280.png)
![Library, a clip](r-734c-library-clip-1280.png)
![Library, a quote as a Viewer](r-734c-library-viewer-quote-1280.png)
![Add an image link](r-734c-add-image-link-1280.png)
![Bulk add](r-734c-bulk-add-1280.png)
![Project settings](r-734c-settings-1280.png)
![Desktop, sync failed, Viewer, 760 with 125%](r-734c-desktop-sync-failed-760-large.png)
![Web, VERA unavailable](r-734c-web-unavailable-1280.png)

## Still not proven

- The packaged Mac app, its sign-in, its file picker, and a real export.
- The Desktop clip queue with clips in it: the stand-in bridge serves none.
- Confirm language, Retry and Cancel on a transcription, saved through the whole
  app. The buttons are tested against stand-in replies, and the server's saving
  in its own tests, but not together.
- A PDF saved from a real public URL.
- Accepting an invitation from Project access….
