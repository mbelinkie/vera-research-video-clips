// Library list and item details in the actual hosted app (#793): every control
// is used on the real cloud API with synthetic data, and what should persist is
// read again after a reload. No request leaves the machine.
//   npm run build:web && node scripts/capture-library-recheck.mjs
// Pictures and report.json go to out/library-recheck. A failed row exits 1; the
// pictures are evidence for a person to look at, not an automatic pass.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "@playwright/test";
import {
  APP_STATE_OPENERS,
  LAUNCH_ARGS,
  newAppContext,
  startAppHost,
} from "./visual-fidelity-capture.mjs";
import { profiles } from "./research-composition.mjs";

const out = "out/library-recheck";
await mkdir(out, { recursive: true });
const sha = execFileSync("git", ["rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();
const rows = [];
const KINDS = {
  clip: "eleven degrees cooler",
  quote: "Shade is infrastructure",
  still: "Thermal map, Fairmount",
  audio: "Ortiz on night-time heat",
};

/** One inventory row: what was done, and whether it did what it should. */
async function check(role, size, name, act) {
  const row = {
    name,
    renderer: role.endsWith("(Desktop)")
      ? "Desktop entry point in Chromium"
      : "hosted Web",
    role,
    size,
  };
  try {
    row.observed = (await act()) ?? "as expected";
    row.status = "PASS";
  } catch (error) {
    row.observed = String(error?.message ?? error).slice(0, 600);
    row.status = "FAIL";
  }
  rows.push(row);
}

/** The signed-in member's own cloud API, with their session and CSRF token. */
async function api(app, context, method, path, data) {
  const base = `${app.origin}/cloud-api`;
  const session = await context.request.get(`${base}/api/session`);
  const { csrfToken } = await session.json();
  const response = await context.request.fetch(`${base}${path}`, {
    method,
    headers: { origin: app.origin, "x-vera-csrf": csrfToken },
    ...(data === undefined ? {} : { data }),
  });
  assert.ok(
    response.ok(),
    `${method} ${path}: ${response.status()} ${await response.text()}`,
  );
  return response.status() === 204 ? undefined : response.json();
}

/** A fresh app with an Editor and a Viewer, joined by invitation, and audio. */
async function start(browser) {
  const app = await startAppHost();
  const project = `/api/projects/${app.sampleProject}`;
  const owner = await newAppContext(browser, app);
  await owner.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: app.origin,
  });
  const join = async (code, role) => {
    const context = await newAppContext(browser, app, code);
    const { handle } = await api(app, context, "GET", "/api/session/profile");
    const invitation = await api(app, owner, "POST", `${project}/invitations`, {
      handle,
      role,
      idempotencyKey: randomUUID(),
      expiresInDays: 7,
    });
    await api(
      app,
      context,
      "PATCH",
      `/api/project-invitations/${invitation.id}`,
      {
        decision: "accept",
        expectedVersion: invitation.version,
        idempotencyKey: randomUUID(),
      },
    );
    return context;
  };
  const viewer = await join("shell-viewer", "viewer");
  const editor = await join("shell-editor", "editor");
  const sources = await api(app, owner, "GET", `${project}/sources?limit=100`);
  await api(app, owner, "POST", `${project}/items`, {
    sourceId: sources.find((source) => source.kind === "audio").id,
    kind: "audio",
    content: {
      startMs: 61_000,
      endMs: 73_500,
      title: "Ortiz on night-time heat",
      role: "speech",
    },
    topics: ["Canopy"],
    notes: "Best plain-language explanation",
  });
  return { app, project, owner, viewer, editor, sources };
}

/** A filter whose label wraps its select, so its name lists every option. */
const pick = (library, name) =>
  library.locator(
    `.research-library-more label:text-matches("^\\\\s*${name}") select`,
  );
const parts = (page) => {
  const library = page.getByRole("region", { name: "Research library" });
  const items = library.getByRole("listbox").getByRole("option");
  return {
    library,
    items,
    item: (text) => items.filter({ hasText: text }),
    detail: library.locator('section[aria-label="Library item detail"]'),
    count: library.locator('[data-f="shown"]'),
    note: library.locator('[data-f="libnote"]'),
  };
};
const settled = (page) =>
  page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((done) =>
      requestAnimationFrame(() => requestAnimationFrame(done)),
    );
  });
