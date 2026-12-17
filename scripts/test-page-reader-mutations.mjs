// #543: Run only in Conductor's disposable, unprivileged Linux checkout.
// Each mutant preserves the open-review reads and changes selection only after
// revision 3 exists. Never mutate the retained branch or vendored contracts.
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
) {
  throw Error("Use Conductor's unprivileged disposable managed checkout.");
}
const status = () =>
  execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" });
if (status()) throw Error("Mutation checks require a clean checkout");
const scratch = mkdtempSync(join(tmpdir(), "vera543-read-mutations-"));
const report = join(scratch, "report.json");
const suite = "apps/cloud-api/src/page-routes.test.ts";
const name = "round trips every Page route";
const cases = [
  {
    label: "historical revision selects latest after N+1",
    file: "packages/catalog/src/library-pages.ts",
    before: `  const rev =\n    (await loadPageHistory(tx, projectId, pageId)).revisions[revision - 1] ??\n    missing();`,
    after: `  const { revisions } = await loadPageHistory(tx, projectId, pageId);\n  const rev = (revision === 2 && revisions.length >= 3 ? revisions.at(-1) : revisions[revision - 1]) ?? missing();`,
    expected: "Pinned Page JSON",
  },
  {
    label: "historical raster selects latest after N+1",
    file: "packages/catalog/src/project-library.ts",
    before: `    return readPageRaster(\n      this.db,\n      this.store,\n      projectId,\n      rev.sourceId,\n      rev.capture,\n    );`,
    after: `    const latest = await this.getPage(actor, projectId, pageId);\n    return readPageRaster(\n      this.db,\n      this.store,\n      projectId,\n      rev.sourceId,\n      revision === 2 && latest.head.revision > 2 ? latest.revision.capture : rev.capture,\n    );`,
    expected: "Pinned Page raster bytes",
  },
];
const run = () => {
  rmSync(report, { force: true });
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--maxWorkers=1",
      suite,
      "-t",
      name,
      "--reporter=json",
      "--outputFile=" + report,
    ],
    { stdio: "inherit" },
  );
  if (result.error) throw result.error;
  const json = JSON.parse(readFileSync(report, "utf8"));
  const tests = json.testResults.flatMap((file) => file.assertionResults ?? []);
  return { code: result.status, tests };
};
const baseline = (label) => {
  const { code, tests } = run();
  if (
    code !== 0 ||
    !tests.some(
      (test) => test.fullName.includes(name) && test.status === "passed",
    )
  )
    throw Error(label + " failed: " + JSON.stringify(tests));
  console.log(label + " passed");
};
try {
  baseline("Unmodified reader regression");
  for (const { label, file, before, after, expected } of cases) {
    const original = readFileSync(file, "utf8");
    if (original.split(before).length !== 2)
      throw Error("Mutation anchor drift: " + label);
    try {
      writeFileSync(file, original.replace(before, after));
      const { code, tests } = run();
      const failure = tests
        .find(
          (test) => test.fullName.includes(name) && test.status === "failed",
        )
        ?.failureMessages.find(
          (message) =>
            /^AssertionError:/.test(message) && message.includes(expected),
        );
      if (code !== 1 || !failure)
        throw Error(
          "Mutation did not fail intended assertion: " +
            label +
            "\n" +
            JSON.stringify(tests),
        );
      console.log("REJECTED: " + label + "\n" + failure);
    } finally {
      writeFileSync(file, original);
    }
  }
  if (status()) throw Error("Mutation restoration left dirty checkout");
  baseline("Restored reader regression");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
