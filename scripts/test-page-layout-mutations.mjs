// #528: run only inside Conductor's disposable managed Linux checkout.
// A failed launch/compile or unrelated assertion is not a rejected mutation.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";

assert.ok(
  process.platform === "linux" &&
    realpathSync(".").startsWith("/tmp/vera-validation-managed-") &&
    process.env.VERA_GATE_EXECUTION &&
    process.getuid?.() !== 0,
  "Use Conductor's unprivileged disposable managed checkout",
);
const status = () =>
  execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" });
assert.equal(status(), "");
const layout = "RS-DF-23 Page picture layout, scroll and navigation at ";
const saved = "RS-DF-23 saved Page and Spotlight at ";
const css = "apps/web/src/styles.css";
const values = "apps/web/src/lifted/page-workspace-values.ts";
const workspace = "apps/web/src/page-picture-workspace.tsx";
const cases = [
  {
    label: "Page width inset",
    file: css,
    before: "  margin-inline: 0;\n  height: auto;\n}",
    after: "  margin-inline: -8px;\n  height: auto;\n}",
    name: layout + "1280x800",
    failure: /expect\(wrap\.width\)\.toBeCloseTo/,
  },
  {
    label: "Page viewport height",
    file: css,
    before:
      ".research-article--page .research-page-workspace {\n  flex: 0 0 auto;\n  block-size: max(20rem, calc(100dvh - 5rem));",
    after:
      ".research-article--page .research-page-workspace {\n  flex: 0 0 auto;\n  block-size: 580px;",
    name: layout + "1024x768",
    failure: /toBeGreaterThanOrEqual\(viewport\.height - 100\)/,
  },
  {
    label: "compact rail width",
    file: values,
    before: "min(380px,45%)",
    after: "min(340px,45%)",
    name: layout + "1024x768",
    failure: /expect\(rail\.width\)\.toBeCloseTo/,
  },
  {
    label: "truthful Text-view hint",
    file: values,
    before:
      "Drag across words, or use arrows and Shift+arrows in Text view to select a quote. On the page picture, choose a group to see its outlines.",
    after: "Choose a group to see its outlines on the page.",
    name: saved + "1280x800",
    failure: /toHaveText[\s\S]*pageQuoteHint|pageQuoteHint[\s\S]*toHaveText/,
  },
  {
    label: "native raster dimensions",
    file: workspace,
    before:
      "!matchesPageRaster(target, raster.naturalWidth, raster.naturalHeight)",
    after:
      "false && !matchesPageRaster(target, raster.naturalWidth, raster.naturalHeight)",
    name: saved + "1280x800",
    failure:
      /dimensions do not match[\s\S]*toBeVisible|toBeVisible[\s\S]*dimensions do not match/,
  },
  {
    label: "unavailable editing control semantics",
    file: workspace,
    before: 'el.setAttribute("aria-disabled", "true");',
    after: 'el.setAttribute("aria-disabled", "false");',
    name: saved + "1280x800",
    failure: /m-box[\s\S]*aria-disabled|aria-disabled[\s\S]*m-box/,
  },
];
const run = (name) => {
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/@playwright/test/cli.js",
      "test",
      "tests/e2e/research-catalog.spec.ts",
      "--project=chromium",
      "--workers=1",
      "--reporter=json",
      "--grep",
      name,
    ],
    {
      env: {
        ...process.env,
        CI: "true",
        VITE_BROWSER_AUTH: "false",
        VITE_MANAGED_RESEARCH: "false",
      },
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (result.error) throw result.error;
  if (result.stderr) console.error(result.stderr);
  const report = JSON.parse(result.stdout);
  const tests = (suites) =>
    suites.flatMap((suite) => [
      ...(suite.specs ?? []).flatMap((spec) =>
        spec.tests.map((test) => ({ title: spec.title, ...test })),
      ),
      ...tests(suite.suites ?? []),
    ]);
  return { status: result.status, tests: tests(report.suites) };
};
for (const item of cases) {
  const original = readFileSync(item.file, "utf8");
  assert.equal(
    original.split(item.before).length,
    2,
    "Mutation anchor: " + item.label,
  );
  try {
    writeFileSync(item.file, original.replace(item.before, item.after));
    const result = run(item.name);
    const failed = result.tests.find(
      (test) =>
        test.title === item.name &&
        test.results.some(
          (attempt) =>
            attempt.status === "failed" &&
            attempt.errors.some(
              (error) =>
                item.failure.test(error.message ?? "") ||
                item.failure.test(error.snippet ?? ""),
            ),
        ),
    );
    assert.equal(result.status, 1, JSON.stringify(result));
    assert.ok(
      failed,
      "Expected named assertion did not reject " +
        item.label +
        ": " +
        JSON.stringify(result),
    );
    console.log(
      "REJECTED " +
        item.label +
        ": " +
        JSON.stringify(failed.results.flatMap((r) => r.errors)),
    );
  } finally {
    writeFileSync(item.file, original);
  }
  assert.equal(status(), "", "Mutation restoration");
}
const restored = run(
  "RS-DF-23 saved Page and Spotlight|RS-DF-23 Page picture layout",
);
assert.equal(restored.status, 0, JSON.stringify(restored));
assert.equal(restored.tests.length, 4);
assert.equal(status(), "");
console.log("Restored four-case browser acceptance passed.");
