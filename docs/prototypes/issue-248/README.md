# PDF sources, approved design r3

Approved by the Producer on 2026-12-08 (mbelinkie/vera-research-video-clips#248). It is the source for the PDF screens of #85 (PDF sources): adding a PDF by link or file and its refusals (too large, too many pages, password-protected, damaged, not a PDF), Preparing pages and its failures (a page that failed, stalled progress), the PDF reader (selecting, logging a quote with Who is quoted, Topics and note, Copy with citation, zoom, Find, page navigation and the caret), the project keyword row and page strip, the page-break confirm, Box a still (drag, two clicks, keyboard), scanned and mixed PDFs page by page, PDF rows in Sources, and PDF quotes and stills in the Library with View larger.

Settled across r1–r3 (the decision log in the ZIP has every entry):

- The keyword row copies Capture Frame r13's row. Counts cover the whole PDF; the row wraps to at most two lines before anything goes into More (N).
- A saved highlight is one rectangle per line covering only the selected words, stored relative to the page. Every view draws from it.
- Nothing is logged or copied across a page break without the confirm; the part kept is the part on the earlier page.
- The Library's Spotlight preview is removed (Spotlight belongs to Authoring). The passage picture and rectangles are still saved.
- Sources uses Research r14's rows with PDF rows added. Research r14, Capture Frame r13, Pages r5 and the TL1104 r2 header govern everything around these screens.

Not drawn here: web page and YouTube sources, and the File and Typed tabs of Add a source (Research r14 governs). The back-end needs the design adds are listed under "Unscoped NEW" in the spec inside the ZIP.

Checks: the harness's own Run checks passed 582 of 582 at 1280×800 and 1024×768, including the two keyboard-focus checks, run independently on 2026-12-08 from a fresh unzip. Still to do in the build: a real keyboard, screen reader and physical pointer pass.

[Handoff ZIP](rs248-pdf-sources-r3-approved.zip), SHA-256 `5617501ffd86d023a487da376f1f1fc0dd5b26f309ea077c29a1bb3ce19f1a19`.
Open `exports/RS248-r3/source/RS248 PDF sources r3.dc.html` (SHA-256 `2c1f221df5ac9403d0634806155c43ff1a8f0ce02d049023be71868bbf8e2367`). It loads `support.js` from the same folder (SHA-256 `8fe7df74405f3c55f49b7249c74ea1397e65d07dea2b1bd3b4a489bec2e28cbe`). The standalone `RS248 PDF sources r3.html` runs on its own in a desktop browser.

A locked file is never edited. A revision is a new file.
