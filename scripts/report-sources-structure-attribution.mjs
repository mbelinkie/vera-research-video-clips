import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { compareStructure } from "./visual-fidelity.mjs";

export const REGIONS = [
  "research.sources.list.desktop",
  "research.sources.list.web",
];
export const VIEWPORTS = ["1280x800", "1024x768"];

// Stable IDs correspond to the tables in design/fidelity/sources-list-attribution.md.
// Ordinary reports support only the three narrow observations below; every
// other cause requires independently saved structures and corroboration.
export const CAUSES = [
  "offset-faq-note",
  "offset-hearing-poster",
  "offset-hearing-note-moment",
  "offset-shade-note",
  "offset-thermal-map",
  "element-count",
  "scroll-heights",
  "frame-gutters",
  "row-width-columns-hide",
  "final-title-wrap",
  "missing-why",
  "missing-moments",
  "shorter-stacks-rows",
  "later-row-movement",
  "missing-status-badges",
  "photo-essay-text-pending",
  "hearing-poster",
  "thermal-map-icon",
  "hearing-duration",
  "ortiz-duration",
  "subscriber-only",
  "image-dimensions",
  "spanish-captions",
  "empty-library-wording",
  "library-totals",
  "unexplained",
];

const record = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const natural = (value) => Number.isSafeInteger(value) && value >= 0;
const nonempty = (value) =>
  typeof value === "string" && value.trim().length > 0;
const scalar = (value) =>
  value === undefined ||
  typeof value === "string" ||
  typeof value === "boolean" ||
  Number.isFinite(value);
const pairKey = (region, viewport) => JSON.stringify([region, viewport]);

export function validateStructure(
  structure,
  label = "structure",
  exceptions = [],
) {
  assert.ok(record(structure), label + ": missing structure");
  const { match, elements, differenceCount, differences } = structure;
  assert.ok(natural(differenceCount), label + ": invalid differenceCount");
  assert.ok(Array.isArray(differences), label + ": missing differences");
  assert.ok(
    differences.length <= differenceCount,
    label + ": examples exceed total",
  );
  assert.equal(match, differenceCount === 0, label + ": inconsistent match");

  // compareCaptures emits this special shape when either capture root is
  // missing, including when both are missing. It has no element counts.
  if (differences.some((d) => d?.property === "region root")) {
    const d = differences[0];
    assert.ok(
      differenceCount === 1 &&
        differences.length === 1 &&
        record(d) &&
        d.property === "region root" &&
        typeof d.design === "boolean" &&
        typeof d.app === "boolean" &&
        !(d.design && d.app) &&
        !Object.hasOwn(d, "index") &&
        !Object.hasOwn(d, "path") &&
        elements === undefined,
      label + ": invalid missing region root",
    );
    return structure;
  }

  assert.ok(
    record(elements) && natural(elements.design) && natural(elements.app),
    label + ": invalid element counts",
  );
  const seen = new Set();
  for (const d of differences) {
    assert.ok(
      record(d) && nonempty(d.property),
      label + ": invalid difference",
    );
    if (d.property === "element count") {
      assert.equal(d.index, -1, label + ": invalid count index");
      assert.equal(d.design, elements.design, label + ": invalid design count");
      assert.equal(d.app, elements.app, label + ": invalid app count");
      assert.notEqual(d.design, d.app, label + ": equal element counts");
      assert.ok(!Object.hasOwn(d, "path"), label + ": invalid count path");
    } else {
      assert.ok(
        natural(d.index) &&
          d.index < Math.min(elements.design, elements.app) &&
          nonempty(d.path),
        label + ": invalid index/path",
      );
      // JSON serialization omits undefined sides, but an explicit null or
      // object is not a scalar emitted by the collector/comparator.
      assert.ok(
        scalar(d.design) && scalar(d.app),
        label + ": invalid difference value",
      );
      assert.notEqual(d.design, d.app, label + ": equal values");
    }
    const key = JSON.stringify([d.index, d.property]);
    assert.ok(!seen.has(key), label + ": duplicate index/property");
    seen.add(key);
  }
  if (elements.design !== elements.app && exceptions.length === 0) {
    assert.ok(
      differenceCount > 0,
      label + ": unequal element counts without difference",
    );
    if (differences.length > 0)
      assert.equal(
        differences[0].property,
        "element count",
        label + ": missing leading element count",
      );
  }
  return structure;
}

