// Whole-screen recheck of the Sources list (#792). Run by hand, not in CI:
//   npm run build:web && node scripts/recheck-sources.mjs [lane[/size] ...]
// Uses the built app on the synthetic fidelity host: real API and records,
// loopback only. Each lane is one surface and role with its own host. Writes
// out/recheck-792/report.json and full-window pictures for a person to read.
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "@playwright/test";
import { tsImport } from "tsx/esm/api";
import {
  LAUNCH_ARGS,
  newAppContext,
  startAppHost,
} from "./visual-fidelity-capture.mjs";
import {
  geometryFailures,
  loadCoverage,
  measureArea,
  profiles,
} from "./research-composition.mjs";

const { processingItem, processingBatch, processingWorklistItem } =
  await tsImport(
    "../tests/fixtures/batches/source-processing.ts",
    import.meta.url,
  );
const LANES = {
  "web-producer": { role: "owner" },
  "web-editor": { role: "editor", code: "shell-editor" },
  "web-viewer": { role: "viewer", code: "shell-viewer" },
  "desktop-producer": { role: "owner", desktop: true },
  "desktop-viewer": { role: "viewer", code: "shell-viewer", desktop: true },
};
const mainRows = {
  "Default list": async (ctx) => {
    await geometry(ctx);
    const { page, view } = ctx;
    const names = await titles(view);
    must(names.length === 10, `${names.length} rows, not 10`);
    must(
      await view.getByText("10 sources", { exact: true }).isVisible(),
      "no source count",
    );
    must(
      (await view.locator('[data-f="hide"]:visible').count()) ===
        (ctx.canHide ? 10 : 0),
      "Hide shown to the wrong role",
    );
    return {
      observed: `10 rows and "10 sources"; Hide ${ctx.canHide ? "on every row" : "absent"}; no geometry findings`,
      image: await ctx.shot("default"),
      page: await page.evaluate(() => ({
        height: document.documentElement.scrollHeight,
        window: innerHeight,
      })),
    };
  },
  Kind: async ({ view, page }) => {
    const kind = view.getByRole("combobox", { name: "Kind", exact: true });
    const seen = [];
    for (const option of await kind.locator("option").allTextContents()) {
      await kind.selectOption({ label: option });
      const labels = () =>
        view
          .locator("[data-srow]")
          .evaluateAll((rows) =>
            rows.map(
              (row) => row.firstElementChild.lastElementChild.textContent,
            ),
          );
      await settle(async () => {
        const now = await labels();
        return option === "Any"
          ? now.length === 10 || now
          : ((await rows(view)) !== undefined &&
              (now.length > 0 || option === "Article") &&
              now.every((label) => label === option)) ||
              now;
      }, `Kind ${option} lists the wrong rows`);
      const count = (await labels()).length;
      must(
        await view
          .getByText(
            option === "Any" ? "10 sources" : `Showing ${count} of 10 sources`,
            { exact: true },
          )
          .isVisible(),
        `Kind ${option}: wrong count line`,
      );
      seen.push(`${option} ${count}`);
    }
    await kind.focus();
    await page.keyboard.press("Home");
    await settle(
      async () => (await rows(view)) === 10 || "few",
      "Kind by keyboard",
    );
    must((await focused(page)) === "skind", "Kind lost focus after a choice");
    return { observed: seen.join(", ") };
  },
  "Search and Topic": async ({ view, page, shot }) => {
    const search = view.getByRole("searchbox", { name: "Search sources" });
    await search.focus();
    await page.keyboard.type("shade");
    await settle(async () => {
      const names = await titles(view);
      return (
        (names.length < 10 && names.includes("Shade: A Civic History")) || names
      );
    }, "Search did not narrow");
    const found = await titles(view);
    must(found.includes("Shade: A Civic History"), `Search found ${found}`);
    must((await focused(page)) === "Search sources", "Search lost focus");
    const image = await shot("search");
    await search.fill("");
    await settle(
      async () => (await rows(view)) === 10 || "few",
      "Clearing Search",
    );
    const topic = view.getByRole("combobox", { name: "Topic", exact: true });
    const topics = await topic.locator("option").allTextContents();
    must(topics.length > 1, "no Topics to choose");
    await topic.selectOption({ label: topics[1] });
    await settle(async () => {
      const count = await rows(view);
      return (count > 0 && count < 10) || count;
    }, "Topic did not narrow");
    const byTopic = await titles(view);
    await topic.selectOption("");
    await settle(async () => (await rows(view)) === 10 || "few", "All Topics");
    return {
      observed: `"shade" finds ${found.length}; Topic "${topics[1]}" finds ${byTopic.length}; clearing each brings back 10`,
      image,
    };
  },
  "Text size": async (ctx) => {
    const { view, page } = ctx;
    const size = page.getByRole("combobox", { name: "Text size", exact: true });
    await size.selectOption("large");
    await geometry(ctx);
    const image = await ctx.shot("large-text");
    await page
      .getByRole("navigation", { name: "Research" })
      .locator('[data-restab="library"]')
      .click();
    await page.locator('[data-restab="sources"]').click();
    await view.locator("[data-srow]").first().waitFor(wait);
    must(
      (await size.inputValue()) === "large",
      "Large lost after Library and back",
    );
    await open(ctx);
    return {
      observed: `Large fits, and survives Library and back; after a reload it is "${await size.inputValue()}"`,
      image,
    };
  },
  "Hide, Undo, Show hidden, Show in Sources": async (ctx) => {
    const { view, page, canHide, owner, project } = ctx;
    const count = () => view.locator("[data-srow]").count();
    if (!canHide) {
      // Someone else hid a source: this role may look, not change it.
      const all = await owner("GET", `${project}/sources?limit=30&offset=0`);
      const source = all.find((s) =>
        s.bibliography.title?.value.startsWith("Photo essay"),
      );
      const hidden = await owner("PATCH", `${project}/sources/${source.id}`, {
        expectedVersion: source.version,
        hidden: true,
      });
      try {
        await page.reload();
        await open(ctx);
        await view.getByRole("button", { name: "Show hidden (1)" }).click();
        await settle(
          async () => (await count()) === 1 || "not 1",
          "Show hidden",
        );
        must(
          (await view.locator('[data-f="hide"]:visible').count()) === 0,
          "offers Show in Sources to the wrong role",
        );
        await geometry(ctx);
        const image = await ctx.shot("show-hidden");
        await view.getByRole("button", { name: "← Back to Sources" }).click();
        await settle(
          async () => (await count()) === 9 || "not 9",
          "Back to Sources",
        );
        return {
          observed:
            "sees the 1 hidden source, has no way to hide or show it, and goes back to 9",
          image,
        };
      } finally {
        await owner("PATCH", `${project}/sources/${source.id}`, {
          expectedVersion: hidden.version,
          hidden: false,
        });
      }
    }
    const [first] = await titles(view);
    const row = view.locator("[data-srow]").first();
    await row.locator('[data-f="hide"]').focus();
    await page.keyboard.press("Enter");
    await settle(
      async () => same(await focused(page), "undohide"),
      "focus after Hide",
    );
    await settle(async () => (await rows(view)) === 9 || "10 rows", "Hide");
    await geometry(ctx);
    const image = await ctx.shot("hidden-note");
    await page.keyboard.press("Enter");
    await settle(
      async () => same(await focused(page), "stitle"),
      "focus after Undo",
    );
    must((await titles(view))[0] === first, "Undo did not bring it back");
    await settle(async () => (await rows(view)) === 10 || "9 rows", "Undo");
    await row.locator('[data-f="hide"]').click();
    await settle(
      async () => same(await focused(page), "undohide"),
      "focus after second Hide",
    );
    await open(ctx);
    must((await count()) === 9, "Hide was not saved across a reload");
    await view.getByRole("button", { name: "Show hidden (1)" }).click();
    await settle(async () => same(await titles(view), [first]), "Show hidden");
    await geometry(ctx);
    const hiddenImage = await ctx.shot("show-hidden");
    await view
      .getByRole("button", { name: /^Show in Sources/ })
      .or(view.locator('[data-f="hide"]'))
      .first()
      .click();
    await settle(
      async () => same(await focused(page), "addsrc"),
      "focus after Show in Sources",
    );
    await open(ctx);
    must(
      (await count()) === 10,
      "Show in Sources was not saved across a reload",
    );
    return {
      observed: `Hide then Undo, by keyboard: focus goes to Undo, then the row's title. Hide and Show in Sources both survive a reload`,
      image,
      images: [hiddenImage],
    };
  },
  "Open a row and come back": async ({ view, page }) => {
    const last = view.locator('[data-f="stitle"]').last();
    const name = await last.textContent();
    await last.focus();
    await page.keyboard.press("Enter");
    const back = page
      .getByRole("region", { name: "Source workspace" })
      .getByRole("button", { name: /Sources$/ })
      .first();
    await back.waitFor(wait);
    await back.click();
    await view.locator("[data-srow]").first().waitFor(wait);
    await page.waitForTimeout(300);
    return {
      observed: `Enter opens "${name}"; ← Sources returns; focus is then on ${await focused(page)}`,
    };
  },
  "+ Add source": async (ctx) => {
    const { view, page } = ctx;
    const add = view.getByRole("button", { name: "+ Add source", exact: true });
    await add.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Add a source" });
    await dialog.waitFor(wait);
    must(
      await dialog.evaluate((d) => d.contains(document.activeElement)),
      "focus is not in the dialog",
    );
    for (let i = 0; i < 25; i++) {
      await page.keyboard.press("Tab");
      must(
        await dialog.evaluate((d) => d.contains(document.activeElement)),
        `Tab ${i + 1} left the dialog`,
      );
    }
    const image = await ctx.shot("add-dialog");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await settle(
      async () => same(await focused(page), "addsrc"),
      "focus after Escape",
    );
    if (!ctx.canWrite) {
      await add.click();
      await dialog
        .getByLabel("Link", { exact: true })
        .fill("https://example.org/source");
      must(
        await dialog
          .getByRole("button", { name: "Add source", exact: true })
          .isDisabled(),
        "a Viewer can add",
      );
      await page.keyboard.press("Escape");
    }
    return {
      observed: `opens with Enter, holds Tab, closes with Escape and returns focus${ctx.canWrite ? "" : "; Add source inside is off for a Viewer"}`,
      image,
    };
  },
  "Empty, loading and failed": async (ctx) => {
    const { view, page } = ctx;
    await view
      .getByRole("searchbox", { name: "Search sources" })
      .fill("zzzz nothing");
    await view.getByText("No sources match this view.").waitFor(wait);
    await geometry(ctx);
    const images = [await ctx.shot("empty")];
    let release;
    const held = new Promise((resolve) => (release = resolve));
    let failing = true;
    const list = /\/api\/projects\/[^/]+\/(?:sources\?|source-counts)/;
    await page.route(list, async (route) => {
      await held;
      return failing
        ? route.fulfill({
            status: 503,
            json: { error: "unavailable", message: "Synthetic outage" },
          })
        : route.continue();
    });
    await page.goto(`${ctx.app.origin}/`, { waitUntil: "load" });
    if (!ctx.desktop)
      await page
        .getByRole("link", { name: /^Open Urban Heat Research in Research/ })
        .click();
    await view.getByText("Loading sources…").waitFor(wait);
    await page.waitForTimeout(150);
    await geometry(ctx);
    images.push(await ctx.shot("loading"));
    release();
    const retry = view.getByRole("button", { name: "Try again" });
    await retry.waitFor(wait);
    await geometry(ctx);
    const message = await view.getByRole("alert").first().textContent();
    images.push(await ctx.shot("failed"));
    failing = false;
    await retry.focus();
    await page.keyboard.press("Enter");
    await settle(async () => (await rows(view)) === 10 || "few", "Try again");
    return {
      observed: `each state shows; failed says "${message}"; Try again (Enter) brings back 10 rows`,
      images,
    };
  },
  "Row transcription": async (ctx) => {
    const { view, page, owner, project } = ctx;
    // Synthetic worker states over the real rows. The real saves are below.
    const sources = await owner("GET", `${project}/sources?limit=30&offset=0`);
    const videos = sources.filter((s) => s.kind === "youtube");
    const projectId = ctx.app.sampleProject;
    const id = (n) => `019fbd01-1c70-72ea-8dbc-${String(n).padStart(12, "0")}`;
    const batch = id(900);
    const make = (i, state, more = {}) => ({
      ...processingItem(videos[i].id, id(901 + i), state, 3, batch),
      ...more,
    });
    const items = [
      make(0, "transcribing"),
      make(1, "failed", {
        error: {
          code: "transient",
          message: "Synthetic failure",
          retryable: true,
        },
      }),
      make(2, "needs_language_confirmation", {
        languageGate: {
          state: "needs_language_confirmation",
          status: "unknown",
          decision: {
            id: id(950),
            projectId,
            videoId: videos[2].id,
            decisionVersion: 1,
            status: "unknown",
            basis: "speech_detection",
            evidenceId: id(951),
            actorId: id(952),
            createdAt: "2026-12-10T12:00:00.000Z",
          },
          providerEvidence: {
            id: id(951),
            projectId,
            videoId: videos[2].id,
            source: "speech_detection",
            provider: "fixture-speech",
            createdAt: "2026-12-10T12:00:00.000Z",
          },
          remediationReason: "confirm_language",
        },
      }),
    ];
    await page.route(/\/worklist\?/, (route) =>
      route.fulfill({
        json: {
          items: items.map((item) => processingWorklistItem(projectId, item)),
          total: 3,
        },
      }),
    );
    await page.route(new RegExp(`/transcription-batches/${batch}$`), (route) =>
      route.fulfill({ json: processingBatch(projectId, items) }),
    );
    await page.route(/\/transcription-batches$/, (route) => {
      const { batch: listed, progress } = processingBatch(projectId, items);
      return route.fulfill({
        json: { batches: [{ batch: listed, progress }] },
      });
    });
    await open(ctx);
    const kind = view.getByRole("combobox", { name: "Kind", exact: true });
    await kind.selectOption("YouTube");
    const name = (i) => videos[i].bibliography.title.value;
    if (!ctx.canWrite) {
      await view.getByText("Transcribing", { exact: true }).waitFor(wait);
      await page.waitForTimeout(300);
      const offered = await view
        .locator("[data-source-processing] :is(button, input)")
        .count();
      must(
        offered === 0,
        `${offered} transcription controls offered to a Viewer`,
      );
      await geometry(ctx);
      return {
        observed: "statuses show and no transcription control is offered",
        image: await ctx.shot("transcription"),
      };
    }
    const buttons = {
      cancel: view.getByRole("button", {
        name: `Cancel transcription for ${name(0)}`,
      }),
      batch: view.getByRole("button", {
        name: `Cancel batch containing ${name(0)}`,
      }),
      retry: view.getByRole("button", {
        name: `Retry transcription for ${name(1)}`,
      }),
      language: view.getByRole("button", {
        name: "Confirm language and retry",
      }),
    };
    for (const button of Object.values(buttons)) await button.waitFor(wait);
    await geometry(ctx);
    const image = await ctx.shot("transcription");
    must(await buttons.language.isDisabled(), "Confirm is on with no language");
    await view
      .getByLabel(`Confirmed spoken language for ${name(2)}`)
      .fill("Spanish");
    must(
      await buttons.language.isEnabled(),
      "Confirm stays off with a language",
    );
    let asked = "";
    page.once("dialog", (dialog) => {
      asked = dialog.message();
      void dialog.dismiss();
    });
    await buttons.batch.click();
    await settle(
      async () => !!asked || "no question",
      "Cancel batch… asks first",
    );
    return {
      observed: `Cancel, Cancel batch…, Retry and Confirm language show and fit; Confirm needs a language; Cancel batch… asks "${asked}"`,
      image,
    };
  },
  "Keyboard order and scrolling": async ({ view, page, desktop, profile }) => {
    await view.getByRole("searchbox", { name: "Search sources" }).focus();
    const order = [];
    for (let i = 0; i < 5; i++) {
      order.push(await focused(page));
      await page.keyboard.press("Tab");
    }
    const list = view.getByRole("list", { name: "Sources", exact: true });
    const last = view.locator('[data-f="stitle"]').last();
    await last.focus();
    const box = await last.boundingBox();
    const at = await list.boundingBox();
    must(
      box.y >= at.y - 1 && box.y + box.height <= at.y + at.height + 1,
      "the last row focuses out of sight",
    );
    await page.evaluate(() => window.scrollTo(0, 0));
    await list.evaluate((node) => node.scrollTo(0, 0));
    await page.mouse.move(at.x + 200, at.y + 100);
    await page.mouse.wheel(0, 200);
    await page.waitForTimeout(200);
    const scrolled = await list.evaluate((node) => node.scrollTop);
    must(scrolled > 0, "the wheel does not scroll the list");
    const old = page.getByRole("button", { name: "Load video", exact: true });
    return {
      observed: `Tab: ${order.join(" → ")}; the wheel scrolls the list ${scrolled}px and the last row scrolls into view on focus; old Load video form ${(await old.count()) ? "still on the page" : "absent"}`,
      profile,
      desktop,
    };
  },
};

