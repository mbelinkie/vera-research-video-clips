// Actual hosted app, synthetic data, no external network. Screenshots are
// evidence for human/image-capable review, not automated visual approval.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "@playwright/test";
import {
  APP_STATE_OPENERS,
  appFixtureModeForState,
  LAUNCH_ARGS,
  newAppContext,
  startAppHost,
} from "./visual-fidelity-capture.mjs";
import { COMPOSITION_OPENERS } from "./composition-openers.mjs";
import {
  captureIdentity,
  captureWorkflowIdentity,
  coverageFailures,
  geometryFailures,
  loadCoverage,
  measureArea,
  profiles,
  resolvedFindings,
  unownedFindings,
} from "./research-composition.mjs";

// The first parent of the CI merge commit is the accepted base. On the
// initial enrollment there is no previous manifest. A missing parent is
// an error in CI, not permission to skip the coverage continuity check.
let previous;
if (process.env.GITHUB_ACTIONS === "true") {
  const base = execFileSync("git", ["rev-parse", "HEAD^1"], {
    encoding: "utf8",
  }).trim();
  const manifestPath = "design/fidelity/composition.json";
  const entry = execFileSync("git", ["ls-tree", base, "--", manifestPath], {
    encoding: "utf8",
  });
  if (entry.trim())
    previous = JSON.parse(
      execFileSync("git", ["show", `${base}:${manifestPath}`], {
        encoding: "utf8",
      }),
    );
}
const manifest = loadCoverage(undefined, previous);
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const prHead = process.env.COMPOSITION_PR_HEAD ?? "";
const sha = git("rev-parse", "HEAD");
const parents = git("show", "-s", "--format=%P", "HEAD")
  .split(/\s+/)
  .filter(Boolean);
const identity =
  process.env.GITHUB_EVENT_NAME === "pull_request" || prHead
    ? captureWorkflowIdentity(sha, parents, prHead, process.env.GITHUB_SHA)
    : captureIdentity(sha, parents, "", "");
