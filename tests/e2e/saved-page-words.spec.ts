import { randomUUID } from "node:crypto";
import {
  expect,
  test as base,
  type Locator,
  type Page,
} from "@playwright/test";
import { SharedProjectCatalog } from "@research-video/catalog";
import {
  savedPageExcerpt,
  type SavedPageRequest,
  type SavedPageWord,
} from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import {
  authenticateDevBearer,
  createCloudApi,
} from "../../apps/cloud-api/src/app.ts";
import { createMigratedCloudTestDatabase } from "../fixtures/migrated-cloud-database.ts";
import {
  fixtureHttpRequest,
  inviteAndAcceptHttpFixtureMember,
} from "../fixtures/project-membership.ts";
import { savedPageRequest, stripPicture } from "../fixtures/saved-page.ts";
import {
  articleHtml,
  captureWebPage,
  passages,
} from "../fixtures/saved-web-page.ts";

// One real API and one saved page for each worker. Every test has its own
// project, so tests can run in any order and side by side.
type Cloud = ReturnType<typeof createCloudApi>;
type Shared = {
  cloud: Cloud;
  article: SavedPageRequest;
  holdDownloads(): { started: Promise<void>; release(): void };
};
const test = base.extend<{ sources: Sources }, { shared: Shared }>({
  shared: [
    async ({ browser }, use) => {
      const [database, article] = await Promise.all([
        createMigratedCloudTestDatabase(),
        captureWebPage(browser, articleHtml(8)),
      ]);
      const cloud = createCloudApi({
        catalog: new SharedProjectCatalog(
          database,
          new MemoryTranscriptObjectStore(),
        ),
        authenticate: authenticateDevBearer,
      });
      let hold: (() => Promise<void>) | undefined;
      cloud.addHook("onSend", async (request, reply) => {
        if (request.headers["x-test-hold-download"] && reply.statusCode === 200)
          await hold?.();
      });
      await use({
        cloud,
        article,
        holdDownloads() {
          let release!: () => void;
          const held = new Promise<void>((resolve) => (release = resolve));
          let ready!: () => void;
          const started = new Promise<void>((resolve) => (ready = resolve));
          let count = 0;
          hold = () => {
            if (++count === 2) ready();
            return held;
          };
          return { started, release };
        },
      });
      await cloud.close();
      await database.close();
    },
    { scope: "worker" },
  ],
  sources: async ({ page, shared }, use) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await use(await openProject(page, shared.cloud));
  },
});

type Sources = Awaited<ReturnType<typeof openProject>>;
async function openProject(page: Page, cloud: Cloud) {
  const owner = randomUUID();
  const authorization = `Bearer ${owner}|fixture:saved-page-words:${owner}`;
  const send = async (
    method: "GET" | "POST" | "PATCH",
    url: string,
    payload?: object,
  ) => {
    const response = await cloud.inject({
      method,
      url,
      headers: { authorization },
      ...(payload ? { payload } : {}),
    });
    expect(response.statusCode, response.body).toBeLessThan(300);
    return response.json();
  };
  await send("POST", "/api/session/register", { displayName: "Reader" });
  const projectId: string = (
    await send("POST", "/api/projects", { name: "Saved pages" })
  ).id;
  const api = `/api/projects/${projectId}`;
  await page.route("**/cloud-api/api/**", async (route) => {
    const request = route.request();
    const target = new URL(request.url());
    const body = request.postDataBuffer();
    const response = await cloud.inject({
      method: request.method() as "GET",
      url: target.pathname.slice("/cloud-api".length) + target.search,
      headers: await request.allHeaders(),
      ...(body ? { payload: body } : {}),
    });
    await route
      .fulfill({
        status: response.statusCode,
        body: response.rawPayload,
        ...(response.headers["retry-after"] !== undefined
          ? {
              headers: {
                "retry-after": String(response.headers["retry-after"]),
              },
            }
          : {}),
        contentType: String(
          response.headers["content-type"] ?? "application/json",
        ),
      })
      .catch(() => undefined);
  });
  return {
    api,
    send,
    projectId,
    authorization,
    /** A page saved from Chrome, with its words when `saved` is given. */
    async add(title: string, saved?: SavedPageRequest) {
      const url = `https://fixture.example/${randomUUID()}`;
      const capture = await send("POST", `${api}/extension-captures`, {
        kind: "page",
        requestId: randomUUID(),
        url,
        metadata: { title },
        top: { data: await stripPicture(40, 20), width: 40, height: 20 },
      });
      const add = (words: SavedPageRequest) =>
        send(
          "POST",
          `${api}/extension-captures/${capture.captureId}/saved-page`,
          words,
        );
      return {
        /** Saves the same address again. */
        async again(words: SavedPageRequest) {
          const next = await send("POST", `${api}/extension-captures`, {
            kind: "page",
            requestId: randomUUID(),
            url,
            metadata: { title },
            top: { data: await stripPicture(40, 20), width: 40, height: 20 },
          });
          expect(next.sourceId).toBe(capture.sourceId);
          await send(
            "POST",
            `${api}/extension-captures/${next.captureId}/saved-page`,
            words,
          );
        },
        sourceId: capture.sourceId as string,
        savedPageId: saved && ((await add(saved)).id as string),
      };
    },
    /** Another member, who can look but not change anything. */
    async viewer() {
      const id = randomUUID();
      const headers = { authorization: `Bearer ${id}|fixture:viewer:${id}` };
      await cloud.inject({
        method: "POST",
        url: "/api/session/register",
        headers,
        payload: { displayName: "Viewer" },
      });
      await inviteAndAcceptHttpFixtureMember(
        fixtureHttpRequest(cloud, { authorization }),
        fixtureHttpRequest(cloud, headers),
        api,
        "viewer",
      );
      return headers.authorization;
    },
    async open(title: string, as = authorization) {
      await page.goto("/");
      const credential = page.getByLabel("Development session credential");
      await credential.fill(as);
      await page.getByRole("button", { name: "Connect", exact: true }).click();
      await page.getByLabel("Target project").selectOption(projectId);
      await page.getByRole("button", { name: title, exact: true }).click();
      await page
        .getByRole("button", { name: "Page picture", exact: true })
        .click();
      return page.getByRole("document", { name: "Saved web page" });
    },
  };
}