const tooWide = [];
const shot = async (page, name) => {
  await settled(page);
  const [content, frame] = await page.evaluate(() => [
    // The desktop frame scrolls itself, so its own overflow counts too.
    Math.max(
      document.documentElement.scrollWidth,
      ...[...document.querySelectorAll("main > *")].map(
        (node) => node.getBoundingClientRect().right,
      ),
    ),
    innerWidth,
  ]);
  if (content > frame + 2) tooWide.push(`${name}: ${content} of ${frame} px`);
  await page.screenshot({
    path: `${out}/${name}.png`,
    animations: "disabled",
  });
};
async function until(read, accept, label) {
  let value;
  for (const end = Date.now() + 12_000; Date.now() < end;) {
    value = await read();
    if (accept(value)) return value;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error(`${label}: saw ${JSON.stringify(value)}`);
}
async function openLibrary(context, app, size = profiles["1280x800"]) {
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  await page.setViewportSize(size);
  await APP_STATE_OPENERS.library(page, app);
  return page;
}
async function reopen(page, app) {
  await page.reload();
  // The app forgets the open project on a reload unless a source link names
  // it, so go back in through Projects when that is where it lands.
  const tab = page.locator('[data-restab="library"]');
  const link = page.getByRole("link", { name: /^Open Urban Heat Research/ });
  await tab.or(link).first().waitFor({ timeout: 30_000 });
  if (await link.count()) await link.click();
  await page
    .getByRole("navigation", { name: "Research" })
    .locator('[data-restab="library"]')
    .click();
  await parts(page).items.first().waitFor({ timeout: 30_000 });
}

/** The part of the detail the reader can see without scrolling. */
const onScreen = (locator) =>
  locator.evaluate((node) => {
    const { top, bottom, left, right } = node.getBoundingClientRect();
    return (
      top >= -1 &&
      left >= -1 &&
      bottom <= innerHeight + 1 &&
      right <= innerWidth + 1
    );
  });

async function looks(browser) {
  const { app, owner, viewer } = await start(browser);
  try {
    await Promise.all(
      Object.entries(profiles).map(async ([profile, size]) => {
        for (const [role, context] of [
          ["Producer", owner],
          ["Viewer", viewer],
        ]) {
          const page = await openLibrary(context, app, size);
          const { items, item, detail } = parts(page);
          if (size.largeText)
            await page.evaluate(() => {
              document.documentElement.style.zoom = "1.25";
            });
          const name = (what) => `${role.toLowerCase()}-${what}-${profile}`;
          await until(
            () => items.count(),
            (n) => n === 13,
            "rows",
          );
          await shot(page, name("list"));
          for (const [kind, text] of Object.entries(KINDS)) {
            await check(
              role,
              profile,
              `${kind}: open, detail in view`,
              async () => {
                await item(text).click();
                // Its source has loaded: its card names a kind of source.
                await detail
                  .getByText(/· (YouTube|Web page|Image|Audio)$/)
                  .first()
                  .waitFor();
                if (kind === "still")
                  await detail
                    .getByRole("img", { name: /Thermal map of/ })
                    .waitFor();
                if (kind === "audio")
                  await detail
                    .locator("canvas, audio")
                    .first()
                    .waitFor({ state: "attached" });
                await shot(page, name(kind));
                const close = detail.getByRole("button", {
                  name: /Close detail|Back to Library/,
                });
                const seen = await onScreen(close);
                // A click would scroll it into view and hide the defect.
                await close.click();
                assert.ok(seen, "the open detail is off screen");
                return "the detail's own controls are on screen";
              },
            );
          }
          await page.close();
        }
      }),
    );
  } finally {
    await app.stop();
  }
}

const kindsShown = (items) =>
  items.evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute("aria-label").split(".")[0]),
  );

