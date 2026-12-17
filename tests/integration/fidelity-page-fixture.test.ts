import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import {
  applyPageEdit,
  createPage,
  pageHead,
} from "@research-video/contracts/page-revision";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../fixtures/migrated-cloud-database.ts";
import {
  PAGE_FIXTURE_EDITS,
  PAGE_FIXTURE_GROUP,
  PAGE_FIXTURE_WIDTH,
  PAGE_FIXTURE_HEIGHT,
  seedPageFixture,
} from "../fidelity/page-fixture.ts";

const expectedGroups = [
  {
    id: "00000000-0000-4000-8000-000000002661",
    name: "Revenue figures",
    regions: [
      {
        id: "00000000-0000-4000-8000-000000002663",
        kind: "text",
        shape: "lines",
        box: { x: 55, y: 828, width: 690, height: 46 },
        lineBoxes: [{ x: 65, y: 838, width: 670, height: 26 }],
      },
      {
        id: "00000000-0000-4000-8000-000000002664",
        kind: "text",
        shape: "lines",
        box: { x: 55, y: 858, width: 600, height: 46 },
        lineBoxes: [{ x: 65, y: 868, width: 580, height: 26 }],
      },
      {
        id: "00000000-0000-4000-8000-000000002665",
        kind: "box",
        shape: "box",
        box: { x: 65, y: 910, width: 715, height: 180 },
      },
    ],
  },
  {
    id: "00000000-0000-4000-8000-000000002662",
    name: "Top comment",
    regions: [
      {
        id: "00000000-0000-4000-8000-000000002666",
        kind: "text",
        shape: "lines",
        box: { x: 40, y: 1508, width: 730, height: 46 },
        lineBoxes: [{ x: 50, y: 1518, width: 710, height: 26 }],
      },
    ],
  },
];

it("pins the native region geometry and identity through the Page edit contract", () => {
  const savedAt = "2026-08-12T12:00:00.000Z";
  let history = createPage({
    pageId: randomUUID(),
    sourceId: randomUUID(),
    capture: {
      captureId: randomUUID(),
      rasterDigest: "sha256:" + "a".repeat(64),
      width: 1200,
      height: 1800,
    },
    savedAt,
  });
  for (const edit of PAGE_FIXTURE_EDITS) {
    const result = applyPageEdit(history, pageHead(history), edit, savedAt);
    if (!result.ok) throw new Error(result.reason);
    history = result.history;
  }
  expect(history.revisions.at(-1)?.groups).toEqual(expectedGroups);
});

it("pins the full r5 picture-example caption and sidebar copy in order", () => {
  const svg = readFileSync(
    new URL("../fidelity/page-fixture.svg", import.meta.url),
    "utf8",
  );
  const expected = [
    [
      "article-caption",
      "Fairmount Street in July 2019, before the planting. Photo: Dana Ruiz for Heat Island Weekly.",
    ],
    ["most-read-1", "1 · Cooling centers stay open late through September"],
    ["most-read-2", "2 · What a reflective roof costs, block by block"],
    ["most-read-3", "3 · The bus shelters that finally got shade"],
    ["most-read-4", "4 · Council delays the street-tree budget again"],
  ] as const;
  let previous = -1;
  for (const [id, copy] of expected) {
    const nodes = [
      ...svg.matchAll(
        new RegExp('<text\\s+id="' + id + '"[^>]*>([\\s\\S]*?)</text>', "gu"),
      ),
    ];
    expect(nodes).toHaveLength(1);
    const node = nodes[0]!;
    expect(node.index!).toBeGreaterThan(previous);
    previous = node.index!;
    expect(
      node[1]!
        .replace(/<[^>]+>/gu, " ")
        .replace(/\s+/gu, " ")
        .trim(),
    ).toBe(copy);
  }
});

