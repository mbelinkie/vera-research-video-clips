import { inviteAndAcceptFixtureMember } from "./project-membership.ts";
import { createHash, randomUUID } from "node:crypto";
import sharp from "sharp";
import { expect, vi } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import {
  PageCaptureRefSchema,
  PageLibraryItemSchema,
  type PageLibraryItem,
} from "@research-video/contracts/page-library";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "./migrated-cloud-database.ts";
import {
  authenticateDevBearer,
  createCloudApi,
} from "../../apps/cloud-api/src/app.ts";

const digest = (bytes: Buffer) =>
  "sha256:" + createHash("sha256").update(bytes).digest("hex");
const actor = () => ({
  userId: randomUUID(),
  externalSubject: "fixture:page-routes:" + randomUUID(),
});

export function picture(blue = 55) {
  return sharp({
    create: {
      width: 20,
      height: 40,
      channels: 4,
      background: { r: 90, g: 120, b: blue, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
}

export async function pageRouteFixture() {
  const db = await createMigratedCloudTestDatabase();
  const store = new MemoryTranscriptObjectStore();
  const puts = vi.spyOn(store, "put");
  let now = new Date("2026-11-20T14:05:00.000Z");
  const catalog = new SharedProjectCatalog(db, store, () => now);
  const app = createCloudApi({ catalog, authenticate: authenticateDevBearer });
  const close = async () => {
    try {
      await app.close();
    } finally {
      await db.close();
    }
  };
  try {
    const owner = actor(),
      foreign = actor(),
      viewer = actor(),
      outsider = actor(),
      writer = actor();
    for (const [a, name] of [
      [owner, "Owner"],
      [foreign, "Foreign"],
      [viewer, "Viewer"],
      [outsider, "Outsider"],
      [writer, "Writer"],
    ] as const)
      await catalog.registerUser(a, name);
    const a = await catalog.createProject(owner, {
      name: "Page project A",
      kind: "shared",
    });
    const b = await catalog.createProject(foreign, {
      name: "Page project B",
      kind: "shared",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      a.id,
      viewer.userId,
      "viewer",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      a.id,
      writer.userId,
      "researcher",
    );
    const request = (
      projectId: string,
      method: "GET" | "POST",
      path: string,
      payload?: object,
      who: ReturnType<typeof actor> | null = owner,
    ) =>
      app.inject({
        method,
        url: "/api/projects/" + projectId + path,
        headers: who
          ? { authorization: `Bearer ${who.userId}|${who.externalSubject}` }
          : {},
        ...(payload === undefined ? {} : { payload }),
      });
    const ok = async (
      projectId: string,
      method: "GET" | "POST",
      path: string,
      payload?: object,
      status = 200,
      who = owner,
    ) => {
      const response = await request(projectId, method, path, payload, who);
      expect(response.statusCode, response.body).toBe(status);
      expect(response.headers["cache-control"]).toBe("private, no-store");
      return response.json();
    };
    const source = async (projectId: string, who = owner) => {
      const response = await request(
        projectId,
        "POST",
        "/sources",
        {
          kind: "web_page",
          bibliography: {
            url: {
              value: "https://example.org/" + randomUUID(),
              state: "confirmed",
            },
          },
        },
        who,
      );
      expect(response.statusCode, response.body).toBe(201);
      const s = response.json() as { id: string; version: number };
      return { ...s, path: "/sources/" + s.id };
    };
    const upload = (version: number, png: Buffer) => ({
      expectedSourceVersion: version,
      extent: "confirmed_page_picture",
      pngBase64: png.toString("base64"),
    });
    const capture = async (
      projectId: string,
      s: Awaited<ReturnType<typeof source>>,
      png: Buffer,
      who = owner,
    ) => {
      const ref = PageCaptureRefSchema.parse(
        await ok(
          projectId,
          "POST",
          s.path + "/page-captures",
          upload(s.version, png),
          201,
          who,
        ),
      );
      expect(ref).toEqual({
        captureId: expect.any(String),
        rasterDigest: digest(png),
        width: 20,
        height: 40,
      });
      return ref;
    };
    const create = async (
      projectId: string,
      s: Awaited<ReturnType<typeof source>>,
      png: Buffer,
      who = owner,
    ) => {
      const ref = await capture(projectId, s, png, who);
      const command = {
        expectedSourceVersion: s.version,
        capture: ref,
        idempotencyKey: randomUUID(),
      };
      const page = PageLibraryItemSchema.parse(
        await ok(projectId, "POST", s.path + "/page", command, 201, who),
      );
      expect(page).toMatchObject({
        projectId,
        sourceId: s.id,
        head: { revision: 1 },
        revision: { capture: ref, groups: [] },
      });
      return { page, command, path: "/pages/" + page.id };
    };
    const snapshot = async () => {
      const rows = [];
      for (const table of [
        "library_sources",
        "library_items",
        "library_page_captures",
        "library_page_heads",
        "library_page_revisions",
        "library_page_receipts",
        "library_page_reviews",
        "library_page_pending_captures",
      ])
        rows.push(
          (
            await db.query(
              `SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`,
            )
          ).rows,
        );
      return { rows, keys: await store.list(""), puts: puts.mock.calls.length };
    };
    const capturedAt = async (
      projectId: string,
      sourceId: string,
      captureId: string,
    ) => {
      const result = await db.query<{ confirmed_at: Date | string }>(
        "SELECT confirmed_at FROM library_page_captures WHERE project_id=$1 AND source_id=$2 AND capture_id=$3",
        [projectId, sourceId, captureId],
      );
      expect(result.rows).toHaveLength(1);
      return new Date(result.rows[0]!.confirmed_at).toISOString();
    };
    return {
      capturedAt,
      setNow: (value: string) => {
        now = new Date(value);
      },
      a: a.id,
      b: b.id,
      owner,
      foreign,
      viewer,
      outsider,
      writer,
      request,
      ok,
      source,
      upload,
      capture,
      create,
      snapshot,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

type RouteFixture = Awaited<ReturnType<typeof pageRouteFixture>>;
type FixtureSource = Awaited<ReturnType<RouteFixture["source"]>>;
type CreatedPage = Awaited<ReturnType<RouteFixture["create"]>>;

// Stage a saved region and a distinct retained capture, without preparing
// or consuming a review. The caller owns the replacement lifecycle.
export async function stageReplacementReadFixture(
  f: RouteFixture,
  source: FixtureSource,
  created: CreatedPage,
  nextPng: Buffer,
) {
  const { page, path } = created;
  const groupId = randomUUID();
  const regionId = randomUUID();
  const oldBox = { x: 2, y: 3, width: 8, height: 9 };
  const newBox = { x: 3, y: 5, width: 8, height: 9 };
  const region = {
    id: regionId,
    kind: "box" as const,
    shape: "box" as const,
    box: oldBox,
  };
  const oldGroups = [
    { id: groupId, name: "Synthetic group", regions: [region] },
  ];
  const edit = {
    expected: page.head,
    idempotencyKey: randomUUID(),
    edit: {
      kind: "add_group" as const,
      groupId,
      name: "Synthetic group",
      region,
    },
  };
  const edited = PageLibraryItemSchema.parse(
    await f.ok(f.a, "POST", path + "/edits", edit),
  );
  expect(edited.head.revision).toBe(page.head.revision + 1);
  expect(edited.head.revisionHash).not.toBe(page.head.revisionHash);
  expect(edited.revision.capture).toEqual(page.revision.capture);
  expect(edited.revision.groups).toEqual(oldGroups);
  const next = await f.capture(f.a, source, nextPng);
  expect(next.captureId).not.toBe(edited.revision.capture.captureId);
  expect(next.rasterDigest).not.toBe(edited.revision.capture.rasterDigest);
  expect([next.width, next.height]).toEqual([
    edited.revision.capture.width,
    edited.revision.capture.height,
  ]);
  const prep = {
    expectedSourceVersion: source.version,
    expected: edited.head,
    capture: next,
  };
  const newGroups = [
    {
      id: groupId,
      name: "Synthetic group",
      regions: [{ ...region, box: newBox }],
    },
  ];
  return {
    edited,
    edit,
    next,
    prep,
    regionId,
    groupId,
    oldBox,
    newBox,
    oldGroups,
    newGroups,
  };
}

export async function assertPageRaster(
  f: RouteFixture,
  path: string,
  receipt: PageLibraryItem,
  bytes: Buffer,
) {
  const { revision, revisionHash } = receipt.head;
  const response = await f.request(
    f.a,
    "GET",
    path +
      "/revisions/" +
      revision +
      "/raster?revisionHash=" +
      encodeURIComponent(revisionHash),
    undefined,
    f.viewer,
  );
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers["content-type"]).toBe("image/png");
  expect(response.headers["cache-control"]).toBe("private, no-store");
  expect(response.headers["x-content-type-options"]).toBe("nosniff");
  expect(response.rawPayload, "Pinned Page raster bytes").toEqual(bytes);
}

export async function assertSavedPageReaders(
  f: RouteFixture,
  source: FixtureSource,
  path: string,
  pinned: PageLibraryItem,
  pinnedPng: Buffer,
  latest: PageLibraryItem,
  latestPng: Buffer,
) {
  const read = (p: string) => f.ok(f.a, "GET", p, undefined, 200, f.viewer);
  const pinnedPath = path + "/revisions/" + pinned.head.revision;
  const pinnedResponse = await f.request(
    f.a,
    "GET",
    pinnedPath +
      "?revisionHash=" +
      encodeURIComponent(pinned.head.revisionHash),
    undefined,
    f.viewer,
  );
  expect(
    pinnedResponse.statusCode,
    "Pinned Page JSON: " + pinnedResponse.body,
  ).toBe(200);
  expect(pinnedResponse.headers["cache-control"]).toBe("private, no-store");
  expect(pinnedResponse.json(), "Pinned Page JSON").toEqual(pinned.revision);
  expect(await read(pinnedPath)).toEqual(pinned.revision);
  expect(await read(source.path + "/page")).toEqual(latest);
  expect(await read(path)).toEqual(latest);
  expect(await read("/pages?sourceId=" + source.id)).toEqual([latest]);
  await assertPageRaster(f, path, pinned, pinnedPng);
  if (pinned.head.revision !== latest.head.revision) {
    expect(
      await read(
        path +
          "/revisions/" +
          latest.head.revision +
          "?revisionHash=" +
          encodeURIComponent(latest.head.revisionHash),
      ),
    ).toEqual(latest.revision);
    await assertPageRaster(f, path, latest, latestPng);
  }
}