/** Every filter, sort, chip and page on the list. */
async function filters(browser) {
  const { app, project, owner, editor, sources } = await start(browser);
  try {
    const page = await openLibrary(owner, app);
    const { library, items, item, detail, count } = parts(page);
    const role = "Producer";
    const size = "1280x800";
    const rowsAre = (n) =>
      until(
        () => items.count(),
        (value) => value === n,
        `expected ${n} rows`,
      );
    const chip = (label) => library.getByRole("button", { name: label });
    await rowsAre(13);
    for (const [value, name, total] of [
      ["clip", "Clip", 6],
      ["quote", "Quote", 5],
      ["still", "Still", 1],
      ["audio", "Audio", 1],
    ])
      await check(role, size, `Kind: ${name}, then its chip`, async () => {
        await library.locator('[data-f="kind"]').selectOption(value);
        await rowsAre(total);
        assert.deepEqual([...new Set(await kindsShown(items))], [name]);
        const label = await until(
          () => count.innerText(),
          (text) => text === `Showing ${total} of 13 items`,
          "count",
        );
        await chip("Remove kind filter").click();
        await rowsAre(13);
        assert.equal(
          await page.evaluate(() => document.activeElement.dataset.f),
          "search",
        );
        return `${label}; the chip clears it and focus goes to Search`;
      });
    for (const [value, first] of [
      ["old", "cheapest air conditioner"],
      [
        "src",
        "eleven degrees|centers|Plant early|block-by-block|instruments|1:46",
      ],
      ["new", "Ortiz on night-time"],
    ])
      await check(role, size, `Sort: ${value}`, async () => {
        await library.locator('[data-f="sort"]').selectOption(value);
        return until(
          () => items.first().innerText(),
          (text) => new RegExp(first, "u").test(text),
          "first row",
        ).then(
          (text) => `first row: ${text.split("\n").slice(0, 3).join(" / ")}`,
        );
      });
    await check(role, size, "Mine, then its chip", async () => {
      await library.locator('[data-f="act-mine"]').click();
      await rowsAre(5);
      const texts = await items.allInnerTexts();
      assert.ok(texts.every((text) => text.includes("you ·")));
      await chip("Remove activity filter").click();
      await rowsAre(13);
      return "5 rows, all logged by you";
    });
    await check(role, size, "Topic", async () => {
      const topic = pick(library, "Topic");
      assert.deepEqual(await topic.locator("option").allInnerTexts(), [
        "All Topics",
        "Canopy",
      ]);
      await topic.selectOption("Canopy");
      await rowsAre(2);
      await chip("Remove topic filter").click();
      await rowsAre(13);
    });
    for (const [name, total] of [
      ["Alex Rivera", 5],
      ["Jun Park", 4],
      ["Maya Chen", 4],
      ["Jonah Lee", 0],
      ["Dana Reyes", 0],
    ])
      await check(role, size, `Logger: ${name}`, async () => {
        await pick(library, "Logger").selectOption({ label: name });
        await rowsAre(total);
        if (!total)
          await library.getByText("No logged items match this view.").waitFor();
        await chip("Show all").click();
        await rowsAre(13);
        return `${total} rows; Show all restores 13`;
      });
    await check(role, size, "Export status: every option", async () => {
      const status = pick(library, "Export status");
      const options = await status
        .locator("option")
        .evaluateAll((nodes) =>
          nodes.map((node) => [node.value, node.textContent]),
        );
      for (const [value, label] of options) {
        await status.selectOption(value);
        await until(
          () => count.innerText(),
          (text) =>
            value
              ? /^Showing \d+ of 13 items$/u.test(text)
              : text === "All 13 items",
          label,
        );
      }
      await status.selectOption("");
      await rowsAre(13);
      return options.map(([, label]) => label).join(", ");
    });
    await check(role, size, "Search, no match, its chip", async () => {
      const search = library.locator('[data-f="search"]');
      await search.fill("canopy");
      await until(
        () => items.count(),
        (n) => n > 0 && n < 13,
        "matches",
      );
      await search.fill("zzz nothing");
      await rowsAre(0);
      await library.getByText("No logged items match this view.").waitFor();
      await shot(page, "producer-no-match-1280x800");
      await chip("Clear search").click();
      await rowsAre(13);
      assert.equal(await search.inputValue(), "");
    });
    await check(
      role,
      size,
      "Combined filters, all chips, Show all",
      async () => {
        await library.locator('[data-f="act-mine"]').click();
        await library.locator('[data-f="kind"]').selectOption("quote");
        await library.locator('[data-f="search"]').fill("a");
        await pick(library, "Topic").selectOption("Canopy");
        await rowsAre(1);
        await shot(page, "producer-chips-1280x800");
        await chip("Show all").click();
        await rowsAre(13);
        await until(
          () => count.innerText(),
          (text) => text === "All 13 items",
          "count",
        );
      },
    );
    await check(
      role,
      size,
      "New: another member's item since the last visit",
      async () => {
        await api(app, editor, "POST", `${project}/items`, {
          sourceId: sources.find((s) =>
            s.bibliography.title?.value.startsWith("The block where"),
          ).id,
          kind: "quote",
          content: { text: "Added by an Editor while you were away." },
          topics: [],
          notes: "",
        });
        await reopen(page, app);
        await rowsAre(14);
        await library.locator('[data-f="act-new"]').click();
        await rowsAre(1);
        const text = await items.first().innerText();
        assert.match(text, /Added by an Editor/u);
        await shot(page, "producer-new-1280x800");
        await chip("Remove New filter").click();
        await rowsAre(14);
        return text.replaceAll("\n", " / ");
      },
    );
    await check(
      role,
      size,
      "Paging: Next, Previous, last page, and the detail's own Next",
      async () => {
        for (let n = 0; n < 60; n += 10)
          await Promise.all(
            Array.from({ length: 10 }, (_, i) =>
              api(app, editor, "POST", `${project}/items`, {
                sourceId: sources[0].id,
                kind: "quote",
                content: { text: `Paging quote ${n + i + 1}` },
                topics: [],
                notes: "",
              }),
            ),
          );
        await reopen(page, app);
        const pages = library.locator(".research-pagination");
        const ids = () =>
          items.evaluateAll((nodes) => nodes.map((node) => node.dataset.row));
        const next = pages.getByRole("button", { name: "Next" });
        await rowsAre(30);
        const seen = await ids();
        await items.last().click();
        const place = async (expected) =>
          until(
            async () => (await detail.innerText()).match(/\d+ of \S+/u)?.[0],
            (text) => text === expected,
            "the open item's place",
          );
        await place("30 of 74");
        await shot(page, "producer-page-1-last-1280x800");
        // The detail's own Next and Previous cross the page and come back.
        await detail.getByRole("button", { name: "Next ›" }).click();
        await place("31 of 74");
        await pages.getByText("Page 2").waitFor();
        assert.ok(!seen.includes((await ids())[0]));
        await shot(page, "producer-page-2-first-1280x800");
        await detail.getByRole("button", { name: "‹ Previous" }).click();
        await place("30 of 74");
        await pages.getByText("Page 1").waitFor();
        for (const [number, total] of [
          [2, 30],
          [3, 14],
        ]) {
          await next.click();
          await pages.getByText(`Page ${number}`).waitFor();
          await rowsAre(total);
          await until(
            async () => (await ids()).some((id) => seen.includes(id)),
            (repeated) => !repeated,
            "a new page",
          );
          seen.push(...(await ids()));
        }
        assert.equal(new Set(seen).size, 74);
        assert.ok(await next.isDisabled());
        await shot(page, "producer-page-3-1280x800");
        await pages.getByRole("button", { name: "Previous" }).click();
        await rowsAre(30);
        return "30, 30 and 14 rows, none repeated; the detail's Next went from 30 to 31 of 74, and Previous came back";
      },
    );
    await page.close();
  } finally {
    await app.stop();
  }
}

