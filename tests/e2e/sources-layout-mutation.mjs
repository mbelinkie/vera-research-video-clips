// #519: prove the real browser regression rejects the old inset layout.
// Only run in Conductor's disposable managed checkout, never a retained tree.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
if (
  process.platform !== "linux" ||
  process.getuid?.() === 0 ||
  !realpathSync(".").startsWith("/tmp/vera-validation-managed-") ||
  !process.env.VERA_GATE_EXECUTION ||
  git("rev-parse", "--abbrev-ref", "HEAD") !== "HEAD" ||
  git("status", "--porcelain")
)
  throw new Error("Require Conductor's clean unprivileged disposable checkout");

const css = "apps/web/src/styles.css";
const original = readFileSync(css);
const source = original.toString("utf8");
const start = source.indexOf("/* The hosted Sources catalog fills");
const end = source.indexOf("/* The list is the design's:", start);
if (start < 0 || end <= start) throw new Error("Missing #519 layout rules");
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
console.log("Original stylesheet SHA256:", digest(original));
try {
  writeFileSync(css, source.slice(0, start) + source.slice(end));
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/@playwright/test/cli.js",
      "test",
      "tests/e2e/research-catalog.spec.ts",
      "--config=playwright.attribution.config.ts",
      "--grep=Sources owns scrolling at 1280x800 \\(owner\\)",
      "--workers=1",
      "--reporter=list",
    ],
    { encoding: "utf8", timeout: 120_000, maxBuffer: 8 * 1024 * 1024 },
  );
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  if (
    result.error ||
    result.status !== 1 ||
    !result.stdout?.includes("1 failed") ||
    !result.stdout.includes("Sources must span the viewport width")
  )
    throw new Error("Mutation did not fail on the expected width assertion");
  console.log("Negative control rejected the original inset geometry.");
} finally {
  writeFileSync(css, original);
  if (!readFileSync(css).equals(original) || git("status", "--porcelain"))
    throw new Error("Candidate bytes or checkout not restored");
  console.log("Restored stylesheet SHA256:", digest(readFileSync(css)));
}
