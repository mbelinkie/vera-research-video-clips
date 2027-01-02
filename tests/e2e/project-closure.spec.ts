import { isKeywordRead } from "../fixtures/keyword-page-delta.ts";
/**
 * Archive, restore and delete on screen (#286): the built website, signed in as
 * each role, against the real API. Set VERA_286_SHOTS to a folder to keep a
 * picture of each state at both sizes. Every project here is made up.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
  type Route,
} from "@playwright/test";

const origin = "https://127.0.0.1:43177";
const shots = process.env.VERA_286_SHOTS;
const sizes = [
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
] as const;
const people = {
  owner: ["Mira Chen", undefined],
  producer: ["Sam Ortiz", "administrator"],
  editor: ["Jonah Lee", "editor"],
  researcher: ["Theo Park", "researcher"],
  viewer: ["Ada Moss", "viewer"],
  newcomer: ["Nia Cole", "viewer"],
} as const;
type Role = keyof typeof people;
type Person = {
  context: BrowserContext;
  csrf: string;
  id: string;
  handle: string;
};
const signedIn = {} as Record<Role, Person>;

test.describe.configure({ mode: "serial", timeout: 60_000 });

async function send(
  who: Role,
  path: string,
  method = "GET",
  data?: unknown,
): Promise<{ status: number; body: unknown }> {
  const { context, csrf } = signedIn[who];
  const response = await context.request.fetch("/cloud-api/api" + path, {
    method,
    headers: { origin, "x-vera-csrf": csrf },
    ...(data === undefined ? {} : { data }),
  });
  return {
    status: response.status(),
    body: await response.json().catch(() => undefined),
  };
}
async function call<T>(...request: Parameters<typeof send>): Promise<T> {
  const { status, body } = await send(...request);
  expect(status, `${request[1]}: ${JSON.stringify(body)}`).toBeLessThan(300);
  return body as T;
}

async function signIn(browser: Browser, role: Role): Promise<Person> {
  const context = await browser.newContext({
    baseURL: origin,
    ignoreHTTPSErrors: true,
    viewport: sizes[0],
    deviceScaleFactor: 2,
  });
  context.setDefaultTimeout(10_000);
  const login = await context.request.get("/cloud-api/auth/login", {
    maxRedirects: 0,
  });
  const state = new URL(login.headers().location!).searchParams.get("state")!;
  const page = await context.newPage();
  await page.goto(
    `/cloud-api/auth/callback?state=${encodeURIComponent(state)}&code=closure286${role}`,
  );
  const session = async () =>
    (await (await context.request.get("/cloud-api/api/session")).json()) as {
      csrfToken: string;
      user: { id: string };
    };
  signedIn[role] = {
    context,
    csrf: (await session()).csrfToken,
    id: "",
    handle: "",
  };
  await call(role, "/session/register", "POST", {
    displayName: people[role][0],
  });
  const { csrfToken, user } = await session();
  await page.close();
  signedIn[role].csrf = csrfToken;
  const { handle } = await call<{ handle: string }>(role, "/session/profile");
  return { context, csrf: csrfToken, id: user.id, handle };
}

/** A made-up project with one member of every role. */
async function create(name: string, members: readonly Role[] = ["producer"]) {
  const { id } = await call<{ id: string }>("owner", "/projects", "POST", {
    name,
    description: "Synthetic project for the archive and delete screens",
    kind: "shared",
    visibility: "invitation_only",
  });
  for (const who of members) {
    const invitation = await call<{ id: string; version: number }>(
      "owner",
      `/projects/${id}/invitations`,
      "POST",
      {
        handle: signedIn[who].handle,
        role: people[who][1],
        idempotencyKey: randomUUID(),
        expiresInDays: 7,
      },
    );
    await call(who, `/project-invitations/${invitation.id}`, "PATCH", {
      decision: "accept",
      expectedVersion: invitation.version,
      idempotencyKey: randomUUID(),
    });
  }
  return id;
}
const access = async (who: Role, id: string) =>
  (
    await call<{ project: { version: number; state: string; name: string } }>(
      who,
      `/projects/${id}/my-membership`,
    )
  ).project;
const change = async (who: Role, id: string, command: string) =>
  send(who, `/projects/${id}/state/${command}`, "POST", {
    expectedVersion: (await access(who, id)).version,
    idempotencyKey: randomUUID(),
  });

async function home(who: Role, size: (typeof sizes)[number] = sizes[0]) {
  const page = await signedIn[who].context.newPage();
  await page.setViewportSize(size);
  await page.goto("/");
  await expect(page.locator("[data-archived-link]")).toBeVisible();
  return page;
}
async function openProject(
  who: Role,
  id: string,
  size: (typeof sizes)[number] = sizes[0],
) {
  const page = await home(who, size);
  await page.locator(`[data-popen="${id}"]`).click();
  await expect(page.getByLabel("Target project")).toHaveValue(id);
  return page;
}
async function openGeneral(page: Page) {
  await page.locator("[data-gear]").click();
  await page.locator('[data-set-nav="general"]').click();
  await expect(page.locator('[data-sub="name"]')).toBeVisible();
  await expect(
    page.locator('[data-sub="archive"], [data-sub="delete"]'),
  ).toHaveCount(0);
  // Buttons follow the role, which is read with the members.
  await expect(page.locator("#tl-settings .ps-role")).not.toHaveText(
    "You: Read only",
  );
}
const menuTrigger = (page: Page, id: string) =>
  page.locator(`[data-release-menu-trigger="${id}"]`);
