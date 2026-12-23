// Shared parts of the per-family whole-window rechecks (#796, #797). Each
// family has its own capture script beside capture-research-composition.mjs,
// which stays the required Check for the first batch. Same built app, synthetic
// data, no external network. A picture is evidence for a person, not approval.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { chromium } from "@playwright/test";
import {
  LAUNCH_ARGS,
  newAppContext,
  startAppHost,
} from "./visual-fidelity-capture.mjs";
import {
  geometryFailures,
  measureArea as measureWholeWindow,
  profiles,
  unownedFindings,
} from "./research-composition.mjs";

export const WAIT = { state: "visible", timeout: 15_000 };
const FIXED_TIME = new Date("2026-12-04T15:00:00.000Z");

/**
 * The real Desktop entry point (desktop-main.tsx) in Chromium. The bridge
 * forwards cloud calls to the signed-in sample host, writes included, so a
 * saved change is really saved. There is no native window, file or local agent.
 */
export async function installDesktop(page, app, options = {}) {
  await page.addInitScript(
    ({ origin, auth, setup, pick, unregistered }) => {
      if (window.location.origin !== origin) return;
      const at = "2027-01-01T00:00:00.000Z";
      const reply = (status, value) => ({
        status,
        body: JSON.stringify(value),
        contentType: "application/json",
      });
      let state = auth;
      let picked;
      window.researchVideoDesktop = {
        getStatus: async () => ({ auth: state, services: [] }),
        signIn: async () => (state = { state: "signed_in", expiresAt: at }),
        signOut: async () => (state = { state: "signed_out" }),
        onNotificationNavigation: () => () => undefined,
        getNotificationSupport: async () => ({
          available: false,
          reason: "unsupported_platform",
        }),
        getNotificationPreferences: async () => ({ enabled: false }),
        onModelDownloadProgress: () => () => undefined,
        getSetup: async () => ({ setup, activeComponents: [] }),
        getReadiness: async () => ({
          schemaVersion: 1,
          generatedAt: at,
          components: [],
          operations: [],
        }),
        async pickLocalFile({ projectId }) {
          if (!pick) return null;
          picked = {
            projectId,
            token: "00000000-0000-4000-8000-00000000f264",
          };
          return { token: picked.token, name: pick };
        },
        async discardLocalFile() {
          picked = undefined;
        },
        async commitLocalFile() {
          throw new Error("The recheck host has no local agent");
        },
        async request({ target, path, method, body }) {
          if (target !== "cloud") return reply(404, {});
          // Desktop signs in with a token, and a new person's profile is then
          // "not found"; this host's browser session refuses it earlier.
          if (unregistered && path === "/api/session/profile")
            return reply(404, {
              error: {
                code: "not_found",
                message: "Synthetic: not registered",
                retryable: false,
              },
            });
          const headers = {};
          if (!["GET", "HEAD"].includes(method)) {
            const session = await fetch(`${origin}/cloud-api/api/session`, {
              credentials: "same-origin",
            }).then((r) => r.json());
            headers["x-vera-csrf"] = session.csrfToken;
            headers["content-type"] = "application/json";
          }
          const response = await fetch(`${origin}/cloud-api${path}`, {
            method,
            headers,
            credentials: "same-origin",
            redirect: "error",
            ...(body === undefined ? {} : { body }),
          });
          return {
            status: response.status,
            body: await response.text(),
            contentType:
              response.headers.get("content-type") ?? "application/json",
          };
        },
      };
    },
    {
      origin: app.origin,
      auth: options.auth ?? {
        state: "signed_in",
        expiresAt: "2027-01-01T00:00:00.000Z",
      },
      pick: options.pick,
      unregistered: options.unregistered,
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
        updatedAt: "2027-01-01T00:00:00.000Z",
      },
    },
  );
}

/** This family's rows in composition.json, which its own script captures. */
export function separateAreas(issue) {
  const manifest = JSON.parse(
    readFileSync(
      new URL("../design/fidelity/composition.json", import.meta.url),
      "utf8",
    ),
  );
  return manifest.separateAreas.filter((area) =>
    area.pendingIssue.endsWith(`/issues/${issue}`),
  );
}

