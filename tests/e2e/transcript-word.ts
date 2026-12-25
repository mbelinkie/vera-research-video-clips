import { expect, type Locator, type Page } from "@playwright/test";

// The lifted transcript merges adjacent equally styled words into one run.
// Click the rendered word's actual text range, not the centre of that run.
export async function transcriptWordPoint(transcript: Locator, word: string) {
  const run = transcript
    .locator("[data-c]")
    .filter({ hasText: new RegExp("\\b" + word + "\\b", "u") });
  await expect(run).toHaveCount(1);
  await run.scrollIntoViewIfNeeded();
  return run.evaluate((element, word) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const matches: DOMRect[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (const match of (node.textContent ?? "").matchAll(
        new RegExp("\\b" + word + "\\b", "gu"),
      )) {
        const range = document.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + word.length);
        matches.push(range.getBoundingClientRect());
      }
    }
    if (matches.length !== 1)
      throw new Error("Expected one rendered word: " + word);
    const rect = matches[0]!;
    if (!rect.width || !rect.height)
      throw new Error("Word has no rendered geometry: " + word);
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  }, word);
}

export async function clickTranscriptWord(
  page: Page,
  transcript: Locator,
  word: string,
) {
  const point = await transcriptWordPoint(transcript, word);
  await page.mouse.click(point.x, point.y);
}
