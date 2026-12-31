// Whole-screen recheck of the header, project switcher and account menu (#791).
// Run by hand, not in CI:
//   npm run build:web && node scripts/recheck-header.mjs [lane[/size] ...] [row:text ...]
// Uses the built app on the synthetic fidelity host: real API and records,
// loopback only. Each lane is one surface and role. Writes
// out/recheck-791/report.json and full-window pictures for a person to read.
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "@playwright/test";
import {
  LAUNCH_ARGS,
  newAppContext,
  startAppHost,
} from "./visual-fidelity-capture.mjs";
import { desktopBridge } from "./recheck-desktop-bridge.mjs";
import {
  geometryFailures,
  loadCoverage,
  measureArea,
  profiles,
} from "./research-composition.mjs";

const ROLES = {
  owner: { chip: "Producer" },
  producer: {
    chip: "Producer",
    role: "administrator",
    code: "shell-producer",
  },
  editor: { chip: "Editor", role: "editor", code: "shell-editor" },
  researcher: {
    chip: "Researcher",
    role: "researcher",
    code: "shell-researcher",
  },
  viewer: {
    chip: "Viewer · read only",
    role: "viewer",
    code: "shell-viewer",
  },
};
const LANES = Object.fromEntries(
  ["web", "desktop"].flatMap((surface) =>
    Object.entries(ROLES).map(([role, detail]) => [
      `${surface}-${role}`,
      { ...detail, desktop: surface === "desktop" },
    ]),
  ),
);
const SAMPLE = "Urban Heat Research";
const LONG =
  "Neighborhood shade, cooling centers and the long summer of the Fairmount corridor, 2019 to 2026";
const out = "out/recheck-791";
const { areas } = loadCoverage();
const records = [];
const wanted = process.argv.slice(2).filter((arg) => !arg.startsWith("row:"));
const wantedRows = process.argv
  .slice(2)
  .filter((arg) => arg.startsWith("row:"))
  .map((arg) => arg.slice(4));

/** `ticket`: this exact defect has an open ticket. It is still a FAIL. */
const must = (value, message, ticket) => {
  if (!value) throw Object.assign(new Error(message), { ticket });
};
async function settle(read, message) {
  let last;
  for (let i = 0; i < 60; i += 1) {
    last = await read();
    if (last === true) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`${message}; saw ${JSON.stringify(last)}`);
}
const active = (page) =>
  page.evaluate(() => {
    const node = document.activeElement;
    return (
      node?.getAttribute("aria-label") ||
      node?.textContent?.trim().slice(0, 60) ||
      node?.tagName
    );
  });
const focusIs = (page, selector, what) =>
  settle(
    async () =>
      (await page.evaluate(
        (s) => !!document.activeElement?.matches(s),
        selector,
      )) || active(page),
    what,
  );

/** The gate's own rules, for the areas of this family, on the live screen. */
async function geometry({ page, profile }, ids) {
  await page.evaluate(() => scrollTo(0, 0));
  const found = [];
  for (const id of ids) {
    const area = areas.find((entry) => entry.id === id);
    const sample = await page.locator(area.selector).evaluate(measureArea);
    found.push(...geometryFailures(area, profile, sample));
  }
  must(!found.length, `geometry: ${found.join("; ")}`);
}
/** Wholly inside the window, to the pixel a person would notice. */
async function inside(locator, what) {
  const box = await locator.evaluate((node) => {
    const { left, top, right, bottom } = node.getBoundingClientRect();
    return { left, top, right, bottom, width: innerWidth, height: innerHeight };
  });
  must(
    box.left >= -1 &&
      box.top >= -1 &&
      box.right <= box.width + 1 &&
      box.bottom <= box.height + 1,
    `${what} runs outside the window: ${JSON.stringify(box)}`,
  );
}
/** The header is a bar across the window, not a box inset from its edges. */
const spans = async (header) => {
  const [left, right, width] = await header.evaluate((node) => {
    const box = node.getBoundingClientRect();
    return [box.left, box.right, document.documentElement.clientWidth];
  });
  must(
    Math.abs(left) <= 1 && Math.abs(right - width) <= 1,
    `the header runs from ${left} to ${right} in a ${width}px window`,
  );
};
const titleIs = (ctx, name) =>
  settle(async () => {
    const title = ctx.header.locator("[data-toptitle]");
    const seen = (await title.count()) ? await title.innerText() : "no title";
    return seen === name || seen;
  }, `the open project is not ${name}`);

