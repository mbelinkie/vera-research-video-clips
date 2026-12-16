import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../fixtures/migrated-cloud-database.ts";
import {
  PAGE_FIXTURE_GROUP,
  PAGE_FIXTURE_WIDTH,
  PAGE_FIXTURE_HEIGHT,
  seedPageFixture,
} from "../fidelity/page-fixture.ts";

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
