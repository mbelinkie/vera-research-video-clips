# Saved pages with a picture and a PDF, mockup r1

**Not approved yet.** Made for [#870](https://github.com/mbelinkie/vera-research-video-clips/issues/870). No app code was changed.

Open [saved-pages-r1.html](saved-pages-r1.html) in a browser. It works offline. The pale bar at the top isn’t part of VERA: it steps through the 39 screens and changes the size. Every page, person and quote is made up.

## The idea

- The Chrome picture is always kept and always usable. The PDF is a second copy that adds selectable words.
- One pair of buttons switches between them. The PDF button also says how the PDF is doing, so nothing pops up.
- VERA tries by itself first. Only if that fails does it ask a person, in one quiet place.

## Choices for the Producer

Each was a choice between two reasonable designs. The mockup shows the first.

| #   | Question                                      | Shown                                                                                              | The other way                                                                              |
| --- | --------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 1   | What opens first when both are ready?         | The Chrome picture, because it’s what the person saw.                                              | The PDF, because its words can be selected.                                                |
| 2   | What does **Select words** do on the picture? | It opens the PDF at about the same place.                                                          | It’s off, with a reason.                                                                   |
| 3   | The quote appears twice. Who decides?         | A person picks one in the PDF.                                                                     | Leave the quote on the picture only, or ask for help.                                      |
| 4   | Where do requests for help collect?           | A **Help wanted** button in Sources that filters the list. It isn’t there when nothing needs help. | A tab of its own beside Library, or something in the header.                               |
| 5   | How does the helper save the page?            | The VERA button in Chrome opens its usual menu, with one new button on top. That is two clicks.    | The VERA button saves at once. That is one click, but nobody sees what will be sent first. |
| 6   | Next page from a site that needed help        | The offer is in the save window, not ticked.                                                       | Ticked already, or not offered.                                                            |
| 7   | Where does a PDF you add yourself go?         | On the same saved page, marked “added by you”.                                                     | A separate source, as **+ Add source** does today.                                         |
| 8   | Highlights on both copies                     | One list of groups. Each region says “on the picture” or “on the PDF”.                             | Two lists.                                                                                 |

## What each control does

| Control                                 | What it does                                                                                                                                                   |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Page**                                | Today’s **Page picture** view, renamed because it now holds both. Pages without a PDF keep the old name.                                                       |
| **Chrome picture**, **PDF**             | Switch copies and stay at about the same place. The PDF button can always be opened, even with no PDF yet, to see why.                                         |
| **Fit**, **100%**                       | As today. Off when there is nothing to show.                                                                                                                   |
| **Select words**                        | In a matching PDF: drag, or use the arrow keys, with Shift to extend. Off when no PDF matches. Pointing at it says “Selecting words needs a PDF that matches.” |
| **Draw box**                            | Works on the picture always, and on a PDF that matches. Otherwise it says “Draw boxes on the Chrome picture.”                                                  |
| **Spotlight preview**                   | As today, for the chosen group on the copy being shown. Off until a group is chosen: “Choose a group first.”                                                   |
| **Add to …**, **Cancel**                | Finish or drop the new region. `Esc` also cancels. After adding: “Region added.” with **Undo**.                                                                |
| A region in the list                    | Shows it, switching to the copy it’s on.                                                                                                                       |
| **Remove**                              | Removes the region: “Region removed.” with **Undo**. Today VERA asks first, but Undo fits the design rules better.                                             |
| **Show Chrome picture**                 | Goes back to the picture.                                                                                                                                      |
| **Use this one**, **Show**, **Neither** | Put the quote there, scroll to it, or leave the quote on the picture.                                                                                          |
| **Try again**                           | Makes the PDF again. Only offered when the page was too slow.                                                                                                  |
| **Open page**                           | Opens the address in the person’s own Chrome.                                                                                                                  |
| **Add PDF…**                            | Opens a small window to choose a file saved from Chrome.                                                                                                       |
| **Dismiss**                             | Producers only. Removes the request: “Request dismissed.” with **Undo**, for 6 seconds.                                                                        |
| **Ask for help**                        | Brings a dismissed request back.                                                                                                                               |
| **Open original**                       | Opens the live page.                                                                                                                                           |
| **Help wanted**                         | In Sources, shows only pages that need help. Press again for all sources.                                                                                      |
| **Save this page for VERA**             | In Chrome, sends the page as the helper sees it.                                                                                                               |

Everything else works as it does today, so it isn’t drawn. The bar says so when you press it.

## Every screen and its words

Small line under the buttons, wherever the page is shown:

- Picture, PDF ready: “Select words opens the PDF. Draw box works on both.”
- Picture, no matching PDF: “Selecting words needs a PDF that matches. Draw box works now.”
- PDF ready: “Drag across words, or use the arrow keys and Shift.”
- No matching PDF: “Highlights go on the Chrome picture for now.”
- While drawing: “Drag a box on the picture.” or “Drag a box on the PDF.”
- Spotlight: “Spotlight preview: what the video will show. Press Escape to go back.”
- Viewer: “Viewing only.” With groups: “Viewing only. Choose a group to see its outlines on the page.”

Beside the title: “Chrome picture · saved 24 Dec 2026, 1:58 pm UTC” or “PDF · made 24 Dec 2026, 2:03 pm UTC”.

The right side shows **Saved quote** with the quote. **Add a region** says “Select words in the PDF, or draw a box on either one. Then choose a group.”, or “Draw a box on the Chrome picture, then choose a group.” when no PDF matches. An empty list says “No highlight groups. This page stays in the Library.”

### Saving a page

| Screen                                                        | PDF button       | Words                                                                                                                          |
| ------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| [Saved from Chrome](pictures/saved-1280.webp)                 |                  | “Saved to Urban Heat Research. VERA is making a PDF of the page.”                                                              |
| [Being made, picture open](pictures/making-picture-1280.webp) | PDF · being made | The picture works as usual.                                                                                                    |
| [Being made](pictures/making-1280.webp)                       | PDF · being made | **Making the PDF.** “The Chrome picture is ready to use now. The PDF appears here when it’s done.”                             |
| [Waiting its turn](pictures/in-line-1280.webp)                | PDF · waiting    | **Waiting to make the PDF.** “VERA makes one PDF at a time, and this page is in line. The Chrome picture is ready to use now.” |

### Picture and PDF

| Screen                                                   | PDF button | Words                                                                                                                                           |
| -------------------------------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| [Done, picture](pictures/picture-1280.webp)              | PDF        | Under the quote: “Marked in the PDF”                                                                                                            |
| [Done, PDF](pictures/pdf-1280.webp)                      | PDF        | The quote is marked in yellow, as in PDF sources today.                                                                                         |
| [Selecting words](pictures/words-1280.webp)              | PDF        | **New text region**, “10 words · 2 lines”, **Add to**, “New group” and the groups, “Esc cancels”. A box says **New drawn box** and its size.    |
| [Long page, cut at the end](pictures/long-1280.webp)     | PDF        | Beside the title: “PDF · top of the page only · made …”. At the cut: “The PDF stops here. This page is longer than VERA can save.”              |
| [Long page, quote far down](pictures/long-gap-1280.webp) | PDF        | Beside the title: “PDF · parts of a long page · made …”. In the gap: “Part of the page is left out here. The PDF continues at the saved quote.” |
| [Saved before PDFs](pictures/older-1280.webp)            | none       | “This page has no PDF, so words can’t be selected. Draw box works.” Under **Add a region**: “Draw a box on the picture, then choose a group.”   |

### The PDF doesn’t match

| Screen                                          | PDF button             | Words                                                                                                                                                                                                                           |
| ----------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Page has changed](pictures/changed-1280.webp)  | PDF · page has changed | **The page has changed since it was saved.** “This PDF shows the newer version. The Chrome picture shows what was there before.” Under the quote: “Not in the PDF”                                                              |
| [Quote not found](pictures/not-found-1280.webp) | PDF · quote not found  | **The quote isn’t in this PDF.** “Part of the page is missing. Someone can open the page in their own Chrome and save it with the VERA button there.” Under the quote: “Not found in the PDF”. This is also a request for help. |
| [Quote found twice](pictures/twice-1280.webp)   | PDF · choose the quote | **Which one was saved?** Each place shows the words around it and a number that matches the PDF. On the picture side, under the quote: “Found 2 times in the PDF”                                                               |