it("pins the committed native raster dimensions and bytes independently", () => {
  const png = readFileSync(
    new URL("../fidelity/page-fixture.png", import.meta.url),
  );
  expect(png.readUInt32BE(16)).toBe(1200);
  expect(png.readUInt32BE(20)).toBe(1800);
  expect(createHash("sha256").update(png).digest("hex")).toBe(
    "e41b010eebc206736adc0726493f1f792415134c0e0a205fc0563e84790b1073",
  );
});

it("retains genuine native Page captures, groups and history and refuses a missing pinned raster", async () => {
  const db = await createMigratedCloudTestDatabase();
  try {
    const store = new MemoryTranscriptObjectStore();
    const catalog = new SharedProjectCatalog(db, store);
    const lib = catalog.library;
    const actor = { userId: randomUUID(), externalSubject: "fixture:rs-df-23" };
    await catalog.registerUser(actor, "Page fixture", "page_fixture");
    const project = await catalog.createProject(actor, {
      name: "Isolated Pages",
      kind: "shared",
    });
    const bytes = readFileSync(
      new URL("../fidelity/page-fixture.png", import.meta.url),
    );
    expect(bytes.readUInt32BE(16)).toBe(PAGE_FIXTURE_WIDTH);
    expect(bytes.readUInt32BE(20)).toBe(PAGE_FIXTURE_HEIGHT);
    const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
    for (const mode of ["empty", "grouped", "failed"] as const) {
      const source = await lib.createSource(actor, project.id, {
        kind: "web_page",
        bibliography: {
          url: { value: "https://example.test/" + mode, state: "confirmed" },
        },
        details: {},
      });
      const fixture = await seedPageFixture(
        catalog,
        store,
        actor,
        project.id,
        source.id,
        mode,
      );
      const [page] = await lib.listPages(actor, project.id, {
        sourceId: source.id,
      });
      expect(page?.head).toEqual(fixture.head);
      expect(page?.revision.capture).toMatchObject({
        width: PAGE_FIXTURE_WIDTH,
        height: PAGE_FIXTURE_HEIGHT,
        rasterDigest: digest,
      });
      expect(
        page?.revision.groups.map((group) => [
          group.name,
          group.regions.length,
        ]),
      ).toEqual(
        mode === "empty"
          ? []
          : [
              ["Revenue figures", 3],
              ["Top comment", 1],
            ],
      );
      expect(page?.id).toBe(fixture.pageId);
      expect(page?.projectId).toBe(project.id);
      expect(page?.sourceId).toBe(source.id);
      expect(page?.revision.sourceId).toBe(source.id);
      expect(page?.revision.groups).toEqual(
        mode === "empty" ? [] : expectedGroups,
      );
      const read = lib.getPageRaster(
        actor,
        project.id,
        fixture.pageId,
        fixture.head.revision,
        fixture.head.revisionHash,
      );
      if (mode === "failed") {
        await expect(read).rejects.toThrow("Pinned Page raster unavailable");
      } else {
        expect(Buffer.from((await read).bytes)).toEqual(bytes);
      }
      if (mode === "grouped") {
        const latest = await lib.editPage(actor, project.id, fixture.pageId, {
          expected: fixture.head,
          edit: {
            kind: "rename_group",
            groupId: PAGE_FIXTURE_GROUP,
            name: "Updated revenue figures",
          },
          idempotencyKey: "newer",
        });
        expect(latest.head.revision).toBe(fixture.head.revision + 1);
        expect(latest.head.revisionHash).not.toBe(fixture.head.revisionHash);
        expect(latest.revision.groups[0]?.name).toBe("Updated revenue figures");
        const old = await lib.getPageRevision(
          actor,
          project.id,
          fixture.pageId,
          fixture.head.revision,
          fixture.head.revisionHash,
        );
        expect(old.groups[0]?.name).toBe("Revenue figures");
        expect(
          Buffer.from(
            (
              await lib.getPageRaster(
                actor,
                project.id,
                fixture.pageId,
                fixture.head.revision,
                fixture.head.revisionHash,
              )
            ).bytes,
          ),
        ).toEqual(bytes);
      }
    }
  } finally {
    await db.close();
  }
});