async function openClosure(page: Page, id: string, kind: "archive" | "delete") {
  const trigger = menuTrigger(page, id);
  await trigger.focus();
  await page.keyboard.press("Enter");
  const item = page.locator(`[data-closure-open="${kind}"]`);
  await item.focus();
  await page.keyboard.press("Enter");
}
const toast = (page: Page) => page.locator(".release-toast");
const dialog = (page: Page) => page.locator("[data-closure]");
const confirm = (page: Page) => page.locator("[data-closure-confirm]");
const left = (page: Page) => page.locator("[data-project-left]");
const keep = async (page: Page, name: string) => {
  if (!shots) return;
  const { width, height } = page.viewportSize()!;
  await page.screenshot({
    path: join(shots, `r-286-${name}-${width}x${height}.png`),
  });
};
/** Nothing is cut off: the box and everything in it are on the screen. */
async function fits(page: Page, selector: string) {
  const { width, height } = page.viewportSize()!;
  for (const node of await page.locator(selector).all()) {
    const box = (await node.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(box.y + box.height).toBeLessThanOrEqual(height);
  }
}

test.beforeAll(async ({ browser }) => {
  for (const role of Object.keys(people) as Role[])
    signedIn[role] = await signIn(browser, role);
});
test.afterAll(async () => {
  for (const { context } of Object.values(signedIn)) await context.close();
});

test("#286 each role sees only what it may do, and the server refuses the rest sent by hand", async () => {
  const id = await create("Roles", [
    "producer",
    "editor",
    "researcher",
    "viewer",
  ]);
  for (const [who, archive, remove] of [
    ["owner", 1, 1],
    ["producer", 1, 0],
    ["editor", 0, 0],
    ["researcher", 0, 0],
    ["viewer", 0, 0],
  ] as const) {
    const page = await home(who);
    if (archive) await menuTrigger(page, id).click();
    await expect(
      page.locator('[data-closure-open="archive"]:enabled'),
      who,
    ).toHaveCount(archive);
    await expect(
      page.locator('[data-closure-open="delete"]:enabled'),
      who,
    ).toHaveCount(remove);
    if (who === "producer" || who === "viewer")
      await keep(page, `row-menu-${who}`);
    await page.close();
    if (!archive) expect((await change(who, id, "archive")).status).toBe(403);
    if (!remove) expect((await change(who, id, "delete")).status).toBe(403);
  }
  expect(await access("owner", id)).toMatchObject({ state: "active" });
  expect((await change("producer", id, "archive")).status).toBe(200);
  for (const [who, restore] of [
    ["owner", 1],
    ["producer", 1],
    ["editor", 0],
    ["researcher", 0],
    ["viewer", 0],
  ] as const) {
    const page = await home(who);
    await expect(page.locator(`[data-popen="${id}"]`)).toHaveCount(0);
    await page.locator("[data-archived-link]").click();
    await expect(page.locator(`[data-archived="${id}"]`)).toBeVisible();
    await expect(page.locator(`[data-restore="${id}"]`), who).toHaveCount(
      restore,
    );
    if (who === "owner") {
      await menuTrigger(page, id).click();
      await expect(page.locator('[data-closure-open="delete"]')).toBeVisible();
    } else await expect(menuTrigger(page, id)).toHaveCount(0);
    if (who === "viewer") await keep(page, "archived-viewer");
    await page.close();
    if (!restore) expect((await change(who, id, "restore")).status).toBe(403);
  }
  expect(await access("owner", id)).toMatchObject({ state: "archived" });
});

for (const size of sizes) {
  const at = `${size.width}x${size.height}`;

  test(`#286 Archive asks once, by keyboard, at ${at}`, async () => {
    const name = `Harbor Floods ${size.width}`;
    const id = await create(name);
    const page = await home("producer", size);
    const posts: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST")
        posts.push(new URL(request.url()).pathname);
    });
    const opener = menuTrigger(page, id);
    await expect(opener).toBeVisible();
    await opener.scrollIntoViewIfNeeded();
    await keep(page, "settings-general");
    for (const leave of ["Escape", "Cancel"]) {
      await openClosure(page, id, "archive");
      await expect(dialog(page)).toBeVisible();
      await expect(dialog(page).locator("h2")).toHaveText(`Archive “${name}”?`);
      await expect(dialog(page).locator("p")).toHaveText(
        "Everyone keeps read access, and nobody can change it until a Producer brings it back. It moves to Archived, below your projects.",
      );
      await expect(page.locator("[data-closure-cancel]")).toBeFocused();
      await expect(confirm(page)).toBeEnabled();
      // Tab stays inside the question, both ways.
      await page.keyboard.press("Tab");
      await expect(confirm(page)).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(page.locator("[data-closure-cancel]")).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(confirm(page)).toBeFocused();
      await fits(page, "[data-closure], [data-closure] *");
      if (leave === "Escape") {
        await keep(page, "archive-dialog");
        await page.keyboard.press("Escape");
      } else {
        await page.keyboard.press("Tab");
        await page.keyboard.press("Enter");
      }
      await expect(dialog(page)).toHaveCount(0);
      await expect(opener).toBeFocused();
      await expect(page.locator(`[data-popen="${id}"]`)).toBeVisible();
    }
    expect(posts).toEqual([]);
    expect(await access("owner", id)).toMatchObject({ state: "active" });

    await openClosure(page, id, "archive");
    await expect(confirm(page)).toBeEnabled();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(toast(page)).toContainText(`${name} is archived.`);
    await expect(page.locator("[data-archived-link]")).toBeFocused();
    await expect(page.locator(`[data-popen="${id}"]`)).toHaveCount(0);
    expect(new URL(page.url()).pathname).toBe("/");
    expect(posts).toEqual([`/cloud-api/api/projects/${id}/state/archive`]);
    expect(await access("owner", id)).toMatchObject({ state: "archived" });
    await fits(page, ".release-toast");
    await keep(page, "archived-home");
    await toast(page).getByRole("button", { name: "Undo" }).click();
    await expect(page.locator(`[data-popen="${id}"]`)).toBeVisible();
    await expect(menuTrigger(page, id)).toBeFocused();
    expect(await access("owner", id)).toMatchObject({ state: "active" });
    await page.close();
  });

  test(`#286 Delete waits for the exact name, by keyboard, at ${at}`, async () => {
    const name = `Night  Ferry "Pilot" ${size.width}`;
    const id = await create(name, ["producer", "editor"]);
    const page = await home("owner", size);
    const opener = menuTrigger(page, id);
    const field = page.locator("[data-closure-name]");
    for (const leave of ["Escape", "Cancel"]) {
      await openClosure(page, id, "delete");
      await expect(field).toBeFocused();
      await expect(dialog(page).locator("p")).toHaveText(
        "Deleting is permanent. It closes the project for everyone and can’t be undone.",
      );
      await expect(dialog(page).locator("[data-closure-target]")).toHaveText(
        name,
        {
          useInnerText: true,
        },
      );
      for (const almost of [
        "",
        name.toLowerCase(),
        name + " ",
        " " + name,
        name.replace("  ", " "),
        name.slice(0, -1),
      ]) {
        await field.fill(almost);
        await expect(confirm(page), JSON.stringify(almost)).toBeDisabled();
      }
      if (leave === "Escape") await keep(page, "delete-dialog-off");
      // Enter in the field is not an answer.
      await field.fill(name);
      await expect(confirm(page)).toBeEnabled();
      await page.keyboard.press("Enter");
      await expect(dialog(page)).toBeVisible();
      await fits(page, "[data-closure], [data-closure] *");
      if (leave === "Escape") {
        await keep(page, "delete-dialog-on");
        await page.keyboard.press("Escape");
      } else {
        await page.keyboard.press("Tab");
        await page.keyboard.press("Enter");
      }
      await expect(dialog(page)).toHaveCount(0);
      await expect(opener).toBeFocused();
    }
    expect(await access("owner", id)).toMatchObject({ state: "active" });

    await openClosure(page, id, "delete");
    // What was typed before does not carry over.
    await expect(field).toHaveValue("");
    await expect(dialog(page).locator("[data-closure-target]")).toHaveText(
      name,
      {
        useInnerText: true,
      },
    );
    await page.keyboard.type(name);
    // The title shows the name at once; the button also waits for the project.
    await expect(confirm(page)).toBeEnabled();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(confirm(page)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(toast(page)).toContainText("was deleted for everyone.");
    await expect(page.locator(`[data-popen="${id}"]`)).toHaveCount(0);
    await keep(page, "deleted-home");
    await page.locator("[data-archived-link]").click();
    await expect(
      page.locator("[data-archived], [data-archived-empty]").first(),
    ).toBeVisible();
    await expect(page.locator(`[data-archived="${id}"]`)).toHaveCount(0);
    for (const who of ["owner", "producer", "editor"] as const)
      expect((await send(who, `/projects/${id}/my-membership`)).status).toBe(
        403,
      );
    await page.close();
  });

  test(`#286 the Archived link lists projects and restores one at ${at}`, async () => {
    const name = `Restored ${size.width}`;
    const id = await create(name, ["producer", "viewer"]);
    const other = await create(
      `A very long archived project name that has to stay on one line beside its Bring back button ${size.width}`,
    );
    const active = await create(`Still active ${size.width}`);
    for (const project of [id, other])
      expect((await change("owner", project, "archive")).status).toBe(200);
    const page = await home("producer", size);
    const link = page.locator("[data-archived-link]");
    await expect(link).toHaveText("Archived");
    // Under the list, not above it.
    const list = page.getByRole("table", { name: "Your projects" });
    await expect(page.locator(`[data-popen="${active}"]`)).toBeVisible();
    const table = (await list.boundingBox())!;
    expect((await link.boundingBox())!.y).toBeGreaterThan(
      table.y + table.height,
    );
    await link.focus();
    await page.keyboard.press("Enter");
    await expect(link).toHaveAttribute("aria-expanded", "true");
    const restore = page.locator(`[data-restore="${id}"]`);
    await expect(restore).toBeVisible();
    await expect(page.locator(`[data-restore="${other}"]`)).toBeVisible();
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
    ).toBe(true);
    // Approved r7 (#980): the count, and rows of name, who and when, Bring back.
    const rows = page.getByRole("list", { name: "Archived projects" });
    await expect(link).toHaveText(
      `Archived${await rows.getByRole("listitem").count()}`,
    );
    await expect(page.locator(`[data-archived="${id}"]`)).toContainText(
      /Archived by Mira Chen on [A-Z][a-z]+ \d+, \d{4} · Read only/,
    );
    await expect(restore).toHaveText("Bring back");
    // The page's own button reset must not win: both are plain until pointed at.
    for (const plain of [link, menuTrigger(page, active)])
      await expect(plain).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await restore.scrollIntoViewIfNeeded();
    await keep(page, "archived-list");
    await restore.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(`[data-popen="${id}"]`)).toHaveCount(1);
    await expect(restore).toHaveCount(0);
    await expect(page.locator(`[data-archived="${other}"]`)).toBeVisible();
    await expect(page.locator(".archived-body [role=status]")).toHaveText(
      `“${name}” is back in everyone’s project list.`,
    );
    await expect(link).toBeFocused();
    await keep(page, "restored");
    expect(await access("viewer", id)).toMatchObject({ state: "active" });
    // It opens and can be changed again.
    await page.locator(`[data-popen="${id}"]`).click();
    await expect(page.getByLabel("Target project")).toHaveValue(id);
    await openGeneral(page);
    await expect(page.locator('[data-closure-open="archive"]')).toHaveCount(0);
    await page.close();
  });

  test(`#286 someone in the project is told and taken to the list at ${at}`, async () => {
    for (const command of ["archive", "delete"] as const) {
      const name = `Open while ${command}d ${size.width}`;
      const id = await create(name, ["editor"]);
      const page = await openProject("editor", id, size);
      await page.locator('[data-f="addsrc"]').click();
      const typing = page
        .getByRole("dialog")
        .locator("input, textarea")
        .first();
      await typing.fill("https://example.test/typed-and-never-sent");
      const writes: string[] = [];
      page.on("request", (request) => {
        // Opening a project notes the person's own last mode (#306).
        if (
          request.method() !== "GET" &&
          !isKeywordRead(request.url()) &&
          !request.url().endsWith("/opened")
        )
          writes.push(request.method() + " " + request.url());
      });
      expect((await change("owner", id, command)).status).toBe(200);
      const gone = command === "delete";
      await expect(left(page)).toHaveAttribute(
        "data-project-left",
        gone ? "gone" : "archived",
        { timeout: 15_000 },
      );
      await expect(left(page)).toContainText(
        gone
          ? `You can’t open “${name}” any more. It was deleted, or you were removed from it.`
          : `“${name}” is archived.`,
        { useInnerText: false },
      );
      await expect(left(page)).toContainText(
        "Anything you hadn’t saved there wasn’t kept.",
      );
      expect(new URL(page.url()).pathname).toBe("/");
      await expect(page.locator("[data-archived-link]")).toBeVisible();
      await expect(page.locator(`[data-popen="${id}"]`)).toHaveCount(0);
      await expect(page.locator("body")).not.toContainText("typed-and-never");
      await keep(page, `told-${command}d`);
      // It is not waiting in the next project either.
      const next = await create(`After ${command} ${size.width}`, ["editor"]);
      await page.reload();
      await page.locator(`[data-popen="${next}"]`).click();
      await page.locator('[data-f="addsrc"]').click();
      await expect(typing).toHaveValue("");
      expect(writes).toEqual([]);
      await page.close();
    }
  });
}

