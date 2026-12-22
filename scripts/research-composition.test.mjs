import assert from "node:assert/strict";
import { test } from "node:test";
import {
  captureIdentity,
  captureWorkflowIdentity,
  coverageFailures,
  geometryFailures,
  loadCoverage,
  profiles,
  reviewFailures,
  validateCoverage,
} from "./research-composition.mjs";

const manifest = loadCoverage();
const area = (id) => manifest.areas.find((a) => a.id === id);
const sample = (id, profile) => {
  const { width, height } = profiles[profile];
  return {
    box: {
      x: 0,
      y: id === "header" ? 0 : id === "navigation" ? 45 : 150,
      width,
      height: id === "sources" ? height - 150 : 40,
    },
    headerBottom: 40,
    clientWidth: width,
    scrollWidth: width,
    controls: [],
  };
};
function reportRecords() {
  return manifest.areas.flatMap((area) =>
    area.profiles.map((profile) => ({
      area: area.id,
      profile,
      image: `${area.id}-${profile}.png`,
      sample: sample(area.id, profile),
    })),
  );
}

test("coverage has all required areas and profiles; removal is refused", () => {
  assert.doesNotThrow(() => validateCoverage(manifest, manifest));
  const missing = structuredClone(manifest);
  missing.areas.pop();
  assert.throws(() => validateCoverage(missing, manifest), /missing coverage/);
  const narrower = structuredClone(manifest);
  narrower.areas[0].profiles.pop();
  assert.throws(() => validateCoverage(narrower, manifest), /missing profile/);
});
test("pending area cannot silently promote or change authority", () => {
  const promoted = structuredClone(manifest);
  promoted.areas.find((a) => a.id === "sources-toolbar").status = "enforced";
  assert.throws(() => validateCoverage(promoted, manifest), /status changed/);
  const replaced = structuredClone(manifest);
  replaced.areas[0].authority = "research-r14";
  assert.throws(
    () => validateCoverage(replaced, manifest),
    /changed authority/,
  );
});
test("required composition gate detects oversized header and navigation overlap", () => {
  const records = reportRecords();
  assert.deepEqual(coverageFailures(manifest, records), []);
  const header = records.find(
    (r) => r.area === "header" && r.profile === "1280x800",
  );
  header.sample.box.width += 320;
  assert.match(
    coverageFailures(manifest, records).join(" "),
    /header.*escapes viewport/,
  );
  header.sample.box.width -= 320;
  const nav = records.find(
    (r) => r.area === "navigation" && r.profile === "1024x768",
  );
  nav.sample.box.y = 0;
  assert.match(
    coverageFailures(manifest, records).join(" "),
    /navigation overlaps header/,
  );
});
test("missing or duplicate mandatory evidence fails; pending failures do not become passes", () => {
  const records = reportRecords();
  const one = records.pop();
  assert.match(
    coverageFailures(manifest, records).join(" "),
    /missing or duplicate/,
  );
  records.push(one);
  records.push(one);
  assert.match(
    coverageFailures(manifest, records).join(" "),
    /missing or duplicate/,
  );
  records.pop();
  records.find((r) => r.area === "header").error = "missing host";
  assert.match(coverageFailures(manifest, records).join(" "), /capture failed/);
});
test("Sources toolbar diagnostic detects oversized and clipped controls independently of list fill", () => {
  const s = sample("sources-toolbar", "1280x800");
  s.box.height = 230;
  s.controls = [
    { x: 0, y: 150, width: 1300, height: 30 },
    { x: 10, y: 180, width: 200, height: 30 },
  ];
  const findings = geometryFailures(area("sources-toolbar"), "1280x800", s);
  assert.ok(findings.includes("Sources controls exceed 88px"));
  assert.ok(findings.includes("Sources control clipped by toolbar"));
});

