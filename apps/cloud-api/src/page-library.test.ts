import { randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { expect, it } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import {
  refreshConfirmationDigest,
  type RefreshReview,
} from "@research-video/contracts/page-revision";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { authenticateDevBearer, createCloudApi } from "./app.ts";

it("authorizes Page commands, retains exact below-fold pixels and publishes only reviewed decisions", async () => {
  const db = await createMigratedCloudTestDatabase();
  const catalog = new SharedProjectCatalog(
    db,
    new MemoryTranscriptObjectStore(),
  );
  const app = createCloudApi({ catalog, authenticate: authenticateDevBearer });
  try {
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:page-http-owner",
    };
    const viewer = {
      userId: randomUUID(),
      externalSubject: "fixture:page-http-viewer",
    };
    const outsider = {
      userId: randomUUID(),
      externalSubject: "fixture:page-http-outsider",
    };
    for (const [a, n] of [
      [actor, "Owner"],
      [viewer, "Viewer"],
      [outsider, "Outsider"],
    ] as const)
      await catalog.registerUser(a, n);
    const project = await catalog.createProject(actor, {
      name: "HTTP Page",
      kind: "shared",
    });
    await catalog.addMember(actor, project.id, viewer.userId, "viewer");
    const root = "/api/projects/" + project.id;
    const request = (
      method: "GET" | "POST" | "PATCH" | "DELETE",
      path: string,
      payload?: object,
      a = actor,
    ) =>
      app.inject({
        method,
        url: root + path,
        headers: { authorization: `Bearer ${a.userId}|${a.externalSubject}` },
        ...(payload ? { payload } : {}),
      });
    const post = async (path: string, payload: object, status = 200) => {
      const r = await request("POST", path, payload);
      expect(r.statusCode, r.body).toBe(status);
      return r.json();
    };
    const source = await post(
      "/sources",
      {
        kind: "web_page",
        bibliography: {
          url: { value: "https://example.org/page-http", state: "confirmed" },
        },
      },
      201,
    );
    const src = "/sources/" + source.id;
    const picture = makePng(20, 2000).toString("base64");
    const upload = {
      expectedSourceVersion: source.version,
      extent: "confirmed_page_picture",
      pngBase64: picture,
    };
    expect(
      (await request("POST", src + "/page-captures", upload, viewer))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await request("POST", src + "/page-captures", {
          ...upload,
          pngBase64: picture.slice(0, 44),
        })
      ).statusCode,
    ).toBe(400);
    const capture = await post(src + "/page-captures", upload, 201);
    const page = await post(
      src + "/page",
      {
        expectedSourceVersion: source.version,
        capture,
        idempotencyKey: "create",
      },
      201,
    );
    const path = "/pages/" + page.id;
    const regionId = randomUUID();
    const edit = {
      expected: page.head,
      idempotencyKey: "edit",
      edit: {
        kind: "add_group",
        groupId: randomUUID(),
        name: "Below fold",
        region: {
          id: regionId,
          kind: "box",
          shape: "box",
          box: { x: 2, y: 1800, width: 10, height: 20 },
        },
      },
    };
    expect(
      (await request("POST", path + "/edits", edit, viewer)).statusCode,
    ).toBe(403);
    const added = await post(path + "/edits", edit);
    expect(added.revision.groups[0].regions[0].box.y).toBe(1800);
    expect((await request("GET", path, undefined, outsider)).statusCode).toBe(
      403,
    );
    expect((await request("GET", path, undefined, viewer)).json()).toEqual(
      added,
    );
    expect((await request("GET", "/items/" + page.id)).statusCode).toBe(404);
    expect(
      (
        await request("PATCH", "/items/" + page.id, {
          expectedVersion: 2,
          title: "Bypass",
        })
      ).statusCode,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (
        await request("POST", "/items", {
          sourceId: source.id,
          kind: "page",
          content: {},
        })
      ).statusCode,
    ).toBe(400);
    const oldRaster = await request(
      "GET",
      path + "/revisions/2/raster",
      undefined,
      viewer,
    );
    expect(oldRaster.statusCode).toBe(200);
    expect(oldRaster.rawPayload.toString("base64")).toBe(picture);
    expect(oldRaster.headers["cache-control"]).toBe("private, no-store");
    const next = await post(
      src + "/page-captures",
      { ...upload, pngBase64: makePng(20, 2000, 0x77).toString("base64") },
      201,
    );
    const prep = {
      expectedSourceVersion: source.version,
      expected: added.head,
      capture: next,
    };
    const cancelled = await post(path + "/refresh/reviews", prep);
    await post(path + "/refresh", {
      action: "cancel",
      reviewId: cancelled.reviewId,
    });
    expect((await request("GET", path)).json()).toEqual(added);
    const review = await post(path + "/refresh/reviews", prep);
    expect(review.review.regions).toEqual([{ regionId, outcome: "missing" }]);
    const save = (
      decisions: Parameters<typeof refreshConfirmationDigest>[1],
    ) => ({
      action: "save",
      ...prep,
      reviewId: review.reviewId,
      decisions,
      confirmationDigest: refreshConfirmationDigest(
        review.review as RefreshReview,
        decisions,
      ),
      idempotencyKey: "refresh",
    });
    expect(
      (await request("POST", path + "/refresh", save([]))).statusCode,
    ).toBe(409);
    expect(
      (
        await request(
          "POST",
          path + "/refresh",
          save([{ regionId, decision: "accept" }]),
        )
      ).statusCode,
    ).toBe(409);
    expect((await request("GET", path)).json()).toEqual(added);
    const command = save([
      {
        regionId,
        decision: "redraw",
        box: { x: 3, y: 1900, width: 10, height: 10 },
      },
    ]);
    const refreshed = await post(path + "/refresh", command);
    expect(refreshed.head.revision).toBe(3);
    expect(refreshed.revision.groups[0].regions[0].box.y).toBe(1900);
    expect(await post(path + "/refresh", command)).toEqual(refreshed);
    expect((await request("GET", src + "/page")).json()).toEqual(refreshed);
    expect((await request("GET", path + "/revisions/2")).json()).toEqual(
      added.revision,
    );
    const stale = await post(src + "/page-captures", upload, 201);
    const stalePrep = { ...prep, expected: refreshed.head, capture: stale };
    const staleReview = await post(path + "/refresh/reviews", stalePrep);
    const renamed = await post(path + "/edits", {
      expected: refreshed.head,
      idempotencyKey: "rename",
      edit: {
        kind: "rename_group",
        groupId: refreshed.revision.groups[0].id,
        name: "Renamed",
      },
    });
    const remove = [{ regionId, decision: "remove" as const }];
    expect(
      (
        await request("POST", path + "/refresh", {
          action: "save",
          ...stalePrep,
          reviewId: staleReview.reviewId,
          decisions: remove,
          confirmationDigest: refreshConfirmationDigest(
            staleReview.review,
            remove,
          ),
          idempotencyKey: "stale",
        })
      ).statusCode,
    ).toBe(409);
    const sourcePrep = { ...stalePrep, expected: renamed.head };
    const sourceReview = await post(path + "/refresh/reviews", sourcePrep);
    expect(
      (
        await request("PATCH", src, {
          expectedVersion: source.version,
          hidden: true,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await request("POST", path + "/refresh", {
          action: "save",
          ...sourcePrep,
          reviewId: sourceReview.reviewId,
          decisions: remove,
          confirmationDigest: refreshConfirmationDigest(
            sourceReview.review,
            remove,
          ),
          idempotencyKey: "stale-source",
        })
      ).statusCode,
    ).toBe(409);
    expect((await request("GET", path)).json()).toEqual(renamed);
  } finally {
    await app.close();
    await db.close();
  }
}, 120_000);
function makePng(width: number, height: number, blue = 0x55): Buffer {
  const rows = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    rows[row] = 0;
    for (let x = 0; x < width; x++) {
      const pixel = row + 1 + x * 4;
      rows[pixel] = x < width / 2 ? 0xec : 0x22;
      rows[pixel + 1] = y === 0 ? 0x72 : 0x99;
      rows[pixel + 2] = blue;
      rows[pixel + 3] = 0xff;
    }
  }
  const signature = Buffer.from("\x89PNG\r\n\x1a\n", "binary");
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const chunk = (type: string, data: Buffer) => {
    const name = Buffer.from(type, "ascii");
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([name, data])), 0);
    return Buffer.concat([length, name, data, crc]);
  };
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
