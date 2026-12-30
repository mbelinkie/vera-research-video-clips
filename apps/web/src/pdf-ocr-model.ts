// OCR is a provisional, page-local reading of the already displayed raster.
// Use the same top-left normalized coordinates at every reader zoom.
export type RecognizedPdfWord = {
  str: string;
  hasEOL: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
};
export type RecognizedPdfPage = readonly RecognizedPdfWord[];

const maxWords = 25_000;
const maxChars = 100_000;
const maxTsvChars = 4_000_000;

/** Tesseract TSV uses image pixel coordinates and physical line/word order.
 * Reject malformed or out-of-bounds words rather than making up geometry. */
export function recognizedPdfWords(
  tsv: string,
  width: number,
  height: number,
): RecognizedPdfPage {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    tsv.length > maxTsvChars
  )
    throw new Error("Invalid recognized page.");
  const words: (RecognizedPdfWord & { line: string })[] = [];
  let chars = 0;
  for (const row of tsv.split(/\r?\n/u)) {
    if (!row || row.startsWith("level\t")) continue;
    const fields = row.split("\t");
    if (fields[0] !== "5") continue;
    const text = fields[11]?.trim();
    if (!text) continue;
    const [page, block, paragraph, line, word, x, y, w, h] = fields
      .slice(1, 10)
      .map(Number);
    if (
      fields.length !== 12 ||
      [page, block, paragraph, line, word, x, y, w, h].some(
        (value) => value === undefined || !Number.isSafeInteger(value),
      ) ||
      page !== 1 ||
      block! < 1 ||
      paragraph! < 1 ||
      line! < 1 ||
      word! < 1 ||
      x! < 0 ||
      y! < 0 ||
      w! <= 0 ||
      h! <= 0 ||
      x! + w! > width ||
      y! + h! > height
    )
      throw new Error("Invalid recognized word geometry.");
    chars += text.length + 1;
    if (chars > maxChars || words.length >= maxWords)
      throw new Error("Recognized page is too large.");
    words.push({
      str: text,
      hasEOL: false,
      x: x! / width,
      y: y! / height,
      width: w! / width,
      height: h! / height,
      line: `${block}:${paragraph}:${line}`,
    });
  }
  if (!words.length) throw new Error("No text was recognized.");
  return words.map(({ line, ...word }, i) => {
    const hasEOL = words[i + 1]?.line !== line;
    return {
      ...word,
      str: word.str + (hasEOL ? "" : " "),
      hasEOL,
    };
  });
}

/** Limit session retention separately from the underlying PDF index. */
export function retainRecognizedPdfPage(
  pages: ReadonlyMap<number, RecognizedPdfPage>,
  page: number,
  words: RecognizedPdfPage,
): ReadonlyMap<number, RecognizedPdfPage> {
  const next = new Map(pages).set(page, words);
  let count = 0;
  let chars = 0;
  for (const entries of next.values()) {
    count += entries.length;
    for (const word of entries) chars += word.str.length + Number(word.hasEOL);
  }
  if (count > 100_000 || chars > 1_000_000)
    throw new Error("Recognized text exceeds the reader session limit.");
  return next;
}

/** Build the transparent selectable layer using the very same item strings
 * as Find. Scale each word to its raster box, without changing the page image. */
export function drawRecognizedPdfLayer(
  layer: HTMLElement,
  words: RecognizedPdfPage,
  viewport: { width: number; height: number },
) {
  const document = layer.ownerDocument;
  const measure = document.createElement("canvas").getContext("2d");
  if (!measure) throw new Error("The recognized text could not be displayed.");
  const fragment = document.createDocumentFragment();
  const textDivs: HTMLElement[] = [];
  for (const word of words) {
    const span = document.createElement("span");
    const fontSize = word.height * viewport.height;
    measure.font = `${fontSize}px Arial, sans-serif`;
    const measured = measure.measureText(word.str.trimEnd()).width;
    if (!(measured > 0)) throw new Error("Invalid recognized text metrics.");
    span.textContent = word.str;
    Object.assign(span.style, {
      left: `${word.x * 100}%`,
      top: `${word.y * 100}%`,
      fontSize: `${fontSize}px`,
      fontFamily: "Arial, sans-serif",
      transform: `scaleX(${(word.width * viewport.width) / measured})`,
    });
    fragment.append(span);
    if (word.hasEOL) fragment.append(document.createElement("br"));
    textDivs.push(span);
  }
  // PDF.js's normal layer may have rotated its unrotated glyph coordinates.
  // OCR coordinates already include the physical page's rotation.
  layer.removeAttribute("data-main-rotation");
  layer.style.width = "100%";
  layer.style.height = "100%";
  layer.replaceChildren(fragment);
  return { textDivs, textContentItemsStr: words.map(({ str }) => str) };
}