test("finish-lane receipt requires exact SHA, images, every control and workflow", () => {
  const sha = "a".repeat(40);
  const records = reportRecords()
    .filter((r) => r.area === "header")
    .map((r) => ({
      ...r,
      imageSha256: "b".repeat(64),
      renderer: "hosted Web",
      role: "researcher",
      inventory: [{ name: "VERA home" }],
      geometry: "PASS",
      findings: [],
    }));
  const report = {
    schemaVersion: 2,
    sha,
    headSha: sha,
    baseSha: null,
    records,
  };
  const verified = {
    action: "Open and return",
    expected: "Return to Sources",
    observed: "Returned",
    evidence: "artifact/trace",
    status: "PASS",
  };
  const receipt = {
    sha,
    checkoutSha: sha,
    reviewer: "independent",
    imageCapable: true,
    artifact: "run/artifact",
    cases: records.map((r) => ({
      area: r.area,
      profile: r.profile,
      image: r.image,
      imageSha256: r.imageSha256,
      role: r.role,
      renderer: r.renderer,
      visual: "PASS",
      observedLayout: "No clipping",
      evidence: "artifact/png",
      controls: [{ index: 0, name: "VERA home", ...verified }],
      workflow: verified,
    })),
  };
  assert.deepEqual(
    reviewFailures(manifest, report, ["header"], receipt, sha),
    [],
  );
  assert.match(
    reviewFailures(manifest, report, ["header"], receipt, "c".repeat(40)).join(
      " ",
    ),
    /exact checkout SHA/,
  );
  const checkoutSha = "d".repeat(40);
  const baseSha = "e".repeat(40);
  const mergeReport = { ...report, sha: checkoutSha, baseSha };
  const mergeReceipt = { ...receipt, checkoutSha };
  const trusted = { checkoutSha, baseSha };
  assert.deepEqual(
    reviewFailures(
      manifest,
      mergeReport,
      ["header"],
      mergeReceipt,
      sha,
      trusted,
    ),
    [],
  );
  for (const [candidateReport, candidateReceipt, linkage] of [
    [mergeReport, mergeReceipt, undefined],
    [{ ...mergeReport, schemaVersion: 1 }, mergeReceipt, trusted],
    [{ ...mergeReport, headSha: checkoutSha }, mergeReceipt, trusted],
    [{ ...mergeReport, baseSha: sha }, mergeReceipt, trusted],
    [{ ...mergeReport, sha }, mergeReceipt, trusted],
    [mergeReport, { ...mergeReceipt, checkoutSha: sha }, trusted],
    [mergeReport, { ...mergeReceipt, sha: checkoutSha }, trusted],
    [mergeReport, mergeReceipt, { ...trusted, checkoutSha: sha }],
    [mergeReport, mergeReceipt, { ...trusted, baseSha: sha }],
    [mergeReport, mergeReceipt, { checkoutSha }],
  ]) {
    assert.match(
      reviewFailures(
        manifest,
        candidateReport,
        ["header"],
        candidateReceipt,
        sha,
        linkage,
      ).join(" "),
      /exact checkout SHA/,
    );
  }
  const missing = structuredClone(receipt);
  missing.cases[0].controls = [];
  assert.match(
    reviewFailures(manifest, report, ["header"], missing, sha).join(" "),
    /control 0/,
  );
  const failedControl = structuredClone(receipt);
  failedControl.cases[0].controls[0].status = "FAIL";
  assert.match(
    reviewFailures(manifest, report, ["header"], failedControl, sha).join(" "),
    /control 0/,
  );
  const waived = structuredClone(receipt);
  waived.imageCapable = false;
  assert.match(
    reviewFailures(manifest, report, ["header"], waived, sha).join(" "),
    /image-capable/,
  );
  const uninspected = structuredClone(receipt);
  uninspected.cases[0].visual = "DEFERRED";
  assert.match(
    reviewFailures(manifest, report, ["header"], uninspected, sha).join(" "),
    /visual inspection/,
  );
  const unexercised = structuredClone(receipt);
  delete unexercised.cases[0].workflow;
  assert.match(
    reviewFailures(manifest, report, ["header"], unexercised, sha).join(" "),
    /workflow \/ persistence/,
  );
  const stale = structuredClone(receipt);
  stale.cases[0].imageSha256 = "c".repeat(64);
  assert.match(
    reviewFailures(manifest, report, ["header"], stale, sha).join(" "),
    /visual inspection/,
  );
});

