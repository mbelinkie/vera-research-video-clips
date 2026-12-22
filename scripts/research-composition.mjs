// Whole-window geometry is a separate contract, never an exception to fidelity.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

export const profiles = {
  "1280x800": { width: 1280, height: 800 },
  "1024x768": { width: 1024, height: 768 },
  wide: { width: 1600, height: 900 },
  "narrow-large-text": { width: 760, height: 768, largeText: true },
};

export const requiredAreas = [
  "header",
  "navigation",
  "sources",
  "sources-toolbar",
  "library",
  "source-video",
  "capture-tools",
  "source-page",
  "add-source",
  "account",
  "settings",
];

export function validateCoverage(manifest, previous) {
  assert.equal(manifest.schemaVersion, 1);
  assert.ok(Array.isArray(manifest.areas));
  const ids = new Set();
  for (const area of manifest.areas) {
    assert.ok(
      typeof area.id === "string" && !ids.has(area.id),
      "duplicate coverage",
    );
    ids.add(area.id);
    assert.ok(
      ["research-r14", "research-pages-r5", "tl1104-shell-r2"].includes(
        area.authority,
      ),
    );
    assert.ok(area.state && area.selector && area.requirement);
    assert.ok(Array.isArray(area.profiles) && area.profiles.length > 0);
    assert.equal(new Set(area.profiles).size, area.profiles.length);
    assert.ok(area.profiles.every((p) => Object.hasOwn(profiles, p)));
    assert.ok(["enforced", "pending"].includes(area.status));
    assert.match(
      area.pendingIssue,
      /^https:\/\/github\.com\/mbelinkie\/vera-research-video-clips\/issues\/[1-9]\d*$/,
    );
    for (const profile of Object.keys(profiles))
      assert.ok(
        area.profiles.includes(profile),
        `missing profile: ${area.id}/${profile}`,
      );
  }
  for (const id of requiredAreas)
    assert.ok(ids.has(id), `missing coverage: ${id}`);
  for (const area of previous?.areas ?? []) {
    const next = manifest.areas.find((item) => item.id === area.id);
    assert.ok(next, `removed coverage: ${area.id}`);
    assert.equal(
      next.authority,
      area.authority,
      `changed authority: ${area.id}`,
    );
    assert.equal(next.state, area.state, `changed state: ${area.id}`);
    assert.equal(next.selector, area.selector, `changed selector: ${area.id}`);
    assert.equal(
      next.requirement,
      area.requirement,
      `changed requirement: ${area.id}`,
    );
    for (const profile of area.profiles)
      assert.ok(
        next.profiles.includes(profile),
        `removed profile: ${area.id}/${profile}`,
      );
    // Promotion and retirement are explicit policy changes, never an automatic
    // consequence of recording a passing screenshot or changing a baseline.
    assert.equal(
      next.status,
      area.status,
      `coverage status changed without policy revision: ${area.id}`,
    );
  }
  return manifest;
}

export function geometryFailures(area, profile, sample) {
  const errors = [];
  const { width, height } = profiles[profile];
  const box = sample.box;
  if (
    !box ||
    ![box.x, box.y, box.width, box.height].every(Number.isFinite) ||
    box.width <= 0 ||
    box.height <= 0
  )
    return ["missing or empty visible area"];
  if (box.x < -2 || box.x + box.width > width + 2)
    errors.push("area escapes viewport horizontally");
  if (box.y < -2 || box.y >= height)
    errors.push("area starts outside viewport");
  if (area.id === "header" || area.id === "navigation") {
    if (box.y + box.height > height)
      errors.push("header/navigation clipped vertically");
    if (
      ![sample.scrollWidth, sample.clientWidth].every(Number.isFinite) ||
      sample.clientWidth <= 0
    )
      errors.push("missing header/navigation width measurement");
    else if (sample.scrollWidth > sample.clientWidth + 2)
      errors.push("header/navigation horizontal overflow");
  }
  if (area.id === "navigation" && !Number.isFinite(sample.headerBottom))
    errors.push("missing header boundary measurement");
  else if (area.id === "navigation" && box.y < sample.headerBottom - 2)
    errors.push("navigation overlaps header");
  if (area.id === "sources" && profile !== "narrow-large-text") {
    if (box.width < width - 2)
      errors.push("Sources list does not fill viewport width");
    if (Math.abs(box.y + box.height - height) > 3)
      errors.push("Sources frame does not fill remaining height");
  }
  if (area.id === "sources-toolbar") {
    // Compact single-row controls at desktop widths: two label/input rows
    // plus generous padding. Not derived from the oversized current renderer.
    if (profile !== "narrow-large-text" && box.height > 88)
      errors.push("Sources controls exceed 88px");
    if (sample.controls.length < 2)
      errors.push("missing search/topic controls");
    for (const control of sample.controls) {
      if (
        control.x < box.x - 2 ||
        control.x + control.width > box.x + box.width + 2 ||
        control.y < box.y - 2 ||
        control.y + control.height > box.y + box.height + 2
      )
        errors.push("Sources control clipped by toolbar");
    }
  }
  return errors;
}

export function coverageFailures(manifest, records) {
  const failures = [];
  for (const area of manifest.areas) {
    for (const profile of area.profiles) {
      const matches = records.filter(
        (r) => r.area === area.id && r.profile === profile,
      );
      if (matches.length !== 1) {
        failures.push(`${area.id}/${profile}: missing or duplicate evidence`);
        continue;
      }
      const record = matches[0];
      if (!record.image || !record.sample || record.error) {
        if (area.status === "enforced" && profile !== "narrow-large-text")
          failures.push(
            `${area.id}/${profile}: capture failed: ${record.error ?? "missing evidence"}`,
          );
      } else if (
        area.status === "enforced" &&
        profile !== "narrow-large-text"
      ) {
        failures.push(
          ...geometryFailures(area, profile, record.sample).map(
            (error) => `${area.id}/${profile}: ${error}`,
          ),
        );
      }
    }
  }
  return failures;
}

