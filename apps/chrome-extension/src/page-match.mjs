/**
 * Does a photograph of the window show the words that were read from the page?
 * Chrome can hand back an old picture when memory is short (#905), and words
 * must never be saved over it. Everything here works on plain RGBA pixels:
 * `{ data, width, height }`. Words are in points; `scale` is pixels per point.
 */

/** Total color difference, out of 765, that counts as a different pixel. */
const DIFFERENT = 60;

const distance = (data, a, b) =>
  Math.abs(data[a] - data[b]) +
  Math.abs(data[a + 1] - data[b + 1]) +
  Math.abs(data[a + 2] - data[b + 2]);

/** The most common color of a few rows or columns, as an index into `data`. */
function background({ data, width }, left, top, right, bottom) {
  const seen = new Map();
  const stepX = Math.max(1, Math.floor((right - left) / 12));
  const stepY = Math.max(1, Math.floor((bottom - top) / 12));
  let best;
  for (let y = top; y < bottom; y += stepY)
    for (let x = left; x < right; x += stepX) {
      const at = 4 * (y * width + x);
      const key =
        ((data[at] >> 3) << 10) |
        ((data[at + 1] >> 3) << 5) |
        (data[at + 2] >> 3);
      const entry = seen.get(key) ?? { at, count: 0 };
      entry.count++;
      seen.set(key, entry);
      if (!best || entry.count > best.count) best = entry;
    }
  return best?.at;
}

/** Whole pixels of a word's box, inside the picture. */
function pixels(word, scale, image) {
  return {
    left: Math.max(0, Math.floor(word.x * scale)),
    top: Math.max(0, Math.floor(word.y * scale)),
    right: Math.min(image.width, Math.ceil((word.x + word.width) * scale)),
    bottom: Math.min(image.height, Math.ceil((word.y + word.height) * scale)),
  };
}

/**
 * Whether something is drawn in the word's box, strongly enough to be this
 * word. Text that has faded away leaves less than a fifth of its contrast.
 */
export function hasInk(word, scale, image) {
  const box = pixels(word, scale, image);
  if (box.right <= box.left || box.bottom <= box.top) return false;
  const under = background(image, box.left, box.top, box.right, box.bottom);
  const { data, width } = image;
  let expected = 100;
  if (word.color) {
    const [r, g, b, alpha] = word.color;
    expected =
      (Math.abs(r - data[under]) +
        Math.abs(g - data[under + 1]) +
        Math.abs(b - data[under + 2])) *
      alpha;
    // The commonest color can be the letters themselves, in heavy type.
    if (expected < 30) expected = 100;
  }
  const enough = Math.max(18, Math.min(expected * 0.2, 90));
  let found = 0;
  const wanted = Math.max(
    1,
    Math.min(12, (box.right - box.left) * (box.bottom - box.top) * 0.005),
  );
  for (let y = box.top; y < box.bottom; y++)
    for (let x = box.left; x < box.right; x++)
      if (distance(data, 4 * (y * width + x), under) > enough)
        if (++found >= wanted) return true;
  return false;
}

/** Letters reach both ends of the box, so the word is as long as it should be. */
function fillsBox(word, scale, image) {
  const end = Math.min(word.width / 2, word.height * 0.45);
  return (
    hasInk({ ...word, width: end }, scale, image) &&
    hasInk({ ...word, x: word.x + word.width - end, width: end }, scale, image)
  );
}

/** How much of an area is drawn in nearly the color of `word`'s letters. */
function inLetterColor(word, area, { data, width }) {
  const [r, g, b] = word.color;
  let marks = 0;
  for (let y = area.top; y < area.bottom; y++)
    for (let x = area.left; x < area.right; x++) {
      const at = 4 * (y * width + x);
      if (
        Math.abs(data[at] - r) +
          Math.abs(data[at + 1] - g) +
          Math.abs(data[at + 2] - b) <
        90
      )
        marks++;
    }
  return marks / ((area.right - area.left) * (area.bottom - area.top));
}

