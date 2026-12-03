import { createCanvas, loadImage } from "@napi-rs/canvas";
import { deflateSync } from "node:zlib";
import { expect, it } from "vitest";
import { renderPdfPage, validatePdf } from "./pdf-documents.ts";

// Builds a one-page letter PDF holding a single grayscale scan, synthesized so
// no large binary is committed. 5100x6600 is letter at 600 dpi (33.7 MP).
function scannedPdf(width: number, height: number) {
  const pixels = deflateSync(Buffer.alloc(width * height, 0xe0));
  const content = "q 612 0 0 792 0 0 cm /Im0 Do Q";
  const parts: Buffer[] = [];
  const offsets: number[] = [];
  let length = 0;
  const push = (buffer: Buffer) => {
    parts.push(buffer);
    length += buffer.length;
  };
  push(Buffer.from("%PDF-1.4\n"));
  const object = (body: Buffer | string) => {
    offsets.push(length);
    push(Buffer.from(`${offsets.length} 0 obj\n`));
    push(Buffer.isBuffer(body) ? body : Buffer.from(body));
    push(Buffer.from("\nendobj\n"));
  };
  object("<< /Type /Catalog /Pages 2 0 R >>");
  object("<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  object(
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /Im0 5 0 R >> >> >>",
  );
  object(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  object(
    Buffer.concat([
      Buffer.from(
        `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${pixels.length} >>\nstream\n`,
      ),
      pixels,
      Buffer.from("\nendstream"),
    ]),
  );
  const xref = length;
  push(
    Buffer.from(
      `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n` +
        offsets
          .map((o) => `${String(o).padStart(10, "0")} 00000 n \n`)
          .join("") +
        `trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
    ),
  );
  return new Uint8Array(Buffer.concat(parts));
}

it("renders a letter-size page scanned at 600 dpi", async () => {
  const bytes = scannedPdf(5100, 6600);
  expect(await validatePdf(bytes)).toBe(1);
  const picture = await renderPdfPage(bytes, 1);
  expect(Buffer.from(picture.subarray(0, 4)).toString("hex")).toBe("89504e47");
  // An image over the cap is silently dropped, leaving a white page, so prove
  // the scan was actually drawn (gray 0xe0), not just that a PNG came back.
  const image = await loadImage(Buffer.from(picture));
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0);
  const [red] = context.getImageData(
    Math.floor(image.width / 2),
    Math.floor(image.height / 2),
    1,
    1,
  ).data;
  expect(red).toBeLessThan(0xf0);
}, 60_000);
