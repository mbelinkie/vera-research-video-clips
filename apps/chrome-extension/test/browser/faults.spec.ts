import type { Page, Worker } from "@playwright/test";
import {
  accepted,
  codes,
  expect,
  joined,
  judge,
  test,
  withFaults,
  wordsOn,
  type Fault,
} from "./harness.ts";

/** Chrome, short of memory, handing back the photograph before this one. */
const oldPictures = (worker: Worker, from: number, count: number) =>
  worker.evaluate(
    ([first, many]) => {
      const { chrome } = globalThis as any;
      const real = chrome.tabs.captureVisibleTab.bind(chrome.tabs);
      let taken = 0;
      let last: string;
      chrome.tabs.captureVisibleTab = async (...input: unknown[]) => {
        taken++;
        if (taken >= first! && taken < first! + many!) return last;
        last = await real(...input);
        return last;
      };
    },
    [from, count],
  );

const NEVER_CHECK: Fault[] = [
  [
    "src/page-match.mjs",
    "return { verdict, score, pairs: all, inked, ink };",
    'return { verdict: "match", score, pairs: all, inked, ink: ink.map(() => true) };',
  ],
  [
    "src/page-match.mjs",
    'return bad < 0.12 ? "match" : "mismatch"',
    'return "match"',
  ],
  ["src/long-page.mjs", "join.near < 0.02) {", "join.near < 2) {"],
  ["src/long-page.mjs", "if (old) continue;", ""],
];

test("an old picture is taken again", async ({ lab }) => {
  const page = await lab.open("zoom");
  await oldPictures(lab.worker, 2, 2);
  const saved = accepted(await lab.capture(page));
  const { wrong, missing } = await judge(saved, await wordsOn(page));
  expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
  expect(codes(saved)).toEqual([]);
});

test("the page gets the next screen ready while one is compared", async ({
  lab,
}) => {
  const page = await lab.open("long");
  const outcome = await lab.capture(page);
  const saved = accepted(outcome);
  // Never the first two. A hiccup may cost another one or two.
  const { early, screenCount } = outcome.timings!;
  expect(early).toBeGreaterThan(screenCount! / 2);
  const { wrong, missing } = await judge(saved, await wordsOn(page));
  expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
});

test("old pictures that keep coming stop the save there, and it says so", async ({
  lab,
}) => {
  const page = await lab.open("long");
  await oldPictures(lab.worker, 4, 1000);
  const saved = accepted(await lab.capture(page));
  const { wrong, missing } = await judge(saved, await wordsOn(page));
  expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
  expect(codes(saved)).toEqual(["page_longer_than_capture", "stopped_early"]);
  expect(saved.raster.height).toBeLessThan(2500);
});

// The first screen and two more take one picture each. The fourth screen
// gets an old one on every try of its first round.
test("a screen that keeps mismatching is recovered from", async ({ lab }) => {
  const page = await lab.open("long");
  await oldPictures(lab.worker, 4, 4);
  const saved = accepted(await lab.capture(page));
  const { wrong, missing } = await judge(saved, await wordsOn(page));
  expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
  expect(codes(saved)).toEqual(["page_longer_than_capture"]);
  expect(saved.raster.height).toBe(8000);
});

test("control: without going back, those pictures end the save there", async () => {
  await withFaults(
    [
      [
        "src/long-page.mjs",
        'if (taken.stopped === "mismatch") {\n        timings',
        "if (false) {\n        timings",
      ],
    ],
    async (broken) => {
      const page = await broken.open("long");
      await oldPictures(broken.worker, 4, 4);
      const saved = accepted(await broken.capture(page));
      expect(codes(saved)).toContain("stopped_early");
      expect(saved.raster.height).toBeLessThan(2500);
    },
  );
});

/** How often the page was sent far back up: once by a walk, once at the end. */
async function longWaysBack(lab: { capture: (page: Page) => any }, page: Page) {
  await page.evaluate(() => {
    const places: number[] = [];
    Object.assign(window, { places });
    addEventListener("scroll", () => places.push(scrollY));
  });
  accepted(await lab.capture(page));
  await page.waitForTimeout(300);
  return page.evaluate(() =>
    (window as unknown as { places: number[] }).places.reduce(
      (count, y, index, all) =>
        count + (index > 0 && all[index - 1]! - y > 2000 ? 1 : 0),
      0,
    ),
  );
}

test("a page with nothing left to load is not scrolled first", async ({
  lab,
}) => {
  expect(await longWaysBack(lab, await lab.open("long"))).toBe(1);
});

