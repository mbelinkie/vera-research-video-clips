// Whole-window geometry is a separate contract, never an exception to fidelity.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

export const profiles = {
  "1280x800": { width: 1280, height: 800 },
  "1024x768": { width: 1024, height: 768 },
  wide: { width: 1600, height: 900 },
  narrow: { width: 760, height: 768 },
  "narrow-large-text": { width: 760, height: 768, largeText: true },
};

export const requiredAreas = [
  "header",
  "navigation",
  "sources",
  "sources-toolbar",
  "library",
  "library-detail",
  "source-video",
  "capture-tools",
  "source-page",
  "add-source",
  "account",
  "settings",
];

const issueLink =
  /^https:\/\/github\.com\/mbelinkie\/vera-research-video-clips\/issues\/[1-9]\d*$/;
const findingKey = (item) => `${item.profile}: ${item.finding}`;
const isEnforced = (area, profile) =>
  area.status === "enforced" && profile !== "narrow-large-text";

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
    assert.match(area.pendingIssue, issueLink);
    // A known finding is a defect that an open issue owns. It is reported
    // every run and is never a pass.
    const known = area.knownFindings ?? [];
    for (const item of known) {
      assert.ok(
        item.finding &&
          area.profiles.includes(item.profile) &&
          issueLink.test(item.issue),
        `known finding needs a profile, a finding and an owner: ${area.id}`,
      );
      assert.ok(
        !isEnforced(area, item.profile),
        `enforced area cannot carry a known finding: ${area.id}`,
      );
    }
    assert.equal(
      new Set(known.map(findingKey)).size,
      known.length,
      `duplicate known finding: ${area.id}`,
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
    // The list of known defects may only shrink: a new defect cannot be
    // enrolled as known by the change that introduces it.
    const accepted = new Set((area.knownFindings ?? []).map(findingKey));
    for (const item of next.knownFindings ?? [])
      assert.ok(
        accepted.has(findingKey(item)),
        `added known finding: ${area.id}/${findingKey(item)}`,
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

/**
 * Reads one area in the page: `locator.evaluate(measureArea)`. Playwright
 * sends its source to the browser, so it may use nothing from this module.
 */
export function measureArea(node) {
  const rect = (el) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x, y, width, height };
  };
  // A label that wraps its select would otherwise list every option.
  const labelText = (label) => {
    const copy = label?.cloneNode(true);
    copy?.querySelectorAll("input, select, textarea").forEach((control) => {
      control.remove();
    });
    return copy?.textContent;
  };
  const name = (el) =>
    (
      el.getAttribute("aria-label") ||
      labelText(el.labels?.[0]) ||
      el.textContent ||
      el.getAttribute("placeholder") ||
      el.tagName
    )
      .replace(/\s+/gu, " ")
      .trim()
      .slice(0, 60);
  // What the reader can see of a control: its box, less what the window and
  // each scrolling or clipping ancestor hides.
  const seen = (el) => {
    const own = el.getBoundingClientRect();
    const box = {
      left: Math.max(own.left, 0),
      right: Math.min(own.right, innerWidth),
      top: Math.max(own.top, 0),
      bottom: Math.min(own.bottom, innerHeight),
    };
    let fixed = getComputedStyle(el).position === "fixed";
    for (let up = el.parentElement; up && !fixed; up = up.parentElement) {
      const style = getComputedStyle(up);
      const clip = up.getBoundingClientRect();
      if (up !== document.body && up !== document.documentElement) {
        if (style.overflowX !== "visible") {
          box.left = Math.max(box.left, clip.left);
          box.right = Math.min(box.right, clip.right);
        }
        if (style.overflowY !== "visible") {
          box.top = Math.max(box.top, clip.top);
          box.bottom = Math.min(box.bottom, clip.bottom);
        }
      }
      fixed = style.position === "fixed";
    }
    return { own, box };
  };
  const controls = [
    ...node.querySelectorAll(
      'button, a[href], input, select, textarea, [role="button"], [role="menuitem"], [role="tab"]',
    ),
  ]
    .filter((el) => {
      const { width, height } = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return (
        width > 1 &&
        height > 1 &&
        style.visibility !== "hidden" &&
        style.opacity !== "0"
      );
    })
    .map((el) => ({ el, name: name(el), ...seen(el) }))
    // Scrolled out of sight above or below is ordinary scrolling.
    .filter(({ box }) => box.bottom - box.top > 2);
  const cutOff = controls
    .filter(
      ({ own, box }) => own.left < box.left - 2 || own.right > box.right + 2,
    )
    .map((control) => control.name);
  const overlaps = [];
  controls.forEach((a, i) => {
    for (const b of controls.slice(i + 1)) {
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const across =
        Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
      const down =
        Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
      if (across > 2 && down > 2) overlaps.push(`${a.name} / ${b.name}`);
    }
  });
  // What is drawn on top of each control, from anywhere on the page. The
  // browser's own stacking order is the evidence: look down through the
  // page at points across the control and list what comes before it. A
  // control's own parts are not a cover. Rounded corners and the gaps of a
  // wrapped link are not the control, so it is missing from that list there.
  const above = new Map();
  const everything = new CSSStyleSheet();
  everything.replaceSync("* { pointer-events: auto !important; }");
  document.adoptedStyleSheets.push(everything);
  try {
    // The outer points sit half a pixel inside the control: #733's cover was
    // 1px deep and took the bottom border off Search and Topic. Where scrolling
    // already cuts the control, that edge is the scroller's and is rounded to
    // whole pixels, so stay the usual 2px clear of it. The rest are close
    // enough to find a cover about as small as a line of text.
    const points = (from, to, ownFrom, ownTo, gap) => {
      const start = from + (from > ownFrom ? 2.5 : 0.5);
      const end = Math.max(start, to - (to < ownTo ? 2.5 : 0.5));
      const steps = Math.max(1, Math.ceil((end - start) / gap));
      return Array.from(
        { length: steps + 1 },
        (_, i) => start + ((end - start) * i) / steps,
      );
    };
    for (const { el, own, box } of controls) {
      const found = new Set();
      for (const y of points(box.top, box.bottom, own.top, own.bottom, 6))
        for (const x of points(box.left, box.right, own.left, own.right, 12)) {
          const stack = document.elementsFromPoint(x, y);
          const depth = stack.indexOf(el);
          for (const hit of stack.slice(0, Math.max(depth, 0)))
            if (!el.contains(hit)) found.add(hit);
        }
      above.set(el, found);
    }
  } finally {
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
      (sheet) => sheet !== everything,
    );
  }
  // Something that lets clicks through still covers a control if it paints.
  // Another control measured here is the overlap rule's to judge: joined
  // buttons share a 1px border on purpose.
  const measured = new Set(controls.map(({ el }) => el));
  const hides = (hit) => {
    if (measured.has(hit)) return false;
    const style = getComputedStyle(hit);
    if (style.pointerEvents !== "none") return true;
    for (let up = hit; up; up = up.parentElement)
      if (getComputedStyle(up).opacity === "0") return false;
    return (
      !/^(?:transparent|rgba\(.*, 0\))$/u.test(style.backgroundColor) ||
      style.backgroundImage !== "none" ||
      hit.matches("img, svg, svg *, canvas, video, iframe") ||
      [...hit.childNodes].some(
        (child) => child.nodeType === 3 && child.textContent.trim(),
      )
    );
  };
  const describe = (hit, el) => {
    // The outermost box that is not also around the control.
    let cover = hit;
    while (cover.parentElement && !cover.parentElement.contains(el))
      cover = cover.parentElement;
    const mark =
      cover.id || cover.classList[0] || cover.getAttribute("data-f") || "";
    return `${cover.tagName.toLowerCase()}${mark && `.${mark}`}`;
  };
  const covered = controls.flatMap((control) => {
    const covers = [...above.get(control.el)].filter(hides);
    return [...new Set(covers.map((hit) => describe(hit, control.el)))].map(
      (cover) => `${control.name} (by ${cover})`,
    );
  });
  const header = document.querySelector("[data-topline1]");
  return {
    box: rect(node),
    clientWidth: node.clientWidth,
    scrollWidth: node.scrollWidth,
    pageWidth: document.documentElement.scrollWidth,
    cutOff,
    overlaps,
    covered,
    headerBottom: header?.getBoundingClientRect().bottom ?? null,
    controls: [...node.querySelectorAll("input, select")].map(rect),
  };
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
  // Whole-window rules, for every area. They read the live page, not a crop.
  if (
    !Number.isFinite(sample.pageWidth) ||
    !Array.isArray(sample.cutOff) ||
    !Array.isArray(sample.overlaps) ||
    !Array.isArray(sample.covered)
  )
    errors.push("missing whole-window measurement");
  else {
    if (sample.pageWidth > width + 2)
      errors.push("page is wider than the window");
    for (const name of sample.cutOff)
      errors.push(`control cut off at the side: ${name}`);
    for (const names of sample.overlaps)
      errors.push(`controls overlap: ${names}`);
    for (const cover of sample.covered)
      errors.push(`control covered: ${cover}`);
  }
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

