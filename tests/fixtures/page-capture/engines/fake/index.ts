import { deflateSync } from "node:zlib";
import { createCanvas } from "@napi-rs/canvas";
import {
  paddedPageCapturePoints,
  pageCaptureExtent,
  type PageCaptureEngine,
  type PageCaptureRequest,
  type PageCapturePiece,
  type PageCaptureWord,
} from "@research-video/contracts";
import { lazyPictureMarker, type PageCaptureFixtureName } from "../../pages.ts";

type Picture = { x: number; y: number; width: number; height: number };
type FixturePage = {
  width: number;
  height: number;
  words: PageCaptureWord[];
  picture?: Picture;
};

/** Render both artifacts from the same page-local top-left point model. */
function renderFixture(page: FixturePage) {
  const canvas = createCanvas(page.width / 2, page.height / 2);
  const ctx = canvas.getContext("2d");
  ctx.scale(0.5, 0.5);
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, page.width, page.height);
  ctx.font = "12px monospace";
  ctx.fillStyle = "black";
  for (const { text, box } of page.words)
    ctx.fillText(text, box.x, box.y + 10, box.width);
  if (page.picture) {
    ctx.fillStyle = "blue";
    const { x, y, width, height } = page.picture;
    ctx.fillRect(x, y, width, height);
  }
  const rgba = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  const rgb = Buffer.alloc(canvas.width * canvas.height * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    rgb[j] = rgba[i]!;
    rgb[j + 1] = rgba[i + 1]!;
    rgb[j + 2] = rgba[i + 2]!;
  }
  return { png: canvas.toBuffer("image/png"), rgb: deflateSync(rgb) };
}

function fixturePdfFromRaster(page: FixturePage, raster: Buffer) {
  // The visible observation says element; the selectable PDF layer says e0ement.
  const selectable = page.words
    .map(
      ({ text, box }) =>
        `BT /F1 12 Tf 3 Tr 1 0 0 1 ${box.x} ${page.height - box.y - 10} Tm (${text === "element" ? "e0ement" : text}) Tj ET`,
    )
    .join("\n");
  const stream = `q ${page.width} 0 0 ${page.height} 0 0 cm /Im0 Do Q\n${selectable}`;
  const objects = [
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>"),
    Buffer.from("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
    Buffer.from(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${page.width} ${page.height}] /Resources << /Font << /F1 4 0 R >> /XObject << /Im0 6 0 R >> >> /Contents 5 0 R >>`,
    ),
    Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>"),
    Buffer.from(
      `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    ),
    Buffer.concat([
      Buffer.from(
        `<< /Type /XObject /Subtype /Image /Width ${page.width / 2} /Height ${page.height / 2} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${raster.length} >>\nstream\n`,
      ),
      raster,
      Buffer.from("\nendstream"),
    ]),
  ];
  const chunks = [Buffer.from("%PDF-1.7\n")];
  let offset = chunks[0]!.length;
  const xref = ["0000000000 65535 f "];
  objects.forEach((obj, i) => {
    xref.push(`${String(offset).padStart(10, "0")} 00000 n `);
    const entry = Buffer.concat([
      Buffer.from(`${i + 1} 0 obj\n`),
      obj,
      Buffer.from("\nendobj\n"),
    ]);
    chunks.push(entry);
    offset += entry.length;
  });
  chunks.push(
    Buffer.from(
      `xref\n0 ${xref.length}\n${xref.join("\n")}\ntrailer\n<< /Size ${xref.length} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`,
    ),
  );
  return Buffer.concat(chunks);
}
export function fixturePdf(width: number, height: number) {
  const page = { width, height, words: words("First element here", 20) };
  return fixturePdfFromRaster(page, renderFixture(page).rgb);
}
const words = (text: string, y: number): PageCaptureWord[] => {
  let x = 20;
  return text.split(" ").map((word) => {
    const width = word.length * 7.2;
    const box = { x, y, width, height: 12 };
    x += width + 7.2;
    return { text: word, box };
  });
};
const fixtureWords: Record<
  string,
  { height: number; words: PageCaptureWord[]; picture?: Picture }
