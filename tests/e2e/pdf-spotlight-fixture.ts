import { highlightFromVisibleRects } from "../../apps/chrome-extension/src/highlight-geometry.mjs";

export const selectedText = "SELECTEDSPOTLIGHT";
export const offRegionText = "OFFREGIONPRIVATEFIXTURE";
export const screenOnlyText = "SCREENONLYFIXTURE";
export const printOnlyText = "PRINTONLYFIXTURE";

// The private marker is deliberately synthetic. Print expands the narrow
// screen column and includes content the user never selected or saw.
export function pdfSpotlightHtml() {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>PDF capability fixture</title>
<style>
  @page { size: 8in 10in; margin: 0; }
  html, body { margin: 0; font: 24px/32px Arial, sans-serif; }
  article { width: 360px; margin-left: 80px; }
  .spacer { height: 850px; }
  #selected { color: rgb(220,0,210); }
  #selected::selection { color: rgb(220,0,210); background: rgb(0,255,0); }
  #private { background: rgb(11,121,231); }
  .print-only { display: none; }
  @media print {
    article { width: 700px; margin-left: 24px; }
    .spacer { height: 80px; }
    .screen-only { display: none; }
    .print-only { display: block; }
  }
</style><body><article>
<p class="screen-only">${screenOnlyText}</p><div class="spacer"></div>
<p id="selected">${selectedText}</p><div class="spacer"></div>
<p id="private">${offRegionText}</p><p class="print-only">${printOnlyText}</p>
</article></body></html>`;
}

type Size = { width: number; height: number };
type Rect = { left: number; top: number; width: number; height: number };

// Compare in normalized coordinates, never apply screen rectangles to PDF
// coordinates. Print bounds are already converted into top-left page units.
export function compareRegistration(
  screenRect: Rect,
  screenViewport: Size,
  raster: Size,
  printRect: Rect,
  printPage: Size,
) {
  const screen = highlightFromVisibleRects([screenRect], screenViewport, raster)
    .normalized[0]!;
  const print = {
    x: printRect.left / printPage.width,
    y: printRect.top / printPage.height,
    width: printRect.width / printPage.width,
    height: printRect.height / printPage.height,
  };
  return {
    screen,
    print,
    delta: { x: Math.abs(screen.x - print.x), y: Math.abs(screen.y - print.y) },
  };
}
