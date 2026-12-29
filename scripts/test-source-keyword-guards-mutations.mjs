import { execFileSync, spawnSync } from "node:child_process";
import {
  readFileSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
  realpathSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
const sha = process.env.VERA_1046_GUARD_SHA;
if (!sha || !/^[0-9a-f]{40}$/.test(sha))
  throw Error("Require exact candidate SHA");
if (
  process.platform !== "linux" ||
  process.getuid() === 0 ||
  !realpathSync(".").startsWith("/tmp/") ||
  !process.env.VERA_GATE_EXECUTION ||
  git("rev-parse", "HEAD") !== sha ||
  git("rev-parse", "--abbrev-ref", "HEAD") !== "HEAD" ||
  git("status", "--porcelain")
)
  throw Error("not clean exact detached checkout");
const pg = "/usr/lib/postgresql/16/bin/";
const scratch = mkdtempSync(join(tmpdir(), "rs1046-pg-"));
const port = await new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on("error", reject);
  s.listen(0, "127.0.0.1", () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});
const user = "vera_keyword_1046_test";
const run = (bin, args) =>
  execFileSync(pg + bin, args, {
    stdio: "inherit",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C.UTF-8" },
  });
const catalog = "packages/catalog/src/index.ts",
  hits = "packages/catalog/src/source-keyword-hits.ts",
  cache = "packages/catalog/src/source-keyword-text-cache.ts",
  transcript = "packages/transcript/src/index.ts";
const video = "packages/catalog/src/index.test.ts",
  text = "packages/catalog/src/source-keyword-text-cache.test.ts";
const vt =
    "projects keyword counts from only the latest completed scan per source",
  tt =
    "#1046 counts exact retained web, saved-page, PDF and speech text; refuses stale results and retries errors";
const cases = [
  [
    "read-membership",
    catalog,
    'await this.authorize(actor, projectId, "read");\n        return readSourceKeywordHits',
    "return readSourceKeywordHits",
    video,
    vt,
  ],
  [
    "resolve-membership",
    catalog,
    'await this.authorize(actor, projectId, "read");\n        return resolveSourceKeywordHit',
    "return resolveSourceKeywordHit",
    video,
    vt,
  ],
  [
    "project-join",
    hits,
    "pv.project_id=record.project_id",
    "pv.project_id IS NOT NULL",
    video,
    vt,
  ],
  ["hidden-totals", hits, "WHERE i.hidden_at IS NULL", "WHERE true", video, vt],
  [
    "active-set",
    hits,
    "exact.keyword_set_version=p.keyword_set_version",
    "exact.keyword_set_version=p.keyword_set_version-1",
    video,
    vt,
  ],
  [
    "active-transcript",
    hits,
    "exact.transcript_version_id=pv.active_transcript_version_id",
    "exact.transcript_version_id IS NOT NULL",
    video,
    vt,
  ],
  [
    "scanner-version",
    hits,
    "exact.scanner_schema_version=$6",
    "($6::integer > 0)",
    video,
    vt,
  ],
  [
    "enabled",
    hits,
    "WHERE k.project_id=$1 AND k.enabled",
    "WHERE k.project_id=$1",
    video,
    vt,
  ],
  [
    "or",
    hits,
    "cardinality($5::uuid[])=0 OR h.selected_total > 0",
    "cardinality($5::uuid[])=0 OR jsonb_array_length(h.selected_counts)=cardinality($5::uuid[])",
    video,
    vt,
  ],
  [
    "ordering",
    hits,
    "h.selected_total ${direction} NULLS LAST",
    'h.selected_total ${direction === "ASC" ? "DESC" : "ASC"} NULLS LAST',
    video,
    vt,
  ],
  [
    "target-identity",
    hits,
    "canonicalJson(row.hits.identity) !== canonicalJson(input.identity)",
    "false",
    text,
    tt,
  ],
  [
    "cache-set",
    hits,
    "cached.keyword_set_version=p.keyword_set_version",
    "cached.keyword_set_version IS NOT NULL",
    text,
    tt,
  ],
  [
    "late-publication",
    cache,
    "i.content_key=$3",
    "$3::text IS NOT NULL",
    text,
    tt,
  ],
  [
    "archive-discovery",
    cache,
    "WHERE i.project_id=$1 AND p.state='active' AND i.content_key IS NOT NULL",
    "WHERE i.project_id=$1 AND i.content_key IS NOT NULL",
    text,
    tt,
  ],
  [
    "archive-publication",
    cache,
    "AND p.state='active'\n    ON CONFLICT",
    "AND true\n    ON CONFLICT",
    text,
    tt,
  ],
  [
    "archive-trigger",
    "packages/db-cloud/migrations/0126_source_keyword_text_hits.sql",
    "CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON source_keyword_text_hits\n  FOR EACH ROW EXECUTE FUNCTION guard_project_content();",
    "-- intentionally omitted derived-cache write guard",
    text,
    tt,
  ],
  [
    "alias-dedup",
    transcript,
    "!used.has(candidate.aliasId) &&",
    "false &&",
    text,
    tt,
  ],
];
let n = 0,
  started = false,
  failures = 0;
