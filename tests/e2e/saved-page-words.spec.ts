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
import { stripPicture } from "../fixtures/saved-page.ts";
import {
  articleHtml,
  captureWebPage,
  passages,
} from "../fixtures/saved-web-page.ts";

// One real API and one saved page for each worker. Every test has its own
// project, so tests can run in any order and side by side.
type Cloud = ReturnType<typeof createCloudApi>;
type Shared = { cloud: Cloud; article: SavedPageRequest };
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
      await use({ cloud, article });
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
  const authorization = `Bearer ${owner}|fixture:saved-page-words`;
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
    /** A page saved from Chrome, with its words when `saved` is given. */
    async add(title: string, saved?: SavedPageRequest) {
      const capture = await send("POST", `${api}/extension-captures`, {
        kind: "page",
        requestId: randomUUID(),
        url: `https://fixture.example/${randomUUID()}`,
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
        sourceId: capture.sourceId as string,
        savedPageId: saved && ((await add(saved)).id as string),
      };
    },
    async open(title: string) {
      await page.goto("/");
      const credential = page.getByLabel("Development session credential");
      await credential.fill(authorization);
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
  expect(await covers(sheet, article, words)).toBe(true);

  // Reopened: the same words, at every zoom.
  sheet = await sources.open("Harbor");
  await saved(page).click();
  await expect(chosen(sheet)).toHaveAttribute("data-words", range(words));
  for (const zoom of ["0.75", "1", "1.25", "1.5", "2"]) {
    await page.getByLabel("Zoom").selectOption(zoom);
    expect(await covers(sheet, article, words), zoom).toBe(true);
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
  expect(await covers(sheet, article, longer)).toBe(true);
  const [quote] = await sources.send("GET", `${sources.api}/items?kind=quote`);
  expect(quote.content).toEqual({
    text: savedPageExcerpt(article.words, longer),
    speaker: "Ada",
  });
});
