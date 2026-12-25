import {
  chooseJoin,
  compareRows,
  compareWords,
  judgeOverlap,
  samePicture,
} from "./page-match.mjs";

/**
 * Saves a long page as strips of picture with every visible word in place
 * (#905). It scrolls, photographs the window, and checks each photograph
 * against the words before keeping it. The result is the request described in
 * packages/contracts/src/saved-page.ts; the limits below repeat that file's.
 */
export const LIMITS = {
  stripPixels: 25_000_000,
  stripSide: 16_384,
  strips: 40,
  pixels: 200_000_000,
  pictureBytes: 24 * 1024 * 1024,
  stripBytes: 20 * 1024 * 1024,
  words: 60_000,
  wordBytes: 8 * 1024 * 1024,
};

/** How far down a page is saved, in points, before the quote is considered. */
export const PAGE_POINTS = 8000;
const STRIP_POINTS = 1500;
const QUOTE_MARGIN = 160;
const OVERLAP = 0.25;
const TRIES = 4;

/** Milliseconds. Every step that waits on Chrome or the page has a limit. */
export const TIMES = {
  betweenPhotos: 550,
  photo: 8_000,
  page: 15_000,
  wake: 12_000,
  pictures: 2_500,
  whole: 150_000,
};

/** Why nothing long was saved. The quick picture is never touched. */
export class LongPageStopped extends Error {
  constructor(reason) {
    super(reason);
    this.name = "LongPageStopped";
    /** "switched" | "changed" | "mismatch" | "slow" | "zoomed" | "failed" */
    this.reason = reason;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function within(promise, ms, reason = "slow") {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new LongPageStopped(reason)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const median = (values) =>
  values.sort((a, b) => a - b)[Math.floor(values.length / 2)];

const wordKey = (word) => `${word.node}:${word.offset}`;

/** How far the page itself has shifted since `kept`, in points. */
function shiftSince(kept, words, scrollY) {
  const places = new Map(kept.words.map((word) => [wordKey(word), word.pageY]));
  const shifts = [];
  for (const word of words) {
    const place = places.get(wordKey(word));
    if (place !== undefined) shifts.push(word.y + scrollY - place);
  }
  return shifts.length > 2 ? median(shifts) : null;
}

/** Joined pictures, in strips that are encoded once nothing can change them. */
class Strips {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.open = new Map();
    this.done = new Map();
  }
  canvas(index) {
    if (!this.open.has(index)) {
      const canvas = new OffscreenCanvas(this.width, this.height);
      const context = canvas.getContext("2d", { alpha: false });
      context.fillStyle = "#fff";
      context.fillRect(0, 0, this.width, this.height);
      this.open.set(index, { canvas, context });
    }
    return this.open.get(index);
  }
  draw(bitmap, bitmapTop, from, to) {
    for (let row = from; row < to;) {
      const index = Math.floor(row / this.height);
      const top = index * this.height;
      const end = Math.min(to, top + this.height);
      this.canvas(index).context.drawImage(
        bitmap,
        0,
        row - bitmapTop,
        this.width,
        end - row,
        0,
        row - top,
        this.width,
        end - row,
      );
      row = end;
    }
  }
  async encode(index, height, quality) {
    const { canvas } = this.canvas(index);
    let source = canvas;
    if (height < this.height) {
      source = new OffscreenCanvas(this.width, height);
      source.getContext("2d", { alpha: false }).drawImage(canvas, 0, 0);
    }
    return source.convertToBlob({ type: "image/jpeg", quality });
  }
  /** Rows above `row` are final. */
  async settle(row) {
    for (const index of [...this.open.keys()])
      if ((index + 1) * this.height <= row) {
        this.done.set(index, await this.encode(index, this.height, 0.92));
        this.open.delete(index);
      }
  }
  async finish(rows) {
    const strips = [];
    for (let index = 0; index * this.height < rows; index++) {
      const top = index * this.height;
      const height = Math.min(this.height, rows - top);
      let blob = this.done.get(index);
      if (!blob) blob = await this.encode(index, height, 0.92);
      else if (height < this.height) blob = await recode(blob, height, 0.92);
      strips.push({ top, height, blob });
    }
    for (const quality of [0.8, 0.65]) {
      if (fits(strips)) break;
      for (const strip of strips)
        strip.blob = await recode(strip.blob, strip.height, quality);
    }
    return strips;
  }
}

const fits = (strips) =>
  strips.reduce((sum, { blob }) => sum + blob.size, 0) <= LIMITS.pictureBytes &&
  strips.every(({ blob }) => blob.size <= LIMITS.stripBytes);

async function recode(blob, height, quality) {
  const bitmap = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bitmap.width, height);
  canvas.getContext("2d", { alpha: false }).drawImage(bitmap, 0, 0);
  bitmap.close();
  return canvas.convertToBlob({ type: "image/jpeg", quality });
}

function readPixels(bitmap) {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(bitmap, 0, 0);
  return context.getImageData(0, 0, bitmap.width, bitmap.height);
}

async function base64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary);
}

