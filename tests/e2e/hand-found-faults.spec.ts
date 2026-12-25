/**
 * The faults of #836, each used the way it was found: the built website,
 * signed in, against the real API. Set VERA_836_SHOTS to a folder to keep a
 * picture of each screen.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";

import { pdfFixture } from "../fixtures/pdf-document.ts";

const origin = "https://127.0.0.1:43177";
const shots = process.env.VERA_836_SHOTS;

test.describe.configure({ mode: "serial", timeout: 60_000 });

/** A player that is ready at once and stays where it is put. */
const player = `window.YT={PlayerState:{ENDED:0,PLAYING:1,PAUSED:2},Player:class{
  constructor(element,options){this.options=options;this.time=0;
    setTimeout(()=>options.events.onReady(),0)}
  cueVideoById(){} loadVideoById(){} destroy(){}
  getCurrentTime(){return this.time} getDuration(){return 600}
  playVideo(){} pauseVideo(){} seekTo(seconds){this.time=seconds}
  setVolume(){} mute(){} unMute(){}
}};window.onYouTubeIframeAPIReady?.();`;

type Person = { context: BrowserContext; csrf: string };
let owner: Person;
let viewer: Person;
let guest: Person;
let project: { id: string };

async function call<T>(
  person: Person,
  path: string,
  method = "GET",
  data?: unknown,
): Promise<T> {
  const response = await person.context.request.fetch(path, {
    method,
    headers: { origin, "x-vera-csrf": person.csrf },
    ...(data === undefined ? {} : { data }),
  });
  expect(response.ok(), `${method} ${path}: ${await response.text()}`).toBe(
    true,
  );
  return (await response.json()) as T;
}

async function signIn(
  browser: Browser,
  code: string,
  displayName: string,
): Promise<Person> {
  const context = await browser.newContext({
    baseURL: origin,
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 2,
  });
  context.setDefaultTimeout(10_000);
  await context.route(
    /^https:\/\/(?:[^/]+\.)?(?:youtube(?:-nocookie)?\.com|ytimg\.com)(?:\/|$)/u,
    (route) =>
      route.request().url().endsWith("/iframe_api")
        ? route.fulfill({ contentType: "application/javascript", body: player })
        : route.abort(),
  );
  const login = await context.request.get("/cloud-api/auth/login", {
    maxRedirects: 0,
  });
  const state = new URL(login.headers().location!).searchParams.get("state")!;
  const page = await context.newPage();
  await page.goto(
    `/cloud-api/auth/callback?state=${encodeURIComponent(state)}&code=${code}`,
  );
  const session = (await (
    await context.request.get("/cloud-api/api/session")
  ).json()) as { csrfToken: string };
  const person = { context, csrf: session.csrfToken };
  await call(person, "/cloud-api/api/session/register", "POST", {
    displayName,
  });
  await page.close();
  return person;
}

async function openProject(person: Person) {
  const page = await person.context.newPage();
  await page.goto("/");
  await page.locator(`[data-popen="${project.id}"]`).click();
  await expect(page.getByLabel("Target project")).toHaveValue(project.id);
  return page;
}

async function openSources(person: Person) {
  const page = await openProject(person);
  await page
    .getByRole("navigation", { name: "Research" })
    .locator('[data-restab="sources"]')
    .click();
  return page;
}

async function keep(page: Page, name: string, at?: Locator) {
  if (!shots) return;
  await at?.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(shots, `r-836-${name}-1280x800.png`) });
}

test.beforeAll(async ({ browser }) => {
  owner = await signIn(browser, "faults836owner", "Mira Chen");
  viewer = await signIn(browser, "faults836viewer", "Jonah Lee");
  guest = await signIn(browser, "faults836guest", "Theo Park");
  project = await call(owner, "/cloud-api/api/projects", "POST", {
    name: "Urban Heat Research",
    kind: "shared",
    visibility: "invitation_only",
  });
  const invitation = await call<{ id: string; version: number }>(
    owner,
    `/cloud-api/api/projects/${project.id}/members/by-email`,
    "POST",
    {
      email: "faults836viewer@example.test",
      role: "viewer",
      idempotencyKey: randomUUID(),
    },
  );
  await call(
    viewer,
    `/cloud-api/api/project-invitations/${invitation.id}`,
    "PATCH",
    {
      decision: "accept",
      expectedVersion: invitation.version,
      idempotencyKey: randomUUID(),
    },
  );
});

test.afterAll(async () => {
  for (const person of [owner, viewer, guest]) await person?.context.close();
});

