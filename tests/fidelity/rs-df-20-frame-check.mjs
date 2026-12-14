// Ticket-specific evidence and sensitivity check. Require measured exact
// corners and only the already approved content-text difference, independent
// of the masked comparison in the shared gate.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  compareRgba,
  maskRectangles,
  exceptionsFor,
} from "../../scripts/visual-fidelity.mjs";

const { PNG } = createRequire(import.meta.url)(
  "playwright-core/lib/utilsBundle",
);
const whole = "research.sources.hide-status";
const content = whole + ".content";
const viewports = ["1280x800", "1024x768"];
const regions = [
  whole,
  content,
  "research.sources.hidden-row",
  "research.sources.row",
];
const evidence = "out/fidelity/rs-df-20-final-measured";
const mutantEvidence = "out/fidelity/rs-df-20-frame-mutant";
const exceptions = JSON.parse(
  readFileSync("design/fidelity/exceptions.json", "utf8"),
);

function run(command, ...args) {
  console.log(JSON.stringify({ command, args }));
  const result = spawnSync(command, args, { stdio: "inherit" });
  assert.equal(result.status, 0, result.error?.message ?? `${command} failed`);
}

function capture(directory, ids, mutation = false) {
  const args = [
    "run",
    "fidelity:gate",
    "--",
    "--region",
    ids.join(","),
    "--viewport",
    viewports.join(","),
    "--evidence",
    directory,
  ];
  if (!mutation) return run("npm", ...args);
  console.log(JSON.stringify({ command: "npm", args, expectedExit: 1 }));
  const result = spawnSync("npm", args, { stdio: "inherit" });
  assert.equal(result.status, 1, "locked corner mutation must fail the gate");
  const report = JSON.parse(
    readFileSync(path.join(directory, "report.json"), "utf8"),
  );
  assert.equal(report.pass, false);
  assert.deepEqual(
    report.failures,
    viewports.map(
      (viewport) =>
        `${whole} at ${viewport}: locked region no longer matches its design`,
    ),
  );
}

function png(directory, viewport, region, side) {
  const bytes = readFileSync(
    path.join(directory, viewport, region, side + ".png"),
  );
  console.log(
    JSON.stringify({
      directory,
      viewport,
      region,
      side,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    }),
  );
  return PNG.sync.read(bytes);
}

// Locate the actual approved text pixels in each whole-note capture. Independent
// screenshot clips can rasterize the Undo button edge slightly differently;
// using the entire content box to align them would reject otherwise exact
// placement. This matches the text bytes exactly, refuses ambiguity, and
// does not relax the subsequent comparison of ANY pixel outside that text.
function locate(outer, inner, rect) {
  assert.ok(rect.x >= 0 && rect.y >= 0);
  assert.ok(rect.x + rect.width <= inner.width);
  assert.ok(rect.y + rect.height <= inner.height);
  const matches = [];
  for (let y = 0; y <= outer.height - inner.height; y++) {
    for (let x = 0; x <= outer.width - inner.width; x++) {
      let match = true;
      for (let row = 0; row < rect.height; row++) {
        const start = ((y + rect.y + row) * outer.width + x + rect.x) * 4;
        const innerStart = ((rect.y + row) * inner.width + rect.x) * 4;
        if (
          !outer.data
            .subarray(start, start + rect.width * 4)
            .equals(
              inner.data.subarray(innerStart, innerStart + rect.width * 4),
            )
        ) {
          match = false;
          break;
        }
      }
      if (match) matches.push({ x, y });
    }
  }
  assert.equal(
    matches.length,
    1,
    "approved text must have one exact placement inside the whole note",
  );
  return matches[0];
}

function metrics(directory, viewport, region) {
  const result = JSON.parse(
    readFileSync(
      path.join(directory, viewport, region, "metrics.json"),
      "utf8",
    ),
  );
  assert.equal(result.region, region);
  assert.equal(result.viewport, viewport);
  assert.equal(result.selfCheck.pass, true);
  assert.equal(result.app.measured, true, result.app.reason);
  assert.equal(
    result.app.structure.differenceCount,
    0,
    JSON.stringify(result.app.structure.differences),
  );
  console.log(
    JSON.stringify({
      directory,
      viewport,
      region,
      pixels: result.app.pixels,
      structureDifferenceCount: result.app.structure.differenceCount,
      exceptionsApplied: result.app.exceptionsApplied,
    }),
  );
  return result;
}

function bottom(image) {
  const height = 10;
  assert.ok(image.height > height);
  return {
    width: image.width,
    height,
    data: image.data.subarray((image.height - height) * image.width * 4),
  };
}