test("#286 a failed, lost or repeated request never shows success", async () => {
  const name = "Unclear answers";
  const id = await create(name);
  const page = await home("owner");
  const problem = dialog(page).getByRole("alert");
  const sent: { idempotencyKey: string; expectedVersion: number }[] = [];
  const answer = async (reply: (route: Route) => Promise<unknown>) => {
    await page.unrouteAll({ behavior: "wait" });
    await page.route("**/state/*", async (route) => {
      sent.push(route.request().postDataJSON() as (typeof sent)[number]);
      await reply(route);
    });
  };
  const broken = {
    status: 500,
    json: { error: { code: "internal", message: "No", retryable: true } },
  };
  const nothingWorked = async () => {
    await expect(toast(page)).toHaveCount(0);
    await expect(page.locator(`[data-popen="${id}"]`)).toBeVisible();
  };

  // It never arrived. Asking again sends the same request, not a second one.
  await answer((route) => route.fulfill(broken));
  await openClosure(page, id, "archive");
  await confirm(page).click();
  await expect(problem).toHaveText(
    "VERA didn’t confirm this. The project may or may not be archived. Try again to find out.",
  );
  await expect(page.locator("[data-closure-cancel]")).toBeFocused();
  await nothingWorked();
  await keep(page, "archive-unconfirmed");
  // "Busy" may be that same request still running, so it proves nothing now.
  const busy = {
    status: 409,
    json: { error: { code: "project_busy", message: "No", retryable: false } },
  };
  await answer((route) => route.fulfill(busy));
  await confirm(page).click();
  await expect.poll(() => sent.length).toBe(2);
  await expect(confirm(page)).toBeEnabled();
  await expect(problem).toContainText("VERA didn’t confirm this.");
  expect(sent[1]).toEqual(sent[0]);

  // It arrived, its answer was lost, and someone restored it. The server then
  // repeats its old "archived"; the page must not.
  await answer(async (route) => {
    await route.fetch();
    expect((await change("producer", id, "restore")).status).toBe(200);
    await route.fulfill(broken);
  });
  await confirm(page).click();
  await expect.poll(() => sent.length).toBe(3);
  await expect(confirm(page)).toBeEnabled();
  await answer((route) => route.continue());
  await confirm(page).click();
  await expect(problem).toHaveText(
    "It wasn’t archived. The project was in use or had just changed. Check it and try again.",
  );
  await nothingWorked();
  expect(new Set(sent.map((body) => body.idempotencyKey)).size).toBe(1);
  expect(await access("owner", id)).toMatchObject({ state: "active" });
  await page.keyboard.press("Escape");

  // Busy at the first try: this one certainly changed nothing.
  await answer((route) => route.fulfill(busy));
  await openClosure(page, id, "archive");
  await confirm(page).click();
  await expect(problem).toHaveText(
    "It wasn’t archived. The project is in use. Try again.",
  );
  await nothingWorked();
  await page.keyboard.press("Escape");
  await answer((route) => route.continue());

  // Renamed after the question opened: nothing is deleted under the old name.
  await openClosure(page, id, "delete");
  await expect(dialog(page).locator("[data-closure-target]")).toHaveText(name);
  await page.locator("[data-closure-name]").fill(name);
  await call("producer", `/projects/${id}`, "PATCH", {
    name: "Renamed meanwhile",
    expectedVersion: (await access("producer", id)).version,
    idempotencyKey: randomUUID(),
  });
  await confirm(page).click();
  await expect(problem).toContainText("It wasn’t deleted.");
  await expect(dialog(page).locator("[data-closure-target]")).toHaveText(
    "Renamed meanwhile",
  );
  await expect(confirm(page)).toBeDisabled();
  await nothingWorked();

  // Two presses are one request, and nothing closes it half way.
  sent.length = 0;
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  await answer(async (route) => {
    await held;
    await route.continue();
  });
  await page.locator("[data-closure-name]").fill("Renamed meanwhile");
  await confirm(page).evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });
  await expect(confirm(page)).toHaveText("Deleting…");
  await page.keyboard.press("Escape");
  await page.locator("[data-closure-cancel]").click({ force: true });
  await expect(dialog(page)).toBeVisible();
  await nothingWorked();
  release();
  await expect(toast(page)).toContainText("was deleted for everyone.");
  expect(sent).toHaveLength(1);
  await page.close();
});