> = {
  long: {
    height: 20000,
    words: [
      ...words("First element here", 20),
      ...words("Middle marker", 8988),
      ...words("Deep element there", 15994),
    ],
  },
  sticky: {
    height: 900,
    words: [...words("Sticky heading", 0), ...words("Article body", 60)],
  },
  lazy: {
    height: 800,
    words: words("Lazy picture", 400),
    picture: lazyPictureMarker,
  },
  "full-height": {
    height: 1200,
    words: [...words("Opening hero", 20), ...words("Following article", 900)],
  },
  "cookie-wall": { height: 400, words: words("Visible article", 20) },
};
function makePiece(
  request: PageCaptureRequest,
  top: number,
  height: number,
  fixture: { words: PageCaptureWord[]; picture?: Picture },
): PageCapturePiece {
  const width = request.widthPoints;
  const rasterWidth = width / 2,
    rasterHeight = height / 2;
  const page: FixturePage = {
    width,
    height,
    words: fixture.words
      .filter((w) => w.box.y >= top && w.box.y + w.box.height <= top + height)
      .map((w) => ({ ...w, box: { ...w.box, y: w.box.y - top } })),
    ...(fixture.picture &&
    fixture.picture.y >= top &&
    fixture.picture.y + fixture.picture.height <= top + height
      ? { picture: { ...fixture.picture, y: fixture.picture.y - top } }
      : {}),
  };
  const raster = renderFixture(page);
  return {
    pdf: fixturePdfFromRaster(page, raster.rgb),
    png: Uint8Array.from(raster.png),
    rasterWidth,
    rasterHeight,
    documentTopPoints: top,
    geometry: {
      pageIndex: 1,
      rotation: 0,
      userUnit: 1,
      playerRect: null,
      pageBox: { x: 0, y: 0, width, height },
      logicalToPdf: {
        scaleX: 0.75,
        scaleY: 0.75,
        translateX: 0,
        translateY: 0,
      },
      logicalToRaster: {
        scaleX: 0.375,
        scaleY: 0.375,
        translateX: 0,
        translateY: 0,
      },
    },
    words: page.words,
  };
}
export function fakePageCaptureEngine(): PageCaptureEngine {
  return {
    name: "fixture",
    version: "1",
    available: () => true,
    async capture(request) {
      const name = new URL(request.url).pathname.slice(
        1,
      ) as PageCaptureFixtureName;
      if (name === "blocked-frame" || name === "blocked-redirect")
        return { status: "refused", reason: "blocked_address" };
      const fixture = fixtureWords[name];
      if (!fixture) return { status: "refused", reason: "page_refused" };
      const target = request.quote?.text;
      const quoteWord =
        target === "Middle marker"
          ? { x: 0, y: 8988, width: 600, height: 12 }
          : target === "element" &&
              request.quote?.surroundingWords?.before === "Deep"
            ? { x: 0, y: 15994, width: 600, height: 12 }
            : undefined;
      const extent = pageCaptureExtent(request, fixture.height, quoteWord);
      return {
        status: "captured",
        observation: {
          finalUrl: request.url,
          title: "Capture fixture",
          capturedAt: "2026-12-24T00:00:00Z",
          documentHeightPoints: fixture.height,
          hidden: name === "cookie-wall" ? ["cookie_wall"] : [],
          warnings: [],
          top: makePiece(
            request,
            0,
            paddedPageCapturePoints(extent.topHeight),
            fixture,
          ),
          ...(extent.passage
            ? {
                passage: makePiece(
                  request,
                  extent.passage.top,
                  paddedPageCapturePoints(extent.passage.height),
                  fixture,
                ),
              }
            : {}),
        },
      };
    },
  };
}
