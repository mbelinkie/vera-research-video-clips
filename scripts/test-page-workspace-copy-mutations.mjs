// #535: run only in Conductor's isolated, unprivileged managed checkout.
// A mutant must fail the named assertion, not merely fail to compile or launch.
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (
  process.platform !== "linux" ||
  !realpathSync(".").startsWith("/tmp/vera-validation-managed-") ||
  !process.env.VERA_GATE_EXECUTION ||
  process.getuid?.() === 0
)
  throw Error("Use Conductor's unprivileged disposable managed checkout.");

const clean = () =>
  execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }) === "";
if (!clean()) throw Error("Mutation checks require a clean checkout");
const storage = "packages/catalog/src/library-pages.ts";
const catalog = "packages/catalog/src/page-library.test.ts";
const projection = "apps/web/src/page-workspace-data.ts";
const data = "apps/web/src/page-workspace-data.test.ts";
const values = "apps/web/src/lifted/page-workspace-values.ts";
const valuesTest = "apps/web/src/lifted/page-workspace-values.test.ts";
const picture = "apps/web/src/page-picture-workspace.tsx";
const routeTest = "apps/cloud-api/src/page-routes.test.ts";
const catalogName = "persists exact revisions";
const metadataWhere =
  "WHERE project_id=$1 AND source_id=$2 AND capture_id=$3\n      AND raster_digest=$4 AND width=$5 AND height=$6";
const cases = [
  [
    "metadata project scope",
    storage,
    metadataWhere,
    metadataWhere.replace("project_id=$1", "$1::uuid IS NOT NULL"),
    catalog,
    catalogName,
  ],
  [
    "metadata source scope",
    storage,
    metadataWhere,
    metadataWhere.replace("source_id=$2", "$2::uuid IS NOT NULL"),
    catalog,
    catalogName,
  ],
  [
    "metadata capture identity",
    storage,
    metadataWhere,
    metadataWhere.replace("capture_id=$3", "$3::uuid IS NOT NULL"),
    catalog,
    catalogName,
  ],
  [
    "metadata raster digest",
    storage,
    metadataWhere,
    metadataWhere.replace("raster_digest=$4", "$4::text IS NOT NULL"),
    catalog,
    catalogName,
  ],
  [
    "metadata read authorization",
    "packages/catalog/src/project-library.ts",
    "const [page] = await this.listPages(actor, projectId, {",
    "const [page] = await listPages(this.db, projectId, {",
    routeTest,
    "rejects invalid and cross-project Page requests",
  ],
  [
    "confirmation is not revision save time",
    "packages/catalog/src/project-library.ts",
    "return { ...page, captureMetadata };",
    "return { ...page, captureMetadata: { ...captureMetadata, confirmedAt: page.revision.savedAt } };",
    routeTest,
    "round trips every Page route",
  ],
  [
    "browser capture identity",
    projection,
    "(!p.captureMetadata ||\n        p.captureMetadata.captureId === r.capture.captureId) &&",
    "true &&",
    data,
    "keeps only valid capture-bound",
  ],
  [
    "browser source identity",
    projection,
    "page.sourceId !== sourceId))",
    "false))",
    data,
    "rejects wrong source",
  ],
  [
    "browser project identity",
    projection,
    "page.projectId !== projectId ||",
    "false ||",
    data,
    "rejects a receipt for another project",
  ],
  [
    "pinned provenance",
    values,
    "pagePictureSubtitle(data.page, data.pictureState)",
    "pagePictureSubtitle(data.latestPage ?? data.page, data.pictureState)",
    valuesTest,
    "keeps displayed revision and geometry separate",
  ],
  [
    "reader footer authorization",
    values,
    "const matchingEmpty = addRegionIdle && groups.length === 0 && !conflict;",
    "const matchingEmpty = hasPic && groups.length === 0 && !conflict;",
    valuesTest,
    "uses the r5 empty writer rail",
  ],
  [
    "exact raster dimensions",
    projection,
    "height === page.revision.capture.height",
    "true",
    data,
    "requires the exact decoded native raster dimensions",
  ],
  [
    "exact raster bytes",
    storage,
    '"sha256:" + digest(object.bytes) !== capture.rasterDigest',
    "false",
    catalog,
    catalogName,
  ],
];
const browserCases = [
  [
    "disabled click guard",
    picture,
    "if (control) {\n          event.preventDefault();\n          event.stopPropagation();",
    "if (control && !control.matches(addPageControl)) {\n          event.preventDefault();\n          event.stopPropagation();",
  ],
  [
    "disabled keyboard guard",
    picture,
    "(event.target as Element).closest(unavailableControls) &&\n          event.key",
    "(event.target as Element).closest(unavailableControls) &&\n          !(event.target as Element).closest(addPageControl) &&\n          event.key",
  ],
];

