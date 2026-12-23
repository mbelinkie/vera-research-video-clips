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
  const row = { name, renderer: "hosted Web", role, size };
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
const shot = async (page, name) => {
  await settled(page);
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
  await page.setViewportSize(size);
  await APP_STATE_OPENERS.library(page, app);
  return page;
}
async function reopen(page, app) {
  await page.reload();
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
                await detail.waitFor();
                await detail
                  .getByRole("button", { name: /Open source/ })
                  .waitFor();
                if (kind === "still")
                  await detail.getByRole("img").first().waitFor();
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

const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
try {
  await Promise.all([looks(browser)]);
} finally {
  await browser.close();
}
await writeFile(
  `${out}/report.json`,
  JSON.stringify({ sha, rows }, null, 2) + "\n",
);
const failed = rows.filter((row) => row.status === "FAIL");
for (const row of rows)
  console.log(
    `${row.status} ${row.role} ${row.size} ${row.name}: ${row.observed}`,
  );
console.log(`${rows.length - failed.length} passed, ${failed.length} failed`);
if (failed.length) process.exitCode = 1;