/** The words of a passage, by their places on the page. */
function find({ words }: SavedPageRequest, passage: string) {
  for (let start = 0; start < words.length; start++) {
    let end = start;
    while (
      end < words.length - 1 &&
      savedPageExcerpt(words, { start, end }).length < passage.length
    )
      end++;
    if (savedPageExcerpt(words, { start, end }) === passage)
      return { start, end };
  }
  throw new Error(`Not on the page: ${passage}`);
}

/** Where a word's middle is on screen, once scrolled into view. */
async function middle(sheet: Locator, saved: SavedPageRequest, at: number) {
  const word = saved.words[at]!;
  return sheet.evaluate(
    (element, { x, y, width }) => {
      const scale = element.getBoundingClientRect().width / width;
      const scroller = element.parentElement!;
      const top = y * scale - scroller.scrollTop;
      if (top < 40 || top > scroller.clientHeight - 40)
        scroller.scrollTop = y * scale - scroller.clientHeight / 2;
      const left = x * scale - scroller.scrollLeft;
      if (left < 20 || left > scroller.clientWidth - 20)
        scroller.scrollLeft = x * scale - scroller.clientWidth / 2;
      const box = element.getBoundingClientRect();
      return { x: box.left + x * scale, y: box.top + y * scale };
    },
    {
      x: word.x + word.width / 2,
      y: word.y + word.height / 2,
      width: saved.raster.width / saved.scale,
    },
  );
}

async function drag(
  page: Page,
  sheet: Locator,
  saved: SavedPageRequest,
  { start, end }: { start: number; end: number },
) {
  const from = await middle(sheet, saved, start);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  const to = await middle(sheet, saved, end);
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}

async function copied(page: Page) {
  await page.evaluate(() => navigator.clipboard.writeText("nothing copied"));
  await page.keyboard.press("ControlOrMeta+c");
  return page.evaluate(() => navigator.clipboard.readText());
}
const saved = (page: Page) =>
  page.getByRole("region", { name: "Saved quotes" }).getByRole("button");
const chosen = (sheet: Locator) => sheet.locator(".saved-page-selection");
const range = ({ start, end }: { start: number; end: number }) =>
  `${start}-${end}`;

/**
 * Compares what is highlighted with the words' own boxes, in the page's
 * points: each word is covered, and no other word is.
 */