/** Whether the space beside a word, up to its neighbor, is empty. */
function clearGap(left, right, scale, image) {
  const start = (left.x + left.width) * scale;
  // Beside a distant column, look only as far as a wide space.
  const size = Math.min(right.x * scale - start, left.height * 0.7 * scale);
  const area = {
    left: Math.max(0, Math.floor(start + size * 0.3)),
    // Skip the lower part, where an underline runs on between the words.
    top: Math.max(0, Math.floor((left.y + left.height * 0.15) * scale)),
    bottom: Math.min(
      image.height,
      Math.ceil((left.y + left.height * 0.75) * scale),
    ),
  };
  area.right = Math.min(
    image.width,
    Math.max(area.left + 1, Math.ceil(start + size * 0.7)),
  );
  if (area.right <= area.left || area.bottom <= area.top) return true;
  const under = background(image, area.left, area.top, area.right, area.bottom);
  let marks = 0;
  let lines = 0;
  for (let y = area.top; y < area.bottom; y++) {
    let row = 0;
    for (let x = area.left; x < area.right; x++)
      if (distance(image.data, 4 * (y * image.width + x), under) > DIFFERENT)
        row++;
    // A line drawn right across is a strike or a border, not a letter.
    if (row === area.right - area.left && lines < Math.max(2, 3 * scale))
      lines++;
    else marks += row;
  }
  const rows = area.bottom - area.top;
  if (marks <= (area.right - area.left) * rows * 0.04) return true;
  // Over a photograph no space is plain. It still holds no letters.
  if (!left.color || left.color[3] < 0.9) return false;
  const letters = inLetterColor(left, pixels(left, scale, image), image);
  return letters > 0.05 && inLetterColor(left, area, image) < letters / 4;
}

const MIN_PAIRS = 8;

/**
 * Compares words with a picture. In a true match nearly every word has ink and
 * the space beside it has none. A picture of another part of the page puts
 * letters in many of those spaces. `verdict` is "match", "mismatch", or
 * "unsure" when there is too little spaced text to tell.
 */
export function compareWords(words, scale, image) {
  const ink = words.map((word) => hasInk(word, scale, image));
  const bands = [0, 1, 2, 3].map(() => ({ good: 0, all: 0 }));
  for (let index = 1; index < words.length; index++) {
    const before = words[index - 1];
    const word = words[index];
    // Cells and cards on one line count too: each is a block of its own.
    if (
      Math.abs(word.y - before.y) > 1 ||
      Math.abs(word.height - before.height) > 1 ||
      (word.block === before.block && !word.before)
    )
      continue;
    const [left, right] = before.x < word.x ? [before, word] : [word, before];
    const gap = (right.x - left.x - left.width) * scale;
    if (gap < 1.4) continue;
    const middle = (word.y + word.height / 2) * scale;
    const band =
      bands[Math.min(3, Math.max(0, Math.floor((4 * middle) / image.height)))];
    band.all++;
    if (
      ink[index] &&
      ink[index - 1] &&
      fillsBox(left, scale, image) &&
      clearGap(left, right, scale, image)
    )
      band.good++;
  }
  const good = bands.reduce((sum, band) => sum + band.good, 0);
  const all = bands.reduce((sum, band) => sum + band.all, 0);
  const inked = ink.filter(Boolean).length;
  const score = all ? good / all : null;
  let verdict = "unsure";
  if (all >= MIN_PAIRS)
    verdict =
      score >= 0.75 &&
      bands.every((band) => band.all < MIN_PAIRS || band.good / band.all >= 0.5)
        ? "match"
        : "mismatch";
  else if (words.length >= 3 && inked < words.length * 0.5)
    verdict = "mismatch";
  return { verdict, score, pairs: all, inked, ink };
}

/**
 * How two pictures of overlapping parts of a page agree, row by row. Row `r`
 * of the result is page row `from + r`; `firstTop` and `secondTop` are the
 * page rows where the pictures start. `skip` holds boxes that never hold
 * still, such as a video, in pixels of the page.
 */
