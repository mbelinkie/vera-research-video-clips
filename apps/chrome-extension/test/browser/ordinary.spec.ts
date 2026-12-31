import type { Page, Worker } from "@playwright/test";
import {
  accepted,
  codes,
  expect,
  joined,
  judge,
  onColor,
  test,
  withFaults,
  wordsOn,
} from "./harness.ts";

// Pages built the way ordinary sites are, from an independent attack on #905.
const textOf = (saved: ReturnType<typeof accepted>) =>
  saved.words.map((word) => word.before + word.text).join("");

test("a tall fixed sidebar leaves a sparse page complete", async ({ lab }) => {
  const page = await lab.open("sparse-sidebar");
  const saved = accepted(await lab.capture(page));
  expect(codes(saved)).toEqual([]);
  expect(saved.raster.height).toBe(saved.documentHeight);
  const { wrong, missing, found, raster } = await judge(
    saved,
    await wordsOn(page),
  );
  expect({ wrong, missing, found }).toEqual({
    wrong: 0,
    missing: 0,
    found: 16,
  });
  expect(raster.at(30, 100)[0]).toBeLessThan(40);
  expect(raster.at(30, 100)[2]).toBeGreaterThan(190);
  await expect(page.locator("#side")).toHaveCSS("opacity", "1");
});

test("control: comparing the fixed sidebar across screens interrupts the save", async () => {
  await withFaults(
    [
      [
        "src/long-page.mjs",
        "const skip = [...moving, ...fixed];",
        "const skip = moving;",
      ],
    ],
    async (broken) => {
      const page = await broken.open("sparse-sidebar");
      expect((await broken.capture(page)).stopped).toBe("mismatch");
    },
  );
});

test("a first-screen retry puts the fixed sidebar back", async () => {
  await withFaults(
    [
      [
        "src/long-page.mjs",
        "const previous = kept.at(-1);",
        'const previous = kept.at(-1); if (previous && !steppedBack.size) { await page.call("at", { y: requested, first, wait: 0 }); return { stopped: "mismatch" }; }',
      ],
    ],
    async (lab) => {
      const page = await lab.open("sparse-sidebar");
      const saved = accepted(await lab.capture(page));
      expect((await joined(saved)).at(30, 100)[2]).toBeGreaterThan(190);
      expect((await joined(saved)).at(30, 100)[0]).toBeLessThan(40);
    },
  );
});

test("a sparse sidebar keeps its shadow without extra captures", async ({
  lab,
}) => {
  const page = await lab.open("sparse-sidebar");
  await lab.worker.evaluate(() => {
    const env = globalThis as any;
    const real = env.chrome.tabs.captureVisibleTab.bind(env.chrome.tabs);
    env.sidebarPhotos = 0;
    env.chrome.tabs.captureVisibleTab = async (...args: unknown[]) => {
      const picture = await real(...args);
      env.sidebarPhotos++;
      return picture;
    };
  });
  const photos = () =>
    lab.worker.evaluate(() => (globalThis as any).sidebarPhotos as number);
  accepted(await lab.capture(page));
  const withoutShadow = await photos();
  await page.addStyleTag({ content: "#side { box-shadow: 45px 0 0 #222; }" });
  const saved = accepted(await lab.capture(page));
  const { wrong, missing, found, raster } = await judge(
    saved,
    await wordsOn(page),
  );
  expect({ wrong, missing, found }).toEqual({
    wrong: 0,
    missing: 0,
    found: 16,
  });
  expect(codes(saved)).toEqual([]);
  expect(raster.at(30, 100)[2]).toBeGreaterThan(190);
  expect(raster.at(Math.floor(raster.width / 4) + 15, 100)[0]).toBeLessThan(60);
  expect((await photos()) - withoutShadow).toBe(withoutShadow);
});

