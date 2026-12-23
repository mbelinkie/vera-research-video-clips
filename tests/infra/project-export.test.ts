import { describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { keepStillAssets } from "../../packages/catalog/src/library-still-assets.ts";
import {
  ProjectKeywordScannerSchemaVersion,
  type LibraryItem,
  type LibrarySource,
} from "@research-video/contracts";
import type { SqlDatabase } from "@research-video/db-cloud";
import {
  exportCsv,
  exportCsvCell,
  itemCounts,
  originalExtension,
  projectExportCsv,
} from "../../scripts/pilot-host/project-export-csv.ts";
import {
  copyProjectPictures,
  exportParent,
  readProjectLibrary,
} from "../../scripts/pilot-host/project-export.ts";

const uuid = (n: number) =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const projectId = uuid(1);
const timestamp = "2026-12-09T00:00:00.000Z";
const source = (n: number): LibrarySource => ({
  id: uuid(n),
  projectId,
  kind: "offline",
  version: 1,
  hidden: n === 10,
  bibliography: {
    title: { value: 'Édition, "二"' },
    authors: { value: ["Ada", "李"] },
  },
  details: { subtype: "book", notes: "source notes" },
});
const commonItem = (n: number) => ({
  id: uuid(n),
  projectId,
  sourceId: uuid(10),
  createdBy: uuid(2),
  version: 1,
  createdAt: timestamp,
  updatedAt: timestamp,
  notes: "notes\nnext",
  topics: ["History"],
});
const items: LibraryItem[] = [
  {
    ...commonItem(1000),
    kind: "clip",
    content: {
      startMs: 0,
      endMs: 500,
      text: "English",
      originalText: "原文",
      transcriptSelection: { startMs: 10, endMs: 400, timingPrecision: "cue" },
    },
  },
  {
    ...commonItem(1001),
    kind: "quote",
    content: {
      text: 'É, "quoted"\r\n行',
      latestDisplayText: "display",
      speaker: "Ada",
      location: "p. 3",
      surroundingWords: { before: "before", after: "after" },
      citationOverride: "citation",
      highlight: {
        page: 3,
        rectangles: [{ x: 0, y: 0, width: 0.5, height: 0.5 }],
      },
    },
  },
  {
    ...commonItem(1002),
    kind: "still",
    content: {
      title: "Image",
      credit: "credit",
      licence: "licence",
      usageNote: "usage",
    },
  },
  {
    ...commonItem(1003),
    kind: "audio",
    content: { startMs: 22, endMs: 100, role: "music" },
  },
];

// Independent reader for the quoted CSV dialect, including embedded CR/LF
// and doubled quotes. Reject malformed rows rather than splitting on newlines.
function parseCsv(csv: string): Record<string, string>[] {
  expect(csv.startsWith("\uFEFF")).toBe(true);
  let pos = 1;
  const records: string[][] = [];
  while (pos < csv.length) {
    const row: string[] = [];
    while (true) {
      expect(csv[pos++]).toBe('"');
      let field = "";
      while (pos < csv.length) {
        const ch = csv[pos++];
        if (ch !== '"') {
          field += ch;
          continue;
        }
        if (csv[pos] === '"') {
          field += '"';
          pos++;
          continue;
        }
        break;
      }
      row.push(field);
      if (csv[pos] === ",") {
        pos++;
        continue;
      }
      expect(csv.slice(pos, pos + 2)).toBe("\r\n");
      pos += 2;
      break;
    }
    records.push(row);
  }
  const header = records.shift()!;
  expect(new Set(header).size).toBe(header.length);
  return records.map((row) => {
    expect(row).toHaveLength(header.length);
    return Object.fromEntries(header.map((key, i) => [key, row[i]!]));
  });
}

describe("portable project CSV", () => {
  it("roundtrips quoted Unicode and newlines, protects formula-like text but not numbers", () => {
    const values = [
      'a,"b"\r\nc',
      "  =1+1",
      "\u0001@SUM(A1)",
      "\ttext",
      "\rtext",
      "\ntext",
      "+1",
      "-1",
      "@x",
      -2,
      null,
      "李",
    ];
    const parsed = parseCsv(
      exportCsv([values.map((_, i) => String(i)), values]),
    );
    expect(Object.values(parsed[0]!)).toEqual([
      values[0],
      "'  =1+1",
      "'\u0001@SUM(A1)",
      "'\ttext",
      "'\rtext",
      "'\ntext",
      "'+1",
      "'-1",
      "'@x",
      "-2",
      "",
      "李",
    ]);
    expect(exportCsvCell("=1")).toBe('"\'=1"');
  });

  it("projects all four kinds once, including hidden and unused sources and separate pictures", () => {
    const sources: LibrarySource[] = [
      source(10),
      {
        ...source(11),
        kind: "youtube",
        details: { channel: "Channel" },
        sourceIdentity: {
          schemaVersion: 1,
          provider: "youtube",
          providerMediaId: "video-id",
          canonicalUrl: "https://youtube.com/watch?v=video-id",
        },
        bibliography: { url: { value: "https://example.org/citation" } },
      },
    ];
    const picture = {
      sourceId: uuid(10),
      itemId: items[2]!.id,
      ownerKind: "still" as const,
      ownerId: items[2]!.id,
      role: "original" as const,
      relativePath: "pictures/original.png",
      sha256: "a".repeat(64),
      mimeType: "image/png",
      byteCount: 12,
    };
    const result = projectExportCsv(
      projectId,
      sources,
      items,
      [picture],
      new Map([[items[2]!.id, "kept"]]),
    );
    expect(result.counts).toEqual({
      clip: 1,
      quote: 1,
      still: 1,
      audio: 1,
      total: 4,
      sources: 2,
      pictures: 1,
    });
    const sourceRows = parseCsv(result.sourcesCsv);
    expect(sourceRows[0]).toMatchObject({
      source_id: uuid(10),
      hidden: "true",
      title: 'Édition, "二"',
      notes: "source notes",
      url: "",
    });
    expect(sourceRows[1]).toMatchObject({
      url: "https://example.org/citation",
      canonical_url: "https://youtube.com/watch?v=video-id",
    });
    const rows = parseCsv(result.libraryCsv);
    expect(rows.map((row) => row.item_id)).toEqual(
      items.map((item) => item.id),
    );
    expect(
      rows.every(
        (row) => row.source_id === uuid(10) && row.project_id === projectId,
      ),
    ).toBe(true);
    expect(rows[0]).toMatchObject({
      kind: "clip",
      source_start_ms: "0",
      source_end_ms: "500",
      text: "English",
      original_text: "原文",
      transcript_start_ms: "10",
      transcript_end_ms: "400",
    });
    expect(rows[1]).toMatchObject({
      kind: "quote",
      text: 'É, "quoted"\r\n行',
      latest_display_text: "display",
      speaker: "Ada",
      highlight_page: "3",
      citation_override: "citation",
      notes: "notes\nnext",
    });
    expect(rows[2]).toMatchObject({
      kind: "still",
      credit: "credit",
      licence: "licence",
      usage_note: "usage",
      kept_copy_status: "kept",
    });
    expect(rows[3]).toMatchObject({
      kind: "audio",
      audio_role: "music",
      source_start_ms: "22",
    });
    expect(parseCsv(result.picturesCsv)).toEqual([
      expect.objectContaining({
        relative_path: picture.relativePath,
        item_id: picture.itemId,
        sha256: picture.sha256,
        byte_count: "12",
      }),
    ]);
    expect(
      parseCsv(
        projectExportCsv(
          projectId,
          sources,
          items,
          [],
          new Map([[items[2]!.id, "no-kept-copy"]]),
        ).libraryCsv,
      )[2]?.kept_copy_status,
    ).toBe("no-kept-copy");
    expect(() =>
      projectExportCsv(projectId, sources, items, [
        { ...picture, sourceId: uuid(11) },
      ]),
    ).toThrow("picture/source mismatch");
    expect(originalExtension("image/png")).toBe("png");
    expect(originalExtension("image/jpeg")).toBe("jpg");
    expect(originalExtension("image/webp")).toBe("webp");
    expect(() => originalExtension("text/html")).toThrow();
  });

  it("rejects duplicate IDs, dangling source and foreign project rows", () => {
    expect(() => itemCounts([items[0]!, items[0]!])).toThrow("Duplicate");
    expect(() =>
      projectExportCsv(projectId, [source(10), source(10)], [], []),
    ).toThrow("source/project mismatch");
    expect(() => projectExportCsv(projectId, [source(11)], items, [])).toThrow(
      "source/project mismatch",
    );
    expect(() =>
      projectExportCsv(
        projectId,
        [{ ...source(10), projectId: uuid(3) }],
        items,
        [],
      ),
    ).toThrow("source/project mismatch");
    expect(() =>
      projectExportCsv(
        projectId,
        [source(10)],
        [{ ...items[0]!, projectId: uuid(3) }],
        [],
      ),
    ).toThrow("source/project mismatch");
  });

  it("exports empty projects with three header-only CSVs", () => {
    const result = projectExportCsv(projectId, [], [], []);
    expect(result.counts).toEqual({
      clip: 0,
      quote: 0,
      still: 0,
      audio: 0,
      total: 0,
      sources: 0,
      pictures: 0,
    });
    for (const csv of [
      result.sourcesCsv,
      result.libraryCsv,
      result.picturesCsv,
    ])
      expect(parseCsv(csv)).toEqual([]);
  });
});

function fakeSnapshot(
  sources: LibrarySource[],
  items: LibraryItem[],
  overrides: Record<string, unknown> = {},
  missing = false,
) {
  const sourceOffsets: number[] = [];
  const itemOffsets: number[] = [];
  const counts = {
    ...itemCounts(items.map((item, i) => ({ ...item, id: uuid(i + 10000) }))),
    sources: sources.length,
  };
  const countRow = Object.fromEntries(
    Object.entries(counts).map(([k, v]) => [k, String(v)]),
  );
  const db: Pick<SqlDatabase, "query"> = {
    async query<Row extends Record<string, unknown>>(
      sql: string,
      params?: unknown[],
    ) {
      expect(params?.[0]).toBe(projectId);
      let rows: unknown[];
      if (sql.startsWith("SELECT id, name FROM projects")) {
        rows = missing ? [] : [{ id: projectId, name: "Sample" }];
      } else if (sql.includes("count(*) FILTER")) {
        expect(sql).toContain(
          "FROM project_library_items WHERE project_id = $1 AND kind <> 'page'",
        );
        expect(sql).toContain(
          "FROM project_library_sources WHERE project_id = $1",
        );
        rows = [{ ...countRow, ...overrides }];
      } else if (sql.includes("FROM project_library_sources s")) {
        expect(sql).toContain("WHERE s.project_id = $1");
        expect(params?.slice(1)).toEqual([
          null,
          null,
          null,
          100,
          params?.[5],
          false,
          null,
          // The export is never keyword-filtered.
          null,
          ProjectKeywordScannerSchemaVersion,
          // Nor narrowed to articles or books (#792).
          null,
        ]);
        const offset = Number(params?.[5]);
        sourceOffsets.push(offset);
        rows = sources.slice(offset, offset + 100).map((s) => ({
          id: s.id,
          project_id: s.projectId,
          kind: s.kind,
          version: s.version,
          bibliography: s.bibliography,
          details: s.details,
          hidden: s.hidden,
        }));
      } else if (sql.includes("FROM project_library_items i")) {
        expect(sql).toContain("WHERE i.project_id = $1");
        // The export reads every item, hidden or not (hidden: null).
        expect(params?.slice(1)).toEqual([
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          100,
          params?.[9],
        ]);
        const offset = Number(params?.[9]);
        itemOffsets.push(offset);
        rows = items.slice(offset, offset + 100).map((i) => ({
          id: i.id,
          project_id: i.projectId,
          source_id: i.sourceId,
          kind: i.kind,
          content: i.content,
          notes: i.notes,
          topics: i.topics,
          created_by: i.createdBy,
          version: i.version,
          created_at: i.createdAt,
          updated_at: i.updatedAt,
        }));
      } else {
        throw new Error("Unexpected snapshot query");
      }
      return { rows: rows as Row[] };
    },
  };
  return { db, sourceOffsets, itemOffsets };
}

describe("canonical project snapshot reader", () => {
  it("pages all sources and items with unfiltered canonical queries and reconciles independent counts", async () => {
    const sources = Array.from({ length: 101 }, (_, i) => source(i + 10));
    const many = [
      ...items,
      ...Array.from({ length: 196 }, (_, i): LibraryItem => ({
        ...commonItem(2000 + i),
        kind: "quote",
        content: { text: "extra" },
      })),
    ];
    const fixture = fakeSnapshot(sources, many);
    const result = await readProjectLibrary(fixture.db, projectId);
    expect(fixture.sourceOffsets).toEqual([0, 100]);
    expect(fixture.itemOffsets).toEqual([0, 100, 200]);
    expect(result.sources.map((s) => s.id)).toEqual(sources.map((s) => s.id));
    expect(result.items.map((i) => i.id)).toEqual(many.map((i) => i.id));
    expect(result.counts).toEqual({
      clip: 1,
      quote: 197,
      still: 1,
      audio: 1,
      total: 200,
      sources: 101,
    });
  });

  it("reads empty existing projects and rejects invalid or absent selections", async () => {
    const fixture = fakeSnapshot([], []);
    expect((await readProjectLibrary(fixture.db, projectId)).counts.total).toBe(
      0,
    );
    expect(fixture.sourceOffsets).toEqual([0]);
    expect(fixture.itemOffsets).toEqual([0]);
    await expect(readProjectLibrary(fixture.db, "invalid")).rejects.toThrow(
      "UUID",
    );
    await expect(
      readProjectLibrary(fakeSnapshot([], [], {}, true).db, projectId),
    ).rejects.toThrow("not found");
  });

  it("fails closed on count disagreement, including same total but wrong kinds", async () => {
    for (const override of [
      { sources: "2" },
      { total: "3" },
      { total: "5" },
      { clip: "0", quote: "2" },
      { total: "NaN" },
    ]) {
      await expect(
        readProjectLibrary(
          fakeSnapshot([source(10)], items, override).db,
          projectId,
        ),
      ).rejects.toThrow(/snapshot count/);
    }
    await expect(
      readProjectLibrary(
        fakeSnapshot([source(10)], [items[0]!, items[0]!]).db,
        projectId,
      ),
    ).rejects.toThrow("Duplicate");
    await expect(
      readProjectLibrary(fakeSnapshot([source(11)], items).db, projectId),
    ).rejects.toThrow("source/project mismatch");
    await expect(
      readProjectLibrary(
        fakeSnapshot([source(10)], [{ ...items[0]!, projectId: uuid(3) }]).db,
        projectId,
      ),
    ).rejects.toThrow("source/project mismatch");
  });
});

describe("portable picture inventory", () => {
  it("distinguishes an absent still manifest from a declared but broken one", async () => {
    const snapshot = await readProjectLibrary(
      fakeSnapshot([source(10)], items).db,
      projectId,
    );
    const store = new MemoryTranscriptObjectStore();
    const db = (declared: string[]): Pick<SqlDatabase, "query"> => ({
      async query<Row extends Record<string, unknown>>(
        sql: string,
        params?: unknown[],
      ) {
        expect(params?.[0]).toBe(projectId);
        const rows = sql.startsWith("SELECT DISTINCT item_id")
          ? declared.map((item_id) => ({ item_id }))
          : [];
        return { rows: rows as unknown as Row[] };
      },
    });
    const write = vi.fn(async () => {});
    const empty = await copyProjectPictures(db([]), store, snapshot, write);
    expect(empty.stillStatus.get(items[2]!.id)).toBe("no-kept-copy");
    expect(empty.pictures).toEqual([]);
    await expect(
      copyProjectPictures(db([items[2]!.id]), store, snapshot, write),
    ).rejects.toThrow("no kept copy");
    await expect(
      copyProjectPictures(db([items[0]!.id]), store, snapshot, write),
    ).rejects.toThrow("Invalid kept still owner");
    expect(write).not.toHaveBeenCalled();
  });

  it("copies only the pinned original bytes and refuses a corrupt kept object", async () => {
    const snapshot = await readProjectLibrary(
      fakeSnapshot([source(10)], items).db,
      projectId,
    );
    const store = new MemoryTranscriptObjectStore();
    const image = (bytes: number[]) => ({
      bytes: Uint8Array.from(bytes),
      mimeType: "image/png" as const,
      width: 1,
      height: 1,
    });
    const original = image([1, 2, 3]);
    const references = await keepStillAssets(store, projectId, items[2]!.id, {
      original,
      display: image([4, 5]),
      thumbnail: image([6]),
    });
    const originalRef = references.find((ref) => ref.role === "original")!;
    const provenance = { kind: "file", inputSha256: originalRef.asset.sha256 };
    const db: Pick<SqlDatabase, "query"> = {
      async query<Row extends Record<string, unknown>>(
        sql: string,
        params?: unknown[],
      ) {
        expect(params?.[0]).toBe(projectId);
        const rows = sql.startsWith("SELECT DISTINCT item_id")
          ? [{ item_id: items[2]!.id }]
          : sql.includes("FROM library_still_assets a")
            ? references.map((ref) => ({
                role: ref.role,
                key: ref.key,
                ...ref.asset,
                provenance: ref.role === "original" ? provenance : null,
              }))
            : [];
        return { rows: rows as unknown as Row[] };
      },
    };
    const write = vi.fn(async (_path: string, _bytes: Uint8Array) => {});
    const get = vi.spyOn(store, "get");
    const result = await copyProjectPictures(db, store, snapshot, write);
    expect(result.stillStatus.get(items[2]!.id)).toBe("kept");
    expect(result.pictures).toEqual([
      expect.objectContaining({
        ownerKind: "still",
        ownerId: items[2]!.id,
        sourceId: uuid(10),
        itemId: items[2]!.id,
        sha256: originalRef.asset.sha256,
        provenance: JSON.stringify(provenance),
        byteCount: 3,
      }),
    ]);
    expect(write).toHaveBeenCalledExactlyOnceWith(
      `pictures/still-${items[2]!.id}-original.png`,
      original.bytes,
    );
    expect(get).toHaveBeenCalledExactlyOnceWith(
      originalRef.key,
      originalRef.asset.versionId,
    );
    get.mockResolvedValueOnce({
      ...originalRef.asset,
      key: originalRef.key,
      contentType: "image/png",
      bytes: Uint8Array.from([3, 2, 1]),
    });
    await expect(
      copyProjectPictures(db, store, snapshot, write),
    ).rejects.toThrow("could not be verified");
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("rejects unsafe parent paths, including symlink aliases and nonexistent protected descendants", async () => {
    const root = await mkdtemp(join(tmpdir(), "vera-export-parent-"));
    try {
      const home = join(root, "home");
      const objects = join(root, "objects");
      const destination = join(root, "backup");
      await mkdir(home);
      await mkdir(objects);
      await mkdir(destination);
      const alias = join(root, "alias");
      await symlink(home, alias);
      const settings = {
        pgUrl: "unused",
        home,
        objectRoot: objects,
        destination,
      };
      for (const path of [home, objects, destination, alias])
        await expect(exportParent(settings, path)).rejects.toThrow(
          "outside pilot data",
        );
      await expect(exportParent(settings, "relative")).rejects.toThrow(
        "absolute",
      );
      await expect(
        exportParent(settings, join(root, "missing")),
      ).rejects.toThrow();
      expect((await exportParent(settings, root)).parent).toBe(
        await realpath(root),
      );
      const future = { ...settings, destination: join(alias, "future") };
      expect((await exportParent(future, root)).protectedPaths).toContain(
        join(await realpath(home), "future"),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