### The PDF couldn’t be made

All say **The PDF couldn’t be made**, a reason, then “The Chrome picture is saved and ready to use.” The button says “PDF · couldn’t be made”.

| Screen                                      | Reason                                                            | Offers              |
| ------------------------------------------- | ----------------------------------------------------------------- | ------------------- |
| [Too slow](pictures/too-slow-1280.webp)     | “The page took too long to load.”                                 | Try again, Add PDF… |
| [Too big](pictures/too-big-1280.webp)       | “The page is too big.”                                            | Add PDF…            |
| [Not public](pictures/not-public-1280.webp) | “VERA can only open public pages, and this address isn’t public.” | Add PDF…            |

[This computer can’t make PDFs](pictures/cannot-make-1280.webp) isn’t a failure. The button says “PDF · waiting”. “The page waits until VERA runs on a computer that can. The Chrome picture is ready to use now.” It offers **Add PDF…** and doesn’t ask anyone for help.

### Asking for help

| Screen                                                                                        | Words                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [The request](pictures/help-1280.webp)                                                        | Button: “PDF · help wanted”. **This site turned VERA away.** “Someone who can read this page can open it in their own Chrome and save it with the VERA button there. VERA does the rest.” **Needed for this quote**, the quote, then “The Chrome picture works meanwhile.”    |
| [Sign-in page](pictures/help-sign-in-1280.webp)                                               | The same, headed **VERA only saw a sign-in or subscribe page.**                                                                                                                                                                                                               |
| [Picture meanwhile](pictures/help-picture-1280.webp)                                          | Only the PDF button mentions help.                                                                                                                                                                                                                                            |
| [Seen by a Viewer](pictures/help-viewer-1280.webp)                                            | “Someone who can add sources needs to open this page in their own Chrome. The Chrome picture works meanwhile.” No buttons.                                                                                                                                                    |
| [Sources](pictures/sources-1280.webp)                                                         | “Help wanted 2”, for anyone who can add sources.                                                                                                                                                                                                                              |
| [The list](pictures/help-list-1280.webp), [as an Editor](pictures/help-list-editor-1280.webp) | “Open a page in your own Chrome, then save it with the VERA button there. The saved pictures work meanwhile.” Each row: “The site turned VERA away.” or “The quote wasn’t found in the PDF.”, then “Needed for this quote:” and the quote. An Editor doesn’t see **Dismiss**. |
| [Dismissed](pictures/dismissed-1280.webp)                                                     | “Request dismissed.” **Undo**                                                                                                                                                                                                                                                 |
| [List empty](pictures/help-list-empty-1280.webp)                                              | **No pages need help.** **Show all sources**                                                                                                                                                                                                                                  |
| [Page after dismissing](pictures/no-pdf-1280.webp)                                            | Button: “No PDF”. **No PDF for this page.** “The Chrome picture is saved and ready to use.” **Ask for help**, **Add PDF…**                                                                                                                                                    |

