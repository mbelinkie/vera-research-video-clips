import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import {
  namedChecks,
  namedBrowserArgs,
  namedBrowserEnv,
} from "./named-browser-checks.mjs";
import {
  listedCases,
  requireNamedCases,
} from "./named-browser-discovery-report.mjs";

export const discoveryTimeoutMs = 30_000;

export function checkNamedBrowserDiscovery({
  checks = namedChecks,
  spawn = spawnSync,
  baseEnv = process.env,
  log = console.log,
} = {}) {
  for (const check of checks) {
    const start = performance.now();
    const dir = mkdtempSync(join(tmpdir(), "vera-named-discovery-"));
    const report = join(dir, "list.json");
    const args = [...namedBrowserArgs(check), "--list", "--reporter=json"];
    const env = {
      ...namedBrowserEnv(check, baseEnv),
      PLAYWRIGHT_JSON_OUTPUT_FILE: report,
    };
    // Discovery is always synthetic, even when invoked from a native test shell.
    delete env.VERA274_NATIVE;
    delete env.VERA48_TEST_PG_URL;
    log(
      check.id +
        ": expected " +
        check.expected.length +
        "; filter: " +
        (check.grep ?? "config grep") +
        "; COMMAND: " +
        process.execPath +
        " " +
        JSON.stringify(args),
    );
    try {
      const result = spawn(process.execPath, args, {
        env,
        stdio: "ignore",
        timeout: discoveryTimeoutMs,
        killSignal: "SIGKILL",
      });
      const problems = [];
      if (result.error)
        problems.push("child error: " + (result.error.code ?? "spawn failed"));
      if (result.signal) problems.push("child signal: " + result.signal);
      if (result.status !== 0) problems.push("child exit: " + result.status);
      let rows;
      try {
        let parsed;
        try {
          parsed = JSON.parse(readFileSync(report, "utf8"));
        } catch (error) {
          throw new Error(
            error.code === "ENOENT"
              ? "missing list report"
              : "unreadable or invalid JSON list report",
          );
        }
        rows = listedCases(parsed);
        requireNamedCases(check, rows);
      } catch (error) {
        problems.push(error.message);
      }
      if (problems.length) {
        // Even if Playwright failed before reporting, identify what was required.
        if (!rows)
          problems.push(
            "required identities (discovery unavailable): " +
              check.expected
                .map(({ project, file, describe, title }) =>
                  [project, file, describe, title].filter(Boolean).join(" / "),
                )
                .join("; "),
          );
        throw new Error(problems.join("; "));
      }
      log(check.id + ": discovered " + rows.length + " expected cases");
    } catch (error) {
      throw new Error(check.id + ": " + error.message);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      log(
        check.id + ": elapsed " + Math.round(performance.now() - start) + " ms",
      );
    }
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    if (process.argv.length !== 2) throw new Error("Unexpected arguments");
    checkNamedBrowserDiscovery();
  } catch (error) {
    console.error("Named browser discovery failed:", error.message);
    process.exitCode = 1;
  }
}
