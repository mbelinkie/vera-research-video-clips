import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { verifySourcesGeometry } from "./rs-519-sources-geometry.mjs";

const modes = ["desktop", "web"];
const sizes = [
  ["1280x800", 1280, 715, 550],
  ["1024x768", 1024, 685, 518],
];
const script = fileURLToPath(
  new URL("./rs-519-sources-geometry.mjs", import.meta.url),
);

function goodReport() {
  return {
    schemaVersion: 1,
    pass: true,
    failures: [],
    results: modes.flatMap((mode) =>
      sizes.map(([viewport, width, designHeight, appHeight]) => ({
        region: `research.sources.list.${mode}`,
        viewport,
        status: "pending",
        selfCheck: { pass: true },
        app: {
          measured: true,
          pass: false,
          pixels: {
            geometryMatch: false,
            source: { width, height: designHeight },
            candidate: { width, height: appHeight },
            pixelIdentical: false,
          },
        },
      })),
    ),
  };
}

const row = (report, mode, viewport) =>
  report.results.find(
    (r) =>
      r.region === `research.sources.list.${mode}` && r.viewport === viewport,
  );

function cli(report, explicit = false) {
  const cwd = mkdtempSync(path.join(tmpdir(), "rs519-geometry-"));
  try {
    const reportPath = explicit
      ? path.join(cwd, "alternate.json")
      : path.join(cwd, "out/fidelity/rs519-final/report.json");
    mkdirSync(path.dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, JSON.stringify(report));
    return spawnSync(
      process.execPath,
      [script, ...(explicit ? [reportPath] : [])],
      { cwd, encoding: "utf8" },
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("CLI accepts the good four-pair report", () => {
  const result = cli(goodReport());
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim().split("\n").length, 4);
});

for (const mode of modes) {
  for (const [viewport] of sizes) {
    test(`CLI rejects collapsed ${mode} ${viewport}`, () => {
      const report = goodReport();
      row(report, mode, viewport).app.pixels.candidate.height = 20;
      const result = cli(report);
      assert.ifError(result.error);
      assert.equal(result.status, 1, `collapse was accepted: ${result.stdout}`);
      assert.match(
        result.stderr,
        new RegExp(`Sources must fill.*${mode} ${viewport}.*got 20px`),
      );
    });
  }
}

const verify = (report) => verifySourcesGeometry(report, () => {});

test("direct verifier preserves four JSON log lines and allows pending app comparisons", () => {
  const report = goodReport();
  const logs = [];
  verifySourcesGeometry(report, (line) => logs.push(JSON.parse(line)));
  assert.deepEqual(
    logs,
    report.results.map(({ region, viewport, app }) => ({
      region,
      viewport,
      source: app.pixels.source,
      candidate: app.pixels.candidate,
    })),
  );
  report.results.push({ region: "unrelated", viewport: "1280x800" });
  assert.doesNotThrow(() => verify(report));
});

test("CLI accepts explicit report path and import is side-effect-free without a report", () => {
  const result = cli(goodReport(), true);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim().split("\n").length, 4);
  const cwd = mkdtempSync(path.join(tmpdir(), "rs519-import-"));
  try {
    const imported = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `await import(${JSON.stringify(new URL("./rs-519-sources-geometry.mjs", import.meta.url).href)})`,
      ],
      { cwd, encoding: "utf8" },
    );
    assert.ifError(imported.error);
    assert.equal(imported.status, 0, imported.stderr);
    assert.equal(imported.stdout, "");
    assert.equal(imported.stderr, "");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

for (const mode of modes) {
  for (const [viewport, width, designHeight, appHeight] of sizes) {
    for (const geometryMatch of [false, true]) {
      const label = `research.sources.list.${mode} ${viewport}`;
      const name = `${label} geometryMatch=${geometryMatch}`;
      const viewportHeight = Number(viewport.split("x")[1]);
      const min = viewportHeight - 320 - 2;
      const max = viewportHeight - 96 + 2;
      const heightError = new RegExp(
        `Sources must fill.*${label}: expected ${min}–${max}px`,
      );
      function fixture() {
        const report = goodReport();
        const target = row(report, mode, viewport);
        if (geometryMatch) {
          target.app.pixels = {
            geometryMatch: true,
            width,
            height: appHeight,
            pixelIdentical: false,
          };
        }
        return {
          report,
          target,
          dimensions: geometryMatch
            ? target.app.pixels
            : target.app.pixels.candidate,
        };
      }
      test(`${name}: accepts the responsive budget and rejects collapse, overfill, old two-row height and retired design height`, () => {
        for (const height of [
          appHeight,
          min,
          max,
          min - 1,
          max + 1,
          20,
          designHeight,
          viewportHeight - 360,
        ]) {
          const { report, dimensions } = fixture();
          dimensions.height = height;
          if (height >= min && height <= max)
            assert.doesNotThrow(() => verify(report));
          else assert.throws(() => verify(report), heightError);
        }
      });
      test(`${name}: malformed dimensions and exact width fail with pair context`, () => {
        for (const height of [
          undefined,
          null,
          0,
          -1,
          String(appHeight),
          NaN,
          Infinity,
          appHeight + 0.5,
          Number(viewport.split("x")[1]),
        ]) {
          const { report, dimensions } = fixture();
          dimensions.height = height;
          assert.throws(
            () => verify(report),
            new RegExp(`Sources must fit below the controls for ${label}`),
          );
        }
        for (const badWidth of [
          width - 16,
          String(width),
          undefined,
          null,
          Infinity,
          0,
        ]) {
          const { report, dimensions } = fixture();
          dimensions.width = badWidth;
          assert.throws(
            () => verify(report),
            new RegExp(`Wrong Sources width for ${label}`),
          );
        }
      });
    }
    test(`${mode} ${viewport}: missing, duplicate, unmeasured and failed self-check`, () => {
      const label = `research.sources.list.${mode} ${viewport}`;
      const mutations = [
        [
          (r, t) => {
            r.results = r.results.filter((x) => x !== t);
          },
          `Missing or duplicate ${label}`,
        ],
        [(r, t) => r.results.push(t), `Missing or duplicate ${label}`],
        [
          (_r, t) => {
            t.app.measured = false;
            t.app.reason = "capture unavailable";
          },
          `${label}: capture unavailable`,
        ],
        [
          (_r, t) => {
            delete t.app;
          },
          `${label}: app not measured`,
        ],
        [
          (_r, t) => {
            t.selfCheck.pass = false;
          },
          `${label}: design self-check failed`,
        ],
        [
          (_r, t) => {
            delete t.selfCheck;
          },
          `${label}: design self-check failed`,
        ],
        [
          (_r, t) => {
            delete t.app.pixels;
          },
          `${label}: missing pixel geometry`,
        ],
        [
          (_r, t) => {
            t.app.pixels.geometryMatch = "false";
          },
          `${label}: missing pixel geometry`,
        ],
        [
          (_r, t) => {
            delete t.app.pixels.candidate;
          },
          `Wrong Sources width for ${label}`,
        ],
        [
          (_r, t) => {
            delete t.app.pixels.source;
          },
          `${label}: invalid source pixel dimensions`,
        ],
      ];
      for (const [mutate, message] of mutations) {
        const report = goodReport();
        mutate(report, row(report, mode, viewport));
        assert.throws(() => verify(report), new RegExp(message));
      }
    });
  }
}

test("invalid report envelope and overall failure are rejected", () => {
  for (const report of [null, {}, { results: {} }, { results: null }]) {
    assert.throws(() => verify(report), /Missing fidelity report results/);
  }
  const report = goodReport();
  report.pass = false;
  report.failures = ["unrelated blocking failure"];
  assert.throws(() => verify(report), /unrelated blocking failure/);
});
