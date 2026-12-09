// Keep detailed text evidence in the managed focused-check log before disposal.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const result = spawnSync(
  "npm",
  [
    "run",
    "fidelity:gate",
    "--",
    "--region",
    "research.add.typed,research.source.offline.status,research.source.offline.quotes,research.sources.row",
    "--viewport",
    "1280x800,1024x768",
    "--evidence",
    "out/fidelity/rs-df-16",
  ],
  { stdio: "inherit" },
);
try {
  const report = JSON.parse(
    readFileSync("out/fidelity/rs-df-16/report.json", "utf8"),
  );
  for (const region of report.results) {
    console.log(
      JSON.stringify({
        region: region.region,
        viewport: region.viewport,
        designSelfCheck: region.selfCheck,
        app: region.app?.measured
          ? {
              measured: true,
              pixels: region.app.pixels,
              structureCount: region.app.structure.differenceCount,
              firstTenDifferences: region.app.structure.differences.slice(
                0,
                10,
              ),
            }
          : region.app,
      }),
    );
  }
  if (report.results.length !== 8)
    throw Error("Missing region/viewport evidence");
} catch (error) {
  console.error("Unable to retain complete fidelity report:", error);
  process.exitCode = 1;
}
if (result.error) console.error(result.error);
if (result.status !== 0) process.exitCode = result.status || 1;