const scratch = mkdtempSync(join(tmpdir(), "vera535-mutations-"));
const report = join(scratch, "report.json");
const browserName = "RS-DF-23 saved Page and Spotlight at 1280x800";
const run = (suite, name, browser = false) => {
  rmSync(report, { force: true });
  const args = browser
    ? [
        "node_modules/@playwright/test/cli.js",
        "test",
        "tests/e2e/research-catalog.spec.ts",
        "--grep",
        browserName,
        "--workers=1",
        "--reporter=json",
      ]
    : [
        "node_modules/vitest/vitest.mjs",
        "run",
        "--maxWorkers=1",
        suite,
        "-t",
        name,
        "--reporter=json",
        "--outputFile=" + report,
      ];
  const result = spawnSync(process.execPath, args, {
    stdio: "inherit",
    env: { ...process.env, CI: "1", PLAYWRIGHT_JSON_OUTPUT_FILE: report },
  });
  if (result.error) throw result.error;
  return {
    code: result.status,
    json: JSON.parse(readFileSync(report, "utf8")),
  };
};
const isAssertionFailure = (message) =>
  /^AssertionError:/.test(message) ||
  /^Error: promise resolved [\s\S]* instead of rejecting\n\s+at [^\n]*__VITEST_REJECTS__/.test(
    message,
  );
const browserErrors = (suites) =>
  suites.flatMap((suite) => [
    ...(suite.specs ?? []).flatMap((spec) =>
      spec.tests.flatMap((test) =>
        test.results.flatMap((result) => result.errors ?? []),
      ),
    ),
    ...browserErrors(suite.suites ?? []),
  ]);
function mutate([label, file, before, after], verify) {
  const original = readFileSync(file, "utf8");
  if (original.split(before).length !== 2)
    throw Error("Mutation anchor drift: " + label);
  try {
    writeFileSync(file, original.replace(before, after));
    if (!verify())
      throw Error("Mutation not rejected by named assertion: " + label);
    console.log("REJECTED: " + label);
  } finally {
    writeFileSync(file, original);
  }
  if (!clean()) throw Error("Mutation restoration left dirty checkout");
}
try {
  if (process.argv[2] === "--browser") {
    if (run("", "", true).code !== 0) throw Error("Browser baseline failed");
    for (const test of browserCases) {
      mutate(test, () => {
        const { code, json } = run("", "", true);
        const failure = browserErrors(json.suites ?? []).find((error) =>
          error.message?.includes("saved Page activation guard"),
        );
        if (failure) console.log(failure.message);
        return code === 1 && !!failure;
      });
    }
    if (run("", "", true).code !== 0)
      throw Error("Restored browser baseline failed");
  } else if (process.argv.length === 2) {
    const tested = new Map();
    for (const test of cases) {
      const [, , , , suite, name] = test;
      tested.set(suite + ":" + name, [suite, name]);
    }
    for (const [suite, name] of tested.values()) {
      if (run(suite, name).code !== 0) throw Error("Baseline failed: " + name);
    }
    for (const test of cases) {
      const [, , , , suite, name] = test;
      mutate(test, () => {
        const { code, json } = run(suite, name);
        const assertions = json.testResults.flatMap(
          (file) => file.assertionResults ?? [],
        );
        const failure = assertions.find(
          (item) =>
            item.status === "failed" &&
            item.fullName.includes(name) &&
            item.failureMessages.some(isAssertionFailure),
        );
        if (failure)
          console.log(failure.fullName, failure.failureMessages.join("\n"));
        return code === 1 && !!failure;
      });
    }
    for (const [suite, name] of tested.values()) {
      if (run(suite, name).code !== 0)
        throw Error("Restored baseline failed: " + name);
    }
  } else throw Error("Unexpected mutation runner arguments");
  console.log("All named mutations rejected; restored baseline passes.");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