test("a stale picture under a transparent sidebar is taken again", async ({
  lab,
}) => {
  const page = await lab.open("sparse-sidebar");
  await page.addStyleTag({
    content: `
    html {background: repeating-linear-gradient(90deg, #fff 0 50px, #ddd 50px 100px, #888 100px 150px);}
    body {margin-left:0; background:none;}
    #side {background: linear-gradient(transparent, transparent); pointer-events:none;}
    section {width:190px;}
  `,
  });
  await lab.worker.evaluate(async () => {
    const { chrome } = globalThis as any;
    const [tab] = await chrome.tabs.query({ active: true });
    const real = chrome.tabs.captureVisibleTab.bind(chrome.tabs);
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () =>
        scrollTo(0, innerHeight - Math.round(innerHeight * 0.25) + 150),
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const stale = await real(tab.windowId, { format: "png" });
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => scrollTo(0, 0),
    });
    let calls = 0;
    chrome.tabs.captureVisibleTab = (...args: any[]) =>
      ++calls === 3 ? stale : real(...args);
  });
  const outcome = await lab.capture(page);
  const saved = accepted(outcome);
  const { wrong, missing, found } = await judge(saved, await wordsOn(page));
  expect({ wrong, missing, found }).toEqual({
    wrong: 0,
    missing: 0,
    found: 16,
  });
});

test("a bottom bar belongs in the picture when the page fits on one screen", async ({
  lab,
}) => {
  const page = await lab.open("short-bottombar");
  const saved = accepted(await lab.capture(page));
  expect(codes(saved)).toEqual([]);
  expect(saved.raster.height).toBe(await page.evaluate(() => innerHeight));
  expect(textOf(saved)).toContain("Cookies");
  const { wrong, missing, raster } = await judge(saved, await wordsOn(page));
  expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
  expect(raster.at(500, raster.height - 10)[0]).toBeLessThan(40);
  expect(raster.at(500, raster.height - 10)[2]).toBeGreaterThan(190);
});

test("control: trimming the first screen cuts off a one-screen bottom bar", async () => {
  await withFaults(
    [
      [
        "page-agent.js",
        "first && !covered && !state.panel && pageHeight() > viewHeight()",
        "first && !covered && !state.panel",
      ],
    ],
    async (broken) => {
      const page = await broken.open("short-bottombar");
      const saved = accepted(await broken.capture(page));
      expect(codes(saved)).toEqual(["page_longer_than_capture"]);
      expect(saved.raster.height).toBeLessThan(
        await page.evaluate(
          () => document.querySelector("#bar")!.getBoundingClientRect().top,
        ),
      );
      expect(textOf(saved)).not.toContain("Cookies");
    },
  );
});

for (const animated of [true, false])
  test(
    animated
      ? "a sparse page with a bottom bar and a running ticker saves to the end"
      : "control: the sparse bottom-bar page with the ticker hidden saves to the end",
    async ({ lab }) => {
      const page = await lab.open("sparse-bottombar-ticker");
      if (!animated)
        await page.locator("#ticker").evaluate((el) => el.remove());
      const saved = accepted(await lab.capture(page));
      expect(codes(saved)).toEqual([]);
      expect(saved.raster.height).toBe(saved.documentHeight);
      const { wrong, missing, found } = await judge(saved, await wordsOn(page));
      expect({ wrong, missing, found }).toEqual({
        wrong: 0,
        missing: 0,
        found: 5,
      });
    },
  );

test("a ticker doesn't stop the save when no word is under the bottom bar", async ({
  lab,
}) => {
  const page = await lab.open("sparse-bottombar-ticker");
  // Leaves the strip shared by the first two screens blank.
  await page.getByText("Pier", { exact: true }).evaluate((el) => el.remove());
  const saved = accepted(await lab.capture(page));
  expect(codes(saved)).toEqual([]);
  expect(saved.raster.height).toBe(saved.documentHeight);
  const { wrong, missing, found } = await judge(saved, await wordsOn(page));
  expect({ wrong, missing, found }).toEqual({ wrong: 0, missing: 0, found: 4 });
});

