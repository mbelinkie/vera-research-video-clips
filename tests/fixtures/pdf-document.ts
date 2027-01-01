import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { createCanvas } from "@napi-rs/canvas";

export const firstPdfLine = "The record includes the first finding.";
export const secondPdfLine = "The next finding follows on this line.";

/** A real 300-page text report, with 30 blank pages. Each nonblank page
 * contains one finding; every third nonblank page number also has a verdict.
 * Filler lines exercise ordinary extraction rather than a one-word PDF. */
export function longPdfFixture(pages = 300, banner = false) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${pages} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  for (let page = 1; page <= pages; page++) {
    // White words on black, black words on pale yellow, and black words that
    // run from a grey highlight onto white paper, at the foot of page 2.
    const marks =
      banner && page === 2
        ? " 0 g 40 60 400 40 re f 1 1 .6 rg 40 10 400 40 re f BT /F1 20 Tf 1 g 60 73 Td (Storm surge) Tj 0 g 0 -50 Td (Tidal flood) Tj ET .45 g 40 108 144 34 re f BT /F1 20 Tf 0 g 60 119 Td (Infrastructure policy) Tj ET"
        : "";
    const contents =
      page % 10 === 0
        ? ""
        : `BT /F1 12 Tf 20 TL 40 740 Td (Report page ${page}: finding${page % 3 === 0 ? " verdict" : ""}) Tj ${Array.from({ length: 29 }, (_, i) => `T* (Section ${i + 1} records the evidence and supporting details.) Tj`).join(" ")} ET${marks}`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + (page - 1) * 2} 0 R >>`,
      `<< /Length ${contents.length} >>\nstream\n${contents}\nendstream`,
    );
  }
  // All generated content is ASCII, so character and byte offsets coincide.
  let pdf = "%PDF-1.7\n";
  const xref = ["0000000000 65535 f "];
  for (const [index, object] of objects.entries()) {
    xref.push(`${String(pdf.length).padStart(10, "0")} 00000 n `);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  return Buffer.from(
    `${pdf}xref\n0 ${xref.length}\n${xref.join("\n")}\ntrailer\n<< /Size ${xref.length} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`,
  );
}

/** `compressed` stores page content the way real PDFs do, as bytes that are not
 * text, so page 1 only opens if every byte arrives unchanged. */
export function pdfFixture(
  firstLine = firstPdfLine,
  compressed = false,
  tallPageHeight?: 8000 | 14400,
  overflow?: "characters" | "rectangles",
  firstPageBox?: "qualified" | "letter" | "a4" | "cropped" | "nondefault-unit",
  printedLabels = false,
) {
  const encoding = compressed ? "latin1" : "utf8";
  const size = (text: string) => Buffer.byteLength(text, encoding);
  const wrap = (content: string, filter = "") =>
    `<< ${filter}/Length ${size(content)} >>\nstream\n${content}\nendstream`;
  const stream = (content: string) =>
    compressed
      ? wrap(deflateSync(content).toString("latin1"), "/Filter /FlateDecode ")
      : wrap(content);
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R ${printedLabels ? "/PageLabels << /Nums [0 << /S /r /St 4 >>] >>" : ""} >>`,
    "<< /Type /Pages /Kids [3 0 R 4 0 R 8 0 R] /Count 3 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${overflow ? "1440 6000" : tallPageHeight ? `1440 ${tallPageHeight}` : firstPageBox === "letter" ? "612 792" : firstPageBox === "a4" ? "595.276 841.89" : firstPageBox ? "400 500" : "400 480"}] ${firstPageBox === "cropped" ? "/CropBox [0 0 320 400] " : firstPageBox === "nondefault-unit" ? "/UserUnit 2 " : ""}/Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>`,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 360] /Rotate 90 /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    stream(
      overflow
        ? `BT /F1 18 Tf 20 TL 40 5900 Td (${firstLine}) Tj ${Array.from({ length: 201 }, (_, index) => `T* /F1 ${overflow === "characters" ? 4 : 18} Tf (Line ${index + 1}${overflow === "characters" ? " a".repeat(260) : ""}) Tj`).join(" ")} ET`
        : tallPageHeight
          ? `BT /F1 32 Tf 80 ${tallPageHeight - 160} Td (${firstLine}) Tj ET BT /F1 32 Tf 80 160 Td (${secondPdfLine}) Tj ET`
          : `BT /F1 18 Tf 22 TL 40 405 Td (${firstLine}) Tj T* (${secondPdfLine}) Tj ET`,
    ),
    stream("BT /F1 16 Tf 20 280 Td (Rotated finding.) Tj ET"),
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 360] /Contents 9 0 R >>",
    stream("0 .3 .8 rg 40 30 120 90 re f"),
  ];
  let pdf = "%PDF-1.7\n";
  const xref = ["0000000000 65535 f "];
  for (const [index, object] of objects.entries()) {
    xref.push(`${String(size(pdf)).padStart(10, "0")} 00000 n `);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  return Buffer.from(
    `${pdf}xref\n0 ${xref.length}\n${xref.join("\n")}\ntrailer\n<< /Size ${xref.length} /Root 1 0 R >>\nstartxref\n${size(pdf)}\n%%EOF\n`,
    encoding,
  );
}