test("#836 Cancel stops one queued video", async () => {
  await call(
    owner,
    `/cloud-api/api/projects/${project.id}/transcription-batches`,
    "POST",
    { name: "One video", inputs: ["Cancel83601"] },
  );
  const page = await openSources(owner);
  const row = page
    .locator("[data-srow]")
    .filter({ hasText: "Synthetic video" });
  await row
    .getByRole("button", { name: "Cancel transcription for Synthetic video" })
    .click();
  await expect(row.getByText("Canceled", { exact: true })).toBeVisible();
  await expect(row.getByText(/Unable to apply the change/)).toHaveCount(0);
  await keep(page, "cancel-one-video", row);
  await page.close();
});

test("#836 a range with no speech asks for a description in plain words", async () => {
  const { sourceId } = await call<{ sourceId: string }>(
    owner,
    `/__fixture/projects/${project.id}/transcript`,
    "POST",
  );
  const page = await openSources(owner);
  await page.locator(`[data-srow="${sourceId}"] [data-f="stitle"]`).click();
  const rail = page.getByRole("complementary", { name: "Player" });
  await expect(
    rail.locator('.video-rail-embed[data-player-state="ready"]'),
  ).toBeVisible();
  await rail.getByRole("button", { name: "Mark In at playhead" }).click();
  const out = rail.getByRole("textbox", { name: /^Out time/ });
  await rail.getByRole("slider", { name: "Seek" }).focus();
  await page.keyboard.press("ArrowRight");
  await rail.getByRole("button", { name: "Mark Out at playhead" }).click();
  await expect(out).not.toHaveValue("");
  const tools = rail.locator(".capture-tools");
  for (const label of ["Transcript unavailable", "No speech (attest)"]) {
    await rail.getByLabel("Speech status").selectOption({ label });
    const ask = tools.getByText(
      "Add a description of what’s on screen in this range.",
      { exact: true },
    );
    await expect(ask).toBeVisible();
    await expect(tools).not.toContainText('"code"');
    await keep(page, "no-speech-description", ask);
  }
  await page.close();
});

test("#836 an invitation names people, not internal codes", async () => {
  await call(
    owner,
    `/cloud-api/api/projects/${project.id}/members/by-email`,
    "POST",
    {
      email: "faults836guest@example.test",
      role: "researcher",
      idempotencyKey: randomUUID(),
    },
  );
  const page = await openProject(owner);
  await page.locator("[data-gear]").click();
  const settings = page.getByRole("dialog", { name: /^Project settings/ });
  const row = settings
    .getByRole("listitem")
    .filter({ hasText: "Invitation pending" });
  await expect(row).toContainText("faults836guest@example.test");
  await expect(
    row.getByRole("button", {
      name: "Withdraw the invitation to faults836guest@example.test",
    }),
  ).toBeVisible();
  await expect(settings).not.toContainText("user_");
  await keep(page, "invitation-pending", row);
  await page.close();

  const invited = await guest.context.newPage();
  await invited.goto("/");
  const access = invited.getByRole("article", { name: "Project access" });
  await expect(access).toContainText(
    "Urban Heat Research · Researcher · invited by Mira Chen",
  );
  await expect(access).not.toContainText("user_");
  await keep(invited, "invitation-received", access);
  await invited.close();
});

test("#836 the Kind menu finds the project's PDFs", async () => {
  const page = await openSources(owner);
  const kind = page.locator('[data-f="skind"]');
  await expect(kind.locator("option", { hasText: "Image" })).toHaveCount(1);
  await expect(kind.locator("option", { hasText: "PDF" })).toHaveCount(0);
  const saved = await owner.context.request.post(
    `/cloud-api/api/projects/${project.id}/pdfs/from-file`,
    {
      headers: { origin, "x-vera-csrf": owner.csrf },
      multipart: {
        metadata: JSON.stringify({
          title: "Heat plan.pdf",
          idempotencyKey: randomUUID(),
        }),
        pdf: {
          name: "Heat plan.pdf",
          mimeType: "application/pdf",
          buffer: Buffer.from(pdfFixture()),
        },
      },
    },
  );
  expect(saved.ok(), await saved.text()).toBe(true);
  await page.close();

  const again = await openSources(owner);
  const rows = again.locator("[data-srow]");
  await expect(rows.filter({ hasText: "Heat plan.pdf" })).toHaveCount(1);
  await again.locator('[data-f="skind"]').selectOption("PDF");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Heat plan.pdf");
  // The option stays while another kind is listed.
  await again.locator('[data-f="skind"]').selectOption("YouTube");
  await expect(rows.filter({ hasText: "Heat plan.pdf" })).toHaveCount(0);
  await again.locator('[data-f="skind"]').selectOption("PDF");
  await expect(rows).toHaveCount(1);
  await keep(again, "kind-pdf");
  await again.close();
});

