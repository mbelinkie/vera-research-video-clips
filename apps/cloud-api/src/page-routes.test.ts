import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { expect, it } from "vitest";
import { PageLibraryItemSchema } from "@research-video/contracts/page-library";
import { refreshConfirmationDigest } from "@research-video/contracts/page-revision";
import {
  assertPageRaster,
  assertSavedPageReaders,
  pageRouteFixture,
  picture,
  stageReplacementReadFixture,
} from "../../../tests/fixtures/page-routes.ts";

const wrongHash = "sha256:" + "0".repeat(64);

it("round trips every Page route, scoped pagination, immutable revisions and reviewed refresh", async () => {
  const f = await pageRouteFixture();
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
    const created = await f.create(f.a, s, png);
    const { page, command, path } = created;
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
    await assertPageRaster(f, path, page, png);
    expect(png.equals(nextPng)).toBe(false);
    // The edit keeps the first capture; the replacement capture is taken now.
    f.setNow("2026-11-23T09:12:00.000Z");
    const {
      edited,
      edit,
      next,
      prep,
      regionId,
      newBox: box,
      oldGroups,
      newGroups,
    } = await stageReplacementReadFixture(f, s, created, nextPng);
    expect(edited.head.revision).toBe(2);
    expect(edited.revision.groups).toEqual(oldGroups);
    expect(newGroups).not.toEqual(oldGroups);
    expect(await f.ok(f.a, "POST", path + "/edits", edit)).toEqual(edited);
    expect(await read(revisionPath)).toEqual(page.revision);
    expect(await read(s.path + "/page")).toEqual(edited);
    f.setNow("2026-11-24T10:45:00.000Z");
    expect(await read(metadataPath)).toEqual({
      ...edited,
      captureMetadata: originalMetadata,
    });
    const pinned = structuredClone(edited);
    // Retention alone must not publish a new saved revision.
    await assertSavedPageReaders(f, s, path, pinned, png, pinned, png);
    const pendingPath = path + "/pending-capture";
    const replacement = await f.capture(f.a, s, await picture(99), f.writer);
    const baseline = await f.snapshot();
    const pendingItem = async (capture: typeof next) => ({
      ...edited,
      pendingCapture: {
        capture,
        capturedAt: await f.capturedAt(f.a, s.id, capture.captureId),
        baseHead: edited.head,
        sourceVersion: s.version,
      },
    });
    const firstPending = await pendingItem(next);
    expect(await f.ok(f.a, "POST", pendingPath, prep)).toEqual(firstPending);
    expect(await read(path)).toEqual(firstPending);
    expect(await read(s.path + "/page")).toEqual(firstPending);
    expect(await read("/pages?sourceId=" + s.id)).toEqual([firstPending]);
    expect(await read(path + "/revisions/2")).toEqual(edited.revision);
    expect(await f.ok(f.a, "POST", path + "/edits", edit)).toEqual(edited);
    await assertPageRaster(f, path, edited, png);
    const replaced = await pendingItem(replacement);
    expect(
      await f.ok(
        f.a,
        "POST",
        pendingPath,
        { ...prep, capture: replacement },
        200,
        f.writer,
      ),
    ).toEqual(replaced);
    expect(await read(path)).toEqual(replaced);
    const during = await f.snapshot();
    expect(during.rows.at(-1)).toHaveLength(1);
    expect({ ...during, rows: during.rows.slice(0, -1) }).toEqual({
      ...baseline,
      rows: baseline.rows.slice(0, -1),
    });
    const keep = { expected: edited.head, captureId: replacement.captureId };
    const stale = await f.request(f.a, "POST", pendingPath + "/discard", {
      ...keep,
      captureId: next.captureId,
    });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(await read(path)).toEqual(replaced);
    expect(
      await f.ok(f.a, "POST", pendingPath + "/discard", keep, 200, f.writer),
    ).toEqual(edited);
    expect(await f.ok(f.a, "POST", pendingPath + "/discard", keep)).toEqual(
      edited,
    );
    expect(await f.snapshot()).toEqual(baseline);
    expect(await read(path)).toEqual(edited);
    expect(await read(s.path + "/page")).toEqual(edited);
    expect(await read("/pages?sourceId=" + s.id)).toEqual([edited]);
    expect(await read(path + "/revisions/2")).toEqual(edited.revision);
    await assertPageRaster(f, path, edited, png);
    // Legacy actor-bound review cancellation must not discard a pending capture.
    expect(await f.ok(f.a, "POST", pendingPath, prep)).toEqual(firstPending);

    const cancelled = await f.ok(f.a, "POST", path + "/refresh/reviews", prep);
    expect(
      await f.ok(f.a, "POST", path + "/refresh", {
        action: "cancel",
        reviewId: cancelled.reviewId,
      }),
    ).toEqual({ cancelled: true });
    expect(await read(path)).toEqual(firstPending);
    const review = await f.ok(f.a, "POST", path + "/refresh/reviews", prep);
    expect(review.review).toMatchObject({
      baseHead: edited.head,
      capture: next,
      regions: [{ regionId, outcome: "missing" }],
    });
    // A real review is open, but no replacement has been saved.
    await assertSavedPageReaders(f, s, path, pinned, png, firstPending, png);
    for (const suffix of ["", "/raster"]) {
      const response = await f.request(
        f.a,
        "GET",
        path + "/revisions/" + (pinned.head.revision + 1) + suffix,
        undefined,
        f.viewer,
      );
      expect(response.statusCode, response.body).toBe(404);
    }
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
    expect(refreshed.head.revisionHash).not.toBe(pinned.head.revisionHash);
    expect(refreshed.revision.parentHash).toBe(pinned.head.revisionHash);
    expect(refreshed.revision.capture).toEqual(next);
    expect(refreshed.revision.groups).toEqual(newGroups);
    expect(pinned.revision.groups).toEqual(oldGroups);
    expect(await f.ok(f.a, "POST", path + "/refresh", save)).toEqual(refreshed);
    expect(await read(metadataPath)).toEqual({
      ...refreshed,
      captureMetadata: {
        captureId: next.captureId,
        confirmedAt: "2026-11-23T09:12:00.000Z",
      },
    });
    // Latest follows the explicit save; the historical pin must not.
    await assertSavedPageReaders(f, s, path, pinned, png, refreshed, nextPng);
    await assertPageRaster(f, path, page, png);
    for (const suffix of ["", "/raster"]) {
      const response = await f.request(
        f.a,
        "GET",
        path +
          "/revisions/" +
          pinned.head.revision +
          suffix +
          "?revisionHash=" +
          encodeURIComponent(refreshed.head.revisionHash),
        undefined,
        f.viewer,
      );
      expect(response.statusCode, response.body).toBe(404);
    }
  } finally {
    await f.close();
  }
}, 120_000);

