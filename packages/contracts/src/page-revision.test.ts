import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  activeRegionBoxes,
  applyPageEdit,
  createPage,
  oneBoxFromLines,
  pageHead,
  pageLinesFromSpotlightConfirmation,
  pageRevisionHash,
  PageRevisionError,
  readPageHistory,
  readPageRevision,
  type PageEdit,
  type PageHistory,
  type PageRect,
  type PageRegion,
  type PageRevision,
} from "./page-revision.ts";

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const time = "2026-12-15T10:00:00.000Z";
const capture = {
  captureId: id(3),
  rasterDigest: digest("a"),
  width: 1000,
  height: 600,
};
const create = () =>
  createPage({ pageId: id(1), sourceId: id(2), capture, savedAt: time });
const latest = (history: PageHistory) => history.revisions.at(-1)!;
function save(history: PageHistory, edit: PageEdit): PageHistory {
  const result = applyPageEdit(history, pageHead(history), edit, time);
  if (!result.ok) throw new Error(result.reason);
  expect(result.revision).toBe(latest(result.history));
  return result.history;
}
const addGroup = (n: number, name: string): PageEdit => ({
  kind: "add_group",
  groupId: id(n),
  name,
});

describe("Page revision contract", () => {
  it("refuses a stale number or stale hash without replacing or changing the saved history", () => {
    const first = create();
    const current = save(first, addGroup(4, "Current"));
    const alternate = save(first, addGroup(5, "Other writer"));
    const before = JSON.stringify(current);
    const edit = addGroup(6, "Valid next edit");
    for (const stale of [
      pageHead(first),
      pageHead(alternate),
      { ...pageHead(current), revision: 1 },
    ]) {
      const result = applyPageEdit(current, stale, edit, time);
      expect(result).toEqual({
        ok: false,
        reason: "stale_head",
        history: current,
      });
      expect(result.history).toBe(current);
      expect(JSON.stringify(current)).toBe(before);
      expect(pageHead(current)).toEqual({
        revision: 2,
        revisionHash: latest(current).revisionHash,
      });
    }
    expect(save(current, edit).revisions).toHaveLength(3);
  });
});

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../test/fixtures/page-revision/${name}.json`, import.meta.url),
      "utf8",
    ),
  );
const lines: PageRect[] = [
  { x: 30, y: 40, width: 100, height: 20 },
  { x: 450, y: 120, width: 70, height: 25 },
];
const textRegion = (): PageRegion => ({
  id: id(10),
  kind: "text",
  shape: "lines",
  lineBoxes: structuredClone(lines),
  box: { x: 20, y: 30, width: 510, height: 125 },
  wordRange: { start: 2, end: 8 },
});
const drawnRegion = (): PageRegion => ({
  id: id(11),
  kind: "box",
  shape: "box",
  box: { x: 600, y: 400, width: 100, height: 50 },
});
const populated = () =>
  save(
    save(create(), {
      kind: "add_group",
      groupId: id(4),
      name: "Text",
      region: textRegion(),
    }),
    {
      kind: "add_group",
      groupId: id(5),
      name: "Drawing",
      region: drawnRegion(),
    },
  );
function rehash(revision: PageRevision): PageRevision {
  return { ...revision, revisionHash: pageRevisionHash(revision) };
}
function expectRevisionError(
  run: () => unknown,
  code: PageRevisionError["code"],
  message?: RegExp,
) {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(PageRevisionError);
    expect(error).toMatchObject({ code });
    if (message) expect((error as Error).message).toMatch(message);
    return;
  }
  throw new Error("Expected PageRevisionError");
}
function expectDeepFrozen(value: unknown) {
  if (value !== null && typeof value === "object") {
    expect(Object.isFrozen(value)).toBe(true);
    for (const child of Object.values(value)) expectDeepFrozen(child);
  }
}

describe("Page revision hashing", () => {
  it("matches the persisted upstream hash, ignores key order and only excludes revisionHash", () => {
    const revision = latest(readPageHistory(fixture("saved-build").history));
    const reverseKeys = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(reverseKeys);
      if (value !== null && typeof value === "object") {
        return Object.fromEntries(
          Object.entries(value)
            .reverse()
            .map(([key, item]) => [key, reverseKeys(item)]),
        );
      }
      return value;
    };
    const { revisionHash, ...content } = revision;
    expect(pageRevisionHash(content)).toBe(revisionHash);
    expect(pageRevisionHash(reverseKeys(revision) as PageRevision)).toBe(
      revisionHash,
    );
    expect(pageRevisionHash({ ...revision, revisionHash: digest("f") })).toBe(
      revisionHash,
    );
    expect(
      pageRevisionHash({ ...revision, capture: { ...revision.capture } }),
    ).toBe(revisionHash);
  });

  it("includes every saved field, nested geometry, provenance and ordered arrays", () => {
    // Hashing is independent of validation: deliberately vary one field at a time.
    const revision = structuredClone(latest(populated()));
    revision.groups[0]!.regions.push({ ...drawnRegion(), id: id(12) });
    revision.groups[0]!.regions[0]!.remap = {
      fromRevision: 2,
      fromRegionId: id(10),
      outcome: "remapped",
      evidenceId: id(13),
    };
    revision.removals = [
      { groupId: id(20), regionId: id(21), reason: "author" },
    ];
    revision.restores = [id(4), id(5)];
    const expected = pageRevisionHash(revision);
    const changes: Record<string, (r: PageRevision) => void> = {
      schema: (r) => {
        Object.assign(r, { schema: "vera.page-revision.v2" });
      },
      pageId: (r) => {
        r.pageId = id(99);
      },
      sourceId: (r) => {
        r.sourceId = id(99);
      },
      revision: (r) => {
        r.revision++;
      },
      parentRevision: (r) => {
        r.parentRevision = 1;
      },
      parentHash: (r) => {
        r.parentHash = digest("f");
      },
      savedAt: (r) => {
        r.savedAt = "2026-12-15T10:00:01.000Z";
      },
      captureId: (r) => {
        r.capture.captureId = id(99);
      },
      rasterDigest: (r) => {
        r.capture.rasterDigest = digest("f");
      },
      captureWidth: (r) => {
        r.capture.width++;
      },
      captureHeight: (r) => {
        r.capture.height++;
      },
      groupId: (r) => {
        r.groups[0]!.id = id(99);
      },
      name: (r) => {
        r.groups[0]!.name += "!";
      },
      groupOrder: (r) => {
        r.groups.reverse();
      },
      regionOrder: (r) => {
        r.groups[0]!.regions.reverse();
      },
      regionId: (r) => {
        r.groups[0]!.regions[0]!.id = id(99);
      },
      kind: (r) => {
        r.groups[0]!.regions[0]!.kind = "box";
      },
      shape: (r) => {
        r.groups[0]!.regions[0]!.shape = "box";
      },
      boxX: (r) => {
        r.groups[0]!.regions[0]!.box.x++;
      },
      boxY: (r) => {
        r.groups[0]!.regions[0]!.box.y++;
      },
      boxWidth: (r) => {
        r.groups[0]!.regions[0]!.box.width++;
      },
      boxHeight: (r) => {
        r.groups[0]!.regions[0]!.box.height++;
      },
      lineX: (r) => {
        r.groups[0]!.regions[0]!.lineBoxes![0]!.x++;
      },
      lineY: (r) => {
        r.groups[0]!.regions[0]!.lineBoxes![0]!.y++;
      },
      lineWidth: (r) => {
        r.groups[0]!.regions[0]!.lineBoxes![0]!.width++;
      },
      lineHeight: (r) => {
        r.groups[0]!.regions[0]!.lineBoxes![0]!.height++;
      },
      lineOrder: (r) => {
        r.groups[0]!.regions[0]!.lineBoxes!.reverse();
      },
      wordStart: (r) => {
        r.groups[0]!.regions[0]!.wordRange!.start++;
      },
      wordEnd: (r) => {
        r.groups[0]!.regions[0]!.wordRange!.end++;
      },
      fromRevision: (r) => {
        r.groups[0]!.regions[0]!.remap!.fromRevision++;
      },
      fromRegionId: (r) => {
        r.groups[0]!.regions[0]!.remap!.fromRegionId = id(99);
      },
      outcome: (r) => {
        r.groups[0]!.regions[0]!.remap!.outcome = "carried_over";
      },
      evidenceId: (r) => {
        r.groups[0]!.regions[0]!.remap!.evidenceId = id(99);
      },
      removalGroup: (r) => {
        r.removals[0]!.groupId = id(99);
      },
      removalRegion: (r) => {
        r.removals[0]!.regionId = id(99);
      },
      removalReason: (r) => {
        r.removals[0]!.reason = "missing_on_capture";
      },
      restores: (r) => {
        r.restores[0] = id(99);
      },
      restoreOrder: (r) => {
        r.restores.reverse();
      },
    };
    for (const [name, change] of Object.entries(changes)) {
      const changed = structuredClone(revision);
      change(changed);
      expect(pageRevisionHash(changed), name).not.toBe(expected);
    }
    expect(pageRevisionHash(revision)).toBe(expected);
  });
});

describe("Page region geometry", () => {
  it("pads a single line and the union of separated columns, clamping all four edges", () => {
    expect(oneBoxFromLines([lines[0]!], capture)).toEqual({
      x: 20,
      y: 30,
      width: 120,
      height: 40,
    });
    expect(oneBoxFromLines(lines, capture)).toEqual({
      x: 20,
      y: 30,
      width: 510,
      height: 125,
    });
    expect(
      oneBoxFromLines(
        [
          { x: 2, y: 3, width: 10, height: 20 },
          { x: 980, y: 580, width: 19, height: 19 },
        ],
        capture,
      ),
    ).toEqual({ x: 0, y: 0, width: 1000, height: 600 });
    expectRevisionError(
      () => oneBoxFromLines([], capture),
      "invalid",
      /line boxes/,
    );
  });

  it("reveals copies of original line rectangles or the selected single box", () => {
    const region = textRegion();
    const boxes = activeRegionBoxes(region);
    expect(boxes).toEqual(lines);
    expect(boxes).not.toBe(region.lineBoxes);
    expect(boxes[0]).not.toBe(region.lineBoxes![0]);
    boxes[0]!.x = 999;
    expect(region.lineBoxes).toEqual(lines);
    const single = activeRegionBoxes({ ...region, shape: "box" });
    expect(single).toEqual([{ x: 20, y: 30, width: 510, height: 125 }]);
    expect(single[0]).not.toBe(region.box);
    const drawn = drawnRegion();
    const active = activeRegionBoxes(drawn);
    expect(active).toEqual([drawn.box]);
    expect(active[0]).not.toBe(drawn.box);
    // Empty groups are legal; a persisted text region with no lines is not.
    expect(
      latest(save(create(), addGroup(4, "Empty"))).groups[0]!.regions.flatMap(
        activeRegionBoxes,
      ),
    ).toEqual([]);
  });
});

describe("Immutable Page edit history", () => {
  it("appends one revision per edit, preserves prior content and restores exact stored geometry", () => {
    const initial = create();
    expect(latest(initial)).toMatchObject({
      revision: 1,
      parentRevision: null,
      parentHash: null,
      groups: [],
      removals: [],
      restores: [],
    });
    const input = textRegion();
    const added = save(initial, {
      kind: "add_group",
      groupId: id(4),
      name: "Original",
      region: input,
    });
    input.lineBoxes![0]!.x = 999;
    expect(latest(added).groups[0]!.regions[0]).toEqual(textRegion());
    const edits: PageEdit[] = [
      addGroup(5, "Destination"),
      { kind: "rename_group", groupId: id(4), name: "Renamed" },
      { kind: "add_region", groupId: id(5), region: drawnRegion() },
      { kind: "reorder_groups", order: [id(5), id(4)] },
      {
        kind: "set_region_shape",
        groupId: id(4),
        regionId: id(10),
        shape: "box",
      },
      {
        kind: "set_region_geometry",
        groupId: id(4),
        regionId: id(10),
        lineBoxes: [{ x: 50, y: 60, width: 80, height: 20 }],
      },
      {
        kind: "move_region",
        groupId: id(4),
        regionId: id(10),
        toGroupId: id(5),
        index: 0,
      },
      { kind: "remove_region", groupId: id(5), regionId: id(10) },
      { kind: "remove_group", groupId: id(4) },
    ];
    let history = added;
    const snapshots = [
      JSON.stringify(latest(initial)),
      JSON.stringify(latest(added)),
    ];
    for (const edit of edits) {
      const before = JSON.stringify(history);
      const next = save(history, edit);
      expect(JSON.stringify(history)).toBe(before);
      expect(next.revisions).toHaveLength(history.revisions.length + 1);
      expect(latest(next)).toMatchObject({
        parentRevision: pageHead(history).revision,
        parentHash: pageHead(history).revisionHash,
        capture,
      });
      snapshots.push(JSON.stringify(latest(next)));
      history = next;
    }
    expect(history.revisions[5]!.groups.map((g) => g.id)).toEqual([
      id(5),
      id(4),
    ]);
    expect(history.revisions[7]!.groups[1]!.regions[0]).toMatchObject({
      id: id(10),
      shape: "box",
      box: { x: 40, y: 50, width: 100, height: 40 },
      lineBoxes: [{ x: 50, y: 60, width: 80, height: 20 }],
    });
    expect(
      history.revisions[7]!.groups[1]!.regions[0]!.wordRange,
    ).toBeUndefined();
    const moved = history.revisions[8]!;
    expect(moved.groups[0]!.regions.map((r) => r.id)).toEqual([id(10), id(11)]);
    expect(moved.groups[1]!.regions).toEqual([]);
    expect(history.revisions[9]!.removals).toEqual([
      { groupId: id(5), regionId: id(10), reason: "author" },
    ]);
    expect(latest(history).removals).toEqual([
      { groupId: id(4), reason: "author" },
    ]);
    const restored = save(history, {
      kind: "restore_revision",
      revision: moved.revision,
      revisionHash: moved.revisionHash,
    });
    expect(latest(restored).groups).toEqual(moved.groups);
    expect(latest(restored).restores).toEqual([id(10), id(4)]);
    expect(
      restored.revisions.slice(0, -1).map((r) => JSON.stringify(r)),
    ).toEqual(snapshots);
    expect(pageHead(restored)).toEqual({
      revision: 12,
      revisionHash: latest(restored).revisionHash,
    });
    expect(readPageHistory(JSON.parse(JSON.stringify(restored)))).toEqual(
      restored,
    );
    expectDeepFrozen(restored);
    expect(() => {
      latest(restored).groups[0]!.regions[0]!.box.x = 1;
    }).toThrow(TypeError);
  });
});

describe("Typed Page readers", () => {
  it("validates decoded revisions, rejects corrupt hashes and rehashed invalid fields", () => {
    const revision = latest(populated());
    const read = readPageRevision(JSON.parse(JSON.stringify(revision)));
    expect(read).toEqual(revision);
    expectDeepFrozen(read);
    for (const value of [null, [], "{not JSON", 123]) {
      expectRevisionError(() => readPageRevision(value), "invalid");
    }
    for (const schema of [undefined, "vera.page-revision.v2"]) {
      expectRevisionError(
        () => readPageRevision({ ...revision, schema }),
        "unsupported_schema",
      );
    }
    expectRevisionError(
      () => readPageRevision({ ...revision, revisionHash: digest("f") }),
      "invalid",
      /hash/,
    );
    const cases: Array<[(r: PageRevision) => void, RegExp]> = [
      [
        (r) => {
          r.capture.width = 0;
        },
        /invalid fields/,
      ],
      [
        (r) => {
          r.parentRevision = 1;
        },
        /parent/,
      ],
      [
        (r) => {
          r.groups[0]!.regions[0]!.lineBoxes = [];
        },
        /line boxes/,
      ],
      [
        (r) => {
          r.groups[0]!.regions[0]!.box.width--;
        },
        /padding/,
      ],
      [
        (r) => {
          r.groups[1]!.regions[0]!.box.x = capture.width;
        },
        /inside the capture/,
      ],
      [
        (r) => {
          r.groups[1]!.regions[0]!.box.x = 1.5;
        },
        /integer pixels/,
      ],
      [
        (r) => {
          r.groups[1]!.id = r.groups[0]!.id;
        },
        /Invalid group/,
      ],
    ];
    for (const [change, message] of cases) {
      const invalid = structuredClone(revision);
      change(invalid);
      expectRevisionError(
        () => readPageRevision(rehash(invalid)),
        "invalid",
        message,
      );
    }
  });

  it("refuses malformed or independently valid but inconsistent histories", () => {
    for (const value of [
      null,
      [],
      {},
      { revisions: [] },
      { revisions: [null] },
    ]) {
      expectRevisionError(() => readPageHistory(value), "invalid");
    }
    const history = populated();
    expectRevisionError(
      () =>
        readPageHistory({
          revisions: [
            history.revisions[0],
            { ...history.revisions[1], schema: "future" },
          ],
        }),
      "unsupported_schema",
    );
    expectRevisionError(
      () =>
        readPageHistory({
          revisions: [history.revisions[0], history.revisions[2]],
        }),
      "invalid",
      /numbered/,
    );
    const cases: Array<[(r: PageRevision) => void, RegExp]> = [
      [
        (r) => {
          r.parentHash = digest("f");
        },
        /parent hash/,
      ],
      [
        (r) => {
          r.pageId = id(99);
        },
        /identity/,
      ],
      [
        (r) => {
          r.sourceId = id(99);
        },
        /identity/,
      ],
      [
        (r) => {
          r.capture.rasterDigest = digest("f");
        },
        /different rasters/,
      ],
      [
        (r) => {
          r.groups.shift();
        },
        /explicit removal/,
      ],
    ];
    for (const [change, message] of cases) {
      const invalid = structuredClone(latest(history));
      change(invalid);
      const sealed = rehash(invalid);
      expect(readPageRevision(sealed)).toEqual(sealed);
      expectRevisionError(
        () =>
          readPageHistory({
            revisions: [...history.revisions.slice(0, -1), sealed],
          }),
        "invalid",
        message,
      );
    }
    const removed = save(history, { kind: "remove_group", groupId: id(4) });
    const restored = save(removed, {
      kind: "restore_revision",
      ...pageHead(history),
    });
    const reused = rehash({ ...latest(restored), restores: [] });
    expect(readPageRevision(reused)).toEqual(reused);
    expectRevisionError(
      () => readPageHistory({ revisions: [...removed.revisions, reused] }),
      "invalid",
      /explicit restore/,
    );
  });
});

describe("Spotlight confirmation adapter", () => {
  const { revenue, qualification } = fixture("spotlight-confirmations");
  const raster = {
    captureId: revenue.raster.captureRevisionId,
    rasterDigest: revenue.raster.rasterDigest,
    width: revenue.raster.width,
    height: revenue.raster.height,
  };
  it("accepts unchanged real confirmations and strips evidence-only fields from line geometry", () => {
    expect(pageLinesFromSpotlightConfirmation(revenue, raster)).toEqual({
      evidenceId: revenue.recordId,
      lineBoxes: [
        { x: 100, y: 190, width: 600, height: 30 },
        { x: 100, y: 222, width: 420, height: 30 },
      ],
    });
    expect(pageLinesFromSpotlightConfirmation(qualification, raster)).toEqual({
      evidenceId: qualification.recordId,
      lineBoxes: [
        { x: 100, y: 510, width: 620, height: 25 },
        { x: 100, y: 538, width: 400, height: 25 },
      ],
    });
  });
  it("refuses wrong raster identity, non-OCR records, corrupt digest and invalid geometry", () => {
    for (const wrong of [
      { ...raster, captureId: id(99) },
      { ...raster, rasterDigest: digest("f") },
      { ...raster, width: raster.width + 1 },
      { ...raster, height: raster.height + 1 },
    ])
      expect(
        pageLinesFromSpotlightConfirmation(revenue, wrong),
      ).toBeUndefined();
    for (const wrong of [
      null,
      { ...revenue, recordType: "proposal" },
      { ...revenue, source: "manual_geometry" },
      { ...revenue, recordId: "not-a-uuid" },
      { ...revenue, geometryDigest: digest("f") },
      { ...revenue, geometry: [...revenue.geometry].reverse() },
    ])
      expect(pageLinesFromSpotlightConfirmation(wrong, raster)).toBeUndefined();
    // Recompute the fixture's geometry digest so invalid rectangles cannot be
    // rejected solely because the hash was stale. The fixture geometry is flat.
    const withGeometry = (geometry: Record<string, unknown>[]) => ({
      ...revenue,
      geometry,
      geometryDigest:
        "sha256:" +
        createHash("sha256")
          .update(
            JSON.stringify(
              geometry.map((g) =>
                Object.fromEntries(
                  Object.entries(g).sort(([a], [b]) => a.localeCompare(b)),
                ),
              ),
            ) + "\n",
          )
          .digest("hex"),
    });
    expect(withGeometry(revenue.geometry).geometryDigest).toBe(
      revenue.geometryDigest,
    );
    const [a, b] = revenue.geometry;
    for (const geometry of [
      [],
      Array.from({ length: 201 }, () => a),
      [a, { ...b, granularity: "word" }],
      [{ ...a, granularity: "unknown" }],
      [{ ...a, x: -1 }],
      [{ ...a, x: 0.5 }],
      [{ ...a, width: 0 }],
      [{ ...a, y: raster.height }],
      [{ ...a, id: 5 }],
    ])
      expect(
        pageLinesFromSpotlightConfirmation(withGeometry(geometry), raster),
      ).toBeUndefined();
    const words = revenue.geometry.map((g: Record<string, unknown>) => ({
      ...g,
      granularity: "word",
    }));
    expect(
      pageLinesFromSpotlightConfirmation(withGeometry(words), raster)
        ?.lineBoxes,
    ).toEqual(pageLinesFromSpotlightConfirmation(revenue, raster)?.lineBoxes);
  });
});
