// Dedicated synthetic native PostgreSQL acceptance. Run inside the managed
// Linux checkout, under the shared validation slot, as its ordinary test user.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const arrivals = process.argv[2] === "--276";
assert.ok(process.argv.length === (arrivals ? 3 : 2), "Unexpected arguments");
const issue = arrivals ? 276 : 274;
assert.equal(process.platform, "linux");
assert.notEqual(
  process.getuid(),
  0,
  "Run native acceptance as the unprivileged test user",
);
assert.ok(
  realpathSync(process.cwd()).startsWith("/tmp/"),
  "Use a disposable checkout",
);
function command(bin, args, env = process.env, capture = false) {
  console.log("COMMAND:", bin, JSON.stringify(args));
  const result = spawnSync(bin, args, {
    env,
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, bin + " failed");
  return result.stdout?.trim();
}

const pg = command("pg_config", ["--bindir"], process.env, true);
const temp = mkdtempSync(join(tmpdir(), `vera-${issue}-native-`));
const data = join(temp, "data");
const report = join(temp, "report.json");
const server = createServer();
let started = false;
try {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  command(join(pg, "initdb"), [
    "-D",
    data,
    "-A",
    "trust",
    "-U",
    "vera274",
    "--no-locale",
    "-E",
    "UTF8",
  ]);
  command(join(pg, "pg_ctl"), [
    "-D",
    data,
    "-l",
    join(temp, "postgres.log"),
    "-o",
    "-h 127.0.0.1 -p " + port + " -k " + temp,
    "-w",
    "start",
  ]);
  started = true;
  const db = `vera48_test_${issue}_native`;
  command(join(pg, "createdb"), [
    "-h",
    "127.0.0.1",
    "-p",
    String(port),
    "-U",
    "vera274",
    db,
  ]);
  const env = {
    ...process.env,
    VERA274_NATIVE: "1",
    VERA48_TEST_PG_URL: "postgres://vera274@127.0.0.1:" + port + "/" + db,
    PLAYWRIGHT_JSON_OUTPUT_FILE: report,
  };
  command("npm", ["run", "build:web"]);
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/@playwright/test/cli.js",
      "test",
      "--config",
      "playwright.auth.config.ts",
      "--grep",
      arrivals
        ? "Research #276 live arrivals"
        : "Research #274 native PostgreSQL",
      "--workers=1",
      "--reporter=line,json",
    ],
    { env, stdio: "inherit" },
  );
  assert.ifError(result.error);
  // The managed checkout is removed afterwards. Emit the actual synthetic
  // ledger and reconciliation attachments to the durable focused-check log.
  const parsed = JSON.parse(readFileSync(report, "utf8"));
  const tests = [];
  function visit(suite) {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        tests.push({ title: spec.title, test });
        for (const run of test.results ?? []) {
          for (const attachment of run.attachments ?? []) {
            if (
              [
                "reconciliation",
                "concurrency-ledger",
                "live-arrivals",
              ].includes(attachment.name)
            ) {
              const bytes = attachment.body
                ? Buffer.from(attachment.body, "base64")
                : readFileSync(attachment.path);
              console.log("EVIDENCE", attachment.name, bytes.toString("utf8"));
            }
          }
        }
      }
    }
    for (const child of suite.suites ?? []) visit(child);
  }
  for (const suite of parsed.suites) visit(suite);
  console.log(
    "Native browser results:",
    JSON.stringify(
      tests.map(({ title, test }) => ({ title, status: test.status })),
    ),
  );
  assert.equal(result.status, 0, "Native PostgreSQL browser acceptance failed");
  assert.equal(tests.length, arrivals ? 4 : 12);
  assert.ok(
    tests.every(
      ({ test }) =>
        test.status === "expected" &&
        test.results.some((run) => run.status === "passed"),
    ),
  );
  if (arrivals) {
    const receipts = tests.filter(({ test }) =>
      test.results.some((run) =>
        run.attachments?.some((a) => a.name === "live-arrivals"),
      ),
    );
    assert.equal(
      receipts.length,
      3,
      "Video, audio and still timing receipts required",
    );
  } else {
    const soak = tests.find(({ title }) => title.includes("600-second"));
    assert.ok(
      soak?.test.results.some((run) =>
        run.attachments?.some((a) => a.name === "reconciliation"),
      ),
    );
  }
} finally {
  if (started)
    command(join(pg, "pg_ctl"), ["-D", data, "-w", "-m", "fast", "stop"]);
  rmSync(temp, { recursive: true, force: true });
}
