import sharp from "sharp";
import type { SavedPageRequest } from "@research-video/contracts";

/** Words a refusal, error or log must never repeat. */
export const pageSecret = "PAGE-TEXT-SENTINEL";

const picture = (
  width: number,
  height: number,
  shade: number,
  jpeg = false,
) => {
  const image = sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: shade, g: 90, b: 200 - shade },
    },
  });
  return (jpeg ? image.jpeg() : image.png()).toBuffer();
};

export const stripPicture = async (
  width: number,
  height: number,
  shade = 10,
  jpeg = false,
) => (await picture(width, height, shade, jpeg)).toString("base64");

/** 40 x 60 points at 2x, in three strips, with mixed scripts and directions. */
export async function savedPageRequest(shade = 10): Promise<SavedPageRequest> {
  const heights = [50, 50, 20];
  let top = 0;
  const strips = [];
  for (const [index, height] of heights.entries()) {
    strips.push({
      top,
      height,
      data: await stripPicture(80, height, shade + index * 20, index === 1),
    });
    top += height;
  }
  const word = (
    text: string,
    before: string,
    paragraph: number,
    index: number,
    rtl = false,
  ) => ({
    text,
    before,
    paragraph,
    rtl,
    x: (index % 4) * 10,
    y: Math.floor(index / 4) * 12.25,
    width: 9.5,
    height: 11.13,
  });
  return {
    version: 1,
    viewportWidth: 40,
    documentHeight: 812,
    scale: 2,
    raster: { width: 80, height: 120 },
    strips,
    paragraphs: [{ rtl: false }, { rtl: true }, { rtl: false }],
    words: [
      word(pageSecret, "", 0, 0),
      word("“Élan”", " ", 0, 1),
      word("👩‍👩‍👧", "\u00a0", 0, 2),
      word("مرحبا", "\n", 1, 3, true),
      word("VERA", " ", 1, 4),
      word("日本", "\n", 2, 5),
      word("語", "", 2, 6),
      word("https://", "\u200b", 2, 7),
      word("indent", "\n\t  ", 2, 8),
    ],
    warnings: [
      { code: "page_longer_than_capture" },
      { code: "join_mismatch", y: 25 },
    ],
  };
}
