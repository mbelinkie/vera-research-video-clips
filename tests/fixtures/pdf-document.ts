export const firstPdfLine = "The record includes the first finding.";
export const secondPdfLine = "The next finding follows on this line.";

export function pdfFixture(firstLine = firstPdfLine) {
  const stream = (content: string) =>
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R 8 0 R] /Count 3 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 480] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 360] /Rotate 90 /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    stream(
      `BT /F1 18 Tf 22 TL 40 405 Td (${firstLine}) Tj T* (${secondPdfLine}) Tj ET`,
    ),
    stream("BT /F1 16 Tf 20 280 Td (Rotated finding.) Tj ET"),
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 360] /Contents 9 0 R >>",
    stream("0 .3 .8 rg 40 30 120 90 re f"),
  ];
  let pdf = "%PDF-1.7\n";
  const xref = ["0000000000 65535 f "];
  for (const [index, object] of objects.entries()) {
    xref.push(`${String(Buffer.byteLength(pdf)).padStart(10, "0")} 00000 n `);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  return Buffer.from(
    `${pdf}xref\n0 ${xref.length}\n${xref.join("\n")}\ntrailer\n<< /Size ${xref.length} /Root 1 0 R >>\nstartxref\n${Buffer.byteLength(pdf)}\n%%EOF\n`,
  );
}
