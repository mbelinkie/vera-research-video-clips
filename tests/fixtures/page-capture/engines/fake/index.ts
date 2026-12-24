import { crc32, deflateSync } from "node:zlib";
import {
  pageCaptureExtent,
  type PageCaptureEngine,
  type PageCaptureRequest,
  type PageCapturePiece,
  type PageCaptureWord,
} from "@research-video/contracts";
import type { PageCaptureFixtureName } from "../../pages.ts";

const chunk = (kind: string, data: Buffer) => {
  const name = Buffer.from(kind);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([length, name, data, crc]);
};
/** Real single-frame grayscale PNG and one-page PDF, generated in memory. */
export function fixturePng(width: number, height: number) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 0;
  const scan = Buffer.alloc((width + 1) * height, 255);
  for (let row = 0; row < height; row++) scan[row * (width + 1)] = 0;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(scan)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
export function fixturePdf(width: number, height: number) {
  // The selectable PDF text intentionally differs from the observed word list.
  // This detects accidental quote matching against the print text.
  const stream = "BT /F1 12 Tf 20 20 Td (e0ement) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = "%PDF-1.7\n";
  const xref = ["0000000000 65535 f "];
  objects.forEach((obj, i) => {
    xref.push(`${String(pdf.length).padStart(10, "0")} 00000 n `);
    pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  return Buffer.from(
    `${pdf}xref\n0 ${xref.length}\n${xref.join("\n")}\ntrailer\n<< /Size ${xref.length} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`,
  );
}
const words = (text: string, y: number): PageCaptureWord[] =>
  text
    .split(" ")
    .map((word, i) => ({
      text: word,
      box: { x: 20 + i * 70, y, width: 60, height: 12 },
    }));
const fixtureWords: Record<
  string,
  { height: number; words: PageCaptureWord[] }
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
  lazy: { height: 800, words: words("Lazy picture", 400) },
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
  allWords: PageCaptureWord[],
): PageCapturePiece {
  const width = request.widthPoints;
  const rasterWidth = width / 2,
    rasterHeight = height / 2;
  return {
    pdf: fixturePdf(width, height),
    png: fixturePng(rasterWidth, rasterHeight),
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
    words: allWords
      .filter((w) => w.box.y >= top && w.box.y + w.box.height <= top + height)
      .map((w) => ({ ...w, box: { ...w.box, y: w.box.y - top } })),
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
          top: makePiece(request, 0, extent.topHeight, fixture.words),
          ...(extent.passage
            ? {
                passage: makePiece(
                  request,
                  extent.passage.top,
                  extent.passage.height,
                  fixture.words,
                ),
              }
            : {}),
        },
      };
    },
  };
}
