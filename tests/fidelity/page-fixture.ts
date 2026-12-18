/** RS-DF-23 isolated synthetic Page records. No live capture or SQL writes. */
import { readFileSync } from "node:fs";
import type { SharedProjectCatalog } from "@research-video/catalog";
import type { TranscriptObjectStore } from "@research-video/storage";
import {
  oneBoxFromLines,
  type PageEdit,
} from "@research-video/contracts/page-revision";

export const PAGE_FIXTURE_MODES = [
  "empty",
  "grouped",
  "failed",
  "review",
] as const;
export type PageFixtureMode = (typeof PAGE_FIXTURE_MODES)[number];
type Actor = { userId: string; externalSubject: string };

export const PAGE_FIXTURE_WIDTH = 1200;
export const PAGE_FIXTURE_HEIGHT = 1800;
export const PAGE_FIXTURE_GROUP = "00000000-0000-4000-8000-000000002661";
const commentGroup = "00000000-0000-4000-8000-000000002662";
const id = (n: number) => "00000000-0000-4000-8000-00000000266" + n;
const textRegion = (n: number, x: number, y: number, width: number) => {
  const lineBoxes = [{ x, y, width, height: 26 }];
  return {
    id: id(n),
    kind: "text" as const,
    shape: "lines" as const,
    box: oneBoxFromLines(lineBoxes, {
      width: PAGE_FIXTURE_WIDTH,
      height: PAGE_FIXTURE_HEIGHT,
    }),
    lineBoxes,
  };
};

/** Coordinates are native pixels of the independent synthetic PNG, not inferred OCR. */
export const PAGE_FIXTURE_EDITS: readonly PageEdit[] = [
  {
    kind: "add_group",
    groupId: PAGE_FIXTURE_GROUP,
    name: "Revenue figures",
    region: textRegion(3, 65, 838, 670),
  },
  {
    kind: "add_region",
    groupId: PAGE_FIXTURE_GROUP,
    region: textRegion(4, 65, 868, 580),
  },
  {
    kind: "add_region",
    groupId: PAGE_FIXTURE_GROUP,
    region: {
      id: id(5),
      kind: "box",
      shape: "box",
      box: { x: 65, y: 910, width: 715, height: 180 },
    },
  },
  {
    kind: "add_group",
    groupId: commentGroup,
    name: "Top comment",
    region: textRegion(6, 50, 1518, 710),
  },
];

export async function seedPageFixture(
  catalog: SharedProjectCatalog,
  store: TranscriptObjectStore,
  actor: Actor,
  projectId: string,
  sourceId: string,
  mode: PageFixtureMode,
) {
  const lib = catalog.library;
  const source = await lib.getSource(actor, projectId, sourceId);
  const bytes = readFileSync(new URL("./page-fixture.png", import.meta.url));
  const capture = await lib.retainPageCapture(
    actor,
    projectId,
    sourceId,
    source.version,
    {
      bytes,
      width: PAGE_FIXTURE_WIDTH,
      height: PAGE_FIXTURE_HEIGHT,
      intendedPageExtent: true,
    },
  );
  let page = await lib.createPage(actor, projectId, sourceId, {
    capture,
    expectedSourceVersion: source.version,
    idempotencyKey: "fidelity-page-create-" + sourceId,
  });
  if (mode !== "empty") {
    for (const [index, edit] of PAGE_FIXTURE_EDITS.entries()) {
      page = await lib.editPage(actor, projectId, page.id, {
        expected: page.head,
        edit,
        idempotencyKey: "fidelity-page-edit-" + sourceId + "-" + index,
      });
    }
  }
  if (mode === "failed") {
    // A genuine unavailable retained object, not a fabricated HTTP response.
    // Only this isolated temporary fixture's pinned version is removed.
    const key = `projects/${projectId}/page-captures/${capture.captureId}/${capture.rasterDigest.slice(7)}`;
    const object = await store.get(key);
    if (!object || !(await store.deleteVersion(key, object.versionId)))
      throw new Error("Could not prepare unavailable Page fixture");
  }
  return {
    projectId,
    sourceId,
    pageId: page.id,
    head: page.head,
    groupId: PAGE_FIXTURE_GROUP,
  };
}