function classifyReportExample(d, exceptions) {
  if (d.property === "element count") return "element-count";
  // Default regions have a single div root. These are observed geometry
  // patterns, not proof of the historical mechanism or an offset elsewhere.
  if (
    exceptions.length === 0 &&
    d.index === 0 &&
    d.path === "div" &&
    Number.isFinite(d.design) &&
    Number.isFinite(d.app)
  ) {
    if (d.property === "box.height" && d.app > d.design)
      return "scroll-heights";
    if (d.property === "box.width" && d.design - d.app === 16)
      return "frame-gutters";
  }
  return "unexplained";
}

export function summarizeStructure(
  structure,
  {
    label = "structure",
    exceptions = [],
    entries = structure?.differences,
    classify = (d) => classifyReportExample(d, exceptions),
  } = {},
) {
  validateStructure(structure, label, exceptions);
  assert.ok(
    Array.isArray(entries) &&
      entries.length >= structure.differences.length &&
      entries.length <= structure.differenceCount,
    label + ": invalid coverage",
  );
  const counts = Object.fromEntries(CAUSES.map((cause) => [cause, 0]));
  const unknownExamples = [];
  for (const d of entries) {
    const cause = classify(d);
    assert.ok(Object.hasOwn(counts, cause), label + ": invalid cause");
    counts[cause]++;
    if (cause === "unexplained" && unknownExamples.length < 40)
      unknownExamples.push(d);
  }
  const unretained = structure.differenceCount - entries.length;
  const unexplainedRetained = counts.unexplained;
  counts.unexplained += unretained;
  assert.equal(
    Object.values(counts).reduce((a, b) => a + b, 0),
    structure.differenceCount,
    label + ": lost or double-counted differences",
  );
  return {
    reportedTotal: structure.differenceCount,
    retained: structure.differences.length,
    analyzed: entries.length,
    coverage: unretained === 0 ? "complete" : "partial",
    unretained,
    unexplainedRetained,
    counts,
    unknownExamples,
  };
}

// The collector stores paths and own text, not CSS selectors or title
// attributes. Validate the actual serialized shape before comparing arrays.
const parent = (p) => (p.includes(">") ? p.slice(0, p.lastIndexOf(">")) : "");
const within = (p, root) => p === root || p.startsWith(root + ">");
const json = (v) => JSON.parse(JSON.stringify(v));

function validateArray(elements, label) {
  assert.ok(
    Array.isArray(elements) && elements.length > 0,
    label + ": missing array",
  );
  const byPath = new Map();
  const lastChild = new Map();
  const open = [];
  for (const [index, e] of elements.entries()) {
    assert.ok(
      record(e) &&
        nonempty(e.path) &&
        nonempty(e.tag) &&
        typeof e.role === "string" &&
        typeof e.text === "string" &&
        record(e.aria) &&
        Object.entries(e.aria).every(
          ([k, v]) => k.startsWith("aria-") && typeof v === "string",
        ) &&
        record(e.style) &&
        Object.values(e.style).every((v) => typeof v === "string") &&
        record(e.box) &&
        Object.keys(e.box).length === 4 &&
        ["x", "y", "width", "height"].every((k) => Number.isFinite(e.box[k])) &&
        e.box.width >= 0 &&
        e.box.height >= 0,
      label + ": invalid element at " + index,
    );
    assert.ok(!byPath.has(e.path), label + ": duplicate path " + e.path);
    if (index === 0) {
      assert.equal(e.path, e.tag, label + ": expected single root");
    } else {
      const p = parent(e.path);
      const segment = e.path.slice(p.length + 1);
      const match = /^([^>:]+):(0|[1-9][0-9]*)$/.exec(segment);
      assert.ok(
        p && match && match[1] === e.tag && natural(Number(match[2])),
        label + ": invalid path " + e.path,
      );
      while (open.length && open.at(-1) !== p) open.pop();
      assert.equal(
        open.at(-1),
        p,
        label + ": invalid preorder/parent " + e.path,
      );
      const ordinal = Number(match[2]);
      assert.ok(
        ordinal > (lastChild.get(p) ?? -1),
        label + ": invalid sibling order " + e.path,
      );
      lastChild.set(p, ordinal);
    }
    open.push(e.path);
    byPath.set(e.path, { element: e, index });
  }
  return byPath;
}

