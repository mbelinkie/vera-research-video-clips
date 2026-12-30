import {
  accepted,
  codes,
  expect,
  joined,
  judge,
  test,
  withFaults,
  wordsOn,
} from "./harness.ts";

const HEADER: [number, number, number] = [12, 60, 220];
const isHeader = ([r, g, b]: number[]) =>
  Math.abs(r! - HEADER[0]) +
    Math.abs(g! - HEADER[1]) +
    Math.abs(b! - HEADER[2]) <
  60;

test("a long article: 8,000 points, every word on its own picture", async ({
  lab,
}) => {
  const page = await lab.open("long");
  const saved = accepted(await lab.capture(page));
  const { wrong, missing } = await judge(saved, await wordsOn(page));
  expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
  expect(saved.raster).toEqual({ width: 1000, height: 8000 });
  expect(codes(saved)).toEqual(["page_longer_than_capture"]);
  // Copied text reads as the page does.
  const text = saved.words.map((word) => word.before + word.text).join("");
  const shown = await page.evaluate(() => document.body.innerText);
  expect(shown.replace(/\s+/gu, " ")).toContain(
    text.replace(/\s+/gu, " ").slice(0, -20),
  );
  expect(saved.words.filter(({ before }) => before === "\n").length).toBe(
    saved.paragraphs.length - 1,
  );
});

test("a right-to-left page", async ({ lab }) => {
  const page = await lab.open("rtl");
  const saved = accepted(await lab.capture(page));
  const { wrong, missing } = await judge(saved, await wordsOn(page));
  expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
  expect(saved.words.every(({ rtl }) => rtl)).toBe(true);
  expect(saved.paragraphs.every(({ rtl }) => rtl)).toBe(true);
  expect(codes(saved)).toEqual([]);
});

test("words that are not spaced", async ({ lab }) => {
  const page = await lab.open("japanese");
  const saved = accepted(await lab.capture(page));
  const { wrong, missing } = await judge(saved, await wordsOn(page));
  expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
  const [first] = saved.paragraphs.map((_paragraph, index) =>
    saved.words
      .filter(({ paragraph }) => paragraph === index)
      .map((word) => word.text)
      .join(""),
  );
  expect(first).toBe(await page.locator("p").first().innerText());
});

test("a sticky header and a floating menu appear once", async ({ lab }) => {
  const page = await lab.open("sticky");
  const saved = accepted(await lab.capture(page));
  const { wrong, missing, raster } = await judge(saved, await wordsOn(page));
  expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
  const rows = (picture: typeof raster) =>
    Array.from({ length: picture.height }, (_, y) => y).filter((y) =>
      [picture.at(190, y), picture.at(990, y)].some(isHeader),
    );
  expect(Math.max(...rows(raster))).toBeLessThan(80);
  for (const word of ["Masthead", "Menu"])
    expect(saved.words.filter(({ text }) => text === word)).toHaveLength(1);

  // Control: left stuck, the header is photographed on every screen.
  await withFaults(
    [
      ["src/long-page.mjs", "const OVERLAP = 0.25;", "const OVERLAP = 0.02;"],
      ["page-agent.js", 'position: "relative"', 'position: "sticky"'],
      [
        "page-agent.js",
        'top: "auto",\n        bottom',
        'top: "0px",\n        bottom',
      ],
      ["page-agent.js", "hide(leaveOut);", ""],
      ["page-agent.js", "      hide(late.fixed);\n", ""],
      ["page-agent.js", "held.fixed.length > 0", "false"],
      [
        "src/page-match.mjs",
        'return bad < 0.12 ? "match" : "mismatch"',
        'return "match"',
      ],
      ["src/long-page.mjs", "join.near < 0.02) {", "join.near < 2) {"],
    ],
    async (broken) => {
      const again = await broken.open("sticky");
      const outcome = await broken.capture(again);
      const picture = await joined(outcome.page!);
      expect(Math.max(...rows(picture))).toBeGreaterThan(500);
    },
  );
});

test("a bar along the bottom hides nothing", async ({ lab }) => {
  const page = await lab.open("bottombar");
  const saved = accepted(await lab.capture(page));
  const words = (await wordsOn(page)).filter(({ text }) => text !== "Cookies");
  const { wrong, missing, raster } = await judge(saved, words);
  expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
  for (let y = 0; y < raster.height; y += 20)
    expect(isHeader(raster.at(500, y))).toBe(false);
});

test("something arrives above and pushes the page down", async ({ lab }) => {
  const page = await lab.open("shifting");
  const saved = accepted(await lab.capture(page));
  const { wrong, missing } = await judge(saved, await wordsOn(page));
  expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
  expect(await page.evaluate(() => scrollY)).toBe(0);
});

