// Check the capture-topic integrity regressions in a disposable managed checkout.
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

const root = realpathSync(".");
if (
  process.platform !== "linux" ||
  process.getuid?.() === 0 ||
  !process.env.VERA_GATE_EXECUTION ||
  !root.startsWith("/tmp/vera-validation-managed-")
) {
  throw Error("Use an unprivileged disposable managed validation checkout.");
}
const status = () =>
  execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" });
if (status()) throw Error("Mutation checks require a clean checkout");
const api = "apps/cloud-api/src/chrome-connection.test.ts";
const save =
  "stores source and moment topics independently, merges repeat saves and filters sources";
const pdf = "apps/cloud-api/src/pdf.test.ts";
const pdfSave =
  "saves a paired PDF URL once, reuses the retained source across requests";
const migration = "packages/db-cloud/migrations/0125_capture_topics.sql";
const migrationTest = "packages/db-cloud/src/capture-topics-migration.test.ts";
const preservation =
  "adds topic associations without changing historical sources, moments or Library items";
const topics = "packages/catalog/src/topics.ts";
const rejected = /promise resolved|resolved instead of rejecting/i;
const cases = [
  ...["library_source_topics", "youtube_source_moment_topics"].map((table) => [
    `${table} project state`,
    migration,
    "scripts/pilot-host/project-state.postgres.test.ts",
    "guards source and moment topic writes while archived or closed",
    `CREATE TRIGGER a05_project_active BEFORE INSERT OR UPDATE OR DELETE ON ${table}\n  FOR EACH ROW EXECUTE FUNCTION guard_project_content();`,
    "",
    rejected,
  ]),
  [
    "source capacity",
    topics,
    api,
    save,
    "if (existing.size + added.size > 50)",
    "if (false)",
    /expected 201 to be 409/,
  ],
  [
    "additive source save",
    topics,
    api,
    save,
    'await addTopics(db, "source", projectId, sourceId, names, now);',
    'await db.query("DELETE FROM library_source_topics WHERE project_id=$1 AND source_id=$2", [projectId, sourceId]);\n  await addTopics(db, "source", projectId, sourceId, names, now);',
    /expected.*(?:Bob topic|Video topic)/is,
  ],
  [
    "YouTube topic receipt",
    "packages/catalog/src/index.ts",
    api,
    save,
    "...(details.topics?.length ? [details.topics] : []),",
    "...[],",
    /expected 201 to be 409/,
  ],
  [
    "PDF topic receipt",
    "packages/catalog/src/project-library.ts",
    pdf,
    pdfSave,
    "...(topics.length ? [topics] : []),",
    "...[],",
    /expected 201 to be 409/,
  ],
  ...["source_id", "moment_id"].flatMap((column) => {
    const parent =
      column === "source_id" ? "library_sources" : "youtube_source_moments";
    const parentClause = `  FOREIGN KEY (project_id,${column}) REFERENCES ${parent}(project_id,id) ON DELETE CASCADE`;
    const tagClause =
      "  FOREIGN KEY (project_id,tag_id) REFERENCES clip_tags(project_id,id) ON DELETE CASCADE";
    return [
      [
        `${column} project parent`,
        migration,
        migrationTest,
        preservation,
        parentClause + ",\n",
        "",
        rejected,
      ],
      [
        `${column} project tag`,
        migration,
        migrationTest,
        preservation,
        parentClause + ",\n" + tagClause,
        parentClause,
        rejected,
      ],
    ];
  }),
];
const scratch = mkdtempSync(join(tmpdir(), "capture-topics-mutations-"));
const report = join(scratch, "report.json");
function run(suite, name) {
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
    { stdio: "inherit", timeout: 180_000 },
  );
  if (result.error) throw result.error;
  if (result.signal) throw Error("Vitest terminated: " + result.signal);
  const json = JSON.parse(readFileSync(report, "utf8"));
  const matching = json.testResults
    .flatMap((file) => file.assertionResults ?? [])
    .filter((test) => test.fullName.includes(name));
  return { code: result.status, matching };
}
function green(suite, name, stage) {
  const result = run(suite, name);
  if (
    result.code !== 0 ||
    result.matching.length !== 1 ||
    result.matching[0].status !== "passed"
  ) {
    console.error(JSON.stringify(result, null, 2));
    throw Error(stage + " did not pass: " + name);
  }
}
try {
  const verified = new Set();
  for (const [label, file, suite, name, before, after, failure] of cases) {
    const original = readFileSync(file, "utf8");
    if (original.split(before).length !== 2)
      throw Error("Mutation anchor drift: " + label);
    const key = JSON.stringify([suite, name]);
    if (!verified.has(key)) {
      green(suite, name, "Baseline");
      verified.add(key);
    }
    try {
      writeFileSync(file, original.replace(before, after));
      const { code, matching } = run(suite, name);
      if (
        code !== 1 ||
        matching.length !== 1 ||
        matching[0].status !== "failed" ||
        !matching[0].failureMessages.some(
          (message) =>
            /^(AssertionError|Error):/.test(message) && failure.test(message),
        )
      ) {
        console.error(JSON.stringify({ code, matching }, null, 2));
        throw Error("Mutation not rejected by intended assertion: " + label);
      }
      console.log("REJECTED: " + label);
    } finally {
      writeFileSync(file, original);
      if (readFileSync(file, "utf8") !== original)
        throw Error("Restoration failed: " + label);
    }
  }
  for (const key of verified) green(...JSON.parse(key), "Restored");
  if (status()) throw Error("Mutation restoration left dirty checkout");
  console.log(
    `All ${cases.length} capture-topic guard mutations rejected and restored.`,
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