test("control: told it may load more, the same page is scrolled first", async () => {
  await withFaults(
    [
      [
        "page-agent.js",
        "if (!mayLoadMore()) return identity();",
        "void mayLoadMore;",
      ],
    ],
    async (broken) => {
      expect(await longWaysBack(broken, await broken.open("long"))).toBe(2);
    },
  );
});

test("a script, or a picture still to load, gets the page scrolled first", async ({
  lab,
}) => {
  const scripted = await lab.open("long");
  await scripted.addScriptTag({ content: "void 0;" });
  expect(await longWaysBack(lab, scripted)).toBe(2);

  const lazy = await lab.open("long");
  await lazy.evaluate(() => {
    const image = new Image(600, 300);
    image.loading = "lazy";
    image.src = "/slow.svg?lazy";
    image.style.display = "block";
    document.body.append(image);
  });
  expect(await longWaysBack(lab, lazy)).toBe(2);
});

/** A box that opens once the page is well down, and stays. */
async function boxOnTheWay(page: Page) {
  await page.addScriptTag({
    content: `
      const box = document.createElement("div");
      box.textContent = "Subscribe";
      box.hidden = true;
      box.style.cssText = "position:fixed;inset:0;background:#fff";
      document.body.append(box);
      window.lowest = 0;
      addEventListener("scroll", () => {
        window.lowest = Math.max(window.lowest, scrollY);
        if (scrollY > 2500) box.hidden = false;
      });`,
  });
}
const lowest = (page: Page) =>
  page.evaluate(() => (window as unknown as { lowest: number }).lowest);

test("the walk down notices a box that the page adds on the way", async ({
  lab,
}) => {
  const page = await lab.open("long");
  await boxOnTheWay(page);
  await lab.capture(page);
  expect(await lowest(page)).toBeLessThan(4000);
});

test("control: without looking again, the walk goes on past the box", async () => {
  await withFaults(
    [
      [
        "page-agent.js",
        "look ? heldBoxes().blocked : scrollLocked()",
        "scrollLocked()",
      ],
    ],
    async (broken) => {
      const page = await broken.open("long");
      await boxOnTheWay(page);
      await broken.capture(page);
      expect(await lowest(page)).toBeGreaterThan(6000);
    },
  );
});

test("a first picture of another place saves nothing long", async ({ lab }) => {
  const page = await lab.open("long");
  await lab.worker.evaluate(async () => {
    const { chrome } = globalThis as any;
    const [tab] = await chrome.tabs.query({ active: true });
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => scrollTo(0, 777),
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const old = await chrome.tabs.captureVisibleTab({ format: "png" });
    chrome.tabs.captureVisibleTab = async () => old;
  });
  expect((await lab.capture(page)).stopped).toBe("mismatch");
});

test("control: unchecked, old pictures put words in the wrong place", async () => {
  await withFaults(NEVER_CHECK, async (broken) => {
    const page = await broken.open("zoom");
    await oldPictures(broken.worker, 2, 1);
    const outcome = await broken.capture(page);
    const { wrong } = await judge(outcome.page!, await wordsOn(page));
    expect(wrong).toBeGreaterThan(20);
  });
});

/** Rows of a late picture that aren't its final color. */
async function unfinishedRows(page: Page, saved: ReturnType<typeof accepted>) {
  const raster = await joined(saved);
  const boxes = await page.evaluate(() =>
    [...document.querySelectorAll("img")].map((image) => {
      const { top, bottom } = image.getBoundingClientRect();
      return { top: top + scrollY, bottom: bottom + scrollY };
    }),
  );
  let rows = 0;
  for (const { top, bottom } of boxes)
    for (let y = Math.ceil(top) + 3; y < bottom - 3; y++) {
      const [r, g, b] = raster.at(500, y);
      if (Math.abs(r - 200) + Math.abs(g - 30) + Math.abs(b - 90) > 24) rows++;
    }
  return { rows, pictures: boxes.length };
}

test("pictures that arrive late and fade in leave no join", async ({ lab }) => {
  const page = await lab.open("late");
  const saved = accepted(await lab.capture(page));
  const { wrong, missing } = await judge(saved, await wordsOn(page));
  expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
  expect(await unfinishedRows(page, saved)).toEqual({ rows: 0, pictures: 2 });
  expect(codes(saved)).toEqual([]);
});