const child = (elements, root, index) =>
  elements.find((e) => parent(e.path) === root && e.path.endsWith(":" + index));
const subtree = (elements, root) =>
  root ? elements.filter((e) => within(e.path, root.path)) : [];
const words = (elements, root) =>
  subtree(elements, root)
    .map((e) => e.text)
    .filter(Boolean)
    .join(" ");
const titleAt = (elements, row) => {
  const stack = child(elements, row.path, 1);
  const heading = stack && child(elements, stack.path, 0);
  const button = heading && child(elements, heading.path, 0);
  return button?.tag === "button" ? words(elements, button) : "";
};

function listRows(elements) {
  const lists = elements.filter(
    (e) => e.role === "list" && e.aria["aria-label"] === "Sources",
  );
  if (lists.length !== 1) return null;
  const list = lists[0];
  const rows = elements.filter(
    (e) => e.role === "listitem" && parent(e.path) === list.path,
  );
  const titles = rows.map((row) => titleAt(elements, row));
  if (
    !rows.length ||
    titles.some((t) => !t) ||
    new Set(titles).size !== rows.length
  )
    return null;
  return { list, rows, titles };
}

const FAQ = "Heat advisory FAQ: when Northfield opens cooling centers";
const HEARING =
  "City council budget hearing on street-tree maintenance, watering contracts and cooling-center hours (Session 2 of 3)";
const SHADE = "The block where the shade came back";
const PHOTO_ESSAY = "Photo essay: Fairmount after the planting";
const THERMAL = "Thermal map, Fairmount block, July.png";
const ORTIZ = "Interview, Dr. Lena Ortiz (raw).m4a";
const SUBSCRIBER = "Council trims the street-tree watering contract by a third";
const SPANISH = "Entrevista sobre olas de calor urbano";
const FINAL =
  "Cooling cities with reflective roofs: what four blocks of street measurements taught us about canopy, pavement and cooling-center hours";
const geometry = (d) => d.property.startsWith("box.");
const widthOrText = (d) => d.property === "box.width" || d.property === "text";

function rowParts(elements, row) {
  const thumb = child(elements, row.path, 0);
  const picture = thumb && child(elements, thumb.path, 0);
  const thumbLabel = thumb && child(elements, thumb.path, 1);
  const stack = child(elements, row.path, 1);
  const heading = stack && child(elements, stack.path, 0);
  const title = heading && child(elements, heading.path, 0);
  const duration = heading && child(elements, heading.path, 1);
  const hide = heading && child(elements, heading.path, 2);
  const subtitle = stack && child(elements, stack.path, 1);
  const extra = stack
    ? elements.filter(
        (e) => parent(e.path) === stack.path && e !== heading && e !== subtitle,
      )
    : [];
  const notes = extra.filter((e) =>
    subtree(elements, e).some((n) => n.text === "Why added"),
  );
  const moments = extra.filter((e) =>
    /^(?:\d+ moments?) · not in Library$/.test(words(elements, e)),
  );
  const status = child(elements, row.path, 2);
  const date = child(elements, row.path, 3);
  const library = child(elements, row.path, 4);
  return {
    row,
    thumb,
    picture,
    thumbLabel,
    stack,
    heading,
    title,
    duration,
    hide,
    subtitle,
    extra,
    notes,
    moments,
    status,
    date,
    library,
  };
}
const under = (e, root) => !!root && within(e.path, root.path);
const sameShape = (a, b, ar, br) => {
  const signature = (elements, root) =>
    subtree(elements, root).map((e) => [
      e.path.slice(root.path.length),
      e.tag,
      e.role,
    ]);
  return (
    ar &&
    br &&
    JSON.stringify(signature(a, ar)) === JSON.stringify(signature(b, br))
  );
};