export function compareRows(
  first,
  second,
  { firstTop, secondTop, from, to, skip = [] },
) {
  const { width } = first;
  const rows = [];
  const step = Math.max(1, Math.floor(width / 480));
  for (let y = from; y < to; y++) {
    const a = 4 * (y - firstTop) * width;
    const b = 4 * (y - secondTop) * width;
    const moving = skip.filter((box) => y >= box.top && y < box.bottom);
    let bad = 0;
    let all = 0;
    let texture = 0;
    for (let x = 0; x < width; x += step) {
      if (moving.some((box) => x >= box.left && x < box.right)) continue;
      all++;
      const p = a + 4 * x;
      const q = b + 4 * x;
      if (
        Math.abs(first.data[p] - second.data[q]) +
          Math.abs(first.data[p + 1] - second.data[q + 1]) +
          Math.abs(first.data[p + 2] - second.data[q + 2]) >
        DIFFERENT
      )
        bad++;
      if (x >= step && distance(first.data, p, p - 4 * step) > DIFFERENT)
        texture++;
    }
    rows.push({ differ: all ? bad / all : 0, texture });
  }
  return rows;
}

const mean = (rows) =>
  rows.length
    ? rows.reduce((sum, row) => sum + row.differ, 0) / rows.length
    : 0;

/** The two pictures show the same thing, a different thing, or nothing much. */
export function judgeOverlap(rows) {
  if (rows.reduce((sum, row) => sum + row.texture, 0) < 40) return "unsure";
  // Different rows out of those that show anything at all: a mostly empty
  // overlap must not hide a line of text that is in the wrong place.
  const busy = rows.filter((row) => row.texture > 0 || row.differ > 0);
  const bad = busy.filter((row) => row.differ > 0.02).length / busy.length;
  return bad < 0.12 ? "match" : "mismatch";
}

/**
 * The best row to join two pictures: between lines of text, where both agree
 * for a few points either side. `spans` are the words' rows in the overlap.
 */
export function chooseJoin(rows, from, spans, scale) {
  const reach = Math.max(2, Math.round(6 * scale));
  let best;
  for (let index = rows.length; index >= 0; index--) {
    const row = from + index;
    const crossing = spans.filter(
      ([top, bottom]) => top < row - 0.5 && bottom > row + 0.5,
    ).length;
    const near = mean(rows.slice(Math.max(0, index - reach), index + reach));
    const cost = near * 1000 + crossing * 5;
    if (!best || cost < best.cost - 0.01) best = { row, cost, near, crossing };
    if (best.cost === 0) break;
  }
  return best;
}

/**
 * Whether the rows around a join agree, without a break, and show enough to
 * prove that both pictures are of the same place. What differs further off has
 * then changed on the page itself, as a slideshow does.
 */
export function agreesAround(rows, index, scale) {
  let start = Math.min(index, rows.length);
  let end = start;
  while (start > 0 && rows[start - 1].differ <= 0.02) start--;
  while (end < rows.length && rows[end].differ <= 0.02) end++;
  const run = rows.slice(start, end);
  return run.length >= 40 * scale && judgeOverlap(run) === "match";
}

/** A few thousand of a photograph's pixels: enough to know it again. */
export function fingerprint({ data, width, height }) {
  const step = 4 * 97;
  const colors = new Uint8Array(3 * Math.ceil(data.length / step));
  let texture = 0;
  for (let at = 0, to = 0; at < data.length; at += step, to += 3) {
    colors.set(data.subarray(at, at + 3), to);
    if (at && distance(data, at, at - step) > DIFFERENT) texture++;
  }
  return { colors, width, height, plain: texture === 0 };
}

/** Two fingerprints of the very same photograph, and not of a blank page. */
export function samePicture(first, second) {
  return (
    !first.plain &&
    first.width === second.width &&
    first.height === second.height &&
    first.colors.every(
      (value, index) => Math.abs(value - second.colors[index]) < 16,
    )
  );
}