const pagingRows = {
  Paging: async (ctx) => {
    const { view, page } = ctx;
    const next = view.getByRole("button", { name: "Next", exact: true });
    const previous = view.getByRole("button", {
      name: "Previous",
      exact: true,
    });
    must((await rows(view)) === 30, "page 1 is not 30 rows");
    await geometry(ctx);
    const image = await ctx.shot("page-1");
    const inWindow = await next.evaluate(
      (node) => node.getBoundingClientRect().bottom <= innerHeight,
    );
    const list = view.getByRole("list", { name: "Sources", exact: true });
    await list.evaluate((node) => node.scrollTo(0, node.scrollHeight));
    await next.focus();
    await page.waitForTimeout(150);
    const images = [await ctx.shot("page-controls")];
    await page.keyboard.press("Enter");
    await view.getByText("Page 2", { exact: true }).waitFor(wait);
    await settle(async () => (await rows(view)) === 16 || "not 16", "page 2");
    const top = await list.evaluate((node) => node.scrollTop);
    images.push(await ctx.shot("page-2"));
    const focus = await page.evaluate(() => document.activeElement.textContent);
    must(
      focus === "Previous",
      `after Next on the last page, focus is on ${focus.slice(0, 20)}`,
    );
    await previous.click();
    await settle(async () => (await rows(view)) === 30 || "not 30", "Previous");
    return {
      observed: `30 then 16 rows; Next is ${inWindow ? "in" : "below"} the window at first; page 2 opens with the list scrolled to ${top}px and focus on ${focus}`,
      image,
      images,
    };
  },
  "Article past the first page": async (ctx) => {
    const { view } = ctx;
    await view
      .getByRole("combobox", { name: "Kind", exact: true })
      .selectOption("Article");
    await ctx.page.waitForTimeout(800);
    const image = await ctx.shot("kind-article");
    const found = await titles(view);
    must(
      found.length === 1,
      `Kind Article shows ${found.length} rows with 1 article in the project; the list says "${await view.getByRole("list", { name: "Sources", exact: true }).textContent()}"`,
    );
    return { observed: "finds the only article", image };
  },
};

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b) || a;
const titles = (view) => view.locator('[data-f="stitle"]').allTextContents();
const focused = (page) =>
  page.evaluate(() => {
    const e = document.activeElement;
    return (
      e?.getAttribute("data-f") || e?.getAttribute("aria-label") || e?.tagName
    );
  });