test("#286 Project settings say so when their code can’t load, and open after a reload", async () => {
  const id = await create("Settings that load late");
  for (const size of sizes) {
    const page = await openProject("owner", id, size);
    const code = "**/*research-project-settings*";
    await page.route(code, (route) => route.abort());
    const gear = page.locator("[data-gear]");
    await gear.click();
    const notice = page.getByRole("alertdialog", { name: "Project settings" });
    const message = notice.locator("#settings-did-not-load");
    const close = notice.getByRole("button", { name: "Close" });
    await expect(message).toHaveText(
      "Project settings didn’t load. Reload the page, then open them again.",
    );
    await expect(message).toBeVisible();
    await expect(close).toBeFocused();

    // The failure is a small archive-style window, not the full settings frame.
    const bounds = (await notice.boundingBox())!;
    const button = (await close.boundingBox())!;
    expect(bounds.width).toBeLessThanOrEqual(461);
    expect(bounds.height).toBeLessThan(220);
    expect(
      Math.abs(bounds.x + bounds.width / 2 - size.width / 2),
    ).toBeLessThanOrEqual(2);
    expect(
      Math.abs(bounds.y + bounds.height / 2 - size.height / 2),
    ).toBeLessThanOrEqual(2);
    expect(
      Math.abs(bounds.x + bounds.width - button.x - button.width - 17),
    ).toBeLessThanOrEqual(2);
    expect(
      Math.abs(bounds.y + bounds.height - button.y - button.height - 17),
    ).toBeLessThanOrEqual(2);
    await expect(close).toHaveCSS("height", "34px");
    await expect(message).toHaveCSS("font-size", "13px");
    await expect(message).toHaveCSS("line-height", "19.5px");
    expect(
      await message.evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth + 1 &&
          el.scrollHeight <= el.clientHeight + 1,
      ),
    ).toBe(true);
    await expect(notice).toHaveClass("ps-dialog");
    await expect(close).toHaveClass("ps-btn");
    await expect(
      notice.locator(".ps-closure-body, .ps-closure-actions"),
    ).toHaveCount(0);
    await keep(page, "settings-not-loaded");

    await page.keyboard.press("Tab");
    await expect(close).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(close).toBeFocused();
    // Exercise both dismissal paths without depending on the failed import
    // being fetchable a second time in the same document.
    if (size.width === sizes[0].width) await page.keyboard.press("Escape");
    else await close.click();
    await expect(notice).toHaveCount(0);
    await expect(gear).toBeFocused();
    await page.unroute(code);
    await page.reload();
    await expect(page.getByLabel("Target project")).toHaveValue(id);
    await openGeneral(page);
    await page.close();
  }
});