function check(label, file, title, mutated) {
  const db = "vera50_test_1046_" + ++n,
    report = join(scratch, "case" + n + ".json");
  if (file !== "tests/perf/measurement.test.ts")
    run("createdb", ["-h", "127.0.0.1", "-p", String(port), "-U", user, db]);
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: "C.UTF-8",
    CI: "1",
    VERA_GATE_EXECUTION: process.env.VERA_GATE_EXECUTION,
    VERA_1046_GUARD_DB_URL:
      "postgresql://" + user + "@127.0.0.1:" + port + "/" + db,
  };
  const startedAt = Date.now();
  const args = [
    "node_modules/vitest/vitest.mjs",
    "run",
    "--maxWorkers=1",
    file,
    "--reporter=json",
    "--outputFile=" + report,
  ];
  if (title) args.push("-t", title);
  const res = spawnSync(process.execPath, args, {
    env,
    encoding: "utf8",
    timeout: 90000,
    maxBuffer: 4 * 1024 * 1024,
  });
  let details = [];
  if (existsSync(report)) {
    const result = JSON.parse(readFileSync(report, "utf8"));
    details = result.testResults
      .flatMap((t) => t.assertionResults || [])
      .filter((t) => t.status !== "skipped" && t.status !== "pending")
      .map((t) => ({
        title: t.title,
        status: t.status,
        failureMessages: t.failureMessages,
      }));
  }
  const assertion = details.some(
    (t) =>
      t.status === "failed" &&
      t.failureMessages.some(
        (m) =>
          /AssertionError|expected .* (to|not to) |promise resolved/i.test(m) ||
          (label === "project-join" &&
            /promise rejected "ZodError:[\s\S]*instead of resolving/i.test(m) &&
            m.includes("__VITEST_RESOLVES__")) ||
          (label === "archive-publication" &&
            // Vitest cuts long messages short, here inside "deleted".
            /promise rejected[\s\S]*archived or delete[\s\S]*instead of resolving/i.test(
              m,
            ) &&
            m.includes("__VITEST_RESOLVES__")),
      ),
  );
  const ok = mutated
    ? res.status !== 0 && details.length === 1 && assertion
    : res.status === 0 &&
      details.length > 0 &&
      details.every((t) => t.status === "passed");
  console.log(
    JSON.stringify({
      label,
      sha,
      exit: res.status,
      elapsedMs: Date.now() - startedAt,
      ok,
      details,
      stderr: res.stderr?.slice(-1800),
      stdout: res.stdout?.slice(-1000),
    }),
  );
  if (!ok) failures++;
  return ok;
}
try {
  run("initdb", [
    "-D",
    join(scratch, "data"),
    "-U",
    user,
    "--auth=trust",
    "--no-locale",
    "--encoding=UTF8",
  ]);
  run("pg_ctl", [
    "-D",
    join(scratch, "data"),
    "-l",
    join(scratch, "postgres.log"),
    "-o",
    "-h 127.0.0.1 -p " + port + " -k " + scratch + " -c fsync=off",
    "-w",
    "start",
  ]);
  started = true;
  if (
    !check("baseline-video", video, vt, false) ||
    !check("baseline-text", text, tt, false)
  )
    throw Error("unmodified real PostgreSQL test failed; no mutation claims");
  for (const [label, p, from, to, f, t] of cases) {
    const original = readFileSync(p, "utf8");
    if (original.split(from).length !== 2) {
      console.log(
        JSON.stringify({
          label,
          ok: false,
          error: "nonunique mutation anchor",
        }),
      );
      failures++;
      continue;
    }
    try {
      writeFileSync(p, original.replace(from, to));
      check(label, f, t, true);
    } finally {
      writeFileSync(p, original);
    }
    if (git("status", "--porcelain"))
      throw Error("mutation restoration failed");
  }
  check("restored-video", video, vt, false);
  check("restored-text", text, tt, false);
  check("measurement-unit", "tests/perf/measurement.test.ts", null, false);
  if (git("status", "--porcelain")) throw Error("dirty checkout");
  console.log(JSON.stringify({ sha, restored: true, failures }));
} finally {
  if (started)
    run("pg_ctl", ["-D", join(scratch, "data"), "-w", "stop", "-m", "fast"]);
  rmSync(scratch, { recursive: true, force: true });
}
if (failures) process.exitCode = 1;
