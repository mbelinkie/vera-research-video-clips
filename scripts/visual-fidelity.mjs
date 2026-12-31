#!/usr/bin/env node

// Design-fidelity gate for Research (RS-DF-01, #249), ported from the Timeline
// repository's DF-01 gate (mbelinkie/vera-script-to-timeline#1109). The
// protocol is design/fidelity/README.md. This file holds the pure checks
// (reference hashes, the handoff note, region map, exceptions, comparisons)
// and the command line. Browser work lives in visual-fidelity-capture.mjs.

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SHA256 = /^[0-9a-f]{64}$/;
export const REPOSITORY_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
export const FIDELITY_DIRECTORY = "design/fidelity";
export const VIEWPORTS = {
  "1280x800": { width: 1280, height: 800, label: "1280 × 800" },
  "1024x768": { width: 1024, height: 768, label: "1024 × 768" },
};

function invariant(condition, message) {
  if (!condition) throw new Error(message);
}

export function isSafeRelativePath(name) {
  if (
    typeof name !== "string" ||
    !name ||
    name.includes("\\") ||
    name.includes("\0") ||
    path.posix.isAbsolute(name)
  )
    return false;
  const parts = name.replace(/\/$/, "").split("/");
  return parts.every((part) => part && part !== "." && part !== "..");
}

function validateHashEntry(label, entry) {
  invariant(
    entry && typeof entry === "object",
    `${label} needs a size and SHA-256`,
  );
  invariant(
    Number.isSafeInteger(entry.size) && entry.size > 0,
    `${label} must have a positive size`,
  );
  invariant(
    SHA256.test(entry.sha256),
    `${label} SHA-256 must be 64 lowercase hex characters`,
  );
}

/** Exact RGBA comparison at device scale 1. Zero tolerance. */
export function compareRgba(source, candidate) {
  if (source.width !== candidate.width || source.height !== candidate.height) {
    return {
      geometryMatch: false,
      source: { width: source.width, height: source.height },
      candidate: { width: candidate.width, height: candidate.height },
      pixelIdentical: false,
    };
  }

  const pixels = source.width * source.height;
  let changedPixels = 0;
  let channelDelta = 0;
  let maxChannelDelta = 0;
  for (let pixel = 0; pixel < pixels; pixel += 1) {
    let changed = false;
    for (let channel = 0; channel < 4; channel += 1) {
      const offset = pixel * 4 + channel;
      const delta = Math.abs(source.data[offset] - candidate.data[offset]);
      if (channel < 3) {
        channelDelta += delta;
        maxChannelDelta = Math.max(maxChannelDelta, delta);
      }
      changed ||= delta !== 0;
    }
    if (changed) changedPixels += 1;
  }

  const round = (value) => Number(value.toFixed(6));
  return {
    geometryMatch: true,
    width: source.width,
    height: source.height,
    pixels,
    changedPixels,
    changedPercent: round((changedPixels / pixels) * 100),
    meanAbsoluteChannelDelta: round(channelDelta / (pixels * 3)),
    maxChannelDelta,
    pixelIdentical: changedPixels === 0,
  };
}

/** Paint declared rectangles one flat colour in both images: the only masks allowed. */
export function maskRectangles(image, rectangles) {
  const masked = {
    width: image.width,
    height: image.height,
    data: Uint8Array.from(image.data),
  };
  for (const { x, y, width, height } of rectangles) {
    for (
      let row = Math.max(0, y);
      row < Math.min(image.height, y + height);
      row += 1
    ) {
      for (
        let column = Math.max(0, x);
        column < Math.min(image.width, x + width);
        column += 1
      ) {
        masked.data.set([255, 0, 255, 255], (row * image.width + column) * 4);
      }
    }
  }
  return masked;
}

/**
 * The top-left width x height of an image. Used only where an approved
 * exception names both sides' exact sizes (exceptions.json `size`).
 */
export function cropImage(image, width, height) {
  const cropped = {
    width,
    height,
    data: new Uint8Array(width * height * 4),
  };
  for (let row = 0; row < height; row += 1)
    cropped.data.set(
      image.data.subarray(
        row * image.width * 4,
        (row * image.width + width) * 4,
      ),
      row * width * 4,
    );
  return cropped;
}

/** The approved size difference that matches both measured sizes exactly, if any. */
export function acceptedSize(sizes, design, app) {
  return sizes.find(
    (size) =>
      size.design.width === design.width &&
      size.design.height === design.height &&
      size.app.width === app.width &&
      size.app.height === app.height,
  );
}

const isAbsent = (element, { path, tag, text, label }) =>
  element.path === path &&
  element.tag === tag &&
  element.text === text &&
  element.aria?.["aria-label"] === label;

/**
 * Level 1: structure and values. Each side is the ordered list of elements in
 * the region (tag, role, aria attributes, own text, box and computed styles).
 */