### Helping, in Chrome

| Screen                                                  | Words                                                                                                                                                                             |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [The VERA button](pictures/chrome-1280.webp)            | **VERA needs this page.** “For this quote in Urban Heat Research:”, the quote, **Save this page for VERA**, “VERA gets the page as you see it now, not your password or cookies.” |
| [Saving](pictures/chrome-saving-1280.webp)              | “Saving this page…” “Keep this page open until it’s saved.”                                                                                                                       |
| [Saved](pictures/chrome-saved-1280.webp)                | “Saved. VERA is making the PDF. You can close this page.”                                                                                                                         |
| [Not signed in](pictures/chrome-sign-in-1280.webp)      | “This looks like a sign-in page. Sign in and open the article, then save it.”                                                                                                     |
| [Saving failed](pictures/chrome-failed-1280.webp)       | “The page couldn’t be saved. The Chrome picture in VERA is safe.” **Try again**                                                                                                   |
| [Making the PDF](pictures/help-making-1280.webp)        | “Jun Park opened the page in Chrome. The PDF appears here when it’s done.” The request is already gone.                                                                           |
| [Done](pictures/helped-1280.webp)                       | Beside the title: “PDF · from Jun Park’s Chrome, 24 Dec 2026, 4:05 pm UTC”                                                                                                        |
| [Help didn’t work](pictures/help-failed-1280.webp)      | “Jun Park opened the page in Chrome, but the quote couldn’t be found in it. The Chrome picture is saved and ready to use.” Nobody is asked again.                                 |
| [Next page from the site](pictures/next-time-1280.webp) | “VERA needed help with the last page from this site.” ☐ “Also save the page as I see it, so VERA can make the PDF”                                                                |