/**
 * @param page `call(name, input)` runs a step of page-agent.js in the page.
 * @param photograph resolves to an ImageBitmap of the window. It throws
 *   `LongPageStopped("switched")` when the page is no longer in front.
 */
export async function captureLongPage({
  page,
  photograph,
  quote = false,
  onProgress = () => {},
}) {
  const deadline = Date.now() + TIMES.whole;
  const call = (name, input, ms = TIMES.page) =>
    within(page.call(name, input), ms);
  let lastPhoto = 0;

  async function photo() {
    const wait = lastPhoto + TIMES.betweenPhotos - Date.now();
    if (wait > 0) await sleep(wait);
    lastPhoto = Date.now();
    return within(photograph(), TIMES.photo);
  }

  const start = await call("start", { quote });
  const { scale, width: viewportWidth, key } = start;
  function sameWindow(now) {
    if (!now.visible) throw new LongPageStopped("switched");
    if (now.pinch !== 1) throw new LongPageStopped("zoomed");
    if (
      now.key !== key ||
      now.width !== viewportWidth ||
      now.height !== start.height ||
      now.scale !== scale
    )
      throw new LongPageStopped("changed");
  }
  sameWindow(start);

  const warnings = [];
  const warn = (code, y) => {
    if (!warnings.some((warning) => warning.code === code))
      warnings.push({ code, ...(y > 0 && { y: Math.round(y) }) });
  };
  const wanted = Math.max(PAGE_POINTS, (start.quoteBottom ?? 0) + QUOTE_MARGIN);
  onProgress(0);
  if (!start.panel)
    sameWindow(
      await call(
        "wake",
        { until: wanted, limit: TIMES.wake },
        TIMES.wake + TIMES.page,
      ),
    );

  let strips;
  let rasterWidth;
  let rowsAllowed;
  const kept = [];
  const steppedBack = new Set();
  let pageHeight = start.pageHeight;

  /**
   * One screen whose picture shows its words, or why there isn't one. The
   * reasons: "covered", or "mismatch" after a few tries.
   */
  async function takeScreen(requested, first) {
    const previous = kept.at(-1);
    let differing;
    for (let attempt = 0; attempt < TRIES; attempt++) {
      if (attempt) await sleep(250 * attempt);
      const read = await call("at", {
        y: requested,
        first,
        wait: TIMES.pictures,
      });
      sameWindow(read);
      if (read.covered && !first) return { stopped: "covered" };
      const bitmap = await photo();
      const after = await call("check", { first });
      sameWindow(after);
      if (
        Math.abs(bitmap.width - viewportWidth * scale) >= scale + 1 ||
        bitmap.width > LIMITS.stripSide
      )
        throw new LongPageStopped("failed");
      if (rasterWidth !== undefined && bitmap.width !== rasterWidth)
        throw new LongPageStopped("changed");
      const moved = new Set(after.moved);
      if (
        after.late ||
        Math.abs(after.scrollY - read.scrollY) > 0.5 ||
        moved.size > Math.max(3, read.words.length * 0.05)
      )
        continue;

      const image = readPixels(bitmap);
      const compared = compareWords(read.words, scale, image);
      if (compared.verdict === "mismatch") continue;
      // Words that moved, or have faded from the picture, aren't on it.
      const words = read.words.filter(
        (_word, index) => compared.ink[index] && !moved.has(index),
      );

      const shift = previous
        ? (shiftSince(previous, words, read.scrollY) ?? previous.shift)
        : 0;
      const shiftRows = Math.round(shift * scale);
      let top = Math.round(read.scrollY * scale) - shiftRows;
      const screen = {
        words: words.map((word) => ({
          ...word,
          pageY: word.y + top / scale,
        })),
        shift: shiftRows / scale,
        requested,
        scrollY: read.scrollY,
        top,
        end:
          top + Math.min(bitmap.height, Math.floor(read.limit * scale + 0.01)),
        bitmap,
        image,
        from: 0,
        read,
      };
      if (!previous) {
        return { screen };
      }

      // Chrome handed back the last photograph, though the page has scrolled.
      const stale = top !== previous.top && samePicture(previous.image, image);
      const from = Math.max(top, previous.from + 1, previous.top);
      const to = Math.min(previous.end, screen.end);
      if (top <= previous.top || to < from) {
        // The page ends here: nothing new came into view.
        if (top <= previous.top) return { stopped: "end" };
        continue;
      }
      if (stale) continue;
      const skip = [
        ...boxesOnPage(read.moving, top, scale),
        ...boxesOnPage(previous.read.moving, previous.top, scale),
      ];
      const compare = (offset) =>
        compareRows(previous.image, image, {
          firstTop: previous.top,
          secondTop: top + offset,
          from: Math.max(from, top + offset),
          to: Math.min(to, top + offset + image.height),
          skip,
        });
      let rows = compare(0);
      let overlap = judgeOverlap(rows);
      if (overlap === "mismatch")
        // Between whole pixels Chrome can round the scroll either way.
        for (const offset of [-1, 1]) {
          const nudged = compare(offset);
          if (judgeOverlap(nudged) !== "match") continue;
          top += offset;
          screen.top = top;
          screen.end += offset;
          for (const word of screen.words) word.pageY += offset / scale;
          rows = nudged;
          overlap = "match";
          break;
        }
      const spans = previous.words.map((word) => [
        word.pageY * scale,
        (word.pageY + word.height) * scale,
      ]);
      const start = Math.max(from, top);
      const join = chooseJoin(rows, start, spans, scale);
      screen.from = join.row;
      if (overlap !== "mismatch" && join.near < 0.02) return { screen };
      if (overlap === "unsure" && compared.verdict === "match")
        return { screen, differs: join.near >= 0.02 };
      // The words match this picture, but the one above has since changed.
      differing =
        compared.verdict === "match" ? { screen, differs: true } : undefined;
    }
    return differing ?? { stopped: "mismatch" };
  }

  let requested = 0;
  let target = 0;
  let stopped;
  for (;;) {
    if (Date.now() > deadline) break;
    const first = kept.length === 0;
    let taken;
    try {
      taken = await takeScreen(requested, first);
    } catch (error) {
      // One slow step late in a long page: keep what is already checked.
      if (error?.reason === "slow" && kept.length) {
        stopped = "mismatch";
        break;
      }
      throw error;
    }
    if (taken.stopped) {
      if (first) throw new LongPageStopped("mismatch");
      stopped = taken.stopped;
      break;
    }
    const { screen } = taken;
    if (taken.differs) {
      // Often a picture that was still fading in above. Take that one again.
      if (kept.at(-2)?.image && !steppedBack.has(kept.length)) {
        steppedBack.add(kept.length);
        const redo = kept.pop();
        requested = redo.requested;
        continue;
      }
      warn("join_mismatch", screen.from / scale);
    }
    if (first) {
      rasterWidth = screen.bitmap.width;
      const height = Math.min(
        LIMITS.stripSide,
        Math.floor(LIMITS.stripPixels / rasterWidth),
      );
      const most = Math.floor(LIMITS.pixels / rasterWidth);
      const goal = Math.min(most, Math.round(wanted * scale));
      const strip = Math.min(
        height,
        Math.max(
          Math.round(STRIP_POINTS * scale),
          Math.ceil(goal / LIMITS.strips),
        ),
      );
      strips = new Strips(rasterWidth, strip);
      rowsAllowed = Math.min(goal, strip * LIMITS.strips);
      if (screen.read.covered || screen.read.buried) warn("page_covered");
    }
    pageHeight = screen.read.pageHeight;
    target = Math.min(
      rowsAllowed,
      Math.round((pageHeight - screen.shift) * scale),
    );
    screen.end = Math.min(screen.end, first ? rowsAllowed : target);
    if (!first && screen.end <= screen.from) break;
    if (!screen.read.pictures.ready)
      warn("pictures_loading", screen.read.pictures.y);
    strips.draw(screen.bitmap, screen.top, screen.from, screen.end);
    screen.bitmap.close();
    screen.bitmap = null;
    const above = kept.at(-1);
    if (above) above.to = screen.from;
    screen.to = screen.end;
    kept.push(screen);
    // The last two can still be compared or taken again. Drop older pixels.
    if (kept.length > 2) {
      kept.at(-3).image = null;
      await strips.settle(kept.at(-2).from);
    }
    onProgress(Math.min(0.99, screen.end / target));
    if (first && (start.panel || screen.read.covered || screen.read.buried))
      break;
    if (screen.read.buried) {
      stopped = "covered";
      break;
    }
    if (screen.end >= target) break;
    if (kept.reduce((sum, { words }) => sum + words.length, 0) > LIMITS.words)
      break;
    const view = Math.floor(screen.read.view * scale);
    const next =
      Math.round(screen.scrollY * scale) +
      (screen.end - screen.top) -
      Math.round(view * OVERLAP);
    const last = Math.ceil(pageHeight * scale) - view;
    const nextRow = Math.min(next, last);
    if (nextRow <= Math.round(screen.scrollY * scale)) break;
    // Whole pixels at any zoom: a half-pixel scroll would blur every strip.
    requested = nextRow / scale;
  }

  const { orders, quoteBottom } = await call("order");
  await call("restore");

  let rows = kept.at(-1).to;
  if (stopped === "covered") warn("page_covered", rows / scale);
  if (stopped === "mismatch") warn("stopped_early", rows / scale);
  if (start.panel) warn("inner_scroll");
  const text = readingOrder(kept, orders, {
    scale,
    width: rasterWidth,
    rows,
  });
  if (text.cut !== undefined) rows = text.cut;
  const pictures = await strips.finish(rows);
  while (!fits(pictures) && pictures.length > 1) {
    pictures.pop();
    rows = pictures.at(-1).top + pictures.at(-1).height;
  }
  if (!fits(pictures)) throw new LongPageStopped("failed");
  const { words, paragraphs } = numberParagraphs(
    text.words.filter((word) => word.y + word.height <= rows / scale),
  );
  if (rows / scale < pageHeight - kept.at(-1).shift - 2 && !start.panel)
    warn("page_longer_than_capture", rows / scale);
  if (quoteBottom !== null && quoteBottom > rows / scale + 1)
    warn("quote_below_capture");

  return {
    version: 1,
    viewportWidth,
    documentHeight: pageHeight,
    scale,
    raster: { width: rasterWidth, height: rows },
    strips: await Promise.all(
      pictures.map(async ({ top, height, blob }) => ({
        top,
        height,
        data: await base64(blob),
      })),
    ),
    paragraphs,
    words,
    warnings,
  };
}

