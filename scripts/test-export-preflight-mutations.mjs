// Run only in the disposable Linux validation checkout, never the retained
// worktree. Each mutation is confined to the UI and must fail its named
// assertion, not merely crash the test runner.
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
  !process.env.VERA_GATE_EXECUTION
) {
  throw new Error("Requires a managed disposable validation checkout");
}
const status = () =>
  execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" });
if (status()) throw new Error("Mutation checks require a clean checkout");

const helper = "apps/web/src/export-preflight-message.tsx";
const queue = "apps/web/src/desktop-clip-queue.tsx";
const cases = [
  {
    path: helper,
    before: 'parsed.data.error.code === "local_original_relink_required"',
    after: "true",
    name: "does not intercept conflict / 409",
    expected: /AssertionError:.*undefined/s,
  },
  {
    path: helper,
    before: "if (status !== 409) return undefined;",
    after: "",
    name: "does not intercept local_original_relink_required / 500",
    expected: /AssertionError:.*undefined/s,
  },
  {
    path: helper,
    before: 'role="alert"',
    after: 'role="status"',
    name: "renders a fixed accessible alert",
    expected: /AssertionError:.*role="alert"/s,
  },
  {
    path: queue,
    before:
      "generation !== requestGeneration.current ||\n        token !== preflightRequest.current",
    after: "token !== preflightRequest.current",
    name: "export preflight relink ignores old project without another preflight",
    browser: true,
    expected: /toHaveAttribute[\s\S]*status/,
  },
  {
    path: queue,
    before:
      "setBusy(true);\n    setExportReview(undefined);\n    setConfirmUnknownSources(false);",
    after: "setBusy(true);\n    setConfirmUnknownSources(false);",
    name: "export preflight relink clears a previously reviewed export",
    browser: true,
    expected: /toHaveCount[\s\S]*Submit durable/,
  },
  {
    path: queue,
    before:
      'setMessage((current) => (typeof current === "string" ? current : ""));',
    after: "",
    name: "export preflight selection clears only the relink alert",
    browser: true,
    expected: /toHaveCount[\s\S]*alert/,
  },
  {
    path: queue,
    before:
      'setMessage((current) => (typeof current === "string" ? current : ""));',
    after: 'setMessage("");',
    name: "export preflight selection clears only the relink alert",
    browser: true,
    expected: /toHaveText[\s\S]*Ordinary storage conflict/,
  },
  {
    path: queue,
    before: "preflightRequest.current += 1;",
    after: "",
    name: "export preflight selection ignores delayed relink",
    browser: true,
    expected: /toHaveCount[\s\S]*alert/,
  },
  {
    path: queue,
    before:
      "generation !== requestGeneration.current ||\n        token !== preflightRequest.current",
    after: "generation !== requestGeneration.current",
    name: "export preflight selection ignores delayed review",
    browser: true,
    expected: /toHaveCount[\s\S]*Submit durable/,
  },
  {
    path: queue,
    before:
      "generation === requestGeneration.current &&\n        token === preflightRequest.current",
    after: "generation === requestGeneration.current",
    name: "export preflight selection ignores delayed ordinary error",
    browser: true,
    expected: /toHaveText[\s\S]*cached result/,
  },
  {
    path: queue,
    before: 'current === preflightProgress ? "" : current',
    after: "current",
    name: "export preflight selection ignores delayed relink",
    browser: true,
    expected: /toHaveText[\s\S]*cached result/,
  },
  {
    path: queue,
    before: 'current === preflightProgress ? "" : current',
    after: '""',
    name: "export preflight selection preserves newer selection failure on settlement",
    browser: true,
    expected: /toHaveText[\s\S]*Unable to persist clip selection/,
  },
];

const temp = mkdtempSync(join(tmpdir(), "vera208-mutations-"));
try {
  for (const [index, item] of cases.entries()) {
    const original = readFileSync(item.path, "utf8");
    if (original.split(item.before).length !== 2)
      throw new Error("Mutation anchor changed: " + item.name);
    const report = join(temp, index + ".json");
    try {
      writeFileSync(item.path, original.replace(item.before, item.after));
      const args = item.browser
        ? [
            "node_modules/@playwright/test/cli.js",
            "test",
            "tests/e2e/export-preflight.spec.ts",
            "--project=chromium",
            "--workers=1",
            "--grep",
            item.name,
            "--reporter=json",
          ]
        : [
            "node_modules/vitest/vitest.mjs",
            "run",
            "--maxWorkers=1",
            "apps/web/src/export-preflight-message.test.ts",
            "-t",
            item.name,
            "--reporter=json",
            "--outputFile=" + report,
          ];
      const result = spawnSync(process.execPath, args, {
        env: {
          ...process.env,
          CI: "1",
          PLAYWRIGHT_JSON_OUTPUT_FILE: report,
        },
        stdio: "inherit",
      });
      if (result.error) throw result.error;
      const json = JSON.parse(readFileSync(report, "utf8"));
      const failures = [];
      if (item.browser) {
        const visit = (suite) => {
          for (const spec of suite.specs ?? []) {
            for (const test of spec.tests ?? []) {
              for (const run of test.results ?? []) {
                if (run.status === "failed" && spec.title.includes(item.name))
                  failures.push(...run.errors.map((error) => error.message));
              }
            }
          }
          for (const child of suite.suites ?? []) visit(child);
        };
        for (const suite of json.suites ?? []) visit(suite);
      } else {
        for (const file of json.testResults ?? []) {
          for (const test of file.assertionResults ?? []) {
            if (test.status === "failed" && test.fullName.includes(item.name))
              failures.push(...test.failureMessages);
          }
        }
      }
      if (
        result.status !== 1 ||
        !failures.some((failure) =>
          item.expected.test(failure.replace(/\x1b\[[0-9;]*m/g, "")),
        )
      ) {
        console.error(failures);
        throw new Error(
          "Mutation not rejected by named assertion: " + item.name,
        );
      }
      console.log("REJECTED: " + item.name);
    } finally {
      writeFileSync(item.path, original);
    }
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
if (status()) throw new Error("Mutation restoration left a dirty checkout");
console.log(`All ${cases.length} UI guard mutations rejected and restored`);