export function compareStructure(
  wholeDesign,
  app,
  {
    ignoreProperties = [],
    ignore = [],
    elementCounts = [],
    absent = [],
    limit = 40,
  } = {},
) {
  // An exception's `structure.absent` names one control the design has and the
  // app leaves out on purpose. It must be exactly that control, once, and gone
  // from the app; everything else is still compared.
  const omitted = absent.filter(
    (gone) =>
      !app.some((element) => element.path === gone.path) &&
      wholeDesign.filter((element) => isAbsent(element, gone)).length === 1 &&
      !wholeDesign.some((element) =>
        String(element.path).startsWith(`${gone.path}>`),
      ),
  );
  const design = wholeDesign.filter(
    (element) => !omitted.some((gone) => isAbsent(element, gone)),
  );
  const everywhere = new Set(ignoreProperties);
  // An exception's `structure.ignore` names one element (its path), or that
  // element and everything inside it (`subtree`), and only those properties.
  // With `values` or `by` it accepts only those exact values or offsets.
  const exactly = (entry, design, app) =>
    (entry.values === undefined && entry.by === undefined) ||
    entry.values?.some((pair) => pair.design === design && pair.app === app) ||
    entry.by?.includes(Math.round((app - design) * 100) / 100);
  const ignored = {
    has: (property, path, design, app) =>
      everywhere.has(property) ||
      ignore.some(
        (entry) =>
          entry.properties.includes(property) &&
          (path === entry.path ||
            (entry.subtree && path?.startsWith(`${entry.path}>`))) &&
          exactly(entry, design, app),
      ),
  };
  const differences = [];
  let count = 0;
  const note = (difference) => {
    count += 1;
    if (differences.length < limit) differences.push(difference);
  };
  // An exception's `structure.elements` accepts a count difference only at
  // its exact counts. The shared elements are still compared pairwise below,
  // and then their paths must match too, so the extra elements must trail.
  // Cut scope (#415): a count exception applies only when both captures
  // select the same roots. When the design selects more roots than the app
  // (say a main section plus a footer), the root paths differ, so the gate
  // keeps reporting the count difference instead of waiving it.
  const roots = (side) =>
    [
      ...new Set(
        side.map((element) => String(element.path ?? "").split(">")[0]),
      ),
    ]
      .sort()
      .join("|");
  const sameRoots = roots(design) === roots(app);
  const acceptedCount =
    sameRoots &&
    elementCounts.some(
      (counts) => counts.design === design.length && counts.app === app.length,
    );
  if (design.length !== app.length && !acceptedCount) {
    note({
      index: -1,
      property: "element count",
      design: design.length,
      app: app.length,
    });
  }
  const length = Math.min(design.length, app.length);
  for (let index = 0; index < length; index += 1) {
    const left = design[index];
    const right = app[index];
    if ((acceptedCount || omitted.length > 0) && left.path !== right.path)
      note({
        index,
        path: left.path,
        property: "path",
        design: left.path,
        app: right.path,
      });
    for (const key of ["tag", "role", "text"]) {
      if (
        left[key] !== right[key] &&
        !ignored.has(key, left.path, left[key], right[key])
      ) {
        note({
          index,
          path: left.path,
          property: key,
          design: left[key],
          app: right[key],
        });
      }
    }
    for (const group of ["aria", "box", "style"]) {
      const keys = new Set([
        ...Object.keys(left[group] ?? {}),
        ...Object.keys(right[group] ?? {}),
      ]);
      for (const key of [...keys].sort()) {
        const property = `${group}.${key}`;
        const designValue = left[group]?.[key];
        const appValue = right[group]?.[key];
        if (
          designValue !== appValue &&
          !ignored.has(property, left.path, designValue, appValue)
        )
          note({
            index,
            path: left.path,
            property,
            design: designValue,
            app: appValue,
          });
      }
    }
  }
  return {
    match: count === 0,
    elements: { design: wholeDesign.length, app: app.length },
    differenceCount: count,
    differences,
  };
}

// ---------------------------------------------------------------------------
// Locked references

const APPROVAL_LINK =
  /^https:\/\/github\.com\/mbelinkie\/[\w.-]+\/(issues|pull)\/\d+#(issuecomment|discussion_r|pullrequestreview)-?\d+$/;

export function validateReferences(references) {
  invariant(
    references?.schemaVersion === 1,
    "references.json must have schemaVersion 1",
  );
  validateHashEntry("archive", references.archive);
  invariant(
    Array.isArray(references.archive.locations) &&
      references.archive.locations.length > 0,
    "the archive must name where it is kept",
  );
  invariant(
    isSafeRelativePath(references.handoff),
    "references.json must name the handoff note",
  );
  for (const [url, entry] of Object.entries(references.runtime ?? {})) {
    invariant(
      /^https:\/\//.test(url),
      `runtime mapping must be an https URL: ${url}`,
    );
    invariant(isSafeRelativePath(entry.path), `runtime path is unsafe: ${url}`);
    validateHashEntry(`runtime ${url}`, entry);
  }
  validateHashEntry("font", references.font);
  invariant(isSafeRelativePath(references.font.path), "font path is unsafe");
  const ids = new Set();
  invariant(
    Array.isArray(references.designs) && references.designs.length > 0,
    "references.json needs designs",
  );
  for (const design of references.designs) {
    invariant(
      typeof design.id === "string" && /^[a-z0-9][a-z0-9-]*$/.test(design.id),
      `bad design id: ${design.id}`,
    );
    invariant(!ids.has(design.id), `duplicate design id: ${design.id}`);
    ids.add(design.id);
    invariant(
      ["core", "feature"].includes(design.role),
      `${design.id}: role must be core or feature`,
    );
    invariant(
      design.accepted?.by === "Producer" &&
        APPROVAL_LINK.test(design.accepted?.link ?? ""),
      `${design.id}: acceptance needs the Producer and a link to the comment`,
    );
    invariant(
      Array.isArray(design.carries),
      `${design.id}: carries must be a list`,
    );
    if (design.role !== "core")
      invariant(
        design.carries.length === 0,
        `${design.id}: only a core design can carry another design`,
      );
    const { source } = design;
    invariant(
      source?.kind === "repo-files",
      `${design.id}: unknown source kind ${source?.kind}`,
    );
    invariant(isSafeRelativePath(source.root), `${design.id}: unsafe root`);
    invariant(
      Object.keys(source.files ?? {}).length > 0,
      `${design.id}: no files`,
    );
    for (const [name, entry] of Object.entries(source.files)) {
      invariant(isSafeRelativePath(name), `${design.id}: unsafe file ${name}`);
      validateHashEntry(`${design.id} ${name}`, entry);
    }
    invariant(
      Object.keys(design.entries ?? {}).length > 0,
      `${design.id}: needs at least one renderable entry`,
    );
    for (const [name, entry] of Object.entries(design.entries)) {
      invariant(
        Object.hasOwn(source.files, entry),
        `${design.id}: entry ${name} is not a locked file`,
      );
    }
  }
  for (const design of references.designs) {
    for (const carried of design.carries)
      invariant(
        ids.has(carried),
        `${design.id} carries unknown design ${carried}`,
      );
  }
  return references;
}