/** Rows on screen, or undefined while the list is still loading. */
const rows = async (view) =>
  (await view.getByText("Loading sources…").count())
    ? undefined
    : view.locator("[data-srow]").count();
const wanted = process.argv.slice(2);
const out = "out/recheck-792";
await mkdir(out, { recursive: true });
const { areas } = loadCoverage();
// 760x768 at 125% as the browser's own zoom gives it. The gate's profile sets
// CSS zoom on the page instead, which also makes 100dvh taller than the window.
delete profiles["narrow-large-text"];
profiles["zoom-125"] = { width: 608, height: 614 };
const wait = { state: "visible", timeout: 8_000 };
const records = [];
const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
try {
  // Each lane and size has its own host and records; a few run at a time.
  const jobs = Object.keys(LANES).flatMap((lane) =>
    Object.keys(profiles).map((profile) => `${lane}/${profile}`),
  );
  const queue = wanted.length
    ? jobs.filter((job) => wanted.some((name) => job.startsWith(name)))
    : jobs;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (queue.length) {
        const [lane, profile] = queue.shift().split("/");
        const app = await startAppHost();
        try {
          await runLane(lane, LANES[lane], profile, app);
        } finally {
          await app.stop();
        }
      }
    }),
  );
} finally {
  await browser.close();
  await writeFile(
    path.join(out, "report.json"),
    JSON.stringify(records, null, 2) + "\n",
  );
}
console.log(
  `${records.filter((r) => r.status === "PASS").length} of ${records.length} passed`,
);