const rows = {
  "At rest: role, sync state, counts": async (ctx) => {
    const { header, chip, page } = ctx;
    await geometry(ctx, ["header", "navigation"]);
    const seen = await header.locator("[data-chip]").innerText();
    must(seen === chip, `role reads "${seen}"`);
    const sync = await header.locator("[data-sync]").innerText();
    must(sync === "Synced", `sync reads "${sync}"`);
    await settle(async () => {
      const tabs = await header.locator("[data-topline2]").innerText();
      return /Sources\s*10[\s\S]*Library\s*12/u.test(tabs) || tabs;
    }, "the tabs' counts");
    const top = await header.evaluate(
      (node) => node.getBoundingClientRect().top + scrollY,
    );
    must(top === 0, `the header starts at ${top}px, not at the window's top`);
    await spans(header);
    const image = await ctx.shot("rest");
    const { chip: a, sync: b } = await page.evaluate(() => ({
      chip: document.querySelector("[data-chip]").scrollWidth,
      sync: document.querySelector("[data-sync]").scrollWidth,
    }));
    must(a > 0 && b > 0, "the role or sync text is empty");
    return { observed: `"${seen}", "${sync}", Sources 10, Library 12`, image };
  },
  "Research, Authoring, View settings": async (ctx) => {
    const { header, page } = ctx;
    await header.locator('[data-mode="research"]').press("Enter");
    must(await ctx.sources.isVisible(), "Research left the screen");
    let image;
    for (const [name, selector, reason] of [
      ["Authoring", '[data-mode="authoring"]', "Not available yet"],
    ]) {
      const control = header.locator(selector);
      must(
        (await control.getAttribute("aria-disabled")) === "true",
        `${name} is not marked off`,
      );
      await control.focus();
      const tip = header.getByRole("tooltip");
      await tip.waitFor();
      must((await tip.innerText()) === reason, `${name}: wrong reason`);
      await inside(tip, `${name}'s reason`);
      image = await ctx.shot(`tip-${name.split(" ")[0].toLowerCase()}`);
      await page.keyboard.press("Enter");
      must(await ctx.sources.isVisible(), `${name} did something`);
      await page.mouse.move(2, 400);
      await control.blur();
      await control.hover();
      must((await tip.innerText()) === reason, `${name} on hover`);
      await page.mouse.move(2, 400);
    }
    const view = header.locator("[data-vs-btn]");
    await view.press("Enter");
    const slider = header.locator("[data-textsize]");
    await slider.waitFor();
    await focusIs(page, "[data-textsize]", "slider did not receive focus");
    await slider.press("ArrowRight");
    must((await slider.inputValue()) === "105", "text size did not increase");
    await slider.press("Escape");
    await focusIs(
      page,
      "[data-vs-btn]",
      "focus did not return to View settings",
    );
    return {
      observed: "Research stays; Authoring is off; View settings works",
      image,
    };
  },
  "Gear opens and closes": async (ctx) => {
    const { header, page } = ctx;
    const gear = header.locator("[data-gear]");
    await gear.focus();
    await page.keyboard.press("Enter");
    const panel = header.locator('[data-pop="settings"]');
    await panel.waitFor();
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached" });
    await focusIs(page, "[data-gear]", "focus did not return to the gear");
    return { observed: "Enter opens it; Escape closes it and returns focus" };
  },
  "Account menu": async (ctx) => {
    const { header, page, desktop } = ctx;
    const button = header.locator("[data-acct-btn]");
    const menu = header.locator('[data-pop="acct"]');
    await button.focus();
    await page.keyboard.press("Enter");
    await menu.waitFor();
    const items = menu.getByRole("menuitem");
    const names = (await items.allInnerTexts()).map(
      (text) => text.split("\n")[0],
    );
    const expected = desktop
      ? ["Account and local setup", "Sign out"]
      : ["Sign out"];
    must(
      JSON.stringify(names) === JSON.stringify(expected),
      `items: ${names.join(", ")}`,
    );
    await geometry(ctx, ["account"]);
    await inside(menu, "the account menu");
    const image = await ctx.shot("account");
    const at = () =>
      items.evaluateAll((nodes) => nodes.indexOf(document.activeElement));
    must((await at()) === 0, "the first item does not take focus");
    await page.keyboard.press("ArrowDown");
    must((await at()) === (desktop ? 1 : 0), "ArrowDown does not move");
    await page.keyboard.press("Home");
    must((await at()) === 0, "Home does not go to the first item");
    await page.keyboard.press("End");
    must((await at()) === names.length - 1, "End does not go to the last item");
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "detached" });
    await focusIs(page, "[data-acct-btn]", "Escape did not return focus");
    await button.click();
    await menu.waitFor();
    await page.mouse.click(5, 500);
    await menu.waitFor({ state: "detached" });
    await button.press("Enter");
    await menu.waitFor();
    for (let i = 0; i < names.length; i += 1) await page.keyboard.press("Tab");
    await menu.waitFor({ state: "detached" }).catch(() => {
      throw new Error("the menu stays open after Tab leaves it");
    });
    return {
      observed: `${names.join(", ")}; arrows, Home, End; Escape returns focus; a press or Tab elsewhere closes it`,
      image,
    };
  },
  "Desktop: Account and local setup": async (ctx) => {
    if (!ctx.desktop) return undefined;
    const { header, page } = ctx;
    await header.locator("[data-acct-btn]").click();
    await header
      .getByRole("menuitem", { name: /Account and local setup/ })
      .click();
    const dialog = header.getByRole("dialog", {
      name: "Account and local setup",
    });
    await dialog.waitFor();
    await inside(dialog, "the dialog");
    const image = await ctx.shot("setup");
    const pale = await dialog.evaluate((node) => {
      const light = (color) => {
        const [r, g, b, a = 1] = color.match(/[\d.]+/gu).map(Number);
        return a > 0.5 && (r * 2 + g * 5 + b) / 8 > 160;
      };
      return [...node.querySelectorAll("select, input, textarea")]
        .filter((field) => field.checkVisibility())
        .filter((field) => {
          const style = getComputedStyle(field);
          return light(style.color) && light(style.backgroundColor);
        }).length;
    });
    must(!pale, `${pale} fields have pale text on a pale background`);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await focusIs(page, "[data-acct-btn]", "Escape did not return focus");
    return { observed: "Opens inside the window; Escape returns focus", image };
  },
  "Tabs by keyboard": async (ctx) => {
    const { header, page } = ctx;
    const tab = (name) => header.locator(`[data-restab="${name}"]`);
    await tab("library").focus();
    await page.keyboard.press("Enter");
    await page.getByRole("region", { name: "Research library" }).waitFor();
    must(
      (await tab("library").getAttribute("aria-current")) === "page",
      "Library is not marked current",
    );
    await geometry(ctx, ["header", "navigation"]);
    must(
      (await active(page)).startsWith("Library"),
      "the tab lost focus when pressed",
    );
    await tab("sources").press("Enter");
    await ctx.sources.waitFor();
    return { observed: "Enter opens each; focus stays on the tab" };
  },
  "Tab order": async (ctx) => {
    const { header, page } = ctx;
    // Move by keyboard, so the browser draws the ring it draws for a person.
    await header.locator('[data-mode="research"]').focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    const seen = [];
    let image;
    for (let i = 0; i < 9; i += 1) {
      seen.push(await active(page));
      const ring = await page.evaluate(() => {
        const node = document.activeElement;
        const box = node.closest(".research-project-switcher") ?? node;
        const style = getComputedStyle(box);
        return style.outlineStyle !== "none" && parseFloat(style.outlineWidth);
      });
      must(ring, `no focus ring on ${seen.at(-1)}`);
      if (i === 1) image = await ctx.shot("tab-switcher");
      await page.keyboard.press("Tab");
    }
    must(new Set(seen).size === 9, `repeats: ${seen.join(" > ")}`);
    must(
      seen[1] === "Target project",
      `the project switcher is not second: ${seen.join(" > ")}`,
    );
    return { observed: seen.join(" > "), image };
  },
  "Switcher: each project": async (ctx) => {
    const { switcher, page } = ctx;
    const names = await switcher
      .locator("option")
      .evaluateAll((nodes) =>
        nodes
          .filter((node) => !node.parentElement.matches("optgroup"))
          .map((node) => node.textContent),
      );
    must(names.includes(LONG), `projects: ${names.join(", ")}`);
    // A person has it focused when they choose; Playwright's choice does not.
    await switcher.focus();
    await switcher.selectOption({ label: LONG });
    await titleIs(ctx, LONG);
    await settle(async () => {
      const tabs = await ctx.header.locator("[data-topline2]").innerText();
      return /Sources\s*0[\s\S]*Library\s*0/u.test(tabs) || tabs;
    }, "an empty project's counts");
    await geometry(ctx, ["header", "navigation"]);
    const image = await ctx.shot("long-name");
    await focusIs(
      page,
      ".research-project-switcher select",
      "the switcher lost focus after a choice",
    );
    // Arrow keys on a closed list choose, as in any native list.
    await switcher.selectOption({ label: SAMPLE });
    await titleIs(ctx, SAMPLE);
    await ctx.sources.locator("[data-srow]").first().waitFor();
    return {
      observed: `${names.length} projects; a long name is cut with …`,
      image,
    };
  },
  "Switcher: New project…": async (ctx) => {
    if (ctx.desktop) return undefined;
    const { switcher, page, header } = ctx;
    const dialog = page.locator('[data-pop="newp"]');
    const choose = () => switcher.selectOption({ label: "New project…" });
    await choose();
    await dialog.waitFor();
    must(
      (await switcher.locator("option:checked").innerText()) === SAMPLE,
      "the switcher no longer names the open project",
    );
    await inside(dialog, "New project");
    const image = await ctx.shot("new-project");
    for (let i = 0; i < 8; i += 1) {
      await page.keyboard.press("Tab");
      must(
        await dialog.evaluate((node) => node.contains(document.activeElement)),
        "Tab left the dialog",
      );
    }
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await focusIs(
      page,
      ".research-project-switcher select",
      "Escape did not return focus",
    );
    await choose();
    await dialog.getByRole("button", { name: /^Create/ }).click();
    must(await dialog.getByRole("alert").isVisible(), "no reason for no name");
    const name = `Recheck ${ctx.lane} ${ctx.profile}`;
    await dialog.locator("[data-np-name]").fill(name);
    await dialog.getByRole("button", { name: /^Create/ }).click();
    await titleIs(ctx, name);
    await page.reload();
    // The address names the open project, so a reload stays in it (#810).
    await titleIs(ctx, name);
    await ctx.open();
    must(
      (await switcher.locator("option").allTextContents()).includes(name),
      "the new project is not in the switcher after a reload",
    );
    must(await header.isVisible(), "no header");
    return {
      observed:
        "Escape returns focus; an empty name is refused; the new project opens and is there after a reload",
      image,
    };
  },
  "Switcher: Project access…": async (ctx) => {
    if (ctx.desktop) return undefined;
    const { switcher, page } = ctx;
    const dialog = page.getByRole("dialog", { name: "Project access" });
    await switcher.selectOption({ label: "Project access…" });
    await dialog.waitFor();
    await page.waitForTimeout(400);
    await inside(dialog, "Project access");
    const text = (await dialog.innerText()).replaceAll("\n", " / ");
    const image = await ctx.shot("access");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await focusIs(
      page,
      ".research-project-switcher select",
      "Escape did not return focus",
    );
    await switcher.selectOption({ label: "Project access…" });
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await focusIs(
      page,
      ".research-project-switcher select",
      "Close did not return focus",
    );
    return { observed: text.slice(0, 200), image };
  },
  "Switcher: Refresh projects": async (ctx) => {
    if (ctx.desktop) return undefined;
    const { switcher, page } = ctx;
    const name = `Added elsewhere ${randomUUID().slice(0, 8)}`;
    await ctx.own("POST", "/api/projects", { name, description: "" });
    const listed = async () =>
      (await switcher.locator("option").allTextContents()).includes(name);
    must(!(await listed()), "it was already listed");
    await switcher.focus();
    await switcher.selectOption({ label: "Refresh projects" });
    await settle(listed, "the new project did not appear");
    must(
      (await switcher.locator("option:checked").innerText()) === SAMPLE,
      "the switcher no longer names the open project",
    );
    await focusIs(
      page,
      ".research-project-switcher select",
      "the switcher lost focus",
    );
    return { observed: "A project made elsewhere appears; nothing else moves" };
  },
  "Desktop: Project tools": async (ctx) => {
    if (!ctx.desktop) return undefined;
    const { page } = ctx;
    const tools = page.getByRole("navigation", { name: "Project tools" });
    const names = await tools.getByRole("button").allInnerTexts();
    must(names.join() === "Project Settings", `tools: ${names.join()}`);
    await tools.getByRole("button").click();
    await settle(
      async () =>
        (await tools.getByRole("button").getAttribute("aria-current")) ===
          "page" || "not current",
      "Project Settings",
    );
    await page.evaluate(() => scrollTo(0, 0));
    await geometry(ctx, ["header", "navigation"]);
    const image = await ctx.shot("project-tools");
    await spans(ctx.header);
    await ctx.header.locator('[data-restab="sources"]').click();
    await ctx.sources.waitFor();
    return { observed: "Opens Project Settings; Sources goes back", image };
  },
  "Connection lost": async (ctx) => {
    const { page, header } = ctx;
    await page.route("**/cloud-api/**", (route) =>
      route.abort("connectionfailed"),
    );
    if (!ctx.desktop) {
      // The Web app replaces the whole screen, header included.
      await page
        .getByRole("heading", { name: "VERA is unavailable" })
        .waitFor({ timeout: 15_000 });
      return {
        observed: 'The whole screen becomes "VERA is unavailable", Try now',
        image: await ctx.shot("offline"),
      };
    }
    const reads = async (text, ms) => {
      const from = Date.now();
      await header
        .locator("[data-sync]")
        .getByText(text, { exact: true })
        .waitFor({ timeout: ms })
        .catch(() => {
          throw new Error(`the header does not read "${text}" after ${ms} ms`);
        });
      return ((Date.now() - from) / 1000).toFixed(1);
    };
    const rowCount = await ctx.sources.locator("[data-srow]").count();
    const failed = await reads("Sync failed", 20_000);
    await geometry(ctx, ["header", "navigation"]);
    const image = await ctx.shot("offline");
    await header.getByRole("button", { name: "Try again" }).click();
    await page.waitForTimeout(500);
    must(
      (await ctx.sources.locator("[data-srow]").count()) === rowCount,
      "Try again lost the list",
    );
    await page.unroute("**/cloud-api/**");
    const back = await reads("Synced", 10_000);
    return {
      observed: `"Sync failed" after ${failed} s; Try again keeps the list; "Synced" by itself ${back} s after the connection returned`,
      image,
    };
  },
  "VERA home": async (ctx) => {
    const { header, page, desktop } = ctx;
    await header.locator("[data-vera-home]").press("Enter");
    if (desktop)
      await page.getByLabel("Active project", { exact: true }).waitFor();
    else await page.locator('main[aria-label="Your projects"]').waitFor();
    const image = await ctx.shot("home");
    return { observed: "Enter opens Home", image };
  },
  "Sign out": async (ctx) => {
    const { header, page, desktop } = ctx;
    await header.locator("[data-acct-btn]").click();
    await header.getByRole("menuitem", { name: /^Sign out/ }).click();
    await header.waitFor({ state: "detached" });
    if (!desktop) {
      await page.locator("[data-signin]").waitFor();
      await page.reload();
      await page.locator("[data-signin]").waitFor();
    }
    return {
      observed: desktop
        ? "The project closes"
        : "Shows sign-in, also after a reload",
      image: await ctx.shot("signed-out"),
    };
  },
};