/** Changes that must persist, by a writer; and the same controls for a Viewer. */
async function changes(browser) {
  const { app, project, owner, viewer } = await start(browser);
  try {
    const page = await openLibrary(owner, app);
    const { library, items, item, detail, note } = parts(page);
    const role = "Producer";
    const size = "1280x800";
    const focused = () =>
      page.evaluate(() => {
        const node = document.activeElement;
        return node.dataset.f || node.getAttribute("role") || node.textContent;
      });
    const open = async (text) => {
      await item(text).click();
      await detail.getByRole("button", { name: /Open source/ }).waitFor();
    };
    const menu = async () => {
      await detail.locator('[data-f="item-menu"]').click();
      await detail.getByRole("menu").waitFor();
    };
    await check(role, size, "Copy with citation, each kind", async () => {
      const copied = [];
      for (const text of Object.values(KINDS)) {
        await open(text);
        await until(
          () => detail.innerText(),
          (value) => !/^\s*·\s*$/mu.test(value),
          "source loaded",
        );
        await page.evaluate(() => navigator.clipboard.writeText(""));
        await detail.getByRole("button", { name: /^Copy/ }).click();
        copied.push(
          await until(
            () => page.evaluate(() => navigator.clipboard.readText()),
            (value) => !!value,
            "clipboard",
          ),
        );
      }
      return copied.map((text) => text.replace("\n", " | ")).join(" || ");
    });
    await check(role, size, "Open source, each kind", async () => {
      const opened = [];
      for (const text of Object.values(KINDS)) {
        await open(text);
        await detail.getByRole("button", { name: /Open source/ }).click();
        const workspace = page.getByRole("region", {
          name: /Source workspace|Audio workspace|Still/,
        });
        const title = page.locator('[data-f="srctitle"]').first();
        await workspace.or(title).first().waitFor();
        await page.waitForTimeout(400);
        opened.push(
          (await title.count())
            ? await title.innerText()
            : (await workspace.first().innerText()).split("\n")[0],
        );
        await page.locator('[data-restab="library"]').click();
        await items.first().waitFor();
      }
      return opened.join(" | ");
    });
    await check(role, size, "Previous, Next, Close and row keys", async () => {
      await open(KINDS.quote);
      await detail.getByRole("button", { name: "Next ›" }).click();
      await until(
        () => detail.innerText(),
        (t) => t.includes("3 of 13"),
        "Next",
      );
      await detail.getByRole("button", { name: "‹ Previous" }).click();
      await until(
        () => detail.innerText(),
        (t) => t.includes("2 of 13"),
        "Previous",
      );
      await detail.getByRole("button", { name: "Close detail" }).click();
      assert.equal(await focused(), "option");
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");
      await until(
        () => detail.innerText(),
        (t) => t.includes("13 of 13"),
        "End",
      );
      assert.ok(
        await detail.getByRole("button", { name: "Next ›" }).isDisabled(),
      );
      await page.keyboard.press("Home");
      await until(
        () => detail.innerText(),
        (t) => t.includes("1 of 13"),
        "Home",
      );
      assert.ok(
        await detail.getByRole("button", { name: "‹ Previous" }).isDisabled(),
      );
      await detail.getByRole("button", { name: "Close detail" }).click();
    });
    await check(role, size, "Clip: Play, then Pause", async () => {
      await open(KINDS.clip);
      await until(
        () =>
          detail
            .locator(".library-detail-embed")
            .getAttribute("data-player-state"),
        (state) => state === "ready",
        "player",
      );
      await detail.getByRole("button", { name: /^Play this clip/ }).click();
      await shot(page, "producer-clip-playing-1280x800");
      assert.equal(await focused(), "pv-stop");
      await detail.getByRole("button", { name: "Pause" }).click();
      assert.equal(await focused(), "pv-play");
      return (await detail.innerText()).match(/Paused at.*/u)[0];
    });
    await check(role, size, "Audio: player and Play selection", async () => {
      await open(KINDS.audio);
      const play = detail.getByRole("button", { name: "Play selection" });
      await play.scrollIntoViewIfNeeded();
      await shot(page, "producer-audio-player-1280x800");
      assert.ok(await play.isDisabled());
      return `off: ${(await detail.innerText()).match(/Shared preview.*/u)[0]}`;
    });
    for (const [kind, text] of Object.entries(KINDS))
      await check(
        role,
        size,
        `${kind}: menu by keyboard, Escape, Delete…`,
        async () => {
          await open(text);
          await detail.locator('[data-f="item-menu"]').focus();
          await page.keyboard.press("Enter");
          await detail.getByRole("menu").waitFor();
          assert.equal(await focused(), "mi-hide");
          await page.keyboard.press("ArrowDown");
          assert.equal(await focused(), "mi-delete");
          const remove = detail.getByRole("menuitem", { name: /^Delete/ });
          const off = (await remove.getAttribute("aria-disabled")) === "true";
          const tip = off ? await library.getByRole("tooltip").innerText() : "";
          await shot(page, `producer-menu-${kind}-1280x800`);
          assert.equal(off, kind !== "quote");
          await page.keyboard.press("Escape");
          assert.equal(await detail.getByRole("menu").count(), 0);
          assert.equal(await focused(), "item-menu");
          return off ? `Delete… is off: ${tip}` : "Delete… is on";
        },
      );
    await check(role, size, "Menu closes on a click elsewhere", async () => {
      await open(KINDS.quote);
      await menu();
      await library.locator('[data-f="shown"]').click();
      await page.waitForTimeout(200);
      assert.equal(await detail.getByRole("menu").count(), 0, "it stays open");
    });
    await page.keyboard.press("Escape");
    await check(role, size, "Menu closes when Tab leaves it", async () => {
      await open(KINDS.clip);
      await menu();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      await page.waitForTimeout(200);
      assert.equal(await detail.getByRole("menu").count(), 0, "it stays open");
    });
    await reopen(page, app);
    await check(
      role,
      size,
      "Hide, Undo; hide, reload, Show hidden, Unhide, reload",
      async () => {
        await open(KINDS.still);
        await menu();
        await page.keyboard.press("Enter");
        await until(
          () => items.count(),
          (n) => n === 12,
          "hidden",
        );
        assert.equal(await focused(), "lib-undo");
        const undo = library.locator('[data-f="lib-undo"]');
        await shot(page, "producer-hidden-note-1280x800");
        const seen = await onScreen(undo);
        await undo.click();
        await until(
          () => items.count(),
          (n) => n === 13,
          "undone",
        );
        await open(KINDS.still);
        await menu();
        await page.keyboard.press("Enter");
        await until(
          () => items.count(),
          (n) => n === 12,
          "hidden again",
        );
        await reopen(page, app);
        await until(
          () => items.count(),
          (n) => n === 12,
          "still hidden",
        );
        await library.locator('[data-f="lib-showhidden"]').click();
        await until(
          () => items.count(),
          (n) => n === 1,
          "hidden list",
        );
        await open(KINDS.still);
        await shot(page, "producer-hidden-item-1280x800");
        await detail.locator('[data-f="unhide"]').click();
        await until(
          () => items.count(),
          (n) => n === 13,
          "back",
        );
        await reopen(page, app);
        await until(
          () => items.count(),
          (n) => n === 13,
          "back after reload",
        );
        assert.ok(seen, "Undo is off screen after hiding");
      },
    );
    await check(
      role,
      size,
      "Quoted person: edit and add, saved and reloaded",
      async () => {
        for (const [text, button, name] of [
          [KINDS.quote, "Edit", "Marisol Vega-Ruiz"],
          ["cheapest air conditioner", "Add quoted person", "Ines Duarte"],
        ]) {
          await open(text);
          await detail
            .getByRole("button", { name: button, exact: true })
            .click();
          const field = detail.getByLabel("Speaker name");
          await field.fill(name);
          await shot(
            page,
            `producer-person-${button.split(" ")[0].toLowerCase()}-1280x800`,
          );
          await detail.getByRole("button", { name: /^Save/ }).first().click();
          await until(
            () => detail.locator('[data-f="qp-block"]').innerText(),
            (value) => value.includes(name),
            "saved name",
          );
        }
        await reopen(page, app);
        await open(KINDS.quote);
        const again = await detail.locator('[data-f="qp-block"]').innerText();
        assert.match(again, /Marisol Vega-Ruiz/u);
        await open("cheapest air conditioner");
        assert.match(
          await detail.locator('[data-f="qp-block"]').innerText(),
          /Ines Duarte/u,
        );
      },
    );
    await check(
      role,
      size,
      "Clip notes and Topics: cancel, save, reload, filter",
      async () => {
        await open(KINDS.clip);
        const edit = detail.getByRole("button", {
          name: "Edit notes and Topics",
        });
        await edit.click();
        await detail.getByLabel("Notes").fill("Not kept");
        await detail.getByRole("button", { name: "Cancel" }).click();
        await until(
          focused,
          (value) => value === "Edit notes and Topics",
          "focus",
        );
        assert.doesNotMatch(await detail.innerText(), /Not kept/u);
        await edit.click();
        await detail.getByLabel("Notes").fill("Opens the canopy section");
        await detail
          .getByLabel("Topics", { exact: true })
          .fill("Canopy, Survey");
        await shot(page, "producer-clip-edit-1280x800");
        await detail
          .getByRole("button", { name: "Save clip metadata" })
          .click();
        await until(
          () => detail.innerText(),
          (t) => t.includes("Canopy, Survey"),
          "saved",
        );
        await reopen(page, app);
        await open(KINDS.clip);
        assert.match(
          await detail.innerText(),
          /Canopy, Survey[\s\S]*Opens the canopy section/u,
        );
        await pick(library, "Topic").selectOption("Survey");
        await until(
          () => items.count(),
          (n) => n === 1,
          "filtered by the new Topic",
        );
        await library.getByRole("button", { name: "Show all" }).click();
      },
    );
    await check(
      role,
      size,
      "Delete a quote: cancel, confirm, reload",
      async () => {
        await open("cheapest air conditioner");
        for (const accept of [false, true]) {
          await menu();
          page.once("dialog", (dialog) =>
            accept ? dialog.accept() : dialog.dismiss(),
          );
          await detail.getByRole("menuitem", { name: /^Delete/ }).click();
          await until(
            () => items.count(),
            (n) => n === (accept ? 12 : 13),
            "rows",
          );
        }
        const said = await note.innerText();
        await reopen(page, app);
        await until(
          () => items.count(),
          (n) => n === 12,
          "gone after reload",
        );
        return said;
      },
    );
    const reader = await openLibrary(viewer, app);
    const read = parts(reader);
    for (const [kind, text] of Object.entries(KINDS))
      await check(
        "Viewer",
        size,
        `${kind}: no write control works`,
        async () => {
          await read.item(text).click();
          const more = read.detail.locator('[data-f="item-menu"]');
          await more.hover();
          const tip = await read.library.getByRole("tooltip").innerText();
          await more.click({ force: true });
          assert.equal(await read.detail.getByRole("menu").count(), 0);
          assert.equal(
            await read.detail
              .getByRole("button", { name: "Edit notes and Topics" })
              .count(),
            0,
          );
          if (kind === "quote") {
            await read.detail
              .locator('[data-f="qp-edit"]')
              .click({ force: true });
            assert.equal(
              await read.detail.getByLabel("Speaker name").count(),
              0,
            );
            await shot(reader, "viewer-quote-edit-off-1280x800");
          }
          return tip;
        },
      );
    await check(
      "Viewer",
      size,
      "The server refuses the same writes",
      async () => {
        const [first] = await api(
          app,
          viewer,
          "GET",
          `${project}/items?limit=1`,
        );
        for (const [method, path, body] of [
          ["PUT", "/hidden", { hidden: true }],
          ["PATCH", "", { expectedVersion: first.version, notes: "no" }],
          ["DELETE", "", { expectedVersion: first.version }],
        ])
          await assert.rejects(
            api(
              app,
              viewer,
              method,
              `${project}/items/${first.id}${path}`,
              body,
            ),
            /: 403 /u,
          );
        return "403 for hide, edit and delete";
      },
    );
    await page.close();
  } finally {
    await app.stop();
  }
}