test("#955 Archived says so when its code can’t load, and opens after a reload", async () => {
  const id = await create("Archived list that loads late");
  expect((await change("owner", id, "archive")).status).toBe(200);
  const page = await home("owner");
  const code = "**/*archived-list*";
  const link = page.locator("[data-archived-link]");
  await page.route(code, (route) => route.abort());
  await link.click();
  await expect(page.locator(".archived-body [role=alert]")).toHaveText(
    "Archived projects didn’t load. Reload the page, then open them again.",
  );
  await expect(link).toBeFocused();
  await keep(page, "archived-not-loaded");
  await page.unroute(code);
  await page.reload();

  // A slow download says what it is waiting for.
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  await page.route(code, async (route) => {
    await held;
    await route.continue();
  });
  await link.click();
  await expect(page.locator(".archived-body [role=status]")).toHaveText(
    "Loading archived projects…",
  );
  release();
  await expect(page.locator(`[data-restore="${id}"]`)).toBeVisible();
  await expect(link).toBeFocused();
  await page.close();
});

test("#286 nobody is told a project wasn’t deleted after it was", async () => {
  const id = await create("Deleted in another tab");
  const page = await home("owner");
  await openClosure(page, id, "delete");
  await page.locator("[data-closure-name]").fill("Deleted in another tab");
  await expect(confirm(page)).toBeEnabled();
  expect((await change("owner", id, "delete")).status).toBe(200);
  const said: string[] = [];
  await page.exposeFunction("said286", (text: string) => said.push(text));
  await page.evaluate(() => {
    const tell = (window as unknown as { said286(text: string): void }).said286;
    new MutationObserver(() => {
      for (const node of document.querySelectorAll(
        "[data-closure] [role=alert]",
      ))
        tell(node.textContent ?? "");
    }).observe(document.body, { childList: true, subtree: true });
  });
  await confirm(page).click();
  await expect(dialog(page).getByRole("alert")).toHaveText(
    "You no longer have access to this project.",
  );
  expect(said.join()).not.toContain("wasn’t deleted");
  expect(new Set(said)).toEqual(
    new Set(["You no longer have access to this project."]),
  );
  await page.close();

  // Restoring one that was deleted meanwhile.
  const other = await create("Deleted while archived");
  expect((await change("owner", other, "archive")).status).toBe(200);
  const list = await home("owner");
  await list.locator("[data-archived-link]").click();
  const restore = list.locator(`[data-restore="${other}"]`);
  await expect(restore).toBeVisible();
  expect((await change("owner", other, "delete")).status).toBe(200);
  await restore.click();
  await expect(list.locator(".archived-body [role=alert]")).toHaveText(
    "“Deleted while archived” can’t be brought back. It was deleted, or you were removed from it.",
  );
  await expect(restore).toHaveCount(0);
  await list.close();
});

test("#286 a late reason for one project is not shown after another was open", async () => {
  const first = await create("Closed first", ["viewer"]);
  const second = await create("Opened next", ["viewer"]);
  const page = await home("viewer");
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  let asked = 0;
  await page.route(`**/projects/${first}/my-membership`, async (route) => {
    // The first answer finds it archived; the second explains it, late.
    if (++asked === 2) await held;
    await route.continue();
  });
  expect((await change("owner", first, "archive")).status).toBe(200);
  await page.locator(`[data-popen="${first}"]`).click();
  await expect.poll(() => asked).toBe(2);
  await expect(page.locator(`[data-popen="${first}"]`)).toHaveCount(0);
  await page.locator(`[data-popen="${second}"]`).click();
  await expect(page.getByLabel("Target project")).toHaveValue(second);
  await page.locator("[data-vera-home]").click();
  await expect(page.locator("[data-archived-link]")).toBeVisible();
  const answered = page.waitForResponse(`**/projects/${first}/my-membership`);
  release();
  await answered;
  await page.waitForTimeout(500);
  await expect(left(page)).toHaveCount(0);
  await page.close();
});

test("#286 Restore says so when it fails or someone was first", async () => {
  const id = await create("Restore twice");
  expect((await change("owner", id, "archive")).status).toBe(200);
  const page = await home("owner");
  let fail = true;
  await page.route("**/api/projects?state=archived", (route) =>
    fail ? route.fulfill({ status: 500, json: {} }) : route.continue(),
  );
  await page.locator("[data-archived-link]").click();
  await expect(page.getByText("Archived projects didn’t load.")).toBeVisible();
  await expect(page.locator("[data-archived-empty]")).toHaveCount(0);
  await keep(page, "archived-failed");
  fail = false;
  await page.getByRole("button", { name: "Try again" }).click();
  const restore = page.locator(`[data-restore="${id}"]`);
  await page.route("**/state/restore", (route) =>
    route.fulfill({ status: 500, json: {} }),
  );
  await restore.click();
  const problem = page.locator(".archived-body [role=alert]");
  await expect(problem).toContainText("VERA didn’t confirm this.");
  await expect(page.locator(".archived-body [role=status]")).toHaveCount(0);
  await expect(restore).toBeFocused();
  await expect(page.locator(`[data-popen="${id}"]`)).toHaveCount(0);
  await keep(page, "restore-unconfirmed");
  await page.unroute("**/state/restore");
  expect((await change("producer", id, "restore")).status).toBe(200);
  await restore.click();
  await expect(problem).toContainText("nothing was brought back here");
  await expect(restore).toHaveCount(0);
  await expect(page.locator(`[data-popen="${id}"]`)).toHaveCount(1);
  await page.close();
});

