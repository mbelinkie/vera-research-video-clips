// #538 real-catalog red/restore checks. Run exclusively in Conductor's
// unprivileged disposable Linux checkout, never in the retained worktree.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";

if (
  process.platform !== "linux" ||
  process.getuid?.() === 0 ||
  !process.env.VERA_GATE_EXECUTION ||
  !realpathSync(".").startsWith("/tmp/vera-validation-managed-")
)
  throw Error("Use an unprivileged disposable validation checkout.");

const status = () =>
  execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" });
if (status()) throw Error("Mutation checks require a clean checkout");

const cases = [
  {
    name: "old Wren Ortiz fixture",
    file: "tests/fidelity/shell-fixture.ts",
    before: '"shell-researcher": ["Wren Okafor", "wren@harborlights.org"]',
    after: '"shell-researcher": ["Wren Ortiz", "wren@harborlights.org"]',
    assertion: /Wren (Okafor|Ortiz)/,
  },
  {
    name: "reader verifiedEmail key disclosure",
    file: "packages/catalog/src/index.ts",
    before:
      '...(row.requester_role === "owner" ||\n        row.requester_role === "administrator"\n          ? { verifiedEmail: row.email ? String(row.email) : null }\n          : {}),',
    after: "verifiedEmail: row.email ? String(row.email) : null,",
    assertion: /expected false to be true/,
  },
];
const testName =
  "seeds all approved shell rosters with real invitations, roles and verified email privacy";

function run() {
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--maxWorkers=1",
      "tests/integration/fidelity-shell-fixture.test.ts",
      "-t",
      testName,
    ],
    { encoding: "utf8", timeout: 180_000 },
  );
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  if (result.error) throw result.error;
  if (result.signal) throw Error("Vitest terminated: " + result.signal);
  return {
    code: result.status,
    output: (result.stdout ?? "") + (result.stderr ?? ""),
  };
}

if (run().code !== 0) throw Error("Unmutated roster test failed");
for (const { name, file, before, after, assertion } of cases) {
  const original = readFileSync(file, "utf8");
  if (original.split(before).length !== 2)
    throw Error("Mutation anchor drift: " + name);
  try {
    writeFileSync(file, original.replace(before, after));
    const { code, output } = run();
    if (code !== 1 || !/AssertionError/.test(output) || !assertion.test(output))
      throw Error("Mutation not rejected by intended assertion: " + name);
    console.log("REJECTED: " + name);
  } finally {
    writeFileSync(file, original);
    if (readFileSync(file, "utf8") !== original)
      throw Error("Restoration failed: " + name);
  }
  if (run().code !== 0) throw Error("Restored test failed: " + name);
  console.log("RESTORED: " + name);
}
if (status()) throw Error("Mutation restoration left dirty checkout");