async function covers(
  sheet: Locator,
  saved: SavedPageRequest,
  { start, end }: { start: number; end: number },
  marks = ":scope > .pdf-highlight",
) {
  const boxes = await sheet.evaluate(
    (element, { marks, width }) => {
      const page = element.getBoundingClientRect();
      const scale = page.width / width;
      return [...element.querySelectorAll(marks)].map((mark) => {
        const box = mark.getBoundingClientRect();
        return {
          left: (box.left - page.left) / scale,
          right: (box.right - page.left) / scale,
          top: (box.top - page.top) / scale,
          bottom: (box.bottom - page.top) / scale,
        };
      });
    },
    { marks, width: saved.raster.width / saved.scale },
  );
  const inside = (word: SavedPageWord) =>
    boxes.some(
      (box) =>
        word.x + word.width / 2 > box.left &&
        word.x + word.width / 2 < box.right &&
        word.y + word.height / 2 > box.top &&
        word.y + word.height / 2 < box.bottom,
    );
  const whole = (word: SavedPageWord) =>
    boxes.some(
      (box) =>
        word.x > box.left - 1 &&
        word.x + word.width < box.right + 1 &&
        word.y > box.top - 1 &&
        word.y + word.height < box.bottom + 1,
    );
  return saved.words.every((word, i) =>
    i >= start && i <= end ? whole(word) : !inside(word),
  );
}

test.use({ permissions: ["clipboard-read", "clipboard-write"] });

for (const [refusals, title] of [
  [1, "all nearby strips load after a busy download without a manual retry"],
  [4, "a strip that is still busy pauses the queue until retried"],
] as const) {
  test(title, async ({ page, shared: { cloud, holdDownloads }, sources }) => {
    const exhaustsRetries = refusals === 4;
    if (exhaustsRetries) test.setTimeout(60_000);
    // Three short strips fit together in the reader's first view.
    const capture = await savedPageRequest();
    capture.viewportWidth = 500;
    capture.raster.width = 1000;
    for (const strip of capture.strips)
      strip.data = await stripPicture(capture.raster.width, strip.height);
    const { savedPageId } = await sources.add("Three strips", capture);
    const paths = `${sources.api}/saved-pages/${savedPageId}/strips/`;
    const requested: string[] = [];
    const hold = holdDownloads();
    const background: PromiseLike<unknown>[] = [];
    await page.route(`**${paths}*`, async (route) => {
      if (!requested.length) {
        for (const index of [0, 1])
          background.push(
            Promise.resolve(
              cloud.inject({
                method: "GET",
                url: paths + index,
                headers: {
                  authorization: sources.authorization,
                  "x-test-hold-download": "1",
                },
              }),
            ),
          );
      }
      requested.push(
        new URL(route.request().url()).pathname.split("/").at(-1)!,
      );
      await hold.started;
      await route.fallback();
    });
    try {
      let busyReplies = 0;
      const busy = page.waitForResponse(
        (response) =>
          response.url().includes(paths) &&
          response.status() === 429 &&
          ++busyReplies === refusals,
        exhaustsRetries ? { timeout: 45_000 } : undefined,
      );
      const sheet = await sources.open("Three strips");
      expect((await busy).headers()["retry-after"]).toBe("5");
      hold.release();
      await Promise.all(background);
      const retry = sheet.getByRole("button", { name: "Try again" });

      if (exhaustsRetries) {
        await expect(retry).toBeVisible();
        expect(requested).toEqual(["0", "0", "0", "0"]);
        await retry.click();
      }

      await expect(sheet.locator("img")).toHaveCount(3, { timeout: 12_000 });
      await expect(retry).toHaveCount(0);
      expect(requested).toEqual([
        ...Array<string>(refusals + 1).fill("0"),
        "1",
        "2",
      ]);
    } finally {
      hold.release();
      await Promise.all(background);
    }
  });
}

test("a drag across a join is copied exactly, logged, and found again after reopening", async ({
  page,
  shared: { article },
  sources,
}) => {
  await sources.add("Harbor", article);
  let sheet = await sources.open("Harbor");
  // The first join is in the middle of a line, by design.
  const join = article.strips[1]!.top / article.scale;
  const cut = article.words.findIndex(
    (word) => word.y + 4 < join && word.y + word.height - 4 > join,
  );
  expect(cut).toBeGreaterThan(0);
  const words = { start: cut - 12, end: cut + 15 };
  const text = savedPageExcerpt(article.words, words);
  await drag(page, sheet, article, words);
  await expect(chosen(sheet)).toHaveAttribute("data-words", range(words));
  expect(await copied(page)).toBe(text);
  expect(
    await covers(sheet, article, words, ".saved-page-selection .pdf-highlight"),
  ).toBe(true);

  await page.getByRole("button", { name: "Log selected text" }).click();
  const form = page.getByRole("form", { name: "Log page quote" });
  await expect(form.locator("blockquote")).toHaveJSProperty(
    "textContent",
    text,
  );
  await form.getByLabel("Speaker name").fill("Ada");
  await form.getByRole("button", { name: "Save quote" }).click();
  await expect(form).toHaveCount(0);
  await expect.poll(() => covers(sheet, article, words)).toBe(true);

  // Reopened: the same words, at every zoom.
  sheet = await sources.open("Harbor");
  await saved(page).click();
  await expect(chosen(sheet)).toHaveAttribute("data-words", range(words));
  for (const zoom of ["0.75", "1", "1.25", "1.5", "2"]) {
    await page.getByLabel("Zoom").selectOption(zoom);
    await expect
      .poll(() => covers(sheet, article, words), { message: zoom })
      .toBe(true);
  }

  // Changed later, by keyboard, and found again.
  await sheet.focus();
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowRight");
  const longer = { start: words.start, end: words.end + 2 };
  await expect(chosen(sheet)).toHaveAttribute("data-words", range(longer));
  await page.getByRole("button", { name: "Change quote to selection" }).click();
  await expect.poll(() => covers(sheet, article, longer)).toBe(true);
  sheet = await sources.open("Harbor");
  await saved(page).click();
  await expect(chosen(sheet)).toHaveAttribute("data-words", range(longer));
  await expect.poll(() => covers(sheet, article, longer)).toBe(true);
  const [quote] = await sources.send("GET", `${sources.api}/items?kind=quote`);
  expect(quote.content).toEqual({
    text: savedPageExcerpt(article.words, longer),
    speaker: "Ada",
  });
});