/** Saved to the end, with nothing to warn about. */
const WHOLE = [
  "news",
  "dark",
  "code",
  "fixed-background",
  "grain",
  "bootstrap-cards",
  "oklch-overlay",
  "hero-photo",
  "strike-one",
  "chat-newsletter",
  "js-ticker",
  "ticker-short",
  "marquee",
  "stacked-slides",
  "reveal",
  "shrinking-header",
  "table",
  "gallery",
  "shadow",
  "busy-thread",
  "csp",
  "css-zoom",
  "scrollspy",
  "wide",
];
for (const name of WHOLE)
  test(`whole: ${name}`, async ({ lab }) => {
    const page = await lab.open(`a-${name}`);
    await page.evaluate(() => scrollTo({ top: 400, behavior: "instant" }));
    const place = await page.evaluate(() => scrollY);
    const saved = accepted(await lab.capture(page));
    expect(codes(saved)).toEqual([]);
    expect(saved.raster.height).toBeGreaterThanOrEqual(
      saved.documentHeight - 2,
    );
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(place);
    // Headers stand where the save has them only at the top.
    await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
    await page.waitForTimeout(400);
    // Every word that has its own color and room to show it.
    if (!["dark", "code", "csp", "wide"].includes(name)) {
      const words = await wordsOn(page);
      // All of this page's words have a color. Its sidebar is saved where it
      // rests, a little above where it sticks, so places can't be compared.
      const judged = name === "news" ? saved : onColor(saved, words);
      const { wrong, missing } = await judge(judged, words);
      expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
    }
    expect(saved.words.length).toBeGreaterThan(name === "gallery" ? 11 : 200);
  });

/** The page still scrolls: the box is left out, and put back afterwards. */
for (const name of [
  "signin-soft-shade",
  "signin-blurred",
  "corner-signin",
  "center-cookies",
  "later-signin",
])
  test(`goes on past the box: ${name}`, async ({ lab }) => {
    const page = await lab.open(`a-${name}`);
    const saved = accepted(await lab.capture(page));
    expect(codes(saved)).not.toContain("page_covered");
    expect(codes(saved)).not.toContain("stopped_early");
    expect(saved.raster.height).toBeGreaterThanOrEqual(
      Math.min(8000, saved.documentHeight - 2),
    );
    const box = page.locator("#box");
    await expect(box).toBeVisible();
    expect(
      await box.evaluate((element) => {
        let opacity = 1;
        for (let at: Element | null = element; at; at = at.parentElement)
          opacity *= Number(getComputedStyle(at).opacity);
        return opacity;
      }),
    ).toBe(1);
    // Neither its words nor a gap where it stood.
    const text = textOf(saved);
    expect(text).not.toContain("Members only");
    expect(text).not.toContain("Accept cookies");
    await box.evaluate((element) =>
      (element.closest("#shade") ?? element).remove(),
    );
    await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
    const words = await wordsOn(page);
    const { wrong, missing } = await judge(onColor(saved, words), words);
    expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
  });

test("slides waiting beside the window are not waited for", async ({ lab }) => {
  const outcome = await lab.capture(await lab.open("a-slides-beside"));
  const saved = accepted(outcome);
  expect(codes(saved)).not.toContain("pictures_loading");
  expect(outcome.timings!.pagePictures).toBeLessThan(2_500);
});

test("a picture that never arrives is waited for once", async ({ lab }) => {
  const outcome = await lab.capture(await lab.open("a-stuck-picture"));
  const saved = accepted(outcome);
  expect(codes(saved)).toContain("pictures_loading");
  expect(codes(saved)).not.toContain("stopped_early");
  expect(outcome.timings!.pagePictures).toBeLessThan(5_000);
  expect(outcome.coming).toBe(false);
});

