# Research #743 — PDF Spotlight same-tab capability boundary

## Source inspection and recommendation

The checked-in MV3 manifest grants `activeTab`, `contextMenus`, `scripting`,
and `storage`, with optional destination hosts. It does not grant `debugger`,
`printing`, broad required host access, or a persistent content script.
[Chrome activeTab](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab)
permits temporary tab-origin access on a user gesture, and
[`tabs.captureVisibleTab`](https://developer.chrome.com/docs/extensions/reference/api/tabs#method-captureVisibleTab)
returns a raster of the visible tab. The production `capturePng` guards the
active document and viewport before and after capture. `tall-top.mjs` extends a
bounded raster using an overlap pixel-stability check; it is not a whole-page
PDF capture. `highlight-geometry.mjs` converts fully visible CSS rectangles
using the PNG width scale and rejects out-of-bounds geometry.

There is no qualified same-observation PDF byte acquisition method under these
permissions. [`window.print()`](https://developer.mozilla.org/en-US/docs/Web/API/Window/print)
opens a user print dialog; it does not return PDF bytes. DevTools
[`Page.printToPDF`](https://chromedevtools.github.io/devtools-protocol/tot/Page/#method-printToPDF)
is a test-driver capability, not an extension activeTab API. Do not introduce
debugger access, broad host access, a silent print/download flow, background
refetch, DOM cloning, or screen-to-print rectangle reuse as a workaround.
Even a PDF from the same tab may represent different layout and scope.

Retain the existing PNG top and passage observations for webpage capture. A
producer can separately choose Save as PDF, review the whole exported document
(including potentially off-screen information), and explicitly Add PDF from a
file in Research. Treat that PDF as a new observation with its own page and
selection coordinates, not a replacement for an existing screenshot or a
claim of registered webpage geometry. This does not authorize any new runtime
behavior or change a sibling issue's contract.

## Synthetic qualification fixture

The existing extension browser harness serves `/pdf-spotlight` on localhost.
The staged extension grants only the stub Research destination on 127.0.0.1;
source injection still requires the native action. The fixture uses no account
or private data; the off-region marker is fabricated. It checks pre-action
injection refusal, unchanged permissions, a real action capture with clean PNG
pixels and registered selected text, restored scroll and selection, and absence
of the off-region colored marker in the passage. The #95 tests independently
cover bounded tall document and nested-panel stitching and shifted seam refusal.

The test then uses Playwright's headless print driver on the same tab as a
surrogate for explicit user export. It checks PDF text extraction for selected,
off-region and print-only markers and absence of screen-only text. The print
CSS deliberately changes width, margins and vertical spacing. It compares
normalized screenshot bounds with PDF.js text-item bounds in top-left page
coordinates (baseline-derived, not exact glyph ink bounds). The test requires
a measurable vertical mismatch and emits the actual numeric registration and
page dimensions in `R743 registration` on success. It uploads the generated
bytes through the real `/pdfs/from-file` API against a throwaway catalog and
checks exact retrieved bytes and page count, with no extension capture upload.
This models a separate explicit file import, not native print-dialog automation.

From a locked-dependency checkout with a disposable Chrome for Testing binary:

```sh
VERA_EXTENSION_REAL_CHROME=1 VERA_EXTENSION_HEADLESS=1 \
  VERA_EXTENSION_CHROME_PATH="$(node --input-type=module -e 'import { chromium } from "@playwright/test"; console.log(chromium.executablePath())')" \
  npx --no-install playwright test -c playwright.extension.config.ts --grep 'Research #743' --reporter=line
```

The existing extended browser workflow also discovers the new test. Do not use a
personal Chrome profile. No separate aggregate gate is added.

## Evidence status

The locked-dependency Linux checkout at
`6d22d2803678ebd463c3944c2de41859a37bbe16` ran as the unprivileged
`ubuntu` user on Node 24.19.0, with the locked Playwright Chromium binary.
The #743 capability case and all five #95 extension regressions passed
(6 passed, 24.8 seconds; shared-slot command exit 0). The 11 focused
manifest, geometry, tall-top and capability unit tests also passed in phase 1.

The real browser reported a 1280 × 720 CSS viewport and 1280 × 720 PNG;
scrollY was 610 CSS pixels. The selected text's CSS rectangle was
(80, 346, 262.734375, 27). The one-page print export was 576 × 720 PDF
points. In their respective normalized coordinate spaces:

| Bounds      |       x |       y |   width |  height |
| ----------- | ------: | ------: | ------: | ------: |
| Screen PNG  | 0.06250 | 0.48056 | 0.20547 | 0.03750 |
| Printed PDF | 0.03125 | 0.10729 | 0.34209 | 0.02500 |

The vertical displacement was 0.37326 (37.33 percentage points of the
respective heights), and the horizontal displacement was 0.03125. The
fabricated off-region marker started 1274 CSS pixels below the viewport
origin; it was excluded from the passage PNG but present in print text.
The print-only marker appeared, the screen-only marker disappeared, and
scroll and selection were restored. The separately imported PDF returned
HTTP 201, a verified page count of one, and byte-identical document retrieval;
no extension capture was uploaded. The pre-action injection refusal and
unchanged permission checks passed.

This is a qualification of one synthetic fixture, not a universal numeric
correction or a guarantee of native printer behavior. Refuse same-observation
PDF registration under the current permissions; retain the verified PNG and
use explicit Save as PDF followed by Add PDF only as a distinct observation.
Native Chrome print-dialog and Resolve acceptance remain separate. Required
hosted CI and independent delivery review are still required on the final PR.
