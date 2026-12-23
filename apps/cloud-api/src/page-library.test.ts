import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { createHash, randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { expect, it } from "vitest";
import {
  SharedProjectCatalog,
  type RegionEvidence,
} from "@research-video/catalog";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import {
  refreshConfirmationDigest,
  oneBoxFromLines,
  type PageCaptureRef,
  type PageRect,
  type SpotlightConfirmation,
  type RefreshReview,
} from "@research-video/contracts/page-revision";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { authenticateDevBearer, createCloudApi } from "./app.ts";

it("authorizes Page commands, retains exact below-fold pixels and publishes only reviewed decisions", async () => {
  const db = await createMigratedCloudTestDatabase();
  const store = new MemoryTranscriptObjectStore();
  const catalog = new SharedProjectCatalog(db, store);
  let app = createCloudApi({ catalog, authenticate: authenticateDevBearer });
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
    const writer = {
      userId: randomUUID(),
      externalSubject: "fixture:page-http-writer",
    };
    for (const [a, n] of [
      [actor, "Owner"],
      [viewer, "Viewer"],
      [outsider, "Outsider"],
      [writer, "Writer"],
    ] as const)
      await catalog.registerUser(a, n);
    const project = await catalog.createProject(actor, {
      name: "HTTP Page",
      kind: "shared",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      actor,
      project.id,
      viewer.userId,
      "viewer",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      actor,
      project.id,
      writer.userId,
      "researcher",
    );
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
    const quote = await post(
      "/items",
      {
        sourceId: source.id,
        kind: "quote",
        content: { text: "Independent quote" },
      },
      201,
    );
    const comment = { id: randomUUID(), body: "Shared source discussion" };
    expect(
      (await request("POST", src + "/discussion", comment)).statusCode,
    ).toBe(201);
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
    expect(page.revision.groups).toEqual([]);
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
    expect(
      (
        await request(
          "POST",
          path + "/edits",
          {
            ...edit,
            idempotencyKey: "second-writer",
          },
          writer,
        )
      ).statusCode,
    ).toBe(409);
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
    const undone = await post(path + "/edits", {
      expected: renamed.head,
      idempotencyKey: "undo-rename",
      edit: { kind: "restore_revision", ...refreshed.head },
    });
    expect(undone.revision.groups).toEqual(refreshed.revision.groups);
    await app.close();
    let binding: RegionEvidence | undefined;
    app = createCloudApi({
      catalog: new SharedProjectCatalog(db, store),
      authenticate: authenticateDevBearer,
      pageEvidenceProvider: {
        load: async (_tx, _scope, id) =>
          binding?.regionId === id ? binding : undefined,
      },
    });
    expect((await request("GET", src + "/page")).json()).toEqual(undone);
    expect(
      (
        await request(
          "GET",
          path +
            "/revisions/2?revisionHash=" +
            encodeURIComponent(added.head.revisionHash),
        )
      ).json(),
    ).toEqual(added.revision);
    expect(
      (await request("GET", path + "/revisions/2/raster")).rawPayload.toString(
        "base64",
      ),
    ).toBe(picture);
    expect(
      (await request("GET", path + "/revisions/3/raster")).rawPayload.toString(
        "base64",
      ),
    ).toBe(makePng(20, 2000, 0x77).toString("base64"));
    expect((await request("GET", "/items/" + quote.id)).json()).toEqual(quote);
    expect((await request("GET", src + "/discussion")).json().comments).toEqual(
      [expect.objectContaining(comment)],
    );
    expect(
      (await request("GET", "/pages?sourceId=" + source.id)).json(),
    ).toEqual([undone]);

    // Exercise the server-only evidence seam through real storage and HTTP.
    // These are independent synthetic records, not a production OCR adapter.
    const textId = randomUUID();
    const textGroup = randomUUID();
    const oldLine = { x: 3, y: 1500, width: 10, height: 12 };
    const newLine = { x: 4, y: 1600, width: 10, height: 12 };
    const mixed = await post(path + "/edits", {
      expected: undone.head,
      idempotencyKey: "text",
      edit: {
        kind: "add_group",
        groupId: textGroup,
        name: "Text",
        region: {
          id: textId,
          kind: "text",
          shape: "lines",
          lineBoxes: [oldLine],
          box: oneBoxFromLines([oldLine], undone.revision.capture),
        },
      },
    });
    const shaped = await post(path + "/edits", {
      expected: mixed.head,
      idempotencyKey: "shape",
      edit: {
        kind: "set_region_shape",
        groupId: textGroup,
        regionId: textId,
        shape: "box",
      },
    });
    const ordered = await post(path + "/edits", {
      expected: shaped.head,
      idempotencyKey: "order",
      edit: {
        kind: "reorder_groups",
        order: [textGroup, shaped.revision.groups[0].id],
      },
    });
    expect(ordered.revision.groups.map((g: { id: string }) => g.id)).toEqual([
      textGroup,
      shaped.revision.groups[0].id,
    ]);
    const currentSource = (await request("GET", src)).json();
    const destination = await post(
      src + "/page-captures",
      {
        ...upload,
        expectedSourceVersion: currentSource.version,
        pngBase64: makePng(20, 2000, 0x88).toString("base64"),
      },
      201,
    );
    const oldConfirmation = fixtureConfirmation(
      ordered.revision.capture,
      oldLine,
    );
    const destinationConfirmation = fixtureConfirmation(destination, newLine);
    binding = {
      scope: {
        projectId: project.id,
        sourceId: source.id,
        pageId: page.id,
        baseHead: ordered.head,
        capture: destination,
      },
      regionId: textId,
      oldConfirmationId: oldConfirmation.recordId,
      destinationConfirmationId: destinationConfirmation.recordId,
      oldConfirmation,
      destination: {
        regionId: textId,
        outcome: "carried_over",
        confirmation: destinationConfirmation,
      },
      proposals: [],
      decisions: [],
    };
    const evidencePrep = {
      expectedSourceVersion: currentSource.version,
      expected: ordered.head,
      capture: destination,
    };
    const evidenceReview = await post(path + "/refresh/reviews", evidencePrep);
    expect(evidenceReview.review.regions).toEqual([
      binding.destination,
      { regionId, outcome: "missing" },
    ]);
    const evidenceDecisions = [
      { regionId: textId, decision: "accept" as const },
      { regionId, decision: "remove" as const },
    ];
    const evidenceSave = {
      ...evidencePrep,
      action: "save",
      reviewId: evidenceReview.reviewId,
      decisions: evidenceDecisions,
      confirmationDigest: refreshConfirmationDigest(
        evidenceReview.review,
        evidenceDecisions,
      ),
      idempotencyKey: "accepted-evidence",
    };
    const originalBinding = binding;
    const replacement = fixtureConfirmation(destination, {
      ...newLine,
      y: 1700,
    });
    binding = {
      ...originalBinding,
      destinationConfirmationId: replacement.recordId,
      destination: {
        ...originalBinding.destination,
        confirmation: replacement,
      },
    };
    expect(
      (await request("POST", path + "/refresh", evidenceSave)).statusCode,
    ).toBe(409);
    expect((await request("GET", path)).json()).toEqual(ordered);
    binding = originalBinding;
    const accepted = await post(path + "/refresh", evidenceSave);
    expect(accepted.head.revision).toBe(ordered.head.revision + 1);
    expect(accepted.revision.groups[0].regions[0]).toMatchObject({
      id: textId,
      shape: "box",
      lineBoxes: [newLine],
      remap: {
        evidenceId: destinationConfirmation.recordId,
        outcome: "carried_over",
      },
    });
    expect(accepted.revision.groups[1].regions).toEqual([]);
    expect((await request("GET", src + "/page")).json()).toEqual(accepted);
  } finally {
    await app.close();
    await db.close();
  }
}, 120_000);
it.each(["Sources", "item-count", "clip and Page"])(
  "excludes Pages from Library counts: %s",
  async (scenario) => {
    const db = await createMigratedCloudTestDatabase();
    const store = new MemoryTranscriptObjectStore();
    const catalog = new SharedProjectCatalog(db, store);
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
    });
    try {
      const actor = { userId: randomUUID(), externalSubject: "fixture:counts" };
      await catalog.registerUser(actor, "Owner");
      const project = await catalog.createProject(actor, {
        name: "Page counts",
        kind: "shared",
      });
      const authorization = `Bearer ${actor.userId}|${actor.externalSubject}`;
      const read = async (path: string, payload?: object) => {
        const r = await app.inject({
          method: payload ? "POST" : "GET",
          url: `/api/projects/${project.id}${path}`,
          headers: { authorization },
          ...(payload ? { payload } : {}),
        });
        expect(r.statusCode, r.body).toBe(payload ? 201 : 200);
        return r.json();
      };
      const source = await read("/sources", {
        kind: "web_page",
        bibliography: {
          url: { value: "https://example.org/page-counts", state: "confirmed" },
        },
      });
      const counts = () => read("/sources?includeLoggedCounts=true");
      expect(await counts()).toMatchObject([
        { id: source.id, loggedCounts: [] },
      ]);
      expect(await read("/item-count")).toEqual({ total: 0 });
      const path = `/sources/${source.id}`;
      const capture = await read(path + "/page-captures", {
        expectedSourceVersion: source.version,
        extent: "confirmed_page_picture",
        pngBase64: makePng(20, 20).toString("base64"),
      });
      await read(path + "/page", {
        expectedSourceVersion: source.version,
        capture,
        idempotencyKey: "page-counts-create",
      });
      if (scenario === "clip and Page") {
        await read("/items", {
          sourceId: source.id,
          kind: "clip",
          content: { startMs: 0, endMs: 1000 },
        });
      }
      const mixed = scenario === "clip and Page";
      if (scenario !== "Sources") {
        const items = await read("/items");
        expect(items).toMatchObject(mixed ? [{ kind: "clip" }] : []);
        expect.soft(await read("/item-count")).toEqual({ total: items.length });
      }
      if (scenario !== "item-count") {
        const loggedCounts = mixed ? [{ kind: "clip", count: 1 }] : [];
        expect(await counts()).toMatchObject([{ id: source.id, loggedCounts }]);
      }
    } finally {
      await app.close();
      await db.close();
    }
  },
  120_000,
);