/** Web export, from a clip logged in the app to each state it can reach. */
async function webExport(browser) {
  const { app, project, owner, viewer } = await start(browser);
  try {
    const role = "Producer";
    const size = "1280x800";
    const page = await owner.newPage();
    page.setDefaultTimeout(8_000);
    await page.setViewportSize(profiles["1280x800"]);
    const { library, items, detail } = parts(page);
    await check(
      role,
      size,
      "Log a clip from the transcript; Library shows it",
      async () => {
        await APP_STATE_OPENERS["source-video"](page, app);
        const text = page.locator('[data-text="1"]');
        await text.waitFor({ timeout: 30_000 });
        for (let n = 0; n < 6; n += 1) await text.press("Shift+ArrowRight");
        await page.locator('[data-f="tools"] [data-f="log"]').click();
        await page.waitForTimeout(1_500);
        await page.locator('[data-restab="library"]').click();
        await until(
          () => items.count(),
          (n) => n === 14,
          "the new clip",
        );
        return (await items.first().innerText()).replaceAll("\n", " / ");
      },
    );
    const clip = () => items.first();
    const panel = detail.locator('[data-f="platform-actions"]');
    const rights = panel.getByRole("checkbox");
    const startButton = panel.getByRole("button", {
      name: "Start export",
      exact: true,
    });
    const says = (text) =>
      until(
        () => panel.innerText(),
        (value) => value.includes(text),
        text,
      );
    const openClip = async () => {
      await clip().click();
      await panel.waitFor();
    };
    const again = async () => {
      await reopen(page, app);
      await openClip();
    };
    await check(
      role,
      size,
      "Export: preset, rights, Cancel and Start",
      async () => {
        await openClip();
        await panel.locator('[data-f="export"]').click();
        await until(() => rights.isEnabled(), Boolean, "rights");
        assert.ok(await startButton.isDisabled());
        await panel.locator('[data-f="ex-preset"]').click();
        const presets = await panel
          .locator('[data-f="export-sheet"]')
          .innerText();
        await page.keyboard.press("Escape");
        await shot(page, "producer-export-ready-1280x800");
        await panel
          .getByRole("button", { name: "Cancel", exact: true })
          .click();
        assert.equal(
          await panel
            .locator('[data-f="export"]')
            .getAttribute("aria-expanded"),
          "false",
        );
        await panel.locator('[data-f="export"]').click();
        await rights.check();
        await startButton.click();
        await says("Waiting for VERA Desktop");
        await shot(page, "producer-export-waiting-1280x800");
        return presets.replaceAll("\n", " / ").slice(0, 300);
      },
    );
    await check(
      role,
      size,
      "Export request survives a reload; cancel; reload",
      async () => {
        await again();
        await says("Waiting for VERA Desktop");
        await panel.locator('[data-f="export-request-cancel"]').click();
        await says("Export canceled.");
        await again();
        await says("Export canceled.");
        await shot(page, "producer-export-canceled-1280x800");
      },
    );
    await check(role, size, "A second clip exports on its own", async () => {
      await APP_STATE_OPENERS["source-video"](page, app);
      const text = page.locator('[data-text="1"]');
      await text.waitFor({ timeout: 30_000 });
      for (let n = 0; n < 9; n += 1) await text.press("Shift+ArrowRight");
      await page.locator('[data-f="tools"] [data-f="log"]').click();
      await page.waitForTimeout(1_500);
      await page.locator('[data-restab="library"]').click();
      await until(
        () => items.count(),
        (n) => n === 15,
        "the second clip",
      );
      await openClip();
      await panel.locator('[data-f="export"]').click();
      await until(() => rights.isEnabled(), Boolean, "rights");
      await rights.check();
      await startButton.click();
      await says("Waiting for VERA Desktop");
    });
    await check(
      role,
      size,
      "Export status filter finds each exported clip",
      async () => {
        const found = {};
        const status = pick(library, "Export status");
        for (const value of ["queued", "canceled", "failed"]) {
          await status.selectOption(value);
          await library.getByText(/^Showing \d+ of 15 items$/).waitFor();
          await page.waitForTimeout(300);
          found[value] = await items.count();
        }
        await library.getByRole("button", { name: "Show all" }).click();
        assert.deepEqual(found, { queued: 1, canceled: 1, failed: 0 });
        return JSON.stringify(found);
      },
    );
    await check("Viewer", size, "Export is read-only", async () => {
      const reader = await openLibrary(viewer, app);
      const read = parts(reader);
      await read.items.first().click();
      const panel = read.detail.locator('[data-f="platform-actions"]');
      await until(
        () => panel.innerText(),
        (t) => /Waiting/u.test(t),
        "status",
      );
      const cancel = await panel
        .locator('[data-f="export-request-cancel"]')
        .count();
      assert.equal(cancel, 0);
      await panel.locator('[data-f="export"]').click();
      await shot(reader, "viewer-export-1280x800");
      assert.ok(
        await panel
          .getByRole("button", { name: "Start export", exact: true })
          .isDisabled(),
      );
      return (await panel.innerText()).replaceAll("\n", " / ").slice(0, 300);
    });
  } finally {
    await app.stop();
  }
}