/** Print what the run found; true when something has no owner or no picture. */
export function reportCapture(areas, records) {
  let failed = false;
  for (const { area: state, profile, findings = [], error } of records) {
    const area = areas.find((item) => item.states.includes(state));
    const known = {
      knownFindings: (area?.knownFindings ?? []).filter(
        (item) => item.state === state,
      ),
    };
    const unowned = unownedFindings(known, profile, findings);
    if (error || unowned.length || !area) {
      failed = true;
      console.log(
        `FAIL ${state}/${profile}: ${error ?? (area ? unowned.join("; ") : "not in composition.json")}`,
      );
    }
    for (const item of known.knownFindings)
      if (item.profile === profile && !error)
        console.log(
          `${findings.includes(item.finding) ? "known" : "no longer seen, delete"} ${state}/${profile}: ${item.finding}`,
        );
  }
  return failed;
}

/**
 * Capture every state at every window size.
 * state: { id, mode?, code?, selector, cover?, opensOver?, clock?, open(page, app) }
 * mode is the sample host's fixture mode; code signs in as a sample account,
 * and null leaves the browser signed out.
 */
export async function captureStates({ states, out, only }) {
  await mkdir(out, { recursive: true });
  const sha = execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const records = [];
  const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
  // States only open screens and never save, so those that need the same
  // sample records share one host; each picture still has its own context.
  const wanted = states.filter((state) => !only || only.test(state.id));
  const modes = [...new Set(wanted.map((state) => state.mode))];
  try {
    await Promise.all(
      modes.map(async (mode) => {
        const app = await startAppHost(mode);
        const jobs = wanted
          .filter((state) => state.mode === mode)
          .flatMap((state) =>
            Object.keys(profiles).map((profile) => [state, profile]),
          );
        try {
          await Promise.all(
            Array.from({ length: 3 }, async () => {
              while (jobs.length) await capture(app, ...jobs.shift());
            }),
          );
        } finally {
          await app.stop();
        }
      }),
    );
  } finally {
    await browser.close();
  }
  async function capture(app, state, profile) {
    const size = profiles[profile];
    const record = { area: state.id, profile };
    records.push(record);
    let context;
    try {
      const code = state.code === undefined ? app.code : state.code;
      context = await newAppContext(browser, app, code);
      const page = await context.newPage();
      // What the browser's own 125% zoom does: the page lays out in a window
      // of 608×614. Scaling the page with CSS instead leaves vw, vh and media
      // queries at 760×768, and reports cut-offs nobody would see.
      const zoom = size.largeText ? 1.25 : 1;
      await page.setViewportSize({
        width: Math.floor(size.width / zoom),
        height: Math.floor(size.height / zoom),
      });
      if (state.clock) await page.clock.install({ time: FIXED_TIME });
      await state.open(page, app);
      await page.evaluate(() => document.fonts.ready);
      const target = page.locator(state.selector).first();
      await target.waitFor(WAIT);
      record.image = `${state.id}-${profile}.png`;
      const bytes = await page.screenshot({
        path: path.join(out, record.image),
        animations: "disabled",
      });
      record.imageSha256 = createHash("sha256").update(bytes).digest("hex");
      const sample = await target.evaluate(measureArea, state.cover);
      // What is drawn over a control is the shared rule's to say (#792). A row
      // link sits under its row on purpose, as in measureArea below, and an
      // open pop-up sits over the rows it is not about.
      const { covered } = await target.evaluate(measureWholeWindow);
      record.sample = {
        ...sample,
        covered: covered.filter(
          (item) =>
            !state.opensOver &&
            !sample.rowLinks.some((name) => item.startsWith(`${name} (by `)),
        ),
      };
      record.findings = geometryFailures(
        { id: state.id },
        profile,
        zoomed(record.sample, zoom),
      );
    } catch (error) {
      record.error = String(error);
    } finally {
      await context?.close();
    }
  }
  const order = states.map((state) => state.id);
  const sizes = Object.keys(profiles);
  records.sort(
    (a, b) =>
      order.indexOf(a.area) - order.indexOf(b.area) ||
      sizes.indexOf(a.profile) - sizes.indexOf(b.profile),
  );
  await writeFile(
    path.join(out, "report.json"),
    JSON.stringify({ sha, records }, null, 2) + "\n",
  );
  return records;
}

/** Measurements in the size the reader's window shows them. */
function zoomed(sample, zoom) {
  const { x, y, width, height } = sample.box;
  return {
    ...sample,
    pageWidth: sample.pageWidth * zoom,
    box: {
      x: x * zoom,
      y: y * zoom,
      width: width * zoom,
      height: height * zoom,
    },
  };
}