/** Findings no open issue owns yet, whatever the area's status. */
export function unownedFindings(area, profile, findings) {
  const known = new Set(
    (area.knownFindings ?? [])
      .filter((item) => item.profile === profile)
      .map((item) => item.finding),
  );
  return findings.filter((finding) => !known.has(finding));
}

/** Known findings the run no longer sees: their entries can be deleted. */
export function resolvedFindings(manifest, records) {
  return manifest.areas.flatMap((area) =>
    (area.knownFindings ?? [])
      .filter((item) => {
        const record = records.find(
          (r) => r.area === area.id && r.profile === item.profile,
        );
        return (
          record?.sample &&
          !geometryFailures(area, item.profile, record.sample).includes(
            item.finding,
          )
        );
      })
      .map((item) => `${area.id}/${findingKey(item)}`),
  );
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
      // A pending area still has to be captured: evidence that failed to
      // appear is not evidence that nothing is wrong.
      if (!record.image || !record.sample || record.error)
        failures.push(
          `${area.id}/${profile}: capture failed: ${record.error ?? "missing evidence"}`,
        );
      else
        failures.push(
          ...unownedFindings(
            area,
            profile,
            geometryFailures(area, profile, record.sample),
          ).map((error) => `${area.id}/${profile}: ${error}`),
        );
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

const isGitHubLogin = (value) =>
  typeof value === "string" &&
  value.length <= 39 &&
  /^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(value);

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

const isAuthorLogin = (value) =>
  typeof value === "string" && isGitHubLogin(value.replace(/\[bot\]$/i, ""));

/** Why a receipt's reviewer does not count as someone other than the author. */
export function reviewerFailures(receipt, prAuthor) {
  if (!isAuthorLogin(prAuthor))
    return ["caller must supply a valid PR author GitHub login"];
  if (!isGitHubLogin(receipt?.reviewer) || receipt.imageCapable !== true)
    return [
      "independent image-capable reviewer with a valid GitHub login required",
    ];
  if (receipt.reviewer.toLowerCase() === prAuthor.toLowerCase())
    return ["composition reviewer must differ from the PR author"];
  return [];
}

// A finish-lane receipt is separate from a machine geometry report. The
// caller supplies the independently determined affected areas and exact
// checkout SHA and the authenticated PR author's login.
export function reviewFailures(
  manifest,
  report,
  affected,
  receipt,
  sha,
  prAuthor,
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
  if (!isAuthorLogin(prAuthor)) return reviewerFailures(receipt, prAuthor);
  errors.push(...reviewerFailures(receipt, prAuthor));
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
      // Only a defect the manifest lists, with its owner, may be open here, and
      // the reviewer has to name it. "PASS" then means nothing else is wrong.
      const unowned = unownedFindings(area, profile, capture.findings);
      const known = capture.findings.filter((f) => !unowned.includes(f));
      if (!["PASS", "PENDING"].includes(capture.geometry) || unowned.length)
        errors.push(`${label}: unresolved geometry failure`);
      const named = Array.isArray(review.knownFindings)
        ? review.knownFindings
        : [];
      if (
        JSON.stringify([...named].sort()) !== JSON.stringify([...known].sort())
      )
        errors.push(`${label}: known findings not named by the reviewer`);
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