test("a quote further down than 8,000 points is reached", async ({ lab }) => {
  const page = await lab.open("deep");
  const selectQuote = () =>
    getSelection()!.selectAllChildren(document.getElementById("quote")!);
  await page.evaluate(selectQuote);
  const saved = accepted(await lab.capture(page, { quote: true }));
  const { wrong, missing, raster } = await judge(saved, await wordsOn(page));
  expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
  const quote = saved.words.filter(({ text }) => text === "quoted");
  expect(quote).toHaveLength(1);
  expect(quote[0]!.y).toBeGreaterThan(8000);
  expect(codes(saved)).toEqual(["page_longer_than_capture"]);
  // The selection's own blue is not part of the page, and it is back now.
  const [r, , b] = raster.at(
    Math.round(quote[0]!.x + quote[0]!.width + 2),
    Math.round(quote[0]!.y + 10),
  );
  expect(b - r).toBeLessThan(40);
  expect(await page.evaluate(() => String(getSelection()))).toBe(
    "quoted words here",
  );
});

test("mixed directions get a box per word, and faded text is left out", async ({
  lab,
}) => {
  const page = await lab.open("mixed");
  type Box = { left: number; top: number; right: number; bottom: number };
  // What the browser itself draws for each letter of an element's text.
  const letters = (id: string) =>
    page.evaluate((element) => {
      const found: Box[] = [];
      const walk = document.createTreeWalker(
        document.getElementById(element)!,
        NodeFilter.SHOW_TEXT,
      );
      while (walk.nextNode()) {
        const node = walk.currentNode as Text;
        for (let at = 0; at < node.length; at++) {
          const range = document.createRange();
          range.setStart(node, at);
          range.setEnd(node, at + 1);
          if (!/\s/u.test(node.data[at]!)) {
            const { left, top, right, bottom } = range.getBoundingClientRect();
            found.push({ left, top, right, bottom });
          }
        }
      }
      return found;
    }, id);
  const wordsIn = (boxes: Box[], saved: ReturnType<typeof accepted>) =>
    saved.words.filter(
      (word) =>
        word.y >= boxes[0]!.top - 2 &&
        word.y + word.height <= boxes[0]!.bottom + 2,
    );
  const overlaps = (words: ReturnType<typeof wordsIn>) =>
    words.filter((a, index) =>
      words.some(
        (b, other) =>
          other > index &&
          a.x < b.x + b.width - 1.5 &&
          b.x < a.x + a.width - 1.5,
      ),
    ).length;

  const saved = accepted(await lab.capture(page));
  const line = wordsIn(await letters("mixed"), saved);
  expect(
    line
      .map((word) => word.before + word.text)
      .join("")
      .trim(),
  ).toBe("Call Noor نور الدين at pier 9 غدا مساء before noon.");
  expect(line.map(({ rtl }) => rtl)).toEqual(
    line.map(({ text }) => /\p{Script=Arabic}/u.test(text)),
  );
  expect(overlaps(line)).toBe(0);
  // Two Arabic words next to each other are drawn right to left.
  const at = (text: string) => line.find((word) => word.text === text)!.x;
  expect(at("نور")).toBeGreaterThan(at("الدين"));

  const arabicLine = wordsIn(await letters("mixed-rtl"), saved);
  expect(overlaps(arabicLine)).toBe(0);
  expect(saved.paragraphs[arabicLine[0]!.paragraph]!.rtl).toBe(true);
  expect(arabicLine.filter(({ rtl }) => !rtl).map(({ text }) => text)).toEqual([
    "Wren",
    "Okafor",
  ]);

  const run = wordsIn(await letters("joined"), saved);
  expect(run.map(({ text }) => text).join("")).toBe("prefixنورsuffix");
  expect(overlaps(run)).toBe(0);

  // Drawn in two places, with the next word between them.
  const apart = wordsIn(await letters("apart"), saved);
  expect(apart.map(({ text }) => text).sort()).toEqual(
    ["pre", "نور", "الدين", "after"].sort(),
  );
  expect(overlaps(apart)).toBe(0);

  const text = saved.words.map((word) => word.text).join(" ");
  expect(text).toContain("readable gray");
  for (const gone of ["vanished", "ghostly", "washed", "paint"])
    expect(text).not.toContain(gone);

  // Control: without the check of the picture, painted-over words are saved.
  await withFaults(
    [["src/long-page.mjs", "=> compared.ink[index]", "=> index >= 0"]],
    async (broken) => {
      const outcome = await broken.capture(await broken.open("mixed"));
      expect(outcome.page!.words.map((word) => word.text)).toContain("washed");
    },
  );

  // Control: with one box per word, that word lies over its neighbor.
  await withFaults(
    [["page-agent.js", "covered >= whole.right - whole.left - 1", "true"]],
    async (broken) => {
      const again = accepted(await broken.capture(await broken.open("mixed")));
      expect(overlaps(wordsIn(await letters("apart"), again))).toBeGreaterThan(
        0,
      );
    },
  );
});