function must(value, message) {
  if (!value) throw new Error(message);
}

/** The signed-in person's own API calls, for setup and for reading back. */
async function api(context, app) {
  const session = await (
    await context.request.get(`${app.origin}/cloud-api/api/session`)
  ).json();
  return async (method, url, data) => {
    const response = await context.request.fetch(
      `${app.origin}/cloud-api${url}`,
      {
        method,
        headers: { origin: app.origin, "x-vera-csrf": session.csrfToken },
        ...(data === undefined ? {} : { data }),
      },
    );
    must(
      response.ok(),
      `${method} ${url}: ${response.status()} ${(await response.text()).slice(0, 300)}`,
    );
    return response.json();
  };
}

async function runLane(lane, { role, code, desktop }, profile, app) {
  const project = `/api/projects/${app.sampleProject}`;
  const ownerContext = await newAppContext(browser, app);
  const owner = await api(ownerContext, app);
  if (code) {
    const guest = await newAppContext(browser, app, code);
    const ask = await api(guest, app);
    const { handle } = await ask("GET", "/api/session/profile");
    const invitation = await owner("POST", `${project}/invitations`, {
      handle,
      role,
      idempotencyKey: randomUUID(),
      expiresInDays: 7,
    });
    await ask("PATCH", `/api/project-invitations/${invitation.id}`, {
      decision: "accept",
      expectedVersion: invitation.version,
      idempotencyKey: randomUUID(),
    });
    await guest.close();
  }
  const canWrite = role !== "viewer";
  const canHide = role === "owner";
  const context = await newAppContext(browser, app, code ?? app.code);
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const { width, height } = profiles[profile];
  await page.setViewportSize({ width, height });
  if (desktop) await page.addInitScript(desktopBridge);
  const ctx = {
    page,
    app,
    project,
    profile,
    owner,
    canWrite,
    canHide,
    desktop,
    view: page.getByRole("region", { name: "Research sources" }),
    shot: async (name) => {
      const image = `${lane}-${name}-${profile}.png`;
      await page.screenshot({
        path: path.join(out, image),
        animations: "disabled",
      });
      return image;
    },
  };
  // The paging rows add 36 sources, so they run last.
  for (const rows of [mainRows, pagingRows]) {
    if (rows === pagingRows) await addSources(owner, project);
    for (const [row, run] of Object.entries(rows)) {
      const record = { lane, profile, row };
      const start = Date.now();
      try {
        await open(ctx);
        Object.assign(record, { status: "PASS" }, await run(ctx));
        must(!errors.length, `page errors: ${errors.join("; ")}`);
      } catch (error) {
        Object.assign(record, {
          status: "FAIL",
          observed: String(error).split("\n").slice(0, 3).join(" "),
          image: await ctx
            .shot(`FAIL-${row.replace(/\W+/g, "-")}`)
            .catch(() => undefined),
        });
      }
      errors.length = 0;
      await page.unrouteAll({ behavior: "ignoreErrors" });
      records.push(record);
      console.log(
        `${record.status} ${lane}/${profile} ${row} (${((Date.now() - start) / 1000).toFixed(1)}s): ${record.observed}`,
      );
    }
  }
  await context.close();
  await ownerContext.close();
}