test("columns, Arabic, Hebrew, Japanese and mixed lines select by drag and by Shift+arrows", async ({
  page,
  shared: { article },
  sources,
}) => {
  await sources.add("Harbor", article);
  const sheet = await sources.open("Harbor");
  const back = new Set<string>([
    passages.arabic,
    passages.mixed,
    passages.hebrew,
  ]);
  for (const passage of Object.values(passages)) {
    const words = find(article, passage);
    await drag(page, sheet, article, words);
    await expect(chosen(sheet)).toHaveAttribute("data-words", range(words));
    expect(await copied(page)).toBe(passage);
    const marks = ".saved-page-selection .pdf-highlight";
    expect(await covers(sheet, article, words, marks), passage).toBe(true);

    // The same words by keyboard, from a click on the first one.
    const first = await middle(sheet, article, words.start);
    await page.mouse.click(first.x, first.y);
    await expect(chosen(sheet)).not.toHaveAttribute("data-words");
    const forward = `Shift+${back.has(passage) ? "ArrowLeft" : "ArrowRight"}`;
    for (let i = words.start; i <= words.end; i++)
      await page.keyboard.press(forward);
    await expect(chosen(sheet)).toHaveAttribute("data-words", range(words));
    expect(await copied(page)).toBe(passage);
  }
  // Part of a line that reads both ways: only those words are covered.
  const mixed = find(article, passages.mixed);
  const part = { start: mixed.start + 2, end: mixed.start + 4 };
  await drag(page, sheet, article, part);
  await expect(chosen(sheet)).toHaveAttribute("data-words", range(part));
  const marks = ".saved-page-selection .pdf-highlight";
  expect(await covers(sheet, article, part, marks)).toBe(true);
  expect(await copied(page)).toBe(savedPageExcerpt(article.words, part));

  // From one column into the next takes the first column to its end.
  const [left, right] = [
    find(article, passages.left),
    find(article, passages.right),
  ];
  const across = { start: left.end - 3, end: right.start + 4 };
  await drag(page, sheet, article, across);
  await expect(chosen(sheet)).toHaveAttribute("data-words", range(across));
  expect(await copied(page)).toBe(savedPageExcerpt(article.words, across));
});

