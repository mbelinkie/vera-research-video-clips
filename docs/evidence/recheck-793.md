# Library list and item details: whole-screen recheck (#793)

**Since then:** #809 and #811 are fixed on `claude/809-library-header-faults`.
The rows below are as they were seen at the commit named here.

**Result:** every Library row has a recorded result. Five defects were fixed here,
each with a test that failed first. Three more have their own tickets. Both areas
stay `pending` in `composition.json`: this was looked at by the session that
wrote the fixes, so an independent reviewer still has to accept it.

- **App commit:** `87ed5163bb8c191af7e0b6a3cc37d4cbc1bacfbd`. Later commits on
  the branch change only this record, its pictures and the recheck script.
- **Data:** synthetic, on this machine only. No paid calls, real research,
  deployment or native Resolve.
- **Rerun:** `npm run build:web && node scripts/capture-library-recheck.mjs`.
  It uses each control on the real cloud API and writes all the pictures and
  `report.json` to `out/library-recheck`.
- **Looked at:** the full-window pictures of the list and all four kinds of
  detail, as Producer and as Viewer, at all five sizes; the Desktop list, export
  sheet and clip queue at all five; and each menu, editor and export state named
  below at 1280×800.

Sizes: 1280×800, 1024×768, 1600×900, 760×768, and 760×768 at 125% zoom. The
detail is docked beside the list at 1280 and 1600, and fills the frame at the rest.

"Desktop" here is the Desktop entry point in Chromium with a synthetic bridge,
not the packaged Mac app.

## Fixed here

| Defect                                                                                              | Seen at                        | Test in `research-catalog.spec.ts`                                   |
| --------------------------------------------------------------------------------------------------- | ------------------------------ | -------------------------------------------------------------------- |
| Opening an item far down the list showed nothing: its detail was at the top of the page, off screen | Web and Desktop, 1280 and 1600 | "an item opened far down the list shows its docked detail beside it" |
| Desktop: the mouse wheel did not scroll the Library, so items past the first few were out of reach  | Desktop, 1024 and wider        | "the wheel scrolls the desktop Library to its last item"             |
| The ⋯ menu stayed open after a press or Tab elsewhere                                               | Web, 1280                      | "the Library item menu closes on a press or a Tab outside it"        |
| A Viewer could not read why ⋯ or Edit is off: the reason ran past the window's edge                 | Web, 1280                      | "a viewer can show hidden items but not hide or unhide them"         |
| Play could cover the detail's header buttons while scrolling. The first fix exposed this            | Web, 1280                      | "an item opened far down the list…"                                  |

