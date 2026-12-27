# Whole-screen recheck: sources that are not a video (#795)

## December 27 recheck

App commit `0b811c2779d0d5e5c897c1d85beb7db487ed6c40`. The synthetic catalog ran
on Web and in the Desktop renderer with its test bridge. The window matrix
and the updated walkthroughs used headless Chromium 151.0.7922.34. The
builder reviewed the full-window captures.

The image, typed book, typed article and failed page were opened at 1280×800,
1024×768, 1600×900, 760×768 and 760×768 at 125% in each renderer and role.
The image preview appeared above the collapsed citation. At 760×768 the
saved-stills list stacks above the picture, and the rest of the picture is
reachable by scrolling. The typed sources showed the first saved quote and,
for writers, **Type a quote** ahead of Citation. The failed-page message and
writer actions fit. The Viewer could read the source and had no enabled
writing controls. These checks passed at all five sizes.

**Viewer wording, FAIL.** The Viewer still sees the failed-page suggestion to add a typed quote or send
the page from the browser. Only **Open original** is offered. The read-only
wording is part of the [#267](https://github.com/mbelinkie/vera-research-video-clips/issues/267)
control handoff.

| Renderer | Producer                            | Editor                            | Researcher                            | Viewer                            |
| -------- | ----------------------------------- | --------------------------------- | ------------------------------------- | --------------------------------- |
| Web      | [Windows](795/web-producer.jpg)     | [Windows](795/web-editor.jpg)     | [Windows](795/web-researcher.jpg)     | [Windows](795/web-viewer.jpg)     |
| Desktop  | [Windows](795/desktop-producer.jpg) | [Windows](795/desktop-editor.jpg) | [Windows](795/desktop-researcher.jpg) | [Windows](795/desktop-viewer.jpg) |

The Editor and Researcher walkthroughs exercised both renderers. The typed
and failed-page saves ran at 1280×800. The crop saves ran at all five sizes.

| Row                                        | Action and expectation                                                                                                                     | Observed                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #805 image and typed citation              | Open each source on its picture or quotes, edit Citation, reload                                                                           | PASS. The reopened original still showed exactly **City survey** in its Credit metadata. The citation separately showed **City Survey Office**. The book publisher and article publication were also retained.                                                                                                                                                                |
| #806 typed Page, Section, Paragraph, Other | Save one quote at each location, add the quoted person to the Page quote, reload, open it from Library, and copy with citation             | PASS. The reopened quote cards showed **p. 12**, **Section: 13**, **Paragraph: 14** and **Other: 15** on their respective quotes. Library and the copied citation also showed **p. 12**. The screen kept focus behavior for Escape on an empty Type a quote dialog. [Reopened book](795/reopened-typed-book-locations.jpg), [Library book and article](795/typed-library.jpg) |
| Failed page                                | Save Why this?, close it with Escape, type a quote instead, reload and find it in Library                                                  | PASS. Focus returned to Why this? and both the reason and the quote persisted. [Saved quote](795/failed-library.jpg)                                                                                                                                                                                                                                                          |
| Image crop with coordinates                | Tab to Crop this still, open it, use Left/Top/Width/Height, then tab to Save and press Enter. Reload and open the saved crop from Library  | PASS. The 600×400 result matched the selected center of the original pixel for pixel. Its manifest retained the exact coordinates and Open source selected the saved crop. [Saved crop](795/crop-library.jpg)                                                                                                                                                                 |
| Image crop with visual handles             | Tab from the opener to the crop controls and press inward keys on both axes of each corner and check that the opposite edges stay anchored | FAIL. At all five sizes, Tab skipped the four handles and focused Left (x). No corner could be resized with the keyboard. [Desktop Researcher at 125%](795/crop-handles-desktop-researcher-125.jpg). Owner [#267](https://github.com/mbelinkie/vera-research-video-clips/issues/267) covers keyboard access on this screen.                                                   |

```sh
npm run build:web
node --test scripts/capture-crop-edges.test.mjs
node --import tsx scripts/capture-other-sources.mjs --remainder look/
for lane in web-editor web-researcher desktop-editor desktop-researcher; do
  node --import tsx scripts/capture-other-sources.mjs --remainder "save/$lane"
done
```

The keyboard coordinate save and Library reopen passed at each size. Library
shows the source dimensions in its citation. The pixel check measures the
decoded crop itself.

| Renderer and role  | 1280×800 | 1024×768 | 1600×900 | 760×768 | 760×768 at 125% | Library windows                                     |
| ------------------ | -------- | -------- | -------- | ------- | --------------- | --------------------------------------------------- |
| Web Editor         | PASS     | PASS     | PASS     | PASS    | PASS            | [Pictures](795/crop-library-web-editor.jpg)         |
| Web Researcher     | PASS     | PASS     | PASS     | PASS    | PASS            | [Pictures](795/crop-library-web-researcher.jpg)     |
| Desktop Editor     | PASS     | PASS     | PASS     | PASS    | PASS            | [Pictures](795/crop-library-desktop-editor.jpg)     |
| Desktop Researcher | PASS     | PASS     | PASS     | PASS    | PASS            | [Pictures](795/crop-library-desktop-researcher.jpg) |

At narrow sizes the selected Library row stays in the DOM behind the item
detail. The walkthrough reads that row's ID for the crop manifest. At
760×768 and 125% zoom, the Desktop Researcher reached the saved crop before
the earlier row lookup timed out.

Each run writes its individual windows and replaces the report in
`out/other-sources`. The save commands exit 1 for the known #267 handle failures.
The coordinate-based crop runs still report their own results. The prior crop
Escape reproduction remains with #267. PDF, audio and saved web page rechecks are deferred to the work in
#1068, #1075 and #1085. Native Electron, the packaged app and independent
visual acceptance remain open.

## Original recheck

- **App commit:** `a2dc50dd143f4a6a1d732bfe2004c7481fd8c871`. Later commits on this branch add only pictures and documents.
- **Date:** December 22, 2026. Synthetic data on this machine only.
- **Web** is the built hosted app, signed in through the fake identity provider, with the real cloud API and an in-memory catalog.
- **Desktop** is the real Desktop page (`desktop-main.tsx`) in Chromium. A stand-in replaces Electron and follows the main process's rule for which answers come back as bytes. It has no local agent. **Real Electron was not run.**
- **Roles:** Producer (the project owner) and Viewer. Editor and Researcher were not used.
- **Who looked:** the builder looked at the full-window pictures. That is not the independent review.

To repeat it:

```sh
npm run build:web
node --import tsx scripts/capture-other-sources.mjs            # everything
node --import tsx scripts/capture-other-sources.mjs save/web   # one part
node scripts/capture-research-composition.mjs                  # the CI check
```

## How each screen looks

Web Producer at 1280×800, 1024×768, 1600×900, 760×768 and 760×768 at 125% zoom. Web Viewer, Desktop Producer and Desktop Viewer at 1280×800 and 760×768. The page was never wider than the window.

| Screen                                                                         | Result                                         | What was seen                                                                                                         |
| ------------------------------------------------------------------------------ | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Web page, Text                                                                 | FAIL at 760×768 with 125% zoom, PASS otherwise | The next match button and a keyword are [under the side rail](r-795-web-page-760-large.png). #807                     |
| Web page that could not be read                                                | PASS                                           | Message, three buttons and Why this? fit. A Viewer gets the message without the buttons                               |
| Page picture (Producer and Viewer at 1280×800; the CI check at all five sizes) | FAIL                                           | The hint tells a Producer to use tools that are off. #267                                                             |
| Audio                                                                          | PASS                                           | Waveform, player and form in order. The panel stops at 960px; look only, #771                                         |
| PDF                                                                            | PASS                                           | Page readable at every size. Uneven page and zoom controls; look only, #771                                           |
| Image                                                                          | FAIL                                           | [Opens on citation fields](r-795-image-opens-on-citation.png); the picture is below the window. #805                  |
| Typed book                                                                     | FAIL                                           | [Opens on citation fields](r-795-typed-opens-on-citation.png); Type a quote and the quotes are below the window. #805 |

On hosted Web the old "Load a video" panel still follows every one of these screens. #267 owns it.

## What each control does

At 1280×800, as Producer, on Web and Desktop. "Saved" means saved, page reloaded, and seen again.

| Control                                              | What was done                                                           | What happened                                                                                                   | Web             | Desktop                 |
| ---------------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | --------------- | ----------------------- |
| Web page: search                                     | Typed "council", then Escape                                            | Matches marked; Escape cleared it                                                                               | PASS            | PASS                    |
| Web page: select and log a quote                     | Shift+arrows, Escape, again, added a speaker, Log quote                 | Saved; opened from Library with the speaker. [The form has unstyled buttons](r-795-web-page-log-form.png), #771 | PASS            | PASS                    |
| Web page: Details & citation                         | Changed Publisher                                                       | Saved                                                                                                           | PASS            | PASS                    |
| Web page: Comments                                   | Posted a reply, closed with Escape                                      | Saved; focus returned to Comments                                                                               | PASS            | PASS                    |
| Web page: New quote                                  | Browser tests only                                                      | Not repeated here                                                                                               | PASS (test)     | Not run                 |
| Web page: Show images                                | Clicked                                                                 | Stays off, "Coming later"                                                                                       | Deferred, #267  | Deferred, #267          |
| Unreadable page: Why this?                           | Added a reason, Escape                                                  | Saved. Escape did not close it after saving; **fixed here**                                                     | PASS            | PASS                    |
| Unreadable page: Type a quote instead                | Typed and saved                                                         | Saved; opened from Library                                                                                      | PASS            | PASS                    |
| Unreadable page: Try reading it again, Open original | Hovered the first; browser test for both                                | Off, with a reason                                                                                              | Deferred, #267  | Deferred, #267          |
| Page: picture                                        | Opened                                                                  | [Did not show on Desktop](r-795-desktop-page-before.png); **[fixed here](r-795-desktop-page-after.png)**        | PASS            | PASS                    |
| Page: Fit, 100%                                      | Switched both ways                                                      | Changed size                                                                                                    | PASS            | PASS                    |
| Page: Spotlight preview                              | Chose a group, turned on, Escape                                        | Dimmed the rest; Escape ended it                                                                                | PASS            | PASS                    |
| Page: rename and remove a group                      | Renamed one, removed the other                                          | Saved                                                                                                           | PASS            | PASS                    |
| Page: Move to… New group, Remove region              | Moved a box, removed a text region                                      | Saved                                                                                                           | PASS            | PASS                    |
| Page: Select words, Draw box, region Edit            | Hovered and read the code                                               | Do nothing                                                                                                      | FAIL, #267      | FAIL, #267              |
| Page: Add Page to Library, open from Library         | Read the reason; found the Page in Library and opened it on its picture | Off as "already in the Library", and Library lists it with its revision and groups since #808                   | PASS since #808 | PASS since #808         |
| Page: review of a new capture                        | `scripts/verify-page-review-hosted.mjs`                                 | Passed at 1280×800 and 1024×768                                                                                 | PASS            | Not run                 |
| Audio: play, In and Out, role, Topics, Save          | Played from 0:02 and saved 0:02 to 0:05.5 as Speech                     | Saved; [opened from Library](r-795-audio-saved.png)                                                             | PASS            | PASS                    |
| PDF: page and zoom                                   | Next, Previous, 75%, 100%, 150%, 200%                                   | Text stayed readable                                                                                            | PASS            | PASS with a simple file |
| PDF: Log selected text                               | Selected a line, added a note, saved                                    | Web: saved, opened from Library. Desktop: [refused](r-795-desktop-pdf-refused.png)                              | PASS            | FAIL, #804              |
| PDF: add a file                                      | Chose a file                                                            | Desktop: "The PDF could not be added."                                                                          | PASS (test)     | FAIL, #804              |
| Image: Edit metadata, Crop                           | Added a credit, saved a half-size crop                                  | Both saved; still opened from Library                                                                           | PASS            | PASS                    |
| Typed: Type a quote                                  | Saved one each with Page, Section, Paragraph and Other                  | Saved. A page reads ["12", not "p. 12"](r-795-typed-saved.png)                                                  | FAIL, #806      | FAIL, #806              |
| Typed: Type a quote, keyboard                        | Escape on an empty panel                                                | Did nothing; **fixed here**. Focus returns to the button. Typed words are kept                                  | PASS            | PASS                    |
| Typed: quoted person, View in Library                | Added a name, opened Library                                            | Saved; opened on that quote                                                                                     | PASS            | PASS                    |
| Viewer, every screen                                 | Looked for enabled save, log, crop and edit buttons                     | None                                                                                                            | PASS            | PASS                    |

Typed articles use the same screen as typed books; only a book was opened.

## Keyboard crop recheck

On December 26, 2026, tested app commit
`02f94c44a517282d25e89b1f1dcbcb943fd434ce` at 1280×800 in headless Chromium
159.0.8154.112. The synthetic host supplied the generated 1200×800 Fairmount
thermal map for both Web and the Desktop renderer with its test bridge.

| Role and check                                                                                                                                                                                                | Expected                                                           | Observed                                                                                                                                                                                        | Web                                                                                                                              | Desktop renderer                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Producer tabs to **Crop this still**, presses Enter, types Left and Top `0.25` and Width and Height `0.5`, and tabs to **Save cropped still** and presses Enter. Reloads and opens the new crop from Library. | Library opens the saved crop and the source shows that same still. | The reopened 600×400 Library image matched the original still's center region pixel for pixel. Its manifest contained the four entered coordinates. **Open source** selected the cropped still. | PASS ([Library](r-795-keyboard-crop-web-library.png))                                                                            | PASS ([Library](r-795-keyboard-crop-desktop-library.png))                                      |
| Producer reopens Crop with Enter, tabs to Width, presses Down Arrow to reach `0.99`, then presses Escape.                                                                                                     | The editor closes and focus returns to **Crop this still**.        | The editor stayed open with focus on Width in both runs.                                                                                                                                        | FAIL ([after Escape](r-795-keyboard-crop-escape.png)), [#267](https://github.com/mbelinkie/vera-research-video-clips/issues/267) | FAIL (same capture), [#267](https://github.com/mbelinkie/vera-research-video-clips/issues/267) |
| Viewer reopens the crop from Library after reload.                                                                                                                                                            | Viewer can see the crop and cannot save a crop.                    | The crop decoded. **Crop this still** was disabled and **Save cropped still** was absent.                                                                                                       | PASS ([source from Library](r-795-keyboard-crop-web-viewer.png))                                                                 | PASS ([source from Library](r-795-keyboard-crop-desktop-viewer.png))                           |

The Escape and focus reproduction belongs to the keyboard pass in #267. The
builder reviewed the full-window captures. The Web and Desktop Escape
captures were byte-identical and matched the linked capture.

```sh
npm run build:web
node --import tsx scripts/capture-other-sources.mjs producer/image
```

The strengthened checks at `31961943` also passed the save, reload, Library
pixel comparison and Viewer checks in both renderers. The script exited 1
because the crop editor stayed visible and focus stayed in it after Escape.
Each invocation writes its screenshots and replaces `out/other-sources/report.json`.

Two focused Web runs verified the assertions. Saving the top-left 600×400
instead of the center failed the Library pixel comparison. Renaming the Save
button and moving focus to the opener while leaving the editor visible still
failed the Escape check.

## Fixed here

Each test failed before its fix.

| Fix                                                      | Test                                                                                     |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Desktop shows saved Page pictures and recapture pictures | `packages/contracts/src/index.test.ts`, "lets Desktop read saved Page pictures as bytes" |
| The Page picture's time is 3:35 pm, not 15:35            | `page-workspace-values.test.ts`, `page-workspace-data.test.ts`                           |
| Escape closes an untouched Type a quote panel            | `research-catalog.spec.ts`, "Offline source Type a quote creates"                        |
| Escape closes Why this? after it is saved                | `research-catalog.spec.ts`, "Escape closes Why this? after saving it"                    |

## Coverage

`composition.json` now has `source-article`, `source-failed` and `source-audio`, all pending under #795. Image, typed and PDF have pictures from `scripts/capture-other-sources.mjs`, but no area; #805 owns adding them.

The check passed 75 of 75 pictures, including the one with the hidden button. #792 owns teaching it to see covered controls.

## Not proven

- Real Electron, the local agent, and files opened from this computer.
- A large or font-heavy PDF, and a PDF from a public URL.
- Editor and Researcher roles.
- Keyboard-only use of the audio form, the crop handles and the PDF text.
- Independent review of the pictures.