async function client(context, app) {
  const base = `${app.origin}/cloud-api`;
  const session = await context.request.get(`${base}/api/session`);
  const { csrfToken } = await session.json();
  return async (method, url, data) => {
    const response = await context.request.fetch(base + url, {
      method,
      headers: { origin: app.origin, "x-vera-csrf": csrfToken },
      ...(data === undefined ? {} : { data }),
    });
    must(
      response.ok(),
      `${method} ${url}: ${response.status()} ${await response.text()}`,
    );
    return response.json();
  };
}

/** Members and a long-named project, once for each host. */
async function prepare(browser, app) {
  const project = `/api/projects/${app.sampleProject}`;
  const ownerContext = await newAppContext(browser, app);
  const owner = await client(ownerContext, app);
  await owner("POST", "/api/projects", { name: LONG, description: "" });
  for (const { role, code } of Object.values(ROLES)) {
    if (!code) continue;
    const context = await newAppContext(browser, app, code);
    const ask = await client(context, app);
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
    await ask("POST", "/api/projects", { name: LONG, description: "" });
    await context.close();
  }
  await ownerContext.close();
}

async function runLane(browser, app, lane, profile) {
  const { chip, code, desktop } = LANES[lane];
  const context = await newAppContext(browser, app, code ?? app.code);
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const { width, height, largeText } = profiles[profile];
  await page.setViewportSize({ width, height });
  if (desktop) await page.addInitScript(desktopBridge);
  const header = page.locator(".research-frame-header");
  const switcher = header.getByLabel("Target project");
  const sources = page.getByRole("region", { name: "Research sources" });
  const ctx = {
    lane,
    profile,
    page,
    header,
    switcher,
    sources,
    chip,
    desktop,
    own: await client(context, app),
    shot: async (name) => {
      const image = `${lane}-${name}-${profile}.png`;
      await page.screenshot({
        path: path.join(out, image),
        animations: "disabled",
      });
      return image;
    },
    open: async () => {
      await page.goto(`${app.origin}/`, { waitUntil: "load" });
      if (!desktop)
        await page
          .getByRole("link", { name: `Open ${SAMPLE} in Research` })
          .click();
      else {
        await switcher.waitFor({ state: "attached" });
        await switcher.selectOption({ label: SAMPLE });
      }
      await sources.locator("[data-srow]").first().waitFor({ timeout: 30_000 });
      if (largeText)
        await page.evaluate(() => {
          document.documentElement.style.zoom = "1.25";
        });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(200);
    },
  };
  for (const [row, run] of Object.entries(rows)) {
    if (wantedRows.length && !wantedRows.some((text) => row.includes(text)))
      continue;
    const record = { lane, profile, row };
    try {
      await ctx.open();
      const result = await run(ctx);
      if (!result) continue;
      Object.assign(record, { status: "PASS" }, result);
      must(!errors.length, `page errors: ${errors.join("; ")}`);
    } catch (error) {
      Object.assign(record, {
        status: "FAIL",
        ...(error.ticket ? { ticket: error.ticket } : {}),
        observed: String(error).split("\n").slice(0, 3).join(" "),
        image: await ctx
          .shot(`FAIL-${row.replace(/\W+/g, "-")}`)
          .catch(() => undefined),
      });
    }
    errors.length = 0;
    await page.unrouteAll({ behavior: "ignoreErrors" });
    records.push(record);
    if (record.status !== "PASS")
      console.log(
        `FAIL ${record.ticket ?? ""} ${lane}/${profile} ${row}: ${record.observed}`,
      );
  }
  await context.close();
}

