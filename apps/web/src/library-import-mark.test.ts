import { describe, expect, it } from "vitest";
import { libraryImportMark } from "./library-import-mark.ts";
import {
  importMarkItem as item,
  importMarkOrigin as origin,
} from "./test-support/import-mark-fixtures.ts";
import { liftedLibraryRowValues } from "./lifted/library-row-values.ts";
import {
  liftedLibraryDetailValues,
  type LibraryDetailState,
} from "./lifted/library-detail-values.ts";
import { stillDetailValues } from "./lifted/still-detail-values.ts";

const state: LibraryDetailState = {
  item,
  sourceTitle: "A real source",
  loggedBy: "you",
  index: 0,
  count: 1,
  docked: true,
  playback: { state: "none" },
  onClose() {},
  onStep() {},
  onOpenSource() {},
  onCopy() {},
  onPlay() {},
  onPause() {},
};

describe("import provenance mark (#293)", () => {
  it("keeps the snapshot, uses full names and shows year only for older cards", () => {
    const current = libraryImportMark(
      item,
      "you",
      origin,
      new Date(2026, 11, 29),
    )!;
    expect(current.card).toBe("From Original project · Marisol Vega · 19 Nov");
    expect(current.importedBy).toMatch(
      /^Marisol Vega · 19 Nov 2026, \d\d:\d\d$/,
    );
    expect(current.originally).toBe(
      origin.originItemId + " in Original project",
    );
    expect(current.loggedBy).toBe(
      "Dana Ruiz · 18 Oct 2026, in Original project",
    );
    expect(current.tooltip).toContain(
      "Imported from Original project, now called Renamed project.",
    );
    expect(current.href).toBe(
      `/p/${origin.originProjectId}/research?libraryItemId=${origin.originItemId}`,
    );
    expect(
      libraryImportMark(item, "", undefined, new Date(2027, 0, 1))?.card,
    ).toBe("From Original project · Marisol Vega · 19 Nov 2026");
  });
  it("never links unresolved, mismatched or inaccessible history", () => {
    expect(libraryImportMark(item)?.href).toBeUndefined();
    expect(libraryImportMark(item)?.unavailable).toBe(false);
    for (const key of [
      "projectId",
      "itemId",
      "originProjectId",
      "originItemId",
      "originVersion",
    ] as const) {
      const wrong = { ...origin, [key]: key === "originVersion" ? 3 : "wrong" };
      expect(libraryImportMark(item, "", wrong)?.href).toBeUndefined();
      expect(libraryImportMark(item, "", wrong)?.tooltip).toBeUndefined();
    }
    const { currentProjectName: _, ...identity } = origin;
    const denied = libraryImportMark(item, "", {
      ...identity,
      access: "unavailable",
    })!;
    expect(denied.unavailable).toBe(true);
    expect(denied.href).toBeUndefined();
    expect(denied.tooltip).toBeUndefined();
  });
  it("does not invent old logger data or mark ordinary items", () => {
    const { importProvenance, ...ordinary } = item;
    expect(libraryImportMark(ordinary, "", origin)).toBeUndefined();
    const {
      importerDisplayName: _,
      originalLoggedAt: _date,
      originalLoggerDisplayName: _logger,
      ...old
    } = importProvenance!;
    const legacy = { ...item, importProvenance: old };
    expect(libraryImportMark(legacy, "Full Roster Name")?.importedBy).toContain(
      "Full Roster Name",
    );
    expect(libraryImportMark(legacy)?.importedBy).toContain("Unknown importer");
    expect(libraryImportMark(legacy)?.loggedBy).toBe(
      "Not recorded in import history",
    );
  });
  it("preserves source labels and exposes complete long provenance in row and details", () => {
    const longName = "Long".repeat(80);
    const imported = {
      ...item,
      importProvenance: {
        ...item.importProvenance!,
        originProjectName: longName,
      },
    };
    const row = liftedLibraryRowValues(imported, {
      sourceTitle: "A real source",
      loggedBy: "you",
      open: true,
      focusable: true,
      peek: false,
      low: false,
      onOpen() {},
      onPeek() {},
    });
    expect(row.meta).toContain(longName);
    expect(row.aria).toContain("Imported from project " + longName);
    expect(row.srcTitle).toBe("A real source");
    expect(row.tab).toBe(0);
    const field = (
      fields: ReturnType<typeof liftedLibraryDetailValues>["d"]["fields"],
    ) => fields.find((f) => f.k === "Logged by")?.v;
    for (const entry of [
      imported,
      {
        ...imported,
        kind: "clip" as const,
        content: { startMs: 0, endMs: 1000 },
      },
      {
        ...imported,
        kind: "audio" as const,
        content: { startMs: 0, endMs: 1000 },
      },
    ]) {
      expect(
        field(liftedLibraryDetailValues({ ...state, item: entry }).d.fields),
      ).toContain("Dana Ruiz");
    }
    expect(
      field(
        stillDetailValues({
          ...state,
          item: { ...imported, kind: "still", content: { title: "A still" } },
          asset: { status: "missing" },
        }).d.fields,
      ),
    ).toContain(longName);
  });
});
