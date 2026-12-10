// Ticket #300's focused evidence. Only run against the disposable, exact-SHA
// Linux validation checkout. The Conductor owns the shared lock.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(process.cwd());
assert.match(root, /^\/tmp\/vera-validation-managed-\d+\/run-[^/]+\/tree$/u);
assert.notEqual(process.getuid(), 0, "Use the unprivileged managed test user");

function run(command, args, env = process.env, capture = false) {
  const started = Date.now();
  console.log("COMMAND", JSON.stringify([command, ...args]));
  const result = spawnSync(command, args, {
    cwd: root,
    env,
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
  });
  console.log("EXIT", result.status, "elapsedMs", Date.now() - started);
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return result;
}

function checked(command, args, env, capture) {
  const result = run(command, args, env, capture);
  assert.equal(result.status, 0, JSON.stringify([command, ...args]));
  return result.stdout?.trim();
}

function clean() {
  assert.equal(
    checked("git", ["status", "--porcelain"], process.env, true),
    "",
  );
}

const vitest = join(root, "node_modules/vitest/vitest.mjs");
function testArgs(file, name, report) {
  return [
    vitest,
    "run",
    "--maxWorkers=1",
    file,
    "-t",
    name,
    "--reporter=json",
    "--outputFile=" + report,
  ];
}
const library = "apps/cloud-api/src/library.test.ts";
const direct = "records the first authenticated creator";
const historical = "keeps historical creators unknown";
const clip = "shares YouTube source identity";
const batch = "preflights and persists a deduplicated required-project batch";
const catalog = "packages/catalog/src/project-library.ts";
const legacy = "packages/catalog/src/index.ts";
const migration =
  "packages/db-cloud/migrations/0069_library_source_added_by.sql";
const query = "packages/catalog/src/library-queries.ts";
const contract = "packages/contracts/src/library.ts";
const ui = "apps/web/src/source-row-data.ts";

