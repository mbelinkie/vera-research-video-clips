import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  compositionReviewCoverageFailures,
  requiredCompositionReviewAreas,
} from "./composition-review-scope.mjs";
import {
  captureIdentity,
  captureWorkflowIdentity,
  coverageFailures,
  geometryFailures,
  loadCoverage,
  profiles,
  resolvedFindings,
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
    pageWidth: width,
    cutOff: [],
    overlaps: [],
    covered: [],
    controls:
      id === "sources-toolbar"
        ? [
            { x: 10, y: 155, width: 200, height: 30 },
            { x: 220, y: 155, width: 100, height: 30 },
          ]
        : [],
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
test("the Wall of Text countdown evidence names its own ticket, #1232", () => {
  const evidence = area("settings").existingBehaviorEvidence.filter((entry) =>
    entry.includes("Wall of Text countdown"),
  );
  assert.equal(evidence.length, 1);
  assert.match(
    evidence[0],
    /\(https:\/\/github\.com\/mbelinkie\/vera-research-video-clips\/issues\/1232\)$/u,
  );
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

test("every area fails on a page wider than the window or a control out of reach", () => {
  // A pending area is not accepted, but a new defect in it is still a defect.
  for (const [id, profile] of [
    ["header", "1280x800"],
    ["library", "narrow"],
    ["account", "narrow-large-text"],
  ]) {
    const mutate = (change) => {
      const records = reportRecords();
      change(
        records.find((r) => r.area === id && r.profile === profile).sample,
      );
      return coverageFailures(manifest, records);
    };
    assert.deepEqual(
      mutate((s) => {
        s.pageWidth = profiles[profile].width + 44;
      }),
      [`${id}/${profile}: page is wider than the window`],
    );
    assert.deepEqual(
      mutate((s) => {
        s.cutOff = ["Sign out"];
      }),
      [`${id}/${profile}: control cut off at the side: Sign out`],
    );
    assert.deepEqual(
      mutate((s) => {
        s.overlaps = ["Preview / Log clip"];
      }),
      [`${id}/${profile}: controls overlap: Preview / Log clip`],
    );
    assert.deepEqual(
      mutate((s) => {
        s.covered = ["Search sources (by div.research-sources-frame)"];
      }),
      [
        `${id}/${profile}: control covered: Search sources (by div.research-sources-frame)`,
      ],
    );
    for (const measurement of ["cutOff", "covered"])
      assert.deepEqual(
        mutate((s) => {
          delete s[measurement];
        }),
        [`${id}/${profile}: missing whole-window measurement`],
      );
  }
});
test("a pending area whose picture could not be taken fails", () => {
  const records = reportRecords();
  records.find((r) => r.area === "source-video").error = "Timeout";
  assert.match(
    coverageFailures(manifest, records).join(" "),
    /source-video\/1280x800: capture failed: Timeout/,
  );
});
test("a known finding needs an owner, covers only itself and can only go away", () => {
  const known = {
    profile: "1024x768",
    finding: "control cut off at the side: Save",
    issue: "https://github.com/mbelinkie/vera-research-video-clips/issues/735",
  };
  const enrolled = structuredClone(manifest);
  enrolled.areas.find((a) => a.id === "library").knownFindings = [known];
  assert.doesNotThrow(() => validateCoverage(enrolled, enrolled));
  // Removing one after its fix is allowed; adding one is not.
  assert.doesNotThrow(() => validateCoverage(manifest, enrolled));
  assert.throws(
    () => validateCoverage(enrolled, manifest),
    /added known finding: library\/1024x768/,
  );

  const records = reportRecords();
  assert.ok(
    resolvedFindings(enrolled, records).includes(
      "library/1024x768: control cut off at the side: Save",
    ),
  );
  const at = (profile) =>
    records.find((r) => r.area === "library" && r.profile === profile).sample;
  at("1024x768").cutOff = ["Save"];
  assert.deepEqual(coverageFailures(enrolled, records), []);
  assert.ok(
    !resolvedFindings(enrolled, records).some((f) => f.startsWith("library/")),
  );
  at("1024x768").cutOff = ["Save", "Delete"];
  at("1280x800").cutOff = ["Save"];
  assert.deepEqual(coverageFailures(enrolled, records), [
    "library/1280x800: control cut off at the side: Save",
    "library/1024x768: control cut off at the side: Delete",
  ]);

  const orphan = structuredClone(enrolled);
  delete orphan.areas.find((a) => a.id === "library").knownFindings[0].issue;
  assert.throws(() => validateCoverage(orphan), /an owner/);
  const excused = structuredClone(manifest);
  excused.areas.find((a) => a.id === "header").knownFindings = [known];
  assert.throws(
    () => validateCoverage(excused),
    /enforced area cannot carry a known finding/,
  );
});

const modified = (path) => ({
  status: "modified",
  oldPath: path,
  newPath: path,
});
const changeList = (...files) => ({ changedFileCount: files.length, files });
const areasFor = (...files) =>
  requiredCompositionReviewAreas(changeList(...files));

test("screen-local paths select the union of their receipt areas in manifest order", () => {
  assert.deepEqual(
    areasFor(
      modified("apps/web/src/video-transport.tsx"),
      modified("apps/web/src/lifted/sources-list-hide-status.generated.css"),
      modified("apps/web/src/capture-frame-tools.tsx"),
      modified("apps/web/src/add-source-short-window.css"),
      modified("apps/web/src/library-detail-export.tsx"),
      modified("README.md"),
    ),
    [
      "sources",
      "sources-toolbar",
      "library-detail",
      "source-video",
      "capture-tools",
      "add-source",
      "add-source-states",
    ],
  );
});

for (const path of [
  "apps/web/src/lifted/add-source-link.generated.tsx",
  "apps/web/src/lifted/add-source-link.generated.css",
  "apps/web/src/add-source-short-window.css",
]) {
  test(`${path} requires both Add a source captures`, () => {
    assert.deepEqual(areasFor(modified(path)), [
      "add-source",
      "add-source-states",
    ]);
  });
}

test("the hosted File tab requires both Add a source captures", () => {
  for (const extension of ["tsx", "css"]) {
    assert.deepEqual(
      areasFor(
        modified(
          `apps/web/src/lifted/add-source-web-file.generated.${extension}`,
        ),
      ),
      ["add-source", "add-source-states"],
    );
  }
});

test("shared or ambiguous paths require all composition review areas", () => {
  const allAreas = [...manifest.areas, ...manifest.separateAreas].map(
    ({ id }) => id,
  );
  for (const path of [
    "apps/web/src/styles.css",
    "apps/web/src/research-frame-header.tsx",
    "apps/web/src/hosted-main.tsx",
    "apps/desktop/src/preload.ts",
    "apps/web/src/future-panel.tsx",
    "apps/web/public/player.test.js",
    "apps/cloud-api/src/research-catalog.ts",
    "help/pages/add-source.md",
    "help/empty-screens/sources.md",
    ".github/actions/setup/action.yml",
    "design/fidelity/composition.json",
    "tests/fixtures/pdf-document.ts",
  ]) {
    assert.deepEqual(areasFor(modified(path)), allAreas, path);
    assert.deepEqual(
      areasFor(
        modified("apps/web/src/library-detail-export.tsx"),
        modified(path),
      ),
      allAreas,
      path,
    );
  }
});

test("known nonvisual changes need no composition receipt", () => {
  assert.deepEqual(areasFor(), []);
  for (const path of [
    "README.md",
    "docs/evidence/recheck-791.md",
    "docs/design/proposed-changes.md",
    "specs/active/example.md",
    "design/fidelity/composition-review.md",
    ".github/workflows/test.yml",
    "infra/aws/README.md",
    "infra/aws/template.yaml",
    "apps/web/src/library-detail-export.test.ts",
    "tests/e2e/research-catalog.spec.ts",
  ]) {
    assert.deepEqual(areasFor(modified(path)), [], path);
  }
});

test("additions, deletions, moves and copies classify every applicable path", () => {
  const doc = "docs/research/example.md";
  const detail = "apps/web/src/library-detail-export.tsx";
  const addSource = "apps/web/src/add-source-short-window.css";
  for (const [status, oldPath, newPath, expected] of [
    ["added", null, detail, ["library-detail"]],
    ["deleted", detail, null, ["library-detail"]],
    ["renamed", doc, detail, ["library-detail"]],
    ["renamed", detail, doc, ["library-detail"]],
    [
      "renamed",
      detail,
      addSource,
      ["library-detail", "add-source", "add-source-states"],
    ],
    [
      "copied",
      detail,
      addSource,
      ["library-detail", "add-source", "add-source-states"],
    ],
    ["renamed", doc, "docs/research/moved.md", []],
  ]) {
    assert.deepEqual(areasFor({ status, oldPath, newPath }), expected);
  }
});

test("incomplete or malformed changed-file lists fail classification", () => {
  for (const input of [
    undefined,
    { files: [] },
    { changedFileCount: 0 },
    { changedFileCount: 2, files: [modified("README.md")] },
  ]) {
    assert.throws(
      () => requiredCompositionReviewAreas(input),
      /complete changed-file list/,
    );
  }
  for (const file of [
    undefined,
    { status: "unknown", oldPath: "README.md", newPath: "README.md" },
    { status: "renamed", newPath: "README.md" },
    { status: "renamed", oldPath: "README.md", newPath: null },
    { status: "deleted", newPath: null },
    { status: "added", newPath: "README.md" },
    { status: "modified", newPath: "README.md" },
    modified(""),
    modified("/README.md"),
    modified("../README.md"),
    modified("docs//README.md"),
    modified("docs\\README.md"),
  ]) {
    // Finding an ambiguous file first must not bypass validation.
    assert.throws(
      () => areasFor(modified("apps/web/src/styles.css"), file),
      /Invalid changed-file record/,
    );
  }
  assert.throws(
    () => areasFor(modified("README.md"), modified("README.md")),
    /Duplicate old path/,
  );
});

const prAuthor = "pr-author";

function reviewEvidence(ids) {
  const sha = "a".repeat(40);
  const records = reportRecords()
    .filter((r) => ids.includes(r.area))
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
  return { sha, report, receipt };
}

test("a receipt omitting a changed area cannot narrow the derived scope", () => {
  const affected = areasFor(
    modified("apps/web/src/library-detail-export.tsx"),
    modified("apps/web/src/add-source-short-window.css"),
  ).filter((id) => area(id));
  assert.deepEqual(affected, ["library-detail", "add-source"]);
  const { sha, report, receipt } = reviewEvidence(affected);
  assert.deepEqual(
    reviewFailures(manifest, report, affected, receipt, sha, prAuthor),
    [],
  );
  receipt.cases = receipt.cases.filter(
    (review) => review.area !== "add-source",
  );
  assert.deepEqual(
    reviewFailures(manifest, report, affected, receipt, sha, prAuthor),
    area("add-source").profiles.map(
      (profile) => `add-source/${profile}: missing or duplicate capture/review`,
    ),
  );
});

test("a receipt covering the main report cannot omit a derived separate capture", () => {
  const changes = changeList(
    modified("apps/web/src/lifted/add-source-web-file.generated.tsx"),
  );
  const affected = requiredCompositionReviewAreas(changes);
  const mainAreas = affected.filter((id) => area(id));
  const { sha, report, receipt } = reviewEvidence(mainAreas);
  assert.deepEqual(
    reviewFailures(manifest, report, mainAreas, receipt, sha, prAuthor),
    [],
  );
  assert.deepEqual(compositionReviewCoverageFailures(changes, receipt), [
    "Missing receipt cases for affected area: add-source-states",
  ]);

  const separateCase = { ...receipt.cases[0], area: "add-source-states" };
  assert.deepEqual(
    compositionReviewCoverageFailures(changes, {
      ...receipt,
      cases: [...receipt.cases, separateCase],
    }),
    [],
  );
  assert.deepEqual(compositionReviewCoverageFailures(changes), [
    "Missing receipt cases for affected area: add-source",
    "Missing receipt cases for affected area: add-source-states",
  ]);
  assert.deepEqual(
    compositionReviewCoverageFailures(changeList(modified("README.md"))),
    [],
  );
});

test("receipt requires distinct, valid GitHub logins for the author and reviewer", () => {
  const affected = ["header"];
  const { sha, report, receipt } = reviewEvidence(affected);
  const check = (author, reviewer) =>
    reviewFailures(
      manifest,
      report,
      affected,
      { ...receipt, reviewer, prAuthor: "someone-else" },
      sha,
      author,
    ).join(" ");
  assert.equal(check(prAuthor, receipt.reviewer), "");
  for (const reviewer of [prAuthor, prAuthor.toUpperCase()]) {
    assert.match(check(prAuthor, reviewer), /must differ from the PR author/);
  }
  for (const invalid of [
    undefined,
    "",
    "  ",
    "pr-author ",
    "@pr-author",
    "pr-author[app]",
    "[bot]",
    "pr-author[bot][bot]",
    {},
    42,
  ]) {
    assert.match(
      check(invalid, receipt.reviewer),
      /valid PR author GitHub login/,
    );
    assert.match(
      check(prAuthor, invalid),
      /reviewer with a valid GitHub login/,
    );
  }
});

test("composition verifier CLI requires the caller to supply the PR author", (t) => {
  const { sha, report, receipt } = reviewEvidence(["header"]);
  const dir = mkdtempSync(join(tmpdir(), "vera-composition-receipt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reportPath = join(dir, "report.json");
  const receiptPath = join(dir, "receipt.json");
  writeFileSync(reportPath, JSON.stringify(report));
  writeFileSync(receiptPath, JSON.stringify({ ...receipt, prAuthor }));
  const script = fileURLToPath(
    new URL("./verify-composition-review.mjs", import.meta.url),
  );
  const run = (...args) =>
    spawnSync(
      process.execPath,
      [script, sha, reportPath, receiptPath, ...args, "header"],
      {
        encoding: "utf8",
      },
    );
  const missing = run();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /usage: .*--pr-author/);
  const selfReview = run("--pr-author", receipt.reviewer.toUpperCase());
  assert.equal(selfReview.status, 1);
  assert.match(selfReview.stderr, /must differ from the PR author/);
  const independent = run("--pr-author", prAuthor);
  assert.equal(independent.status, 0, independent.stderr);
  for (const author of [
    "github-actions[bot]",
    "DEPENDABOT[BOT]",
    "independent[bot]",
  ]) {
    const botAuthored = run("--pr-author", author);
    assert.equal(botAuthored.status, 0, botAuthored.stderr);
  }
});

test("finish-lane receipt requires exact SHA, images, every control and workflow", () => {
  const { sha, report, receipt } = reviewEvidence(["header"]);
  const checkDirect = (review, expectedSha = sha) =>
    reviewFailures(manifest, report, ["header"], review, expectedSha, prAuthor);
  assert.deepEqual(checkDirect(receipt), []);
  assert.match(
    checkDirect(receipt, "c".repeat(40)).join(" "),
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
      prAuthor,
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
        prAuthor,
        linkage,
      ).join(" "),
      /exact checkout SHA/,
    );
  }
  const missing = structuredClone(receipt);
  missing.cases[0].controls = [];
  assert.match(checkDirect(missing).join(" "), /control 0/);
  const failedControl = structuredClone(receipt);
  failedControl.cases[0].controls[0].status = "FAIL";
  assert.match(checkDirect(failedControl).join(" "), /control 0/);
  const waived = structuredClone(receipt);
  waived.imageCapable = false;
  assert.match(checkDirect(waived).join(" "), /image-capable/);
  const uninspected = structuredClone(receipt);
  uninspected.cases[0].visual = "DEFERRED";
  assert.match(checkDirect(uninspected).join(" "), /visual inspection/);
  const unexercised = structuredClone(receipt);
  delete unexercised.cases[0].workflow;
  assert.match(checkDirect(unexercised).join(" "), /workflow \/ persistence/);
  const stale = structuredClone(receipt);
  stale.cases[0].imageSha256 = "c".repeat(64);
  assert.match(checkDirect(stale).join(" "), /visual inspection/);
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
    reviewFailures(manifest, report, [area.id], receipt, sha, prAuthor),
    [],
  );
  for (const field of ["role", "imageSha256", "findings", "geometry"]) {
    const badReport = structuredClone(report);
    const badReceipt = structuredClone(receipt);
    delete badReport.records[0][field];
    delete badReceipt.cases[0][field];
    assert.ok(
      reviewFailures(manifest, badReport, [area.id], badReceipt, sha, prAuthor)
        .length,
      field,
    );
  }
});

test("a receipt must name each known defect and accepts nothing beyond them", () => {
  const sha = "a".repeat(40);
  // No area has a known defect today, so one is enrolled here.
  const enrolled = structuredClone(manifest);
  const settings = enrolled.areas.find(({ id }) => id === "settings");
  settings.knownFindings = settings.profiles.map((profile) => ({
    profile,
    finding: "control cut off at the side: Invite",
    issue: "https://github.com/mbelinkie/vera-research-video-clips/issues/735",
  }));
  const known = (profile) =>
    settings.knownFindings
      .filter((item) => item.profile === profile)
      .map((item) => item.finding);
  assert.ok(known("1280x800").length);
  const verified = {
    action: "Open",
    expected: "Open",
    observed: "Open",
    evidence: "trace",
    status: "PASS",
  };
  const records = settings.profiles.map((profile) => ({
    area: settings.id,
    profile,
    image: "image.png",
    imageSha256: "b".repeat(64),
    sample: sample(settings.id, profile),
    inventory: [{ name: "Close" }],
    renderer: "hosted Web",
    role: "Producer",
    geometry: "PENDING",
    findings: known(profile),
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
      observedLayout: "Only the known defects",
      evidence: "image",
      knownFindings: known(r.profile),
      controls: [{ index: 0, name: "Close", ...verified }],
      workflow: verified,
    })),
  };
  const check = (change = () => {}) => {
    const next = structuredClone({ report, receipt });
    change(next.report.records[0], next.receipt.cases[0]);
    return reviewFailures(
      enrolled,
      next.report,
      [settings.id],
      next.receipt,
      sha,
      prAuthor,
    );
  };
  assert.deepEqual(check(), []);
  assert.deepEqual(
    check((_, review) => delete review.knownFindings),
    ["settings/1280x800: known findings not named by the reviewer"],
  );
  assert.deepEqual(
    check((_, review) => review.knownFindings.push("something else")),
    ["settings/1280x800: known findings not named by the reviewer"],
  );
  // Naming a new defect in the receipt does not make it a known one.
  assert.deepEqual(
    check((capture, review) => {
      capture.findings.push("control cut off at the side: Close");
      review.knownFindings.push("control cut off at the side: Close");
    }),
    [
      "settings/1280x800: unresolved geometry failure",
      "settings/1280x800: known findings not named by the reviewer",
    ],
  );
  assert.deepEqual(
    check((capture) => {
      capture.geometry = "FAIL";
    }),
    ["settings/1280x800: unresolved geometry failure"],
  );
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