### Adding a PDF yourself

| Screen                                          | Words                                                                                                                                                                                               |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Add PDF](pictures/add-pdf-1280.webp)           | **Add a PDF of this page.** “Open the page in Chrome, signed in if it needs it.” “Choose Print, then Save as PDF.” “Choose that file here.” “Choose a PDF up to 20 MB to save.” **Add PDF** is off. |
| [File chosen](pictures/add-pdf-ready-1280.webp) | “Ready to save.” **Add PDF** is on.                                                                                                                                                                 |
| [Added](pictures/added-1280.webp)               | Beside the title: “PDF · added by you, 24 Dec 2026, 4:20 pm UTC”. The request goes away.                                                                                                            |

Every screen also has a 1024 × 768 picture: change `1280` to `1024` in its name.

## Rules behind the screens

- One request for each page, however many quotes it has.
- VERA asks for help when the site turned it away, showed a sign-in or subscribe page, or the quote wasn’t found. Not when a page is slow, too big or not public, when it has changed, or when this computer can’t make PDFs.
- The quote is marked only when there is exactly one match, or a person chose.
- The PDF never replaces the picture.

## Not settled here

- **What a helper’s page may contain.** It can include the account name or hidden text. #899 decides what is removed, who can see it and how long it’s kept. “Not your password or cookies” must be true before it ships.
- **How the extension knows a page is wanted,** and which Chrome permission it needs (#899).
- **Quote found twice.** The person needs the PDF to choose from. Today’s capture check refuses a PDF whose quote matches more than once, so building this means keeping it.
- **An added PDF where the quote isn’t found.** It would use the “Quote not found” words, without asking for help.
- Missing pictures and other small losses in a PDF have no wording yet.

## Where the look comes from

The running app at `fb568b6`, on its sample project: Page picture, Sources, Add a source and PDF sources, which follow the approved r14 and Pages Spotlight r5 designs. Colors, sizes and buttons are copied from there. The extension has no approved design, so its current look is kept.

Changed on purpose, following [the design rules](https://github.com/mbelinkie/vera-script-to-timeline/blob/main/docs/design-rules.md):

- The top row (Text, Page, …) uses 13 px. Today it’s larger, from the browser’s default.
- “Send to VERA Research” is “Send to VERA”, and “Open source in Research” is “Open source in VERA”.
- “revision 5” and “Saved catalog revision.” are left out.
- “Picture confirmed” is “saved”, and “20 MiB” is “20 MB”.

New parts: the picture and PDF buttons, the **Saved quote** block, the **Help wanted** button, the numbered markers, and the notes where a PDF is cut.

Simplified: the real height limit is much taller than the short page drawn here. Adding a PDF always ends on the council article. **Open page** on the other articles only shows a note in the bar. The save window leaves out a few fields.

## Checked

In Chromium at 1280 × 800 and 1024 × 768: all 78 pictures were made and looked at. At 1280, every button on every screen was pressed, and 14 jobs were tried, such as selecting words by mouse and keyboard, drawing a box, choosing a quote, and helping from start to finish. No errors, and no network requests. Not checked with a screen reader, or in Safari or Firefox.

SHA-256 of `saved-pages-r1.html`: `c71b812beb6b0987d472cdfdbab91801445d8cd44cca4d51b12844961cd339fe`