/** A real, losslessly compressed one-bit scan on a letter-size page. */
export function scannedPdfFixture(
  dpi: number,
  { leadingBlank = false, nestedForm = false, inheritedResources = false } = {},
) {
  const width = Math.round(8.5 * dpi);
  const height = 11 * dpi;
  const scan = deflateSync(
    Buffer.alloc(Math.ceil(width / 8) * height, 0x55),
  ).toString("latin1");
  const contents = "q 612 0 0 792 0 0 cm /Scan Do Q";
  const resources = `/Resources << /XObject << /Scan ${nestedForm ? (leadingBlank ? 7 : 6) : 4} 0 R >> >>`;
  const formContents = "/Image Do";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${leadingBlank ? "6 0 R " : ""}3 0 R] /Count ${leadingBlank ? 2 : 1} ${inheritedResources ? resources : ""} >>`,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ${inheritedResources ? "" : resources} /Contents 5 0 R >>`,
    `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /FlateDecode /Length ${scan.length} >>\nstream\n${scan}\nendstream`,
    `<< /Length ${contents.length} >>\nstream\n${contents}\nendstream`,
    ...(leadingBlank
      ? ["<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>"]
      : []),
    ...(nestedForm
      ? [
          `<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] /Resources << /XObject << /Image 4 0 R >> >> /Length ${formContents.length} >>\nstream\n${formContents}\nendstream`,
        ]
      : []),
  ];
  let pdf = "%PDF-1.7\n";
  const xref = ["0000000000 65535 f "];
  for (const [index, object] of objects.entries()) {
    xref.push(`${String(pdf.length).padStart(10, "0")} 00000 n `);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  return Buffer.from(
    `${pdf}xref\n0 ${xref.length}\n${xref.join("\n")}\ntrailer\n<< /Size ${xref.length} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`,
    "latin1",
  );
}

/** Synthetic encrypted PDFs with compressed objects (see pdf-restricted/README.md). */
export function restrictedPdfFixture(
  kind: "owner-only" | "user-password" = "owner-only",
) {
  return readFileSync(new URL(`./pdf-restricted/${kind}.pdf`, import.meta.url));
}

/** Mixed PDF: raster-only words, native words, then a genuinely blank page. */
export function ocrPdfFixture(scanOnly = false) {
  const width = 640;
  const height = 400;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "black";
  ctx.font = "42px sans-serif";
  ctx.fillText("Scanned evidence", 40, 90);
  ctx.fillText("Local recognition", 40, 160);
  const rgba = ctx.getImageData(0, 0, width, height).data;
  const gray = Buffer.alloc(width * height);
  for (let i = 0; i < gray.length; i++) gray[i] = rgba[i * 4]!;
  const scan = deflateSync(gray).toString("latin1");
  const stream = (content: string, extra = "") =>
    `<< ${extra}/Length ${content.length} >>\nstream\n${content}\nendstream`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    scanOnly
      ? "<< /Type /Pages /Kids [3 0 R] /Count 1 >>"
      : "<< /Type /Pages /Kids [3 0 R 6 0 R 9 0 R] /Count 3 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 640 400] /Resources << /XObject << /Scan 4 0 R >> >> /Contents 5 0 R >>",
    stream(
      scan,
      `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode `,
    ),
    stream("q 640 0 0 400 0 0 cm /Scan Do Q"),
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 640 400] /Resources << /Font << /F1 7 0 R >> >> /Contents 8 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    stream("BT /F1 24 Tf 40 300 Td (Native evidence) Tj ET"),
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 640 400] >>",
  ];
  let pdf = "%PDF-1.7\n";
  const xref = ["0000000000 65535 f "];
  for (const [index, object] of objects.entries()) {
    xref.push(`${String(pdf.length).padStart(10, "0")} 00000 n `);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  return Buffer.from(
    `${pdf}xref\n0 ${xref.length}\n${xref.join("\n")}\ntrailer\n<< /Size ${xref.length} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`,
    "latin1",
  );
}