const boxesOnPage = (boxes, top, scale) =>
  boxes.map((box) => ({
    left: Math.floor(box.left * scale) - 2,
    right: Math.ceil(box.right * scale) + 2,
    top: Math.floor(box.top * scale) + top - 2,
    bottom: Math.ceil(box.bottom * scale) + top + 2,
  }));

const hundredths = (value) => Math.round(value * 100) / 100;

/** Words from every screen, once each, in the page's own order. */
function readingOrder(screens, orders, { scale, width, rows }) {
  const found = [];
  for (const screen of screens) {
    // A word whose text the page has replaced keeps its place after the
    // word it followed.
    let order = 0;
    for (const word of screen.words) {
      order = orders[word.node] ?? order;
      const middle = (word.pageY + word.height / 2) * scale;
      if (middle < screen.from || middle >= screen.to) continue;
      found.push({ ...word, order });
    }
  }
  const once = new Set();
  const sorted = found
    .map((word, index) => ({ word, index }))
    .sort(
      (a, b) =>
        a.word.order - b.word.order ||
        (a.word.node === b.word.node
          ? a.word.offset - b.word.offset
          : a.index - b.index),
    )
    .map(({ word }) => word)
    .filter((word) => {
      if (once.has(wordKey(word))) return false;
      once.add(wordKey(word));
      return true;
    });

  const right = width / scale;
  let bottom = rows / scale;
  // Too much text to store: end the page above the words that don't fit.
  let cut;
  let count = 0;
  let bytes = 0;
  for (const word of [...sorted].sort((a, b) => a.pageY - b.pageY)) {
    count += Math.ceil(word.text.length / 1999);
    bytes += 150 + 3 * (word.text.length + word.before.length);
    if (count <= LIMITS.words && bytes <= LIMITS.wordBytes) continue;
    cut = Math.max(1, Math.floor(word.pageY * scale) - 1);
    bottom = cut / scale;
    break;
  }
  const words = [];
  let previous;
  for (const word of sorted) {
    if (cut !== undefined && word.pageY + word.height > bottom) continue;
    const x = hundredths(Math.max(0, word.x));
    const y = hundredths(Math.max(0, word.pageY));
    const boxWidth = hundredths(Math.min(word.x + word.width, right) - x);
    const boxHeight = hundredths(
      Math.min(word.pageY + word.height, bottom) - y,
    );
    if (!(boxWidth > 0) || !(boxHeight > 0)) continue;
    const newBlock = previous?.block !== word.block;
    let before = newBlock ? "\n" : word.before;
    if (newBlock && word.preserved)
      before = /\n/u.test(word.before) ? word.before : `\n${word.before}`;
    for (let at = 0; at < word.text.length;) {
      // The contract holds 2,000 characters a word. Never split a pair.
      let end = Math.min(word.text.length, at + 2000);
      if (end < word.text.length && /[\ud800-\udbff]/u.test(word.text[end - 1]))
        end--;
      words.push({
        text: word.text.slice(at, end),
        x,
        y,
        width: boxWidth,
        height: boxHeight,
        before: at > 0 ? "" : before.slice(-1000),
        rtl: word.rtl,
        block: word.block,
        rtlBlock: word.rtlBlock === true,
      });
      at = end;
    }
    previous = word;
  }
  return { words, cut };
}

function numberParagraphs(found) {
  const paragraphs = [];
  let block;
  const words = found.map(({ block: own, rtlBlock, ...word }, index) => {
    if (index === 0 || own !== block) paragraphs.push({ rtl: rtlBlock });
    block = own;
    return {
      ...word,
      before: index === 0 ? "" : word.before,
      paragraph: paragraphs.length - 1,
    };
  });
  return { words, paragraphs };
}