for (const size of sizes)
  test(`#286 someone whose projects are all archived has no open projects at ${size.width}x${size.height}`, async () => {
    const page = await home("newcomer", size);
    const title = page.locator("[data-home-empty] h2");
    const approved = "You haven’t been added to a project yet";
    // Nobody has added them to anything yet: the approved wording.
    if (size === sizes[0]) await expect(title).toHaveText(approved);
    const id = await create(`All archived ${size.width}`, ["newcomer"]);
    await page.reload();
    await page.locator(`[data-popen="${id}"]`).click();
    await expect(page.getByLabel("Target project")).toHaveValue(id);
    // Their only project is archived while they have it open.
    expect((await change("owner", id, "archive")).status).toBe(200);
    await expect(title).toHaveText("You have no open projects", {
      timeout: 15_000,
    });
    await page.reload();
    await expect(title).toHaveText("You have no open projects");
    const card = (await page.locator("[data-home-empty]").boundingBox())!;
    const link = page.locator("[data-archived-link]");
    expect((await link.boundingBox())!.y).toBeGreaterThanOrEqual(
      card.y + card.height,
    );
    await keep(page, "no-open-projects");
    await link.click();
    await expect(page.locator(`[data-archived="${id}"]`)).toBeVisible();
    // Restored, it is a list again.
    expect((await change("owner", id, "restore")).status).toBe(200);
    await page.reload();
    await expect(page.locator(`[data-popen="${id}"]`)).toBeVisible();
    await expect(title).toHaveCount(0);
    expect((await change("owner", id, "archive")).status).toBe(200);
    await page.close();
  });

test("#286 an old list says why a project is not open, and its link opens it to read", async () => {
  const id = await create("Old link", ["viewer"]);
  const stale = await home("viewer");
  await expect(stale.locator(`[data-popen="${id}"]`)).toHaveCount(1);
  expect((await change("owner", id, "archive")).status).toBe(200);
  await stale.locator(`[data-popen="${id}"]`).click();
  await expect(left(stale)).toContainText("“Old link” is archived.");
  await expect(stale.locator(`[data-popen="${id}"]`)).toHaveCount(0);

  // Its link still opens it. Home again, it is not in the main list.
  await stale.goto(`/p/${id}/research`);
  await expect(stale.getByLabel("Target project")).toHaveValue(id);
  await stale.locator("[data-vera-home]").click();
  await expect(stale.locator("[data-archived-link]")).toBeVisible();
  await expect(stale.locator(`[data-popen="${id}"]`)).toHaveCount(0);
  await stale.evaluate(
    (value) => sessionStorage.setItem("vera:project-left", value),
    JSON.stringify({
      userId: signedIn.viewer.id,
      kind: "archived",
      name: "Old link",
    }),
  );
  await stale.goto("/");
  await expect(left(stale)).toContainText("“Old link” is archived.");

  // Dismissed is dismissed, and a reload does not bring it back.
  await left(stale).getByRole("button", { name: "Dismiss" }).click();
  await expect(left(stale)).toHaveCount(0);
  await expect(stale.locator("[data-newp-btn]")).toBeFocused();

  // What Authoring leaves in this tab is shown once, and to nobody else.
  for (const [userId, shown] of [
    [signedIn.owner.id, 0],
    [signedIn.viewer.id, 1],
  ] as const) {
    await stale.evaluate(
      (value) => sessionStorage.setItem("vera:project-left", value),
      JSON.stringify({ userId, kind: "gone", name: "From Authoring" }),
    );
    await stale.goto("/");
    await expect(stale.locator("[data-archived-link]")).toBeVisible();
    await expect(left(stale)).toHaveCount(shown);
    expect(
      await stale.evaluate(() => sessionStorage.getItem("vera:project-left")),
    ).toBeNull();
  }
  await stale.close();
});

test("#286 everyone can read an archived project, and nobody can change it", async () => {
  const id = await create("Read only", ["producer", "editor", "viewer"]);
  expect((await change("owner", id, "archive")).status).toBe(200);
  const pages: [Role, Page][] = [];
  for (const who of ["owner", "producer", "editor", "viewer"] as const) {
    const page = await home(who);
    const writes: string[] = [];
    page.on("request", (request) => {
      if (
        request.url().includes("/api/projects/" + id) &&
        !["GET", "HEAD"].includes(request.method()) &&
        !isKeywordRead(request.url())
      )
        writes.push(request.method() + " " + request.url());
    });
    await page.locator("[data-archived-link]").click();
    if (who === "owner") await keep(page, "archived-open");
    await page.locator(`[data-archived-open="${id}"]`).click();
    await expect(page.getByLabel("Target project")).toHaveValue(id);
    expect(new URL(page.url()).pathname).toBe(`/p/${id}/research`);
    await expect(page.locator(".research-frame-header"), who).toContainText(
      "Viewer",
    );
    await expect(page.getByText("No sources match this view.")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "+ Add source" }),
    ).toHaveAttribute("aria-disabled", "true");
    // It stays open: being archived is no news to someone reading it.
    await page.waitForTimeout(6_000);
    await expect(page.getByLabel("Target project")).toHaveValue(id);
    await expect(page.locator("[data-archived-project-note]")).toContainText(
      "Archived by Mira Chen",
    );
    if (who === "owner") await keep(page, "archived-reading");
    await page.reload();
    await expect(page.getByLabel("Target project")).toHaveValue(id);
    await page.locator("[data-gear]").click();
    await page.locator('[data-set-nav="general"]').click();
    await expect(page.locator("[data-closure-note]"), who).toHaveCount(0);
    await expect(page.locator("[data-closure-open]")).toHaveCount(0);
    if (who === "owner") await keep(page, "archived-settings");
    await page.keyboard.press("Escape");
    expect(
      writes.filter((write) => !write.includes("/seen")),
      who,
    ).toEqual([]);
    pages.push([who, page]);
  }
  // Restored while they read it: each has their own role again.
  expect((await change("producer", id, "restore")).status).toBe(200);
  for (const [who, page] of pages) {
    await page.bringToFront();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(
      page.getByRole("button", { name: "+ Add source" }),
      who,
    ).toBeEnabled({ enabled: who !== "viewer", timeout: 15_000 });
    await expect(page.getByLabel("Target project")).toHaveValue(id);
    await page.close();
  }
});

