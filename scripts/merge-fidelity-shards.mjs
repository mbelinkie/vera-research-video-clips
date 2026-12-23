#!/usr/bin/env node

// Joins the evidence of the sharded Design fidelity gate into the one folder a
// single run writes: images and metrics per viewport, the contact sheets,
// report.json and summary.md.
//
//   node scripts/merge-fidelity-shards.mjs <shards dir> [evidence dir, default out/fidelity]
//
// <shards dir> holds one folder per shard. The merge fails unless every region
// and viewport was measured exactly once and every shard passed.
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  VIEWPORTS,
  blockingFailures,
  loadFidelityInputs,
  selectPairs,
} from "./visual-fidelity.mjs";

const key = ({ region, viewport }) => `${region} at ${viewport}`;

/**
 * One report from the shard reports. `expected` is the full pair list in run
 * order; `shards` is [{ name, report }], with report null when a shard wrote none.
 */
export function mergeReports(expected, shards) {
  const failures = [];
  const byPair = new Map();
  for (const { name, report } of shards) {
    if (!report) {
      failures.push(`${name}: no readable report.json`);
      continue;
    }
    failures.push(...report.failures);
    if (!report.pass && report.failures.length === 0)
      failures.push(`${name}: failed without naming a failure`);
    for (const result of report.results) {
      const id = key(result);
      if (byPair.has(id)) failures.push(`${id}: measured more than once`);
      else byPair.set(id, result);
    }
  }
  const wanted = new Set(expected.map(key));
  for (const id of wanted)
    if (!byPair.has(id)) failures.push(`${id}: not measured by any shard`);
  for (const id of byPair.keys())
    if (!wanted.has(id)) failures.push(`${id}: not in the region map`);
  const results = expected
    .map((pair) => byPair.get(key(pair)))
    .filter((result) => result !== undefined);
  failures.push(...blockingFailures(results));

  const reports = shards.filter(({ report }) => report);
  if (reports.length === 0) return { failures: [...new Set(failures)] };
  const first = reports[0].report;
  for (const { name, report } of reports)
    for (const field of ["designRenders", "references"])
      if (JSON.stringify(report[field]) !== JSON.stringify(first[field]))
        failures.push(`${name}: ${field} differ from ${reports[0].name}`);
  for (const { name, report } of reports)
    if (report.environment.chromium !== first.environment.chromium)
      failures.push(`${name}: Chromium differs from ${reports[0].name}`);
  const blocking = [...new Set(failures)];
  return {
    ...first,
    pass: blocking.length === 0,
    failures: blocking,
    results,
    shards: reports.map(({ name, report }) => ({
      name,
      pass: report.pass,
      measured: report.results.length,
      environment: report.environment,
      font: report.font,
    })),
  };
}

export async function mergeShards(shardsPath, evidencePath) {
  const { contactSheet, summaryMarkdown } =
    await import("./visual-fidelity-capture.mjs");
  const { regions } = await loadFidelityInputs();
  const names = (
    await readdir(shardsPath, { withFileTypes: true }).catch(() => [])
  )
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  await rm(evidencePath, { recursive: true, force: true });
  await mkdir(evidencePath, { recursive: true });
  const shards = [];
  for (const name of names) {
    let report = null;
    try {
      report = JSON.parse(
        await readFile(path.join(shardsPath, name, "report.json"), "utf8"),
      );
    } catch {
      // Reported as a failure by mergeReports; its images are still kept.
    }
    shards.push({ name, report });
    for (const viewport of Object.keys(VIEWPORTS)) {
      const from = path.join(shardsPath, name, viewport);
      const entries = await readdir(from, { withFileTypes: true }).catch(
        () => [],
      );
      for (const entry of entries)
        if (entry.isDirectory())
          await cp(
            path.join(from, entry.name),
            path.join(evidencePath, viewport, entry.name),
            { recursive: true },
          );
    }
  }
  const report = mergeReports(selectPairs(regions.regions), shards);
  if (!report.results) {
    const text = `## Research design fidelity gate: FAIL\n\n${report.failures
      .slice(0, 20)
      .map((failure) => `- ${failure}`)
      .join("\n")}\n\nNo shard wrote a report.\n`;
    await writeFile(path.join(evidencePath, "summary.md"), text);
    process.stdout.write(text);
    return 1;
  }
  for (const viewport of Object.keys(VIEWPORTS)) {
    const results = report.results.filter(
      (result) => result.viewport === viewport,
    );
    if (results.length === 0) continue;
    await mkdir(path.join(evidencePath, viewport), { recursive: true });
    await writeFile(
      path.join(evidencePath, viewport, "contact-sheet.html"),
      contactSheet(viewport, results),
    );
  }
  await writeFile(
    path.join(evidencePath, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  const summary = summaryMarkdown(report);
  await writeFile(path.join(evidencePath, "summary.md"), summary);
  process.stdout.write(summary);
  return report.pass ? 0 : 1;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  const [shardsPath, evidencePath = "out/fidelity"] = process.argv.slice(2);
  if (!shardsPath) {
    process.stderr.write(
      "usage: merge-fidelity-shards.mjs <shards dir> [evidence dir]\n",
    );
    process.exitCode = 1;
  } else
    process.exitCode = await mergeShards(
      path.resolve(shardsPath),
      path.resolve(evidencePath),
    );
}