test("a picture that is only slow is worth another try", async ({ lab }) => {
  const outcome = await lab.capture(await lab.open("a-slow-lead"));
  expect(codes(accepted(outcome))).toEqual([
    "page_longer_than_capture",
    "pictures_loading",
  ]);
  expect(outcome.coming).toBe(true);
});

test("control: unremembered, it is waited for on every screen", async () => {
  await withFaults(
    [["page-agent.js", "!state.late.has(element)", "true"]],
    async (broken) => {
      const outcome = await broken.capture(
        await broken.open("a-stuck-picture"),
      );
      expect(outcome.timings!.pagePictures).toBeGreaterThan(5_000);
    },
  );
});

test("a line at the window's edge is judged on the screen it is on", async ({
  lab,
}) => {
  const page = await lab.open("a-edge-line");
  const outcome = await lab.capture(page);
  const saved = accepted(outcome);
  expect(codes(saved)).toEqual([]);
  expect(outcome.timings!.recoveries).toBe(0);
  const words = await wordsOn(page);
  const { wrong, missing } = await judge(onColor(saved, words), words);
  const edge = 1.75 * (await page.evaluate(() => innerHeight));
  expect(saved.words.filter(({ y }) => Math.abs(y - edge) < 12)).toHaveLength(
    8,
  );
  expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
});

test("control: judged where it only reaches in, it ends the save", async () => {
  await withFaults(
    [
      [
        "src/long-page.mjs",
        "return !moved.has(index) && middle >= 0 && middle < bitmap.height;",
        "return !moved.has(index) || middle < 0;",
      ],
    ],
    async (broken) => {
      const outcome = await broken.capture(await broken.open("a-edge-line"));
      expect(outcome.stopped).toBe("mismatch");
    },
  );
});

test("a bar that hides most of the first screen's words doesn't end the save", async ({
  lab,
}) => {
  const page = await lab.open("a-tall-bottom-bar");
  const saved = accepted(await lab.capture(page));
  expect(codes(saved)).toEqual([]);
  expect(saved.raster.height).toBeGreaterThanOrEqual(saved.documentHeight - 2);
});

test("captions faded out under a read-more box don't stop the save", async ({
  lab,
}) => {
  const page = await lab.open("a-read-more");
  const outcome = await lab.capture(page);
  const saved = accepted(outcome);
  expect(codes(saved)).toEqual([]);
  expect(outcome.timings!.recoveries).toBe(0);
});

test("control: counted as missing, they end it there", async () => {
  await withFaults(
    [["page-agent.js", "veiled ||= own && fades(element);", ""]],
    async (broken) => {
      const saved = accepted(
        await broken.capture(await broken.open("a-read-more")),
      );
      expect(codes(saved)).toContain("stopped_early");
    },
  );
});

test("a panel that changes once doesn't stop the save", async ({ lab }) => {
  const page = await lab.open("a-changing-panel");
  const saved = accepted(await lab.capture(page));
  await expect(page.locator("#panel.next")).toBeVisible();
  expect(codes(saved)).toEqual([]);
  expect(saved.raster.height).toBeGreaterThanOrEqual(saved.documentHeight - 2);
});

test("control: unless both pictures agree at the join, it stops there", async () => {
  await withFaults(
    [["src/long-page.mjs", "agreedAbove(rows, scale)", "undefined"]],
    async (broken) => {
      const saved = accepted(
        await broken.capture(await broken.open("a-changing-panel")),
      );
      expect(codes(saved)).toContain("stopped_early");
    },
  );
});

/** Stopped at the box, which stays. Nothing below it was scrolled to. */
for (const [name, least, most] of [
  ["signin-locked", 0, 800],
  ["solid-wall", 0, 800],
  ["gradient-wall", 0, 800],
  ["picture-wall", 0, 800],
  ["later-dialog", 1000, 2600],
] as const)
  test(`stops at the box: ${name}`, async ({ lab }) => {
    const page = await lab.open(`a-${name}`);
    const saved = accepted(await lab.capture(page));
    expect(codes(saved)).toEqual(["page_covered", "page_longer_than_capture"]);
    expect(saved.raster.height).toBeGreaterThan(least);
    expect(saved.raster.height).toBeLessThan(most);
    await expect(page.locator("#box")).toBeVisible();
  });