function buildClassifier(design, app, leftPaths, rightPaths) {
  const l = listRows(design),
    r = listRows(app);
  const paired =
    l && r && JSON.stringify(l.titles) === JSON.stringify(r.titles);
  if (!paired) return (d) => classifyReportExample(d, []);
  const contexts = l.rows.map((row, i) => {
    const a = rowParts(design, row),
      b = rowParts(app, r.rows[i]);
    const title = l.titles[i];
    const missing = [];
    // These groups are recognized by text in the saved subtree, not by
    // the historical absolute index or a same-tag path occupied by a sibling.
    const knownExtras = b.extra.every(
      (e) => b.notes.includes(e) || b.moments.includes(e),
    );
    if (knownExtras && a.notes.length === 1 && b.notes.length === 0)
      missing.push({ root: a.notes[0], cause: "missing-why" });
    if (knownExtras && a.moments.length === 1 && b.moments.length === 0)
      missing.push({ root: a.moments[0], cause: "missing-moments" });
    const pictureDesign = subtree(design, a.picture),
      pictureApp = subtree(app, b.picture);
    const image = pictureDesign.filter((e) => e.tag === "img");
    const fallbackTags = pictureApp
      .slice(1)
      .map((e) => e.tag)
      .join(",");
    const poster = title === HEARING && fallbackTags === "span,span,svg,path";
    const thermal =
      title === THERMAL && fallbackTags === "svg,rect,circle,path";
    const replacement =
      image.length === 1 && pictureDesign.length === 2 && (poster || thermal)
        ? poster
          ? "hearing-poster"
          : "thermal-map-icon"
        : null;
    return { a, b, title, missing, replacement, image: image[0] };
  });

  // An offset is named only after an observed missing/replaced subtree
  // and only while the cumulative net path-count change agrees with the
  // actual index displacement. No arbitrary offset-to-cause lookup.
  const events = [];
  const addEvent = (roots, replaced, delta, cause) => {
    const removed = roots.flatMap((root) => subtree(design, root));
    const inserted = replaced ? subtree(app, replaced) : [];
    const end = leftPaths.get(removed.at(-1).path).index;
    events.push({ end, delta, cause, removed, inserted });
  };
  for (const { a, b, title, missing, replacement } of contexts) {
    if (replacement)
      addEvent(
        [a.picture],
        b.picture,
        subtree(design, a.picture).length - subtree(app, b.picture).length,
        title === HEARING ? "offset-hearing-poster" : "offset-thermal-map",
      );
    const note = missing.find((m) => m.cause === "missing-why");
    const moment = missing.find((m) => m.cause === "missing-moments");
    if (title === FAQ && note && subtree(design, note.root).length === 4)
      addEvent([note.root], null, 4, "offset-faq-note");
    if (
      title === HEARING &&
      note &&
      moment &&
      subtree(design, note.root).length +
        subtree(design, moment.root).length ===
        7
    )
      addEvent([note.root, moment.root], null, 7, "offset-hearing-note-moment");
    if (title === SHADE && note && subtree(design, note.root).length === 4)
      addEvent([note.root], null, 4, "offset-shade-note");
  }
  events.sort((a, b) => a.end - b.end);

  function value(e, property) {
    const dot = property.indexOf(".");
    return dot < 0
      ? e[property]
      : e[property.slice(0, dot)]?.[property.slice(dot + 1)];
  }

  return (d) => {
    const rootCause = classifyReportExample(d, []);
    if (rootCause !== "unexplained") return rootCause;
    const left = design[d.index];
    if (!left) return "unexplained";
    if (
      left.path === l.list.path &&
      l.list.path === r.list.path &&
      d.property === "box.height" &&
      r.list.box.height > left.box.height
    )
      return "scroll-heights";
    if (
      d.property === "box.height" &&
      (left === design[0] || left === l.list) &&
      l.list.path === r.list.path &&
      design[0].box.width === app[0].box.width &&
      l.list.box.width === r.list.box.width &&
      l.list.box.height > r.list.box.height &&
      Math.abs(
        design[0].box.height -
          app[0].box.height -
          (l.list.box.height - r.list.box.height),
      ) <= 0.02
    )
      return "scroll-heights";
    const c = contexts.find(({ a }) => under(left, a.row));
    if (!c) {
      // Only corroborated, non-list frame elements with an exact width change.
      const right = rightPaths.get(left.path)?.element;
      const header = child(design, parent(l.list.path), 0);
      if (
        right &&
        header &&
        !under(left, l.list) &&
        under(left, header) &&
        left.tag === right.tag &&
        left.role === right.role &&
        left.text === right.text &&
        d.property === "box.width" &&
        left.box.width - right.box.width === 16
      )
        return "frame-gutters";
      return "unexplained";
    }
    const { a, b, title, missing, replacement, image } = c;
    for (const m of missing) if (under(left, m.root)) return m.cause;
    if (replacement && under(left, image)) return replacement;

    // Match only corresponding structural slots within corroborated rows.
    // For generic descendants require matching subtree skeleton and own text;
    // known field slots below may legitimately have different text.
    const slots = [
      "title",
      "duration",
      "hide",
      "subtitle",
      "status",
      "date",
      "library",
      "thumbLabel",
      "picture",
    ];
    const slot = slots.find((k) => under(left, a[k]));
    let right;
    if (slot) {
      if (!sameShape(design, app, a[slot], b[slot])) {
        if (slot !== "picture" || !replacement || left.path !== a.picture?.path)
          return "unexplained";
        right = b.picture;
      } else {
        const target = b[slot].path + left.path.slice(a[slot].path.length);
        right = rightPaths.get(target)?.element;
      }
    } else {
      const k = ["row", "stack", "heading", "thumb"].find(
        (k) => left.path === a[k]?.path,
      );
      if (k) right = b[k];
    }
    if (!right || left.tag !== right.tag || left.role !== right.role)
      return "unexplained";
    const lv = value(left, d.property),
      rv = value(right, d.property);
    if (lv === rv) {
      // Equal property alone is insufficient if the element's own identity
      // is ambiguous; text differences are permitted only in named slots.
      if (
        left.text !== right.text &&
        !["title", "duration", "subtitle", "status", "library"].includes(slot)
      )
        return "unexplained";
      const offset = d.index - rightPaths.get(right.path).index;
      const preceding = events.filter((e) => e.end < d.index);
      const last = preceding.at(-1);
      const net = preceding.reduce((n, e) => n + e.delta, 0);
      if (last && offset !== 0 && offset === net) {
        // Equal net offsets can be coincidental (e.g. an unrelated deletion
        // cancels an insertion). Strip only verified event subtrees and
        // compare the remaining ordered prefix paths, tags and roles.
        const leftExcluded = new Set(
          preceding.flatMap((e) => e.removed.map((n) => n.path)),
        );
        const rightExcluded = new Set(
          preceding.flatMap((e) => e.inserted.map((n) => n.path)),
        );
        const prefix = (elements, end, excluded) =>
          elements
            .slice(0, end)
            .filter((e) => !excluded.has(e.path))
            .map((e) => [e.path, e.tag, e.role]);
        if (
          JSON.stringify(prefix(design, d.index, leftExcluded)) ===
          JSON.stringify(
            prefix(app, rightPaths.get(right.path).index, rightExcluded),
          )
        )
          return last.cause;
      }
      return "unexplained";
    }
    // Narrow actual-field rules precede geometry (notably hearing duration
    // and an empty status cell moving with its row).
    const lDuration = words(design, a.duration),
      rDuration = words(app, b.duration);
    if (
      title === HEARING &&
      lDuration === "2:41:07" &&
      !rDuration &&
      (slot === "duration" || (slot === "title" && d.property === "box.width"))
    )
      return "hearing-duration";
    if (
      title === ORTIZ &&
      slot === "duration" &&
      lDuration === "42:10" &&
      rDuration === "30:00" &&
      widthOrText(d)
    )
      return "ortiz-duration";
    if (slot === "subtitle" && widthOrText(d)) {
      const lText = words(design, a.subtitle),
        rText = words(app, b.subtitle);
      for (const [name, token, cause] of [
        [SUBSCRIBER, "subscriber-only", "subscriber-only"],
        [THERMAL, "2400 × 1600", "image-dimensions"],
        [SPANISH, "Spanish captions", "spanish-captions"],
      ])
        if (title === name && lText.includes(token) && !rText.includes(token))
          return cause;
    }
    if (slot === "library" && widthOrText(d)) {
      const lt = words(design, a.library),
        rt = words(app, b.library);
      if (lt === "Nothing in Library yet" && rt === "None yet")
        return "empty-library-wording";
      const totals =
        /^\d+ (?:quotes?|clips?|stills?|audio)(?:, \d+ (?:quotes?|clips?|stills?|audio))*$/;
      if (
        lt !== rt &&
        (totals.test(lt) || totals.test(rt)) &&
        (totals.test(lt) || lt === "Nothing in Library yet") &&
        (totals.test(rt) || rt === "None yet")
      )
        return "library-totals";
    }
    if (
      slot === "status" &&
      words(design, a.status) &&
      !words(app, b.status) &&
      (d.property === "text" ||
        /^style\./.test(d.property) ||
        ["box.width", "box.height"].includes(d.property) ||
        (["box.x", "box.y"].includes(d.property) &&
          right.style.visibility === "hidden" &&
          right.box.width === 0 &&
          right.box.height === 0))
    )
      return "missing-status-badges";
    if (
      title === PHOTO_ESSAY &&
      slot === "status" &&
      words(design, a.status) === "Text ready" &&
      words(app, b.status) === "Text pending" &&
      (widthOrText(d) || /^style\./.test(d.property))
    )
      return "photo-essay-text-pending";
    if (
      replacement &&
      left.path === a.picture?.path &&
      (geometry(d) || /^style\.(?:background|border|fill)/.test(d.property))
    )
      return replacement;
    if (
      d.property === "box.y" &&
      a.row.box.y > b.row.box.y &&
      Math.abs(left.box.y - a.row.box.y - (right.box.y - b.row.box.y)) <= 0.02
    )
      return "later-row-movement";
    if (
      title === FINAL &&
      slot === "title" &&
      d.property === "box.height" &&
      left.box.width > right.box.width &&
      left.box.height < right.box.height
    )
      return "final-title-wrap";
    if (
      missing.length &&
      [a.row, a.stack].includes(left) &&
      d.property === "box.height" &&
      left.box.height > right.box.height
    )
      return "shorter-stacks-rows";
    if (
      (left === a.row ||
        left === a.stack ||
        ["title", "hide", "status", "date", "library"].includes(slot)) &&
      ((d.property === "box.width" &&
        left.box.width - right.box.width === 16) ||
        (d.property === "box.x" && left.box.x - right.box.x === 16)) &&
      a.row.box.width - b.row.box.width === 16
    )
      return "row-width-columns-hide";
    return "unexplained";
  };
}