await mkdir(out, { recursive: true });
const jobs = Object.keys(LANES)
  .flatMap((lane) => Object.keys(profiles).map((profile) => [lane, profile]))
  .filter(
    ([lane, profile]) =>
      !wanted.length ||
      wanted.includes(lane) ||
      wanted.includes(`${lane}/${profile}`),
  );
const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
const hosts = await Promise.all([startAppHost(), startAppHost()]);
try {
  await Promise.all(hosts.map((app) => prepare(browser, app)));
  // Five pages at a time; signing out ends only that page's own session.
  await Promise.all(
    Array.from({ length: 5 }, async (_, worker) => {
      while (jobs.length)
        await runLane(browser, hosts[worker % hosts.length], ...jobs.shift());
    }),
  );
} finally {
  await browser.close();
  await Promise.all(hosts.map((app) => app.stop()));
  await writeFile(
    path.join(out, "report.json"),
    `${JSON.stringify(records, null, 2)}\n`,
  );
}
const failed = records.filter((record) => record.status === "FAIL");
console.log(
  `${records.length - failed.length} passed, ${failed.length} failed`,
);
const unowned = failed.filter((record) => !record.ticket);
console.log(`${failed.length - unowned.length} of those have a ticket`);
if (unowned.length) process.exitCode = 1;