test("#836 Escape in a person's menu closes only the menu", async () => {
  const page = await openProject(owner);
  const gear = page.locator("[data-gear]");
  await gear.click();
  const settings = page.getByRole("dialog", { name: /^Project settings/ });
  const more = settings.getByRole("button", {
    name: "More actions for Jonah Lee",
  });
  const menu = settings.getByRole("menu");
  for (const inside of [true, false]) {
    await more.click();
    if (inside) await menu.getByRole("menuitem").focus();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(settings).toBeVisible();
    await expect(more).toBeFocused();
  }
  await keep(page, "member-menu-escape", more);
  // With no menu open, Escape still closes the window.
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  await expect(gear).toBeFocused();
  await page.close();
});

test("#836 a still explains its crop and its source without internal terms", async () => {
  const canvasPage = await owner.context.newPage();
  const png = Buffer.from(
    await canvasPage.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 640;
      canvas.height = 360;
      const context = canvas.getContext("2d")!;
      context.fillStyle = "#7a5b2f";
      context.fillRect(0, 0, 640, 360);
      context.fillStyle = "#e0c58e";
      context.fillRect(200, 90, 240, 180);
      return canvas.toDataURL("image/png").split(",")[1]!;
    }),
    "base64",
  );
  const saved = await owner.context.request.post(
    `/cloud-api/api/projects/${project.id}/stills/from-file`,
    {
      headers: { origin, "x-vera-csrf": owner.csrf },
      multipart: {
        metadata: JSON.stringify({
          title: "Shade map",
          idempotencyKey: randomUUID(),
          topics: [],
        }),
        image: { name: "shade.png", mimeType: "image/png", buffer: png },
      },
    },
  );
  expect(saved.ok(), await saved.text()).toBe(true);
  const { sourceId } = (await saved.json()) as { sourceId: string };
  await canvasPage.close();
  const page = await openSources(owner);
  await page.locator(`[data-srow="${sourceId}"] [data-f="stitle"]`).click();
  const provenance = page.locator(".stills-provenance");
  await expect(provenance).toContainText("Image");
  await expect(provenance).not.toContainText(sourceId);
  await expect(provenance).not.toContainText(/[0-9a-f]{8}-/u);
  await keep(page, "still-provenance", provenance);
  await page.getByRole("button", { name: "Crop this still" }).click();
  const help = page.locator(".stills-crop-coordinates > p");
  await expect(help).toHaveText(
    "Drag on the image to draw a crop, drag inside to move, or drag a corner to resize. You can also use the arrow keys, or type values from 0 to 1, where 1 is the full width or height of the image.",
  );
  await keep(page, "crop-help", help);
  await page.close();
});

test("#836 a Viewer is offered a Why note only when there is one", async () => {
  type Source = { id: string; kind: string; version: number };
  const sources = await call<Source[]>(
    owner,
    `/cloud-api/api/projects/${project.id}/sources`,
  );
  const [bare, noted] = sources.filter(({ kind }) => kind === "youtube");
  await call(
    owner,
    `/cloud-api/api/projects/${project.id}/sources/${noted!.id}/reason`,
    "PATCH",
    { reason: "Shows the shade map", expectedReasonVersion: 0 },
  );
  const page = await openSources(viewer);
  const chip = page.locator('[data-f="why"]');
  const open = async (id: string) => {
    const read = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/sources/${id}/reason`) && response.ok(),
    );
    await page.locator(`[data-srow="${id}"] [data-f="stitle"]`).click();
    await read;
    await expect(page.getByTestId("youtube-source-view")).toBeVisible();
  };
  await open(bare!.id);
  await expect(chip).toBeHidden();
  await keep(page, "viewer-no-why-note");
  await page.locator('[data-f="back"]').click();
  await open(noted!.id);
  await expect(chip).toContainText("Shows the shade map");
  await chip.click();
  await expect(page.locator('[data-f="whypop"]')).toContainText(
    "Shows the shade map",
  );
  await page.close();

  const writing = await openSources(owner);
  await writing.locator(`[data-srow="${bare!.id}"] [data-f="stitle"]`).click();
  await expect(writing.locator('[data-f="why"]')).toHaveText("+ Why this?");
  await writing.close();
});