it("rejects invalid and cross-project Page requests without publishing or consuming state", async () => {
  const f = await pageRouteFixture();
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
    const otherSourceCapture = await f.capture(f.a, empty, nextPng);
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
    const pendingPath = local.path + "/pending-capture";
    const keep = { expected: local.page.head, captureId: next.captureId };
    const pending = await f.ok(f.a, "POST", pendingPath, prep);
    const baseline = await f.snapshot();
    const deny = async (
      status: 400 | 401 | 403 | 404 | 409,
      method: "GET" | "POST",
      path: string,
      body?: object,
      who: typeof f.owner | null = f.owner,
    ) => {
      const response = await f.request(f.a, method, path, body, who);
      expect(
        response.statusCode,
        method + " " + path + ": " + response.body,
      ).toBe(status);
      if (path.includes("/pending-capture"))
        expect(response.headers["cache-control"]).toBe("private, no-store");
      expect(response.json().error).toMatchObject({
        retryable: false,
        ...(status === 403 || status === 401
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
      await deny(404, "POST", path + "/pending-capture", foreignPrep);
      await deny(404, "POST", path + "/pending-capture/discard", {
        expected: foreign.page.head,
        captureId: foreignNext.captureId,
      });
      await deny(404, "POST", path + "/refresh/reviews", foreignPrep);
      await deny(404, "POST", path + "/refresh", foreignCancel);
      await deny(404, "POST", path + "/refresh", foreignSave);
    }
    for (const capture of [foreignNext, otherSourceCapture])
      await deny(404, "POST", pendingPath, { ...prep, capture });
    for (const expected of [
      { ...local.page.head, revisionHash: wrongHash },
      { ...local.page.head, revision: local.page.head.revision + 1 },
    ]) {
      await deny(409, "POST", pendingPath, { ...prep, expected });
      await deny(409, "POST", pendingPath + "/discard", { ...keep, expected });
    }
    await deny(409, "POST", pendingPath, {
      ...prep,
      expectedSourceVersion: s.version + 1,
    });
    await deny(409, "POST", pendingPath, {
      ...prep,
      capture: { ...next, rasterDigest: wrongHash },
    });
    await deny(409, "POST", pendingPath, {
      ...prep,
      capture: local.page.revision.capture,
    });
    await deny(409, "POST", pendingPath + "/discard", {
      ...keep,
      captureId: randomUUID(),
    });
    await deny(400, "POST", pendingPath, {
      ...prep,
      capturedAt: new Date().toISOString(),
    });
    await deny(400, "POST", pendingPath + "/discard", {
      expected: keep.expected,
    });
    await deny(400, "POST", "/pages/not-a-uuid/pending-capture", prep);
    await deny(400, "POST", "/pages/not-a-uuid/pending-capture/discard", keep);
    await deny(401, "POST", pendingPath, prep, null);
    await deny(401, "POST", pendingPath + "/discard", keep, null);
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
      [pendingPath, prep],
      [pendingPath + "/discard", keep],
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
    expect(await f.ok(f.a, "GET", "/pages")).toEqual([pending]);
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

it("reads only the caller's current review and its exact retained raster, without writes", async () => {
  const f = await pageRouteFixture();
  try {
    const s = await f.source(f.a);
    const png = await picture();
    const replacement = await picture(99);
    const created = await f.create(f.a, s, png);
    const { path } = created;
    const { edited, prep, regionId, newBox } =
      await stageReplacementReadFixture(f, s, created, replacement);
    const reviews = path + "/refresh/reviews";
    expect(await f.ok(f.a, "GET", reviews)).toBeNull();
    // A project-wide pending capture is not an actor's prepared review.
    await f.ok(f.a, "POST", path + "/pending-capture", prep);
    expect(await f.ok(f.a, "GET", reviews)).toBeNull();
    await f.ok(f.a, "POST", path + "/pending-capture/discard", {
      expected: edited.head,
      captureId: prep.capture.captureId,
    });
    const prepared = await f.ok(f.a, "POST", reviews, prep);
    expect(
      await f.ok(f.a, "GET", reviews, undefined, 200, f.writer),
    ).toBeNull();
    const otherPng = await picture(123);
    const other = await f.ok(f.a, "POST", reviews, {
      ...prep,
      capture: await f.capture(f.a, s, otherPng),
    });
    const writer = await f.ok(f.a, "POST", reviews, prep, 200, f.writer);
    const another = await f.create(f.a, await f.source(f.a), png);
    const foreign = await f.create(
      f.b,
      await f.source(f.b, f.foreign),
      png,
      f.foreign,
    );
    const baseline = await f.snapshot();
    const envelope = (r: typeof prepared) => ({
      projectId: f.a,
      sourceId: s.id,
      pageId: edited.id,
      ...r,
    });
    const sorted = [prepared, other].sort((a, b) =>
      a.reviewId.localeCompare(b.reviewId),
    );
    expect(await f.ok(f.a, "GET", reviews)).toEqual(envelope(sorted[0]));
    expect(await f.ok(f.a, "GET", reviews, undefined, 200, f.writer)).toEqual(
      envelope(writer),
    );
    expect(
      await f.ok(f.a, "GET", reviews, undefined, 200, f.viewer),
    ).toBeNull();
    expect(
      await f.ok(f.a, "GET", another.path + "/refresh/reviews"),
    ).toBeNull();
    for (const [r, expected] of [
      [prepared, replacement],
      [other, otherPng],
    ] as const) {
      const raster = await f.request(
        f.a,
        "GET",
        reviews + "/" + r.reviewId + "/raster",
      );
      expect(raster.statusCode).toBe(200);
      expect(raster.headers["cache-control"]).toBe("private, no-store");
      expect(raster.headers["x-content-type-options"]).toBe("nosniff");
      expect(raster.headers["content-type"]).toBe("image/png");
      expect(raster.rawPayload).toEqual(expected);
      expect(
        (
          await f.request(
            f.a,
            "GET",
            reviews + "/" + r.reviewId + "/raster",
            undefined,
            f.writer,
          )
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await f.request(
            f.a,
            "GET",
            another.path + "/refresh/reviews/" + r.reviewId + "/raster",
          )
        ).statusCode,
      ).toBe(404);
    }
    for (const [project, route, who, status] of [
      [f.a, reviews, null, 401],
      [f.a, reviews, f.outsider, 403],
      [f.a, reviews + "/" + prepared.reviewId + "/raster", null, 401],
      [f.a, reviews + "/" + prepared.reviewId + "/raster", f.outsider, 403],
      [f.b, reviews + "/" + prepared.reviewId + "/raster", f.foreign, 404],
      [f.a, foreign.path + "/refresh/reviews", f.owner, 404],
      [f.b, reviews, f.foreign, 404],
      [f.a, reviews + "/not-a-uuid/raster", f.owner, 400],
      [f.a, reviews + "/" + randomUUID() + "/raster", f.owner, 404],
      [f.a, reviews + "/" + writer.reviewId + "/raster", f.owner, 404],
    ] as const) {
      expect(
        (await f.request(project, "GET", route, undefined, who)).statusCode,
      ).toBe(status);
    }
    expect(await f.snapshot()).toEqual(baseline);
    expect(await f.ok(f.a, "GET", path)).toEqual(edited);
    await f.ok(f.a, "POST", path + "/refresh", {
      action: "cancel",
      reviewId: other.reviewId,
    });
    expect(await f.ok(f.a, "GET", reviews)).toEqual(envelope(prepared));
    expect(
      (await f.request(f.a, "GET", reviews + "/" + other.reviewId + "/raster"))
        .statusCode,
    ).toBe(404);
    const decisions = [{ regionId, decision: "redraw" as const, box: newBox }];
    const saved = await f.ok(f.a, "POST", path + "/refresh", {
      action: "save",
      ...prep,
      reviewId: prepared.reviewId,
      decisions,
      confirmationDigest: refreshConfirmationDigest(prepared.review, decisions),
      idempotencyKey: randomUUID(),
    });
    expect(saved.head.revision).toBe(edited.head.revision + 1);
    const savedSnapshot = await f.snapshot();
    expect(await f.ok(f.a, "GET", reviews)).toBeNull();
    expect(
      await f.ok(f.a, "GET", reviews, undefined, 200, f.writer),
    ).toBeNull();
    for (const r of [prepared, writer]) {
      expect(
        (
          await f.request(
            f.a,
            "GET",
            reviews + "/" + r.reviewId + "/raster",
            undefined,
            r === writer ? f.writer : f.owner,
          )
        ).statusCode,
      ).toBe(404);
    }
    expect(await f.ok(f.a, "GET", path)).toEqual(saved);
    expect(await f.snapshot()).toEqual(savedSnapshot);
    await assertPageRaster(f, path, edited, png);
    await assertPageRaster(f, path, saved, replacement);
  } finally {
    await f.close();
  }
}, 120_000);

it("returns null after sole review cancellation and after a head-only edit without consuming stale reviews", async () => {
  const f = await pageRouteFixture();
  try {
    const source = await f.source(f.a);
    const png = await picture();
    const created = await f.create(f.a, source, png);
    const { path } = created;
    const { edited, prep, regionId, newBox } =
      await stageReplacementReadFixture(f, source, created, await picture(99));
    const reviews = path + "/refresh/reviews";
    const beforePrepare = await f.snapshot();
    const prepared = await f.ok(f.a, "POST", reviews, prep);
    const afterPrepare = await f.snapshot();
    expect(await f.ok(f.a, "GET", reviews)).toEqual({
      projectId: f.a,
      sourceId: source.id,
      pageId: edited.id,
      ...prepared,
    });
    expect(
      await f.ok(f.a, "GET", reviews, undefined, 200, f.writer),
    ).toBeNull();
    expect(await f.ok(f.a, "GET", path)).toEqual(edited);
    expect(await f.snapshot()).toEqual(afterPrepare);
    expect(
      await f.ok(f.a, "POST", path + "/refresh", {
        action: "cancel",
        reviewId: prepared.reviewId,
      }),
    ).toEqual({ cancelled: true });
    expect(await f.ok(f.a, "GET", reviews)).toBeNull();
    expect(await f.ok(f.a, "GET", path)).toEqual(edited);
    expect(await f.snapshot()).toEqual(beforePrepare);

    const stale = await f.ok(f.a, "POST", reviews, prep);
    const advanced = PageLibraryItemSchema.parse(
      await f.ok(f.a, "POST", path + "/edits", {
        expected: edited.head,
        idempotencyKey: randomUUID(),
        edit: {
          kind: "add_group",
          groupId: randomUUID(),
          name: "Unrelated group",
        },
      }),
    );
    expect(advanced.head.revision).toBe(edited.head.revision + 1);
    expect(advanced.head.revisionHash).not.toBe(edited.head.revisionHash);
    expect(advanced.revision.capture).toEqual(edited.revision.capture);
    const baseline = await f.snapshot();
    expect(await f.ok(f.a, "GET", reviews)).toBeNull();
    expect(
      await f.ok(f.a, "GET", reviews, undefined, 200, f.writer),
    ).toBeNull();
    for (const [route, who, status] of [
      [reviews, f.outsider, 403],
      ["/pages/" + randomUUID() + "/refresh/reviews", f.owner, 404],
    ] as const) {
      expect(
        (await f.request(f.a, "GET", route, undefined, who)).statusCode,
      ).toBe(status);
    }
    const decisions = [{ regionId, decision: "redraw" as const, box: newBox }];
    const refused = await f.request(f.a, "POST", path + "/refresh", {
      action: "save",
      ...prep,
      reviewId: stale.reviewId,
      decisions,
      confirmationDigest: refreshConfirmationDigest(stale.review, decisions),
      idempotencyKey: randomUUID(),
    });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(await f.ok(f.a, "GET", path)).toEqual(advanced);
    expect(await f.snapshot()).toEqual(baseline);
    // The exact stale review remains cancellable, rather than being deleted by GET.
    expect(
      await f.ok(f.a, "POST", path + "/refresh", {
        action: "cancel",
        reviewId: stale.reviewId,
      }),
    ).toEqual({ cancelled: true });
    expect(await f.ok(f.a, "GET", reviews)).toBeNull();
    expect(await f.ok(f.a, "GET", path)).toEqual(advanced);
    await assertPageRaster(f, path, edited, png);
    await assertPageRaster(f, path, advanced, png);
  } finally {
    await f.close();
  }
}, 120_000);