test("#286 an archived project being read comes back after signing in again", async () => {
  const id = await create("Read across sign-in", ["editor"]);
  expect((await change("owner", id, "archive")).status).toBe(200);
  const page = await home("editor");
  await page.goto(`/p/${id}/research`);
  await expect(page.getByLabel("Target project")).toHaveValue(id);
  // The name shows before membership is confirmed. Only then is it being read.
  await expect(page.getByText("No sources match this view.")).toBeVisible();
  const { context } = signedIn.editor;
  const cookies = await context.cookies();
  const recheck = () =>
    page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await context.clearCookies();
  await recheck();
  await expect(page.locator('[data-notice="expired"]')).toBeVisible();
  await context.addCookies(cookies);
  await recheck();
  await expect(page.getByLabel("Target project")).toHaveValue(id);
  await expect(page.getByText("No sources match this view.")).toBeVisible();
  await page.close();
});

test("#286 a person’s own archive is not reported as someone else’s", async () => {
  const id = await create("Own archive");
  const page = await home("owner");
  await page.route(`**/api/projects/${id}/state/archive`, async (route) => {
    const response = await route.fetch();
    // The page looks every five seconds, and whenever it is looked at.
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await new Promise((done) => setTimeout(done, 6_000));
    await route.fulfill({ response });
  });
  await openClosure(page, id, "archive");
  await page.locator("[data-closure-confirm]:enabled").click();
  await expect(toast(page)).toContainText("Own archive is archived.", {
    timeout: 15_000,
  });
  await expect(toast(page)).not.toContainText("hadn’t saved");
  await page.close();
});

test("#286 a project archived while the sign-in had ended is explained after signing in again", async () => {
  const id = await create("Archived meanwhile", ["editor"]);
  const page = await openProject("editor", id);
  const { context } = signedIn.editor;
  const cookies = await context.cookies();
  const recheck = () =>
    page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await context.clearCookies();
  await recheck();
  await expect(page.locator('[data-notice="expired"]')).toBeVisible();
  expect((await change("owner", id, "archive")).status).toBe(200);
  await context.addCookies(cookies);
  await recheck();
  await expect(left(page)).toContainText("“Archived meanwhile” is archived.");
  await expect(page.locator(`[data-popen="${id}"]`)).toHaveCount(0);
  expect(new URL(page.url()).pathname).toBe("/");
  await page.close();
});

