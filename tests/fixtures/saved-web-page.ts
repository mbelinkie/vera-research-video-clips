import type { Browser } from "@playwright/test";
import {
  readSavedPageRequest,
  type SavedPageRequest,
} from "@research-video/contracts";

/**
 * A web page saved as #904's contract asks, for tests until the extension does
 * it (#905). Chromium lays the page out, takes its picture in strips, and
 * gives each word's box, so words and picture agree as they will for real.
 */
export const passages = {
  first:
    "The harbor closed before dawn, and by eight o’clock the boats that had not left were tied three deep along the wall.",
  left: "On the left the tide tables list each high water for the month, with the height in feet and the hour it is due at the outer pier.",
  right:
    "On the right the keeper’s notes explain why the lamp was dark, who carried the oil up the stairs, and what the fog did next.",
  arabic: "وصلت السفينة إلى الميناء في الصباح الباكر قبل أن يستيقظ الناس.",
  mixed: "قال الحارس إن سفينة VERA Star وصلت في 1931 إلى الميناء.",
  hebrew: "הספינה הגיעה לנמל מוקדם בבוקר, לפני שהאנשים התעוררו.",
  japanese: "船は朝早く港に着きました。灯台の光はまだ消えていませんでした。",
} as const;

const filler =
  "Every morning the clerk copied the weather from the board into a book that nobody else ever opened, and every evening he checked it against the sky.";

/** `rows` paragraphs of ordinary text after the special ones. */
export const articleHtml = (
  rows: number,
) => `<!doctype html><meta charset="utf-8">
<style>
  body { margin: 0; font: 18px/1.5 Arial, "Noto Sans", sans-serif; color: #111; background: #fff }
  main { width: 760px; margin: 0 auto; padding: 24px 0 }
  .columns { display: grid; grid-template-columns: 1fr 1fr; gap: 28px }
  table { width: 100% } td { padding: 4px }
</style>
<main>
  <h1>Harbor notes</h1>
  <p id="first">${passages.first}</p>
  <div class="columns"><p>${passages.left}</p><p>${passages.right}</p></div>
  <p dir="rtl">${passages.arabic}</p>
  <p dir="rtl">${passages.mixed}</p>
  <p dir="rtl">${passages.hebrew}</p>
  <p lang="ja">${passages.japanese}</p>
  <table><tr><td>High</td><td>4:10</td></tr><tr><td>Low</td><td>10:25</td></tr></table>
  ${Array.from({ length: rows }, (_, i) => `<p>Entry ${i + 1}. ${filler}</p>`).join("\n")}
</main>`;

type Measured = Pick<SavedPageRequest, "words" | "paragraphs"> & {
  documentHeight: number;
};

/** Runs in the page: every word in reading order, boxed by the browser. */
function measure(): Measured {
  const words: SavedPageRequest["words"] = [];
  const paragraphs: SavedPageRequest["paragraphs"] = [];
  const japanese = new Intl.Segmenter("ja", { granularity: "word" });
  const round = (value: number) => Math.round(value * 100) / 100;
  for (const block of document.querySelectorAll("h1, p, td")) {
    const rtl = getComputedStyle(block).direction === "rtl";
    paragraphs.push({ rtl });
    const node = block.firstChild as Text;
    const pieces: [number, string][] = [];
    for (const { index, 0: run } of node.data.matchAll(/\S+/g)) {
      if (/[\u3040-\u9fff]/u.test(run))
        for (const part of japanese.segment(run))
          pieces.push([index + part.index, part.segment]);
      else pieces.push([index, run]);
    }
    let end = 0;
    for (const [at, text] of pieces) {
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + text.length);
      const box = range.getBoundingClientRect();
      words.push({
        text,
        x: round(box.left + scrollX),
        y: round(box.top + scrollY),
        width: round(box.width),
        height: round(box.height),
        before: end
          ? node.data.slice(end, at)
          : words.length
            ? block.tagName === "TD"
              ? "\t"
              : "\n\n"
            : "",
        paragraph: paragraphs.length - 1,
        rtl: /[\u0590-\u08ff]/u.test(text),
      });
      end = at + text.length;
    }
  }
  return {
    words,
    paragraphs,
    documentHeight: document.documentElement.scrollHeight,
  };
}

export async function captureWebPage(
  browser: Browser,
  html: string,
  {
    width = 1000,
    scale = 2,
    strip = 600,
    limit = 8000,
  }: { width?: number; scale?: number; strip?: number; limit?: number } = {},
): Promise<SavedPageRequest> {
  const context = await browser.newContext({
    viewport: { width, height: 900 },
    deviceScaleFactor: scale,
  });
  try {
    const page = await context.newPage();
    await page.setContent(html);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const measured = await page.evaluate(measure);
    const height = Math.min(limit, Math.floor(measured.documentHeight));
    const words = measured.words.filter(
      (word) => word.y + word.height <= height,
    );
    const strips: SavedPageRequest["strips"] = [];
    // Every join goes through the middle of a line, the hardest place.
    for (let top = 0; top < height;) {
      const line = words.find(({ y, height }) => y + height / 2 > top + strip);
      const next = line ? Math.floor(line.y + line.height / 2) : height;
      const part = next - top;
      const picture = await page.screenshot({
        fullPage: true,
        clip: { x: 0, y: top, width, height: part },
        type: "jpeg",
        quality: 80,
      });
      strips.push({
        top: top * scale,
        height: part * scale,
        data: picture.toString("base64"),
      });
      top = next;
    }
    const request: SavedPageRequest = {
      version: 1,
      viewportWidth: width,
      documentHeight: measured.documentHeight,
      scale,
      raster: { width: width * scale, height: height * scale },
      strips,
      paragraphs: measured.paragraphs.slice(0, words.at(-1)!.paragraph + 1),
      words,
      warnings:
        height < measured.documentHeight
          ? [{ code: "page_longer_than_capture" }]
          : [],
    };
    const read = readSavedPageRequest(request);
    if (read.status === "refused")
      throw new Error(`The fixture breaks the contract: ${read.reason}`);
    return read.page;
  } finally {
    await context.close();
  }
}
