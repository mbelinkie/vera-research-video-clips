import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  getNamedCheck,
  namedBrowserArgs,
  namedBrowserEnv,
} from "./named-browser-checks.mjs";

export function runNamedBrowserCheck(
  id,
  { spawn = spawnSync, baseEnv = process.env, root = process.cwd() } = {},
) {
  assert.ok(
    ["source-dedup", "session-expiry", "research-293", "attribution"].includes(
      id,
    ),
    "Unsupported actual browser check: " + id,
  );
  const check = getNamedCheck(id);
  const args = namedBrowserArgs(check);
  const env = namedBrowserEnv(check, baseEnv);
  const options = { cwd: root, env, stdio: "inherit" };
  if (id === "source-dedup") {
    const report = "test-results/source-dedup.json";
    mkdirSync(join(root, "test-results"), { recursive: true });
    rmSync(join(root, report), { force: true });
    env.PLAYWRIGHT_JSON_OUTPUT_FILE = report;
    args.push("--reporter=line,json");
  }
  function run(argv, childOptions = options) {
    const result = spawn(process.execPath, argv, childOptions);
    assert.ifError(result.error);
    assert.equal(
      result.status,
      0,
      "Browser command failed: " +
        JSON.stringify(argv) +
        (result.signal ? " (" + result.signal + ")" : ""),
    );
  }
  run(args);
  if (id === "source-dedup")
    run(
      [
        "scripts/check-source-dedup-browser-report.mjs",
        "test-results/source-dedup.json",
      ],
      { ...options, env: baseEnv },
    );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  assert.equal(process.argv.length, 3, "Expected one named browser check ID");
  runNamedBrowserCheck(process.argv[2]);
}