const out = "out/composition";
await mkdir(out, { recursive: true });
const records = [];
const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
try {
  // Share one opened state per viewport, but never across distinct states.
  // Three states at a time: each has its own app host and browser contexts.
  const states = [...new Set(manifest.areas.map((a) => a.state))];
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      while (states.length) await captureState(states.shift());
    }),
  );
  // States finish in any order; the report keeps the manifest's.
  const order = manifest.areas.flatMap((a) =>
    a.profiles.map((p) => `${a.id}/${p}`),
  );
  const rank = (r) => order.indexOf(`${r.area}/${r.profile}`);
  records.sort((a, b) => rank(a) - rank(b));

  async function captureState(state) {
    const areas = manifest.areas.filter((a) => a.state === state);
    let app;
    try {
      app = await startAppHost(appFixtureModeForState(state));
    } catch (error) {
      for (const area of areas)
        for (const profile of area.profiles)
          records.push({
            area: area.id,
            profile,
            state,
            error: String(error),
            geometry: "BLOCKED",
            visualReview: "PENDING",
            workflowReview: "PENDING",
            pendingIssue: area.pendingIssue,
          });
      return;
    }
    try {
      for (const profile of new Set(areas.flatMap((a) => a.profiles))) {
        const applicable = areas.filter((a) => a.profiles.includes(profile));
        let context;
        try {
          context = await newAppContext(browser, app);
          const page = await context.newPage();
          const { width, height, largeText } = profiles[profile];
          await page.setViewportSize({ width, height });
          if (state === "account") {
            await APP_STATE_OPENERS.sources(page, app);
            await page.locator("[data-acct-btn]").click();
          } else if (state === "capture-tools") {
            await APP_STATE_OPENERS["source-video"](page, app);
            await page.locator('[data-text="1"]').press("Shift+ArrowRight");
          } else if (state === "library-detail") {
            await APP_STATE_OPENERS.library(page, app);
            await page
              .locator('[role="option"][aria-label*="eleven degrees cooler"]')
              .click();
          } else if (Object.hasOwn(COMPOSITION_OPENERS, state)) {
            await COMPOSITION_OPENERS[state](page, app);
          } else {
            await APP_STATE_OPENERS[state](page, app);
          }
          // A picture of "Transcript loading" is not evidence of the reader.
          if (state === "source-video" || state === "capture-tools")
            await page
              .locator('[data-text="1"]')
              .waitFor({ state: "visible", timeout: 30000 });
          if (state === "sources") {
            await page
              .getByRole("button", {
                name: "Shade: A Civic History",
                exact: true,
              })
              .waitFor({ state: "visible", timeout: 30000 });
          }
          if (largeText)
            await page.evaluate(() => {
              document.documentElement.style.zoom = "1.25";
            });
          await page.evaluate(async () => {
            await document.fonts.ready;
            await new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            );
          });
          // The screenshot must be of the same settled visible screen as the
          // geometry. Do not scroll a crop into view before taking it.
          const image = `${state}-${profile}.png`;
          const bytes = await page.screenshot({
            path: path.join(out, image),
            animations: "disabled",
          });
          const imageSha256 = createHash("sha256").update(bytes).digest("hex");
          const role = await page
            .locator("[data-chip]")
            .getAttribute("aria-label", { timeout: 5000 });
          if (!role?.startsWith("Your role: "))
            throw new Error("Missing rendered role evidence");
          const inventory = await page
            .locator(
              'button, a[href], input, select, textarea, [role="button"], [role="link"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="tab"], [role="option"], [role="checkbox"], [role="radio"], [role="switch"], [role="slider"], [role="combobox"], [contenteditable="true"]',
            )
            .evaluateAll((nodes) =>
              nodes
                .filter(
                  (node) =>
                    node.getClientRects().length &&
                    getComputedStyle(node).visibility !== "hidden",
                )
                .map((node) => ({
                  name:
                    node.getAttribute("aria-label") ||
                    node.getAttribute("title") ||
                    node.textContent?.trim() ||
                    node.getAttribute("placeholder") ||
                    node.labels?.[0]?.textContent?.trim() ||
                    "",
                  tag: node.tagName,
                  role: node.getAttribute("role"),
                  disabled: node.matches(":disabled,[aria-disabled=true]"),
                  disabledReason: node.getAttribute("aria-description"),
                  viewportVisible: (() => {
                    const r = node.getBoundingClientRect();
                    return (
                      r.right > 0 &&
                      r.bottom > 0 &&
                      r.left < innerWidth &&
                      r.top < innerHeight
                    );
                  })(),
                })),
            );
          for (const area of applicable) {
            const base = {
              area: area.id,
              profile,
              state,
              image,
              imageSha256,
              inventory,
              renderer: "hosted Web",
              role: role.slice("Your role: ".length),
            };
            try {
              const target = page.locator(area.selector);
              await target.waitFor({ state: "visible", timeout: 5000 });
              const sample = await target.evaluate(measureArea);
              // Exercise the live geometry path on realistic regressions.
              if (area.id === "header" && profile === "1280x800") {
                await negativeControl(area, profile, target, target, {
                  style: ["min-width", "1600px"],
                  expected: [
                    "area escapes viewport horizontally",
                    "page is wider than the window",
                  ],
                });
              }
              if (area.id === "sources" && profile === "1280x800") {
                const add = target.getByRole("button", {
                  name: "+ Add source",
                  exact: true,
                });
                await negativeControl(area, profile, target, add, {
                  style: ["translate", "60px"],
                  expected: ["control cut off at the side: + Add source"],
                });
                const kind = target.locator("select").first();
                await negativeControl(area, profile, target, kind, {
                  style: ["translate", "1100px"],
                  expected: ["controls overlap: Kind / + Add source"],
                });
              }
              // The defect #733 fixed: the list drawn over the toolbar's
              // lower edge. The list is outside the toolbar, so comparing
              // the toolbar's own controls cannot see it. The second cover
              // lets clicks through and still hides the control.
              if (area.id === "sources-toolbar") {
                const frame = page.locator(".research-sources-frame");
                const expected = ["Search sources", "Topic", "Text size"].map(
                  (name) =>
                    `control covered: ${name} (by div.research-sources-frame)`,
                );
                await negativeControl(area, profile, target, frame, {
                  style: ["translate", "0 -12px"],
                  expected,
                });
                await negativeControl(area, profile, target, frame, {
                  style: ["translate", "0 -12px"],
                  clickThrough: true,
                  expected,
                });
              }
              const findings = geometryFailures(area, profile, sample);
              records.push({
                ...base,
                sample,
                findings,
                geometry: unownedFindings(area, profile, findings).length
                  ? "FAIL"
                  : area.status === "pending" || profile === "narrow-large-text"
                    ? "PENDING"
                    : "PASS",
                visualReview: "PENDING",
                workflowReview: "PENDING",
                pendingIssue: area.pendingIssue,
              });
            } catch (error) {
              records.push({
                ...base,
                error: String(error),
                geometry: "BLOCKED",
                visualReview: "PENDING",
                workflowReview: "PENDING",
                pendingIssue: area.pendingIssue,
              });
            }
          }
        } catch (error) {
          for (const area of applicable)
            records.push({
              area: area.id,
              profile,
              state,
              error: String(error),
              geometry: "BLOCKED",
              visualReview: "PENDING",
              workflowReview: "PENDING",
              pendingIssue: area.pendingIssue,
            });
        } finally {
          await context?.close();
        }
      }
    } finally {
      await app.stop();
    }
  }
} finally {
  await browser.close();
  const failures = coverageFailures(manifest, records);
  await writeFile(
    path.join(out, "report.json"),
    JSON.stringify(
      { schemaVersion: 2, ...identity, failures, records },
      null,
      2,
    ) + "\n",
  );
  const resolved = resolvedFindings(manifest, records);
  if (resolved.length)
    console.log(
      `No longer seen; delete from composition.json:\n${resolved.join("\n")}`,
    );
  if (failures.length) {
    console.error(failures.join("\n"));
    process.exitCode = 1;
  }
}

// Apply one bad style, require the gate to report it, then restore the
// original inline style exactly.
async function negativeControl(area, profile, target, node, mutation) {
  const original = await node.getAttribute("style");
  const before = geometryFailures(
    area,
    profile,
    await target.evaluate(measureArea),
  );
  let mutant;
  try {
    await node.evaluate(
      (element, { style: [property, value], clickThrough }) => {
        element.style.setProperty(property, value, "important");
        if (clickThrough) element.style.setProperty("pointer-events", "none");
      },
      mutation,
    );
    mutant = geometryFailures(
      area,
      profile,
      await target.evaluate(measureArea),
    );
  } finally {
    await node.evaluate((element, style) => {
      if (style === null) element.removeAttribute("style");
      else element.setAttribute("style", style);
    }, original);
  }
  const restored = geometryFailures(
    area,
    profile,
    await target.evaluate(measureArea),
  );
  if (JSON.stringify(restored) !== JSON.stringify(before))
    throw new Error(
      `negative control not restored: ${JSON.stringify(before)} became ${JSON.stringify(restored)}`,
    );
  for (const finding of mutation.expected)
    if (!mutant.includes(finding))
      throw new Error(
        `negative control accepted: expected "${finding}", saw ${JSON.stringify(mutant)}`,
      );
}