/** Open Sources from a fresh page load, as a person would after signing in. */
async function open({ page, app, view, desktop }) {
  await page.goto(`${app.origin}/`, { waitUntil: "load" });
  if (!desktop)
    await page
      .getByRole("link", { name: /^Open Urban Heat Research in Research/ })
      .click();
  else {
    const title = page.locator(".research-project-switcher select");
    await title.waitFor({ state: "attached", timeout: 8_000 });
    if (
      (await title.locator("option:checked").textContent()) !==
      "Urban Heat Research"
    )
      await title.selectOption({ label: "Urban Heat Research" });
  }
  await view.locator("[data-srow]").first().waitFor(wait);
  await page.waitForTimeout(150);
}

/** The gate's own geometry rules, on a state the gate does not open. */
async function geometry({ view, page, profile }) {
  const found = [];
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(100);
  for (const id of ["sources", "sources-toolbar"]) {
    const area = areas.find((a) => a.id === id);
    const sample = await page.locator(area.selector).evaluate(measureArea);
    found.push(...geometryFailures(area, profile, sample));
  }
  must(!found.length, `geometry: ${found.join("; ")}`);
  must(await view.isVisible(), "Sources is not visible");
}

async function settle(check, message) {
  let last;
  for (let i = 0; i < 50; i++) {
    last = await check();
    if (last === true) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${message}; saw ${JSON.stringify(last)}`);
}

async function addSources(owner, project) {
  const confirmed = (value) => ({ value, state: "confirmed" });
  const add = (title, subtype) =>
    owner("POST", `${project}/sources`, {
      kind: "offline",
      bibliography: {
        title: confirmed(title),
        authors: confirmed(["Ana Whitcomb"]),
      },
      details: { subtype },
    });
  // The article is added first, so newest-first puts it after the books.
  await add("Cooling the corridor: notes from a field season", "print_article");
  for (let i = 1; i <= 35; i++)
    await add(`City shade survey, volume ${i}`, "book");
}

// The signed-in Desktop app's bridge, passing calls to the same real API.
function desktopBridge() {
  const expiresAt = "2027-01-01T00:00:00.000Z";
  const nothing = () => () => undefined;
  window.researchVideoDesktop = {
    getStatus: async () => ({
      auth: { state: "signed_in", expiresAt },
      services: [],
    }),
    onNotificationNavigation: nothing,
    getNotificationSupport: async () => ({
      available: false,
      reason: "unsupported_platform",
    }),
    onModelDownloadProgress: nothing,
    getSetup: async () => ({
      setup: {
        schemaVersion: 1,
        rightsAcknowledged: true,
        privacyAcknowledged: false,
        workerEnabled: false,
        translationConsent: false,
        captionProvider: "disabled",
        mediaProvider: "disabled",
        exportSourceProvider: "disabled",
        speechToTextProvider: "disabled",
        translationProvider: "disabled",
        updatedAt: expiresAt,
      },
      activeComponents: [],
    }),
    getReadiness: async () => ({
      schemaVersion: 1,
      generatedAt: expiresAt,
      components: [],
      operations: [],
    }),
    async request({ target, path, method, body }) {
      if (target === "local")
        return { status: 404, body: "{}", contentType: "application/json" };
      const headers = {};
      if (method !== "GET" && method !== "HEAD") {
        const session = await fetch("/cloud-api/api/session").then((r) =>
          r.json(),
        );
        headers["x-vera-csrf"] = session.csrfToken;
        headers["content-type"] = "application/json";
      }
      const response = await fetch(`/cloud-api${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
      });
      return {
        status: response.status,
        body: await response.text(),
        contentType: response.headers.get("content-type") ?? "application/json",
      };
    },
  };
}