test("control: without waiting, the fade is in the picture", async () => {
  await withFaults(
    [
      [
        "page-agent.js",
        "const end = performance.now() + limit;\n    let before",
        "return { ready: true };\n    const end = 0;\n    let before",
      ],
      ["page-agent.js", "    finishMotion();\n", ""],
      ["page-agent.js", "        await sleep(80);\n".slice(2), ""],
      ...NEVER_CHECK,
    ],
    async (broken) => {
      const page = await broken.open("late");
      const outcome = await broken.capture(page);
      const { rows } = await unfinishedRows(page, outcome.page!);
      expect(rows).toBeGreaterThan(20);
    },
  );
});

const switchTabs = (worker: Worker, after: number) =>
  worker.evaluate((ms) => {
    const { chrome } = globalThis as any;
    setTimeout(async () => {
      const [front] = await chrome.tabs.query({ active: true });
      const other = await chrome.tabs.create({ url: "about:blank" });
      // Back again at once: a quick look elsewhere counts too.
      setTimeout(() => {
        chrome.tabs.update(front.id, { active: true });
        chrome.tabs.remove(other.id);
      }, 60);
    }, ms);
  }, after);

/**
 * A quick look at another tab, over before the second photograph. The capture
 * asks whether its tab is in front around each photograph, so a look timed by
 * the clock can be caught by that too. This one never is.
 */
const lookBetweenPhotographs = (worker: Worker) =>
  worker.evaluate(() => {
    const env = globalThis as any;
    const { chrome } = env;
    const real = chrome.tabs.get.bind(chrome.tabs);
    let asked = 0;
    env.looks = 0;
    chrome.tabs.get = async (id: number) => {
      // Asked before and after the first photograph, then before the second.
      if (++asked === 3) {
        const other = await chrome.tabs.create({ url: "about:blank" });
        await new Promise((resolve) => setTimeout(resolve, 60));
        await chrome.tabs.update(id, { active: true });
        await chrome.tabs.remove(other.id);
        env.looks++;
      }
      return real(id);
    };
  });
const looks = (worker: Worker) =>
  worker.evaluate(() => (globalThis as any).looks as number);

test("a quick look at another tab between photographs stops the save", async ({
  lab,
}) => {
  const page = await lab.open("zoom");
  await lookBetweenPhotographs(lab.worker);
  expect((await lab.capture(page)).stopped).toBe("switched");
  expect(await looks(lab.worker)).toBe(1);
});

test("switching tabs stops the save and puts the page back", async ({
  lab,
}) => {
  const page = await lab.open("long");
  await page.evaluate(() => scrollTo(0, 432));
  await switchTabs(lab.worker, 4000);
  expect((await lab.capture(page)).stopped).toBe("switched");
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(432);
  expect(
    await page.evaluate(() => document.documentElement.hasAttribute("style")),
  ).toBe(false);
});

// Three seconds in, during the save.
const minimizeSoon = (worker: Worker) =>
  worker.evaluate(() => {
    const { chrome } = globalThis as any;
    const real = chrome.windows.get.bind(chrome.windows);
    setTimeout(() => {
      chrome.windows.get = async (id: number) => ({
        ...(await real(id)),
        state: "minimized",
      });
    }, 3000);
  });

// A window under another one tells the page it is hidden.
const coverSoon = (worker: Worker) =>
  worker.evaluate(async () => {
    const { chrome } = globalThis as any;
    const [tab] = await chrome.tabs.query({ active: true });
    chrome.windows.get = async () => ({ state: "normal" });
    setTimeout(
      () =>
        chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () =>
            Object.defineProperty(document, "visibilityState", {
              get: () => "hidden",
            }),
        }),
      3000,
    );
  });

test("a window that is covered or minimized stops the save", async ({
  lab,
}) => {
  const page = await lab.open("long");
  await minimizeSoon(lab.worker);
  expect((await lab.capture(page)).stopped).toBe("switched");

  // A window under another one tells the page it is hidden.
  const second = await lab.open("long");
  await second.evaluate(() => scrollTo(0, 300));
  await coverSoon(lab.worker);
  expect((await lab.capture(second)).stopped).toBe("switched");
  await expect.poll(() => second.evaluate(() => scrollY)).toBe(300);
});

test("control: unnoticed, a switched tab does not stop the save", async () => {
  await withFaults(
    [
      [
        "src/whole-page.mjs",
        "if (active.windowId === windowId && active.tabId !== tabId) switched = true;",
        "",
      ],
      ["src/long-page.mjs", "if (!now.visible)", "if (false)"],
    ],
    async (broken) => {
      const page = await broken.open("zoom");
      await lookBetweenPhotographs(broken.worker);
      expect((await broken.capture(page)).stopped).toBeUndefined();
      expect(await looks(broken.worker)).toBe(1);
    },
  );
});