export function loadCoverage(
  file = new URL("../design/fidelity/composition.json", import.meta.url),
  previous,
) {
  return validateCoverage(JSON.parse(readFileSync(file, "utf8")), previous);
}

const isSha = (value) =>
  typeof value === "string" && /^[a-f0-9]{40}$/.test(value);

// GitHub PR Check builds a merge commit. Keep its actual identity and
// bind both ordered parents to the event instead of relabeling the pixels.
export function captureIdentity(sha, parents, prHead, prBase) {
  assert.ok(isSha(sha), "invalid checkout SHA");
  if (!prHead && !prBase) return { sha, headSha: sha, baseSha: null };
  assert.ok(
    isSha(prHead) &&
      isSha(prBase) &&
      sha !== prHead &&
      sha !== prBase &&
      prHead !== prBase &&
      parents.length === 2 &&
      parents[0] === prBase &&
      parents[1] === prHead,
    "PR merge checkout must match both event parents",
  );
  return { sha, headSha: prHead, baseSha: prBase };
}

// The event payload's base can lag the synthetic merge that GitHub pins
// for this run. Authenticate that merge SHA and the event head, then record
// the actual ordered first parent rather than relabeling the checkout.
export function captureWorkflowIdentity(sha, parents, prHead, workflowSha) {
  assert.ok(
    isSha(workflowSha) && sha === workflowSha && isSha(prHead),
    "PR capture must match the workflow-pinned merge SHA and event head",
  );
  return captureIdentity(sha, parents, prHead, parents[0]);
}

// A finish-lane receipt is separate from a machine geometry report. The
// caller supplies the independently determined affected areas and exact
// checkout SHA; a receipt cannot declare its own scope or approve itself.
export function reviewFailures(
  manifest,
  report,
  affected,
  receipt,
  sha,
  merge,
) {
  const errors = [];
  if (!Array.isArray(affected) || !affected.length)
    return ["affected UI scope is required"];
  // The caller supplies authenticated merge identity from the workflow run
  // and commit parents, never from the report or the review receipt.
  const checkoutSha = merge === undefined ? sha : merge?.checkoutSha;
  const baseSha = merge === undefined ? null : merge?.baseSha;
  if (
    !isSha(sha) ||
    !isSha(checkoutSha) ||
    (merge !== undefined &&
      (!isSha(baseSha) ||
        checkoutSha === sha ||
        checkoutSha === baseSha ||
        baseSha === sha)) ||
    report?.schemaVersion !== 2 ||
    report?.sha !== checkoutSha ||
    report?.headSha !== sha ||
    report?.baseSha !== baseSha ||
    receipt?.sha !== sha ||
    receipt?.checkoutSha !== checkoutSha
  )
    return [
      "report and review receipt must match the exact checkout SHA and authenticated PR head/base linkage",
    ];
  if (!receipt.reviewer || receipt.imageCapable !== true)
    errors.push("independent image-capable reviewer required");
  if (!receipt.artifact || !Array.isArray(receipt.cases))
    return [...errors, "artifact and reviewed cases required"];
  for (const id of new Set(affected)) {
    const area = manifest.areas.find((a) => a.id === id);
    if (!area) {
      errors.push(`unknown affected area: ${id}`);
      continue;
    }
    for (const profile of area.profiles) {
      const label = `${id}/${profile}`;
      const captures = (report.records ?? []).filter(
        (r) => r.area === id && r.profile === profile,
      );
      const reviews = receipt.cases.filter(
        (r) => r.area === id && r.profile === profile,
      );
      if (captures.length !== 1 || reviews.length !== 1) {
        errors.push(`${label}: missing or duplicate capture/review`);
        continue;
      }
      const [capture] = captures;
      const [review] = reviews;
      if (
        capture.error ||
        !capture.image ||
        !/^[a-f0-9]{64}$/.test(capture.imageSha256 ?? "") ||
        !capture.renderer ||
        !capture.role ||
        !Array.isArray(capture.findings) ||
        !capture.sample ||
        !Array.isArray(capture.inventory) ||
        !capture.inventory.length
      ) {
        errors.push(`${label}: missing actual screen evidence`);
        continue;
      }
      if (
        review.image !== capture.image ||
        review.imageSha256 !== capture.imageSha256 ||
        review.visual !== "PASS" ||
        !review.observedLayout ||
        !review.evidence ||
        !review.renderer ||
        review.renderer !== capture.renderer ||
        review.role !== capture.role
      )
        errors.push(`${label}: full-window visual inspection not passed`);
      if (
        !["PASS", "PENDING"].includes(capture.geometry) ||
        capture.findings.length
      )
        errors.push(`${label}: unresolved geometry failure`);
      for (const [index, control] of capture.inventory.entries()) {
        const checks = (review.controls ?? []).filter((c) => c.index === index);
        const check = checks[0];
        if (
          checks.length !== 1 ||
          check.name !== control.name ||
          !check.action ||
          !check.expected ||
          !check.observed ||
          !check.evidence ||
          check.status !== "PASS"
        )
          errors.push(
            `${label}: control ${index} (${control.name}) not verified`,
          );
      }
      if (
        !review.workflow ||
        review.workflow.status !== "PASS" ||
        !review.workflow.action ||
        !review.workflow.expected ||
        !review.workflow.observed ||
        !review.workflow.evidence
      )
        errors.push(`${label}: workflow / persistence evidence not passed`);
    }
  }
  return errors;
}