// Exact, checked replacements: occurrence count and index prevent accidental
// mutations of unrelated code if a future integration changes the seam.
const change = (file, before, after, count = 1, index = 0) => ({
  file,
  before,
  after,
  count,
  index,
});
const scenario = (label, file, name, ...changes) => ({
  label,
  file,
  name,
  changes,
});
const checks = [
  scenario(
    "direct no-retry creator",
    library,
    direct,
    change(
      catalog,
      "now,\n      actorId,\n    ],",
      "now,\n      retry ? actorId : null,\n    ],",
    ),
  ),
  scenario(
    "still no-retry creator",
    "apps/cloud-api/src/stills.test.ts",
    "imports a supplied file",
    change(
      catalog,
      "now,\n      actorId,\n    ],",
      "now,\n      retry ? actorId : null,\n    ],",
    ),
  ),
  scenario(
    "keyed direct creator",
    library,
    direct,
    change(
      catalog,
      "now,\n      actorId,\n    ],",
      "now,\n      retry ? null : actorId,\n    ],",
    ),
  ),
  scenario(
    "legacy clip creator",
    library,
    clip,
    change(
      legacy,
      "[projectId, catalogVideoId, now, actor.userId]",
      "[projectId, catalogVideoId, now, null]",
    ),
  ),
  scenario(
    "legacy video creator",
    library,
    direct,
    change(
      legacy,
      "[projectId, id, now, actorId]",
      "[projectId, id, now, null]",
    ),
  ),
  scenario(
    "legacy batch creator",
    "apps/cloud-api/src/app.test.ts",
    batch,
    change(
      legacy,
      "[projectId, id, now, actorId]",
      "[projectId, id, now, null]",
    ),
  ),
  scenario(
    "trigger propagation",
    library,
    clip,
    change(
      migration,
      "NEW.created_at, NEW.created_at, NEW.added_by",
      "NEW.created_at, NEW.created_at, NULL",
    ),
  ),
  scenario(
    "known creator link preservation",
    library,
    direct,
    change(
      migration,
      "version=library_sources.version+1",
      "version=library_sources.version+1, added_by=excluded.added_by",
    ),
  ),
  scenario(
    "unknown creator link preservation",
    library,
    historical,
    change(
      migration,
      "version=library_sources.version+1",
      "version=library_sources.version+1, added_by=COALESCE(library_sources.added_by, excluded.added_by)",
    ),
  ),
  scenario(
    "no migration backfill",
    library,
    historical,
    change(
      migration,
      "ALTER TABLE project_videos ADD COLUMN added_by uuid REFERENCES users(id);",
      "ALTER TABLE project_videos ADD COLUMN added_by uuid REFERENCES users(id);\nUPDATE library_sources SET added_by=create_actor_id;",
    ),
  ),
  scenario(
    "canonical reuse preserves creator",
    library,
    direct,
    change(
      catalog,
      "if (match) {\n          if (retry)",
      "if (match) {\n          await tx.query('UPDATE library_sources SET added_by=$3 WHERE project_id=$1 AND id=$2', [projectId, match, actor.userId]);\n          if (retry)",
    ),
  ),
  scenario(
    "receipt replay preserves creator",
    library,
    direct,
    change(
      catalog,
      "if (existing) return readLibrarySource(tx, projectId, existing);",
      "if (existing) { await tx.query('UPDATE library_sources SET added_by=$3 WHERE project_id=$1 AND id=$2', [projectId, existing, actor.userId]); return readLibrarySource(tx, projectId, existing); }",
      2,
      0,
    ),
  ),
  scenario(
    "create contract rejects supplied creator",
    library,
    direct,
    change(
      contract,
      "export const CreateSourceRequestSchema = z\n  .strictObject({",
      "export const CreateSourceRequestSchema = z\n  .strictObject({\n    addedBy: IdSchema.optional(),",
    ),
  ),
  scenario(
    "update contract rejects supplied creator",
    library,
    direct,
    change(
      contract,
      "export const UpdateSourceRequestSchema = z\n  .strictObject({",
      "export const UpdateSourceRequestSchema = z\n  .strictObject({\n    addedBy: IdSchema.optional(),",
    ),
  ),
  scenario(
    "read creator validates UUID",
    library,
    direct,
    change(
      contract,
      "addedBy: IdSchema.nullable().optional()",
      "addedBy: z.string().nullable().optional()",
    ),
  ),
  scenario(
    "write permission",
    library,
    direct,
    change(
      catalog,
      'requirePermission(role, "write");',
      'requirePermission(role, "read");',
    ),
  ),
  scenario(
    "detail read permission",
    library,
    direct,
    change(
      catalog,
      "await this.authorizeRead(actor, projectId);\n    return readLibrarySource",
      "return readLibrarySource",
    ),
  ),
  scenario(
    "list read permission",
    library,
    direct,
    change(
      catalog,
      "await this.authorizeRead(actor, projectId);\n    return listLibrarySources",
      "return listLibrarySources",
    ),
  ),
  scenario(
    "detail project scope",
    library,
    direct,
    change(
      query,
      "WHERE s.project_id = $1 AND s.id = $2",
      "WHERE $1::uuid IS NOT NULL AND s.id = $2",
    ),
  ),
  scenario(
    "list project scope",
    library,
    direct,
    change(
      query,
      "WHERE s.project_id = $1\n       AND ($2",
      "WHERE $1::uuid IS NOT NULL\n       AND ($2",
    ),
  ),
  scenario(
    "canonical article project scope",
    library,
    direct,
    change(
      "packages/catalog/src/library-web-source.ts",
      "WHERE project_id = $1 AND kind = 'web_page'",
      "WHERE $1::uuid IS NOT NULL AND kind = 'web_page'",
    ),
  ),
  scenario(
    "detail creator projection",
    library,
    direct,
    change(
      query,
      "record.recent_sort_at AS added_at, record.added_by,",
      "record.recent_sort_at AS added_at,",
      2,
      0,
    ),
  ),
  scenario(
    "list creator projection",
    library,
    direct,
    change(
      query,
      "record.recent_sort_at AS added_at, record.added_by,",
      "record.recent_sort_at AS added_at,",
      2,
      1,
    ),
  ),
  scenario(
    "unknown UI never guesses",
    "apps/web/src/source-row-data.test.ts",
    "never guesses historical null or omitted creators",
    change(
      ui,
      "if (!source.addedBy) return undefined;",
      'if (!source.addedBy) return "you";',
    ),
    change(
      ui,
      'source.kind !== "offline" && source.addedBy && name',
      'source.kind !== "offline" && name',
    ),
  ),
];