test("control: unnoticed, a covered or minimized window does not stop the save", async () => {
  await withFaults(
    [
      ["src/whole-page.mjs", 'frame.state === "minimized"', "false"],
      ["src/long-page.mjs", "if (!now.visible)", "if (false)"],
    ],
    async (broken) => {
      for (const soon of [minimizeSoon, coverSoon]) {
        const page = await broken.open("long");
        await soon(broken.worker);
        expect((await broken.capture(page)).stopped).toBeUndefined();
      }
    },
  );
});

test("a box over the page: the first screen only, and the box stays", async ({
  lab,
}) => {
  const page = await lab.open("paywall");
  const before = await page.evaluate(() => document.documentElement.outerHTML);
  const saved = accepted(await lab.capture(page));
  expect(codes(saved)).toContain("page_covered");
  expect(saved.raster.height).toBeLessThanOrEqual(800);
  // Only the box itself can be read, so only its words are saved.
  expect(saved.words.map(({ text }) => text)).toEqual(["Subscribe"]);
  const raster = await joined(saved);
  expect(raster.at(500, 330)).toEqual([255, 255, 255]);
  expect(await page.evaluate(() => document.documentElement.outerHTML)).toBe(
    before,
  );
});

test("a box that opens further down stops the save there", async ({ lab }) => {
  const page = await lab.open("late-paywall");
  const saved = accepted(await lab.capture(page));
  expect(codes(saved)).toEqual(["page_covered", "page_longer_than_capture"]);
  expect(saved.raster.height).toBeGreaterThan(800);
  expect(saved.raster.height).toBeLessThan(3000);
  const { wrong } = await judge(saved, await wordsOn(page));
  expect(wrong).toBe(0);
  await expect(page.locator("#box")).toBeVisible();
});

test("control: an unnoticed box is scrolled past", async () => {
  await withFaults(
    [
      ["page-agent.js", "blocked: blocked || scrollLocked()", "blocked: false"],
      ["page-agent.js", "read.under > 20 &&", "false &&"],
    ],
    async (broken) => {
      const outcome = await broken.capture(await broken.open("paywall"));
      expect(outcome.page!.raster.height).toBeGreaterThan(2000);
    },
  );
});

test("a page that scrolls inside a panel: the first screen, and it says so", async ({
  lab,
}) => {
  const page = await lab.open("panel");
  await page.evaluate(() => panel.scrollTo(0, 640));
  const saved = accepted(await lab.capture(page));
  expect(codes(saved)).toEqual(["inner_scroll"]);
  expect(await page.evaluate(() => panel.scrollTop)).toBe(640);
  await page.evaluate(() => panel.scrollTo(0, 0));
  const { wrong, missing } = await judge(saved, await wordsOn(page));
  expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });

  // Control: unnoticed, it is mistaken for a page someone locked.
  await withFaults(
    [["page-agent.js", "return best?.element ?? null;", "return null;"]],
    async (broken) => {
      const outcome = await broken.capture(await broken.open("panel"));
      expect(codes(outcome.page!)).not.toContain("inner_scroll");
    },
  );
});
declare const panel: HTMLElement;

/** Everything about the page that someone could notice afterwards. */
const everything = (page: Page) =>
  page.evaluate(() => ({
    html: document.documentElement.outerHTML,
    x: scrollX,
    y: scrollY,
    selected: String(getSelection()),
    direction: (() => {
      const { anchorOffset, focusOffset } = getSelection()!;
      return [anchorOffset, focusOffset];
    })(),
    playing: document.getAnimations().map(({ playState }) => playState),
  }));

async function disturbed(page: Page) {
  await page.evaluate(() => {
    scrollTo({ top: 1111, behavior: "instant" });
    const text = document.querySelectorAll("p")[5]!.firstChild!.firstChild!;
    getSelection()!.setBaseAndExtent(text, 3, text, 0);
  });
  return everything(page);
}

test("the page is put back exactly", async ({ lab }) => {
  const page = await lab.open("busy");
  const before = await disturbed(page);
  accepted(await lab.capture(page));
  await expect.poll(() => everything(page)).toEqual(before);
});

test("control: a header left changed is noticed", async () => {
  await withFaults(
    [
      [
        "page-agent.js",
        "      putBack(element, entry);\n",
        "      void entry;\n",
      ],
    ],
    async (broken) => {
      const page = await broken.open("busy");
      const before = await disturbed(page);
      await broken.capture(page);
      await page.waitForTimeout(300);
      expect((await everything(page)).html).not.toBe(before.html);
    },
  );
});
