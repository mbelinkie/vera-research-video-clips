// #538 delivery check: a pending region may legitimately differ, but it must
// actually be measured. Preserve the standard comparator and design self-check.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { VIEWPORTS } from "./visual-fidelity.mjs";

// Historical #516 structure difference counts (each viewport).
const historical = {
  owner: 1783,
  "producer-view": 1666,
  "editor-view": 751,
  "researcher-view": 536,
  viewer: 325,
  20: 4702,
  long: 4955,
  "owner-long": 4694,
  pending: 2115,
  "invite-sent": 2264,
  "no-account-admin": 1896,
  "no-account-producer": 1777,
  "make-producer": 1953,
  remove: 2068,
  "self-demote": 1843,
  leave: 1925,
  "owner-protected": 1666,
  "hand-ownership": 1936,
  conflict: 1822,
  "first-invite": 552,
  "open-to-join": 1947,
};
const confirmations = new Set([
  "remove",
  "hand-ownership",
  "conflict",
  "open-to-join",
  "invite-sent",
  "leave",
  "self-demote",
]);
const prefix = "research.account.";
export const MEMBERS_FIDELITY_REGIONS = [
  ...Object.keys(historical).map((state) => prefix + "members-" + state),
  prefix + "onb-new-account",
  prefix + "onb-empty-name",
];

export function inspectMembersFidelity(report) {
  const failures = [];
  const rows = [];
  for (const region of MEMBERS_FIDELITY_REGIONS) {
    const member = region.startsWith(prefix + "members-");
    const state = region.slice((prefix + "members-").length);
    let exact = true;
    let locked = true;
    for (const viewport of Object.keys(VIEWPORTS)) {
      const matches = report.results.filter(
        (result) => result.region === region && result.viewport === viewport,
      );
      const result = matches[0];
      const where = region + " " + viewport;
      if (
        matches.length !== 1 ||
        result?.selfCheck?.pass !== true ||
        result.app?.measured !== true
      ) {
        failures.push(where + ": missing or failed measurement");
        exact = false;
        continue;
      }
      const app = result.app;
      exact &&= app.pass === true;
      locked &&= result.status === "locked";
      const scroll = app.membersScroll;
      if (
        member &&
        confirmations.has(state) &&
        (!Number.isFinite(scroll?.app) ||
          scroll.app < 0 ||
          scroll.design?.length !== 3 ||
          !scroll.design.every((top) => top === scroll.app))
      )
        failures.push(where + ": confirmation scroll not evidenced");
      if (!Number.isInteger(app.structure?.differenceCount))
        failures.push(where + ": missing structure metrics");
      rows.push({
        region,
        viewport,
        status: result.status,
        match: app.pass,
        structure: app.structure?.differenceCount,
        historical: member ? historical[state] : undefined,
        pixels: app.pixels,
        scroll,
      });
    }
    // No automatic lock or tolerance. A newly exact member state returns to
    // repair so the region map and explicit locked roster can be updated
    // against actual evidence; onboarding remains outside the lock scope.
    if (member && exact && !locked)
      failures.push(region + ": exact at both viewports; review and lock");
  }
  return { failures, rows };
}

async function main() {
  const { runGate } = await import("./visual-fidelity-capture.mjs");
  const evidencePath = path.resolve("out/fidelity-538");
  const exitCode = await runGate({
    evidencePath,
    onlyRegions: MEMBERS_FIDELITY_REGIONS,
  });
  const report = JSON.parse(
    await readFile(path.join(evidencePath, "report.json"), "utf8"),
  );
  const { rows, failures } = inspectMembersFidelity(report);
  for (const row of rows) console.log("538 METRIC " + JSON.stringify(row));
  for (const failure of failures) console.error(failure);
  process.exitCode = exitCode || (failures.length ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