function fixtureConfirmation(
  capture: PageCaptureRef,
  line: PageRect,
): SpotlightConfirmation {
  const geometry = [
    { ...line, id: "fixture-line", granularity: "line" as const },
  ];
  const canonical = JSON.stringify(
    geometry.map((rect) =>
      Object.fromEntries(
        Object.entries(rect).sort(([a], [b]) => a.localeCompare(b)),
      ),
    ),
  );
  return {
    recordId: randomUUID(),
    recordType: "author_confirmation",
    source: "ocr_proposal",
    raster: {
      captureRevisionId: capture.captureId,
      rasterDigest: capture.rasterDigest,
      width: capture.width,
      height: capture.height,
    },
    geometry,
    geometryDigest:
      "sha256:" +
      createHash("sha256")
        .update(canonical + "\n")
        .digest("hex"),
    remapDecisionId: null,
  };
}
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

it("lists saved Pages with the other items when the Library asks for them (#808)", async () => {
  const db = await createMigratedCloudTestDatabase();
  const store = new MemoryTranscriptObjectStore();
  let clock = Date.parse("2026-11-20T12:00:00.000Z");
  const catalog = new SharedProjectCatalog(
    db,
    store,
    () => new Date((clock += 60_000)),
  );
  const app = createCloudApi({ catalog, authenticate: authenticateDevBearer });
  try {
    const actor = { userId: randomUUID(), externalSubject: "fixture:pages" };
    await catalog.registerUser(actor, "Owner");
    const project = await catalog.createProject(actor, {
      name: "Pages in Library",
      kind: "shared",
    });
    const authorization = `Bearer ${actor.userId}|${actor.externalSubject}`;
    const ask = (method: "GET" | "POST" | "PUT", path: string, body?: object) =>
      app.inject({
        method,
        url: `/api/projects/${project.id}${path}`,
        headers: { authorization },
        ...(body ? { payload: body } : {}),
      });
    const read = async (path: string) => {
      const reply = await ask("GET", path);
      expect(reply.statusCode, reply.body).toBe(200);
      return reply.json();
    };
    const save = async (path: string, body: object) => {
      const reply = await ask("POST", path, body);
      expect([200, 201], reply.body).toContain(reply.statusCode);
      return reply.json();
    };
    const webPage = (title: string) =>
      save("/sources", {
        kind: "web_page",
        bibliography: {
          title: { value: title, state: "confirmed" },
          url: { value: `https://example.org/${title}`, state: "confirmed" },
        },
      });
    const quote = (sourceId: string, text: string) =>
      save("/items", { sourceId, kind: "quote", content: { text } });
    const first = await webPage("Alder");
    const second = await webPage("Birch");
    const older = await quote(second.id, "An older quote");
    const capture = await save(`/sources/${first.id}/page-captures`, {
      expectedSourceVersion: first.version,
      extent: "confirmed_page_picture",
      pngBase64: makePng(20, 20).toString("base64"),
    });
    const created = await save(`/sources/${first.id}/page`, {
      expectedSourceVersion: first.version,
      capture,
      idempotencyKey: "library-page-create",
    });
    const newer = await quote(second.id, "A newer quote");

    // As the Library asks: ids in order, and a body for an unknown revision.
    type Row = { id: string; revision: string; row?: Record<string, unknown> };
    const list = (query = "", known = ""): Promise<Row[]> =>
      read(`/items?includePages=true&known=${known}${query}`);
    const ids = async (query = "") => (await list(query)).map(({ id }) => id);
    const page = created.id as string;
    expect(await ids()).toEqual([newer.id, page, older.id]);
    expect(await ids("&sort=old")).toEqual([older.id, page, newer.id]);
    expect(await ids("&sort=src")).toEqual([page, newer.id, older.id]);
    expect(await ids("&limit=1&offset=1")).toEqual([page]);
    expect(await ids("&kind=page")).toEqual([page]);
    expect(await ids("&kind=quote")).toEqual([newer.id, older.id]);
    expect(await ids("&q=alder")).toEqual([page]);
    expect(await read("/item-count?includePages=true")).toEqual({ total: 3 });
    const snapshot = async (query = "") =>
      (await read(`/items/snapshot?includePages=true${query}`)).map(
        ({ id }: Row) => id,
      );
    expect(await snapshot()).toEqual([newer.id, page, older.id]);
    expect(await snapshot("&sort=src")).toEqual([page, newer.id, older.id]);

    // The row says what the exact current revision holds.
    const [empty] = await list("&kind=page");
    expect(empty!.row).toMatchObject({
      kind: "page",
      sourceId: first.id,
      createdBy: actor.userId,
      content: { ...created.head, groups: [] },
    });
    const edited = await save(`/pages/${page}/edits`, {
      expected: created.head,
      idempotencyKey: "library-page-group",
      edit: {
        kind: "add_group",
        groupId: randomUUID(),
        name: "Revenue figures",
        region: {
          id: randomUUID(),
          kind: "box",
          shape: "box",
          box: { x: 1, y: 1, width: 5, height: 5 },
        },
      },
    });
    const [changed] = await list("&kind=page", empty!.revision);
    expect(changed!.row).toMatchObject({
      content: {
        ...edited.head,
        savedAt: edited.revision.savedAt,
        groups: [{ name: "Revenue figures", textRegions: 0, boxes: 1 }],
      },
    });
    expect(edited.head.revision).toBe(2);
    // A revision the Library already has comes back without its body.
    const [known] = await list("&kind=page", changed!.revision);
    expect(known).toMatchObject({ id: page, revision: changed!.revision });
    expect(known!.row).toBeUndefined();
    expect(await ids("&q=REVENUE")).toEqual([page]);
    expect(await ids("&q=nothing")).toEqual([]);
    expect(await read(`/items/${page}?includePages=true&known=`)).toMatchObject(
      [{ id: page, row: { content: edited.head } }],
    );

    // A quote's place counts the Page above it.
    for (let i = 0; i < 28; i += 1) await quote(second.id, `Later ${i}`);
    const place = (query: string) =>
      read(`/items/${older.id}?locate=true${query}`);
    expect(await ids("&limit=30&offset=30")).toEqual([older.id]);
    expect(await place("&includePages=true")).toMatchObject({ page: 1 });
    expect(await place("")).toMatchObject({ page: 0 });

    // Hidden and shown again, like any other item.
    const hidden = await ask("PUT", `/items/${page}/hidden`, {
      hidden: true,
      includeHideReceipt: true,
    });
    expect(hidden.json()).toMatchObject({
      item: { id: page, kind: "page", hidden: true },
      hideId: expect.any(String),
    });
    expect(await ids("&hidden=exclude&kind=page")).toEqual([]);
    expect(await ids("&hidden=only")).toEqual([page]);
    const undone = await ask("PUT", `/items/${page}/hidden`, {
      hidden: false,
      undoHideId: hidden.json().hideId,
    });
    expect(undone.json()).toMatchObject({ id: page, hidden: false });

    // An older app does not ask, and never receives the kind it cannot read.
    const plain = await read("/items?limit=100");
    expect(plain).toHaveLength(30);
    expect(plain.map(({ kind }: { kind: string }) => kind)).not.toContain(
      "page",
    );
    expect(await read("/item-count")).toEqual({ total: 30 });
    expect(await read("/items/snapshot")).toHaveLength(30);
    expect((await ask("GET", `/items/${page}?known=`)).statusCode).toBe(404);
    expect((await ask("GET", `/items/${page}`)).statusCode).toBe(404);
    for (const path of [
      "/items?includePages=true",
      "/items?kind=page",
      `/items/${page}?includePages=true`,
      "/item-count?includePages=false",
    ])
      expect((await ask("GET", path)).statusCode, path).toBe(400);
    // Sources still load with their logged counts (#421).
    expect(await read("/sources?includeLoggedCounts=true")).toMatchObject(
      [first, second]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(({ id }) => ({
          id,
          loggedCounts: id === second.id ? [{ kind: "quote", count: 30 }] : [],
        })),
    );
  } finally {
    await app.close();
    await db.close();
  }
}, 120_000);
