// Tests for the design-fidelity gate's pure half (RS-DF-01, #249). They run in
// `npm test`, so the required Check fails when a committed design file, the
// handoff note's hash table, the bundled Inter or the locked runtime drifts by
// a single byte. The browser half runs in the separate "Design fidelity" job.
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import {
  FIDELITY_DIRECTORY,
  REPOSITORY_ROOT,
  acceptedSize,
  appContentViewport,
  blockingFailures,
  compareRgba,
  compareStructure,
  cropImage,
  exceptionsFor,
  isSafeRelativePath,
  loadFidelityInputs,
  maskRectangles,
  parseHandoffHashes,
  regionAt,
  stateBookRegions,
  validateExceptions,
  validateRegionMap,
  validateReferences,
  verifyReferences,
} from "./visual-fidelity.mjs";

const clone = (value) => structuredClone(value);
const inputs = await loadFidelityInputs();
const APPROVAL =
  "https://github.com/mbelinkie/vera-research-video-clips/issues/75#issuecomment-7051072032";

/** A throwaway copy of exactly the files the hash check reads. */
async function copyLockedTree() {
  const root = await mkdtemp(path.join(tmpdir(), "vera-fidelity-test-"));
  const { references } = inputs;
  const paths = new Set([
    references.handoff,
    references.font.path,
    ...Object.values(references.runtime).map((entry) => entry.path),
    ...references.designs.map((design) => design.source.root),
  ]);
  for (const relative of paths)
    await cp(path.join(REPOSITORY_ROOT, relative), path.join(root, relative), {
      recursive: true,
    });
  return root;
}

test("the committed designs match the handoff note and their locked hashes", async () => {
  const result = await verifyReferences(inputs.references);
  assert.deepEqual(result.problems, []);
  assert.equal(result.pass, true);
  assert.deepEqual(result.checked, [
    "research-r14",
    "research-pages-r5",
    "tl1104-shell-r2",
    "research-r14-web-export-566",
    "tl1104-shell-r2-research-631",
    "tl1104-shell-r2-research-632",
    "tl1104-shell-r2-research-802",
    "tl1104-shell-r2-research-848",
    "tl1104-shell-r2-research-516",
    "tl1104-shell-r2-research-1170",
    "tl1106-settings-r7",
    "rs248-pdf-sources-r3",
    "tl1258-import-r3",
  ]);
});

test("every locked design file is listed in the handoff note", async () => {
  const handoff = parseHandoffHashes(
    await readFile(
      path.join(REPOSITORY_ROOT, inputs.references.handoff),
      "utf8",
    ),
  );
  for (const design of inputs.references.designs)
    for (const [name, entry] of Object.entries(design.source.files))
      assert.equal(handoff.get(name), entry.sha256, `${design.id} ${name}`);
});