test("control: judged by its color alone, a painted wall is passed", async () => {
  await withFaults(
    [
      [
        "page-agent.js",
        "paints(hit, { opacity: 0.9, tint: 0.9, blur: false })",
        "rgba(getComputedStyle(hit).backgroundColor)[3] > 0.9",
      ],
    ],
    async (broken) => {
      for (const name of ["a-gradient-wall", "a-picture-wall"]) {
        const outcome = await broken.capture(await broken.open(name));
        expect(outcome.page!.raster.height).toBeGreaterThan(3000);
      }
    },
  );
});

test("control: with a blur taken for solid, the save ends at the box", async () => {
  await withFaults(
    [["page-agent.js", "tint: 0.9, blur: false }", "tint: 0.9 }"]],
    async (broken) => {
      const saved = accepted(
        await broken.capture(await broken.open("a-signin-blurred")),
      );
      expect(codes(saved)).toContain("page_covered");
    },
  );
});

test("control: without the rule for boxes, a sign-in box is passed", async () => {
  await withFaults(
    [
      ["page-agent.js", "blocked: blocked || scrollLocked()", "blocked: false"],
      ["page-agent.js", "read.under > 20 &&", "false &&"],
    ],
    async (broken) => {
      const outcome = await broken.capture(
        await broken.open("a-signin-locked"),
      );
      expect(outcome.page!.raster.height).toBeGreaterThan(3000);
    },
  );
});

for (const name of ["body-scroller", "iframe-app"])
  test(`first screen only: ${name}`, async ({ lab }) => {
    const saved = accepted(await lab.capture(await lab.open(`a-${name}`)));
    expect(codes(saved)).toEqual(["inner_scroll"]);
  });

for (const name of ["virtual", "recycled"])
  test(`rows that come and go stay in order: ${name}`, async ({ lab }) => {
    const page = await lab.open(`a-${name}`);
    await page.evaluate(() => scrollTo(0, 400));
    const saved = accepted(await lab.capture(page));
    const rows = [...textOf(saved).matchAll(/row(\d+)/gu)].map(([, row]) =>
      Number(row),
    );
    expect(rows.length).toBeGreaterThan(125);
    expect(rows).toEqual(rows.map((_row, index) => index));
    expect(codes(saved)).toEqual(["page_longer_than_capture"]);
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(400);
  });

test("a line reads on through chips, a large initial and split letters", async ({
  lab,
}) => {
  const first = accepted(await lab.capture(await lab.open("a-dropcap")));
  expect(textOf(first)).toContain("The harbor went dark.\nFirst rule\n");
  expect(textOf(first)).toContain("\nOpen Settings then Save now.\n");
  const second = accepted(await lab.capture(await lab.open("a-inline-block")));
  expect(textOf(second)).toContain("The boat sails 10 km away today.\n");
  expect(textOf(second)).toContain("Harbor lights go dark\nHarbor\nJean-luc");
});

test("blurred words are not recorded", async ({ lab }) => {
  const saved = accepted(await lab.capture(await lab.open("a-blur-teaser")));
  expect(saved.words).toHaveLength(240);
});

const pricesWrong = async (
  page: Page,
  saved: Awaited<ReturnType<typeof accepted>>,
) => {
  void page;
  const raster = await joined(saved);
  const colors = [
    [255, 200, 200],
    [200, 255, 200],
    [200, 200, 255],
    [255, 255, 140],
  ];
  return saved.words.filter(({ text, x, y, height }) => {
    const price = /^v(\d)$/u.exec(text);
    if (!price) return false;
    const color = raster.at(Math.round(x) - 12, Math.round(y + height / 2));
    return colors[Number(price[1])]!.some(
      (value, index) => Math.abs(value - color[index]!) > 25,
    );
  }).length;
};