// Incomplete machine evidence cannot be converted into a passing receipt.
test("receipt rejects missing role, invalid image digest and omitted geometry", () => {
  const sha = "a".repeat(40);
  const area = manifest.areas[0];
  const verified = {
    action: "Open",
    expected: "Open",
    observed: "Open",
    evidence: "trace",
    status: "PASS",
  };
  const records = area.profiles.map((profile) => ({
    area: area.id,
    profile,
    image: "image.png",
    imageSha256: "b".repeat(64),
    sample: sample(area.id, profile),
    inventory: [{ name: "Home" }],
    renderer: "hosted Web",
    role: "Owner",
    geometry: "PASS",
    findings: [],
  }));
  const report = {
    schemaVersion: 2,
    sha,
    headSha: sha,
    baseSha: null,
    records,
  };
  const receipt = {
    sha,
    checkoutSha: sha,
    reviewer: "independent",
    imageCapable: true,
    artifact: "artifact",
    cases: records.map((r) => ({
      ...r,
      visual: "PASS",
      observedLayout: "No clipping",
      evidence: "image",
      controls: [{ index: 0, name: "Home", ...verified }],
      workflow: verified,
    })),
  };
  assert.deepEqual(
    reviewFailures(manifest, report, [area.id], receipt, sha),
    [],
  );
  for (const field of ["role", "imageSha256", "findings", "geometry"]) {
    const badReport = structuredClone(report);
    const badReceipt = structuredClone(receipt);
    delete badReport.records[0][field];
    delete badReceipt.cases[0][field];
    assert.ok(
      reviewFailures(manifest, badReport, [area.id], badReceipt, sha).length,
      field,
    );
  }
});

test("PR capture binds the merge checkout to both actual event parents", () => {
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const checkout = "c".repeat(40);
  assert.deepEqual(captureIdentity(checkout, [base, head], head, base), {
    sha: checkout,
    headSha: head,
    baseSha: base,
  });
  assert.deepEqual(captureIdentity(head, [base], "", ""), {
    sha: head,
    headSha: head,
    baseSha: null,
  });
  for (const [parents, eventHead, eventBase] of [
    [[head, base], head, base],
    [[base, head], head, "d".repeat(40)],
    [[base, head], "d".repeat(40), base],
    [[base, head], checkout, base],
    [[base, head], head, checkout],
    [[base], head, base],
    [[base, head, checkout], head, base],
    [[base, head], head, ""],
  ]) {
    assert.throws(
      () => captureIdentity(checkout, parents, eventHead, eventBase),
      /PR merge checkout/,
    );
  }
});

test("PR capture uses the pinned workflow merge even when the event base is stale", () => {
  const head = "2c648bfa1f8ca8f9937fd84570898b0e2141fdb7";
  const actualBase = "33e896fd2cb8a8f6fe3b7e434b145c74d39b4dcc";
  const staleBase = "9153d5e86f44337b2eac2ea77a89bdfe377f8ce9";
  const checkout = "17ea7bc043adbeb2355501f5bdb1642b6ea65660";
  assert.throws(() =>
    captureIdentity(checkout, [actualBase, head], head, staleBase),
  );
  assert.deepEqual(
    captureWorkflowIdentity(checkout, [actualBase, head], head, checkout),
    { sha: checkout, headSha: head, baseSha: actualBase },
  );
  for (const [parents, eventHead, workflowSha] of [
    [[actualBase, head], head, staleBase],
    [[actualBase, head], head, ""],
    [[actualBase, head], staleBase, checkout],
    [[actualBase, head], "", checkout],
    [[], "", checkout],
    [[head, actualBase], head, checkout],
    [[actualBase], head, checkout],
    [[actualBase, head, staleBase], head, checkout],
    [[head, head], head, checkout],
  ]) {
    assert.throws(() =>
      captureWorkflowIdentity(checkout, parents, eventHead, workflowSha),
    );
  }
});