async function sha256File(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function checkFile(problems, label, file, expected) {
  let info;
  try {
    info = await stat(file);
  } catch {
    problems.push(`${label}: missing (${file})`);
    return;
  }
  if (!info.isFile()) problems.push(`${label}: not a regular file`);
  else if (info.size !== expected.size)
    problems.push(
      `${label}: size drift, expected ${expected.size}, found ${info.size}`,
    );
  else {
    const sha256 = await sha256File(file);
    if (sha256 !== expected.sha256)
      problems.push(
        `${label}: SHA-256 drift, expected ${expected.sha256}, found ${sha256}`,
      );
  }
}

/**
 * The handoff note's hash table: every row that names a file in backticks and
 * a SHA-256 in backticks. Rows for the same file must agree.
 */
export function parseHandoffHashes(markdown) {
  const hashes = new Map();
  const row = /^\|\s*(?:[^|`]*?)`([^`]+)`[^|]*\|\s*`([0-9a-f]{64})`\s*\|/;
  for (const line of markdown.split(/\r?\n/)) {
    const match = row.exec(line);
    if (!match) continue;
    const [, name, sha256] = match;
    const previous = hashes.get(name);
    invariant(
      previous === undefined || previous === sha256,
      `handoff note lists ${name} twice with different hashes`,
    );
    hashes.set(name, sha256);
  }
  return hashes;
}

/**
 * Every committed design file must be listed in the handoff note with the
 * same SHA-256 as references.json, and the bytes on disk must match it.
 */
export async function verifyReferences(
  references,
  { root = REPOSITORY_ROOT, archivePath } = {},
) {
  validateReferences(references);
  const problems = [];
  const checked = [];
  const handoff = parseHandoffHashes(
    await readFile(path.join(root, references.handoff), "utf8"),
  );
  for (const [url, entry] of Object.entries(references.runtime ?? {})) {
    await checkFile(
      problems,
      `runtime ${url}`,
      path.join(root, entry.path),
      entry,
    );
  }
  await checkFile(
    problems,
    "font",
    path.join(root, references.font.path),
    references.font,
  );
  if (archivePath)
    await checkFile(problems, "archive", archivePath, references.archive);
  for (const design of references.designs) {
    for (const [name, entry] of Object.entries(design.source.files)) {
      const noted = handoff.get(name);
      if (noted === undefined)
        problems.push(
          `${design.id} ${name}: not listed in ${references.handoff}`,
        );
      else if (noted !== entry.sha256)
        problems.push(
          `${design.id} ${name}: references.json says ${entry.sha256}, ${references.handoff} says ${noted}`,
        );
      await checkFile(
        problems,
        `${design.id} ${name}`,
        path.join(root, design.source.root, name),
        entry,
      );
    }
    checked.push(design.id);
  }
  return {
    pass: problems.length === 0,
    checked,
    archiveChecked: Boolean(archivePath),
    problems,
  };
}

// ---------------------------------------------------------------------------
// Region map and exception list

const STEP_ACTIONS = new Set([
  "click",
  "hover",
  "press",
  "focus",
  "select",
  "wait",
]);
/** App states the gate can open; scripts/visual-fidelity-capture.mjs opens each. */
export const APP_STATES = new Set([
  "home-few",
  "home-first-run",
  "home-many",
  "home-long-name",
  "home-viewer-row",
  "home-researcher-row",
  "home-load-failed",
  "home-rollout-gated",
  "home-members-popup",
  "new-blank",
  "new-empty-name",
  "new-name-taken",
  "new-create-failed",

  "signin-welcome",
  "signin-returning",
  "signin-failed",
  "signin-session-expired",
  "signin-unavailable",
  "onb-new-account",
  "onb-empty-name",
  "onb-no-project",
  "members-owner",
  "members-producer-view",
  "members-editor-view",
  "members-researcher-view",
  "members-viewer",
  "members-20",
  "members-long",
  "members-owner-long",
  "members-pending",
  "members-invite-sent",
  "members-no-account-admin",
  "members-no-account-producer",
  "members-make-producer",
  "members-remove",
  "members-self-demote",
  "members-leave",
  "members-owner-protected",
  "members-hand-ownership",
  "members-conflict",
  "members-first-invite",
  "members-open-to-join",

  "sources",
  "library",
  "source-video",
  "add",
  "add-file-desktop",
  "library-still",
  "library-audio",
  "library-unavailable",
  "library-export",
  "source-article",
  "source-page-workspace",
  "source-page-workspace-failed",
  "source-page-workspace-grouped-spotlight",
  "source-page-workspace-reviewed",
  "source-page-workspace-changed-since-review",
  "source-failed",
  "source-audio",
  "not-member",
  "new-project",
  "project-settings",
]);

const PAGE_WORKSPACE_PRESETS = new Set([
  "capture-failed",
  "grouped-spotlight",
  "reviewed",
  "changed-since-review",
]);

// Only the accepted r5 workspace entry has this preview prop interface. A
// mapping can name a fixture, never supply arbitrary props or executable code.
export function validatePageWorkspacePreset(
  label,
  preset,
  design,
  entry,
  authority,
) {
  if (preset === undefined) return;
  invariant(
    PAGE_WORKSPACE_PRESETS.has(preset) &&
      design === "research-pages-r5" &&
      entry === "page-workspace" &&
      authority === "research-pages-r5",
    `${label}: invalid Page workspace preset for ${design}/${entry}`,
  );
}

const MEMBERS_ROSTER_PRESETS = new Set([
  "members-20",
  "members-long",
  "members-owner-long",
  "members-pending",
]);

// The accepted r7 Project settings file keeps the approved roster presets and
// its own apply(name), but its State menu does not list them (#918). A mapping
// can only name the preset for its own app state, never supply code or data.
export function validateMembersRosterPreset(label, region) {
  const preset = region.design?.membersRosterPreset;
  if (preset === undefined) return;
  invariant(
    MEMBERS_ROSTER_PRESETS.has(preset) &&
      region.app?.state === preset &&
      region.id === "research.account." + preset &&
      region.authority === "tl1106-settings-r7" &&
      region.reference?.design === "tl1106-settings-r7" &&
      region.reference.entry === "default",
    `${label}: invalid Members roster preset`,
  );
}

function validateTarget(label, target) {
  invariant(
    target && typeof target === "object",
    `${label}: target must be an object`,
  );
  invariant(
    typeof target.selector === "string" ||
      (typeof target.role === "string" && typeof target.name === "string"),
    `${label}: target needs a selector, or a role and a name`,
  );
}

function validateStep(label, step) {
  invariant(
    STEP_ACTIONS.has(step?.action),
    `${label}: unknown action ${step?.action}`,
  );
  if (step.viewport)
    invariant(
      Object.hasOwn(VIEWPORTS, step.viewport),
      `${label}: unknown viewport ${step.viewport}`,
    );
  if (step.action === "press")
    invariant(typeof step.key === "string", `${label}: press needs a key`);
  // A design's own <select>, such as TL1104's state picker (RS-DF-10).
  if (step.action === "select")
    invariant(
      typeof step.value === "string" && step.value.length > 0,
      `${label}: select needs the option value`,
    );
  if (step.action === "wait") validateTarget(`${label} wait`, step.target);
  if (step.design !== undefined) validateTarget(`${label} design`, step.design);
  if (step.app !== undefined && step.app !== null)
    validateTarget(`${label} app`, step.app);
  if (step.target !== undefined) validateTarget(label, step.target);
}

/**
 * The scope-of-authority rule: a region is measured only against the design
 * that owns it. The rendering reference is that design, or a core design that
 * carries it unchanged. A feature design carries nothing.
 */
export function validateRegionMap(map, references) {
  invariant(map?.schemaVersion === 1, "regions.json must have schemaVersion 1");
  invariant(Array.isArray(map.regions), "regions.json needs a regions list");
  const designs = new Map(
    references.designs.map((design) => [design.id, design]),
  );
  const ids = new Set();
  for (const region of map.regions) {
    const label = `region ${region.id}`;
    invariant(
      typeof region.id === "string" && /^[a-z0-9][a-z0-9.-]*$/.test(region.id),
      `bad region id: ${region.id}`,
    );
    invariant(!ids.has(region.id), `duplicate region id: ${region.id}`);
    ids.add(region.id);
    invariant(
      ["region", "overview"].includes(region.kind),
      `${label}: kind must be region or overview`,
    );
    invariant(
      ["pending", "locked"].includes(region.status),
      `${label}: status must be pending or locked`,
    );
    const authority = designs.get(region.authority);
    invariant(
      authority,
      `${label}: authority ${region.authority} is not an accepted design`,
    );
    const reference = designs.get(region.reference?.design);
    invariant(
      reference,
      `${label}: unknown reference design ${region.reference?.design}`,
    );
    invariant(
      reference.id === authority.id || reference.carries.includes(authority.id),
      `${label}: scope of authority: ${reference.id} does not own or carry ${authority.id}`,
    );
    invariant(
      Object.hasOwn(reference.entries, region.reference.entry),
      `${label}: ${reference.id} has no renderable entry ${region.reference.entry}`,
    );
    if (region.kind === "overview") {
      invariant(
        region.status === "pending",
        `${label}: an overview spans several regions and can never be locked`,
      );
    }
    invariant(
      Array.isArray(region.viewports) && region.viewports.length > 0,
      `${label}: needs viewports`,
    );
    const allowed = reference.viewports ?? Object.keys(VIEWPORTS);
    for (const viewport of region.viewports) {
      invariant(
        Object.hasOwn(VIEWPORTS, viewport),
        `${label}: unknown viewport ${viewport}`,
      );
      invariant(
        allowed.includes(viewport),
        `${label}: ${reference.id} was not designed at ${viewport}`,
      );
    }
    invariant(
      region.design && typeof region.design === "object",
      `${label}: needs a design side`,
    );
    validatePageWorkspacePreset(
      label,
      region.design.pageWorkspacePreset,
      reference.id,
      region.reference.entry,
      region.authority,
    );
    validateMembersRosterPreset(label, region);
    // #1009: r5 adds the Source view strip above the same locked r14 body.
    // Reflow only those two design frames; never crop or resize the app.
    if (region.design.frameHeight !== undefined) {
      const heights = region.design.frameHeight;
      invariant(
        region.kind === "region" &&
          region.status === "locked" &&
          region.authority === "research-r14" &&
          reference.id === region.authority &&
          region.reference.entry === "review" &&
          [
            "research.source.web-page.article",
            "research.source.web-page.failed",
          ].includes(region.id) &&
          region.app?.contentViewport === undefined &&
          region.viewports.length === 2 &&
          heights &&
          typeof heights === "object" &&
          !Array.isArray(heights) &&
          Object.keys(heights).length === 2 &&
          heights["1280x800"] === 737.9375 &&
          heights["1024x768"] === 701.9375 &&
          ["1280x800", "1024x768"].every(
            (viewport) =>
              region.viewports.includes(viewport) &&
              regionAt(region, viewport).design.frame ===
                `#F${viewport.split("x")[0]}`,
          ),
        `${label}: frameHeight requires the two approved r14 web-page lock heights`,
      );
    }
    // A floating panel's rounded corners show the page behind it, which is not
    // part of the panel. This blanks that page on both sides; it masks nothing
    // of the panel. Only the r7 Members panels (#735) and the explicitly
    // approved session-expired notice (#1077) may use it.
    if (region.plainBackdrop !== undefined)
      invariant(
        region.plainBackdrop === true &&
          ((region.authority === "tl1106-settings-r7" &&
            region.id.startsWith("research.account.members-") &&
            region.design.selector === '[data-pop="settings"]' &&
            region.app?.selector === '[data-pop="settings"]') ||
            (region.id === "research.account.signin-session-expired" &&
              region.authority === "tl1104-shell-r2" &&
              region.design.selector === '[data-notice="expired"]' &&
              region.app?.selector === '[data-notice="expired"]')),
        `${label}: plainBackdrop requires an r7 Members settings panel or the approved expiry notice`,
      );
    // The four full-page sign-in comparisons represent browser content, not TL1104's
    // simulated desktop chrome. Do not allow this layout mode to silently
    // change any other region or to compare against a reduced app viewport.
    if (region.design.browserViewport !== undefined) {
      const state = region.app?.state;
      invariant(
        region.design.browserViewport === true &&
          region.kind === "region" &&
          region.authority === reference.id &&
          reference.id === "tl1104-shell-r2-research-848" &&
          region.reference.entry === "default" &&
          [
            "signin-welcome",
            "signin-returning",
            "signin-failed",
            "signin-unavailable",
          ].includes(state) &&
          region.id === `research.account.${state}` &&
          region.app.selector === "[data-signin]" &&
          region.app.contentViewport === undefined &&
          region.viewports.every((viewport) => {
            const { design } = regionAt(region, viewport);
            return (
              design.frame === "[data-frame]" &&
              design.selector === "[data-signin]"
            );
          }),
        `${label}: browserViewport requires a full TL1104 sign-in comparison`,
      );
    }
    if (region.id === "research.account.signin-session-expired") {
      invariant(
        region.kind === "region" &&
          region.authority === "tl1104-shell-r2" &&
          reference.id === region.authority &&
          region.reference.entry === "default" &&
          region.app?.state === "signin-session-expired" &&
          region.app.selector === '[data-notice="expired"]' &&
          region.app.contentViewport === undefined &&
          region.design.browserViewport === undefined &&
          region.viewports.length === 2 &&
          ["1280x800", "1024x768"].every((size) =>
            region.viewports.includes(size),
          ) &&
          region.viewports.every((viewport) => {
            const { design } = regionAt(region, viewport);
            return (
              design.frame === "[data-frame]" &&
              design.selector === '[data-notice="expired"]'
            );
          }),
        `${label}: #772 requires the expiry notice at both nominal viewports`,
      );
    }
    // Selector and setup may be given per viewport, as in the state book, for
    // a design that shows each width in its own frame (the r14 review page).
    for (const viewport of region.viewports) {
      const { design } = regionAt(region, viewport);
      invariant(
        validSelector(design.selector),
        `${label}: design selector must be a string, a list of strings, or null for the window`,
      );
      invariant(
        Array.isArray(design.setup ?? []),
        `${label} ${viewport}: design setup must be a list`,
      );
      for (const step of design.setup ?? [])
        validateStep(`${label} design setup`, step);
      // The frame that stands for the app's window on a page that shows
      // several (the r14 review page). The gate moves it to a whole pixel.
      invariant(
        design.frame === undefined || typeof design.frame === "string",
        `${label} ${viewport}: design frame must be a selector`,
      );
    }
    if (region.app !== null) {
      invariant(
        region.app && APP_STATES.has(region.app.state),
        `${label}: app side needs a known state (${[...APP_STATES].join(", ")}) or null`,
      );
      invariant(
        validSelector(region.app.selector ?? null),
        `${label}: app selector must be a string, a list of strings, or null for the window`,
      );
      if (region.app.contentViewport !== undefined) {
        const sizes = region.app.contentViewport;
        invariant(
          region.kind === "region" &&
            region.viewports.every(
              (viewport) =>
                typeof regionAt(region, viewport).design.frame === "string",
            ),
          `${label}: app contentViewport requires a named design frame region`,
        );
        invariant(
          sizes &&
            typeof sizes === "object" &&
            !Array.isArray(sizes) &&
            Object.keys(sizes).length === region.viewports.length &&
            region.viewports.every((viewport) =>
              Object.hasOwn(sizes, viewport),
            ),
          `${label}: app contentViewport needs exactly each declared viewport`,
        );
        for (const viewport of region.viewports) {
          const size = sizes[viewport];
          const nominal = VIEWPORTS[viewport];
          invariant(
            size &&
              typeof size === "object" &&
              !Array.isArray(size) &&
              Object.keys(size).length === 2 &&
              Object.hasOwn(size, "width") &&
              Object.hasOwn(size, "height") &&
              Number.isSafeInteger(size.width) &&
              size.width > 0 &&
              size.width <= nominal.width &&
              Number.isSafeInteger(size.height) &&
              size.height > 0 &&
              size.height <= nominal.height,
            `${label} ${viewport}: invalid app contentViewport size`,
          );
        }
      }
      for (const step of region.app.setup ?? [])
        validateStep(`${label} app setup`, step);
    }
    if (region.status === "locked") {
      invariant(
        region.app !== null,
        `${label}: a locked region must have an app side`,
      );
      invariant(
        allowed.every((viewport) => region.viewports.includes(viewport)),
        `${label}: a locked region must cover every viewport its design has`,
      );
    }
    for (const route of region.routes ?? []) {
      invariant(
        typeof route.name === "string" &&
          Array.isArray(route.steps) &&
          route.steps.length > 0,
        `${label}: a route needs a name and steps`,
      );
      for (const step of route.steps)
        validateStep(`${label} route ${route.name}`, step);
    }
  }
  return map;
}

/** Every accepted difference needs the Producer's recorded approval, linked. */
export function validateExceptions(list, map) {
  invariant(
    list?.schemaVersion === 1,
    "exceptions.json must have schemaVersion 1",
  );
  invariant(
    Array.isArray(list.exceptions),
    "exceptions.json needs an exceptions list",
  );
  const regions = new Set(map.regions.map((region) => region.id));
  const ids = new Set();
  for (const exception of list.exceptions) {
    const label = `exception ${exception.id}`;
    invariant(
      typeof exception.id === "string" && !ids.has(exception.id),
      `${label}: needs a unique id`,
    );
    ids.add(exception.id);
    invariant(
      exception.applies === undefined ||
        (Array.isArray(exception.applies) &&
          exception.applies.length > 0 &&
          exception.region === undefined),
      `${label}: applies is a non-empty list, used instead of region`,
    );
    invariant(
      typeof exception.difference === "string" &&
        exception.difference.length > 0,
      `${label}: say exactly what differs`,
    );
    invariant(
      typeof exception.reason === "string" && exception.reason.length > 0,
      `${label}: needs a reason`,
    );
    invariant(
      exception.approval?.by === "Producer",
      `${label}: needs the Producer's approval`,
    );
    invariant(
      APPROVAL_LINK.test(exception.approval?.link ?? ""),
      `${label}: the approval needs a link to the Producer's comment`,
    );
    for (const part of exceptionParts(exception))
      validateExceptionPart(label, part, regions);
  }
  return list;
}

/**
 * Where an accepted difference applies: its own region (and viewport, masks)
 * or, for one difference that spans several regions, each entry of `applies`.
 */
function exceptionParts(exception) {
  return exception.applies ?? [exception];
}

function validateExceptionPart(exceptionLabel, part, regions) {
  const label = `${exceptionLabel} (${part.region} ${part.viewport ?? "both sizes"})`;
  invariant(
    regions.has(part.region),
    `${label}: unknown region ${part.region}`,
  );
  if (part.viewport !== undefined)
    invariant(
      Object.hasOwn(VIEWPORTS, part.viewport),
      `${label}: unknown viewport ${part.viewport}`,
    );
  for (const rectangle of part.pixels?.rectangles ?? []) {
    invariant(
      ["x", "y", "width", "height"].every(
        (key) => Number.isSafeInteger(rectangle[key]) && rectangle[key] >= 0,
      ),
      `${label}: rectangles need whole-pixel x, y, width and height`,
    );
  }
  for (const property of part.structure?.ignoreProperties ?? []) {
    invariant(
      typeof property === "string",
      `${label}: ignoreProperties must be strings`,
    );
  }
  for (const entry of part.structure?.ignore ?? []) {
    invariant(
      typeof entry.path === "string" &&
        entry.path.length > 0 &&
        Array.isArray(entry.properties) &&
        entry.properties.length > 0 &&
        entry.properties.every((property) => typeof property === "string") &&
        (entry.subtree === undefined || typeof entry.subtree === "boolean"),
      `${label}: structure.ignore needs a path and its properties`,
    );
    // Exact forms: one property, and either its design/app pairs or its offsets.
    const { values, by } = entry;
    if (values === undefined && by === undefined) continue;
    invariant(
      entry.properties.length === 1 &&
        (values === undefined) !== (by === undefined) &&
        (values
          ? Array.isArray(values) &&
            values.length > 0 &&
            values.every(
              (pair) =>
                ["string", "number"].includes(typeof pair?.design) &&
                typeof pair.app === typeof pair.design,
            )
          : Array.isArray(by) && by.length > 0 && by.every(Number.isFinite)),
      `${label}: structure.ignore values or by needs one property and its exact values`,
    );
  }
  if (part.size !== undefined) {
    const whole = (box) =>
      Number.isSafeInteger(box?.width) &&
      box.width > 0 &&
      Number.isSafeInteger(box?.height) &&
      box.height > 0;
    invariant(
      part.viewport !== undefined &&
        whole(part.size.design) &&
        whole(part.size.app),
      `${label}: size needs a viewport and both sides' exact whole-pixel sizes`,
    );
  }
  const elements = part.structure?.elements;
  if (elements !== undefined) {
    const count = (value) => Number.isSafeInteger(value) && value >= 0;
    invariant(
      count(elements?.design) &&
        count(elements?.app) &&
        elements.design !== elements.app,
      `${label}: structure.elements needs both sides' exact, different element counts`,
    );
  }
  for (const gone of part.structure?.absent ?? [])
    invariant(
      ["path", "tag", "text", "label"].every(
        (key) => typeof gone?.[key] === "string" && gone[key].length > 0,
      ),
      `${label}: structure.absent needs one control's exact path, tag, text and label`,
    );
}

export function exceptionsFor(list, regionId, viewport) {
  const applying = list.exceptions.filter((exception) =>
    exceptionParts(exception).some(
      (part) =>
        part.region === regionId &&
        (!part.viewport || part.viewport === viewport),
    ),
  );
  const matching = list.exceptions.flatMap((exception) =>
    exceptionParts(exception).filter(
      (part) =>
        part.region === regionId &&
        (!part.viewport || part.viewport === viewport),
    ),
  );
  return {
    rectangles: matching.flatMap(
      (exception) => exception.pixels?.rectangles ?? [],
    ),
    ignoreProperties: matching.flatMap(
      (exception) => exception.structure?.ignoreProperties ?? [],
    ),
    ignore: matching.flatMap((exception) => exception.structure?.ignore ?? []),
    sizes: matching.flatMap((exception) =>
      exception.size ? [exception.size] : [],
    ),
    elementCounts: matching.flatMap((exception) =>
      exception.structure?.elements ? [exception.structure.elements] : [],
    ),
    absent: matching.flatMap((exception) => exception.structure?.absent ?? []),
    ids: applying.map((exception) => exception.id),
  };
}

/**
 * Runs the app side of one region. A failure to reach or capture it (a
 * renamed selector, a crashed page) is reported in the result rather than
 * thrown, so a pending region stays report-only; blockingFailures still fails
 * a locked one.
 */
export async function captureAppSide(measure) {
  try {
    return await measure();
  } catch (error) {
    const message = (
      error instanceof Error ? error.message : String(error)
    ).split("\n")[0];
    return {
      measured: false,
      pass: false,
      captureFailed: true,
      reason: `app side could not be captured: ${message}`,
    };
  }
}

/**
 * Which failures block. Pending regions only report; a locked region must
 * match at every level; full-browser sign-in captures must also establish
 * their nominal geometry even when pending. Design-versus-itself must be exact everywhere, or
 * the measurement itself cannot be trusted.
 */
export function blockingFailures(results) {
  const failures = [];
  for (const result of results) {
    const where = `${result.region} at ${result.viewport}`;
    if (!result.selfCheck.pass)
      failures.push(
        `${where}: the design does not render the same every time (${result.selfCheck.summary})`,
      );
    if (result.requireNominalAppGeometry) {
      const { width, height } = VIEWPORTS[result.viewport];
      const pixels = result.app?.pixels;
      if (
        result.app?.measured !== true ||
        pixels?.geometryMatch !== true ||
        pixels.width !== width ||
        pixels.height !== height
      ) {
        failures.push(
          `${where}: nominal app geometry ${width}×${height} was not measured (${result.app?.reason ?? result.app?.summary ?? "missing or incorrect capture"})`,
        );
      }
    }
    if (result.status === "locked" && !result.app?.pass) {
      failures.push(
        result.app?.captureFailed
          ? `${where}: locked region: ${result.app.reason}`
          : `${where}: locked region no longer matches its design`,
      );
    }
  }
  return failures;
}

/**
 * A region's selector: null for the window, one CSS selector, or a list of
 * them for a region made of several blocks (each its selector's first match,
 * read as one region: their joint box, structure and accessibility).
 */
function validSelector(selector) {
  if (selector === null || typeof selector === "string") return true;
  return (
    Array.isArray(selector) &&
    selector.length > 0 &&
    selector.every((entry) => typeof entry === "string")
  );
}

/** A value given once for every viewport, or as an object keyed by viewport. */
function perViewport(value, viewport) {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value[viewport];
  return value;
}

/** Browser content size, not the review harness or nominal design frame. */
export function appContentViewport(region, viewport) {
  const nominal = VIEWPORTS[viewport];
  invariant(nominal, `unknown viewport ${viewport}`);
  if (region.app?.contentViewport !== undefined) {
    const size = region.app.contentViewport[viewport];
    invariant(
      size,
      `region ${region.id}: missing app contentViewport for ${viewport}`,
    );
    return { width: size.width, height: size.height };
  }
  return { width: nominal.width, height: nominal.height };
}

/** A region's design side at one viewport (selector and setup resolved). */
export function regionAt(region, viewport) {
  const design = {
    ...region.design,
    selector: perViewport(region.design.selector, viewport),
    setup: perViewport(region.design.setup, viewport),
  };
  if (region.design.frame !== undefined)
    design.frame = perViewport(region.design.frame, viewport);
  if (region.design.frameHeight !== undefined)
    design.frameHeight = perViewport(region.design.frameHeight, viewport);
  return { ...region, design };
}

/**
 * The reference state book (RS-DF-02, #250): every named design state, reached
 * with the design's own controls. Each state becomes one pending overview
 * region per viewport, `state.<id>.<viewport>`, so the gate renders it like
 * any other region (every render must equal the first) and measures the app
 * state that reproduces it, if there is one.
 */
export function stateBookRegions(book, references) {
  invariant(book?.schemaVersion === 1, "states.json must have schemaVersion 1");
  invariant(Array.isArray(book.states), "states.json needs a states list");
  const designs = new Map(
    references.designs.map((design) => [design.id, design]),
  );
  const ids = new Set();
  const regions = [];
  for (const state of book.states) {
    const label = `state ${state.id}`;
    invariant(
      typeof state.id === "string" && /^[a-z0-9][a-z0-9.-]*$/.test(state.id),
      `bad state id: ${state.id}`,
    );
    invariant(!ids.has(state.id), `duplicate state id: ${state.id}`);
    ids.add(state.id);
    for (const field of ["screen", "name"])
      invariant(
        typeof state[field] === "string" && state[field].length > 0,
        `${label}: needs a ${field}`,
      );
    const design = designs.get(state.design);
    invariant(design, `${label}: ${state.design} is not an accepted design`);
    invariant(
      Object.hasOwn(design.entries, state.entry),
      `${label}: ${design.id} has no renderable entry ${state.entry}`,
    );
    invariant(
      state.governing === design.id || design.carries.includes(state.governing),
      `${label}: scope of authority: ${design.id} does not own or carry ${state.governing}`,
    );
    validatePageWorkspacePreset(
      label,
      state.pageWorkspacePreset,
      design.id,
      state.entry,
      state.governing,
    );
    invariant(
      Array.isArray(state.region) &&
        state.region.length > 0 &&
        state.region.every(
          (ticket) =>
            /^RS-DF-\d+$/.test(ticket) ||
            (ticket === "DF-66" &&
              state.design === "tl1104-shell-r2" &&
              /^tl1104\.(home-|new-)/.test(state.id)),
        ),
      `${label}: region must list the RS-DF tickets whose regions it shows`,
    );
    invariant(
      state.app === null || APP_STATES.has(state.app),
      `${label}: app must be a known state (${[...APP_STATES].join(", ")}) or null`,
    );
    invariant(
      Array.isArray(state.viewports) && state.viewports.length > 0,
      `${label}: needs viewports`,
    );
    invariant(
      state.alignFrame === undefined || typeof state.alignFrame === "boolean",
      `${label}: alignFrame must be a boolean`,
    );
    for (const viewport of state.viewports) {
      invariant(
        Object.hasOwn(VIEWPORTS, viewport),
        `${label}: unknown viewport ${viewport}`,
      );
      const frame = perViewport(state.frame, viewport);
      invariant(
        frame === null || typeof frame === "string",
        `${label} ${viewport}: frame must be a selector, or null for the window`,
      );
      invariant(
        !state.alignFrame || typeof frame === "string",
        `${label} ${viewport}: alignFrame requires a frame selector`,
      );
      const setup = perViewport(state.setup, viewport);
      invariant(
        Array.isArray(setup),
        `${label} ${viewport}: needs a setup list`,
      );
      for (const step of setup) validateStep(`${label} ${viewport}`, step);
      regions.push({
        id: `state.${state.id}.${viewport}`,
        kind: "overview",
        status: "pending",
        authority: state.governing,
        reference: { design: design.id, entry: state.entry },
        viewports: [viewport],
        design: {
          selector: frame,
          setup,
          // Match the named region's pixel grid for opted-in review frames.
          ...(state.alignFrame ? { frame } : {}),
          ...(state.window ? { window: state.window } : {}),
          ...(state.pageWorkspacePreset !== undefined
            ? { pageWorkspacePreset: state.pageWorkspacePreset }
            : {}),
        },
        app: state.app ? { state: state.app, selector: null, setup: [] } : null,
        routes: [],
        state: {
          id: state.id,
          screen: state.screen,
          name: state.name,
          region: state.region,
        },
      });
    }
  }
  return regions;
}

export async function loadJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

export async function loadFidelityInputs(root = REPOSITORY_ROOT) {
  const directory = path.join(root, FIDELITY_DIRECTORY);
  const references = validateReferences(
    await loadJson(path.join(directory, "references.json")),
  );
  const regions = validateRegionMap(
    await loadJson(path.join(directory, "regions.json")),
    references,
  );
  const stateRegions = stateBookRegions(
    await loadJson(path.join(directory, "states.json")),
    references,
  );
  // The expanded states go through the same region checks, ids included.
  validateRegionMap(
    { schemaVersion: 1, regions: [...regions.regions, ...stateRegions] },
    references,
  );
  regions.regions.push(...stateRegions);
  const exceptions = validateExceptions(
    await loadJson(path.join(directory, "exceptions.json")),
    regions,
  );
  return { references, regions, exceptions };
}

/**
 * The region and viewport pairs one gate run measures, in run order: every
 * viewport in turn, regions in map order. `shard` ("1/2") keeps one contiguous
 * part, so the parts together are the full list exactly once.
 */
export function selectPairs(
  regions,
  { onlyRegions, onlyViewports, shard } = {},
) {
  const pairs = Object.keys(VIEWPORTS)
    .filter((viewport) => !onlyViewports || onlyViewports.includes(viewport))
    .flatMap((viewport) =>
      regions
        .filter(
          (region) =>
            region.viewports.includes(viewport) &&
            (!onlyRegions || onlyRegions.includes(region.id)),
        )
        .map((region) => ({ region: region.id, viewport })),
    );
  if (shard === undefined) return pairs;
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard);
  invariant(
    match && Number(match[1]) <= Number(match[2]),
    `--shard must look like 1/2, got ${shard}`,
  );
  const [part, count] = [Number(match[1]), Number(match[2])];
  return pairs.slice(
    Math.floor(((part - 1) * pairs.length) / count),
    Math.floor((part * pairs.length) / count),
  );
}

// ---------------------------------------------------------------------------
// Command line

function parseArgs(argv) {
  const command = argv[0];
  const values = {};
  for (let index = 1; index < argv.length; index += 1) {
    const key = argv[index];
    invariant(
      key?.startsWith("--"),
      `invalid argument near ${key || "end of command"}`,
    );
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--"))
      values[key.slice(2)] = true;
    else {
      values[key.slice(2)] = next;
      index += 1;
    }
  }
  return { command, values };
}

async function main() {
  const { command, values } = parseArgs(process.argv.slice(2));
  if (command === "verify") {
    const references = await loadJson(
      path.join(REPOSITORY_ROOT, FIDELITY_DIRECTORY, "references.json"),
    );
    const result = await verifyReferences(references, {
      archivePath:
        typeof values.archive === "string"
          ? path.resolve(values.archive)
          : undefined,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    invariant(
      result.pass,
      `locked design references failed their hash check:\n${result.problems.join("\n")}`,
    );
    return;
  }
  if (command === "gate") {
    const { runGate } = await import("./visual-fidelity-capture.mjs");
    process.exitCode = await runGate({
      evidencePath: path.resolve(
        typeof values.evidence === "string" ? values.evidence : "out/fidelity",
      ),
      onlyRegions:
        typeof values.region === "string"
          ? values.region.split(",")
          : undefined,
      onlyViewports:
        typeof values.viewport === "string"
          ? values.viewport.split(",")
          : undefined,
      shard: values.shard,
      skipApp: values["no-app"] === true,
      retainStructures: values["retain-structures"] === true,
    });
    return;
  }
  throw new Error(
    "usage: visual-fidelity.mjs <verify [--archive zip] | gate [--evidence dir] [--region ids] [--viewport ids] [--shard n/total] [--no-app] [--retain-structures]>",
  );
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
