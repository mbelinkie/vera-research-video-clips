// The C14-0 check-in sheet (RS-DF-02, #250): every Research design state
// with its governing design, the RS-DF tickets it shows, and design, app and
// difference at both sizes, from a gate run's evidence folder.
//
//   node scripts/state-book-sheet.mjs [evidence dir, default out/fidelity]
//
// Writes <evidence>/c14-0.html next to the gate's report.json and images.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { FIDELITY_DIRECTORY, REPOSITORY_ROOT } from "./visual-fidelity.mjs";

const VIEWPORT_ORDER = ["1280x800", "1024x768"];

export function htmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** One cell per viewport: the design, then the app and its difference, or why there is none. */
function viewportCell(result, viewport) {
  if (!result)
    return `<td class="missing">Not captured at ${htmlEscape(viewport)}</td>`;
  const folder = `${viewport}/${encodeURIComponent(result.region)}`;
  const self = result.selfCheck;
  const app = result.app;
  const images = [
    `<figure><figcaption>Design</figcaption><img loading="lazy" src="${folder}/design.png" alt="Design"></figure>`,
  ];
  if (app?.measured)
    images.push(
      `<figure><figcaption>App</figcaption><img loading="lazy" src="${folder}/app.png" alt="App"></figure>`,
      `<figure><figcaption>Difference</figcaption><img loading="lazy" src="${folder}/app-diff.png" alt="Difference"></figure>`,
    );
  const appLine = app?.measured
    ? `<b>${htmlEscape(app.summary)}</b>`
    : `<span class="muted">${htmlEscape(app?.reason ?? "Not in the app yet")}</span>`;
  return `<td><div class="figs">${images.join("")}</div><p>Design vs itself: <b class="${self?.pass ? "ok" : "bad"}">${htmlEscape(self?.summary ?? "not rendered")}</b></p><p>Design vs app: ${appLine}</p></td>`;
}

/** The scoreboard figure for one state: the app's changed pixels, or "not in app". */
function score(results) {
  const measured = results.filter((result) => result?.app?.measured);
  if (!measured.length) return "not in app yet";
  return measured
    .map(
      (result) =>
        `${result.viewport}: ${result.app.pixels?.changedPercent?.toFixed?.(2) ?? "?"}%`,
    )
    .join(", ");
}

export function stateSheetHtml(book, report) {
  const byRegion = new Map(
    report.results.map((result) => [result.region, result]),
  );
  const rows = book.states.map((state) => {
    const results = VIEWPORT_ORDER.map((viewport) =>
      state.viewports.includes(viewport)
        ? byRegion.get(`state.${state.id}.${viewport}`)
        : undefined,
    );
    const stable = results.every((result) => !result || result.selfCheck?.pass);
    return {
      state,
      results,
      stable,
      html: `<tr id="${htmlEscape(state.id)}"><th scope="row"><b>${htmlEscape(state.name)}</b><br><code>${htmlEscape(state.id)}</code><br><span class="muted">${htmlEscape(state.screen)}</span><br>Governing: <b>${htmlEscape(state.governing)}</b><br>Tickets: ${state.region.map(htmlEscape).join(", ")}</th>${VIEWPORT_ORDER.map((viewport, index) => viewportCell(results[index], viewport)).join("")}</tr>`,
    };
  });
  const board = rows
    .map(
      ({ state, results, stable }) =>
        `<tr><td><a href="#${htmlEscape(state.id)}">${htmlEscape(state.name)}</a></td><td>${htmlEscape(state.governing)}</td><td>${state.region.map(htmlEscape).join(", ")}</td><td class="${stable ? "ok" : "bad"}">${stable ? "0 px" : "not stable"}</td><td>${htmlEscape(score(results))}</td></tr>`,
    )
    .join("\n");
  const unstable = rows.filter((row) => !row.stable).length;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>C14-0: Research state book and drift scoreboard</title><style>
body{margin:24px;background:#11151b;color:#eef1f5;font:14px/1.45 Inter,system-ui,sans-serif}
h1{font-size:22px;margin:0 0 6px}h2{font-size:17px;margin:28px 0 8px}
.muted{color:#9aa3b0}.ok{color:#7fd69a}.bad{color:#ff8a8a}
table{border-collapse:collapse;width:100%}th,td{border-top:1px solid #2b313b;padding:8px;vertical-align:top;text-align:left}
.board td,.board th{padding:4px 8px}.states th{width:220px;font-weight:400}
.figs{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}
figure{margin:0}figcaption{font-size:12px;color:#9aa3b0}img{width:100%;border:1px solid #2b313b;background:#000}
p{margin:4px 0}code{font-size:12px;color:#c9d1dc}a{color:#e0c58e}
</style></head><body>
<h1>C14-0: Research state book and drift scoreboard</h1>
<p>RS-DF-02 (#250). Every Research design state, reached with the design's own controls, rendered three times at each size (every repeat must equal the first, 0 px), and compared with the running app where the app has that state. ${book.states.length} states, ${unstable ? `<b class="bad">${unstable} not stable</b>` : `<b class="ok">all stable</b>`}.</p>
<p class="muted">The top bar is governed by shell r1 for Research and authoring (Producer, 2026-12-07), not by r14 or r5. shell r1 is not locked yet, so the top bar in these design images is r14's. Run: ${htmlEscape(report.environment?.chromium ?? "")} ${htmlEscape(report.command ?? "")}</p>
<h2>Scoreboard</h2>
<table class="board"><thead><tr><th>State</th><th>Governing design</th><th>Tickets</th><th>Design vs itself</th><th>App difference</th></tr></thead><tbody>
${board}
</tbody></table>
<h2>Every state</h2>
<table class="states"><thead><tr><th>State</th><th>1280 × 800</th><th>1024 × 768</th></tr></thead><tbody>
${rows.map((row) => row.html).join("\n")}
</tbody></table>
</body></html>
`;
}

async function main() {
  const evidence = path.resolve(process.argv[2] ?? "out/fidelity");
  const book = JSON.parse(
    await readFile(
      path.join(REPOSITORY_ROOT, FIDELITY_DIRECTORY, "states.json"),
      "utf8",
    ),
  );
  const report = JSON.parse(
    await readFile(path.join(evidence, "report.json"), "utf8"),
  );
  const file = path.join(evidence, "c14-0.html");
  await writeFile(file, stateSheetHtml(book, report));
  process.stdout.write(`${file}\n`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