test("the keyboard and a screen reader reach the words", async ({
  page,
  shared: { article },
  sources,
}) => {
  await sources.add("Harbor", article);
  const sheet = await sources.open("Harbor");
  // Real paragraphs, in reading order, with their directions.
  await expect(sheet).toMatchAriaSnapshot(`
    - document "Saved web page":
      - paragraph: Harbor notes
      - paragraph: /The harbor closed before dawn/
      - paragraph: /On the left the tide tables/
      - paragraph: /On the right the keeper/
  `);
  const text = (rtl: string) =>
    sheet.locator("p[dir='rtl']").filter({ hasText: rtl });
  await expect(text("السفينة")).toHaveCount(1);
  await expect(text("הספינה")).toHaveCount(1);

  // A strip still on its way says so in a status of its own.
  await expect(page.getByText("Loading picture…")).toHaveCount(0);

  // Tab from the controls, then type nothing but arrows.
  await page.getByLabel("Zoom").focus();
  await page.keyboard.press("Tab");
  await expect(sheet).toBeFocused();
  const said = page.locator(".saved-page-workspace [role=status]");
  await page.keyboard.press("ArrowRight");
  await expect(said).toHaveText("notes");
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowRight");
  await expect(said).toHaveText("The, 2 words selected");
  expect(await copied(page)).toBe("notes\n\nThe");
  await page.keyboard.press("Shift+ArrowDown");
  await expect(said).toHaveText(/words selected$/);
  await page.keyboard.press("Escape");
  await expect(chosen(sheet)).not.toHaveAttribute("data-words");
  await page.keyboard.press("ControlOrMeta+a");
  expect(await copied(page)).toBe(
    savedPageExcerpt(article.words, {
      start: 0,
      end: article.words.length - 1,
    }),
  );

  // A selection the browser or a screen reader makes is read as whole words.
  await sheet.evaluate((element) => {
    const [one, two] = element.querySelectorAll("p:nth-of-type(2) span");
    window
      .getSelection()!
      .setBaseAndExtent(one!.firstChild!, 6, two!.firstChild!, 2);
  });
  const start = find(article, passages.first).start + 1;
  await expect(chosen(sheet)).toHaveAttribute(
    "data-words",
    new RegExp(`^${start}-`),
  );
  await page.getByRole("button", { name: "Log selected text" }).focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("form", { name: "Log page quote" }).locator("blockquote"),
  ).toHaveText(/^harbor closed before dawn/);
});

test("a page without words keeps Select words off and says why", async ({
  page,
  shared: { article },
  sources,
}) => {
  await sources.add("Older");
  await sources.add("Blank", { ...article, words: [], paragraphs: [] });
  for (const title of ["Older", "Blank"]) {
    await sources.open(title);
    const off = page.getByRole("button", { name: "Select words" });
    await expect(off).toHaveAttribute("aria-disabled", "true");
    await expect(off).toHaveAccessibleDescription(
      "This page was saved without selectable words.",
    );
    await expect(
      page.getByRole("img", {
        name: "Saved picture of the top of the article",
      }),
    ).toBeVisible();
  }
});

test("a viewer can select and copy, and is offered nothing that changes a quote", async ({
  page,
  shared: { article },
  sources,
}) => {
  const { savedPageId } = await sources.add("Harbor", article);
  const words = find(article, passages.first);
  await sources.send(
    "POST",
    `${sources.api}/saved-pages/${savedPageId}/quotes`,
    {
      idempotencyKey: randomUUID(),
      words,
    },
  );
  const sheet = await sources.open("Harbor", await sources.viewer());
  await saved(page).click();
  await expect.poll(() => covers(sheet, article, words)).toBe(true);
  const other = find(article, passages.left);
  await drag(page, sheet, article, other);
  expect(await copied(page)).toBe(passages.left);
  for (const name of ["Log selected text", "Change quote to selection"])
    await expect(page.getByRole("button", { name })).toHaveCount(0);
});

