// Proves that the "Workspace browser tests" shards in test.yml run every
// selected test exactly once: Playwright lists the unsharded command and each
// shard of the same command, and the shards must add up to the full list.
// It only lists tests; no browser or web server starts.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { listedCases } from "./named-browser-discovery-report.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The sharded command and its shard list, read from the workflow text. */
export function workspaceShards(workflow) {
  const job = workflow
    .split(/\n(?= {2}[\w-]+:\n)/)
    .filter((text) => text.includes("- name: Workspace browser tests\n"));
  if (job.length !== 1)
    throw new Error("Expected one job with the Workspace browser tests step");
  const list = /\n {8}shard: (\[.*\])\n/.exec(job[0]);
  const command =
    /\n {8}run: npm run test:e2e -- (.+) --shard=\$\{\{ matrix\.shard \}\}\n/.exec(
      job[0],
    );
  if (!list || !command)
    throw new Error("Cannot read the browser shards from test.yml");
  return { args: command[1].split(" "), shards: JSON.parse(list[1]) };
}

/** Throws unless the shard lists together equal the full list, once each. */
export function requireExactPartition(full, shards) {
  const id = ({ project, file, title, parents }) =>
    JSON.stringify([project, file, parents, title]);
  if (full.length === 0) throw new Error("The full list is empty");
  const left = new Map();
  for (const row of full) left.set(id(row), (left.get(id(row)) ?? 0) + 1);
  const extra = [];
  shards.forEach((rows, index) => {
    if (rows.length === 0) throw new Error(`Shard ${index + 1} is empty`);
    for (const row of rows) {
      const remaining = left.get(id(row)) ?? 0;
      if (remaining === 0) extra.push(id(row));
      else left.set(id(row), remaining - 1);
    }
  });
  const missing = [...left].filter(([, count]) => count > 0);
  if (missing.length || extra.length)
    throw new Error(
      `Shards do not cover the full list exactly once; in no shard: ${missing.map(([name]) => name).join("; ") || "none"}; repeated or unexpected: ${extra.join("; ") || "none"}`,
    );
}

function list(args) {
  const directory = mkdtempSync(path.join(tmpdir(), "vera-browser-shards-"));
  const report = path.join(directory, "list.json");
  try {
    const result = spawnSync(
      process.execPath,
      [
        "node_modules/@playwright/test/cli.js",
        "test",
        ...args,
        "--list",
        "--reporter=json",
      ],
      {
        cwd: root,
        env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: report },
        stdio: ["ignore", "ignore", "inherit"],
        timeout: 60_000,
      },
    );
    if (result.status !== 0)
      throw new Error(
        `Listing failed (${result.error?.code ?? result.signal ?? result.status}): ${args.join(" ")}`,
      );
    return listedCases(JSON.parse(readFileSync(report, "utf8")));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  const { args, shards } = workspaceShards(
    readFileSync(path.join(root, ".github/workflows/test.yml"), "utf8"),
  );
  const full = list(args);
  const parts = shards.map((shard) => list([...args, `--shard=${shard}`]));
  requireExactPartition(full, parts);
  console.log(
    `Browser shards cover all ${full.length} tests exactly once: ${shards.map((shard, index) => `${shard} = ${parts[index].length}`).join(", ")}`,
  );
}