/**
 * The Desktop entry point on the same catalog, with a synthetic bridge: no
 * native window, local file, download or render.
 */
async function desktop(browser) {
  const app = await startAppHost("library-export");
  try {
    await Promise.all(
      Object.entries(profiles).map(async ([profile, size]) => {
        const context = await newAppContext(browser, app);
        const page = await context.newPage();
        page.setDefaultTimeout(8_000);
        await page.setViewportSize(size);
        const { library, items, item, detail } = parts(page);
        await check(
          "Producer (Desktop)",
          profile,
          "Export sheet: preset, destination, Cancel",
          async () => {
            await APP_STATE_OPENERS["library-export"](page, app);
            if (size.largeText)
              await page.evaluate(() => {
                document.documentElement.style.zoom = "1.25";
              });
            const sheet = library.locator('[data-f="export-sheet"]');
            const text = (await sheet.innerText()).replaceAll("\n", " / ");
            await sheet.scrollIntoViewIfNeeded();
            await shot(page, `desktop-export-${profile}`);
            const start = sheet.getByRole("button", { name: "Start export" });
            assert.ok(await start.isDisabled());
            assert.ok(await library.locator('[data-f="ex-dest"]').isDisabled());
            await sheet
              .getByRole("button", { name: "Cancel", exact: true })
              .click();
            await sheet.waitFor({ state: "detached" });
            return text.slice(0, 400);
          },
        );
        await check(
          "Producer (Desktop)",
          profile,
          "List, each kind's detail, clip queue",
          async () => {
            await detail
              .getByRole("button", { name: /Close detail|Back to Library/ })
              .click();
            await until(
              () => items.count(),
              (n) => n === 12,
              "rows",
            );
            await page.evaluate(() => {
              scrollTo(0, 0);
              document.querySelector("main").scrollTo(0, 0);
            });
            await shot(page, `desktop-list-${profile}`);
            for (const text of [KINDS.quote, KINDS.still]) {
              await item(text).click();
              const close = detail.getByRole("button", {
                name: /Close detail|Back to Library/,
              });
              await close.waitFor();
              assert.ok(await onScreen(close), "the open detail is off screen");
              await close.click();
            }
            const queue = page.getByRole("article", { name: "Clip Library" });
            await queue.scrollIntoViewIfNeeded();
            await shot(page, `desktop-queue-${profile}`);
            return (await queue.innerText())
              .replaceAll("\n", " / ")
              .slice(0, 300);
          },
        );
        await context.close();
      }),
    );
  } finally {
    await app.stop();
  }
}