// Runs in the page. The same rules as the first batch's capture: what the
// reader can see of each control, less what the window or a clipping ancestor
// hides at the side, and any two controls drawn over each other.
// `cover` names links that deliberately fill a whole row under its controls.
export function measureArea(node, cover) {
  const rect = (el) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x, y, width, height };
  };
  const labelText = (label) => {
    const copy = label?.cloneNode(true);
    copy
      ?.querySelectorAll("input, select, textarea")
      .forEach((control) => control.remove());
    return copy?.textContent;
  };
  const name = (el) =>
    (
      el.getAttribute("aria-label") ||
      labelText(el.labels?.[0]) ||
      el.textContent ||
      el.getAttribute("placeholder") ||
      el.tagName
    )
      .replace(/\s+/gu, " ")
      .trim()
      .slice(0, 60);
  const seen = (el) => {
    const own = el.getBoundingClientRect();
    const box = {
      left: Math.max(own.left, 0),
      right: Math.min(own.right, innerWidth),
      top: Math.max(own.top, 0),
      bottom: Math.min(own.bottom, innerHeight),
    };
    let fixed = getComputedStyle(el).position === "fixed";
    for (let up = el.parentElement; up && !fixed; up = up.parentElement) {
      const style = getComputedStyle(up);
      const clip = up.getBoundingClientRect();
      if (up !== document.body && up !== document.documentElement) {
        if (style.overflowX !== "visible") {
          box.left = Math.max(box.left, clip.left);
          box.right = Math.min(box.right, clip.right);
        }
        if (style.overflowY !== "visible") {
          box.top = Math.max(box.top, clip.top);
          box.bottom = Math.min(box.bottom, clip.bottom);
        }
      }
      fixed = style.position === "fixed";
    }
    return { own, box };
  };
  const controls = [
    ...node.querySelectorAll(
      'button, a[href], input, select, textarea, [role="button"], [role="menuitem"], [role="tab"]',
    ),
  ]
    .filter((el) => {
      const { width, height } = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return (
        !(cover && el.matches(cover)) &&
        // A closed <details> keeps boxes for what it hides.
        el.checkVisibility() &&
        width > 1 &&
        height > 1 &&
        style.visibility !== "hidden" &&
        style.opacity !== "0"
      );
    })
    .map((el) => ({ el, name: name(el), ...seen(el) }))
    .filter(({ box }) => box.bottom - box.top > 2);
  const cutOff = controls
    .filter(
      ({ own, box }) => own.left < box.left - 2 || own.right > box.right + 2,
    )
    .map((control) => control.name);
  const overlaps = [];
  controls.forEach((a, i) => {
    for (const b of controls.slice(i + 1)) {
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const across =
        Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
      const down =
        Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
      if (across > 2 && down > 2) overlaps.push(`${a.name} / ${b.name}`);
    }
  });
  return {
    box: rect(node),
    clientWidth: node.clientWidth,
    scrollWidth: node.scrollWidth,
    pageWidth: document.documentElement.scrollWidth,
    pageHeight: document.documentElement.scrollHeight,
    cutOff,
    overlaps,
    controls: controls.map((control) => control.name),
    rowLinks: cover ? [...node.querySelectorAll(cover)].map(name) : [],
  };
}

/** Run actions, each on its own host because they save. Returns failures. */
export async function runChecks(checks) {
  const only = process.argv[2] ? new RegExp(process.argv[2], "iu") : /./u;
  const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
  const queue = checks.filter((check) => only.test(check.name));
  let failed = 0;
  async function run(check) {
    let app;
    let context;
    try {
      app = await startAppHost(check.mode);
      context = await newAppContext(browser, app, check.code ?? app.code);
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      await check.run({ page, app, equal });
      console.log(`PASS ${check.name}`);
    } catch (error) {
      failed++;
      // What was on screen, for whoever reads the failure.
      await mkdir("out/recheck-failed", { recursive: true });
      await context
        ?.pages()[0]
        ?.screenshot({
          path: `out/recheck-failed/${check.name.replace(/\W+/gu, "-").slice(0, 60)}.png`,
        })
        .catch(() => {});
      console.log(`FAIL ${check.name}\n     ${String(error).slice(0, 600)}`);
    } finally {
      await context?.close();
      await app?.stop();
    }
  }
  try {
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        while (queue.length) await run(queue.shift());
      }),
    );
  } finally {
    await browser.close();
  }
  return failed;
}

function equal(actual, expected, what) {
  if (actual !== expected)
    throw new Error(
      `${what}: expected ${JSON.stringify(expected)}, saw ${JSON.stringify(actual)}`,
    );
}