function companionOptions(structure, companion, label, exceptions) {
  assert.equal(
    exceptions.length,
    0,
    label + ": full structures with exceptions unsupported",
  );
  validateStructure(structure, label, exceptions);
  assert.ok(
    structure.elements,
    label + ": full structures with missing root unsupported",
  );
  const { design, app } = companion;
  const leftPaths = validateArray(design, label + " design");
  const rightPaths = validateArray(app, label + " app");
  const full = compareStructure(design, app, { limit: Infinity });
  assert.deepEqual(
    full.elements,
    structure.elements,
    label + ": companion element counts mismatch",
  );
  assert.equal(
    full.differenceCount,
    structure.differenceCount,
    label + ": companion differenceCount mismatch",
  );
  assert.deepEqual(
    json(full.differences.slice(0, structure.differences.length)),
    json(structure.differences),
    label + ": companion retained prefix mismatch",
  );
  return {
    entries: full.differences,
    classify: buildClassifier(design, app, leftPaths, rightPaths),
  };
}

export function summarizeReport(report, companion) {
  assert.ok(
    record(report) && report.schemaVersion === 1,
    "invalid schemaVersion (expected 1)",
  );
  assert.ok(Array.isArray(report.results), "missing results array");
  const rows = new Map();
  for (const row of report.results) {
    assert.ok(
      record(row) && nonempty(row.region) && nonempty(row.viewport),
      "invalid result region/viewport",
    );
    const key = pairKey(row.region, row.viewport);
    assert.ok(!rows.has(key), "duplicate pair: " + key);
    rows.set(key, row);
  }
  const companions = new Map();
  if (companion !== undefined) {
    assert.ok(
      record(companion) &&
        companion.schemaVersion === 1 &&
        Array.isArray(companion.results),
      "invalid structures schemaVersion/results",
    );
    for (const entry of companion.results) {
      assert.ok(
        record(entry) &&
          REGIONS.includes(entry.region) &&
          VIEWPORTS.includes(entry.viewport),
        "invalid structures pair",
      );
      const key = pairKey(entry.region, entry.viewport);
      assert.ok(!companions.has(key), "duplicate structures pair: " + key);
      assert.equal(
        rows.get(key)?.app?.measured,
        true,
        "structures pair has no measured report: " + key,
      );
      companions.set(key, entry);
    }
  }
  const pairs = [];
  for (const region of REGIONS) {
    for (const viewport of VIEWPORTS) {
      const row = rows.get(pairKey(region, viewport));
      const pair = { region, viewport };
      const label = region + " " + viewport;
      if (!row) {
        pairs.push({
          ...pair,
          status: "missing",
          reason: "pair absent from report",
        });
        continue;
      }
      assert.ok(
        record(row.app) && typeof row.app.measured === "boolean",
        label + ": invalid app measurement",
      );
      if (!row.app.measured) {
        assert.ok(
          nonempty(row.app.reason),
          label + ": missing unmeasured reason",
        );
        pairs.push({ ...pair, status: "unmeasured", reason: row.app.reason });
        continue;
      }
      const exceptions = row.app.exceptionsApplied;
      assert.ok(
        Array.isArray(exceptions) && exceptions.every(nonempty),
        label + ": invalid exceptionsApplied",
      );
      pairs.push({
        ...pair,
        status: "measured",
        exceptionsApplied: exceptions,
        ...summarizeStructure(row.app.structure, {
          label,
          exceptions,
          ...(companions.has(pairKey(region, viewport))
            ? companionOptions(
                row.app.structure,
                companions.get(pairKey(region, viewport)),
                label,
                exceptions,
              )
            : {}),
        }),
      });
    }
  }
  const measured = pairs.filter((pair) => pair.status === "measured").length;
  assert.ok(measured > 0, "no measured default Sources pair in report");
  return {
    schemaVersion: 1,
    pairCoverage: measured === pairs.length ? "complete" : "partial",
    pairs,
  };
}

export async function main(args) {
  if (
    !(
      args.length === 1 ||
      (args.length === 3 &&
        args[1] === "--structures" &&
        !args[2].startsWith("-"))
    ) ||
    args[0].startsWith("-")
  )
    throw new Error(
      "Usage: node scripts/report-sources-structure-attribution.mjs EVIDENCE_DIR_OR_REPORT_JSON [--structures PATH]",
    );
  let file = path.resolve(args[0]);
  try {
    if ((await stat(file)).isDirectory()) file = path.join(file, "report.json");
    const report = JSON.parse(await readFile(file, "utf8"));
    let companion;
    if (args.length === 3) {
      const structuresFile = path.resolve(args[2]);
      try {
        companion = JSON.parse(await readFile(structuresFile, "utf8"));
      } catch (error) {
        throw new Error(structuresFile + ": " + error.message, {
          cause: error,
        });
      }
    }
    const output = summarizeReport(report, companion);
    process.stdout.write(JSON.stringify(output, null, 2) + "\n");
  } catch (error) {
    throw new Error(file + ": " + error.message, { cause: error });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(error.message + "\n");
    process.exitCode = 1;
  });
}
