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
import {
  captureIdentity,
  coverageFailures,
  geometryFailures,
  loadCoverage,
  profiles,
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
const prBase = process.env.COMPOSITION_PR_BASE ?? "";
if (process.env.GITHUB_EVENT_NAME === "pull_request" && (!prHead || !prBase))
  throw new Error("PR merge checkout requires event head and base");
const identity = captureIdentity(
  git("rev-parse", "HEAD"),
  git("show", "-s", "--format=%P", "HEAD").split(/\s+/).filter(Boolean),
  prHead,
  prBase,
);
const out = "out/composition";
await mkdir(out, { recursive: true });
const records = [];
const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
try {
  // Share one opened state per viewport, but never across distinct states.
  for (const state of new Set(manifest.areas.map((a) => a.state))) {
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
      continue;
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
          } else {
            await APP_STATE_OPENERS[state](page, app);
          }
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
              const sample = await measure(target);
              if (area.id === "header" && profile === "1280x800") {
                // Exercise the live geometry path on a realistic flex-width
                // regression, restoring the original inline style exactly.
                const original = await target.getAttribute("style");
                try {
                  await target.evaluate((node) => {
                    node.style.minWidth = "1600px";
                  });
                  const mutant = await measure(target);
                  if (
                    !geometryFailures(area, profile, mutant).includes(
                      "area escapes viewport horizontally",
                    )
                  )
                    throw new Error(
                      "negative control: oversized header was accepted",
                    );
                } finally {
                  await target.evaluate((node, style) => {
                    if (style === null) node.removeAttribute("style");
                    else node.setAttribute("style", style);
                  }, original);
                }
              }
              const findings = geometryFailures(area, profile, sample);
              records.push({
                ...base,
                sample,
                findings,
                geometry:
                  area.status === "pending" || profile === "narrow-large-text"
                    ? "PENDING"
                    : findings.length
                      ? "FAIL"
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
  if (failures.length) {
    console.error(failures.join("\n"));
    process.exitCode = 1;
  }
}

function measure(target) {
  return target.evaluate((node) => {
    const rect = (el) => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return { x, y, width, height };
    };
    const header = document.querySelector("[data-topline1]");
    return {
      box: rect(node),
      clientWidth: node.clientWidth,
      scrollWidth: node.scrollWidth,
      headerBottom: header?.getBoundingClientRect().bottom ?? null,
      controls: [...node.querySelectorAll("input, select")].map(rect),
    };
  });
}
