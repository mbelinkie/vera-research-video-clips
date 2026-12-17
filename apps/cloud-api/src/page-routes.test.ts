import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { createHash, randomUUID } from "node:crypto";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import {
  PageCaptureRefSchema,
  PageLibraryItemSchema,
} from "@research-video/contracts/page-library";
import { refreshConfirmationDigest } from "@research-video/contracts/page-revision";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { authenticateDevBearer, createCloudApi } from "./app.ts";

const digest = (bytes: Buffer) =>
  "sha256:" + createHash("sha256").update(bytes).digest("hex");
const wrongHash = "sha256:" + "0".repeat(64);
const actor = () => ({
  userId: randomUUID(),
  externalSubject: "fixture:page-routes:" + randomUUID(),
});

function picture(blue = 55) {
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

async function fixture() {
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
      who = owner,
    ) =>
      app.inject({
        method,
        url: "/api/projects/" + projectId + path,
        headers: {
          authorization: `Bearer ${who.userId}|${who.externalSubject}`,
        },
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
    return {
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

it("round trips every Page route, scoped pagination, immutable revisions and reviewed refresh", async () => {
  const f = await fixture();
  try {
    const png = await picture();
    const nextPng = await picture(77);
    const s = await f.source(f.a);
    const s2 = await f.source(f.a);
    const sb = await f.source(f.b, f.foreign);
    expect(await f.ok(f.a, "GET", s.path + "/page")).toBeNull();
    expect(
      await f.ok(f.a, "GET", s.path + "/page?includeCaptureMetadata=1"),
    ).toBeNull();
    const { page, command, path } = await f.create(f.a, s, png);
    const metadataPath = s.path + "/page?includeCaptureMetadata=1";
    const originalMetadata = {
      captureId: page.revision.capture.captureId,
      confirmedAt: "2026-11-20T14:05:00.000Z",
    };
    f.setNow("2026-11-21T18:30:00.000Z");
    const second = await f.create(f.a, s2, png);
    await f.create(f.b, sb, nextPng, f.foreign);
    const read = (path: string) =>
      f.ok(f.a, "GET", path, undefined, 200, f.viewer);
    expect(await f.ok(f.a, "POST", s.path + "/page", command, 201)).toEqual(
      page,
    );
    expect(await read(s.path + "/page")).toEqual(page);
    const beforeMetadataRead = await f.snapshot();
    expect(await read(metadataPath)).toEqual({
      ...page,
      captureMetadata: originalMetadata,
    });
    expect(await f.snapshot()).toEqual(beforeMetadataRead);
    expect(await read(s2.path + "/page?includeCaptureMetadata=1")).toEqual({
      ...second.page,
      captureMetadata: {
        captureId: second.page.revision.capture.captureId,
        confirmedAt: "2026-11-21T18:30:00.000Z",
      },
    });
    expect(await read(path)).toEqual(page);
    const list = await read("/pages");
    expect(list).toHaveLength(2);
    expect(list).toEqual(expect.arrayContaining([page, second.page]));
    expect(await read("/pages?limit=1")).toEqual(list.slice(0, 1));
    expect(await read("/pages?limit=1&offset=1")).toEqual(list.slice(1, 2));
    expect(await read("/pages?offset=2")).toEqual([]);
    expect(await read("/pages?sourceId=" + s.id)).toEqual([page]);
    const revisionPath = path + "/revisions/1";
    expect(
      await read(revisionPath + "?revisionHash=" + page.head.revisionHash),
    ).toEqual(page.revision);
    const raster = async (revision: number, hash: string, bytes: Buffer) => {
      const response = await f.request(
        f.a,
        "GET",
        path + "/revisions/" + revision + "/raster?revisionHash=" + hash,
        undefined,
        f.viewer,
      );
      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers["content-type"]).toBe("image/png");
      expect(response.headers["cache-control"]).toBe("private, no-store");
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.rawPayload).toEqual(bytes);
    };
    await raster(1, page.head.revisionHash, png);
    const regionId = randomUUID(),
      groupId = randomUUID();
    const edit = {
      expected: page.head,
      idempotencyKey: randomUUID(),
      edit: {
        kind: "add_group",
        groupId,
        name: "Synthetic group",
        region: {
          id: regionId,
          kind: "box",
          shape: "box",
          box: { x: 2, y: 3, width: 8, height: 9 },
        },
      },
    };
    const edited = PageLibraryItemSchema.parse(
      await f.ok(f.a, "POST", path + "/edits", edit),
    );
    expect(edited.head.revision).toBe(2);
    expect(edited.head.revisionHash).not.toBe(page.head.revisionHash);
    expect(edited.revision.groups).toEqual([
      { id: groupId, name: "Synthetic group", regions: [edit.edit.region] },
    ]);
    expect(await f.ok(f.a, "POST", path + "/edits", edit)).toEqual(edited);
    expect(await read(revisionPath)).toEqual(page.revision);
    expect(await read(metadataPath)).toEqual({
      ...edited,
      captureMetadata: originalMetadata,
    });
    expect(await read(s.path + "/page")).toEqual(edited);
    f.setNow("2026-11-23T09:12:00.000Z");
    const next = await f.capture(f.a, s, nextPng);
    f.setNow("2026-11-24T10:45:00.000Z");
    expect(await read(metadataPath)).toEqual({
      ...edited,
      captureMetadata: originalMetadata,
    });
    const prep = {
      expectedSourceVersion: s.version,
      expected: edited.head,
      capture: next,
    };
    const cancelled = await f.ok(f.a, "POST", path + "/refresh/reviews", prep);
    expect(
      await f.ok(f.a, "POST", path + "/refresh", {
        action: "cancel",
        reviewId: cancelled.reviewId,
      }),
    ).toEqual({ cancelled: true });
    expect(await read(path)).toEqual(edited);
    const review = await f.ok(f.a, "POST", path + "/refresh/reviews", prep);
    expect(review.review).toMatchObject({
      baseHead: edited.head,
      capture: next,
      regions: [{ regionId, outcome: "missing" }],
    });
    const box = { x: 3, y: 5, width: 8, height: 9 };
    const decisions = [{ regionId, decision: "redraw" as const, box }];
    const save = {
      action: "save",
      ...prep,
      reviewId: review.reviewId,
      decisions,
      confirmationDigest: refreshConfirmationDigest(review.review, decisions),
      idempotencyKey: randomUUID(),
    };
    const refreshed = PageLibraryItemSchema.parse(
      await f.ok(f.a, "POST", path + "/refresh", save),
    );
    expect(refreshed.head.revision).toBe(3);
    expect(refreshed.revision.capture).toEqual(next);
    expect(refreshed.revision.groups[0]?.regions[0]).toMatchObject({
      id: regionId,
      box,
    });
    expect(await f.ok(f.a, "POST", path + "/refresh", save)).toEqual(refreshed);
    expect(await read(s.path + "/page")).toEqual(refreshed);
    expect(await read(metadataPath)).toEqual({
      ...refreshed,
      captureMetadata: {
        captureId: next.captureId,
        confirmedAt: "2026-11-23T09:12:00.000Z",
      },
    });
    expect(await read(path)).toEqual(refreshed);
    expect(await read(path + "/revisions/2")).toEqual(edited.revision);
    await raster(1, page.head.revisionHash, png);
    await raster(2, edited.head.revisionHash, png);
    await raster(3, refreshed.head.revisionHash, nextPng);
  } finally {
    await f.close();
  }
}, 120_000);

it("rejects invalid and cross-project Page requests without publishing or consuming state", async () => {
  const f = await fixture();
  try {
    const png = await picture(),
      nextPng = await picture(88);
    const s = await f.source(f.a),
      empty = await f.source(f.a),
      sb = await f.source(f.b, f.foreign);
    const local = await f.create(f.a, s, png);
    const foreign = await f.create(f.b, sb, png, f.foreign);
    const next = await f.capture(f.a, s, nextPng);
    const foreignNext = await f.capture(f.b, sb, nextPng, f.foreign);
    const prep = {
      expectedSourceVersion: s.version,
      expected: local.page.head,
      capture: next,
    };
    const foreignPrep = {
      expectedSourceVersion: sb.version,
      expected: foreign.page.head,
      capture: foreignNext,
    };
    const review = await f.ok(
      f.a,
      "POST",
      local.path + "/refresh/reviews",
      prep,
    );
    const foreignReview = await f.ok(
      f.b,
      "POST",
      foreign.path + "/refresh/reviews",
      foreignPrep,
      200,
      f.foreign,
    );
    const cancel = { action: "cancel", reviewId: review.reviewId };
    const foreignCancel = {
      action: "cancel",
      reviewId: foreignReview.reviewId,
    };
    const save = {
      action: "save",
      ...prep,
      reviewId: review.reviewId,
      decisions: [],
      confirmationDigest: refreshConfirmationDigest(review.review, []),
      idempotencyKey: randomUUID(),
    };
    const foreignSave = {
      action: "save",
      ...foreignPrep,
      reviewId: foreignReview.reviewId,
      decisions: [],
      confirmationDigest: refreshConfirmationDigest(foreignReview.review, []),
      idempotencyKey: randomUUID(),
    };
    const edit = {
      expected: local.page.head,
      idempotencyKey: randomUUID(),
      edit: { kind: "add_group", groupId: randomUUID(), name: "Denied group" },
    };
    const upload = f.upload(s.version, png);
    const create = { ...local.command, idempotencyKey: randomUUID() };
    const baseline = await f.snapshot();
    const deny = async (
      status: 400 | 403 | 404 | 409,
      method: "GET" | "POST",
      path: string,
      body?: object,
      who = f.owner,
    ) => {
      const response = await f.request(f.a, method, path, body, who);
      expect(
        response.statusCode,
        method + " " + path + ": " + response.body,
      ).toBe(status);
      expect(response.json().error).toMatchObject({
        retryable: false,
        ...(status === 403
          ? {}
          : {
              code: {
                400: "invalid_request",
                404: "not_found",
                409: "conflict",
              }[status],
            }),
      });
    };
    const unknownSource = randomUUID();
    for (const id of [unknownSource, sb.id, empty.id]) {
      expect(await f.ok(f.a, "GET", "/sources/" + id + "/page")).toBeNull();
      expect(await f.ok(f.a, "GET", "/pages?sourceId=" + id)).toEqual([]);
      expect(
        await f.ok(
          f.a,
          "GET",
          "/sources/" + id + "/page?includeCaptureMetadata=1",
        ),
      ).toBeNull();
    }
    for (const who of [f.outsider, f.foreign]) {
      await deny(
        403,
        "GET",
        s.path + "/page?includeCaptureMetadata=1",
        undefined,
        who,
      );
    }
    await deny(400, "GET", s.path + "/page?includeCaptureMetadata=0");
    await deny(
      400,
      "GET",
      s.path + "/page?includeCaptureMetadata=1&includeCaptureMetadata=1",
    );
    for (const id of [unknownSource, sb.id]) {
      await deny(404, "POST", "/sources/" + id + "/page-captures", upload);
      await deny(404, "POST", "/sources/" + id + "/page", {
        ...foreign.command,
        idempotencyKey: randomUUID(),
      });
    }
    // A real capture from B must not be usable even with a valid empty source in A.
    await deny(404, "POST", empty.path + "/page", {
      ...foreign.command,
      expectedSourceVersion: empty.version,
      idempotencyKey: randomUUID(),
    });
    for (const path of ["/pages/" + randomUUID(), foreign.path]) {
      await deny(404, "GET", path);
      await deny(404, "GET", path + "/revisions/1");
      await deny(404, "GET", path + "/revisions/1/raster");
      await deny(404, "POST", path + "/edits", {
        ...edit,
        expected: foreign.page.head,
      });
      await deny(404, "POST", path + "/refresh/reviews", foreignPrep);
      await deny(404, "POST", path + "/refresh", foreignCancel);
      await deny(404, "POST", path + "/refresh", foreignSave);
    }
    await deny(404, "POST", local.path + "/refresh/reviews", {
      ...prep,
      capture: foreignNext,
    });
    await deny(404, "POST", local.path + "/refresh", foreignCancel);
    await deny(404, "POST", local.path + "/refresh", cancel, f.writer);
    await deny(404, "POST", local.path + "/refresh", save, f.writer);
    for (const suffix of ["/revisions/1", "/revisions/1/raster"]) {
      await deny(
        404,
        "GET",
        local.path + suffix + "?revisionHash=" + wrongHash,
      );
      await deny(400, "GET", local.path + suffix + "?revisionHash=bad");
      await deny(400, "GET", local.path + suffix + "?extra=true");
    }
    for (const revision of ["0", "-1", "1.5", "9007199254740992", "bad"]) {
      await deny(400, "GET", local.path + "/revisions/" + revision);
      await deny(400, "GET", local.path + "/revisions/" + revision + "/raster");
    }
    await deny(404, "GET", local.path + "/revisions/2");
    await deny(404, "GET", local.path + "/revisions/2/raster");
    await deny(400, "GET", "/pages/not-a-uuid");
    for (const query of [
      "limit=0",
      "limit=101",
      "offset=-1",
      "offset=1.5",
      "sourceId=bad",
      "extra=true",
    ])
      await deny(400, "GET", "/pages?" + query);
    for (const path of [
      s.path + "/page",
      "/pages",
      local.path,
      local.path + "/revisions/1",
      local.path + "/revisions/1/raster",
    ])
      await deny(403, "GET", path, undefined, f.outsider);
    const commands = [
      [s.path + "/page-captures", upload],
      [s.path + "/page", create],
      [local.path + "/edits", edit],
      [local.path + "/refresh/reviews", prep],
      [local.path + "/refresh", cancel],
      [local.path + "/refresh", save],
    ] as const;
    for (const [path, body] of commands) {
      await deny(403, "POST", path, body, f.viewer);
      await deny(403, "POST", path, body, f.outsider);
      await deny(400, "POST", path, { ...body, extra: true });
    }
    for (const pngBase64 of [
      "AB==",
      Buffer.from("not an image").toString("base64"),
      (await sharp(png).jpeg().toBuffer()).toString("base64"),
    ])
      await deny(400, "POST", s.path + "/page-captures", {
        ...upload,
        pngBase64,
      });
    await deny(400, "POST", s.path + "/page-captures", {
      ...upload,
      extent: "viewport",
    });
    await deny(400, "POST", s.path + "/page-captures", {
      ...upload,
      expectedSourceVersion: 0,
    });
    await deny(409, "POST", s.path + "/page-captures", {
      ...upload,
      expectedSourceVersion: s.version + 1,
    });
    await deny(409, "POST", s.path + "/page", create);
    await deny(409, "POST", local.path + "/edits", {
      ...edit,
      expected: { ...local.page.head, revisionHash: wrongHash },
    });
    await deny(409, "POST", local.path + "/refresh", {
      ...save,
      confirmationDigest: wrongHash,
    });
    expect(await f.snapshot()).toEqual(baseline);
    expect(await f.ok(f.a, "GET", "/pages")).toEqual([local.page]);
    expect(await f.ok(f.b, "GET", "/pages", undefined, 200, f.foreign)).toEqual(
      [foreign.page],
    );
    // Both genuine reviews remain available to their original owners.
    expect(
      await f.ok(
        f.b,
        "POST",
        foreign.path + "/refresh",
        foreignCancel,
        200,
        f.foreign,
      ),
    ).toEqual({ cancelled: true });
    expect(await f.ok(f.a, "POST", local.path + "/refresh", cancel)).toEqual({
      cancelled: true,
    });
  } finally {
    await f.close();
  }
}, 120_000);