test("one changed byte in a committed design fails the check", async () => {
  const root = await copyLockedTree();
  try {
    const design = inputs.references.designs[0];
    const file = path.join(root, design.source.root, design.entries.app);
    const bytes = await readFile(file);
    bytes[bytes.length - 2] ^= 0x01;
    await writeFile(file, bytes);
    const result = await verifyReferences(inputs.references, { root });
    assert.equal(result.pass, false);
    assert.equal(result.problems.length, 1);
    assert.match(result.problems[0], /SHA-256 drift/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a changed byte in a design asset, the font or the runtime fails", async () => {
  const root = await copyLockedTree();
  try {
    const { references } = inputs;
    const targets = [
      path.join(
        references.designs[0].source.root,
        "assets/synthetic-frame-rc0152.png",
      ),
      references.font.path,
      Object.values(references.runtime)[0].path,
    ];
    for (const relative of targets) {
      const file = path.join(root, relative);
      const bytes = await readFile(file);
      bytes[100] ^= 0x01;
      await writeFile(file, bytes);
    }
    const result = await verifyReferences(references, { root });
    assert.equal(result.pass, false);
    const report = result.problems.join("\n");
    // The asset is shared, so both designs that lock it report it.
    assert.match(report, /research-r14 assets\/synthetic-frame-rc0152\.png/);
    assert.match(
      report,
      /research-pages-r5 assets\/synthetic-frame-rc0152\.png/,
    );
    assert.match(report, /^font: /m);
    assert.match(report, /^runtime https:/m);
    assert.equal(result.problems.length, 4);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a missing design file fails the check", async () => {
  const root = await copyLockedTree();
  try {
    const design = inputs.references.designs[1];
    await rm(path.join(root, design.source.root, design.entries.default));
    const result = await verifyReferences(inputs.references, { root });
    assert.equal(result.pass, false);
    assert.match(result.problems.join("\n"), /missing/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a handoff row that is missing or disagrees fails the check", async () => {
  const root = await copyLockedTree();
  try {
    const note = path.join(root, inputs.references.handoff);
    const original = await readFile(note, "utf8");
    const r5 = "Pages Spotlight Page workspace r5.dc.html";
    const removed = original
      .split("\n")
      .filter((line) => !(line.startsWith("|") && line.includes(r5)))
      .join("\n");
    await writeFile(note, removed);
    let result = await verifyReferences(inputs.references, { root });
    assert.equal(result.pass, false);
    assert.match(result.problems.join("\n"), /not listed in/);

    const app = inputs.references.designs[0].source.files["support.js"];
    await writeFile(
      note,
      original.replace(app.sha256, app.sha256.replace(/^./, "0")),
    );
    result = await verifyReferences(inputs.references, { root });
    assert.equal(result.pass, false);
    assert.match(result.problems.join("\n"), /handoff|RESEARCH-R14-HANDOFF/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("parseHandoffHashes reads table rows and refuses conflicting rows", () => {
  const a = "a".repeat(64);
  const b = "b".repeat(64);
  const table = [
    "| File | SHA-256 |",
    "| --- | --- |",
    `| \`one.html\` | \`${a}\` |`,
    `| Asset \`assets/two.png\` (poster) | \`${b}\` |`,
    `| \`one.html\` | \`${a}\` |`,
    "Some prose mentioning `three.js` and " + a,
  ].join("\n");
  const parsed = parseHandoffHashes(table);
  assert.deepEqual(
    [...parsed],
    [
      ["one.html", a],
      ["assets/two.png", b],
    ],
  );
  assert.throws(
    () => parseHandoffHashes(`${table}\n| \`one.html\` | \`${b}\` |`),
    /twice with different hashes/,
  );
});

test("references must name the handoff, the Producer's acceptance and locked entries", () => {
  const base = inputs.references;
  const noHandoff = clone(base);
  delete noHandoff.handoff;
  assert.throws(() => validateReferences(noHandoff), /handoff note/);

  const noLink = clone(base);
  noLink.designs[0].accepted.link = "https://example.test/approval";
  assert.throws(() => validateReferences(noLink), /acceptance/);

  const looseEntry = clone(base);
  looseEntry.designs[0].entries.app = "not-locked.html";
  assert.throws(() => validateReferences(looseEntry), /not a locked file/);

  const escaping = clone(base);
  escaping.designs[0].source.files["../outside.html"] = {
    size: 1,
    sha256: "a".repeat(64),
  };
  assert.throws(() => validateReferences(escaping), /unsafe file/);
});

test("region map enforces scope of authority and never locks an overview", () => {
  const { references, regions } = inputs;
  assert.ok(regions.regions.length >= 3);
  // Every overview stays pending. So do the Sources list, row and hidden row
  // for now: Matthew, December 28, 2026, "Yes, accept the recommendation."
  // (#1046; each region's note has the details).
  // The Members conflict notice is unlocked until #1324 locks it again.
  assert.deepEqual(
    regions.regions
      .filter((region) => region.status === "locked")
      .map((region) => region.id),
    [
      "research.source.video.head",
      "research.source.video.transport",
      "research.source.video.capture-tools",
      "research.stills.detail",
      "research.local-files.web",
      "research.source.web-page.article",
      "research.source.web-page.failed",
      "research.frame.row1",
      "research.frame.row2",
      "research.frame.row1.home",
      "research.frame.row1.role",
      "research.frame.row1.end",
      "research.frame.account-menu",
      "research.sources.hide-status.content",
      "research.account.signin-welcome",
      "research.account.signin-returning",
      "research.account.signin-failed",
      "research.account.signin-session-expired",
      "research.account.signin-unavailable",
      "research.account.onb-new-account",
      "research.account.onb-empty-name",
      "research.account.onb-no-project",
      "research.account.members-owner",
      "research.account.members-producer-view",
      "research.account.members-editor-view",
      "research.account.members-researcher-view",
      "research.account.members-viewer",
      "research.account.members-20",
      "research.account.members-long",
      "research.account.members-owner-long",
      "research.account.members-pending",
      "research.account.members-invite-sent",
      "research.account.members-no-account-admin",
      "research.account.members-no-account-producer",
      "research.account.members-make-producer",
      "research.account.members-remove",
      "research.account.members-self-demote",
      "research.account.members-leave",
      "research.account.members-owner-protected",
      "research.account.members-hand-ownership",
      "research.account.members-first-invite",
      "research.account.members-open-to-join",
    ],
  );
  assert.deepEqual(
    regions.regions
      .filter((region) =>
        region.note?.includes("rs1046-sources-picture-checks"),
      )
      .map((region) => region.id),
    [
      "research.sources.row",
      "research.sources.list",
      "research.sources.hidden-row",
    ],
  );
  for (const region of regions.regions)
    if (region.kind === "overview") assert.equal(region.status, "pending");

  const wrongAuthority = clone(regions);
  wrongAuthority.regions[0].reference.design = "research-pages-r5";
  wrongAuthority.regions[0].reference.entry = "default";
  assert.throws(
    () => validateRegionMap(wrongAuthority, references),
    /scope of authority/,
  );

  const lockedOverview = clone(regions);
  lockedOverview.regions[0].status = "locked";
  assert.throws(
    () => validateRegionMap(lockedOverview, references),
    /can never be locked/,
  );

  const unknownState = clone(regions);
  unknownState.regions[0].app = { state: "spotlight" };
  assert.throws(
    () => validateRegionMap(unknownState, references),
    /known state/,
  );

  const lockedNoApp = clone(regions);
  lockedNoApp.regions[2].kind = "region";
  lockedNoApp.regions[2].status = "locked";
  lockedNoApp.regions[2].app = null;
  assert.throws(
    () => validateRegionMap(lockedNoApp, references),
    /must have an app side/,
  );
});

test("a region may take its design selector and setup per viewport", () => {
  const { references, regions } = inputs;
  const head = regions.regions.find(
    (region) => region.id === "research.source.video.head",
  );
  const narrow = regionAt(head, "1024x768").design;
  assert.equal(narrow.selector, '#F1024 div:has(> [data-f="srctitle"])');
  assert.equal(narrow.setup[0].target.selector.startsWith("#F1024 "), true);
  assert.equal(
    regionAt(head, "1280x800").design.selector.startsWith("#F1280 "),
    true,
  );
  // A region given once for every viewport resolves unchanged.
  const row = regions.regions.find(
    (region) => region.id === "research.sources.hide-status.content",
  );
  assert.deepEqual(regionAt(row, "1024x768").design, {
    ...row.design,
    setup: row.design.setup,
  });

  const missing = clone(regions);
  delete missing.regions.find((region) => region.id === head.id).design
    .selector["1024x768"];
  assert.throws(
    () => validateRegionMap(missing, references),
    /design selector must be a string/,
  );
});

test("a region may be several blocks, each its selector's first match", () => {
  const { references, regions } = inputs;
  const blocks = clone(regions);
  const head = blocks.regions.find(
    (region) => region.id === "research.source.video.head",
  );
  head.design.selector["1024x768"] = [
    '#F1024 [data-f="playerblock"]',
    '#F1024 [data-f="transport"]',
  ];
  head.app.selector = ['[data-f="playerblock"]', '[data-f="transport"]'];
  assert.doesNotThrow(() => validateRegionMap(blocks, references));
  assert.deepEqual(regionAt(head, "1024x768").design.selector, [
    '#F1024 [data-f="playerblock"]',
    '#F1024 [data-f="transport"]',
  ]);
  for (const selector of [[], ["#a", 1]]) {
    const broken = clone(blocks);
    broken.regions.find((region) => region.id === head.id).app.selector =
      selector;
    assert.throws(
      () => validateRegionMap(broken, references),
      /selector must be a string, a list of strings/,
    );
  }
});

test("exceptions need the Producer's linked approval", () => {
  const { regions } = inputs;
  const exception = {
    id: "example",
    region: regions.regions[0].id,
    viewport: "1280x800",
    difference: "caret blink",
    reason: "browser-drawn",
    approval: { by: "Producer", link: APPROVAL },
    pixels: { rectangles: [{ x: 1, y: 2, width: 3, height: 4 }] },
  };
  const list = { schemaVersion: 1, exceptions: [exception] };
  assert.doesNotThrow(() => validateExceptions(list, regions));
  assert.deepEqual(exceptionsFor(list, regions.regions[0].id, "1280x800"), {
    rectangles: [{ x: 1, y: 2, width: 3, height: 4 }],
    ignoreProperties: [],
    ignore: [],
    sizes: [],
    elementCounts: [],
    absent: [],
    ids: ["example"],
  });
  assert.equal(
    exceptionsFor(list, regions.regions[0].id, "1024x768").ids.length,
    0,
  );

  const unapproved = clone(list);
  unapproved.exceptions[0].approval = { by: "Producer" };
  assert.throws(() => validateExceptions(unapproved, regions), /link/);
  const wrongRegion = clone(list);
  wrongRegion.exceptions[0].region = "nowhere";
  assert.throws(() => validateExceptions(wrongRegion, regions), /unknown/);
});

test("RS #644 refusal differences are structural and can only be isolated at their exact paths", () => {
  // Exact paths and values from hosted main run 50404264227, both viewports.
  const exceptionId = "rs-644-refusal-accessibility";
  const approval =
    "https://github.com/mbelinkie/vera-research-video-clips/issues/644#issuecomment-7859788497";
  const regions = [
    "research.local-files.web",
    "research.source.web-page.article",
    "research.source.web-page.failed",
    "research.frame.row1",
    "research.frame.row1.end",
  ];
  const viewports = ["1280x800", "1024x768"];
  const exception = inputs.exceptions.exceptions.find(
    (entry) => entry.id === exceptionId,
  );
  assert.ok(exception, "Producer-approved #644 exception is missing");
  assert.deepEqual(exception.approval, { by: "Producer", link: approval });
  const disabled = { "aria-disabled": "true" };
  const later = { ...disabled, "aria-description": "Coming later" };
  const cases = [
    [
      [
        "div>div:1>button:0",
        "button",
        {
          ...disabled,
          "aria-description": "Open VERA Desktop directly to add local files.",
        },
      ],
    ],
    [["div>div:0>div:0>div:0>label:3>input:0", "input", later]],
    [
      ["div>div:0>div:2>button:0", "button", disabled],
      ["div>div:0>div:2>button:1", "button", disabled],
    ],
    [["div>div:7>button:0", "button", later]],
    [["div:1>button:0", "button", later]],
  ];
  const make = (path, tag, aria = {}) => ({
    path,
    tag,
    role: "",
    text: "",
    aria: { ...aria },
    box: {},
    style: {},
  });
  const expectedParts = [];
  for (const [caseIndex, controls] of cases.entries()) {
    const unrelated = make("div>button:99", "button");
    const design = [
      ...controls.map(([path, tag]) => make(path, tag)),
      unrelated,
    ];
    const app = [
      ...controls.map(([path, tag, aria]) => make(path, tag, aria)),
      unrelated,
    ];
    const expected = controls.flatMap(([path, , aria], index) =>
      Object.keys(aria)
        .sort()
        .map((key) => ({
          index,
          path,
          property: `aria.${key}`,
          design: undefined,
          app: aria[key],
        })),
    );
    const raw = compareStructure(design, app);
    assert.equal(raw.match, false);
    assert.equal(raw.differenceCount, 2);
    assert.deepEqual(raw.differences, expected);
    const scoped = {
      ignore: controls.map(([path, , aria]) => ({
        path,
        properties: Object.keys(aria).map((key) => `aria.${key}`),
      })),
    };
    const region = regions[caseIndex];
    for (const viewport of viewports) {
      expectedParts.push({ region, viewport, structure: scoped });
      const allowed = exceptionsFor(
        { schemaVersion: 1, exceptions: [exception] },
        region,
        viewport,
      );
      assert.deepEqual(allowed, {
        rectangles: [],
        ignoreProperties: [],
        ignore: scoped.ignore,
        sizes: [],
        elementCounts: [],
        absent: [],
        ids: [exceptionId],
      });
      assert.equal(compareStructure(design, app, allowed).match, true);
    }
    assert.equal(
      exceptionsFor(
        { schemaVersion: 1, exceptions: [exception] },
        region,
        "1600x900",
      ).ids.length,
      0,
    );
    const wrongControl = clone(app);
    wrongControl.at(-1).aria = disabled;
    assert.equal(
      compareStructure(design, wrongControl, scoped).differenceCount,
      1,
    );
    const wrongProperty = clone(app);
    wrongProperty[0].aria["aria-expanded"] = "true";
    assert.equal(
      compareStructure(design, wrongProperty, scoped).differenceCount,
      1,
    );
    const wrongText = clone(app);
    wrongText[0].text = "Different";
    assert.equal(
      compareStructure(design, wrongText, scoped).differenceCount,
      1,
    );
  }
  assert.deepEqual(exception.applies, expectedParts);
  assert.deepEqual(Object.keys(exception).sort(), [
    "applies",
    "approval",
    "difference",
    "id",
    "reason",
  ]);
  for (const region of inputs.regions.regions) {
    if (!regions.includes(region.id)) {
      for (const viewport of viewports) {
        assert.equal(
          exceptionsFor(
            { schemaVersion: 1, exceptions: [exception] },
            region.id,
            viewport,
          ).ids.length,
          0,
        );
      }
    }
  }
});

test("a size exception needs its viewport and both exact sizes; crops only on a match", () => {
  const { regions } = inputs;
  const exception = {
    id: "border",
    region: regions.regions[0].id,
    viewport: "1280x800",
    difference: "2 px wider",
    reason: "window border",
    approval: { by: "Producer", link: APPROVAL },
    size: {
      design: { width: 3, height: 1 },
      app: { width: 5, height: 1 },
    },
    structure: {
      ignore: [{ path: "div", properties: ["box.width"] }],
    },
  };
  const list = { schemaVersion: 1, exceptions: [exception] };
  assert.doesNotThrow(() => validateExceptions(list, regions));
  const allowed = exceptionsFor(list, regions.regions[0].id, "1280x800");
  assert.deepEqual(allowed.sizes, [exception.size]);
  const anyViewport = clone(list);
  delete anyViewport.exceptions[0].viewport;
  assert.throws(() => validateExceptions(anyViewport, regions), /size/);
  const fractional = clone(list);
  fractional.exceptions[0].size.app.width = 4.5;
  assert.throws(() => validateExceptions(fractional, regions), /size/);
  const noPath = clone(list);
  noPath.exceptions[0].structure.ignore = [{ properties: ["text"] }];
  assert.throws(() => validateExceptions(noPath, regions), /structure.ignore/);
  // Exact forms name one property and either its value pairs or its offsets.
  for (const exact of [
    { properties: ["text", "box.y"], by: [1] },
    { properties: ["box.y"], by: [1], values: [{ design: 1, app: 2 }] },
    { properties: ["box.y"], by: [] },
    { properties: ["box.y"], by: ["1"] },
    { properties: ["text"], values: [] },
    { properties: ["text"], values: [{ design: "a" }] },
  ]) {
    const bad = clone(noPath);
    bad.exceptions[0].structure.ignore = [{ path: "div", ...exact }];
    assert.throws(() => validateExceptions(bad, regions), /values or by/);
  }

  const image = (width, values) => ({
    width,
    height: 1,
    data: Uint8Array.from(values.flatMap((value) => [value, 0, 0, 255])),
  });
  const design = image(3, [1, 2, 3]);
  const app = image(5, [1, 2, 3, 4, 5]);
  assert.deepEqual(acceptedSize(allowed.sizes, design, app), exception.size);
  assert.equal(
    acceptedSize(allowed.sizes, design, image(4, [1, 2, 3, 4])),
    undefined,
  );
  assert.equal(compareRgba(design, cropImage(app, 3, 1)).pixelIdentical, true);
});

test("the VERA header is locked with only the original five and #644 differences the Producer accepted (RS-DF-10)", () => {
  const { regions, exceptions } = inputs;
  const frame = regions.regions.filter((region) =>
    region.id.startsWith("research.frame."),
  );
  const locked = [
    "research.frame.row1",
    "research.frame.row2",
    "research.frame.row1.home",
    "research.frame.row1.role",
    "research.frame.row1.end",
    "research.frame.account-menu",
  ];
  // Slice 2 (Not a member, Project settings, New project) is measured and
  // waits for the Producer's ruling on its named differences.
  const pending = [
    "research.frame.not-member",
    "research.frame.project-settings",
    "research.frame.new-project",
  ];
  assert.deepEqual(
    frame.map((region) => region.id),
    [...locked, ...pending],
  );
  for (const region of frame) {
    assert.equal(
      region.status,
      locked.includes(region.id) ? "locked" : "pending",
      region.id,
    );
    // Each TL1104 frame is moved to a whole pixel before it is measured.
    assert.equal(region.design.frame, "[data-frame]");
    assert.equal(
      region.authority,
      region.id === "research.frame.project-settings"
        ? "tl1106-settings-r7"
        : ["research.frame.row1", "research.frame.row1.home"].includes(
              region.id,
            )
          ? "tl1104-shell-r2-research-848"
          : region.id === "research.frame.account-menu"
            ? "tl1104-shell-r2-research-1170"
            : "tl1104-shell-r2",
      region.id,
    );
  }
  const accepted = exceptions.exceptions.filter((exception) =>
    (exception.applies ?? [exception]).some((part) =>
      part.region.startsWith("research.frame."),
    ),
  );
  assert.deepEqual(
    accepted.map((exception) => exception.id),
    [
      "tl1104-window-border",
      "tl1104-subpixel-offset",
      "tl1104-sample-data",
      "authoring-gated-in-research",
      "rs-644-refusal-accessibility",
    ],
  );
  for (const exception of accepted) {
    if (exception.id === "rs-644-refusal-accessibility") continue; // Exact full scope pinned above.
    assert.equal(
      exception.approval.link,
      "https://github.com/mbelinkie/vera-research-video-clips/issues/253#issuecomment-7575870570",
    );
    for (const part of exception.applies)
      assert.ok(part.region.startsWith("research.frame."), part.region);
  }
  // The window border is accepted only at its exact measured sizes.
  const border = accepted[0].applies.map((part) => [
    part.region,
    part.viewport,
    part.size.design.width,
    part.size.app.width,
  ]);
  assert.deepEqual(border, [
    ["research.frame.row1", "1280x800", 1250, 1252],
    ["research.frame.row2", "1280x800", 1250, 1252],
    ["research.frame.row1", "1024x768", 1002, 1004],
    ["research.frame.row2", "1024x768", 1002, 1004],
  ]);
  // The menu is compared with the design's non-admin menu (no downtime item).
  const menu = frame.find(
    (region) => region.id === "research.frame.account-menu",
  );
  for (const steps of Object.values(menu.design.setup))
    assert.ok(steps.some((step) => step.value === "research-viewer"));
});

test("one accepted difference can apply to several regions and sizes", () => {
  const { regions } = inputs;
  const [first, second] = regions.regions;
  const list = {
    schemaVersion: 1,
    exceptions: [
      {
        id: "sample",
        difference: "sample data",
        reason: "fixture",
        approval: { by: "Producer", link: APPROVAL },
        applies: [
          {
            region: first.id,
            viewport: "1280x800",
            pixels: { rectangles: [{ x: 1, y: 1, width: 1, height: 1 }] },
          },
          {
            region: second.id,
            structure: { ignore: [{ path: "div", properties: ["text"] }] },
          },
        ],
      },
    ],
  };
  assert.doesNotThrow(() => validateExceptions(list, regions));
  assert.deepEqual(exceptionsFor(list, first.id, "1280x800").rectangles, [
    { x: 1, y: 1, width: 1, height: 1 },
  ]);
  assert.equal(exceptionsFor(list, first.id, "1024x768").ids.length, 0);
  assert.deepEqual(exceptionsFor(list, second.id, "1024x768"), {
    rectangles: [],
    ignoreProperties: [],
    ignore: [{ path: "div", properties: ["text"] }],
    sizes: [],
    elementCounts: [],
    absent: [],
    ids: ["sample"],
  });
  const both = clone(list);
  both.exceptions[0].region = first.id;
  assert.throws(() => validateExceptions(both, regions), /applies/);
  const unknown = clone(list);
  unknown.exceptions[0].applies[1].region = "nowhere";
  assert.throws(() => validateExceptions(unknown, regions), /unknown region/);
});

test("structure ignores are scoped to one element or its subtree", () => {
  const element = (path, text, x) => ({
    path,
    tag: "span",
    role: "",
    text,
    aria: {},
    box: { x, y: 0, width: 1, height: 1 },
    style: {},
  });
  const design = [
    element("div", "", 0),
    element("div>span:0", "a", 1),
    element("div>span:0>b:0", "b", 2),
    element("div>span:1", "c", 3),
  ];
  const app = [
    element("div", "", 0),
    element("div>span:0", "A", 2),
    element("div>span:0>b:0", "B", 3),
    element("div>span:1", "C", 4),
  ];
  const scoped = compareStructure(design, app, {
    ignore: [{ path: "div>span:0", properties: ["text", "box.x"] }],
  });
  assert.deepEqual(
    scoped.differences.map(
      (difference) => `${difference.path} ${difference.property}`,
    ),
    [
      "div>span:0>b:0 text",
      "div>span:0>b:0 box.x",
      "div>span:1 text",
      "div>span:1 box.x",
    ],
  );
  const subtree = compareStructure(design, app, {
    ignore: [
      { path: "div>span:0", subtree: true, properties: ["text", "box.x"] },
    ],
  });
  assert.deepEqual(
    subtree.differences.map(
      (difference) => `${difference.path} ${difference.property}`,
    ),
    ["div>span:1 text", "div>span:1 box.x"],
  );
});

test("an element-count exception is not applied when the captures select different roots (cut #415)", () => {
  const element = (root, index) => ({
    path: `${root}>span:${index}`,
    tag: "span",
    role: "",
    text: `t${index}`,
    aria: {},
    box: { x: index, y: 0, width: 1, height: 1 },
    style: {},
  });
  const design = [
    ...Array.from({ length: 35 }, (_, i) => element("section:0", i)),
    ...Array.from({ length: 5 }, (_, i) => element("section:1", i)),
  ];
  const app = Array.from({ length: 35 }, (_, i) => element("section", i));
  const result = compareStructure(design, app, {
    elementCounts: [{ design: 40, app: 35 }],
  });
  assert.equal(result.match, false);
  assert.deepEqual(result.differences, [
    { index: -1, property: "element count", design: 40, app: 35 },
  ]);
});

test("an element-count exception accepts only its exact counts with trailing extras", () => {
  const { regions } = inputs;
  const exception = {
    id: "comments",
    region: regions.regions[0].id,
    difference: "the app omits the trailing comments block",
    reason: "another slice",
    approval: { by: "Producer", link: APPROVAL },
    structure: { elements: { design: 40, app: 35 } },
  };
  const list = { schemaVersion: 1, exceptions: [exception] };
  assert.doesNotThrow(() => validateExceptions(list, regions));
  const allowed = exceptionsFor(list, regions.regions[0].id, "1024x768");
  assert.deepEqual(allowed.elementCounts, [{ design: 40, app: 35 }]);
  for (const elements of [
    { design: 40 },
    { design: 40, app: 34.5 },
    { design: -1, app: 35 },
    { design: 40, app: 40 },
    { design: "40", app: 35 },
  ]) {
    const broken = clone(list);
    broken.exceptions[0].structure.elements = elements;
    assert.throws(
      () => validateExceptions(broken, regions),
      /structure.elements/,
    );
  }

  const element = (index, text = `t${index}`) => ({
    path: `div>span:${index}`,
    tag: "span",
    role: "",
    text,
    aria: {},
    box: { x: index, y: 0, width: 1, height: 1 },
    style: {},
  });
  const range = (count) => Array.from({ length: count }, (_, i) => element(i));
  const design = range(40);
  const options = { elementCounts: allowed.elementCounts };
  const exact = compareStructure(design, range(35), options);
  assert.equal(exact.match, true);
  assert.equal(exact.differenceCount, 0);
  assert.deepEqual(exact.elements, { design: 40, app: 35 });
  for (const count of [34, 36]) {
    const other = compareStructure(design, range(count), options);
    assert.equal(other.match, false);
    assert.deepEqual(other.differences, [
      { index: -1, property: "element count", design: 40, app: count },
    ]);
  }
  // Without the exception the count difference fails exactly as before.
  assert.deepEqual(
    compareStructure(design, range(35)),
    compareStructure(design, range(35), { elementCounts: [] }),
  );
  assert.deepEqual(compareStructure(design, range(35)).differences, [
    { index: -1, property: "element count", design: 40, app: 35 },
  ]);
  // Shared elements are still compared pairwise: a missing middle element
  // shifts every later partner and fails.
  const middle = [...range(10), ...range(36).slice(11)];
  assert.equal(middle.length, 35);
  const shifted = compareStructure(design, middle, options);
  assert.equal(shifted.match, false);
  assert.ok(shifted.differences.every((difference) => difference.index >= 10));
  const changed = range(35);
  changed[3] = element(3, "other");
  assert.deepEqual(compareStructure(design, changed, options).differences, [
    {
      index: 3,
      path: "div>span:3",
      property: "text",
      design: "t3",
      app: "other",
    },
  ]);
  // A middle deletion whose later elements look identical still fails: under
  // an accepted count every shared element's path must match too.
  const hidden = (path) => ({ ...element(0, ""), path });
  const nested = [
    ...["r>g>i:0", "r>g>i:1", "r>g>i:2", "r>g>i:3", "r>g>i:4"].map(hidden),
    hidden("r>tail"),
  ];
  const pathOnly = compareStructure(nested, [hidden("r>tail")], {
    elementCounts: [{ design: 6, app: 1 }],
  });
  assert.deepEqual(pathOnly.differences, [
    {
      index: 0,
      path: "r>g>i:0",
      property: "path",
      design: "r>g>i:0",
      app: "r>tail",
    },
  ]);
  assert.equal(
    compareStructure(nested, nested.slice(0, 1), {
      elementCounts: [{ design: 6, app: 1 }],
    }).match,
    true,
  );
  // The counts are directional: 35 design vs 40 app is not the same exception.
  assert.equal(compareStructure(range(35), design, options).match, false);
});

test("pixel comparison is exact, masks only approved rectangles", () => {
  const image = (width, height, fill) => ({
    width,
    height,
    data: Buffer.alloc(width * height * 4, fill),
  });
  const a = image(4, 4, 10);
  const b = image(4, 4, 10);
  assert.equal(compareRgba(a, b).changedPixels, 0);
  b.data[4 * 5 + 3] = 11; // alpha only, one pixel
  assert.equal(compareRgba(a, b).changedPixels, 1);
  const masked = compareRgba(
    maskRectangles(a, [{ x: 1, y: 1, width: 1, height: 1 }]),
    maskRectangles(b, [{ x: 1, y: 1, width: 1, height: 1 }]),
  );
  assert.equal(masked.changedPixels, 0);
  assert.equal(compareRgba(a, image(4, 5, 10)).geometryMatch, false);
});

test("only self-check failures and locked regions block", () => {
  const ok = { pass: true, summary: "0 px" };
  assert.deepEqual(
    blockingFailures([
      {
        region: "r",
        viewport: "1280x800",
        status: "pending",
        selfCheck: ok,
        app: { pass: false },
      },
    ]),
    [],
  );
  assert.equal(
    blockingFailures([
      {
        region: "r",
        viewport: "1280x800",
        status: "pending",
        selfCheck: { pass: false, summary: "12 px" },
      },
    ]).length,
    1,
  );
  assert.equal(
    blockingFailures([
      {
        region: "r",
        viewport: "1280x800",
        status: "locked",
        selfCheck: ok,
        app: { pass: false },
      },
    ]).length,
    1,
  );
});

test("paths stay inside the repository", () => {
  assert.equal(isSafeRelativePath("docs/design/a b.html"), true);
  for (const bad of ["", "/abs", "../up", "a/../b", "a\\b", "a//b"])
    assert.equal(isSafeRelativePath(bad), false, bad);
  assert.equal(FIDELITY_DIRECTORY, "design/fidelity");
});

test("the state book expands every design state into one region per viewport", async () => {
  const { references, regions } = inputs;
  const book = JSON.parse(
    await readFile(
      path.join(REPOSITORY_ROOT, FIDELITY_DIRECTORY, "states.json"),
      "utf8",
    ),
  );
  const expanded = stateBookRegions(book, references);
  const expected = book.states.reduce(
    (sum, state) => sum + state.viewports.length,
    0,
  );
  assert.equal(expanded.length, expected);
  // Every r14 jump key in the review page is in the book, at both platforms.
  const review = await readFile(
    path.join(
      REPOSITORY_ROOT,
      "docs/design/claude-design/r14/VERA Research r14 - Final review.dc.html",
    ),
    "utf8",
  );
  const jumps = JSON.parse(/JUMPS = (\[.*?\]\]);/s.exec(review)[1]);
  for (const [key] of jumps)
    for (const platform of ["desktop", "web"])
      assert.ok(
        book.states.some((s) => s.id === `research-r14.${platform}.${key}`),
        `missing r14 state ${platform}.${key}`,
      );
  // The loaded map carries the states, all pending overviews.
  for (const region of expanded) {
    assert.equal(region.kind, "overview");
    assert.equal(region.status, "pending");
    assert.ok(regions.regions.some((r) => r.id === region.id));
  }
  const frame = expanded.find(
    (r) => r.id === "state.research-r14.web.video.1024x768",
  );
  assert.equal(frame.design.selector, "#F1024 > :last-child");
  assert.equal(frame.design.setup.length, 2);
  assert.equal(frame.design.frame, undefined);

  const invalidAlignment = clone(book);
  invalidAlignment.states[0].alignFrame = "yes";
  assert.throws(
    () => stateBookRegions(invalidAlignment, references),
    /alignFrame must be a boolean/,
  );
  const missingFrame = clone(book);
  missingFrame.states[0].alignFrame = true;
  missingFrame.states[0].frame = null;
  assert.throws(
    () => stateBookRegions(missingFrame, references),
    /alignFrame requires a frame selector/,
  );

  const duplicate = clone(book);
  duplicate.states.push(clone(duplicate.states[0]));
  assert.throws(() => stateBookRegions(duplicate, references), /duplicate/);
  const wrongGoverning = clone(book);
  wrongGoverning.states[0].governing = "research-pages-r5";
  assert.throws(
    () => stateBookRegions(wrongGoverning, references),
    /scope of authority/,
  );
  const badApp = clone(book);
  badApp.states[0].app = "nowhere";
  assert.throws(() => stateBookRegions(badApp, references), /app must be/);
  const noRegion = clone(book);
  noRegion.states[0].region = [];
  assert.throws(() => stateBookRegions(noRegion, references), /RS-DF tickets/);
  // Every RS-DF region ticket with a designed state is covered (RS-DF-18
  // audio has only a fixture card in r14, so no state reaches it).
  const covered = new Set(book.states.flatMap((s) => s.region));
  for (let n = 10; n <= 21; n += 1)
    if (n !== 18) assert.ok(covered.has(`RS-DF-${n}`), `RS-DF-${n}`);
  const missingSetup = clone(book);
  delete missingSetup.states[0].setup["1280x800"];
  assert.throws(
    () => stateBookRegions(missingSetup, references),
    /needs a setup list/,
  );
});

test("the C14-0 sheet lists every state with its governing design and difference", async () => {
  const { stateSheetHtml } = await import("./state-book-sheet.mjs");
  const book = JSON.parse(
    await readFile(
      path.join(REPOSITORY_ROOT, FIDELITY_DIRECTORY, "states.json"),
      "utf8",
    ),
  );
  const self = {
    pass: true,
    summary: "0 px, 0 structure differences in 3 renders",
  };
  const results = book.states.flatMap((state) =>
    state.viewports.map((viewport) => ({
      region: `state.${state.id}.${viewport}`,
      viewport,
      selfCheck: self,
      app:
        state.app === null
          ? { measured: false, reason: "not reachable in the app yet" }
          : {
              measured: true,
              summary: "12 px changed",
              pixels: { changedPercent: 1.5 },
            },
    })),
  );
  const html = stateSheetHtml(book, { results });
  for (const state of book.states) {
    assert.ok(html.includes(`id="${state.id}"`), state.id);
    assert.ok(html.includes(`state.${state.id}.1024x768/design.png`));
  }
  assert.ok(html.includes("all stable"));
  assert.ok(html.includes("1280x800: 1.50%"));
  assert.ok(html.includes("app-diff.png"));
  assert.ok(html.includes("shell r1"));
  results[0].selfCheck = { pass: false, summary: "4 px changed" };
  assert.ok(stateSheetHtml(book, { results }).includes("1 not stable"));
});

test("every app state has an opener, and every opener a state", async () => {
  const { APP_STATES } = await import("./visual-fidelity.mjs");
  const { APP_STATE_OPENERS } = await import("./visual-fidelity-capture.mjs");
  assert.deepEqual(
    Object.keys(APP_STATE_OPENERS).sort(),
    [...APP_STATES].sort(),
  );
  const book = JSON.parse(
    await readFile(
      path.join(REPOSITORY_ROOT, FIDELITY_DIRECTORY, "states.json"),
      "utf8",
    ),
  );
  const regions = JSON.parse(
    await readFile(
      path.join(REPOSITORY_ROOT, FIDELITY_DIRECTORY, "regions.json"),
      "utf8",
    ),
  );
  // Every state is opened by the state book or by a region.
  const used = new Set([
    ...book.states.map((state) => state.app).filter(Boolean),
    ...regions.regions.map((region) => region.app?.state).filter(Boolean),
  ]);
  assert.deepEqual([...used].sort(), [...APP_STATES].sort());
});

/** A stand-in page that records every locator the opener waits for. */
function recordingPage() {
  const waited = [];
  const actions = [];
  const events = [];
  let picked = false;
  const locator = (chain) => ({
    getByRole: (role, options) =>
      locator([
        ...chain,
        `role=${role} ${JSON.stringify(options ?? {}, (_key, value) => (value instanceof RegExp ? value.toString() : value))}`,
      ]),
    locator: (selector) => locator([...chain, selector]),
    getByLabel: (label) => locator([...chain, `label=${label}`]),
    getByTitle: (title) => locator([...chain, `title=${title}`]),
    scrollIntoViewIfNeeded: async () => events.push(["scroll", chain.at(-1)]),
    fill: async (value) => actions.push([chain.join(" >> "), "fill", value]),
    selectOption: async (value) =>
      actions.push([chain.join(" >> "), "selectOption", value]),
    getByText: (text, options) =>
      locator([...chain, `text=${text} ${JSON.stringify(options ?? {})}`]),
    first: () => locator([...chain, "first"]),
    focus: async () => actions.push([chain.join(" >> "), "focus"]),
    click: async () => {
      actions.push(chain.join(" >> "));
      events.push(["click", chain.at(-1)]);
      if (chain.at(-1).includes("File from this Mac")) picked = true;
    },
    isDisabled: async () => !picked,
    isEnabled: async () => picked,
    waitFor: async (options) => {
      waited.push(chain.join(" >> "));
      events.push([options?.state ?? "visible", chain.at(-1)]);
    },
  });
  return {
    waited,
    actions,
    events,
    goto: async () => actions.push("goto"),
    addInitScript: async () => undefined,
    evaluate: async (fn, origin) => actions.push([fn.name, origin]),
    ...locator([]),
  };
}

test("the add opener waits for the Add a source dialog's Link field", async () => {
  const { APP_STATE_OPENERS } = await import("./visual-fidelity-capture.mjs");
  const page = recordingPage();
  await APP_STATE_OPENERS.add(page, { origin: "http://127.0.0.1:1" });
  assert.equal(
    page.waited.at(-1),
    'role=dialog {"name":"Add a source"} >> [data-f="addurl"]',
  );
});

test("desktop File opener stages a native selection, without confirming Add or affecting Web", async () => {
  const { APP_STATE_OPENERS } = await import("./visual-fidelity-capture.mjs");
  const app = { origin: "https://127.0.0.1:1234" };
  const page = recordingPage();
  await APP_STATE_OPENERS["add-file-desktop"](page, app);
  assert.deepEqual(page.actions, [
    "goto",
    'role=link {"name":"/^Open Urban Heat Research in Research/"}',
    'role=navigation {"name":"Research"} >> [data-restab="library"]',
    ["installDesktopFileCaptureBridge", app.origin],
    'role=navigation {"name":"Research"} >> [data-restab="sources"]',
    'role=region {"name":"Research sources"} >> role=button {"name":"+ Add source"}',
    'role=region {"name":"Research sources"} >> role=dialog {"name":"Add a source"} >> role=tab {"name":"File","exact":true}',
    'role=region {"name":"Research sources"} >> role=dialog {"name":"Add a source"} >> role=group {"name":"Choose a file on this Mac","exact":true} >> role=button {"name":"File from this Mac"}',
  ]);
  assert.match(page.waited.at(-1), /text=Selected: Fairmount walk\.mov/);
  const web = recordingPage();
  await APP_STATE_OPENERS.add(web, app);
  assert.ok(web.actions.every((action) => typeof action === "string"));
});

test("desktop capture bridge exposes only a synthetic receipt and authenticated cloud reads", async () => {
  const { installDesktopFileCaptureBridge } =
    await import("./visual-fidelity-capture.mjs");
  const origin = "https://127.0.0.1:1234";
  const requests = [];
  const window = {
    location: { origin },
    fetch: async (...args) => {
      requests.push(args);
      return new Response('{"ok":true}', {
        headers: { "content-type": "application/json" },
      });
    },
  };
  // Evaluate the serialized function as Playwright does, with no Node closures.
  const install = runInNewContext(
    `(${installDesktopFileCaptureBridge.toString()})`,
    { window, URL },
  );
  assert.throws(
    () => install("https://elsewhere.test"),
    /isolated hosted page/,
  );
  install(origin);
  const bridge = window.researchVideoDesktop;
  const projectId = "00000000-0000-4000-8000-000000000001";
  const receipt = await bridge.pickLocalFile({ projectId });
  assert.deepEqual(JSON.parse(JSON.stringify(receipt)), {
    token: "00000000-0000-4000-8000-00000000f264",
    name: "Fairmount walk.mov",
  });
  await bridge.discardLocalFile({ projectId, token: receipt.token });
  await assert.rejects(
    bridge.commitLocalFile({ projectId, token: receipt.token }),
    /must not register/,
  );
  for (const input of [
    { target: "cloud", path: "/api/projects", method: "POST" },
    { target: "local", path: "/api/projects", method: "GET" },
    { target: "cloud", path: "/api/../../outside", method: "GET" },
  ])
    await assert.rejects(bridge.request(input), /only permits cloud reads/);
  assert.equal(requests.length, 0);
  const response = await bridge.request({
    target: "cloud",
    path: "/api/projects",
    method: "GET",
  });
  assert.equal(response.body, '{"ok":true}');
  assert.equal(response.status, 200);
  assert.equal(requests.length, 1);
  assert.equal(requests[0][0], `${origin}/cloud-api/api/projects`);
  assert.equal(requests[0][1].credentials, "same-origin");
  assert.equal(requests[0][1].redirect, "error");
  assert.throws(() => install(origin), /isolated hosted page/);
});

test("desktop File region and state book reach the selected panel at both sizes but remain pending", () => {
  const region = inputs.regions.regions.find(
    (entry) => entry.id === "research.local-files.add",
  );
  assert.equal(region.status, "pending");
  assert.deepEqual(region.viewports, ["1280x800", "1024x768"]);
  for (const viewport of region.viewports) {
    const allowed = exceptionsFor(inputs.exceptions, region.id, viewport);
    assert.deepEqual(allowed.ids, ["rs-df-21-native-file-panel-height"]);
    assert.deepEqual(allowed.sizes, [
      { design: { width: 438, height: 167 }, app: { width: 438, height: 117 } },
    ]);
    assert.deepEqual(allowed.rectangles, []);
    assert.deepEqual(allowed.ignore, []);
    assert.deepEqual(allowed.ignoreProperties, []);
    const mapped = regionAt(region, viewport);
    assert.equal(mapped.app.state, "add-file-desktop");
    assert.equal(
      mapped.app.selector,
      '[role="group"][aria-label="Choose a file on this Mac"]',
    );
    assert.match(
      mapped.design.selector,
      /Choose a file on this Mac \(fixture\)/,
    );
    const overview = inputs.regions.regions.find(
      (entry) => entry.id === `state.research-r14.desktop.add-file.${viewport}`,
    );
    assert.equal(overview.status, "pending");
    assert.equal(overview.app.state, "add-file-desktop");
    assert.equal(overview.app.selector, null);
  }
});

test("all ten pending Add a source regions compare the matching app state and pixel-aligned design frame", () => {
  const ids = [
    "research.add.link.1280",
    "research.add.link.1024",
    "research.add.file.1280",
    "research.add.file.1024",
    "research.add.typed.1280",
    "research.add.typed.1024",
    "research.add.link",
    "research.add.typed",
    "research.add.file",
    "research.add.typed.filled",
  ];
  for (const id of ids) {
    const region = inputs.regions.regions.find((entry) => entry.id === id);
    assert.ok(region, id);
    const file = id.startsWith("research.add.file");
    assert.equal(region.app?.state, file ? "add-file-desktop" : "add", id);
    for (const viewport of region.viewports) {
      const mapped = regionAt(region, viewport);
      assert.equal(mapped.design.frame, `#F${viewport.split("x")[0]}`, id);
      assert.ok(mapped.app.selector, id);
      assert.match(
        mapped.app.selector,
        /\[role="dialog"\]\[aria-modal="true"\]/,
      );
      if (file) {
        assert.ok(
          mapped.design.setup.some((step) =>
            step.target.selector?.includes("jump: add-file"),
          ),
          id,
        );
      }
    }
  }
});

test("the library-still opener waits for the still's decoded picture", async () => {
  const { APP_STATE_OPENERS } = await import("./visual-fidelity-capture.mjs");
  const page = recordingPage();
  await APP_STATE_OPENERS["library-still"](page, {
    origin: "http://127.0.0.1:1",
  });
  assert.equal(
    page.waited.at(-1),
    'role=region {"name":"Research library"} >> section[aria-label="Library item detail"] >> role=img {"name":"Thermal map of the Fairmount block"}',
  );
});

test("the still detail is measured in the app's library-still state", () => {
  const region = inputs.regions.regions.find(
    (entry) => entry.id === "research.stills.detail",
  );
  assert.ok(region);
  assert.equal(region.app?.state, "library-still");
  assert.equal(
    region.app.selector,
    'section[aria-label="Library item detail"]',
  );
  assert.deepEqual(region.viewports, ["1280x800", "1024x768"]);
  // The state book's full-window still detail opens the same app state.
  for (const viewport of region.viewports) {
    const state = inputs.regions.regions.find(
      (entry) =>
        entry.id === `state.research-r14.desktop.detail-still.${viewport}`,
    );
    assert.equal(state?.app?.state, "library-still", viewport);
  }
});

test("#915 all ten Library regions have real app-side captures without changing the locked still", async () => {
  const { APP_STATE_OPENERS, appFixtureModeForState, needsFreshApp } =
    await import("./visual-fidelity-capture.mjs");
  const regions = inputs.regions.regions.filter(({ id }) =>
    id.startsWith("research.library."),
  );
  assert.equal(regions.length, 10);
  for (const region of regions) {
    assert.equal(
      typeof APP_STATE_OPENERS[region.app?.state],
      "function",
      region.id,
    );
    assert.deepEqual(region.viewports, ["1280x800", "1024x768"]);
    if (region.id.startsWith("research.library.detail.")) {
      assert.deepEqual(region.design.frame, {
        "1280x800": "#F1280",
        "1024x768": "#F1024",
      });
    }
  }
  for (const state of ["library-audio", "library-unavailable"]) {
    assert.equal(appFixtureModeForState(state), "library-extra-details");
    assert.equal(needsFreshApp(state, undefined, false), true);
  }
  assert.equal(appFixtureModeForState("library-still"), undefined);
  assert.equal(
    needsFreshApp("library-still", "library-extra-details", false),
    true,
  );
  const still = regions.find(
    ({ id }) => id === "research.library.detail.still",
  );
  const locked = inputs.regions.regions.find(
    ({ id }) => id === "research.stills.detail",
  );
  assert.equal(locked.status, "locked");
  assert.deepEqual(still.design, locked.design);
  assert.equal(still.app.state, locked.app.state);
  assert.equal(still.app.selector, locked.app.selector);
});

test("#915 the synthetic refusal affects only the intended video in the supplemental fixture", async () => {
  const { emptyPlayerStub } = await import("./visual-fidelity-capture.mjs");
  const refusedId = "Fx3kW9qLm2A";
  for (const [fixtureId, videoId, expected] of [
    [null, refusedId, "ready"],
    [refusedId, "Rf7pT2vNc8E", "ready"],
    [refusedId, refusedId, "error 100"],
  ]) {
    const window = {};
    runInNewContext(emptyPlayerStub(fixtureId), { window, queueMicrotask });
    const result = await new Promise((resolve) => {
      new window.YT.Player(null, {
        videoId,
        events: {
          onReady: () => resolve("ready"),
          onError: ({ data }) => resolve(`error ${data}`),
        },
      });
    });
    assert.equal(result, expected);
  }
});

test("#915 Library export opener scrolls the loaded sheet into view", async () => {
  const { APP_STATE_OPENERS } = await import("./visual-fidelity-capture.mjs");
  const page = recordingPage();
  await APP_STATE_OPENERS["library-export"](page, {
    origin: "http://127.0.0.1:1",
    exportPreflight: { availableBytes: 1024 },
  });
  assert.deepEqual(page.events.slice(-2), [
    ["visible", "title=1,024 bytes available"],
    ["scroll", '[data-f="export-sheet"]'],
  ]);
});

test("#915 Library audio and unavailable clip openers wait for the real detail states", async () => {
  const { APP_STATE_OPENERS } = await import("./visual-fidelity-capture.mjs");
  const app = { origin: "http://127.0.0.1:1" };
  const audio = recordingPage();
  await APP_STATE_OPENERS["library-audio"](audio, app);
  assert.match(audio.actions.at(-1), /Heat doesn’t land evenly/);
  assert.match(audio.waited.at(-1), /Play selection/);
  const unavailable = recordingPage();
  await APP_STATE_OPENERS["library-unavailable"](unavailable, app);
  assert.ok(
    unavailable.actions.some(
      (action) =>
        typeof action === "string" &&
        action.includes("el asfalto guarda el calor"),
    ),
  );
  assert.match(unavailable.actions.at(-1), /Play this clip/);
  assert.match(unavailable.waited.at(-2), /data-player-state="error"/);
  assert.match(unavailable.waited.at(-1), /Playback unavailable/);
});

test("the web page openers wait for the article text and the failed status", async () => {
  const { APP_STATE_OPENERS } = await import("./visual-fidelity-capture.mjs");
  const article = recordingPage();
  await APP_STATE_OPENERS["source-article"](article, {
    origin: "http://127.0.0.1:1",
  });
  assert.equal(
    article.waited.at(-1),
    'role=region {"name":"Source workspace"} >> [data-text="1"]',
  );
  const failed = recordingPage();
  await APP_STATE_OPENERS["source-failed"](failed, {
    origin: "http://127.0.0.1:1",
  });
  assert.equal(
    failed.waited.at(-1),
    'role=region {"name":"Source workspace"} >> [data-f="other-pill"]',
  );
});

test("the web page source regions are locked with only the accepted differences (RS-DF-15, #258)", () => {
  // Pin each approved part, not just the union of effective masks.
  const article = "article";
  const failed = "failed";
  const wide = "1280x800";
  const compact = "1024x768";
  const both = "both";
  const toolbar = "div>div:0>div:0>div:0";
  const search = toolbar + ">div:0";
  const pictureDetails = "div>aside:1>div:0>details:5";
  const keywords = "div>div:0>div:0>div:1";
  const rect = (x, y, width, height) => ({ x, y, width, height });
  const ignore = (path, ...properties) => ({ path, properties });
  const part = (region, viewport, rectangles = [], ignores = []) => [
    "research.source.web-page." + region,
    viewport,
    rectangles,
    ignores,
  ];

  const pinned = {
    "web-page-failed-reason-text": [
      part(
        failed,
        both,
        [],
        [ignore("div>div:0>span:1>span:0", "text", "box.width", "box.x")],
      ),
      part(failed, wide, [rect(371, 68, 538, 14), rect(462, 89, 355, 14)]),
      part(failed, compact, [rect(243, 68, 538, 14), rect(334, 89, 355, 14)]),
    ],
    "web-page-inline-pictures": [
      part(
        article,
        both,
        [],
        [
          ignore(search, "box.width"),
          ignore(search + ">input:0", "box.width"),
          ignore(search + ">span:1", "box.x"),
          ignore(search + ">span:1>span:0", "box.x"),
          ignore(toolbar + ">button:1", "box.x"),
          ignore(toolbar + ">button:2", "box.x"),
          ignore(toolbar + ">label:3", "text", "box.width", "box.x"),
          ignore(toolbar + ">label:3>input:0", "box.x"),
          ignore(pictureDetails + ">div:1", "box.height"),
          ignore(pictureDetails + ">summary:0", "text"),
        ],
      ),
      part(article, wide, [rect(682, 10, 201, 30), rect(991, 437, 15, 10)]),
      part(article, compact, [rect(466, 10, 201, 30), rect(775, 477, 15, 10)]),
    ],
    "web-page-keyword-order": [
      part(
        article,
        both,
        [rect(105, 48, 325, 24), rect(436, 48, 6, 24), rect(541, 48, 6, 24)],
        [
          ignore(keywords + ">button:1", "aria.aria-label", "box.width"),
          ignore(keywords + ">button:1>span:0", "text", "box.width"),
          ignore(keywords + ">button:1>span:1", "box.x"),
          ignore(keywords + ">button:1>span:1>span:0", "text", "box.x"),
          ignore(
            keywords + ">button:2",
            "aria.aria-label",
            "box.width",
            "box.x",
          ),
          ignore(keywords + ">button:2>span:0", "text", "box.width", "box.x"),
          ignore(keywords + ">button:2>span:1", "box.x"),
          ignore(keywords + ">button:2>span:1>span:0", "box.x"),
          ignore(
            keywords + ">button:3",
            "aria.aria-label",
            "box.width",
            "box.x",
          ),
          ignore(keywords + ">button:3>span:0", "text", "box.width", "box.x"),
          ignore(keywords + ">button:3>span:1", "box.x"),
          ignore(keywords + ">button:3>span:1>span:0", "box.x"),
          ignore(
            keywords + ">button:4",
            "aria.aria-label",
            "box.width",
            "box.x",
          ),
          ignore(keywords + ">button:4>span:0", "text", "box.width", "box.x"),
          ignore(keywords + ">button:4>span:1>span:0", "text"),
        ],
      ),
    ],
    "review-frame-subpixel": [
      part(article, wide, [rect(27, 20, 99, 13), rect(929, 358, 218, 13)]),
      part(failed, wide, [
        rect(445, 124, 115, 13),
        rect(595, 124, 80, 13),
        rect(710, 124, 125, 13),
      ]),
      part(article, compact, [rect(27, 20, 99, 13)]),
      part(failed, compact, [
        rect(317, 124, 115, 13),
        rect(467, 124, 80, 13),
        rect(582, 124, 125, 13),
      ]),
    ],
    "review-frame-corners": [
      part(article, wide, [rect(0, 598, 9, 9), rect(1271, 598, 9, 9)]),
      part(failed, wide, [rect(0, 598, 9, 9), rect(1271, 598, 9, 9)]),
      part(article, compact, [rect(0, 564, 9, 9), rect(1015, 564, 9, 9)]),
      part(failed, compact, [rect(0, 533, 9, 9), rect(1015, 533, 9, 9)]),
    ],
    "rs-644-refusal-accessibility": [
      part(
        article,
        wide,
        [],
        [
          ignore(
            "div>div:0>div:0>div:0>label:3>input:0",
            "aria.aria-disabled",
            "aria.aria-description",
          ),
        ],
      ),
      part(
        article,
        compact,
        [],
        [
          ignore(
            "div>div:0>div:0>div:0>label:3>input:0",
            "aria.aria-disabled",
            "aria.aria-description",
          ),
        ],
      ),
      part(
        failed,
        wide,
        [],
        [
          ignore("div>div:0>div:2>button:0", "aria.aria-disabled"),
          ignore("div>div:0>div:2>button:1", "aria.aria-disabled"),
        ],
      ),
      part(
        failed,
        compact,
        [],
        [
          ignore("div>div:0>div:2>button:0", "aria.aria-disabled"),
          ignore("div>div:0>div:2>button:1", "aria.aria-disabled"),
        ],
      ),
    ],
  };
  const webPageRegions = new Set([
    "research.source.web-page.article",
    "research.source.web-page.failed",
  ]);
  const touching = inputs.exceptions.exceptions.filter((exception) =>
    (exception.applies ?? [exception]).some((p) =>
      webPageRegions.has(p.region),
    ),
  );
  assert.deepEqual(
    touching.map((exception) => exception.id),
    Object.keys(pinned),
    "web page exception IDs",
  );
  for (const exception of touching) {
    assert.equal(
      exception.approval.link,
      exception.id === "rs-644-refusal-accessibility"
        ? "https://github.com/mbelinkie/vera-research-video-clips/issues/644#issuecomment-7859788497"
        : "https://github.com/mbelinkie/vera-research-video-clips/issues/258#issuecomment-7591544049",
      exception.id,
    );
    const actual = (exception.applies ?? [exception])
      .filter(
        (p) =>
          exception.id !== "rs-644-refusal-accessibility" ||
          webPageRegions.has(p.region),
      )
      .map((p) => [
        p.region,
        p.viewport ?? both,
        p.pixels?.rectangles ?? [],
        p.structure?.ignore ?? [],
      ]);
    assert.deepEqual(actual, pinned[exception.id], exception.id);
  }
  const expected = {
    "research.source.web-page.article": "source-article",
    "research.source.web-page.failed": "source-failed",
  };
  for (const [id, state] of Object.entries(expected)) {
    const region = inputs.regions.regions.find((entry) => entry.id === id);
    assert.ok(region, id);
    assert.equal(region.app?.state, state, id);
    assert.equal(region.status, "locked");
    assert.deepEqual(region.viewports, ["1280x800", "1024x768"]);
    for (const viewport of region.viewports) {
      const allowed = exceptionsFor(inputs.exceptions, id, viewport);
      assert.deepEqual(allowed.sizes, [], id + " " + viewport);
      // Check that the runtime resolver consumes exactly the pinned allowances.
      const expectedParts = Object.values(pinned)
        .flat()
        .filter(
          ([region, scope]) =>
            region === id && (scope === both || scope === viewport),
        );
      assert.deepEqual(
        allowed.rectangles,
        expectedParts.flatMap(([, , rectangles]) => rectangles),
        id + " " + viewport + " rectangles",
      );
      assert.deepEqual(
        allowed.ignore,
        expectedParts.flatMap(([, , , ignores]) => ignores),
        id + " " + viewport + " ignored paths",
      );
      assert.deepEqual(allowed.ids, [
        ...(state === "source-article"
          ? ["web-page-inline-pictures", "web-page-keyword-order"]
          : ["web-page-failed-reason-text"]),
        "review-frame-subpixel",
        "review-frame-corners",
        "rs-644-refusal-accessibility",
      ]);
      assert.deepEqual(allowed.ignoreProperties, []);
      assert.deepEqual(
        allowed.elementCounts,
        state === "source-article" ? [{ design: 153, app: 139 }] : [],
      );
    }
    assert.ok(region.app.selector, id);
    assert.deepEqual(region.design.frame, {
      "1280x800": "#F1280",
      "1024x768": "#F1024",
    });
    assert.deepEqual(region.design.frameHeight, {
      "1280x800": 737.9375,
      "1024x768": 701.9375,
    });
    assert.equal(regionAt(region, "1280x800").design.frameHeight, 737.9375);
    assert.equal(regionAt(region, "1024x768").design.frameHeight, 701.9375);
  }
});

test("#1009 design frame heights are restricted to the approved r14 web-page locks", () => {
  const { regions, references } = inputs;
  const id = "research.source.web-page.article";
  const heights = { "1280x800": 737.9375, "1024x768": 701.9375 };
  assert.doesNotThrow(() => validateRegionMap(regions, references));
  assert.deepEqual(
    regions.regions
      .filter((r) => r.design.frameHeight !== undefined)
      .map((r) => r.id),
    [id, "research.source.web-page.failed"],
  );
  for (const invalid of [
    738,
    null,
    { "1280x800": 737.9375 },
    { ...heights, "1024x768": 768 },
    { "1280x800": 738, "1024x768": 702 },
    { ...heights, "1280x800": "737.9375" },
    { ...heights, extra: 1 },
  ]) {
    const map = clone(regions);
    map.regions.find((r) => r.id === id).design.frameHeight = invalid;
    assert.throws(
      () => validateRegionMap(map, references),
      /frameHeight requires/,
    );
  }
  const wrongRegion = clone(regions);
  wrongRegion.regions.find(
    (r) => r.id === "research.source.video.head",
  ).design.frameHeight = heights;
  assert.throws(
    () => validateRegionMap(wrongRegion, references),
    /frameHeight requires/,
  );
  const wrongFrame = clone(regions);
  wrongFrame.regions.find((r) => r.id === id).design.frame["1024x768"] =
    "#F1280";
  assert.throws(
    () => validateRegionMap(wrongFrame, references),
    /frameHeight requires/,
  );
});

test("the still detail's design frame sits on a whole pixel at both sizes (RS-DF-17, #260)", () => {
  // Without it, #F1280's y = 938.265625 moves the source card's bottom
  // border and the Logged by line one pixel row (#380).
  const region = inputs.regions.regions.find(
    (entry) => entry.id === "research.stills.detail",
  );
  assert.equal(regionAt(region, "1280x800").design.frame, "#F1280");
  assert.equal(regionAt(region, "1024x768").design.frame, "#F1024");
  // Locked with the differences pinned in the next test.
  assert.equal(region.status, "locked");
});

test("the still detail's seven accepted differences are pinned (RS-DF-17, #260)", async () => {
  // Each part as [viewport, accepted size, masked rectangles, ignored
  // "path[/* for its subtree] properties"]. Growing a mask, ignoring another
  // element or property, or changing a size fails here.
  const pinned = {
    "still-item-code": [
      [
        "1280x800",
        "",
        "30,15,94,18",
        "section aria.aria-label",
        "section>div:0>h2:0/* box.width",
        "section>div:0>h2:0>span:0 text",
        "section>div:0>span:1/* box.x",
        "section>div:0>span:2/* box.x",
        "section>div:0>div:3 box.x box.width",
        "section>div:0>div:4>button:0 aria.aria-label",
      ],
      [
        "1024x768",
        "",
        "146,10,99,28",
        "section aria.aria-label",
        "section>div:0>h2:1/* box.width",
        "section>div:0>h2:1>span:0 text",
        "section>div:0>span:2/* box.x",
        "section>div:0>span:3/* box.x",
        "section>div:0>div:4 box.x box.width",
        "section>div:0>div:5>button:0 aria.aria-label",
      ],
    ],
    "still-list-position": [
      [
        "1280x800",
        "",
        "115,15,53,18",
        "section>div:0>span:2/* box.width",
        "section>div:0>span:2>span:0 text",
      ],
      [
        "1024x768",
        "",
        "245,10,55,28",
        "section>div:0>span:3/* box.width",
        "section>div:0>span:3>span:0 text",
      ],
    ],
    "image-source-uploader": [
      [
        "both",
        "",
        "33,435,186,13",
        "section>div:1>div:2>span:1>span:0 text box.width",
      ],
    ],
    "prototype-open-source": [
      [
        "both",
        "",
        "20,506,280,30 20,553,443,11",
        "section>div:1>div:4>button:0/* box.width box.x style.background-color style.border-top-color style.border-right-color style.border-bottom-color style.border-left-color style.color style.cursor style.font-weight style.outline-color style.padding-left style.padding-right",
        "section>div:1>div:4>button:1/* box.x",
      ],
    ],
    "still-comments": [
      [
        "1280x800",
        "520x624>520x564",
        "",
        "elements 40>35",
        "section box.height",
        "section>div:1 box.height",
      ],
      [
        "1024x768",
        "1024x594>1008x564",
        "",
        "elements 40>35",
        "section box.height",
        "section>div:1 box.height",
      ],
    ],
    "compact-page-scrollbar": [
      [
        "1024x768",
        "",
        "802,10,202,28",
        "section box.width",
        "section>div:0 box.width",
        "section>div:0>div:5/* box.x",
        "section>div:0>button:6/* box.x",
        "section>div:0>button:7/* box.x",
      ],
    ],
    "compact-open-focus": [
      [
        "1024x768",
        "",
        "146,10,57,28",
        "section>div:0>h2:1 style.border-top-left-radius style.border-top-right-radius style.border-bottom-left-radius style.border-bottom-right-radius style.outline-color style.outline-style style.outline-width",
      ],
    ],
  };
  const accepted = inputs.exceptions.exceptions.filter((exception) =>
    (exception.applies ?? [exception]).some(
      (part) => part.region === "research.stills.detail",
    ),
  );
  assert.deepEqual(
    accepted.map((exception) => exception.id),
    Object.keys(pinned).map((id) => `rs-df-17-${id}`),
  );
  for (const exception of accepted) {
    assert.equal(
      exception.approval.link,
      "https://github.com/mbelinkie/vera-research-video-clips/issues/260#issuecomment-7573109578",
    );
    const parts = exception.applies.map((part) => {
      assert.equal(part.region, "research.stills.detail");
      const size = part.size
        ? `${part.size.design.width}x${part.size.design.height}>${part.size.app.width}x${part.size.app.height}`
        : "";
      return [
        part.viewport ?? "both",
        size,
        (part.pixels?.rectangles ?? [])
          .map(({ x, y, width, height }) => [x, y, width, height].join(","))
          .join(" "),
        ...(part.structure?.elements
          ? [
              `elements ${part.structure.elements.design}>${part.structure.elements.app}`,
            ]
          : []),
        ...(part.structure?.ignore ?? []).map(
          (entry) =>
            `${entry.path}${entry.subtree ? "/*" : ""} ${entry.properties.join(" ")}`,
        ),
      ];
    });
    assert.deepEqual(parts, pinned[exception.id.slice("rs-df-17-".length)]);
  }
  // With these, both sizes compare identical. The element count (40 vs 35,
  // the design's trailing comments block) is accepted only at those exact
  // counts by `structure.elements`, pinned above as `elements 40>35`.
  // The ⋯ and ✕ fallback glyphs match only because the still detail lets
  // Chromium synthesize bold, as the design does (#397).
  const css = await readFile("apps/web/src/styles.css", "utf8");
  assert.match(
    css,
    /\.research-still-detail > section \{\s*font-synthesis: weight style small-caps;/,
  );
});

test("a region may name the design frame that stands for the app's window, per viewport", () => {
  const { references, regions } = inputs;
  const web = regions.regions.find(
    (region) => region.id === "research.local-files.web",
  );
  assert.equal(regionAt(web, "1280x800").design.frame, "#F1280");
  assert.equal(regionAt(web, "1024x768").design.frame, "#F1024");

  const bad = clone(regions);
  bad.regions.find((region) => region.id === web.id).design.frame = {
    "1280x800": 3,
    "1024x768": "#F1024",
  };
  assert.throws(
    () => validateRegionMap(bad, references),
    /design frame must be a selector/,
  );
});

test("the design frame is moved to the nearest whole pixel, never further", async () => {
  const { frameShift } = await import("./visual-fidelity-capture.mjs");
  // The r14 review page puts #F1280 at y = 938.265625 (RS-DF-21, #264).
  assert.deepEqual(frameShift({ x: 160, y: 938.265625 }), {
    x: 0,
    y: -0.265625,
  });
  assert.deepEqual(frameShift({ x: 10.75, y: 1760.5 }), { x: 0.25, y: 0.5 });
  assert.deepEqual(frameShift({ x: 0, y: 0 }), { x: 0, y: 0 });
  assert.equal(frameShift({ x: 0, y: 737.9375 }).y, 0.0625);
  assert.equal(frameShift({ x: 0, y: 701.9375 }).y, 0.0625);
});

test("VERA Web's File panel is locked at both sizes (RS-DF-21, #264)", () => {
  const region = inputs.regions.regions.find(
    (entry) => entry.id === "research.local-files.web",
  );
  assert.equal(region.status, "locked");
  assert.deepEqual(region.viewports, ["1280x800", "1024x768"]);
  assert.equal(region.app?.state, "add");
});

test("the hide note text is locked and the whole note is measured, without masking its corners (RS-DF-20, #263)", () => {
  const { regions, exceptions } = inputs;
  const byId = (id) => regions.regions.find((region) => region.id === id);
  const whole = byId("research.sources.hide-status");
  assert.equal(whole.status, "pending");
  assert.deepEqual(whole.viewports, ["1280x800", "1024x768"]);
  const content = byId("research.sources.hide-status.content");
  assert.equal(content.status, "locked");
  assert.deepEqual(content.viewports, ["1280x800", "1024x768"]);
  const blocks = [
    '[role="status"]:has(> [data-f="undohide"]) > span',
    '[role="status"] > [data-f="undohide"]',
  ];
  assert.deepEqual(content.design.selector, blocks);
  assert.deepEqual(content.app.selector, blocks);
  const touching = exceptions.exceptions.filter((exception) =>
    (exception.applies ?? [exception]).some((part) =>
      part.region.startsWith("research.sources.hide-status"),
    ),
  );
  assert.deepEqual(
    touching.map((exception) => exception.id),
    ["hide-status-subpixel-text"],
  );
  const [text] = touching;
  assert.equal(
    text.approval.link,
    "https://github.com/mbelinkie/vera-research-video-clips/issues/263#issuecomment-7591544660",
  );
  // The text rows only, at both sizes; positions and styles still compare.
  assert.deepEqual(
    text.applies.map((part) => [
      part.region,
      part.viewport,
      part.pixels.rectangles,
      part.structure,
    ]),
    [
      ...["1280x800", "1024x768"].map((viewport) => [
        "research.sources.hide-status.content",
        viewport,
        [{ x: 1, y: 6, width: 473, height: 14 }],
        undefined,
      ]),
      ...["1280x800", "1024x768"].map((viewport) => [
        "research.sources.hide-status",
        viewport,
        [{ x: 21, y: 17, width: 473, height: 14 }],
        undefined,
      ]),
    ],
  );
  for (const viewport of ["1280x800", "1024x768"]) {
    assert.deepEqual(
      exceptionsFor(exceptions, "research.sources.hide-status", viewport).ids,
      ["hide-status-subpixel-text"],
    );
  }
});

test("a capture that changes the sample records is followed by a fresh app host", async () => {
  // RS-DF-20 (#361) hides a source in its setup; on a shared host that left the
  // source hidden for every later region, so the locked source row went missing.
  const { changesAppRecords } = await import("./visual-fidelity-capture.mjs");
  const origin = "https://127.0.0.1:4443";
  const projects = `${origin}/cloud-api/v1/projects/p1`;
  assert.equal(
    changesAppRecords("PATCH", `${projects}/sources/s1`, origin),
    true,
  );
  assert.equal(
    changesAppRecords("POST", `${projects}/sources/s1/comments`, origin),
    true,
  );
  assert.equal(
    changesAppRecords("DELETE", `${projects}/items/i1`, origin),
    true,
  );
  assert.equal(changesAppRecords("PUT", `${projects}/settings`, origin), true);
  // Reads, sign-in and other hosts leave the records alone.
  assert.equal(changesAppRecords("GET", `${projects}/sources`, origin), false);
  assert.equal(changesAppRecords("HEAD", `${projects}/sources`, origin), false);
  assert.equal(
    changesAppRecords("OPTIONS", `${projects}/sources`, origin),
    false,
  );
  assert.equal(
    changesAppRecords("POST", `${origin}/cloud-api/auth/refresh`, origin),
    false,
  );
  assert.equal(
    changesAppRecords("POST", `${origin}/index.html`, origin),
    false,
  );
  assert.equal(
    changesAppRecords("POST", "https://elsewhere.test/cloud-api/v1/x", origin),
    false,
  );
});

test("RS-DF-10: TL1104 shell r2 is locked with the same bytes as Authoring's lock", () => {
  const design = inputs.references.designs.find(
    (d) => d.id === "tl1104-shell-r2",
  );
  assert.ok(design, "tl1104-shell-r2 is a locked reference");
  assert.equal(design.role, "feature");
  // The same hashes vera-script-to-timeline locks for TL#1104 (its
  // design/fidelity/references.json), so both gates render one file.
  assert.equal(
    design.source.files["TL1104 VERA shell r2.dc.html"].sha256,
    "acab0fe7ff376aef95acee92cca81bb705c920b84225a05295afed3f7c77fb11",
  );
  assert.equal(
    design.source.files["support.js"].sha256,
    "8fe7df74405f3c55f49b7249c74ea1397e65d07dea2b1bd3b4a489bec2e28cbe",
  );
  assert.equal(design.entries.default, "TL1104 VERA shell r2.dc.html");
});

test("RS-DF-10: the state book holds every TL1104 state the ticket names", async () => {
  const book = JSON.parse(
    await readFile(
      path.join(REPOSITORY_ROOT, FIDELITY_DIRECTORY, "states.json"),
      "utf8",
    ),
  );
  const ids = [
    "research-producer",
    "research-invited",
    "research-viewer",
    "research-long-name",
    "research-long-sync-failed",
    "research-sync-failed",
    "research-not-member",
    "research-library",
    "account-menu",
    "project-settings",
    "new-blank",
  ].map((id) => `tl1104.${id}`);
  for (const id of ids) {
    const state = book.states.find((s) => s.id === id);
    assert.ok(state, `missing ${id}`);
    // Preserve the state id while moving only the settings authority to r7.
    const authority =
      id === "tl1104.project-settings"
        ? "tl1106-settings-r7"
        : /^tl1104\.research-/.test(id)
          ? "tl1104-shell-r2-research-848"
          : "tl1104-shell-r2";
    assert.equal(state.design, authority);
    assert.equal(state.governing, authority);
    assert.deepEqual(state.viewports, ["1280x800", "1024x768"]);
    assert.ok(state.region.includes("RS-DF-10"));
    // The design's own harness: pick the screen, then the state in its select.
    const wide = state.setup["1280x800"];
    assert.ok(wide.some((step) => step.action === "select"));
    // 1024 first presses the harness's own size button.
    assert.equal(state.setup["1024x768"][0].target.name, "1024 × 768");
  }
  const regions = stateBookRegions(book, inputs.references);
  for (const id of ids) {
    for (const viewport of ["1280x800", "1024x768"]) {
      const region = regions.find((r) => r.id === `state.${id}.${viewport}`);
      assert.ok(region);
      assert.equal(region.design.selector, "[data-frame]");
      assert.equal(region.design.frame, "[data-frame]");
    }
  }
});

test("a select step needs the option value", () => {
  const { references } = inputs;
  const state = (step) => ({
    schemaVersion: 1,
    states: [
      {
        id: "x.select",
        design: "tl1104-shell-r2",
        entry: "default",
        screen: "s",
        name: "n",
        governing: "tl1104-shell-r2",
        viewports: ["1280x800"],
        frame: "[data-frame]",
        setup: [step],
        app: null,
        region: ["RS-DF-10"],
      },
    ],
  });
  assert.doesNotThrow(() =>
    stateBookRegions(
      state({ action: "select", value: "a", target: { selector: "select" } }),
      references,
    ),
  );
  assert.throws(
    () =>
      stateBookRegions(
        state({ action: "select", target: { selector: "select" } }),
        references,
      ),
    /select needs the option value/,
  );
});

test("the source-audio opener waits for the interview's live Sound form", async () => {
  const { APP_STATE_OPENERS } = await import("./visual-fidelity-capture.mjs");
  const page = recordingPage();
  await APP_STATE_OPENERS["source-audio"](page, {
    origin: "http://127.0.0.1:1",
  });
  assert.equal(
    page.waited.at(-1),
    'role=region {"name":"Audio workspace"} >> .audio-form',
  );
});

test("the historical pending audio card reference maps to the live Sound form", () => {
  const region = inputs.regions.regions.find(
    (entry) => entry.id === "research.source.audio.selection",
  );
  assert.ok(region);
  assert.equal(region.design.selector, "#card-audio");
  assert.equal(region.app?.state, "source-audio");
  assert.equal(region.app.selector, ".audio-form");
  assert.equal(region.status, "pending");
  assert.deepEqual(region.viewports, ["1280x800", "1024x768"]);
});

test("RS-DF-23 opens the real Page picture and isolates its seed without locking the region", async () => {
  const { APP_STATE_OPENERS, openPageWorkspace, pageFixtureModeForState } =
    await import("./visual-fidelity-capture.mjs");
  const region = inputs.regions.regions.find(
    (entry) => entry.id === "research.page.workspace",
  );
  assert.equal(region.status, "pending");
  assert.equal(region.design.selector, '[data-f="picwrap"]');
  assert.deepEqual(region.app, {
    state: "source-page-workspace",
    selector: '.research-page-workspace [data-f="picwrap"]',
  });
  const book = JSON.parse(
    await readFile(
      path.join(REPOSITORY_ROOT, FIDELITY_DIRECTORY, "states.json"),
      "utf8",
    ),
  );
  const state = book.states.find(
    (entry) => entry.id === "research-r5-workspace.default",
  );
  assert.equal(state.app, region.app.state);
  assert.equal(state.entry, "page-workspace");
  assert.deepEqual(state.setup, []);
  assert.deepEqual(state.viewports, ["1280x800", "1024x768"]);
  assert.equal(pageFixtureModeForState(state.app), "empty");
  assert.equal(pageFixtureModeForState("source-article"), undefined);
  assert.equal(pageFixtureModeForState("library"), undefined);
  const app = { origin: "https://127.0.0.1:1" };
  const page = recordingPage();
  await APP_STATE_OPENERS[state.app](page, app);
  assert.match(page.actions.at(-1), /Page picture/);
  assert.match(page.waited.at(-1), /Saved page picture/);
  const grouped = recordingPage();
  await openPageWorkspace(grouped, app, "grouped");
  assert.match(grouped.waited.at(-1), /role=button/);
  const failed = recordingPage();
  await openPageWorkspace(failed, app, "failed");
  assert.match(failed.waited.at(-1), /Try picture again/);
  assert.deepEqual(
    failed.events.filter(([, entry]) => entry.includes("Saved page picture")),
    [["hidden", 'role=img {"name":"Saved page picture"}']],
  );
});

test("RS-DF-23 newer-head evidence makes an authenticated exact-head edit after mounting", async () => {
  const { openPageWorkspace } = await import("./visual-fidelity-capture.mjs");
  const page = recordingPage();
  const app = {
    origin: "https://127.0.0.1:1",
    pageFixture: {
      projectId: "p",
      pageId: "page",
      groupId: "g",
      head: { revision: 5, revisionHash: "hash" },
    },
  };
  page.request = {
    get: async (url) => {
      assert.equal(url, app.origin + "/cloud-api/api/session");
      assert.match(page.waited.at(-1), /role=button/);
      return {
        ok: () => true,
        json: async () => ({ csrfToken: "fixture-token" }),
      };
    },
    post: async (url, options) => {
      assert.equal(
        url,
        app.origin + "/cloud-api/api/projects/p/pages/page/edits",
      );
      assert.deepEqual(options.headers, {
        origin: app.origin,
        "x-vera-csrf": "fixture-token",
      });
      assert.deepEqual(options.data.expected, app.pageFixture.head);
      assert.equal(options.data.edit.groupId, "g");
      return { ok: () => true, status: () => 200 };
    },
  };
  await openPageWorkspace(page, app, "newer");
  assert.match(page.waited.at(-1), /View latest saved revision/);
});

test("#536 app fixture modes and mutation isolation cover every new state", async () => {
  const {
    APP_STATE_OPENERS,
    pageFixtureModeForState,
    mutatesPageFixture,
    needsFreshApp,
  } = await import("./visual-fidelity-capture.mjs");
  for (const [suffix, mode, mutates] of [
    ["", "empty", false],
    ["-failed", "failed", false],
    ["-grouped-spotlight", "grouped", false],
    ["-reviewed", "grouped", true],
    ["-changed-since-review", "grouped", true],
  ]) {
    const state = "source-page-workspace" + suffix;
    assert.equal(typeof APP_STATE_OPENERS[state], "function");
    assert.equal(pageFixtureModeForState(state), mode);
    assert.equal(mutatesPageFixture(state), mutates);
    assert.equal(needsFreshApp(state, mode, false), mutates);
    assert.equal(needsFreshApp(state, mode, true), true);
    assert.equal(needsFreshApp(state, undefined, false), true);
  }
  assert.equal(pageFixtureModeForState("library"), undefined);
  assert.equal(needsFreshApp("library", undefined, false), false);
  assert.equal(needsFreshApp("library", "grouped", false), true);
  assert.equal(
    needsFreshApp("source-page-workspace-grouped-spotlight", "grouped", true),
    true,
  );
});

test("#536 marks mutating captures dirty before an opener can fail", async () => {
  const { openIsolatedApp, needsFreshApp } =
    await import("./visual-fidelity-capture.mjs");
  for (const suffix of [
    "reviewed",
    "changed-since-review",
    "grouped-spotlight",
  ]) {
    const state = "source-page-workspace-" + suffix;
    const events = [];
    let dirty = false;
    await assert.rejects(
      openIsolatedApp(
        state,
        async (actual) => {
          assert.equal(actual, state);
          events.push("fresh");
        },
        () => {
          dirty = true;
          events.push("dirty");
        },
        async () => {
          events.push("open");
          throw new Error("capture failed");
        },
      ),
      /capture failed/,
    );
    const mutating = suffix !== "grouped-spotlight";
    assert.deepEqual(
      events,
      mutating ? ["fresh", "dirty", "open"] : ["fresh", "open"],
    );
    assert.equal(
      needsFreshApp(
        "source-page-workspace-grouped-spotlight",
        "grouped",
        dirty,
      ),
      mutating,
    );
  }
});

test("#536 failed and grouped Spotlight openers await distinct actual UI outcomes", async () => {
  const { APP_STATE_OPENERS } = await import("./visual-fidelity-capture.mjs");
  const app = { origin: "https://127.0.0.1:1" };
  const failed = recordingPage();
  await APP_STATE_OPENERS["source-page-workspace-failed"](failed, app);
  assert.deepEqual(failed.events.slice(-2), [
    ["hidden", 'role=img {"name":"Saved page picture"}'],
    ["visible", 'role=button {"name":"Try picture again"}'],
  ]);
  const grouped = recordingPage();
  await APP_STATE_OPENERS["source-page-workspace-grouped-spotlight"](
    grouped,
    app,
  );
  assert.deepEqual(grouped.events.slice(-8), [
    ["visible", 'role=img {"name":"Saved page picture"}'],
    ["visible", 'role=button {"name":"/^Revenue figures,/"}'],
    ["visible", 'role=button {"name":"/^Top comment,/"}'],
    ["click", 'role=button {"name":"/^Revenue figures,/"}'],
    ["click", '[data-f="spot"]'],
    ["visible", '[data-f="spot"][aria-pressed="true"]'],
    [
      "visible",
      'text=Spotlight preview of Revenue figures: what the video will show. Click elsewhere or press Escape to return to outlines. {"exact":true}',
    ],
    ["attached", "svg mask"],
  ]);
});

function pageEditFixture({
  sessionOk = true,
  csrfToken = "fixture-token",
  editOk = true,
} = {}) {
  const page = recordingPage();
  const app = {
    origin: "https://127.0.0.1:1",
    pageFixture: {
      projectId: "p",
      pageId: "page",
      groupId: "g",
      head: { revision: 5, revisionHash: "hash" },
    },
  };
  page.request = {
    get: async (url) => {
      assert.equal(url, app.origin + "/cloud-api/api/session");
      assert.deepEqual(page.events.slice(-2), [
        ["visible", 'role=img {"name":"Saved page picture"}'],
        ["visible", 'role=button {"name":"/^Revenue figures,/"}'],
      ]);
      page.events.push(["GET", "session"]);
      return { ok: () => sessionOk, json: async () => ({ csrfToken }) };
    },
    post: async (url, options) => {
      assert.equal(
        url,
        app.origin + "/cloud-api/api/projects/p/pages/page/edits",
      );
      assert.deepEqual(options, {
        headers: { origin: app.origin, "x-vera-csrf": csrfToken },
        data: {
          expected: app.pageFixture.head,
          edit: {
            kind: "rename_group",
            groupId: "g",
            name: "Updated revenue figures",
          },
          idempotencyKey: "fidelity-page-newer-head",
        },
      });
      page.events.push(["POST", "edit"]);
      return { ok: () => editOk, status: () => (editOk ? 200 : 409) };
    },
  };
  return { page, app };
}

test("#536 changed stays pinned while reviewed explicitly adopts the newer saved head", async () => {
  const { APP_STATE_OPENERS } = await import("./visual-fidelity-capture.mjs");
  const latest = 'role=button {"name":"View latest saved revision"}';
  const oldGroup = 'role=button {"name":"/^Revenue figures,/"}';
  const newGroup = 'role=button {"name":"/^Updated revenue figures,/"}';
  const picture = 'role=img {"name":"Saved page picture"}';
  for (const [state, tail] of [
    [
      "changed-since-review",
      [
        ["visible", picture],
        ["hidden", newGroup],
        ["visible", oldGroup],
        ["visible", latest],
      ],
    ],
    [
      "reviewed",
      [
        ["click", latest],
        ["visible", newGroup],
        ["visible", picture],
        ["hidden", oldGroup],
        ["hidden", latest],
      ],
    ],
  ]) {
    const { page, app } = pageEditFixture();
    await APP_STATE_OPENERS["source-page-workspace-" + state](page, app);
    assert.deepEqual(page.events.slice(-(tail.length + 3)), [
      ["GET", "session"],
      ["POST", "edit"],
      ["visible", latest],
      ...tail,
    ]);
  }
});

test("#536 saved-head opener refuses missing receipt, bad session, CSRF and failed CAS", async () => {
  const { APP_STATE_OPENERS, openPageWorkspace } =
    await import("./visual-fidelity-capture.mjs");
  const open = APP_STATE_OPENERS["source-page-workspace-reviewed"];
  for (const [options, error, posts] of [
    [{ sessionOk: false }, /session unavailable/, 0],
    [{ csrfToken: "" }, /CSRF unavailable/, 0],
    [{ csrfToken: null }, /CSRF unavailable/, 0],
    [{ editOk: false }, /Page edit failed \(409\)/, 1],
  ]) {
    const { page, app } = pageEditFixture(options);
    await assert.rejects(open(page, app), error);
    assert.equal(
      page.events.filter(([event]) => event === "POST").length,
      posts,
    );
    assert.ok(
      page.events.every(
        ([, target]) => !target.includes("View latest saved revision"),
      ),
    );
  }
  for (const head of [
    undefined,
    { revision: 0, revisionHash: "hash" },
    { revision: 5, revisionHash: "" },
  ]) {
    const { page, app } = pageEditFixture();
    app.pageFixture.head = head;
    await assert.rejects(open(page, app), /exact head/);
    assert.ok(
      page.events.every(([event]) => event !== "GET" && event !== "POST"),
    );
  }
  const { page, app } = pageEditFixture();
  await assert.rejects(
    openPageWorkspace(page, app, "typo"),
    /unknown Page opener mode/,
  );
  assert.deepEqual(page.events, []);
});

test("RS-DF-22 enrolls all approved sign-in, onboarding and Members presets and real app region registrations", async () => {
  const { regions } = await loadFidelityInputs();
  const book = JSON.parse(
    await readFile(
      path.join(REPOSITORY_ROOT, FIDELITY_DIRECTORY, "states.json"),
      "utf8",
    ),
  );
  const design = await readFile(
    path.join(
      REPOSITORY_ROOT,
      "docs/design/claude-design/tl1104-r2/TL1104 VERA shell r2.dc.html",
    ),
    "utf8",
  );
  for (const screen of ["signin", "onboarding", "members"]) {
    const presets = JSON.parse(
      new RegExp("^  " + screen + ": (\\[\\[.*?\\]\\]),?$", "m").exec(
        design,
      )[1],
    );
    for (const [key] of presets) {
      const state = book.states.find((s) => s.id === "tl1104." + key);
      assert.ok(state, key);
      assert.deepEqual(state.viewports, ["1280x800", "1024x768"]);
      assert.deepEqual(state.region, ["RS-DF-22"]);
    }
  }
  for (const region of regions.regions.filter((r) =>
    r.id.startsWith("research.account."),
  )) {
    assert.ok(region.app);
  }
});

test("605 long-list fidelity retains exact state, crop, sizes and lock semantics", () => {
  for (const state of ["members-20", "members-long", "members-owner-long"]) {
    const id = "research.account." + state;
    const region = inputs.regions.regions.find((r) => r.id === id);
    assert.ok(region, id);
    assert.equal(region.status, "locked", id);
    assert.deepEqual(region.viewports, ["1280x800", "1024x768"]);
    // Compared with the approved r7 Project settings window (#918).
    assert.equal(region.authority, "tl1106-settings-r7");
    assert.deepEqual(region.reference, {
      design: "tl1106-settings-r7",
      entry: "default",
    });
    assert.equal(region.app.state, state);
    assert.equal(region.app.selector, '[data-pop="settings"]');
    assert.deepEqual(region.routes, []);
    for (const viewport of region.viewports) {
      const resolved = regionAt(region, viewport);
      assert.equal(resolved.design.selector, '[data-pop="settings"]');
      assert.equal(resolved.design.frame, "[data-frame]");
      assert.deepEqual(
        resolved.design.setup.filter((step) => step.action === "select"),
        [
          {
            action: "select",
            value: "members",
            target: { selector: "[data-hstate]" },
          },
        ],
      );
      assert.equal(resolved.design.membersRosterPreset, state);
      const [width, height] = viewport.split("x").map(Number);
      assert.deepEqual(appContentViewport(region, viewport), {
        width: width - 2,
        height: height - 32,
      });
      const result = {
        region: id,
        viewport,
        status: region.status,
        selfCheck: { pass: true, summary: "0 px" },
        app: { pass: false },
      };
      assert.deepEqual(
        blockingFailures([{ ...result, status: "pending" }]),
        [],
      );
      assert.deepEqual(blockingFailures([result]), [
        `${id} at ${viewport}: locked region no longer matches its design`,
      ]);
      assert.deepEqual(
        blockingFailures([{ ...result, app: { pass: true } }]),
        [],
      );
    }
  }
});

test("538 routes each shell state to its own design roster and persona", async () => {
  const { shellCode, shellProjectId } =
    await import("./visual-fidelity-capture.mjs");
  const app = {
    shellProject: "ordinary",
    largeProject: "normal-20",
    longProject: "long-20",
    pendingProject: "ordinary-pending",
    longPendingProject: "long-pending",
    firstProject: "owner-only",
  };
  const cases = [
    ["members-owner", "shell-owner", "ordinary"],
    ["members-20", "shell-owner", "normal-20"],
    ["members-long", "shell-long-owner", "long-pending"],
    ["members-owner-long", "shell-long-owner", "long-20"],
    ["members-pending", "shell-owner", "ordinary-pending"],
    ["members-first-invite", "shell-owner", "owner-only"],
    ["members-producer-view", "shell-producer", "ordinary"],
    ["members-editor-view", "shell-editor", "ordinary"],
    ["members-researcher-view", "shell-researcher", "ordinary"],
    ["members-viewer", "shell-viewer", "ordinary"],
    ["members-invite-sent", "shell-owner", "ordinary"],
    ["members-no-account-admin", "shell-owner", "ordinary"],
    ["members-no-account-producer", "shell-producer", "ordinary"],
    ["members-make-producer", "shell-owner", "ordinary"],
    ["members-remove", "shell-owner", "ordinary"],
    ["members-self-demote", "shell-producer", "ordinary"],
    ["members-leave", "shell-producer", "ordinary"],
    ["members-owner-protected", "shell-producer", "ordinary"],
    ["members-hand-ownership", "shell-owner", "ordinary"],
    ["members-conflict", "shell-owner", "ordinary"],
    ["members-open-to-join", "shell-owner", "ordinary"],
  ];
  for (const [state, code, project] of cases) {
    assert.equal(shellCode(state), code, state);
    assert.equal(shellProjectId(app, state), project, state);
  }
  assert.throws(
    () => shellProjectId({}, "members-long"),
    /missing shell fixture project/,
  );
  assert.equal(shellCode("onb-empty-name"), "shell-new");
  assert.equal(shellCode("onb-no-project"), "shell-no-project");
  assert.equal(shellCode("signin-welcome"), null);
  assert.equal(shellCode("signin-session-expired"), "shell-editor");
});

test("538 reaches real pending, invitation and removal states using approved sample targets", async () => {
  const { APP_STATE_OPENERS } = await import("./visual-fidelity-capture.mjs");
  const app = {
    origin: "https://127.0.0.1:1",
    shellProject: "ordinary",
    longPendingProject: "long-pending",
    pendingProject: "ordinary-pending",
  };
  for (const [state, project, wait] of [
    ["members-long", "long-pending", /Researchers · 11 \+ 1 invited/],
    [
      "members-pending",
      "ordinary-pending",
      /\[data-mem-row\] >> text=Invitation pending \{"exact":true\}/,
    ],
  ]) {
    const page = recordingPage();
    await APP_STATE_OPENERS[state](page, app);
    assert.deepEqual(page.actions, [
      "goto",
      `[data-popen="${project}"]`,
      "[data-gear]",
    ]);
    assert.ok(page.waited.some((entry) => wait.test(entry)));
    assert.match(page.waited.at(-1), /Invitation pending/);
  }
  for (const [state, address, role, wait] of [
    [
      "members-invite-sent",
      "noor.haddad@harborlights.org",
      "E",
      "[data-mem-status]",
    ],
    ["members-no-account-admin", "jordan.pike@gmail.com", "R", "#inv-err"],
    ["members-no-account-producer", "jordan.pike@gmail.com", "R", "#inv-err"],
  ]) {
    const page = recordingPage();
    await APP_STATE_OPENERS[state](page, app);
    assert.deepEqual(page.actions.slice(3), [
      [
        '[data-pop="settings"] >> label=Email address to invite',
        "fill",
        address,
      ],
      [
        '[data-pop="settings"] >> label=Role for the invitation',
        "selectOption",
        role,
      ],
      '[data-pop="settings"] >> role=button {"name":"Invite","exact":true}',
    ]);
    assert.ok(page.waited.at(-1).endsWith(wait));
    if (state === "members-invite-sent") {
      assert.ok(
        page.waited.includes(
          '[data-pop="settings"] >> [data-mem-row] >> text=Invitation pending {"exact":true}',
        ),
      );
    }
  }
  const remove = recordingPage();
  await APP_STATE_OPENERS["members-remove"](remove, app);
  assert.match(remove.actions[3], /More actions for Wren Okafor/);
  assert.match(remove.waited.at(-1), /data-mem-confirm/);
});

test("616 four full-page sign-in regions use the nominal browser canvas, not simulated chrome", () => {
  const states = [
    "signin-welcome",
    "signin-returning",
    "signin-failed",
    "signin-unavailable",
  ];
  const regions = inputs.regions.regions;
  assert.deepEqual(
    regions
      .filter((r) => r.design.browserViewport !== undefined)
      .map((r) => r.id)
      .sort(),
    states.map((state) => "research.account." + state).sort(),
  );
  for (const state of states) {
    const region = regions.find((r) => r.id === "research.account." + state);
    assert.deepEqual(region.viewports, ["1280x800", "1024x768"]);
    assert.equal(region.design.browserViewport, true);
    assert.equal(region.design.frame, "[data-frame]");
    // #631: the whole review page must fit, or the full-page screenshot
    // resizes it and Linux Chromium swaps the status line's fallback font.
    assert.deepEqual(region.design.window, {
      width: 1600,
      height: state === "signin-unavailable" ? 1200 : 1000,
    });
    assert.equal(region.design.selector, "[data-signin]");
    assert.equal(region.app.selector, "[data-signin]");
    assert.equal(region.app.state, state);
    assert.equal(region.app.contentViewport, undefined);
    for (const viewport of region.viewports) {
      const [width, height] = viewport.split("x").map(Number);
      assert.deepEqual(
        appContentViewport(regionAt(region, viewport), viewport),
        { width, height },
      );
      assert.equal(region.design.setup[viewport].at(-1).value, state);
    }
  }
});

const MEMBERS_SIGN_OFF =
  "https://github.com/mbelinkie/vera-research-video-clips/issues/632#issuecomment-7998136632";
const EDITOR_SENTENCE =
  "https://github.com/mbelinkie/vera-research-video-clips/issues/735#issuecomment-8049382231";

test("632 design correction is one property on the invite row", async () => {
  const find = (id) => inputs.references.designs.find((d) => d.id === id);
  const readDesign = (d) =>
    readFile(
      path.join(REPOSITORY_ROOT, d.source.root, d.entries.default),
      "utf8",
    );
  const revision = find("tl1104-shell-r2-research-632");
  assert.equal(
    await readDesign(revision),
    (await readDesign(find("tl1104-shell-r2"))).replace(
      '<div data-invite="1" style="display:grid;',
      '<div data-invite="1" style="display:grid;grid-template-columns:minmax(0,1fr);',
    ),
  );
  // The Producer signed off the corrected picture on December 23. No region
  // uses it now: the five views moved to the r7 window (#735).
  assert.equal(revision.accepted.link, MEMBERS_SIGN_OFF);
  assert.deepEqual(
    inputs.regions.regions
      .filter((r) => r.authority === revision.id && !r.id.startsWith("state."))
      .map((r) => r.id),
    [],
  );
});

test("735 and 516 the Members views are locked against r7 at both sizes, all but the conflict notice (#1324)", () => {
  const locked = inputs.regions.regions.filter(
    (r) => r.authority === "tl1106-settings-r7" && r.status === "locked",
  );
  assert.deepEqual(locked.map((r) => r.id).sort(), [
    "research.account.members-20",
    "research.account.members-editor-view",
    "research.account.members-first-invite",
    "research.account.members-hand-ownership",
    "research.account.members-invite-sent",
    "research.account.members-leave",
    "research.account.members-long",
    "research.account.members-make-producer",
    "research.account.members-no-account-admin",
    "research.account.members-no-account-producer",
    "research.account.members-open-to-join",
    "research.account.members-owner",
    "research.account.members-owner-long",
    "research.account.members-owner-protected",
    "research.account.members-pending",
    "research.account.members-producer-view",
    "research.account.members-remove",
    "research.account.members-researcher-view",
    "research.account.members-self-demote",
    "research.account.members-viewer",
  ]);
  // #1324 locks it again and puts it back in the list above.
  const conflict = inputs.regions.regions.find(
    (r) => r.id === "research.account.members-conflict",
  );
  assert.equal(conflict.status, "pending");
  assert.match(conflict.note, /#1324/);
  for (const region of locked) {
    assert.equal(region.plainBackdrop, true);
    assert.deepEqual(region.viewports, ["1280x800", "1024x768"]);
    // The design's frame holds this much app inside its border and title bar.
    assert.deepEqual(region.app.contentViewport, {
      "1280x800": { width: 1278, height: 768 },
      "1024x768": { width: 1022, height: 736 },
    });
  }
});

test("632 and 1077 plain backdrop is limited to Members panels and the expiry notice", () => {
  const map = clone(inputs.regions);
  const find = (id) => map.regions.find((r) => r.id === id);
  const expiry = find("research.account.signin-session-expired");
  assert.equal(expiry.plainBackdrop, true);
  assert.equal(expiry.status, "locked");
  assert.doesNotThrow(() => validateRegionMap(map, inputs.references));
  for (const mutate of [
    (r) => {
      r.plainBackdrop = false;
    },
    (r) => {
      r.app.selector = "[data-signin]";
    },
    (r) => {
      r.design.selector = "[data-app]";
    },
  ]) {
    const changed = clone(map);
    mutate(changed.regions.find((r) => r.id === expiry.id));
    assert.throws(
      () => validateRegionMap(changed, inputs.references),
      /plainBackdrop requires/,
    );
  }
  find("research.account.onb-new-account").plainBackdrop = true;
  assert.throws(
    () => validateRegionMap(map, inputs.references),
    /plainBackdrop requires/,
  );
  delete find("research.account.onb-new-account").plainBackdrop;
  find("research.account.members-leave").plainBackdrop = "yes";
  assert.throws(
    () => validateRegionMap(map, inputs.references),
    /plainBackdrop requires/,
  );
});

test("632 and 735 exceptions accept only the exact approved words", () => {
  const list = inputs.exceptions.exceptions.filter((e) =>
    /^members-(632|735)-/.test(e.id),
  );
  assert.deepEqual(
    list.map((e) => [e.id.slice(8), e.applies.length]),
    [
      ["632-invite-help", 36],
      ["632-producer-description", 42],
      ["735-editor-description", 38],
      ["632-researcher-description", 40],
      ["632-self-demote-wording", 2],
      ["632-account-creator-name", 2],
      ["632-open-to-join-wording", 16],
    ],
  );
  const approvedText = {
    "members-632-invite-help": {
      design: "They get an email and show here as pending until they accept.",
      app: "They show here as pending until they accept.",
    },
    "members-632-producer-description": {
      design:
        "Everything in both modes, including settings, managing members, approving and releasing.",
      app: "Manage Research, settings and members; only the Owner can delete or transfer ownership.",
    },
    "members-735-editor-description": {
      design:
        "Write the script and do everything in Research. Can’t change settings or manage members.",
      app: "Research and write the script. Can’t change shared settings or manage members.",
    },
    "members-632-researcher-description": {
      design: "Everything in Research. In Authoring, read and comment only.",
      app: "Read and write Research items. Can’t change shared settings or manage members.",
    },
    "members-632-self-demote-wording": {
      design:
        "Change your own role to Editor? You’ll no longer be able to change settings or members, and only another Producer could change it back.",
      app: "Change your own role to Editor? You’ll no longer be able to manage members or change Producer-only settings. Another Producer would have to restore your role.",
    },
    "members-632-account-creator-name": {
      design:
        "There’s no VERA account for jordan.pike@gmail.com, so no invitation was sent. Only Alex Rivera can create VERA accounts. Ask Alex, then invite again.",
      app: "There’s no VERA account for jordan.pike@gmail.com, so no invitation was sent. Only Alex Rivera can create VERA accounts. Ask Alex Rivera, then invite again.",
    },
    "members-632-open-to-join-wording": {
      design: "Off. Only the owner can change this.",
      app: "Off. Only the owner can enable this.",
    },
  };
  for (const exception of list) {
    assert.equal(
      exception.approval.link,
      exception.id === "members-735-editor-description"
        ? EDITOR_SENTENCE
        : MEMBERS_SIGN_OFF,
    );
    for (const part of exception.applies) {
      assert.deepEqual(
        Object.keys(part).filter((key) => key !== "pixels"),
        ["region", "viewport", "structure"],
      );
      assert.deepEqual(Object.keys(part.structure), ["ignore"]);
      // Only words and the width they take, each with its exact values, and
      // every mask is one 12 px line of text.
      for (const entry of part.structure.ignore) {
        assert.ok(entry.values, entry.path);
        assert.match(entry.properties.join(), /^(text|box\.width)$/);
        if (entry.properties[0] === "text") {
          assert.deepEqual(
            entry.values,
            [approvedText[exception.id]],
            `${exception.id}: ${part.region} at ${part.viewport}`,
          );
        }
      }
      // Two lines are cut off by the scrolling pane, so their masks are shorter.
      const cutOff = {
        "632-producer-description hand-ownership 1280x800": 10,
        "632-researcher-description 20 1280x800": 1,
        "632-researcher-description long 1280x800": 1,
        "632-researcher-description owner-long 1280x800": 1,
      };
      const where = [
        exception.id.replace("members-", ""),
        part.region.replace("research.account.members-", ""),
        part.viewport,
      ].join(" ");
      for (const { height } of part.pixels?.rectangles ?? [])
        assert.equal(height, cutOff[where] ?? 12, where);
    }
  }
  const { ignore } = exceptionsFor(
    inputs.exceptions,
    "research.account.members-leave",
    "1280x800",
  );
  const element = (path, text, y) => ({
    path,
    tag: "span",
    role: null,
    text,
    aria: {},
    box: { y },
    style: {},
  });
  const differences = (path, design, app) =>
    compareStructure([element(path, ...design)], [element(path, ...app)], {
      ignore,
    }).differenceCount;
  const editor = "div>div:1>div:1>div:3>div:0>span:1>span:0";
  const was =
    "Write the script and do everything in Research. Can’t change settings or manage members.";
  const now =
    "Research and write the script. Can’t change shared settings or manage members.";
  assert.equal(differences(editor, [was, 10], [now, 10]), 0);
  assert.equal(differences(editor, [was, 10], [now + " Soon.", 10]), 1);
  assert.equal(differences(editor, [was, 10], [now, 11]), 1);
});

const KEEP_THE_APP =
  "https://github.com/mbelinkie/vera-research-video-clips/issues/516#issuecomment-8091765386";

test("516 exceptions accept only the five decided differences", () => {
  const list = inputs.exceptions.exceptions.filter((e) =>
    e.id.includes("-516-"),
  );
  const readers = ["editor-view", "researcher-view", "viewer"].map(
    (view) => "research.account.members-" + view,
  );
  assert.deepEqual(
    list.map((e) => [e.id, [...new Set(e.applies.map((part) => part.region))]]),
    [
      ["members-516-reader-privacy", readers],
      [
        "members-516-invitation-created",
        ["research.account.members-invite-sent"],
      ],
      ["members-516-conflict-wording", ["research.account.members-conflict"]],
      [
        "members-516-open-to-join-question",
        ["research.account.members-open-to-join"],
      ],
      [
        "onboarding-516-window-corners",
        ["research.account.onb-new-account", "research.account.onb-empty-name"],
      ],
    ],
  );
  const words = {
    "members-516-invitation-created": [
      [
        "5 members · 3 can write the script",
        "5 members · 3 can write the script · 1 invitation pending",
      ],
      [
        "Invitation sent to noor.haddad@harborlights.org as Editor. They’ll show as a member once they accept.",
        "Invitation created. Access begins only after acceptance.",
      ],
      [
        "Invited by Alex Rivera · Today 10:24",
        "Invited by Alex Rivera · Today 15:00",
      ],
    ],
    "members-516-conflict-wording": [
      [
        "Mira Chen changed Jonah Lee’s role a moment ago, so your change wasn’t made. Jonah Lee is now a Viewer. Choose again if you still want to change it.",
        "Jonah Lee’s role changed in another session, so your change wasn’t made. Jonah Lee is now a Viewer. Choose again if you still want to change it.",
      ],
    ],
    "members-516-open-to-join-question": [
      [
        "Turn on Open to join? Anyone with a VERA account will be able to join Harbor Lights Explainer as a Researcher. Researchers can read the script, its History and comments, and comment on it.",
        "Turn on Open to join? Anyone with a VERA account will be able to join Harbor Lights Explainer as a Researcher. Researchers can read and write Research items.",
      ],
    ],
    "members-516-reader-privacy": ["alex", "mira", "jonah", "wren", "dana"].map(
      (name) => [name + "@harborlights.org", ""],
    ),
  };
  const own = { [readers[0]]: "Jonah Lee", [readers[1]]: "Wren Okafor" };
  for (const exception of list) {
    assert.deepEqual(exception.approval, {
      by: "Producer",
      link: KEEP_THE_APP,
    });
    for (const part of exception.applies) {
      assert.ok(part.viewport);
      if (exception.id === "onboarding-516-window-corners") {
        assert.equal(part.structure, undefined);
        const { width, height } = inputs.regions.regions.find(
          (region) => region.id === part.region,
        ).app.contentViewport[part.viewport];
        assert.deepEqual(
          part.pixels.rectangles,
          [0, width - 9].map((x) => ({
            x,
            y: height - 9,
            width: 9,
            height: 9,
          })),
        );
        continue;
      }
      // Every accepted value is exact, and only words change or move.
      for (const entry of part.structure.ignore) {
        assert.ok(entry.values, entry.path);
        assert.equal(entry.subtree, undefined);
        assert.match(
          entry.properties.join(),
          /^(text|box\.(x|y|width|height))$/,
        );
      }
      assert.deepEqual(
        part.structure.ignore
          .filter((entry) => entry.properties[0] === "text")
          .map(({ values: [pair] }) => [pair.design, pair.app]),
        words[exception.id],
      );
      assert.deepEqual(
        part.structure.absent?.map(({ tag, text, label }) => [
          tag,
          text,
          label,
        ]),
        exception.id === "members-516-reader-privacy"
          ? [
              [
                "button",
                "⋯",
                "More actions for " + (own[part.region] ?? "Dana Reyes"),
              ],
            ]
          : undefined,
      );
    }
  }
});

test("516 only the exact control an exception names may be missing from the app", () => {
  const element = (path, text = "", label) => ({
    path,
    tag: text === "⋯" ? "button" : "span",
    role: null,
    text,
    aria: label ? { "aria-label": label } : {},
    box: { y: 1 },
    style: {},
  });
  const design = [
    element("li:0"),
    element("li:0>span:0", "Viewer"),
    element("li:0>button:1", "⋯", "More actions for Dana Reyes"),
    element("li:1", "Next"),
  ];
  const app = design.filter((item) => item.tag !== "button");
  const gone = {
    path: "li:0>button:1",
    tag: "button",
    text: "⋯",
    label: "More actions for Dana Reyes",
  };
  const count = (side, absent) =>
    compareStructure(design, side, { absent }).differenceCount;
  assert.equal(count(app, [gone]), 0);
  assert.ok(count(app, []) > 0);
  // Another person's control, a control that came back, and a second missing
  // element are all still reported.
  assert.ok(count(app, [{ ...gone, label: "More actions for Jonah Lee" }]) > 0);
  assert.ok(
    count(
      [...app.slice(0, 2), element("li:0>button:1", "Menu"), app[2]],
      [gone],
    ) > 0,
  );
  assert.ok(count(app.slice(0, 2), [gone]) > 0);
  assert.ok(count([app[0], app[2]], [gone]) > 0);
  const list = clone(inputs.exceptions);
  const part = list.exceptions.find(
    (exception) => exception.id === "members-516-reader-privacy",
  ).applies[0];
  delete part.structure.absent[0].label;
  assert.throws(
    () => validateExceptions(list, inputs.regions),
    /structure\.absent needs/,
  );
});

test("the 516 revision changes only the page where a new account gives its name", async () => {
  const design = (id) => inputs.references.designs.find((d) => d.id === id);
  const read = (d) =>
    readFile(
      path.join(REPOSITORY_ROOT, d.source.root, d.entries.default),
      "utf8",
    );
  const revision = design("tl1104-shell-r2-research-516");
  const before = await read(design("tl1104-shell-r2-research-848"));
  let after = await read(revision);
  const back = (now, was) => {
    assert.equal(after.split(now).length, 2, now);
    after = after.replace(now, () => was);
  };
  const logo =
    '<svg aria-hidden="true" width="26" height="26" viewBox="0 0 48 48" style="display:block;flex:none"><path fill="#c49b50" d="M4 8H15L27 40H16Z"></path><path fill="#76a5dc" d="M33 8H44L32 40H29.5L25.25 28.67Z"></path></svg>';
  assert.ok(before.includes(logo), "the #848 header logo");
  back(
    `<div style="width:min(460px,100%);display:grid;gap:14px">${logo}`,
    '<div style="width:min(460px,100%);display:grid;gap:14px"><span aria-hidden="true" style="height:30px;justify-self:start;display:inline-flex;align-items:center;padding:0 10px;border:1px solid #4a5260;border-radius:6px;background:#1c2028;font:800 12px/1 Inter,sans-serif;letter-spacing:.06em;color:#f4e1b9">VERA</span>',
  );
  back(
    's.onb === "new" ? "Your VERA account is ready. Choose the name others will see." : ',
    "",
  );
  back(
    '"Set up your profile"',
    '"You’ve been added to Harbor Lights Explainer as a Researcher."',
  );
  back(
    '"After you continue, VERA will load the projects you can access."',
    "CAN.R",
  );
  back(
    'onbBtn: "Continue"',
    'onbBtn: s.onb === "new" ? "Open Harbor Lights Explainer" : "Continue"',
  );
  // Sign out is the account menu's own row, as a plain button.
  const row = before.match(
    /<button type="button" role="menuitem" data-acct-signout="1".*?<\/button>/,
  )[0];
  back(
    row.replace(
      'role="menuitem" data-acct-signout="1"',
      'data-acct-signout="1" aria-label="Sign out"',
    ) + "</div></div>",
    "",
  );
  back(
    '<div style="display:grid;gap:8px"><div style="display:flex;align-items:center;flex-wrap:wrap;gap:8px">',
    "",
  );
  assert.equal(after, before);
  assert.deepEqual(
    inputs.regions.regions
      .filter((r) => r.reference.design === revision.id)
      .map((r) => [r.id, r.authority]),
    ["onb-new-account", "onb-empty-name"].map((state) => [
      "research.account." + state,
      revision.id,
    ]),
  );
});

test("980 changes only General's words in the settings design", async () => {
  const settings = inputs.references.designs.find(
    (d) => d.id === "tl1106-settings-r7",
  );
  const read = (file) =>
    readFile(path.join(REPOSITORY_ROOT, settings.source.root, file), "utf8");
  const words = "Name, description, rights, archive";
  const original = await read("TL1106 Project settings r7.dc.html");
  assert.equal(original.split(words).length, 2);
  assert.equal(
    await read(settings.entries.default),
    original.replace(words, "Name, description, rights"),
  );
});

test("631, 802 and 848 revisions are exact, and the sign-in pages use the newest", async () => {
  const original = inputs.references.designs.find(
    (d) => d.id === "tl1104-shell-r2",
  );
  const revision = inputs.references.designs.find(
    (d) => d.id === "tl1104-shell-r2-research-631",
  );
  const readDesign = (d) =>
    readFile(
      path.join(REPOSITORY_ROOT, d.source.root, d.entries.default),
      "utf8",
    );
  const expected = (await readDesign(original))
    .replace(
      "Amazon’s sign-in page reported a problem, so you aren’t signed in. Nothing in VERA was changed.",
      "Sign-in could not be completed. If you expected access, ask the person who invited you.",
    )
    .replace(
      "The computer VERA runs on is asleep or offline. This page checks again by itself, so you can leave it open. Anything you were working on is kept in your browser.",
      "The computer VERA runs on may be asleep or offline. This page checks again by itself, so you can leave it open.",
    );
  assert.equal(await readDesign(revision), expected);
  // #802 changes only the two status times, and only on its own page.
  const time = inputs.references.designs.find(
    (d) => d.id === "tl1104-shell-r2-research-802",
  );
  assert.equal(
    await readDesign(time),
    expected
      .replace("last tried 10:25 ·", "last tried 10:25 am ·")
      .replace("Last tried 10:24 ·", "Last tried 10:24 am ·"),
  );
  // #848 starts from the #802 file and changes only the logo and the switch.
  const logo = inputs.references.designs.find(
    (d) => d.id === "tl1104-shell-r2-research-848",
  );
  const before = (await readDesign(time)).split("\n");
  const after = (await readDesign(logo)).split("\n");
  const added = after.findIndex((line) => line.startsWith("const side = "));
  assert.match(before[added], /^const seg = /);
  after.splice(added, 1);
  assert.equal(after.length, before.length);
  assert.deepEqual(
    after.flatMap((line, i) =>
      line === before[i] ? [] : [line.trim().slice(0, 28)],
    ),
    [
      '<a href="#/" data-vera-home=',
      '<sc-if value="{{ showSignin ',
      'swR: { href: href("research"',
      'swA: { href: href("authoring',
    ],
  );
  // The four sign-in pages all show the logo, so #848 owns them now.
  assert.deepEqual(
    inputs.regions.regions
      .filter((r) => [revision.id, time.id].includes(r.authority))
      .map((r) => r.id),
    [],
  );
  for (const state of [
    "signin-welcome",
    "signin-returning",
    "signin-failed",
    "signin-unavailable",
  ]) {
    const region = inputs.regions.regions.find(
      (r) => r.id === `research.account.${state}`,
    );
    assert.equal(region.authority, logo.id);
    assert.equal(region.reference.design, logo.id);
    assert.equal(region.status, "locked");
  }
  const map = clone(inputs.regions);
  const welcome = map.regions.find(
    (r) => r.id === "research.account.signin-welcome",
  );
  welcome.authority = revision.id;
  welcome.reference.design = revision.id;
  assert.throws(
    () => validateRegionMap(map, inputs.references),
    /browserViewport/,
  );
});

test("the 1170 revision changes only the account menu's Your settings row", async () => {
  const design = (id) => inputs.references.designs.find((d) => d.id === id);
  const lines = async (d) =>
    (
      await readFile(
        path.join(REPOSITORY_ROOT, d.source.root, d.entries.default),
        "utf8",
      )
    ).split("\n");
  const menu = design("tl1104-shell-r2-research-1170");
  const before = await lines(design("tl1104-shell-r2-research-848"));
  const after = await lines(menu);
  const row = after.findIndex((line) => line.includes('data-acct-ys="1"'));
  const [added] = after.splice(row, 1);
  const values = after.findIndex((line) => line.includes("hasSettings: true"));
  const [script] = after.splice(values, 1);
  assert.deepEqual(after, before);
  assert.equal(
    script.trim(),
    "hasSettings: true, openYs: () => this.setState({ open: null }),",
  );
  // The row is r7's own, without the line that names sections the website
  // does not have.
  const approved = (await lines(design("tl1106-settings-r7"))).find((line) =>
    line.includes('data-acct-ys="1"'),
  );
  assert.equal(
    added,
    `<sc-if value="{{ hasSettings }}" hint-placeholder-val="{{ true }}">${approved.replace(
      '<span style="font:400 11.5px/1.4 Inter,sans-serif;color:#9aa1ab">Reading language, this computer, paid services you can use. Yours on every project.</span>',
      "",
    )}</sc-if>`,
  );
  assert.deepEqual(
    inputs.regions.regions
      .filter((r) => r.authority === menu.id || r.reference.design === menu.id)
      .map((r) => r.id),
    ["research.frame.account-menu"],
  );
});

test("616 browser canvas mode cannot be applied to another region or paired with a reduced viewport", () => {
  const { references, regions } = inputs;
  const welcome = (map) =>
    map.regions.find((r) => r.id === "research.account.signin-welcome");
  for (const mutate of [
    (map) => {
      welcome(map).design.browserViewport = false;
    },
    (map) => {
      welcome(map).design.frame = "[data-app]";
    },
    (map) => {
      welcome(map).design.selector = "[data-frame]";
    },
    (map) => {
      welcome(map).app.selector = null;
    },
    (map) => {
      welcome(map).app.state = "signin-returning";
    },
    (map) => {
      welcome(map).app.contentViewport = {
        "1280x800": { width: 1278, height: 768 },
        "1024x768": { width: 1022, height: 736 },
      };
    },
    (map) => {
      map.regions.find(
        (r) => r.id === "research.account.onb-new-account",
      ).design.browserViewport = true;
    },
  ]) {
    const map = clone(regions);
    mutate(map);
    assert.throws(() => validateRegionMap(map, references), /browserViewport/);
  }
});

test("616 pending full-browser captures must actually measure both nominal dimensions", () => {
  for (const [viewport, width, height] of [
    ["1280x800", 1280, 800],
    ["1024x768", 1024, 768],
  ]) {
    const result = {
      region: "research.account.signin-welcome",
      viewport,
      status: "pending",
      selfCheck: { pass: true },
      requireNominalAppGeometry: true,
      app: {
        measured: true,
        pass: false,
        pixels: { geometryMatch: true, width, height },
      },
    };
    // A genuine pixel/structure mismatch is still a report-only pending item.
    assert.deepEqual(blockingFailures([result]), []);
    for (const app of [
      undefined,
      { measured: false, captureFailed: true },
      { measured: true, pixels: { geometryMatch: false } },
      {
        measured: true,
        pixels: { geometryMatch: true, width: width - 2, height },
      },
      {
        measured: true,
        pixels: { geometryMatch: true, width, height: height - 32 },
      },
    ]) {
      assert.match(
        blockingFailures([{ ...result, app }])[0],
        /nominal app geometry/,
      );
    }
    assert.deepEqual(
      blockingFailures([
        { ...result, requireNominalAppGeometry: false, app: undefined },
      ]),
      [],
    );
  }
});

test("616 browser frame setup touches only simulated chrome and requires the full canvas", async () => {
  const { configureSigninBrowserFrame, assertSigninBrowserFrame } =
    await import("./visual-fidelity-capture.mjs");
  const region = inputs.regions.regions.find(
    (r) => r.id === "research.account.signin-welcome",
  );
  const styles = [];
  const boxes = new Map();
  const page = {
    addStyleTag: async ({ content }) => styles.push(content),
    locator: (selector) => ({ boundingBox: async () => boxes.get(selector) }),
  };
  const unmodified = {
    ...region,
    design: { ...region.design, browserViewport: undefined },
  };
  await configureSigninBrowserFrame(page, unmodified);
  await assertSigninBrowserFrame(page, unmodified, "1280x800");
  assert.deepEqual(styles, []);
  await configureSigninBrowserFrame(page, region);
  assert.equal(styles.length, 1);
  assert.match(styles[0], /\[data-frame\]\s*\{/);
  assert.match(styles[0], /border: 0 !important/);
  assert.match(styles[0], /border-radius: 0 !important/);
  assert.match(
    styles[0],
    /\[data-frame\] > div:has\(> \[data-path\]\) \{ display: none !important; \}/,
  );
  assert.doesNotMatch(styles[0], /data-signin|data-app|data-notice/);
  for (const viewport of region.viewports) {
    const [width, height] = viewport.split("x").map(Number);
    const box = { x: 10, y: 300, width, height };
    for (const selector of ["[data-frame]", "[data-app]", "[data-signin]"])
      boxes.set(selector, box);
    await assertSigninBrowserFrame(page, region, viewport);
    for (const invalid of [
      null,
      { ...box, width: width - 2 },
      { ...box, height: height - 32 },
      { ...box, y: box.y + 1 },
    ]) {
      boxes.set("[data-signin]", invalid);
      await assert.rejects(
        () => assertSigninBrowserFrame(page, region, viewport),
        /must fill the nominal frame/,
      );
    }
  }
});

test("537 only the two profile onboarding roots retain the reduced content canvas", () => {
  const states = ["onb-new-account", "onb-empty-name"];
  const homeStates = [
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
  ];
  // Compared with the r7 Project settings window (#735, #918).
  const settingsStates = [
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
    "members-make-producer",
    "members-remove",
    "members-owner-protected",
    "members-hand-ownership",
    "members-open-to-join",
    "members-conflict",
    "members-first-invite",
    "members-leave",
    "members-no-account-admin",
    "members-no-account-producer",
    "members-self-demote",
  ];
  const expected = {
    "1280x800": { width: 1278, height: 768 },
    "1024x768": { width: 1022, height: 736 },
  };
  const nominal = {
    "1280x800": { width: 1280, height: 800 },
    "1024x768": { width: 1024, height: 768 },
  };
  assert.deepEqual(
    inputs.regions.regions
      .filter((r) => r.app?.contentViewport !== undefined)
      .map((r) => r.id)
      .sort(),
    [
      ...states.map((state) => "research.account." + state),
      ...homeStates.map((state) => "research.home." + state),
      ...settingsStates.map((state) => "research.account." + state),
    ].sort(),
  );
  for (const region of inputs.regions.regions) {
    const state = states.find(
      (state) => region.id === "research.account." + state,
    );
    if (state) {
      assert.equal(region.app.state, state);
      assert.equal(region.design.selector, "[data-onb]");
      assert.equal(region.app.selector, region.design.selector);
      assert.deepEqual(region.app.contentViewport, expected);
    }
    const homeState = homeStates.find(
      (state) => region.id === "research.home." + state,
    );
    if (homeState) {
      assert.equal(region.app.state, homeState);
      assert.equal(
        region.design.selector,
        homeState.startsWith("new-")
          ? '[data-pop="newp"]'
          : 'main[aria-label="Your projects"]',
      );
      assert.equal(region.app.selector, region.design.selector);
      assert.deepEqual(region.app.contentViewport, expected);
    }
    const settingsState = settingsStates.find(
      (state) => region.id === "research.account." + state,
    );
    if (settingsState) {
      assert.equal(region.authority, "tl1106-settings-r7");
      assert.equal(region.app.state, settingsState);
      assert.equal(region.design.selector, '[data-pop="settings"]');
      assert.equal(region.app.selector, region.design.selector);
      assert.deepEqual(region.app.contentViewport, expected);
    }
    for (const viewport of region.viewports) {
      assert.deepEqual(
        appContentViewport(regionAt(region, viewport), viewport),
        (state || homeState || settingsState ? expected : nominal)[viewport],
        region.id + " " + viewport,
      );
    }
  }
});

test("918 Members comparisons use the approved r7 harness", () => {
  const byState = (state) =>
    inputs.regions.regions.find((r) => r.id === "research.account." + state);
  const click = (selector) => ({ action: "click", target: { selector } });
  const button = (name) => ({
    action: "click",
    target: { role: "button", name, nth: 0 },
  });
  const select = (selector, value) => ({
    action: "select",
    value,
    target: { selector },
  });
  const states = {
    "members-owner": [],
    "members-producer-view": [button("Producer (Mira)")],
    "members-editor-view": [button("Editor (Jonah)")],
    "members-researcher-view": [button("Researcher (Wren)")],
    "members-viewer": [button("Viewer (Dana)")],
    "members-20": [],
    "members-long": [],
    "members-owner-long": [],
    "members-pending": [],
    "members-invite-sent": [
      ...Array.from("noor.haddad@harborlights.org", (key) => ({
        action: "press",
        key,
        target: { selector: "[data-invite-email]" },
      })),
      select("[data-invite-role]", "E"),
      click("[data-invite-go]"),
    ],
    "members-make-producer": [select('[data-mem-role="JL"]', "P")],
    "members-remove": [
      click('[data-mem-menu-btn="WO"]'),
      click('[data-mem-act="remove"]'),
    ],
    "members-owner-protected": [button("Producer (Mira)")],
    "members-hand-ownership": [click("[data-own-go]")],
    "members-open-to-join": [click("[data-otj-box]")],
  };
  // The r7 State menu does not list these; the design's own preset draws them.
  const rosters = [
    "members-20",
    "members-long",
    "members-owner-long",
    "members-pending",
  ];
  for (const [state, actions] of Object.entries(states)) {
    const r = byState(state);
    assert.equal(r.status, "locked", state);
    assert.equal(r.reference.design, "tl1106-settings-r7");
    assert.equal(r.authority, "tl1106-settings-r7");
    assert.equal(r.plainBackdrop, true);
    assert.equal(
      r.design.membersRosterPreset,
      rosters.includes(state) ? state : undefined,
    );
    const wide = [
      select("[data-hstate]", "members"),
      button("Research"),
      ...actions,
      click("[data-h-showing]"),
    ];
    assert.deepEqual(r.design.setup["1280x800"], wide);
    assert.deepEqual(r.design.setup["1024x768"], [
      button("1024 × 768"),
      ...wide,
    ]);
  }
});

test("918 roster presets are limited to the four r7 Members rosters", () => {
  const change = (id, edit) => {
    const map = clone(inputs.regions);
    edit(map.regions.find((r) => r.id === id));
    return () => validateRegionMap(map, inputs.references);
  };
  const invalid = /invalid Members roster preset/;
  for (const preset of ["members-owner", "arbitrary", null, { mem20: true }])
    assert.throws(
      change("research.account.members-20", (r) => {
        r.design.membersRosterPreset = preset;
      }),
      invalid,
    );
  // A region can name only its own roster.
  assert.throws(
    change("research.account.members-20", (r) => {
      r.design.membersRosterPreset = "members-long";
    }),
    invalid,
  );
  for (const id of [
    "research.account.members-owner",
    "research.account.onb-new-account",
  ])
    assert.throws(
      change(id, (r) => {
        r.design.membersRosterPreset = "members-20";
      }),
      invalid,
    );
});

test("918 a roster preset calls only the design's own apply, and fails without it", async () => {
  const { applyMembersRosterPreset } =
    await import("./visual-fidelity-capture.mjs");
  const region = inputs.regions.regions.find(
    (r) => r.id === "research.account.members-20",
  );
  const calls = [];
  const pageWith = (fiber) => ({
    locator: () => ({ waitFor: async () => {} }),
    evaluate: async (fn, name) =>
      runInNewContext(`(${fn.toString()})(name)`, {
        name,
        document: { querySelector: () => ({ __reactFiber$test: fiber }) },
      }),
  });
  const design = { logic: { apply: (name) => calls.push(name) } };
  await applyMembersRosterPreset(
    pageWith({ stateNode: null, return: { stateNode: design } }),
    region,
  );
  assert.deepEqual(calls, ["members-20"]);
  await assert.rejects(
    () => applyMembersRosterPreset(pageWith({ stateNode: null }), region),
    /has no roster preset control/,
  );
});

test("537 rejects incomplete, extraneous and invalid app content viewport geometry", () => {
  const { references, regions } = inputs;
  const expected = {
    "1280x800": { width: 1278, height: 768 },
    "1024x768": { width: 1022, height: 736 },
  };
  const welcome = (map) =>
    map.regions.find((r) => r.id === "research.account.onb-new-account");
  for (const value of [
    null,
    [],
    { "1280x800": expected["1280x800"] },
    { ...expected, "800x600": { width: 798, height: 568 } },
  ]) {
    const map = clone(regions);
    welcome(map).app.contentViewport = value;
    assert.throws(
      () => validateRegionMap(map, references),
      /contentViewport needs exactly each declared viewport/,
    );
  }
  for (const size of [
    null,
    [1022, 736],
    { width: 0, height: 736 },
    { width: -1, height: 736 },
    { width: 1022.5, height: 736 },
    { width: "1022", height: 736 },
    { width: 1022, height: 0 },
    { width: 1022, height: Infinity },
    { width: 1025, height: 736 },
    { width: 1022, height: 769 },
    { width: 1022, height: 736, extra: 1 },
    { width: 1022 },
  ]) {
    const map = clone(regions);
    welcome(map).app.contentViewport["1024x768"] = size;
    assert.throws(
      () => validateRegionMap(map, references),
      /invalid app contentViewport size/,
    );
  }
  const unframed = clone(regions);
  delete welcome(unframed).design.frame;
  assert.throws(
    () => validateRegionMap(unframed, references),
    /contentViewport requires a named design frame region/,
  );
  const overview = clone(regions);
  welcome(overview).kind = "overview";
  welcome(overview).status = "pending";
  assert.throws(
    () => validateRegionMap(overview, references),
    /contentViewport requires a named design frame region/,
  );
});

test("616 real app opener sizes the fresh signed-out context before clock and navigation", async () => {
  const { openApp } = await import("./visual-fidelity-capture.mjs");
  const region = inputs.regions.regions.find(
    (r) => r.id === "research.account.signin-welcome",
  );
  const origin = "http://127.0.0.1:1";
  for (const viewport of region.viewports) {
    const actions = [];
    const page = {
      on: () => {},
      setViewportSize: async (size) => actions.push(["viewport", size]),
      clock: { install: async () => actions.push("clock") },
      goto: async (url) => actions.push(["goto", url]),
      getByRole: (role, options) => ({
        waitFor: async () => actions.push(["wait", role, options]),
      }),
      mouse: { move: async (x, y) => actions.push(["mouse", x, y]) },
    };
    const context = {
      route: async () => actions.push("route"),
      newPage: async () => {
        actions.push("page");
        return page;
      },
    };
    const appContext = {
      browser: () => ({
        newContext: async () => {
          actions.push("context");
          return context;
        },
      }),
    };
    const result = await openApp(
      appContext,
      { origin },
      regionAt(region, viewport),
      viewport,
    );
    assert.equal(result.page, page);
    assert.equal(result.shellContext, context);
    assert.deepEqual(actions, [
      "context",
      "route",
      "page",
      ["viewport", appContentViewport(region, viewport)],
      "clock",
      ["goto", origin],
      ["wait", "button", { name: "Sign in", exact: true }],
      ["mouse", 0, 0],
    ]);
  }
});

test("hidden-row capture waits for each visibility write before the next click", async () => {
  const { openApp } = await import("./visual-fidelity-capture.mjs");
  const region = inputs.regions.regions.find(
    (r) => r.id === "research.sources.hidden-row",
  );
  for (const viewport of region.viewports) {
    let hidden = 0;
    let pending = false;
    let showing = false;
    const page = {
      on: () => {},
      setViewportSize: async () => {},
      clock: { install: async () => {} },
      goto: async () => {},
      mouse: { move: async () => {} },
      close: async () => {},
      locator: (selector) => ({
        nth: () => ({
          click: async () => {
            assert.match(selector, /Hide source:/);
            assert.equal(pending, false, "previous hide is still pending");
            pending = true;
          },
        }),
      }),
      getByRole: (role, { name }) => ({
        click: async () => {},
        waitFor: async () => {},
        nth: () => ({
          waitFor: async ({ state }) => {
            assert.equal(state, "visible");
            assert.equal(role, "button");
            assert.equal(pending, true);
            pending = false;
            hidden++;
            assert.equal(name, `Show hidden (${hidden})`);
          },
          click: async () => {
            assert.equal(pending, false, "last hide is still pending");
            assert.equal(hidden, 2);
            assert.equal(name, "Show hidden (2)");
            showing = true;
          },
        }),
      }),
    };
    await openApp(
      { newPage: async () => page },
      { origin: "http://127.0.0.1:1" },
      regionAt(region, viewport),
      viewport,
    );
    assert.equal(showing, true);
  }
});

test("772 captures only the real in-project expiry notice at both nominal sizes", () => {
  const region = inputs.regions.regions.find(
    (r) => r.id === "research.account.signin-session-expired",
  );
  assert.deepEqual(region.viewports, ["1280x800", "1024x768"]);
  assert.equal(region.design.browserViewport, undefined);
  assert.equal(region.app.contentViewport, undefined);
  assert.equal(region.design.selector, '[data-notice="expired"]');
  for (const viewport of region.viewports) {
    assert.equal(
      region.design.setup[viewport].at(-1).value,
      "signin-session-expired",
    );
    const [width, height] = viewport.split("x").map(Number);
    assert.deepEqual(appContentViewport(regionAt(region, viewport), viewport), {
      width,
      height,
    });
  }
  assert.equal(region.app.state, "signin-session-expired");
  assert.equal(region.app.selector, '[data-notice="expired"]');
});

test("903 the expiry notice accepts only the four approved Research lines", () => {
  const id = "research.account.signin-session-expired";
  const applied = inputs.exceptions.exceptions.filter((e) =>
    (e.applies ?? [e]).some((part) => part.region === id),
  );
  assert.deepEqual(
    applied.map((e) => e.id),
    ["session-expired-research-words"],
  );
  const [exception] = applied;
  assert.equal(
    exception.approval.link,
    "https://github.com/mbelinkie/vera-research-video-clips/issues/903#issuecomment-8049382835",
  );
  assert.deepEqual(
    exception.applies.map((part) => [part.region, part.viewport]),
    [
      [id, "1280x800"],
      [id, "1024x768"],
    ],
  );
  for (const part of exception.applies) {
    assert.deepEqual(Object.keys(part).sort(), [
      "pixels",
      "region",
      "structure",
      "viewport",
    ]);
    assert.deepEqual(Object.keys(part.structure), ["ignore"]);
    // Each words or width difference is accepted for one exact pair of values.
    assert.deepEqual(
      part.structure.ignore.map(({ path, properties, values, ...rest }) => {
        assert.deepEqual(rest, {});
        assert.equal(values.length, 1);
        return [path, properties.join(), values[0].design, values[0].app];
      }),
      [
        [
          "div>div:1>span:0>span:0",
          "text",
          "VERA signed you out after a long time away. These 2 unsaved edits are kept in this browser and haven’t been sent:",
          "VERA signed you out after a long time away. These 2 unsaved edits are kept in this tab and haven’t been sent:",
        ],
        [
          "div>div:1>ul:1>li:0>span:0",
          "text",
          "Row 4 · “The tide gauge has read high since spring”",
          "Source address",
        ],
        ["div>div:1>ul:1>li:0>span:0", "box.width", 318.98, 96.38],
        [
          "div>div:1>ul:1>li:1>span:0",
          "text",
          "Row 9 · “Two readings a day, logged by hand until 2019”",
          "Source reason",
        ],
        ["div>div:1>ul:1>li:1>span:0", "box.width", 345.25, 89.19],
        [
          "div>div:1>span:2>span:0",
          "text",
          "Sign in again as jonah@harborlights.org. VERA saves them only after it confirms that account can still edit this script.",
          "Sign in again as Jonah Lee. VERA brings them back only after it confirms that account can still edit this project.",
        ],
        ["div>div:1>span:2>span:0", "box.width", 517.25, 473.84],
      ],
    );
    // One mask per printed line of changed text; none reaches an edge or corner.
    assert.deepEqual(part.pixels.rectangles, [
      { x: 17, y: 67, width: 193, height: 11 },
      { x: 35, y: 93, width: 319, height: 13 },
      { x: 35, y: 114, width: 345, height: 13 },
      { x: 117, y: 140, width: 417, height: 13 },
      { x: 173, y: 159, width: 46, height: 13 },
    ]);
  }
});

test("1077 expiry corner and border differences survive the approved wording exceptions", () => {
  const id = "research.account.signin-session-expired";
  for (const viewport of ["1280x800", "1024x768"]) {
    const { rectangles } = exceptionsFor(inputs.exceptions, id, viewport);
    const design = {
      width: 560,
      height: 230,
      data: Buffer.alloc(560 * 230 * 4, 255),
    };
    for (const [x, y] of [
      [0, 0],
      [559, 0],
      [0, 229],
      [559, 229],
      [280, 0],
      [280, 229],
      [0, 115],
      [559, 115],
    ]) {
      const app = { ...design, data: Buffer.from(design.data) };
      app.data[(y * design.width + x) * 4] = 0;
      const pixels = compareRgba(
        maskRectangles(design, rectangles),
        maskRectangles(app, rectangles),
      );
      assert.equal(pixels.changedPixels, 1);
      assert.equal(
        blockingFailures([
          {
            region: id,
            viewport,
            status: "locked",
            selfCheck: { pass: true },
            app: { pass: pixels.pixelIdentical },
          },
        ]).length,
        1,
      );
    }
  }
});

test("772 rejects full-page or reduced-viewport expiry comparisons", () => {
  for (const mutate of [
    (r) => {
      r.design.selector = "[data-app]";
    },
    (r) => {
      r.app.selector = "[data-signin]";
    },
    (r) => {
      r.design.browserViewport = true;
    },
    (r) => {
      r.viewports = ["1280x800"];
    },
    (r) => {
      r.app.contentViewport = {
        "1280x800": { width: 1278, height: 768 },
        "1024x768": { width: 1022, height: 736 },
      };
    },
  ]) {
    const map = clone(inputs.regions);
    const region = map.regions.find(
      (r) => r.id === "research.account.signin-session-expired",
    );
    // Isolate the original #772 geometry guard from the #1077 backdrop guard.
    delete region.plainBackdrop;
    mutate(region);
    assert.throws(
      () => validateRegionMap(map, inputs.references),
      /browserViewport|requires the expiry notice/,
    );
  }
});

test("772 expiry opener enters real source drafts before retiring the session", async () => {
  const { APP_STATE_OPENERS } = await import("./visual-fidelity-capture.mjs");
  const page = recordingPage();
  page.context = () => ({
    clearCookies: async () => page.actions.push("clear cookies"),
  });
  page.clock = {
    fastForward: async (ms) => page.actions.push(["advance", ms]),
  };
  await APP_STATE_OPENERS["signin-session-expired"](page, {
    origin: "http://127.0.0.1:1",
    shellProject: "fixture-project",
  });
  assert.deepEqual(page.actions.slice(-4), [
    [
      'role=dialog {"name":"Add a source"} >> label=Link',
      "fill",
      "https://example.test/harbor-lights",
    ],
    [
      'role=dialog {"name":"Add a source"} >> [data-f="addwhy"]',
      "fill",
      "Harbor lights context",
    ],
    "clear cookies",
    ["advance", 31_000],
  ]);
  assert.ok(page.waited.includes('[data-notice="expired"]'));
  assert.ok(page.waited.some((value) => value.includes("Source address")));
  assert.ok(page.waited.some((value) => value.includes("Source reason")));
  assert.ok(page.waited.includes("[data-expired-project-presentation]"));
  assert.deepEqual(page.events.at(-1), [
    "detached",
    'role=dialog {"name":"Add a source"}',
  ]);
});

test("RS-DF-22 first-project region advances past onboarding before capturing home", () => {
  const region = inputs.regions.regions.find(
    (r) => r.id === "research.account.onb-no-project",
  );
  assert.equal(region.design.selector, "[data-home-empty]");
  for (const viewport of region.viewports) {
    assert.deepEqual(region.design.setup[viewport].at(-1), {
      action: "click",
      target: { selector: "[data-onb-go]" },
    });
  }
});

test("423 diagnostic scope includes only viewer and home controls", async () => {
  const { needsCaptureDiagnostics } =
    await import("./visual-fidelity-capture.mjs");
  for (const id of [
    "state.tl1104.research-viewer.1024x768",
    "state.tl1104.research-viewer.1280x800",
    "research.frame.row1.home",
  ])
    assert.equal(needsCaptureDiagnostics(id), true);
  for (const id of [
    "state.tl1104.research-not-member.1024x768",
    "state.tl1104.research-viewer.1600x1000",
    "research.frame.row1.account",
  ])
    assert.equal(needsCaptureDiagnostics(id), false);
});

test("423 diagnostic captures bounded paint evidence and exact screenshot hashes without replacing captures", async () => {
  const { createCaptureDiagnostics } =
    await import("./visual-fidelity-capture.mjs");
  const { EventEmitter } = await import("node:events");
  const { createHash } = await import("node:crypto");
  const session = new EventEmitter();
  session.send = async (command) => assert.equal(command, "LayerTree.enable");
  const diagnostics = createCaptureDiagnostics({
    design: { selector: "[data-frame]" },
  });
  const geometry = { scroll: [0, 0], fonts: "loaded" };
  const page = {
    context: () => ({ newCDPSession: async () => session }),
    evaluate: async (_fn, selectors) => {
      assert.equal(selectors.filter((x) => x === "[data-frame]").length, 1);
      return geometry;
    },
  };
  await diagnostics.attach(page);
  session.emit("LayerTree.layerTreeDidChange", {
    layers: [{ layerId: "1", paintCount: 2 }],
  });
  for (let i = 0; i < 35; i++)
    session.emit("LayerTree.layerPainted", {
      layerId: "1",
      clip: { x: i, y: 0, width: 1, height: 1 },
    });
  await diagnostics.snapshot(page, "after-alignment");
  const screenshot = Buffer.from("original screenshot");
  diagnostics.shot(screenshot, 0);
  session.emit("LayerTree.layerTreeDidChange", {
    layers: [{ layerId: "2", paintCount: 3 }],
  });
  diagnostics.shot(screenshot, 1);
  const [first, shot, repeat] = diagnostics.evidence.stages;
  assert.deepEqual(first.geometry, geometry);
  assert.equal(first.paintEvents, 35);
  assert.equal(first.recentPaints.length, 32);
  assert.equal(first.recentPaints[0].clip.x, 3);
  assert.equal(
    shot.pngSha256,
    createHash("sha256").update(screenshot).digest("hex"),
  );
  assert.equal(repeat.pngSha256, shot.pngSha256);
  assert.equal(shot.layers[0].layerId, "1");
  assert.equal(repeat.layers[0].layerId, "2");
  await diagnostics.snapshot(
    {
      evaluate: async () => {
        throw new Error("closed page");
      },
    },
    "settled",
  );
  assert.deepEqual(diagnostics.evidence.errors, [
    { stage: "settled", message: "closed page" },
  ]);
  assert.equal(screenshot.toString(), "original screenshot");
});

test("538 confirmation capture reads design and sets only the settings scroll pane", async () => {
  const { membersCaptureScroll } =
    await import("./visual-fidelity-capture.mjs");
  const actions = [];
  const focus = {};
  const element = { scrollTop: 143, ownerDocument: { activeElement: focus } };
  const page = {
    locator(selector) {
      actions.push(selector);
      return {
        async waitFor(options) {
          actions.push(options.state);
        },
        async evaluate(fn, target) {
          return fn(element, target);
        },
      };
    },
  };
  for (const state of [
    "members-remove",
    "members-hand-ownership",
    "members-conflict",
    "members-open-to-join",
    "members-invite-sent",
    "members-leave",
    "members-self-demote",
  ]) {
    element.scrollTop = 143;
    assert.equal(await membersCaptureScroll(page, state), 143);
    assert.equal(await membersCaptureScroll(page, state, 27), 27);
    assert.equal(element.ownerDocument.activeElement, focus);
    assert.deepEqual(actions.splice(0), [
      '[data-pop="settings"] [data-scroll="1"]:not(nav)',
      "visible",
      '[data-pop="settings"] [data-scroll="1"]:not(nav)',
      "visible",
    ]);
  }
  for (const state of [
    "members-owner",
    "members-make-producer",
    "onb-empty-name",
    "members-unknown",
  ]) {
    assert.equal(await membersCaptureScroll(page, state, 0), undefined);
    assert.deepEqual(actions, []);
  }
  await assert.rejects(
    membersCaptureScroll(page, "members-conflict", -1),
    /Invalid design members scroll/,
  );
  await assert.rejects(
    membersCaptureScroll(page, "members-conflict", NaN),
    /Invalid design members scroll/,
  );
  Object.defineProperty(element, "scrollTop", { get: () => 10, set: () => {} });
  await assert.rejects(
    membersCaptureScroll(page, "members-conflict", 27),
    /expected 27, got 10/,
  );
});

test("632 pane evidence reports actual overflow without changing scroll", async () => {
  const { membersPaneGeometry } = await import("./visual-fidelity-capture.mjs");
  const pane = Object.freeze({
    clientWidth: 398,
    scrollWidth: 402,
    scrollLeft: 4,
    scrollTop: 27,
    getBoundingClientRect: () => ({ x: 201 }),
    children: [{ getBoundingClientRect: () => ({ x: 211, width: 374 }) }],
  });
  const page = {
    async evaluate(fn) {
      return runInNewContext(`(${fn.toString()})()`, {
        document: {
          querySelector(selector) {
            assert.equal(
              selector,
              '[data-pop="settings"] [data-scroll="1"]:not(nav)',
            );
            return pane;
          },
        },
        getComputedStyle: () => ({ gridTemplateColumns: "374px" }),
      });
    },
  };
  assert.deepEqual(
    JSON.parse(JSON.stringify(await membersPaneGeometry(page))),
    {
      clientWidth: 398,
      scrollWidth: 402,
      scrollLeft: 4,
      scrollTop: 27,
      gridTemplateColumns: "374px",
      children: [{ x: 10, width: 374 }],
    },
  );
  assert.equal(pane.scrollLeft, 4);
  assert.equal(pane.scrollTop, 27);
});

test("538 delivery report rejects unmeasured pending states, missing scroll, and unrecorded exact members locks", async () => {
  const { inspectMembersFidelity, MEMBERS_FIDELITY_REGIONS } =
    await import("./verify-members-fidelity.mjs");
  assert.equal(MEMBERS_FIDELITY_REGIONS.length, 23);
  const confirmations = new Set(
    [
      "remove",
      "hand-ownership",
      "conflict",
      "open-to-join",
      "invite-sent",
      "leave",
      "self-demote",
    ].map((state) => "research.account.members-" + state),
  );
  const results = MEMBERS_FIDELITY_REGIONS.flatMap((region) =>
    ["1280x800", "1024x768"].map((viewport) => ({
      region,
      viewport,
      status: "pending",
      selfCheck: { pass: true },
      app: {
        measured: true,
        pass: false,
        structure: { differenceCount: 123 },
        ...(confirmations.has(region)
          ? { membersScroll: { app: 27, design: [27, 27, 27] } }
          : {}),
      },
    })),
  );
  const inspect = () => inspectMembersFidelity({ results });
  assert.equal(inspect().rows.length, 46);
  assert.deepEqual(inspect().failures, []);
  const conflict = results.find((r) => r.region.endsWith("members-conflict"));
  conflict.app.membersScroll.app = 0;
  assert.match(
    inspect().failures.join("\n"),
    /confirmation scroll not evidenced/,
  );
  conflict.app.membersScroll.app = 27;
  conflict.app.measured = false;
  assert.match(inspect().failures.join("\n"), /missing or failed measurement/);
  conflict.app.measured = true;
  for (const result of results.filter((r) =>
    r.region.endsWith("members-owner"),
  )) {
    result.app.pass = true;
  }
  assert.match(
    inspect().failures.join("\n"),
    /exact at both viewports; review and lock/,
  );
  for (const result of results.filter((r) =>
    r.region.endsWith("members-owner"),
  )) {
    result.status = "locked";
  }
  assert.deepEqual(inspect().failures, []);
});

test("#536 registers each Page preset at both sizes, without locking the overview", async () => {
  const { APP_STATES } = await import("./visual-fidelity.mjs");
  const book = JSON.parse(
    await readFile(
      path.join(REPOSITORY_ROOT, FIDELITY_DIRECTORY, "states.json"),
      "utf8",
    ),
  );
  const variants = [
    "capture-failed",
    "grouped-spotlight",
    "reviewed",
    "changed-since-review",
  ];
  for (const suffix of variants) {
    const id = "research-r5-workspace." + suffix;
    const app =
      "source-page-workspace-" +
      (suffix === "capture-failed" ? "failed" : suffix);
    const state = book.states.find((s) => s.id === id);
    assert.ok(state, id);
    assert.ok(APP_STATES.has(app), app);
    assert.equal(state.app, app);
    assert.equal(state.governing, "research-pages-r5");
    assert.equal(state.pageWorkspacePreset, suffix);
    assert.deepEqual(state.viewports, ["1280x800", "1024x768"]);
    const region = inputs.regions.regions.find(
      (r) => r.id === "research.page.workspace." + suffix,
    );
    assert.ok(region, suffix);
    assert.equal(region.kind, "region");
    assert.equal(region.status, "pending");
    assert.equal(region.app.state, app);
    assert.equal(region.authority, "research-pages-r5");
    assert.deepEqual(region.reference, {
      design: "research-pages-r5",
      entry: "page-workspace",
    });
    assert.equal(region.design.pageWorkspacePreset, suffix);
    assert.deepEqual(region.viewports, state.viewports);
    assert.deepEqual(region.design.setup, state.setup);
    for (const vp of state.viewports) {
      const expanded = inputs.regions.regions.find(
        (r) => r.id === "state." + id + "." + vp,
      );
      assert.ok(expanded, vp);
      assert.equal(expanded.app.state, app);
      assert.equal(expanded.kind, "overview");
      assert.equal(expanded.status, "pending");
      assert.deepEqual(expanded.reference, region.reference);
      assert.equal(regionAt(expanded, vp).design.pageWorkspacePreset, suffix);
      assert.deepEqual(
        regionAt(expanded, vp).design.setup,
        region.design.setup,
      );
    }
  }
  const overview = inputs.regions.regions.find(
    (r) => r.id === "research.pages.page-workspace",
  );
  assert.equal(overview.kind, "overview");
  assert.equal(overview.status, "pending");
  assert.deepEqual(overview.app, {
    state: "source-page-workspace",
    selector: null,
  });
  assert.equal(overview.design.pageWorkspacePreset, undefined);
  const defaultState = book.states.find(
    (s) => s.id === "research-r5-workspace.default",
  );
  assert.equal(defaultState.pageWorkspacePreset, undefined);
  assert.equal(defaultState.app, "source-page-workspace");
});

test("#536 Page preview presets reject unknown values and other reference entries", async () => {
  const book = JSON.parse(
    await readFile(
      path.join(REPOSITORY_ROOT, FIDELITY_DIRECTORY, "states.json"),
      "utf8",
    ),
  );
  const baseState = book.states.find(
    (s) => s.id === "research-r5-workspace.default",
  );
  const baseRegion = inputs.regions.regions.find(
    (r) => r.id === "research.page.workspace",
  );
  for (const preset of ["arbitrary", null, { scenario: "recap" }]) {
    assert.throws(
      () =>
        stateBookRegions(
          {
            schemaVersion: 1,
            states: [{ ...baseState, pageWorkspacePreset: preset }],
          },
          inputs.references,
        ),
      /Page workspace preset/,
    );
    assert.throws(
      () =>
        validateRegionMap(
          {
            schemaVersion: 1,
            regions: [
              {
                ...baseRegion,
                design: { ...baseRegion.design, pageWorkspacePreset: preset },
              },
            ],
          },
          inputs.references,
        ),
      /Page workspace preset/,
    );
  }
  for (const candidate of [
    { ...baseState, entry: "default" },
    book.states.find((s) => s.design !== "research-pages-r5"),
  ]) {
    assert.throws(
      () =>
        stateBookRegions(
          {
            schemaVersion: 1,
            states: [{ ...candidate, pageWorkspacePreset: "reviewed" }],
          },
          inputs.references,
        ),
      /Page workspace preset/,
    );
  }
  for (const candidate of [
    { ...baseRegion, reference: { ...baseRegion.reference, entry: "default" } },
    inputs.regions.regions.find(
      (r) => r.reference.design !== "research-pages-r5",
    ),
  ]) {
    assert.throws(
      () =>
        validateRegionMap(
          {
            schemaVersion: 1,
            regions: [
              {
                ...candidate,
                design: {
                  ...candidate.design,
                  pageWorkspacePreset: "reviewed",
                },
              },
            ],
          },
          inputs.references,
        ),
      /Page workspace preset/,
    );
  }
});

test("#536 preview bridge uses only fixed reference props and real save callback", async () => {
  const { applyPageWorkspacePreset } =
    await import("./visual-fidelity-capture.mjs");
  const captures = [];
  const fakePage = {
    async evaluate(fn, preset) {
      runInNewContext(`(${fn.toString()})(preset)`, {
        preset,
        window: {
          __dcRootName: () => "PageWorkspace",
          __dcSetProps: (root, props) => captures.push({ root, ...props }),
        },
      });
    },
  };
  const region = (suffix) =>
    inputs.regions.regions.find(
      (r) => r.id === "research.page.workspace" + (suffix ? "." + suffix : ""),
    );
  await applyPageWorkspacePreset(fakePage, region());
  assert.equal(captures.length, 0);
  for (const [suffix, scenario] of [
    ["capture-failed", "nocap"],
    ["grouped-spotlight", "ok"],
    ["changed-since-review", "recap"],
    ["reviewed", "recap"],
  ]) {
    await applyPageWorkspacePreset(fakePage, region(suffix));
    const props = captures.at(-1);
    assert.equal(props.root, "PageWorkspace");
    assert.equal(props.scenario, scenario);
    assert.equal(props.startView, "pic");
    if (suffix === "capture-failed") {
      assert.equal(props.page, undefined);
      assert.equal(props.onSavePage, undefined);
      assert.equal(props.__hostStyle, undefined);
    } else {
      assert.equal(props.__hostStyle.height, "100vh");
      assert.equal(props.page.id, "P-0412");
      assert.equal(props.page.pg.rev, 1);
      assert.equal(props.page.pg.snap, null);
    }
  }
  const before = captures.at(-1);
  const snap = { regions: [], groups: [] };
  before.onSavePage({
    snap,
    sum: { n: 0 },
    rev: 2,
    layout: "r2",
    supplied: false,
  });
  const after = captures.at(-1);
  assert.equal(after.page.pg.rev, 2);
  assert.equal(after.page.pg.snap, snap);
  assert.equal(after.scenario, before.scenario);
  assert.equal(after.startN, before.startN);
  assert.equal(before.page.pg.rev, 1);
  await assert.rejects(
    applyPageWorkspacePreset(fakePage, {
      ...region("reviewed"),
      authority: "research-r14",
    }),
    /Page workspace preset/,
  );
});

test("#423 waits for the fitted picture and two matching geometry samples", async () => {
  const { waitForPageWorkspacePicture } =
    await import("./visual-fidelity-capture.mjs");
  let samples = 0;
  let ticks = 0;
  const pane = { clientWidth: 634, clientHeight: 500, scrollHeight: 1316 };
  const picture = {
    clientWidth: 600,
    clientHeight: 1300,
    firstElementChild: { offsetHeight: 2600 },
  };
  const page = {
    locator: () => ({ waitFor: async () => {} }),
    clock: {
      runFor: async () => {
        ticks += 1;
      },
    },
    async evaluate(fn) {
      const width = samples++ === 0 ? "766px" : "600px";
      return runInNewContext(`(${fn.toString()})()`, {
        document: {
          querySelector: (selector) =>
            selector === '[data-f="pane"]' ? pane : picture,
        },
        getComputedStyle: () => ({ width, height: "1300px" }),
      });
    },
  };
  await waitForPageWorkspacePicture(page);
  assert.equal(samples, 3);
  assert.equal(ticks, 2);
  page.evaluate = async () => null;
  await assert.rejects(
    waitForPageWorkspacePicture(page),
    /stable fitted dimensions/,
  );
});

test("#423 grouped Spotlight rejects the top and wrong scroll positions", async () => {
  const { assertGroupedSpotlightScroll } =
    await import("./visual-fidelity-capture.mjs");
  const pane = { scrollTop: 460, scrollHeight: 1400, clientHeight: 600 };
  const mask = {
    querySelectorAll: () =>
      [1200, 1060].map((y) => ({ y: { baseVal: { value: y } } })),
    getBoundingClientRect: () => ({ width: 600 }),
  };
  const page = {
    async evaluate(fn, limit) {
      return runInNewContext(`(${fn.toString()})(limit)`, {
        limit,
        document: {
          querySelector: (selector) =>
            selector === '[data-f="pane"]'
              ? pane
              : { querySelector: () => mask },
        },
      });
    },
  };
  await assertGroupedSpotlightScroll(page, 800);
  for (const scrollTop of [0, 459, 530]) {
    pane.scrollTop = scrollTop;
    await assert.rejects(
      assertGroupedSpotlightScroll(page, 800),
      /did not scroll/,
    );
  }
  pane.scrollHeight = 900;
  pane.scrollTop = 300;
  await assertGroupedSpotlightScroll(page, 800);
  pane.scrollHeight = 1400;
  await assertGroupedSpotlightScroll(page, 300);
  mask.querySelectorAll = () => [];
  await assert.rejects(
    assertGroupedSpotlightScroll(page, 800),
    /did not scroll/,
  );
});

test("#423 viewport-only clip retains strict bounds and the normal capture default", async () => {
  const { screenshotRegion } = await import("./visual-fidelity-capture.mjs");
  const options = [];
  let width = 1024;
  const y = 8;
  let outerY = 8;
  const page = {
    viewportSize: () => ({ width: 1024, height: 768 }),
    evaluate: async () => ({ x: 0, y: outerY }),
    locator: () => ({
      first: () => ({
        evaluate: async () => ({ x: 0, y, width, height: 768 }),
      }),
    }),
    screenshot: async (value) => options.push(value),
  };
  await screenshotRegion(page, '[data-f="picwrap"]');
  await screenshotRegion(page, '[data-f="picwrap"]', true);
  assert.deepEqual(options[0], {
    ...options[1],
    clip: { x: 0, y: 8, width: 1024, height: 768 },
    fullPage: true,
  });
  assert.equal(options[1].fullPage, false);
  assert.deepEqual(options[1].clip, { x: 0, y: 0, width: 1024, height: 768 });
  width = 1025;
  await assert.rejects(
    screenshotRegion(page, '[data-f="picwrap"]', true),
    /must fit inside/,
  );
  width = 1024;
  outerY = 0;
  await assert.rejects(
    screenshotRegion(page, '[data-f="picwrap"]', true),
    /must fit inside/,
  );
  assert.equal(options.length, 2);
});

test("#536 acceptance rejects green pending reports without real measurements and repeat evidence", async () => {
  const { pageFidelityRows, verifyPageFidelityRows } =
    await import("./verify-page-fidelity-report.mjs");
  const rows = pageFidelityRows();
  assert.equal(rows.length, 18);
  assert.equal(pageFidelityRows(true).length, 10);
  const report = {
    pass: true,
    designRenders: 3,
    results: rows.map((r) => ({
      ...r,
      status: "pending",
      selfCheck: {
        pass: true,
        renders: 3,
        repeats: [{ pass: true }, { pass: true }],
      },
      app: {
        measured: true,
        stable: true,
        pass: false,
        pixels: { geometryMatch: false },
        structure: { differenceCount: 3 },
      },
    })),
  };
  assert.equal(verifyPageFidelityRows(report).length, 18);
  for (const [change, message] of [
    [(r) => r.results.pop(), /expected one result/],
    [(r) => r.results.push(r.results[0]), /expected one result/],
    [
      (r) => {
        r.results[0].app.measured = false;
      },
      /not measured/,
    ],
    [
      (r) => {
        r.results[0].selfCheck.repeats.pop();
      },
      /incomplete repeats/,
    ],
    [
      (r) => {
        r.results[0].app.stable = false;
      },
      /did not settle/,
    ],
    [
      (r) => {
        r.results[0].status = "locked";
      },
      /not pending/,
    ],
  ]) {
    const mutant = clone(report);
    change(mutant);
    assert.throws(() => verifyPageFidelityRows(mutant), message);
  }
});

function pageReportFixture(targeted = false) {
  const variants = [
    "capture-failed",
    "grouped-spotlight",
    "reviewed",
    "changed-since-review",
  ];
  return {
    pass: true,
    designRenders: 3,
    results: ["1280x800", "1024x768"].flatMap((viewport) =>
      [
        "research.pages.page-workspace",
        ...variants.map((v) => "research.page.workspace." + v),
        ...(targeted
          ? []
          : variants.map(
              (v) => "state.research-r5-workspace." + v + "." + viewport,
            )),
      ].map((region) => ({
        region,
        viewport,
        status: "pending",
        selfCheck: {
          pass: true,
          renders: 3,
          repeats: [{ pass: true }, { pass: true }],
        },
        app: {
          measured: true,
          stable: true,
          pass: false,
          pixels: { geometryMatch: false },
          structure: { differenceCount: 3 },
        },
      })),
    ),
  };
}

test("#570 reports every partial capture by exact region and viewport", async () => {
  const { verifyPageFidelityRows } =
    await import("./verify-page-fidelity-report.mjs");
  const report = pageReportFixture();
  const missing1 = "research.pages.page-workspace at 1280x800";
  const missing2 = "state.research-r5-workspace.reviewed.1024x768 at 1024x768";
  const duplicate = "research.page.workspace.grouped-spotlight at 1024x768";
  const sole = "research.page.workspace.changed-since-review at 1280x800";
  const label = (row) => row.region + " at " + row.viewport;
  report.results = report.results.filter(
    (row) => ![missing1, missing2].includes(label(row)),
  );
  const row = report.results.find((row) => label(row) === duplicate);
  report.results.push({
    ...row,
    app: { measured: false, captureFailed: true, reason: "capture timed out" },
  });
  report.results.find((row) => label(row) === sole).app = {
    measured: false,
    reason: "app skipped (--no-app)",
  };
  assert.throws(
    () => verifyPageFidelityRows(report),
    (error) => {
      const lines = error.message.split("\n");
      const lineFor = (pair) =>
        lines.find((line) => line.startsWith(pair + ":")) ?? "";
      assert.match(
        lineFor(missing1),
        /missing result.*found 0.*no matching capture reason/,
      );
      assert.match(lineFor(missing2), /missing result.*found 0/);
      assert.match(
        lineFor(duplicate),
        /duplicate results.*found 2.*capture timed out/,
      );
      assert.match(lineFor(sole), /app skipped \(--no-app\)/);
      return true;
    },
  );
});

test("#570 preserves the independent full and targeted expected pairs and original rows", async () => {
  const { pageFidelityRows, verifyPageFidelityRows } =
    await import("./verify-page-fidelity-report.mjs");
  for (const targeted of [false, true]) {
    const report = pageReportFixture(targeted);
    const expected = [...report.results];
    assert.equal(expected.length, targeted ? 10 : 18);
    assert.deepEqual(
      pageFidelityRows(targeted),
      expected.map(({ region, viewport }) => ({ region, viewport })),
    );
    report.results.reverse();
    report.results.push({
      region: "research.page.workspace",
      viewport: "1280x800",
      status: "locked",
    });
    const before = clone(report);
    const actual = verifyPageFidelityRows(report, targeted);
    assert.equal(actual.length, expected.length);
    actual.forEach((row, i) => assert.equal(row, expected[i]));
    assert.deepEqual(report, before);
  }
  assert.equal(verifyPageFidelityRows(pageReportFixture(), true).length, 10);
  assert.throws(
    () => verifyPageFidelityRows(pageReportFixture(true)),
    (error) => {
      assert.equal(
        error.message
          .split("\n")
          .filter((line) => line.includes("missing result")).length,
        8,
      );
      return true;
    },
  );
});

test("#570 counts all exact duplicates and preserves distinct capture reasons despite gate failure", async () => {
  const { verifyPageFidelityRows } =
    await import("./verify-page-fidelity-report.mjs");
  const report = pageReportFixture();
  report.pass = false;
  report.failures = ["unrelated locked row failed", "", null];
  const missing = report.results.shift();
  // A row at the wrong viewport cannot satisfy the missing pair; this state ID
  // includes a viewport, so its identity still requires the separate field.
  const state = report.results.find(
    (row) => row.region === "state.research-r5-workspace.reviewed.1280x800",
  );
  state.viewport = "1024x768";
  const duplicate = report.results.find(
    (row) =>
      row.region === "research.page.workspace.capture-failed" &&
      row.viewport === "1024x768",
  );
  report.results.push(
    { ...duplicate, app: { measured: false, reason: "capture timed out" } },
    {
      ...duplicate,
      selfCheck: { pass: false, summary: "design failed to render" },
      app: { measured: false, reason: "capture timed out" },
    },
    { ...duplicate, app: { measured: false, reason: "app not started" } },
  );
  assert.throws(
    () => verifyPageFidelityRows(report),
    (error) => {
      const lines = error.message.split("\n");
      assert.match(error.message, /fidelity gate failed/);
      assert.match(error.message, /gate failure: unrelated locked row failed/);
      const missingLine = lines.find((line) =>
        line.startsWith(missing.region + " at " + missing.viewport + ":"),
      );
      assert.match(missingLine, /missing result.*found 0/);
      assert.doesNotMatch(missingLine, /unrelated locked row failed/);
      assert.match(
        error.message,
        /state\.research-r5-workspace\.reviewed\.1280x800 at 1280x800: missing result/,
      );
      const duplicateLine = lines.find((line) =>
        line.startsWith(duplicate.region + " at " + duplicate.viewport + ":"),
      );
      assert.match(
        duplicateLine,
        /duplicate results.*found 4.*capture timed out.*design failed to render.*app not started/,
      );
      assert.equal(duplicateLine.match(/capture timed out/g).length, 1);
      assert.ok(lines.indexOf(missingLine) < lines.indexOf(duplicateLine));
      return true;
    },
  );
  const failed = pageReportFixture();
  failed.pass = false;
  assert.throws(() => verifyPageFidelityRows(failed), /fidelity gate failed/);
});

test("#570 malformed report envelopes identify the invalid field or row index", async () => {
  const { verifyPageFidelityRows } =
    await import("./verify-page-fidelity-report.mjs");
  for (const value of [null, undefined, [], 42, "report"]) {
    assert.throws(
      () => verifyPageFidelityRows(value),
      /malformed fidelity report: expected an object/,
    );
  }
  for (const [change, message] of [
    [(r) => delete r.results, /results must be an array/],
    [(r) => (r.results = null), /results must be an array/],
    [(r) => (r.results = {}), /results must be an array/],
    [(r) => (r.pass = "true"), /pass must be boolean/],
    [(r) => delete r.pass, /pass must be boolean/],
    [(r) => (r.designRenders = 2), /expected three design renders/],
    [(r) => delete r.designRenders, /report.designRenders must be 3/],
    [(r) => (r.results[2] = null), /results\[2\].*region and viewport strings/],
    [(r) => (r.results[2] = []), /results\[2\].*region and viewport strings/],
    [
      (r) => (r.results[2].region = " "),
      /results\[2\].*region and viewport strings/,
    ],
    [
      (r) => (r.results[2].viewport = 1280),
      /results\[2\].*region and viewport strings/,
    ],
  ]) {
    const report = pageReportFixture();
    change(report);
    assert.throws(() => verifyPageFidelityRows(report), message);
  }
});

test("#570 malformed expected evidence and capture failures retain the pair and real reasons", async () => {
  const { verifyPageFidelityRows } =
    await import("./verify-page-fidelity-report.mjs");
  for (const [change, message] of [
    [(r) => (r.selfCheck = null), /malformed selfCheck/],
    [
      (r) =>
        (r.selfCheck = {
          pass: false,
          summary: "design could not be rendered",
        }),
      /design not repeatable.*design could not be rendered/,
    ],
    [
      (r) => {
        r.selfCheck = { pass: false, summary: "design unavailable" };
        r.app = {
          measured: false,
          reason: "the design side failed, so the app was not measured",
        };
      },
      /design not repeatable.*the design side failed.*design unavailable/,
    ],
    [(r) => (r.selfCheck.renders = 2), /incomplete renders/],
    [(r) => delete r.selfCheck.repeats, /malformed selfCheck.repeats/],
    [(r) => (r.selfCheck.repeats = {}), /malformed selfCheck.repeats/],
    [(r) => (r.selfCheck.repeats[1] = null), /failed repeat/],
    [(r) => (r.selfCheck.repeats[1].pass = "true"), /failed repeat/],
    [(r) => (r.selfCheck.repeats[1].pass = false), /failed repeat/],
    [(r) => (r.app = null), /not measured.*malformed app/],
    [
      (r) =>
        (r.app = { measured: false, reason: "not reachable in the app yet" }),
      /not measured.*not reachable in the app yet/,
    ],
    [(r) => (r.app = { measured: false }), /not measured/],
    [(r) => (r.app = { measured: false, reason: " " }), /not measured/],
    [(r) => (r.app.measured = "true"), /not measured/],
    [(r) => (r.app.stable = "true"), /did not settle/],
    [(r) => (r.app.pixels = true), /missing metrics/],
    [(r) => (r.app.pixels = []), /missing metrics/],
    [(r) => (r.app.structure = null), /missing metrics/],
    [(r) => (r.app.structure.differenceCount = "3"), /missing metrics/],
  ]) {
    const report = pageReportFixture();
    const row = report.results[0];
    change(row);
    assert.throws(
      () => verifyPageFidelityRows(report),
      (error) => {
        const line = error.message
          .split("\n")
          .find((line) =>
            line.startsWith(row.region + " at " + row.viewport + ":"),
          );
        assert.ok(line, error.message);
        assert.match(line, message);
        assert.ok(!(error instanceof TypeError));
        return true;
      },
    );
  }
});

test("#570 CLI identifies missing and malformed report.json before reading images", async () => {
  const { spawnSync } = await import("node:child_process");
  const directory = await mkdtemp(path.join(tmpdir(), "vera-page-report-"));
  const reportPath = path.join(directory, "report.json");
  const verifier = path.join(
    REPOSITORY_ROOT,
    "scripts",
    "verify-page-fidelity-report.mjs",
  );
  try {
    for (const contents of [undefined, "{invalid"]) {
      if (contents !== undefined) await writeFile(reportPath, contents);
      const result = spawnSync(process.execPath, [verifier, directory], {
        encoding: "utf8",
      });
      assert.equal(result.status, 1, result.stderr);
      assert.ok(
        result.stderr.includes("Cannot read fidelity report " + reportPath),
        result.stderr,
      );
      assert.match(
        result.stderr,
        contents === undefined ? /ENOENT/ : /SyntaxError/,
      );
      assert.equal(result.stdout, "");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("611 enrolls every approved Home/New preset at both sizes, without claiming offline or locking pending states", async () => {
  const { appFixtureModeForState, shellCode, APP_STATE_OPENERS } =
    await import("./visual-fidelity-capture.mjs");
  const book = JSON.parse(
    await readFile(
      path.join(REPOSITORY_ROOT, FIDELITY_DIRECTORY, "states.json"),
      "utf8",
    ),
  );
  const design = await readFile(
    path.join(
      REPOSITORY_ROOT,
      "docs/design/claude-design/tl1104-r2/TL1104 VERA shell r2.dc.html",
    ),
    "utf8",
  );
  for (const screen of ["home", "newproject"]) {
    const presets = JSON.parse(
      new RegExp("^  " + screen + ": (\\[\\[.*?\\]\\]),?$", "m").exec(
        design,
      )[1],
    );
    for (const [key] of presets) {
      const state = book.states.find((s) => s.id === "tl1104." + key);
      assert.ok(state, key);
      assert.deepEqual(state.viewports, ["1280x800", "1024x768"]);
      const region = inputs.regions.regions.find(
        (r) => r.id === "research.home." + key,
      );
      assert.equal(region.status, "pending", key);
      for (const viewport of state.viewports) {
        assert.equal(state.setup[viewport].at(-1).value, key);
        // The app side is focused as from the keyboard, so the design side is
        // too: Create leaves focus on the name, and a row or its Members
        // button shows the ring after a key (#916). No other state adds a step.
        const focus = {
          "home-members-popup": ["press", '[data-mcell="harbor"]'],
          "home-viewer-row": ["press", '[data-popen="river"]'],
          "home-researcher-row": ["press", '[data-popen="ferry"]'],
          "new-empty-name": ["focus", "[data-np-name]"],
          "new-name-taken": ["focus", "[data-np-name]"],
        }[key];
        assert.deepEqual(region.design.setup[viewport], [
          ...state.setup[viewport],
          ...(focus
            ? [
                {
                  action: focus[0],
                  ...(focus[0] === "press" ? { key: "Shift" } : {}),
                  target: { selector: focus[1] },
                },
              ]
            : []),
        ]);
      }
      if (key === "home-offline") {
        assert.equal(state.app, null);
        assert.equal(region.app, null);
      } else {
        assert.equal(state.app, key);
        assert.equal(region.app.state, state.app);
        assert.equal(typeof APP_STATE_OPENERS[state.app], "function");
        assert.equal(
          appFixtureModeForState(state.app),
          ["home-many", "home-long-name", "home-members-popup"].includes(key)
            ? key
            : "home-few",
        );
      }
    }
  }
  assert.equal(shellCode("home-first-run"), "shell-home-empty");
  assert.equal(shellCode("home-rollout-gated"), "shell-editor");
  assert.equal(shellCode("home-members-popup"), "shell-long-owner");
  const app = {
    origin: "https://127.0.0.1:1",
    homeProjects: {
      harbor: "harbor",
      ferry: "ferry",
      tidal: "tidal",
      river: "river",
    },
  };
  for (const [state, selector] of [
    ["home-viewer-row", '[data-popen="river"]'],
    ["home-researcher-row", '[data-popen="ferry"]'],
    ["home-members-popup", '[data-mcell="harbor"]'],
  ]) {
    const page = recordingPage();
    await APP_STATE_OPENERS[state](page, app);
    assert.match(
      page.actions.at(-1)[0],
      new RegExp(selector.replace(/[\[\]]/g, "\\$&")),
    );
    assert.equal(page.actions.at(-1)[1], "focus");
    assert.equal(page.waited.filter((x) => x.includes("can write")).length, 4);
  }
});

test("606 role-view fidelity retains exact state, crop, sizes and strict lock behavior", () => {
  for (const state of [
    "members-editor-view",
    "members-researcher-view",
    "members-viewer",
    "members-no-account-admin",
    "members-no-account-producer",
    "members-self-demote",
    "members-leave",
  ]) {
    const id = "research.account." + state;
    const region = inputs.regions.regions.find((r) => r.id === id);
    assert.ok(region, id);
    assert.deepEqual(region.viewports, ["1280x800", "1024x768"]);
    // #735 locks manager-only views, and #516 the reader views.
    const readerPersona = {
      "members-editor-view": "Editor (Jonah)",
      "members-researcher-view": "Researcher (Wren)",
      "members-viewer": "Viewer (Dana)",
    }[state];
    const reader = Boolean(readerPersona);
    assert.equal(region.status, "locked", id);
    const design = "tl1106-settings-r7";
    assert.equal(region.authority, design);
    assert.deepEqual(region.reference, { design, entry: "default" });
    assert.equal(region.app.state, state);
    assert.equal(region.app.selector, '[data-pop="settings"]');
    assert.deepEqual(region.routes, []);
    for (const viewport of region.viewports) {
      const resolved = regionAt(region, viewport);
      assert.equal(resolved.design.selector, '[data-pop="settings"]');
      assert.equal(resolved.design.frame, "[data-frame]");
      // r7 has one Members state; its own controls reach each of these views.
      assert.ok(
        resolved.design.setup.some(
          (step) =>
            step.action === "select" &&
            step.value === "members" &&
            step.target.selector === "[data-hstate]",
        ),
      );
      if (reader) {
        assert.ok(
          resolved.design.setup.some(
            (step) =>
              step.action === "click" &&
              step.target.role === "button" &&
              step.target.name === readerPersona,
          ),
        );
      }
      const [width, height] = viewport.split("x").map(Number);
      assert.deepEqual(appContentViewport(region, viewport), {
        width: width - 2,
        height: height - 32,
      });
      const result = {
        region: id,
        viewport,
        status: "locked",
        selfCheck: { pass: true, summary: "0 px" },
        app: { pass: false },
      };
      assert.deepEqual(blockingFailures([result]), [
        `${id} at ${viewport}: locked region no longer matches its design`,
      ]);
      assert.deepEqual(
        blockingFailures([{ ...result, app: { pass: true } }]),
        [],
      );
    }
  }
});

test("606 self-demote and leave open the real confirmation without accepting", async () => {
  const { APP_STATE_OPENERS } = await import("./visual-fidelity-capture.mjs");
  const app = { origin: "https://127.0.0.1:1", shellProject: "ordinary" };
  const demote = recordingPage();
  await APP_STATE_OPENERS["members-self-demote"](demote, app);
  assert.deepEqual(demote.actions.slice(3), [
    ['[data-pop="settings"] >> label=Role for Mira Chen', "selectOption", "E"],
  ]);
  assert.match(demote.waited.at(-1), /data-mem-confirm/);
  const leave = recordingPage();
  await APP_STATE_OPENERS["members-leave"](leave, app);
  assert.equal(leave.actions.length, 5);
  assert.match(leave.actions[3], /More actions for Mira Chen/);
  assert.match(leave.actions[4], /Leave project/);
  assert.match(leave.waited.at(-1), /data-mem-confirm/);
});

const pageEvidenceFiles = [
  "design.png",
  "design-repeat-1.png",
  "design-repeat-2.png",
  "app.png",
  "app-diff.png",
  "app-overlay.png",
];
const pageImageRow = {
  region: "research.page.workspace.reviewed",
  viewport: "1024x768",
};

async function withPageImages(targeted, run) {
  const { createRequire } = await import("node:module");
  const { spawnSync } = await import("node:child_process");
  const { PNG } = createRequire(import.meta.url)(
    "playwright-core/lib/utilsBundle",
  );
  const directory = await mkdtemp(path.join(tmpdir(), "vera-page-images-"));
  const report = pageReportFixture(targeted);
  const folderFor = (row) => path.join(directory, row.viewport, row.region);
  const image = (width, height) => {
    const png = new PNG({ width, height });
    png.data.fill(255);
    return PNG.sync.write(png);
  };
  const dims = Object.fromEntries(
    pageEvidenceFiles.map((file) => [
      file,
      file.startsWith("design") ? [2, 3] : [4, 5],
    ]),
  );
  const invoke = () =>
    spawnSync(
      process.execPath,
      [
        path.join(
          REPOSITORY_ROOT,
          "scripts",
          "verify-page-fidelity-report.mjs",
        ),
        directory,
        ...(targeted ? ["--targeted"] : []),
      ],
      { encoding: "utf8" },
    );
  try {
    for (const row of report.results) {
      row.selfCheck.summary = "repeatable";
      row.app.summary = "pending difference";
      const folder = folderFor(row);
      await mkdir(folder, { recursive: true });
      for (const file of pageEvidenceFiles) {
        await writeFile(path.join(folder, file), image(...dims[file]));
      }
    }
    await writeFile(
      path.join(directory, "report.json"),
      JSON.stringify(report),
    );
    await run({ report, dims, folderFor, image, invoke });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function assertPageImageFailure(result, file, detail) {
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const expected =
    pageImageRow.region + " at " + pageImageRow.viewport + ": " + file + ":";
  const line = result.stderr
    .split(/\r?\n/)
    .find((value) => value.includes(expected));
  assert.ok(line, result.stderr);
  assert.match(line, detail);
  assert.doesNotMatch(
    result.stdout,
    /Verified \d+ pending Page fidelity rows and image sets\./,
  );
}

for (const file of pageEvidenceFiles) {
  test(
    "#579 CLI names corrupt " + file + " with exact pair and filename",
    async () => {
      await withPageImages(true, async ({ folderFor, invoke }) => {
        await writeFile(
          path.join(folderFor(pageImageRow), file),
          Buffer.from("not a png"),
        );
        assertPageImageFailure(invoke(), file, /cannot read or decode PNG/);
      });
    },
  );
}

test("#579 CLI names missing PNG with exact pair, filename and read error", async () => {
  await withPageImages(true, async ({ folderFor, invoke }) => {
    const file = "app-diff.png";
    await rm(path.join(folderFor(pageImageRow), file));
    assertPageImageFailure(invoke(), file, /cannot read or decode PNG.*ENOENT/);
  });
});

for (const file of ["design-repeat-1.png", "design-repeat-2.png"]) {
  test(
    "#579 CLI names mismatched " + file + " and both dimensions",
    async () => {
      await withPageImages(true, async ({ folderFor, image, invoke }) => {
        await writeFile(path.join(folderFor(pageImageRow), file), image(3, 2));
        assertPageImageFailure(
          invoke(),
          file,
          /dimensions 3x2 differ from design\.png 2x3/,
        );
      });
    },
  );
}

test("#579 CLI preserves successful full and targeted output for measured pending differences", async () => {
  for (const targeted of [true, false]) {
    await withPageImages(targeted, async ({ report, dims, invoke }) => {
      const result = invoke();
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      const expected = [
        ...report.results.map((row) =>
          JSON.stringify({
            region: row.region,
            viewport: row.viewport,
            self: row.selfCheck.summary,
            app: row.app.summary,
            pixels: row.app.pixels,
            structureDifferences: row.app.structure.differenceCount,
            dimensions: dims,
          }),
        ),
        "Verified " +
          report.results.length +
          " pending Page fidelity rows and image sets.",
        "",
      ].join("\n");
      assert.equal(result.stdout, expected);
    });
  }
});