test("a price that changes is saved as the picture shows it", async ({
  lab,
}) => {
  const page = await lab.open("a-prices");
  for (let round = 0; round < 3; round++)
    expect(await pricesWrong(page, accepted(await lab.capture(page)))).toBe(0);
});

test("control: unless its text is checked again", async () => {
  await withFaults(
    [
      [
        "page-agent.js",
        "node.data.slice(from, to) !== text",
        "to > node.data.length",
      ],
      // Long enough for a price to change, every time.
      [
        "src/long-page.mjs",
        "const bitmap = await photo();",
        "await sleep(800);\n      const bitmap = await photo();",
      ],
    ],
    async (broken) => {
      const page = await broken.open("a-prices");
      let wrong = 0;
      wrong += await pricesWrong(page, (await broken.capture(page)).page!);
      expect(wrong).toBeGreaterThan(0);
    },
  );
});

/** Chrome's first photograph shows the page where the reader had it. */
const oldFirstPicture = (worker: Worker, y: number) =>
  worker.evaluate(async (place) => {
    const { chrome } = globalThis as any;
    const [tab] = await chrome.tabs.query({ active: true });
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (at: number) => scrollTo(0, at),
      args: [place],
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    const real = chrome.tabs.captureVisibleTab.bind(chrome.tabs);
    const old = await real({ format: "png" });
    let taken = 0;
    chrome.tabs.captureVisibleTab = (...input: unknown[]) =>
      ++taken === 1 ? Promise.resolve(old) : real(...input);
  }, y);

for (const name of ["table", "gallery", "news"])
  test(`an old first picture is replaced: ${name}`, async ({ lab }) => {
    const page = await lab.open(`a-${name}`);
    await oldFirstPicture(lab.worker, 611);
    const saved = accepted(await lab.capture(page));
    const { wrong, missing } = await judge(saved, await wordsOn(page));
    expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
    expect(codes(saved)).toEqual([]);
  });

test("typing in a fixed search bar goes on during the save", async ({
  lab,
}) => {
  const page = await lab.open("a-search-bar");
  await page.locator("#q").focus();
  await page.keyboard.press("End");
  const running = lab.capture(page);
  await page.waitForTimeout(2000);
  await page.keyboard.type(" lights");
  accepted(await running);
  expect(await page.locator("#q").inputValue()).toBe("harbor lights");
  await expect(page.locator("#q")).toBeFocused();
});

test("an animation still running is not hurried to its end", async ({
  lab,
}) => {
  const page = await lab.open("a-finite-animation");
  await page.waitForTimeout(500);
  await lab.capture(page);
  const width = () =>
    page.evaluate(() => document.querySelector("#bar")!.clientWidth);
  expect(await width()).toBeLessThan(500);
  await expect.poll(width, { timeout: 12_000 }).toBe(600);
});

test("one scroll by the reader is recovered from", async ({ lab }) => {
  const page = await lab.open("long");
  await page.evaluate(() => scrollTo(0, 500));
  const running = lab.capture(page);
  await page.waitForTimeout(3500);
  await page.mouse.wheel(0, 300);
  const saved = accepted(await running);
  const { wrong, missing } = await judge(saved, await wordsOn(page));
  expect({ wrong, missing }).toEqual({ wrong: 0, missing: 0 });
  expect(codes(saved)).toEqual(["page_longer_than_capture"]);
});

test("another page in the same tab stops the save", async ({ lab }) => {
  const page = await lab.open("a-spa-nav");
  const running = lab.capture(page);
  await page.waitForTimeout(2500);
  await page.evaluate(() => dispatchEvent(new Event("go-now")));
  expect((await running).stopped).toBe("changed");
});