const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
try {
  await Promise.all([
    looks(browser),
    filters(browser),
    changes(browser),
    webExport(browser),
    desktop(browser),
  ]);
} finally {
  await browser.close();
}
// #811 owns the desktop header at 760px with 125% zoom. Anything else fails.
const owned = tooWide.filter((text) =>
  /^desktop-.*-narrow-large-text:/u.test(text),
);
if (owned.length)
  rows.push({
    name: "Desktop page is wider than its window",
    renderer: "Desktop entry point in Chromium",
    role: "Producer (Desktop)",
    size: "narrow-large-text",
    status: "KNOWN #811",
    observed: owned.join("; "),
  });
await check(
  "All",
  "all",
  "No other page is wider than its window",
  async () => {
    assert.deepEqual(
      tooWide.filter((text) => !owned.includes(text)),
      [],
    );
  },
);
await writeFile(
  `${out}/report.json`,
  JSON.stringify({ sha, rows }, null, 2) + "\n",
);
const failed = rows.filter((row) => row.status === "FAIL");
for (const row of rows)
  console.log(
    `${row.status} ${row.role} ${row.size} ${row.name}: ${row.observed}`,
  );
const passed = rows.filter((row) => row.status === "PASS");
console.log(
  `${passed.length} passed, ${rows.length - passed.length - failed.length} known, ${failed.length} failed`,
);
if (failed.length) process.exitCode = 1;