function verify(directory, mutation = false) {
  for (const viewport of viewports) {
    const result = metrics(directory, viewport, whole);
    const design = png(directory, viewport, whole, "design");
    const app = png(directory, viewport, whole, "app");
    const raw = compareRgba(design, app);
    const corners = compareRgba(bottom(design), bottom(app));
    console.log(
      JSON.stringify({ directory, viewport, raw, bottomTenRows: corners }),
    );
    assert.equal(raw.geometryMatch, true);
    assert.equal(result.status, "locked");
    if (mutation) {
      assert.equal(result.app.pass, false);
      assert.equal(corners.geometryMatch, true);
      assert.ok(
        corners.changedPixels > 0,
        "removing clipping must produce actual bottom pixel differences",
      );
      continue;
    }
    assert.equal(result.app.pass, true);
    assert.equal(
      corners.pixelIdentical,
      true,
      "bottom corners and rows must be exact",
    );
    for (const region of regions.slice(1)) {
      const locked = metrics(directory, viewport, region);
      assert.equal(locked.status, "locked");
      assert.equal(locked.app.pass, true);
    }
    if (raw.pixelIdentical) continue;
    const allowed = exceptionsFor(exceptions, content, viewport);
    assert.deepEqual(allowed.ids, ["hide-status-subpixel-text"]);
    assert.deepEqual(allowed.rectangles, [
      { x: 1, y: 6, width: 473, height: 14 },
    ]);
    const designOffset = locate(
      design,
      png(directory, viewport, content, "design"),
      allowed.rectangles[0],
    );
    const appOffset = locate(
      app,
      png(directory, viewport, content, "app"),
      allowed.rectangles[0],
    );
    assert.deepEqual(designOffset, appOffset, "content placement must agree");
    const translated = allowed.rectangles.map((rect) => ({
      ...rect,
      x: rect.x + designOffset.x,
      y: rect.y + designOffset.y,
    }));
    const wholeAllowed = exceptionsFor(exceptions, whole, viewport);
    assert.deepEqual(wholeAllowed.ids, allowed.ids);
    assert.deepEqual(wholeAllowed.rectangles, translated);
    const unapproved = compareRgba(
      maskRectangles(design, translated),
      maskRectangles(app, translated),
    );
    console.log(
      JSON.stringify({
        directory,
        viewport,
        translatedApprovedTextOnly: translated,
        unapproved,
        gateWholeStatus: result.status,
      }),
    );
    assert.equal(
      unapproved.pixelIdentical,
      true,
      "only the approved text rows may differ",
    );
  }
}

// Only a disposable, clean Linux checkout may have its source temporarily
// mutated. The retained pipeline worktree is never a mutation target.
assert.equal(process.platform, "linux");
assert.ok(
  realpathSync(process.cwd()).startsWith("/tmp/"),
  "use disposable Linux checkout",
);
const status = spawnSync("git", ["status", "--porcelain"], {
  encoding: "utf8",
});
assert.equal(status.status, 0);
assert.equal(status.stdout, "", "require clean exact candidate checkout");
run("npm", "run", "build:web");
capture(evidence, regions);
verify(evidence);

const css = "apps/web/src/styles.css";
const original = readFileSync(css);
const source = original.toString("utf8");
const frame = `/* r14 exposes its light backing outside the rounded Sources frame.
   Its frame starts at the page margin and has a full-width content box
   plus two 1px borders. Keep that content width, not an inset frame. */
.research-sources-view:has(> :first-child > :last-child > [role="status"]) {
  background: #fff;
  margin-inline-end: -2px;
}

.research-sources-view > :first-child:has(> :last-child > [role="status"]) {
  margin: -1px 0;
  border: 1px solid #262b33;
  border-radius: 0 0 10px 10px;
  background: #0f1116;
  overflow: hidden;
}`;
assert.equal(source.split(frame).length, 2, "expected unique scoped frame");
try {
  writeFileSync(css, source.replace(frame, ""));
  run("npm", "run", "build:web");
  capture(mutantEvidence, [whole], true);
  verify(mutantEvidence, true);
} finally {
  writeFileSync(css, original);
  assert.deepEqual(readFileSync(css), original);
  run("git", "diff", "--exit-code");
  run("npm", "run", "build:web");
}
// Re-measure restored bytes, rather than treating the mutant or a stale build
// as acceptance. The locked region must pass again on restored bytes.
capture(evidence + "-restored", regions);
verify(evidence + "-restored");
