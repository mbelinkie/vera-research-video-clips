# Recheck of Add a source (#796)

App tested: `cf9c446a` on `claude/796-add-source-recheck`, which is on top of
`claude/797-sign-in-home-recheck`. December 22, 2026.

Built app, synthetic data, Chromium on Linux. No paid call, real research or
request to a real site. "Desktop" is the real Desktop page in Chromium with a
stand-in for the native bridge, not the Mac app.

Every state was captured at 1280×800, 1024×768, 1600×900, 760×768 and 760×768
with 125% zoom: 21 states, 105 pictures. I looked at the full-window pictures
at all five sizes. This is the builder's own reading, not an independent review.

Repeat it with `npm run build:web`, then:

- `node scripts/capture-recheck-796.mjs`: pictures and `report.json` in `out/recheck-796`
- `node scripts/check-recheck-796.mjs`: the actions, marked **A** below. "PDF after a Why note" fails until #813 is fixed.

RC is `tests/e2e/research-catalog.spec.ts`, WS `workspace.spec.ts`, BA
`browser-auth.spec.ts`, TQ `typed-quotes.spec.ts`, PDF `pdf-workspace.spec.ts`.

| Way in and action                              | App, role         | Expected                                          | Seen                                                             | Result                    |
| ---------------------------------------------- | ----------------- | ------------------------------------------------- | ---------------------------------------------------------------- | ------------------------- |
| All tabs: Tab key, Escape, Cancel              | Web, Producer     | Focus stays inside, then returns to + Add source  | As expected on all four tabs (**A**)                             | PASS                      |
| All tabs in a window under 768px tall          | Web, Producer     | Whole window visible                              | Typed ran off the top and bottom; Save out of reach              | PASS after a fix here     |
| Link: web page, failed then retried            | Web, Producer     | Link and Why kept; both saved, there after reload | As expected (**A**)                                              | PASS                      |
| Link: web page, image, audio, PDF              | Web, Producer     | Added from this window                            | A second, old form opens below the list                          | FAIL, #815                |
| Link: image                                    | Web, Producer     | Its form is on screen                             | Opened out of sight, no focus                                    | PASS after a fix here     |
| Link: new YouTube video, failed                | Web, Producer     | Link kept, message, can retry                     | As expected (**A**)                                              | PASS                      |
| Link: new YouTube video, added                 | Web, Producer     | Opens the video                                   | BA "R715"                                                        | PASS                      |
| Link: video or web page already in the project | Web, Producer     | Opens it, adds nothing                            | As expected (**A**)                                              | PASS                      |
| Link: Why this?, 200-character limit           | Web, Producer     | Stops at 200 and says so                          | As expected                                                      | PASS                      |
| Link: Why this? with an image link             | Web, Producer     | Says notes don't go with images; link kept        | As expected                                                      | PASS                      |
| Link: Bulk add, Escape, reopen                 | Web, Producer     | Draft kept, nothing created                       | As expected (**A**); create is RC "explicit YouTube bulk review" | PASS                      |
| Link: Bulk add layout                          | Web, Producer     | Menus side by side                                | Source policy under Worker at 1024 and wider                     | FAIL, #814                |
| Link: YouTube search                           | Web, Producer     | Not judged                                        | Being rebuilt                                                    | BLOCKED on PR #786 (#776) |
| File: Open in Desktop                          | Web, Producer     | Off, says why on hover and focus                  | RC "Add dialog branches"                                         | PASS (off on purpose)     |
| File: File copy or preview, image              | Web, Producer     | Saved, there after reload                         | As expected (**A**)                                              | PASS                      |
| File: File copy or preview, audio              | Web, Producer     | Saved                                             | Form opens; saving not tried here                                | Not proven                |
| File: choose a file, Add by reference, failed  | Desktop, Producer | Off until a file is chosen; file kept on failure  | As expected (**A**)                                              | PASS                      |
| File: Add by reference, saved                  | Desktop, Producer | Opens the file's source                           | WS "desktop staged file picker"; no real file or picker          | PASS                      |
| Typed: Article, failed then retried            | Web, Producer     | Every field kept; saved once; there after reload  | As expected (**A**, TQ)                                          | PASS                      |
| Typed: Book; Page, Section, Paragraph, Other   | Web, Producer     | Each saved with its quote, there after reload     | As expected (**A**); Page shows no "p.", #806                    | PASS                      |
| Typed: Save and add another                    | Web, Producer     | Opens Type a quote on the same source             | As expected (**A**, RC "Typed Add")                              | PASS                      |
| Typed: after saving                            | Web, Producer     | Shows the quote                                   | Opens there; later opens on the citation form, #805              | FAIL, #805                |
| PDF: file                                      | Web, Producer     | Saved, page opens                                 | PDF "adds a file in Sources"                                     | PASS                      |
| PDF: file                                      | Desktop, Producer | Saved                                             | Found by #795                                                    | FAIL, #804                |
| PDF: wrong file, failed public URL             | Web, Producer     | Message; URL kept; Cancel returns focus           | As expected (**A**)                                              | PASS                      |
| PDF: public URL, saved                         | Web, Producer     | Saved                                             | Needs a real download, not allowed here                          | Not proven                |
| PDF: Continue with a Why note typed            | Web, Producer     | Goes on, or says why not                          | Nothing happens                                                  | FAIL, #813                |
| Every tab                                      | Web, Viewer       | Cannot add, and is told                           | Cannot add (**A**, RC "Sources viewer"); not told why            | FAIL, #816                |

**Since then:** #815 adds a web page, image, audio or PDF from this window; no
second form opens. The scripts now follow that, and also save an audio file. #816
turns + Add source off for a Viewer and says why.

## Fixed here

Each test failed before its fix.

- **Typed could not be saved in a short window.** At 1280×640 the window ran 44px
  past the top and bottom. It now fits. Nothing changes at 800px tall or more, or
  at 768px. RC "Add a source stays inside a short window on every tab".
  [After, 760×768 at 125%](r-796-typed-short-window-after.png)
- **An image link seemed to do nothing.** Its form opened out of sight. Focus now
  goes to it. RC "Add source scheme-less URLs … image".

## Pictures of what is still wrong

- [#814, Bulk add menus](r-796-bulk-overlap-1280.png)
- [#815, second form](r-796-second-form-1280.png)
- [#816, Viewer](r-796-viewer-1280.png)

## Not proven

- The rows marked "Not proven", the Mac app and its file picker, and other browsers.
- Editor and Researcher in this window. They share the Producer's permission to add.
- Independent review of the pictures.
- The required Check still captures only the empty Link tab. It does not run
  these captures, because its script was not to be edited here.