function mutations() {
  clean();
  const scratch = mkdtempSync(join(tmpdir(), "vera300-mutations-"));
  try {
    for (const [index, check] of checks.entries()) {
      const originals = new Map();
      const report = join(scratch, index + ".json");
      try {
        for (const {
          file,
          before,
          after,
          count,
          index: occurrence,
        } of check.changes) {
          const original = readFileSync(file, "utf8");
          if (!originals.has(file)) originals.set(file, original);
          const parts = original.split(before);
          assert.equal(
            parts.length - 1,
            count,
            check.label + ": mutation anchor drift",
          );
          // Build from the original pieces instead of reusing a replacement
          // that might itself contain the anchor.
          const exact = original.split(before);
          let next = exact[0];
          for (let i = 0; i < count; i++)
            next += (i === occurrence ? after : before) + exact[i + 1];
          assert.notEqual(next, original);
          writeFileSync(file, next);
        }
        const result = run(
          process.execPath,
          testArgs(check.file, check.name, report),
        );
        assert.equal(
          result.status,
          1,
          check.label + ": mutant survived or did not execute",
        );
        const parsed = JSON.parse(readFileSync(report, "utf8"));
        const failures = parsed.testResults
          .flatMap((suite) => suite.assertionResults ?? [])
          .filter(
            (test) =>
              test.status === "failed" && test.fullName.includes(check.name),
          );
        assert.ok(
          failures.length,
          check.label + ": no selected assertion failed",
        );
        assert.ok(
          failures.some((test) =>
            test.failureMessages.some((message) =>
              /AssertionError|expected .* to /su.test(message),
            ),
          ),
          check.label +
            ": infrastructure/compile failure is not mutation evidence",
        );
        console.log(
          "DETECTED",
          check.label,
          JSON.stringify(failures.map((test) => test.failureMessages)),
        );
      } finally {
        for (const [file, original] of originals) writeFileSync(file, original);
      }
      clean();
    }
    console.log(
      "Detected and restored",
      checks.length,
      "critical guard mutations",
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    clean();
  }
}

function postgres() {
  const db = "vera300_test_" + randomUUID().replaceAll("-", "");
  const options = ["-h", "127.0.0.1", "-p", "5432", "-U", "root"];
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("PG")),
  );
  checked("createdb", [...options, db], env);
  try {
    checked(
      process.execPath,
      [
        vitest,
        "run",
        "--maxWorkers=1",
        "packages/catalog/src/source-attribution.postgres.integration.test.ts",
      ],
      {
        ...env,
        VERA300_TEST_PG_URL: "postgres://root@127.0.0.1:5432/" + db,
        VERA300_TEST_PG_ALLOW_SCHEMA_CREATE: "1",
      },
    );
  } finally {
    checked("dropdb", [...options, db], env);
  }
}

function fidelity() {
  const scratch = mkdtempSync(join(tmpdir(), "vera300-fonts-"));
  try {
    const config = join(scratch, "fonts.conf");
    writeFileSync(
      config,
      '<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd"><fontconfig><include>/etc/fonts/fonts.conf</include><dir>' +
        join(root, "design/fidelity/fonts") +
        "</dir></fontconfig>",
    );
    const env = { ...process.env, FONTCONFIG_FILE: config };
    checked("fc-cache", ["-f", join(root, "design/fidelity/fonts")], env);
    checked("npm", ["run", "build:web"], env);
    checked(
      "npm",
      [
        "run",
        "fidelity:gate",
        "--",
        "--region",
        "research.sources.row,research.sources.list",
        "--viewport",
        "1280x800,1024x768",
      ],
      env,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

clean();
switch (process.argv[2]) {
  case "pg":
    postgres();
    break;
  case "mutations":
    mutations();
    break;
  case "fidelity":
    fidelity();
    break;
  default:
    throw new Error("Expected pg, mutations, or fidelity");
}
clean();
