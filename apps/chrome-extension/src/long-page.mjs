import {
  agreedAbove,
  chooseJoin,
  compareRows,
  compareWords,
  fingerprint,
  hasInk,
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
  settle: 1_500,
  whole: 150_000,
};

/** Why nothing long was saved. The quick picture is never touched. */
export class LongPageStopped extends Error {
  constructor(reason) {
    super(reason);
    this.name = "LongPageStopped";
    /** "switched" | "changed" | "mismatch" | "slow" | "timeout" | "zoomed" | "failed" */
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

const wordKey = (word) => `${word.node}:${word.offset}:${word.text}`;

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

/** Two photographs of one place, apart from anything that never holds still. */
function samePlace(first, second, moving, scale) {
  if (first.width !== second.width || first.height !== second.height)
    return false;
  const rows = compareRows(first, second, {
    firstTop: 0,
    secondTop: 0,
    from: 0,
    to: first.height,
    skip: boxesOnPage(moving, 0, scale),
  });
  return rows.filter((row) => row.differ > 0.02).length < rows.length * 0.1;
}

/** Verify the words even if something elsewhere in the window is animating. */
function sameWordPixels(first, second, words, scale) {
  const { width, height } = first;
  if (width !== second.width || height !== second.height) return false;
  for (const word of words) {
    const left = Math.max(0, Math.floor(word.x * scale));
    const right = Math.min(width, Math.ceil((word.x + word.width) * scale));
    const top = Math.max(0, Math.floor(word.y * scale));
    const bottom = Math.min(height, Math.ceil((word.y + word.height) * scale));
    for (let y = top; y < bottom; y++) {
      const start = 4 * (y * width + left);
      const end = 4 * (y * width + right);
      for (let at = start; at < end; at++)
        if (first.data[at] !== second.data[at]) return false;
    }
  }
  return true;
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
  /** Rows above `row` are final. Their strips are encoded in the background. */
  settle(row) {
    for (const index of [...this.open.keys()])
      if ((index + 1) * this.height <= row) {
        const blob = this.encode(index, this.height, 0.92);
        // A failure is reported by `finish`, if the save gets that far.
        blob.catch(() => {});
        this.done.set(index, blob);
        this.open.delete(index);
      }
  }
  async finish(rows) {
    const strips = [];
    for (let index = 0; index * this.height < rows; index++) {
      const top = index * this.height;
      const height = Math.min(this.height, rows - top);
      let blob = await this.done.get(index);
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
 *   `LongPageStopped("switched")` when the page is no longer in front. It may
 *   call its argument as soon as the picture is taken, before it is decoded.
 * @param onTimeLimit tells the save window that the deadline left a partial page.
 * @param onQuoteMoved tells the save window that the quote was missed because it
 *   moved down the page after the length to save was chosen.
 * @param onPicturesComing tells the save window that a picture it stopped
 *   waiting for has begun to arrive, so another try can have it.
 * @param onRestored says the page is back with the reader; only encoding is left.
 * @param timings is filled with how long each stage took, numbers only.
 *   `screens` is made up of `read` (waiting for the page), `slot` (waiting for
 *   Chrome's limit), `photo` (of which `capture` is Chrome's part), `check`,
 *   `rest` (pauses before a retry) and `compare`, which is all that remains.
 *   `pageBoxes`, `pagePictures` and `pageWords` are spent inside the page, and
 *   can overlap the others. `early` counts the screens made ready in advance.
 */
export async function captureLongPage({
  page,
  photograph,
  quote = false,
  onProgress = () => {},
  onTimeLimit = () => {},
  onQuoteMoved = () => {},
  onPicturesComing = () => {},
  onRestored = () => {},
  timings = {},
}) {
  const deadline = Date.now() + TIMES.whole;
  const kept = [];
  const retaking = [];
  Object.assign(timings, {
    retries: 0,
    recoveries: 0,
    early: 0,
    encoding: 0,
  });
  /** Adds the time `run` takes to one of the timings. */
  async function timed(stage, run) {
    const from = Date.now();
    try {
      return await run();
    } finally {
      timings[stage] = (timings[stage] ?? 0) + Date.now() - from;
    }
  }
  function remaining() {
    const ms = deadline - Date.now();
    if (ms <= 0)
      throw new LongPageStopped(
        kept.length || retaking.length ? "timeout" : "slow",
      );
    return ms;
  }
  async function step(run, limit) {
    const ms = remaining();
    try {
      return await within(
        run(),
        Math.min(ms, limit),
        ms <= limit && (kept.length || retaking.length) ? "timeout" : "slow",
      );
    } finally {
      remaining();
    }
  }
  const call = (name, input, ms = TIMES.page) =>
    step(() => page.call(name, input), ms);
  const pause = (ms) => step(() => sleep(ms), Infinity);
  let lastPhoto = 0;
  /** What to do once the next photograph is taken, while it is decoded. */
  let whenTaken;

  async function photo() {
    const next = whenTaken;
    whenTaken = undefined;
    const wait = lastPhoto + TIMES.betweenPhotos - Date.now();
    if (wait > 0) await timed("slot", () => pause(wait));
    const from = Date.now();
    lastPhoto = from;
    let waiting = true;
    const taken = () => {
      if (!waiting) return;
      timings.capture = (timings.capture ?? 0) + Date.now() - from;
      next?.();
    };
    try {
      return await timed("photo", () =>
        step(() => photograph(taken), TIMES.photo),
      );
    } finally {
      waiting = false;
    }
  }

  const start = await timed("start", () => call("start", { quote }));
  const { scale, width: viewportWidth, key } = start;
  function sameWindow(now) {
    if (!now.visible) throw new LongPageStopped("switched");
    if (now.pinch !== 1) throw new LongPageStopped("zoomed");
    if (
      now.key !== key ||
      now.same === false ||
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
      await timed("scroll", () =>
        call(
          "wake",
          { until: wanted, limit: TIMES.wake },
          TIMES.wake + TIMES.page,
        ),
      ),
    );

  let strips;
  let rasterWidth;
  let rowsAllowed;
  const steppedBack = new Set();
  const photographs = [];
  let pageHeight = start.pageHeight;

  /** Where the screen below starts, when `rows` of this one are used. */
  function below(read, rows) {
    const view = Math.floor(read.view * scale);
    const from = Math.round(read.scrollY * scale);
    const next = from + rows - Math.round(Math.min(view * OVERLAP, rows / 2));
    const last = Math.ceil(read.pageHeight * scale) - view;
    const nextRow = Math.min(next, last);
    // Whole pixels at any zoom: a half-pixel scroll would blur every strip.
    return nextRow <= from ? undefined : nextRow / scale;
  }

  /** The next screen, made ready by the page while this one is compared. */
  let ahead;

  /** Scrolls to `y` and reads the words there, unless that is done already. */
  async function look(y, first) {
    const early = ahead;
    ahead = undefined;
    const read = await timed("read", async () => {
      if (early?.y === y && !first) {
        timings.early++;
        return early.read;
      }
      // The page does one thing at a time. Let it finish the unwanted screen.
      await early?.read.catch(() => {});
      return call("at", { y, first, wait: TIMES.pictures });
    });
    for (const [part, name] of [
      ["boxes", "pageBoxes"],
      ["pictures", "pagePictures"],
      ["words", "pageWords"],
    ])
      timings[name] = Math.round(
        (timings[name] ?? 0) + (read.took?.[part] ?? 0),
      );
    return read;
  }

  /**
   * Whether the page still stands as it was read, now that it has been
   * photographed. If so it goes on to the next screen at once: comparing this
   * one needs only its picture and its words. If that comparison fails, the
   * page is brought back here.
   */
  async function examine(read, requested, first) {
    const after = await call("check", { first });
    sameWindow(after);
    const lowest = read.pageHeight - read.view;
    const steady =
      !after.late &&
      Math.abs(after.scrollY - read.scrollY) <= 0.5 &&
      after.moved.length <= Math.max(12, read.words.length * 0.25) &&
      // Otherwise someone else scrolled: not where this screen should be.
      Math.abs(read.scrollY - Math.min(requested, lowest)) <= 2;
    if (steady) goOn(read);
    return { after, steady };
  }

  function goOn(read) {
    const above = kept.at(-1);
    // The first screen, and one compared under fixed boxes, can need a second
    // photograph of the same place.
    if (!above || above.read.fixed.length || read.buried) return;
    const rows = Math.floor(read.limit * scale + 0.01);
    const shiftRows = Math.round(above.shift * scale);
    const end = Math.round(read.scrollY * scale) - shiftRows + rows;
    const bottom = Math.round(read.pageHeight * scale) - shiftRows;
    if (end >= Math.min(rowsAllowed, bottom)) return;
    const y = below(read, rows);
    if (y === undefined) return;
    const next = call("at", { y, first: false, wait: TIMES.pictures });
    next.catch(() => {});
    ahead = { y, read: next };
  }

  /**
   * One screen whose picture shows its words, or why there isn't one. The
   * reasons: "covered", or "mismatch" after a few tries.
   */
  async function takeScreen(requested, first) {
    const previous = kept.at(-1);
    let differing;
    /** The last picture that didn't join, to see whether the page rests now. */
    let unjoined;
    for (let attempt = 0; attempt < TRIES; attempt++) {
      if (attempt) {
        timings.retries++;
        // Come back first, so that the pause is spent on this screen.
        if (ahead) sameWindow(await look(requested, first));
        await timed("rest", () => pause(250 * attempt));
      }
      const read = await look(requested, first);
      sameWindow(read);
      if (read.covered && !first) return { stopped: "covered" };
      let examined;
      const examineOnce = () => {
        if (!examined) {
          examined = examine(read, requested, first);
          // Awaited below, unless the photograph fails first.
          examined.catch(() => {});
        }
        return examined;
      };
      whenTaken = examineOnce;
      const bitmap = await photo();
      const { after, steady } = await timed("check", examineOnce);
      if (
        Math.abs(bitmap.width - viewportWidth * scale) >= scale + 1 ||
        bitmap.width > LIMITS.stripSide
      )
        throw new LongPageStopped("failed");
      if (rasterWidth !== undefined && bitmap.width !== rasterWidth)
        throw new LongPageStopped("changed");
      if (!steady) continue;
      const moved = new Set(after.moved);

      const image = readPixels(bitmap);
      // An earlier photograph again, though the page has scrolled since.
      const print = fingerprint(image);
      const old = photographs.some(
        (taken) =>
          Math.abs(taken.scrollY - read.scrollY) > 1 &&
          samePicture(taken.print, print),
      );
      if (old) continue;
      photographs.push({ scrollY: read.scrollY, print });
      // A line that only reaches into the window is not in this picture. It is
      // read, checked and saved with the screen its middle is on.
      const inPicture = read.words.filter((word, index) => {
        const middle = (word.y + word.height / 2) * scale;
        return !moved.has(index) && middle >= 0 && middle < bitmap.height;
      });
      // Nor is one that has faded out under "Read more".
      const still = inPicture.filter(
        (word) => !word.veiled || hasInk(word, scale, image),
      );
      const compared = compareWords(still, scale, image);
      if (compared.verdict === "mismatch") continue;
      // Words that moved, or have faded from the picture, aren't on it.
      const words = still.filter((_word, index) => compared.ink[index]);

      const shiftRows = previous ? Math.round(previous.shift * scale) : 0;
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
        sure: compared.verdict === "match",
        from: 0,
        read,
      };
      if (!previous) {
        // Too little text to check this picture by, so ask Chrome for another.
        if (screen.sure) return { screen };
        const again = await photo();
        const same = samePlace(image, readPixels(again), read.moving, scale);
        again.close();
        if (same) return { screen };
        continue;
      }

      const from = Math.max(top, previous.from + 1, previous.top);
      const to = Math.min(previous.end, screen.end);
      if (top <= previous.top || to < from) {
        // The page ends here: nothing new came into view.
        if (top <= previous.top) return { stopped: "end" };
        continue;
      }
      const fixed = boxesOnPage(previous.read.fixed, previous.top, scale);
      const moving = [
        ...boxesOnPage(read.moving, top, scale),
        ...boxesOnPage(previous.read.moving, previous.top, scale),
      ];
      const skip = [...moving, ...fixed];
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
      if (overlap !== "match") {
        // Something may have arrived above and pushed the page down: the words
        // on both screens say how far. Between whole pixels Chrome can also
        // round the scroll either way. The pictures decide.
        const shift = shiftSince(previous, words, read.scrollY);
        const pushed =
          shift === null ? 0 : shiftRows - Math.round(shift * scale);
        for (const offset of [pushed, -1, 1, pushed - 1, pushed + 1]) {
          if (!offset) continue;
          const nudgedFrom = Math.max(from, top + offset);
          const nudgedTo = Math.min(previous.end, screen.end + offset);
          if (nudgedTo <= nudgedFrom) continue;
          const nudged = compareRows(previous.image, image, {
            firstTop: previous.top,
            secondTop: top + offset,
            from: nudgedFrom,
            to: nudgedTo,
            skip,
          });
          if (judgeOverlap(nudged) !== "match") continue;
          top += offset;
          screen.top = top;
          screen.end += offset;
          screen.shift = Math.round(read.scrollY * scale) / scale - top / scale;
          for (const word of screen.words) word.pageY += offset / scale;
          rows = nudged;
          overlap = "match";
          break;
        }
      }
      const spans = previous.words.map((word) => [
        word.pageY * scale,
        (word.pageY + word.height) * scale,
      ]);
      const start = Math.max(from, top);
      const join = chooseJoin(rows, start, spans, scale);
      screen.from = join.row;
      if (overlap !== "mismatch" && join.near < 0.02) {
        // A clean seam can hide disagreement under fixed furniture, and a
        // blank one proves nothing. Confirm this screen's words with the word
        // check or a second photograph before keeping them. Only the words
        // have to agree: something else on the page may be animating.
        const maskedWords = still.some((word) =>
          fixed.some(
            (box) =>
              word.x * scale < box.right &&
              (word.x + word.width) * scale > box.left &&
              word.y * scale + top < box.bottom &&
              (word.y + word.height) * scale + top > box.top,
          ),
        );
        if (
          !fixed.length ||
          compared.verdict === "match" ||
          (!maskedWords && overlap === "match")
        )
          return { screen };
        const again = await photo();
        const repeated = readPixels(again);
        again.close();
        if (sameWordPixels(image, repeated, still, scale)) return { screen };
        bitmap.close();
        continue;
      }
      if (overlap === "unsure" && compared.verdict === "match")
        return { screen, differs: join.near >= 0.02 };
      // Whether the page rests: this picture came out the same twice.
      const rests =
        unjoined !== undefined &&
        samePlace(unjoined, image, [], scale) &&
        sameWordPixels(unjoined, image, still, scale);
      unjoined = image;
      // Both show the same place, and something changed further down since the
      // last one. Join above that, so that all of it is from this picture.
      const agreed = fixed.length ? undefined : agreedAbove(rows, scale);
      if (agreed && (rests || compared.verdict === "match")) {
        screen.from = chooseJoin(agreed, start, spans, scale).row;
        return { screen };
      }
      // The words match this picture, but the one above has since changed.
      differing =
        compared.verdict === "match" ? { screen, differs: true } : undefined;
      // Another photograph would only show the same again.
      if (differing && rests) break;
    }
    return differing ?? { stopped: "mismatch" };
  }

  /** Back to the last screen that was checked, and time for the page to rest. */
  async function settle() {
    const last = kept.at(-1);
    if (last) sameWindow(await look(last.requested, kept.length === 1));
    await timed("rest", () => pause(TIMES.settle));
  }

  const screensFrom = Date.now();
  let requested = 0;
  let target = 0;
  let stopped;
  for (;;) {
    const first = kept.length === 0;
    let taken;
    try {
      taken = await takeScreen(requested, first);
      // One more round, checked the same way, before giving up on a screen.
      if (taken.stopped === "mismatch") {
        timings.recoveries++;
        await settle();
        taken = await takeScreen(requested, first);
      }
      remaining();
    } catch (error) {
      if (error?.reason === "timeout") {
        kept.push(...retaking.reverse());
        stopped = "timeout";
        break;
      }
      // One slow step late in a long page: keep what is already checked.
      if (error?.reason === "slow" && kept.length) {
        stopped = "mismatch";
        break;
      }
      throw error;
    }
    if (taken.stopped) {
      if (first) throw new LongPageStopped("mismatch");
      // The first picture was never proven, and the next doesn't agree with it.
      if (taken.stopped === "mismatch" && kept.length === 1 && !kept[0].sure) {
        if (steppedBack.has(0)) throw new LongPageStopped("mismatch");
        steppedBack.add(0);
        retaking.push(kept.pop());
        requested = 0;
        continue;
      }
      stopped = taken.stopped;
      break;
    }
    const { screen } = taken;
    if (taken.differs) {
      // Often a picture that was still fading in above. Take that one again.
      const above = kept.length === 1 || kept.at(-2)?.image;
      if (above && !steppedBack.has(kept.length)) {
        steppedBack.add(kept.length);
        const redo = kept.pop();
        retaking.push(redo);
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
    retaking.length = 0;
    // The last two can still be compared or taken again. Drop older pixels.
    if (kept.length > 2) {
      kept.at(-3).image = null;
      strips.settle(kept.at(-2).from);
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
    const next = below(screen.read, screen.end - screen.top);
    if (next === undefined) break;
    requested = next;
  }

  timings.screens = Date.now() - screensFrom;
  timings.screenCount = kept.length;
  timings.compare = ["read", "slot", "photo", "check", "rest"].reduce(
    (left, stage) => left - (timings[stage] ?? 0),
    timings.screens,
  );

  // Finalize the screens already checked, even after capture time runs out.
  const { orders, quoteBottom, coming } = await timed("restore", async () => {
    const found = await within(page.call("order"), TIMES.page);
    await within(page.call("restore"), TIMES.page);
    return found;
  });
  if (coming) onPicturesComing();
  onRestored();
  const encodingFrom = Date.now();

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
  if (quoteBottom !== null && quoteBottom > rows / scale + 1) {
    warn("quote_below_capture");
    if (quoteBottom > (start.quoteBottom ?? 0) + 1) onQuoteMoved();
  }
  if (stopped === "timeout") onTimeLimit();

  const encoded = await Promise.all(
    pictures.map(async ({ top, height, blob }) => ({
      top,
      height,
      data: await base64(blob),
    })),
  );
  timings.encoding += Date.now() - encodingFrom;

  return {
    version: 1,
    viewportWidth,
    documentHeight: pageHeight,
    scale,
    raster: { width: rasterWidth, height: rows },
    strips: encoded,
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
  for (const screen of screens)
    for (const word of screen.words) {
      const middle = (word.pageY + word.height / 2) * scale;
      if (middle >= screen.from && middle < screen.to) found.push(word);
    }
  // A list that reuses its rows shows the same text node in several places.
  const places = new Map();
  const reused = new Set();
  const once = found.filter((word) => {
    const id = wordKey(word);
    const seen = places.get(id);
    if (seen === undefined) places.set(id, word.pageY);
    else if (Math.abs(seen - word.pageY) < 3) return false;
    else reused.add(word.node);
    return true;
  });
  // A word whose row has gone since keeps its place after the one before it.
  let order = 0;
  const sorted = once
    .map((word, index) => {
      if (!reused.has(word.node)) order = orders[word.node] ?? order;
      return { word, index, order };
    })
    .sort(
      (a, b) =>
        a.order - b.order ||
        (a.word.node === b.word.node && !reused.has(a.word.node)
          ? a.word.offset - b.word.offset
          : a.index - b.index),
    )
    .map(({ word }) => word);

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