| Before                                                                          | After                                                               |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| ![The still is chosen, but no detail is on screen](r-793-still-1280-before.png) | ![The still's detail is beside its row](r-793-still-1280-after.png) |

## Filed

| Ticket | Defect                                                                                |
| ------ | ------------------------------------------------------------------------------------- |
| #809   | On page 1 of a 74-item Library the last item says "30 of 30" and Next is off          |
| #810   | Reloading the browser in a project goes back to Projects                              |
| #811   | Desktop at 760px with 125% zoom: the header is 19 px too wide and the gear is cut off |

## Results

All rows are hosted Web at 1280×800 as Producer unless the row says otherwise.
"Reloaded" means the page was reloaded and the change was seen again.

| Row                                               | What was done and seen                                                                                                                                         | Result                                                |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| List, all sizes, Producer and Viewer              | 13 items, nothing cut off or overlapping                                                                                                                       | PASS                                                  |
| All, New, Mine                                    | Mine showed your 5. New showed only an Editor's item added since the last visit, tagged NEW                                                                    | PASS                                                  |
| Kind                                              | Each option showed only its kind (6, 5, 1, 1); its chip cleared it and focus went to Search                                                                    | PASS                                                  |
| Sort                                              | All three orders changed the first row correctly                                                                                                               | PASS                                                  |
| Search                                            | Matches, no match, and its chip                                                                                                                                | PASS                                                  |
| Topic; Export status; Logger                      | Every option. Whether the row stays is the Producer's decision                                                                                                 | PASS                                                  |
| Chips together, Show all                          | Four filters gave 1 item; Show all restored 13                                                                                                                 | PASS                                                  |
| Paging                                            | 74 items in pages of 30, 30 and 14, none repeated                                                                                                              | PASS                                                  |
| Previous and Next in the detail                   | Work within a page, by mouse and by arrows, Home and End                                                                                                       | FAIL #809 across pages                                |
| Clip, quote, still and audio detail               | Opened at all sizes in both roles; its own controls were on screen                                                                                             | PASS                                                  |
| Close, Back to Library                            | Focus returned to the item's row                                                                                                                               | PASS                                                  |
| Clip: Play and Pause                              | Focus moved to Pause and back. The player is a stand-in; the stop at Out is proven by "opens each kind's detail by mouse and keyboard"                         | PASS                                                  |
| Audio: Play selection                             | Off: the saved range is outside the 15-second shared preview, and the screen says to relink the original                                                       | PASS                                                  |
| Open source                                       | All four kinds opened a source view                                                                                                                            | PASS                                                  |
| Copy with citation                                | All four kinds; the clipboard was read back                                                                                                                    | PASS                                                  |
| Quoted person: Edit, Add                          | Saved and reloaded                                                                                                                                             | PASS                                                  |
| Clip notes and Topics                             | Cancel kept nothing. Saved, reloaded, then found by the new Topic                                                                                              | PASS                                                  |
| ⋯ menu                                            | By keyboard on all four kinds: arrows, and Escape returned focus to ⋯                                                                                          | PASS                                                  |
| Hide, Undo, Show hidden, Unhide                   | Each saved and reloaded; Undo took focus                                                                                                                       | PASS                                                  |
| Delete…                                           | Quote: cancel kept it; confirm removed it, reloaded. Clip, still and audio: off, with a reason                                                                 | PASS                                                  |
| Export, Web: preset, rights, Start, Cancel        | A clip logged in the app was exported to "Waiting for VERA Desktop", reloaded, canceled, reloaded                                                              | PASS                                                  |
| Export, Web: exporting, done, failed, Try again   | Proven only against stubbed replies, by "#566 web Library export"                                                                                              | PASS, stubbed                                         |
| Export, Web: Open in Desktop                      | Off, with a reason                                                                                                                                             | Off by design                                         |
| Export, Desktop: sheet, preset, Cancel, all sizes | Destination is off, with a reason. Cancel closed it                                                                                                            | PASS                                                  |
| Export, Desktop: Start and its states             | Proven only against a stubbed bridge, by `export-preflight.spec.ts`. That sheet's Cancel closes it; there is no button to stop or retry an export already sent | PASS, stubbed                                         |
| Desktop list                                      | Scrolls and opens items at all sizes                                                                                                                           | PASS, except FAIL #811 at 760 with 125%               |
| Desktop clip queue                                | Drawn at all sizes, but empty: the synthetic bridge serves it no clips. Choosing, preflight and submit are in `export-preflight.spec.ts`                       | BLOCKED on a bridge that serves clips to the full app |
| Viewer: every write control                       | ⋯, quoted person, notes and Topics, and export are all unavailable; the server answered 403 to hide, edit and delete                                           | PASS                                                  |

![Audio detail](r-793-audio-1280.png)
![A Viewer sees why Edit is off](r-793-viewer-quote-1280.png)
![Export waiting, on the web](r-793-web-export-1280.png)
![Export sheet, on Desktop](r-793-desktop-export-1280.png)

## Seen and left to its owner

- **#769 (polish):** after an export starts, a second line can still say "Export
  status: not requested" for up to 4 seconds. The Desktop sheet shows the
  status twice. Escape does not close the preset choices. Edit quoted person,
  Edit notes and Topics and the audio player still have the older look. A
  detail shows an empty source card for a moment while it loads.
- **#733:** the Text size row.
- **#267:** the old transcript and player panel under the Library on the web,
  and the old Clip Library under it on Desktop.
- **#794 and #795 (to check):** on Desktop at 1280×800 the wheel does not scroll
  an open video or web page source as a whole. Whether that hides anything was
  not checked.

## Not proven

- The packaged Mac app, and a real local file, download or render.
- Real YouTube playback, or audio from an original file.
- The Researcher and Editor screens. An Editor was used only to add items.
- Control behavior at sizes other than 1280×800, beyond opening, closing and
  the Desktop checks above.
- Independent visual acceptance.