test("#980 archived owner can delete without bringing the project back", async () => {
  const name = "Archived owner deletion";
  const id = await create(name, ["producer", "viewer"]);
  expect((await change("owner", id, "archive")).status).toBe(200);
  const page = await home("owner");
  await page.locator("[data-archived-link]").click();
  const row = page.locator(`[data-archived="${id}"]`);
  await expect(row).toContainText("Archived by Mira Chen");
  await expect(row).toContainText("Bring back");
  // Put the row below the viewport even when this test runs by itself. Make
  // the scroll into view and the keyboard opening happen in the same task.
  await page.addStyleTag({ content: ".archived-body { margin-top: 100vh; }" });
  const trigger = menuTrigger(page, id);
  const before = await trigger.evaluate((button: HTMLButtonElement) => {
    const before = button.getBoundingClientRect().top;
    button.focus({ preventScroll: true });
    button.addEventListener("keydown", () => button.scrollIntoView(), {
      once: true,
    });
    return before;
  });
  await page.keyboard.press("Enter");
  const after = await trigger.evaluate(async (button) => {
    // Scroll events run before animation-frame callbacks.
    await new Promise(requestAnimationFrame);
    return button.getBoundingClientRect().top;
  });
  expect(after).toBeLessThan(before);
  await expect(
    page.getByRole("menuitem", { name: "Delete project…" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog(page)).toContainText("Deleted for everyone");
  await expect(dialog(page)).not.toContainText("The video on YouTube");
  await page.locator("[data-closure-name]").fill(name + " ");
  await expect(confirm(page)).toBeDisabled();
  await page.locator("[data-closure-name]").fill(name);
  await confirm(page).click();
  await expect(toast(page)).toContainText("was deleted for everyone.");
  await expect(row).toHaveCount(0);
  expect((await send("owner", `/projects/${id}/my-membership`)).status).toBe(
    403,
  );
  await page.close();
});

test("#980 archive preserves release and Bring back preserves the original date", async () => {
  const id = await create("Release survives archive");
  const page = await home("owner");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await menuTrigger(page, id).click();
  await page.getByRole("menuitem", { name: "Mark as released" }).click();
  // With reduced motion nothing moves, and pressing shows a check mark.
  const theater = page.locator(".release-theater");
  await theater.click();
  await expect(theater).toContainText("✓ RELEASED!");
  const row = page.locator(`[data-prow="${id}"]`);
  await expect(theater).toHaveCount(0);
  await expect(row).toContainText("✓Released");
  const label = (await row.locator("[data-release-label]").textContent())!;
  await openClosure(page, id, "archive");
  await confirm(page).click();
  await expect(row).toHaveCount(0);
  await page.locator("[data-archived-link]").click();
  const archived = page.locator(`[data-archived="${id}"]`);
  await expect(archived).toContainText(label);
  await archived.getByRole("button", { name: /Bring back/ }).click();
  await expect(row).toContainText(label);
  await page.close();
});

for (const size of sizes) {
  test(`#980 release, change video, undo and put back by keyboard at ${size.width}x${size.height}`, async () => {
    const id = await create("Release window " + size.width, [
      "producer",
      "editor",
      "viewer",
    ]);
    const before = await access("owner", id);
    const page = await home("owner", size);
    const reducedMotion = size.width === 1024;
    await page.emulateMedia({
      reducedMotion: reducedMotion ? "reduce" : "no-preference",
    });
    const trigger = menuTrigger(page, id);
    const row = page.locator(`[data-prow="${id}"]`);
    const modal = page.locator(".release-dialog");
    const query = modal.getByRole("textbox");
    const theater = modal.locator(".release-theater");
    const open = async (name: string) => {
      await trigger.focus();
      await page.keyboard.press("Enter");
      const item = page.getByRole("menuitem", { name, exact: true });
      await item.focus();
      await page.keyboard.press("Enter");
    };
    await trigger.focus();
    await page.keyboard.press("ArrowDown");
    await expect(
      page.getByRole("menuitem", { name: "Mark as released" }),
    ).toBeFocused();
    await fits(page, ".release-row-menu");
    await keep(page, "release-menu");
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await open("Mark as released");
    await expect(query).toBeFocused();
    await fits(page, ".release-dialog");
    await keep(page, "release-window");
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await open("Mark as released");
    await expect(modal.locator(".release-bulb").first()).toHaveCSS(
      "animation-name",
      reducedMotion ? "none" : "release-chase",
    );
    for (const [link, message] of [
      ["https://example.com/video", /That link isn’t a YouTube video/],
      ["https://youtu.be/VERA980miss", /No videos found for/],
      [
        "https://youtu.be/VERA980down",
        /Couldn’t reach YouTube\. You can still/,
      ],
    ] as const) {
      await query.fill(link);
      const answer = modal.locator("[role=status], [role=alert]");
      await expect(answer).toHaveCount(0);
      await query.press("Enter");
      await expect(answer).toContainText(message);
      await expect(theater).toBeEnabled();
      await keep(page, `release-${link.slice(-5)}`);
    }
    const searchRequests: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/release/search"))
        searchRequests.push(request.url());
    });
    await query.fill("no matching release");
    expect(searchRequests).toHaveLength(0);
    await query.press("Enter");
    await expect(modal.getByRole("status")).toContainText(
      "No videos found for “no matching release”.",
    );
    expect(searchRequests).toHaveLength(1);
    const count = modal.getByText(/searches left today for all of VERA/);
    const remaining = Number((await count.innerText()).split(" ")[0]);
    expect(remaining).toBeGreaterThan(0);
    await query.fill("synthetic release video");
    await expect(count).toHaveText(
      `${remaining} searches left today for all of VERA`,
    );
    expect(searchRequests).toHaveLength(1);
    await modal.getByRole("button", { name: "Search", exact: true }).click();
    await expect(
      modal.getByRole("group", { name: "Videos found" }),
    ).toBeVisible();
    await keep(page, "release-results");
    await modal
      .getByRole("button", { name: /Synthetic release video/ })
      .click();
    await expect(count).toHaveText(
      `${remaining - 1} searches left today for all of VERA`,
    );
    expect(searchRequests).toHaveLength(2);
    await expect(modal.locator("[data-release-selected]")).toContainText(
      "Synthetic release video",
    );
    // A chosen video takes the search's place until it is removed.
    await expect(query).toHaveCount(0);
    await modal.getByRole("button", { name: "Remove" }).click();
    await expect(query).toBeFocused();
    await expect(modal).toContainText("today");
    await query.fill("https://youtu.be/VERA980fake");
    const lookupResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/release/lookup") &&
        response.request().method() === "POST",
    );
    await query.press("Enter");
    expect((await lookupResponse).status()).toBe(200);
    await modal
      .getByRole("button", { name: /Synthetic release video/ })
      .click();
    await expect(modal.locator("[data-release-selected]")).toContainText(
      "Synthetic release video",
    );
    await expect(modal).toContainText("June 15, 2020");
    await keep(page, "release-video-selected");
    // Hold the real refreshed mode read past dialog close: keyboard focus
    // must never fall onto a different project's destructive-action menu.
    let releaseModes!: () => void;
    const heldModes = new Promise<void>((resolve) => {
      releaseModes = resolve;
    });
    let modeRequested = false;
    const modePath = "**/api/home/opening-modes";
    const continuingModes = new Set<Promise<void>>();
    const holdMode = (route: Route) => {
      modeRequested = true;
      const continued = heldModes.then(() => route.continue());
      continuingModes.add(continued);
      return continued.finally(() => continuingModes.delete(continued));
    };
    await page.route(modePath, holdMode);
    try {
      await theater.focus();
      await page.keyboard.press("Enter");
      if (!reducedMotion) {
        await expect(theater).toHaveClass(/release-success/);
      }
      await expect.poll(() => modeRequested).toBe(true);
      await expect(modal).toHaveCount(0);
      await expect(trigger).toHaveCount(0);
      await expect(page.locator(".research-home-page")).toBeFocused();
    } finally {
      releaseModes();
      // Keep interception enabled until every held handler has continued its
      // own request. Removing it earlier can auto-continue in-flight routes.
      await Promise.all(continuingModes);
      await page.unrouteAll({ behavior: "wait" });
    }
    await expect(trigger).toBeFocused();
    await expect(row).toContainText("✓Released June 15, 2020");
    expect(await access("owner", id)).toEqual(before);
    const viewer = await home("viewer", size);
    await menuTrigger(viewer, id).click();
    await expect(viewer.getByRole("menuitem")).toHaveCount(1);
    await expect(
      viewer.getByRole("menuitem", { name: "Open on YouTube" }),
    ).toHaveAttribute("href", "https://www.youtube.com/watch?v=VERA980fake");
    await expect(viewer.getByRole("menu")).toContainText("Only its Producers");
    await viewer.close();
    await trigger.click();
    await keep(page, "released-menu");
    await page.keyboard.press("Escape");
    await open("Change video…");
    await keep(page, "release-change");
    await modal.getByRole("button", { name: "Remove" }).click();
    await keep(page, "release-removed");
    await modal.getByRole("button", { name: "Save", exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(row).toContainText("✓Released");
    await expect(row).not.toContainText("June 15, 2020");
    const fallback = (await row.locator("[data-release-label]").textContent())!;
    await open("Undo release");
    await expect(row.locator("[data-release-label]")).toHaveCount(0);
    await keep(page, "release-undone");
    // YouTube or the server may be away: the button comes back as Try again.
    await page.route("**/release/put-back", (route) =>
      route.fulfill({ status: 503, json: {} }),
    );
    await toast(page).getByRole("button", { name: "Put it back" }).click();
    await expect(toast(page)).toContainText("Nothing has changed.");
    await page.unroute("**/release/put-back");
    await toast(page).getByRole("button", { name: "Try again" }).click();
    await expect(row).toContainText(fallback);
    expect(await access("owner", id)).toEqual(before);
    await page.reload();
    await expect(row).toContainText(fallback);
    await expect(page.locator(".release-theater")).toHaveCount(0);
    await page.close();
  });
}