test("a saved Page offers both Select words and Draw box", async ({
  page,
  shared: { article },
  sources,
}) => {
  const { sourceId } = await sources.add("Harbor", article);
  const raster = Buffer.from(await stripPicture(400, 300), "base64");
  const [pageId, captureId] = [randomUUID(), randomUUID()];
  const digest = `sha256:${"a".repeat(64)}`;
  await page.route(`**${sources.api}/sources/${sourceId}/page?*`, (route) =>
    route.fulfill({
      json: {
        kind: "page",
        id: pageId,
        projectId: sources.projectId,
        sourceId,
        head: { revision: 1, revisionHash: digest },
        revision: {
          schema: "vera.page-revision.v1",
          pageId,
          sourceId,
          revision: 1,
          revisionHash: digest,
          capture: { captureId, rasterDigest: digest, width: 400, height: 300 },
          groups: [],
        },
      },
    }),
  );
  await page.route(`**${sources.api}/pages/${pageId}/revisions/**`, (route) =>
    route.fulfill({ contentType: "image/png", body: raster }),
  );
  const sheet = await sources.open("Harbor");
  const picture = page.getByRole("img", { name: "Saved page picture" });
  await expect(picture).toBeVisible();
  await page.getByRole("button", { name: "Select words" }).click();
  await drag(page, sheet, article, find(article, passages.first));
  expect(await copied(page)).toBe(passages.first);

  await page.getByRole("button", { name: "Draw box", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  const box = (await picture.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 120, box.y + 80, { steps: 3 });
  await page.mouse.up();
  await expect(page.locator("[data-page-draft]")).toHaveCount(1);
  // Leaving now would lose the box.
  await expect(
    page.getByRole("button", { name: "Select words" }),
  ).toHaveAccessibleDescription("Confirm or cancel the box first.");
});

/** Anything the person does that reads the source again. */
async function refreshSource(page: Page) {
  const read = page.waitForResponse(
    (response) =>
      response.url().includes("/saved-pages") &&
      response.request().method() === "GET" &&
      !/strips|words/u.test(response.url()),
  );
  await page.getByRole("button", { name: /^Comments/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").last().fill("Checked");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await read;
  await dialog.getByRole("button", { name: /close/i }).first().click();
}

/** Observe a word without scrolling it into view (unlike middle()). */
async function firstWordVisible(
  sheet: Locator,
  article: SavedPageRequest,
  at: number,
) {
  const word = article.words[at]!;
  return sheet.evaluate(
    (element, { x, y, width }) => {
      const rect = element.getBoundingClientRect();
      const scroll = element.parentElement!;
      const pane = scroll.getBoundingClientRect();
      const scale = rect.width / width;
      const left = rect.left + x * scale;
      const top = rect.top + y * scale;
      return (
        scale > 0 &&
        left >= pane.left + scroll.clientLeft &&
        left < pane.left + scroll.clientLeft + scroll.clientWidth &&
        top >= pane.top + scroll.clientTop &&
        top < pane.top + scroll.clientTop + scroll.clientHeight
      );
    },
    {
      x: word.x + word.width / 2,
      y: word.y + word.height / 2,
      width: article.raster.width / article.scale,
    },
  );
}

async function zoomAndScrollAway(
  sheet: Locator,
  article: SavedPageRequest,
  at: number,
  page: Page,
) {
  await page.getByLabel("Zoom").selectOption("2");
  await expect
    .poll(() =>
      sheet.evaluate(
        (el) =>
          el.getBoundingClientRect().width / el.parentElement!.clientWidth,
      ),
    )
    .toBeCloseTo(2, 1);
  await sheet.evaluate((element) => {
    const scroll = element.parentElement!;
    scroll.scrollTop = scroll.scrollHeight;
  });
  await expect.poll(() => firstWordVisible(sheet, article, at)).toBe(false);
}

for (const sameQuote of [true, false]) {
  test(`explicit saved quote opens reveal again: ${sameQuote ? "same quote" : "same first word"}`, async ({
    page,
    shared: { article },
    sources,
  }) => {
    const { savedPageId } = await sources.add("Harbor", article);
    const a = find(article, passages.first);
    const b = { start: a.start, end: a.end - 2 };
    for (const words of [a, b]) {
      await sources.send(
        "POST",
        `${sources.api}/saved-pages/${savedPageId}/quotes`,
        {
          idempotencyKey: randomUUID(),
          words,
        },
      );
    }
    const sheet = await sources.open("Harbor");
    const quotes = page.getByRole("region", { name: "Saved quotes" });
    const first = quotes.getByRole("button", {
      name: savedPageExcerpt(article.words, a),
      exact: true,
    });
    const next = sameQuote
      ? first
      : quotes.getByRole("button", {
          name: savedPageExcerpt(article.words, b),
          exact: true,
        });
    await first.click();
    await expect(chosen(sheet)).toHaveAttribute("data-words", range(a));
    await expect
      .poll(() => firstWordVisible(sheet, article, a.start))
      .toBe(true);
    await zoomAndScrollAway(sheet, article, a.start, page);
    await next.click();
    await expect(next).toHaveAttribute("aria-pressed", "true");
    await expect(chosen(sheet)).toHaveAttribute(
      "data-words",
      range(sameQuote ? a : b),
    );
    await expect
      .poll(() => firstWordVisible(sheet, article, a.start))
      .toBe(true);
    await expect(next).toBeFocused();
  });
}

test("a refresh of an open saved quote does not scroll even when its words move", async ({
  page,
  shared: { article },
  sources,
}) => {
  const { savedPageId } = await sources.add("Harbor", article);
  const a = find(article, passages.first);
  const moved = find(article, passages.left);
  const quote = await sources.send(
    "POST",
    `${sources.api}/saved-pages/${savedPageId}/quotes`,
    {
      idempotencyKey: randomUUID(),
      words: a,
    },
  );
  const sheet = await sources.open("Harbor");
  await saved(page).click();
  await expect(chosen(sheet)).toHaveAttribute("data-words", range(a));
  await zoomAndScrollAway(sheet, article, a.start, page);
  expect(await firstWordVisible(sheet, article, moved.start)).toBe(false);
  const offset = () =>
    sheet.evaluate((el) => ({
      x: el.parentElement!.scrollLeft,
      y: el.parentElement!.scrollTop,
    }));
  const before = await offset();
  const receiptPath = `${sources.api}/saved-page-quotes/${quote.id}`;
  const refreshReceipt = async () => {
    const response = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname.endsWith(receiptPath) &&
        response.request().method() === "GET" &&
        response.ok(),
    );
    await refreshSource(page);
    await response;
  };
  await refreshReceipt();
  await expect(chosen(sheet)).toHaveAttribute("data-words", range(a));
  expect(await offset()).toEqual(before);
  await sources.send("PATCH", receiptPath, {
    expectedVersion: quote.version,
    words: moved,
  });
  await refreshReceipt();
  await expect(chosen(sheet)).toHaveAttribute("data-words", range(moved));
  await expect.poll(() => covers(sheet, article, moved)).toBe(true);
  expect(await offset()).toEqual(before);
  expect(await firstWordVisible(sheet, article, moved.start)).toBe(false);
});

test("a newer save waits until the words being logged are done with", async ({
  page,
  shared: { article },
  sources,
}) => {
  const { again } = await sources.add("Harbor", article);
  const sheet = await sources.open("Harbor");
  const words = find(article, passages.first);
  await drag(page, sheet, article, words);
  await page.getByRole("button", { name: "Log selected text" }).click();
  const form = page.getByRole("form", { name: "Log page quote" });
  await form.getByLabel("Note").fill("Keep me");
  // Fewer words than the ones selected, so their numbers mean nothing on it.
  await again({
    ...article,
    words: article.words.slice(0, 2),
    paragraphs: article.paragraphs.slice(0, 1),
  });
  await refreshSource(page);
  await expect(
    page.getByRole("button", { name: "Show newest save" }),
  ).toHaveCount(0);

  // Another tab and back: the form and its note are still there.
  const views = page.getByRole("group", { name: "Source view" });
  const textView = views.getByRole("button", { name: "Text", exact: true });
  const pictureView = views.getByRole("button", {
    name: "Page picture",
    exact: true,
  });
  const header = page.getByRole("navigation", {
    name: "Research",
    exact: true,
  });
  await expect(header).toBeInViewport({ ratio: 1 });
  await expect(views).toBeInViewport({ ratio: 1 });
  const scroller = sheet.locator("..");
  const before = await scroller.evaluate((el) => ({
    x: el.scrollLeft,
    y: el.scrollTop,
  }));
  const outerY = await page.evaluate(() => window.scrollY);
  await textView.focus();
  await page.keyboard.press("Enter");
  await expect(textView).toBeFocused();
  await expect(form).toBeHidden();
  await expect(sheet).toBeHidden();
  await pictureView.focus();
  await page.keyboard.press("Space");
  await expect(pictureView).toBeFocused();
  await expect(sheet).toBeVisible();
  await expect
    .poll(() =>
      scroller.evaluate((el) => ({ x: el.scrollLeft, y: el.scrollTop })),
    )
    .toEqual(before);
  await expect(header).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => window.scrollY)).toBe(outerY);
  await expect(form.getByLabel("Note")).toHaveValue("Keep me");
  await form.getByRole("button", { name: "Save quote" }).click();
  await expect(form).toHaveCount(0);
  await expect(sheet).toBeFocused();
  expect(await copied(page)).toBe(passages.first);
  const [quote] = await sources.send("GET", `${sources.api}/items?kind=quote`);
  expect(quote.content.text).toBe(passages.first);

  await page.getByRole("button", { name: "Show newest save" }).click();
  await expect(sheet.locator("[data-line]")).toHaveCount(1);
  // The quote opens on the page it was made on.
  await saved(page).click();
  await expect.poll(() => covers(sheet, article, words)).toBe(true);
});

test("Shift+click extends, copying works from the controls, and a changed quote keeps the selection", async ({
  page,
  shared: { article },
  sources,
}) => {
  const { savedPageId } = await sources.add("Harbor", article);
  const words = find(article, passages.first);
  const quote = await sources.send(
    "POST",
    `${sources.api}/saved-pages/${savedPageId}/quotes`,
    { idempotencyKey: randomUUID(), words },
  );
  const sheet = await sources.open("Harbor");
  const left = find(article, passages.left);
  const from = await middle(sheet, article, left.start);
  const to = await middle(sheet, article, left.end);
  await page.mouse.click(from.x, from.y);
  await page.keyboard.down("Shift");
  await page.mouse.click(to.x, to.y);
  await page.keyboard.up("Shift");
  await expect(chosen(sheet)).toHaveAttribute("data-words", range(left));
  await page.getByLabel("Zoom").focus();
  expect(await copied(page)).toBe(passages.left);

  await saved(page).click();
  await expect(chosen(sheet)).toHaveAttribute("data-words", range(words));
  await drag(page, sheet, article, left);
  await expect(chosen(sheet)).toHaveAttribute("data-words", range(left));
  // Someone else moves the quote first.
  await sources.send("PATCH", `${sources.api}/saved-page-quotes/${quote.id}`, {
    expectedVersion: quote.version,
    words: find(article, passages.right),
  });
  const change = page.getByRole("button", {
    name: "Change quote to selection",
  });
  await change.click();
  await expect(page.getByText(/Someone changed this quote/)).toBeVisible();
  await expect
    .poll(() => covers(sheet, article, find(article, passages.right)))
    .toBe(true);
  await expect(chosen(sheet)).toHaveAttribute("data-words", range(left));
  await expect(page.getByText(/Someone changed this quote/)).toBeVisible();
  await change.click();
  await expect.poll(() => covers(sheet, article, left)).toBe(true);
  await expect(sheet).toBeFocused();

  // The ordinary editor leaves the words alone.
  await page.getByRole("button", { name: "Edit selected quote" }).click();
  const text = page.getByLabel("Quote text *");
  await expect(text).toHaveValue(passages.left);
  await expect(text).toHaveJSProperty("readOnly", true);
});

test("an 8,000-point page answers at once at every zoom", async ({
  browser,
  page,
  sources,
}, info) => {
  const long = await captureWebPage(browser, articleHtml(130));
  expect(long.raster.height / long.scale).toBe(8000);
  await sources.add("Long", long);
  const sheet = await sources.open("Long");
  await expect(sheet.locator("img").first()).toBeVisible();
  // Every strip arrives without scrolling to it.
  await expect(sheet.locator("img")).toHaveCount(long.strips.length);
  const measured = [];
  for (const zoom of ["0.75", "1", "1.25", "1.5", "2"]) {
    const result = await page.evaluate(async (value) => {
      const painted = () =>
        new Promise<number>((done) =>
          requestAnimationFrame(() => {
            const channel = new MessageChannel();
            channel.port1.onmessage = () => done(performance.now());
            channel.port2.postMessage(0);
          }),
        );
      const summary = (times: number[]) => {
        times.sort((a, b) => a - b);
        const at = (part: number) =>
          Math.round(times[Math.floor((times.length - 1) * part)]! * 10) / 10;
        return { median: at(0.5), slowest: at(1) };
      };
      const select = document.querySelector<HTMLSelectElement>(
        ".saved-page-workspace select",
      )!;
      const sheet = document.querySelector<HTMLElement>(".saved-page")!;
      const scroller = sheet.parentElement!;
      let from = performance.now();
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      const zoom = Math.round((await painted()) - from);
      // The largest selection on the page: from its top to wherever the
      // pointer is, with the page scrolled to its end.
      scroller.scrollTop = 0;
      await painted();
      const box = scroller.getBoundingClientRect();
      const mouse = (type: string, x: number, y: number) =>
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          detail: 1,
          buttons: 1,
          clientX: x,
          clientY: y,
        });
      const at = (part: number) => box.left + box.width * part;
      sheet.dispatchEvent(mouse("mousedown", at(0.4), box.top + 60));
      window.dispatchEvent(mouse("mousemove", at(0.5), box.top + 90));
      scroller.scrollTop = scroller.scrollHeight;
      await painted();
      const drags = [];
      for (let i = 0; i < 40; i++) {
        from = performance.now();
        window.dispatchEvent(
          mouse("mousemove", at(0.2 + (i % 7) / 12), box.top + 20 + i * 12),
        );
        drags.push((await painted()) - from);
      }
      window.dispatchEvent(mouse("mouseup", at(0.5), box.top + 400));
      const keys = [];
      for (let i = 0; i < 40; i++) {
        from = performance.now();
        sheet.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "ArrowUp",
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
        keys.push((await painted()) - from);
      }
      const words = sheet.querySelector<HTMLElement>("[data-words]")?.dataset;
      return { zoom, drag: summary(drags), key: summary(keys), ...words };
    }, zoom);
    measured.push({ at: zoom, ...result });
  }
  info.annotations.push({
    type: "speed",
    description: `${long.words.length} words, ${long.strips.length} strips, ms: ${JSON.stringify(measured)}`,
  });
  console.log(info.annotations.at(-1)!.description);
  for (const { at, zoom, drag, key } of measured) {
    // 100 ms is where a response stops feeling immediate.
    expect(drag.median, `drag at ${at}`).toBeLessThan(100);
    expect(key.median, `keys at ${at}`).toBeLessThan(100);
    expect(zoom, `zoom to ${at}`).toBeLessThan(1000);
  }
});
