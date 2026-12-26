import {
  fixtureHttpRequest,
  inviteAndAcceptHttpFixtureMember,
} from "../../../tests/fixtures/project-membership.ts";
import { createHash, randomUUID } from "node:crypto";
import sharp from "sharp";
import { deflateSync } from "node:zlib";

import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { SharedProjectCatalog } from "@research-video/catalog";
import { canonicalWebLink, runCloudMigrations } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";

import { authenticateDevBearer, createCloudApi } from "./app.ts";

const TOP = makePng(4, 2, 0x26);
const PASSAGE = makePng(4, 2);

const store = new MemoryTranscriptObjectStore();
let database: PGlite;
let cloud: ReturnType<typeof createCloudApi>;
let catalog: SharedProjectCatalog;
const publicStillReader = vi.fn(async () => {
  throw new Error("Unexpected public image request");
});

beforeAll(async () => {
  database = new PGlite();
  await runCloudMigrations(database);
  catalog = new SharedProjectCatalog(database, store);
  cloud = createCloudApi({
    catalog,
    authenticate: authenticateDevBearer,
    publicStillReader,
  });
}, 30_000);

afterAll(async () => {
  await cloud?.close();
  await database?.close();
});

function auth(userId: string) {
  return { authorization: `Bearer ${userId}|extension-test:${userId}` };
}

async function register(label: string) {
  const id = crypto.randomUUID();
  const response = await cloud.inject({
    method: "POST",
    url: "/api/session/register",
    headers: auth(id),
    payload: { displayName: label },
  });
  expect(response.statusCode, response.body).toBe(200);
  return id;
}

async function createProject(owner: string) {
  const response = await cloud.inject({
    method: "POST",
    url: "/api/projects",
    headers: auth(owner),
    payload: { name: "Extension capture " + randomUUID() },
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ id: string }>().id;
}

function captureBody(
  requestId: string,
  url = "https://fixture.example/story?utm_source=test",
) {
  return {
    kind: "quote",
    requestId,
    url,
    metadata: {
      title: "Fixture story",
      authors: ["A. Researcher"],
      publication: "Fixture Gazette",
      date: "2026-01-03",
      url: "https://www.fixture.example/story",
    },
    articleText:
      "The clean article text came from the active browser tab, not a server fetch.",
    top: { data: TOP.toString("base64"), width: 4, height: 2 },
    passage: { data: PASSAGE.toString("base64"), width: 4, height: 2 },
    quote: {
      text: "  exact\nquote  ",
      surroundingWords: { before: "before", after: "after" },
      speaker: "Speaker",
      speakerTitle: "Editor",
      highlight: {
        rectangles: [{ x: 0.25, y: 0, width: 0.5, height: 1 }],
      },
    },
    topics: ["Field work", "Archive"],
    notes: "Keep the line break exactly as captured.",
  };
}

describe("browser extension project capture ingress", () => {
  it("saves a page source and quote atomically, pins PNG revisions, and replays", async () => {
    const owner = await register("capture owner");
    const viewer = await register("capture viewer");
    const projectId = await createProject(owner);
    await inviteAndAcceptHttpFixtureMember(
      fixtureHttpRequest(cloud, auth(owner)),
      fixtureHttpRequest(cloud, auth(viewer)),
      `/api/projects/${projectId}`,
      "viewer",
    );

    const requestId = crypto.randomUUID();
    const body = captureBody(requestId);
    const saved = await cloud.inject({
      method: "POST",
      url: `/api/projects/${projectId}/extension-captures`,
      headers: auth(owner),
      payload: body,
    });
    expect(saved.statusCode, saved.body).toBe(201);
    const receipt = saved.json<{
      captureId: string;
      kind: string;
      sourceId: string;
      itemId: string;
      assets: Array<Record<string, unknown>>;
    }>();
    expect(
      (
        await database.query(
          "SELECT added_by FROM library_sources WHERE project_id=$1 AND id=$2",
          [projectId, receipt.sourceId],
        )
      ).rows,
    ).toEqual([{ added_by: owner }]);
    expect(receipt).toMatchObject({
      captureId: requestId,
      kind: "quote",
      assets: [
        {
          role: "passage",
          revisionId: expect.stringMatching(/^[a-f0-9-]{36}$/u),
          provenance: {
            kind: "user_supplied",
            source: "browser_extension",
            principal: { principalKind: "user" },
            sourceUrlDigest: expect.stringMatching(/^sha256:/),
          },
          width: 4,
          height: 2,
          pixelRectangles: [{ x: 1, y: 0, width: 2, height: 2 }],
        },
        { role: "top", width: 4, height: 2, pixelRectangles: [] },
      ],
    });

    const item = await cloud.inject({
      method: "GET",
      url: `/api/projects/${projectId}/items/${receipt.itemId}`,
      headers: auth(owner),
    });
    expect(item.statusCode, item.body).toBe(200);
    expect(
      item.json<{ content: { text: string }; notes: string }>(),
    ).toMatchObject({
      content: { text: "  exact\nquote  " },
      notes: "Keep the line break exactly as captured.",
    });

    const manifest = await cloud.inject({
      method: "GET",
      url: `/api/projects/${projectId}/extension-captures/${requestId}`,
      headers: auth(viewer),
    });
    expect(manifest.statusCode, manifest.body).toBe(200);
    expect(manifest.json<{ sourceId: string }>().sourceId).toBe(
      receipt.sourceId,
    );

    const passage = await cloud.inject({
      method: "GET",
      url: `/api/projects/${projectId}/extension-captures/${requestId}/assets/passage?revisionId=${receipt.assets[0]!.revisionId}`,
      headers: auth(viewer),
    });
    expect(passage.statusCode, passage.body).toBe(200);
    expect(passage.headers["content-type"]).toMatch(/^image\/png/u);
    expect(Buffer.from(passage.rawPayload)).toEqual(PASSAGE);

    expect(
      (
        await cloud.inject({
          method: "GET",
          url: `/api/projects/${projectId}/extension-captures/${requestId}/assets/passage?revisionId=${crypto.randomUUID()}`,
          headers: auth(viewer),
        })
      ).statusCode,
    ).toBe(404);

    const replay = await cloud.inject({
      method: "POST",
      url: `/api/projects/${projectId}/extension-captures`,
      headers: auth(owner),
      payload: body,
    });
    expect(replay.statusCode, replay.body).toBe(201);
    expect(replay.json<{ itemId: string }>().itemId).toBe(receipt.itemId);
    expect(
      (
        await database.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM library_items WHERE project_id=$1",
          [projectId],
        )
      ).rows[0]?.count,
    ).toBe("1");

    const conflict = await cloud.inject({
      method: "POST",
      url: `/api/projects/${projectId}/extension-captures`,
      headers: auth(owner),
      payload: { ...body, notes: "different request" },
    });
    expect(conflict.statusCode, conflict.body).toBe(409);
  });

  it("bounds top-picture receipt reads independently of passage history (#696)", async () => {
    const owner = await register("picture lookup owner");
    const outsider = await register("picture lookup outsider");
    const projectId = await createProject(owner);
    const otherProjectId = await createProject(owner);
    const root = `/api/projects/${projectId}`;
    const get = (url: string, user = owner) =>
      cloud.inject({ method: "GET", url, headers: auth(user) });
    async function save(url: string, top: boolean) {
      const { top: topImage, ...body } = captureBody(crypto.randomUUID(), url);
      const response = await cloud.inject({
        method: "POST",
        url: root + "/extension-captures",
        headers: auth(owner),
        payload: {
          ...body,
          metadata: { ...body.metadata, url },
          ...(top ? { top: topImage } : {}),
        },
      });
      expect(response.statusCode, response.body).toBe(201);
      return response.json<{
        captureId: string;
        sourceId: string;
        itemId: string;
        assets: Array<{ role: string; revisionId: string }>;
      }>();
    }
    const url = "https://fixture.example/top-lookup";
    const older = await save(url, true);
    const target = await save(url, true);
    const selected = await save(url, false);
    const historySeed = await save(url, false);
    const noTop = await save("https://fixture.example/no-top", false);
    expect(selected.sourceId).toBe(target.sourceId);
    expect(noTop.sourceId).not.toBe(target.sourceId);
    await database.query(
      `UPDATE extension_captures SET created_at =
         CASE WHEN capture_id=$2 THEN '2026-01-01'::timestamptz
              WHEN capture_id=$3 THEN '2026-01-02'::timestamptz
              ELSE '2026-01-03'::timestamptz END
       WHERE project_id=$1`,
      [projectId, older.captureId, target.captureId],
    );

    // Populate real receipt and asset tables without uploading hundreds of
    // identical images. The synthetic historical assets are never downloaded.
    async function addHistory(seed: typeof selected, count: number) {
      await database.query(
        `WITH inserted AS (
          INSERT INTO extension_captures
            (project_id,capture_id,actor_id,kind,request_fingerprint,source_id,item_id,page_url,created_at)
          SELECT c.project_id,gen_random_uuid(),c.actor_id,c.kind,c.request_fingerprint,
                 c.source_id,c.item_id,c.page_url,'2026-01-04'::timestamptz
          FROM extension_captures c CROSS JOIN generate_series(1,$3::int)
          WHERE c.project_id=$1 AND c.capture_id=$2
          RETURNING project_id,capture_id
        )
        INSERT INTO extension_capture_assets
          (project_id,capture_id,role,source_id,item_id,object_key,object_version_id,
           sha256,byte_size,mime_type,width,height,normalized_rectangles,pixel_rectangles,provenance)
        SELECT i.project_id,i.capture_id,a.role,a.source_id,a.item_id,
               replace(a.object_key,a.capture_id::text,i.capture_id::text),
               a.object_version_id,a.sha256,a.byte_size,a.mime_type,a.width,a.height,
               a.normalized_rectangles,a.pixel_rectangles,a.provenance
        FROM inserted i JOIN extension_capture_assets a ON a.project_id=i.project_id
        WHERE a.capture_id=$2 AND a.role='passage'`,
        [projectId, seed.captureId, count],
      );
    }

    const query = vi.spyOn(database, "query");
    const objectRead = vi.spyOn(store, "get");
    const samples = process.env.VERA_TOP_PICTURE_BENCHMARK === "1" ? 5 : 1;
    const results = [];
    try {
      for (const [depth, additional] of [
        [50, 49],
        [500, 450],
      ] as const) {
        await addHistory(historySeed, additional - (depth === 50 ? 1 : 0));
        await addHistory(noTop, additional);
        for (const source of [target, noTop]) {
          const hasTop = source === target;
          const path =
            root + "/sources/" + source.sourceId + "/extension-captures";
          const timings = { before: [] as number[], after: [] as number[] };
          for (let sample = 0; sample < samples; sample++) {
            query.mockClear();
            let requests = 0;
            let found: typeof target | undefined;
            let start = performance.now();
            // Exercise the original browser algorithm through real HTTP and
            // catalog/database boundaries, not a simulated receipt counter.
            for (let offset = 0; ; offset += 50) {
              const response = await get(path + "?offset=" + offset);
              requests++;
              expect(response.statusCode, response.body).toBe(200);
              const captures = response.json<(typeof target)[]>();
              found = captures.find((capture) =>
                capture.assets.some((asset) => asset.role === "top"),
              );
              if (found || captures.length < 50) break;
            }
            timings.before.push(performance.now() - start);
            const receiptReads = () =>
              query.mock.calls.filter(([sql]) =>
                sql.includes("LEFT JOIN extension_capture_assets a"),
              ).length;
            expect(requests).toBe(depth / 50 + 1);
            expect(receiptReads()).toBe(depth + (hasTop ? 2 : 0));
            expect(found?.captureId).toBe(
              hasTop ? target.captureId : undefined,
            );
            const beforeQueries = query.mock.calls.length;

            query.mockClear();
            start = performance.now();
            const response = await get(path + "?role=top");
            timings.after.push(performance.now() - start);
            expect(response.statusCode, response.body).toBe(200);
            expect(response.headers["cache-control"]).toBe("private, no-store");
            expect(response.json()).toEqual(found ? [found] : []);
            expect(receiptReads()).toBe(hasTop ? 1 : 0);
            expect(
              query.mock.calls.filter(
                ([sql]) =>
                  sql.includes("FROM extension_capture_assets a") &&
                  sql.includes("a.role='top'"),
              ),
            ).toHaveLength(1);
            if (sample === 0)
              results.push({
                depth,
                hasTop,
                beforeRequests: requests,
                afterRequests: 1,
                beforeQueries,
                afterQueries: query.mock.calls.length,
                beforeReceiptReads: depth + (hasTop ? 2 : 0),
                afterReceiptReads: receiptReads(),
              });
          }
          if (samples > 1) {
            const percentile = (values: number[], p: number) =>
              [...values].sort((a, b) => a - b)[
                Math.ceil(values.length * p) - 1
              ];
            console.info(
              "top-picture timing",
              JSON.stringify({
                depth,
                hasTop,
                samples,
                beforeMs: timings.before,
                afterMs: timings.after,
                beforeP50Ms: percentile(timings.before, 0.5),
                beforeP95Ms: percentile(timings.before, 0.95),
                afterP50Ms: percentile(timings.after, 0.5),
                afterP95Ms: percentile(timings.after, 0.95),
              }),
            );
          }
        }
      }
      console.info("top-picture work", JSON.stringify(results));
      expect(objectRead).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
      objectRead.mockRestore();
    }

    const path = root + "/sources/" + target.sourceId + "/extension-captures";
    expect((await get(path + "?role=top", outsider)).statusCode).toBe(403);
    expect((await get(path + "?role=passage")).statusCode).toBe(400);
    expect((await get(path + "?role=top&offset=50")).statusCode).toBe(400);
    expect(
      (await get(path.replace(projectId, otherProjectId) + "?role=top")).json(),
    ).toEqual([]);
    expect(
      (
        await get(
          root +
            "/sources/" +
            crypto.randomUUID() +
            "/extension-captures?role=top",
        )
      ).json(),
    ).toEqual([]);
    // A separate, real passage receipt still resolves by item without a top
    // lookup. The history clones belong to another item.
    const passage = await get(
      root + "/items/" + selected.itemId + "/extension-capture",
    );
    expect(passage.statusCode, passage.body).toBe(200);
    expect(passage.json()).toMatchObject({
      captureId: selected.captureId,
      sourceId: selected.sourceId,
      itemId: selected.itemId,
      assets: [{ role: "passage" }],
    });
    const passageAsset = selected.assets.find(
      (asset) => asset.role === "passage",
    )!;
    const passageImage = await get(
      root +
        "/extension-captures/" +
        selected.captureId +
        "/assets/passage?revisionId=" +
        passageAsset.revisionId,
    );
    expect(passageImage.statusCode).toBe(200);
    expect(Buffer.from(passageImage.rawPayload)).toEqual(PASSAGE);
    // The previous endpoint breaks equal creation timestamps by capture ID,
    // not by asset creation date or arbitrary database order.
    await database.query(
      "UPDATE extension_captures SET created_at='2026-01-02' WHERE project_id=$1 AND capture_id=$2",
      [projectId, older.captureId],
    );
    const tied = await get(path + "?role=top");
    expect(tied.json()).toMatchObject([
      { captureId: [older.captureId, target.captureId].sort()[0] },
    ]);
    const topAsset = target.assets.find((asset) => asset.role === "top")!;
    const image = await get(
      root +
        "/extension-captures/" +
        target.captureId +
        "/assets/top?revisionId=" +
        topAsset.revisionId,
    );
    expect(image.statusCode).toBe(200);
    expect(Buffer.from(image.rawPayload)).toEqual(TOP);
    expect(
      (
        await get(
          root +
            "/extension-captures/" +
            target.captureId +
            "/assets/top?revisionId=" +
            crypto.randomUUID(),
        )
      ).statusCode,
    ).toBe(404);
  }, 120_000);

  it("crops pinned top and clean passage pixels without mutating the capture or quote", async () => {
    const owner = await register("crop owner");
    const viewer = await register("crop viewer");
    const outsider = await register("crop outsider");
    const projectId = await createProject(owner);
    const otherProjectId = await createProject(owner);
    const root = `/api/projects/${projectId}`;
    await inviteAndAcceptHttpFixtureMember(
      fixtureHttpRequest(cloud, auth(owner)),
      fixtureHttpRequest(cloud, auth(viewer)),
      root,
      "viewer",
    );
    const create = async () => {
      const body = captureBody(crypto.randomUUID());
      const saved = await cloud.inject({
        method: "POST",
        url: root + "/extension-captures",
        headers: auth(owner),
        payload: body,
      });
      expect(saved.statusCode, saved.body).toBe(201);
      return saved.json<{
        captureId: string;
        sourceId: string;
        itemId: string;
        pageUrl: string;
        assets: {
          role: "top" | "passage";
          revisionId: string;
          sha256: string;
        }[];
      }>();
    };
    const receipt = await create();
    const second = await create();
    expect(second.sourceId).toBe(receipt.sourceId);
    expect(receipt.pageUrl).toBe(captureBody("").url);
    const get = (url: string) =>
      cloud.inject({ method: "GET", url, headers: auth(owner) });
    const capturePath = root + "/extension-captures/" + receipt.captureId;
    const quotePath = root + "/items/" + receipt.itemId;
    const originalCapture = await get(capturePath);
    const originalQuote = await get(quotePath);
    const crop = { x: 0.25, y: 0.5, width: 0.5, height: 0.5 };
    const post = (payload: object, user = owner, project = projectId) =>
      cloud.inject({
        method: "POST",
        url: `/api/projects/${project}/stills/from-capture-picture`,
        headers: auth(user),
        payload,
      });
    // Change the current citation, not the immutable captured page URL.
    const edited = canonicalWebLink("https://fixture.example/edited");
    await database.query(
      "UPDATE library_sources SET bibliography=jsonb_set(bibliography,'{url}', $3::jsonb), web_url_raw=$4, web_url_canonical=$5, web_url_sha256=$6 WHERE project_id=$1 AND id=$2",
      [
        projectId,
        receipt.sourceId,
        JSON.stringify({ value: edited.raw, state: "confirmed" }),
        edited.raw,
        edited.canonical,
        edited.digest,
      ],
    );
    const top = receipt.assets.find((a) => a.role === "top")!;
    const passage = receipt.assets.find((a) => a.role === "passage")!;
    const input = {
      title: "Headline crop",
      idempotencyKey: "capture-crop",
      sourceId: receipt.sourceId,
      captureId: receipt.captureId,
      role: top.role,
      revisionId: top.revisionId,
      crop,
    };
    const otherSource = await cloud.inject({
      method: "POST",
      url: root + "/sources",
      headers: auth(owner),
      payload: {
        kind: "web_page",
        bibliography: {
          url: { value: "https://fixture.example/other", state: "confirmed" },
        },
        details: { submittedUrl: "https://fixture.example/other" },
      },
    });
    expect(otherSource.statusCode, otherSource.body).toBe(201);
    const otherSourceId = otherSource.json<{ id: string }>().id;
    expect(otherSourceId).not.toBe(receipt.sourceId);
    const readSpy = vi.spyOn(store, "get");
    try {
      for (const [payload, user, project, expected] of [
        [input, viewer, projectId, 403],
        [input, outsider, projectId, 403],
        [input, owner, otherProjectId, 404],
        [{ ...input, sourceId: crypto.randomUUID() }, owner, projectId, 404],
        [{ ...input, sourceId: otherSourceId }, owner, projectId, 404],
        [{ ...input, revisionId: crypto.randomUUID() }, owner, projectId, 409],
        [{ ...input, role: "passage" }, owner, projectId, 409],
        [
          { ...input, pageUrl: "https://fixture.example/spoof" },
          owner,
          projectId,
          400,
        ],
      ] as const) {
        const denied = await post(payload, user, project);
        expect(denied.statusCode, denied.body).toBe(expected);
      }
      expect(readSpy).not.toHaveBeenCalled();
    } finally {
      readSpy.mockRestore();
    }

    const readPinned = catalog.library.getExtensionCaptureAsset.bind(
      catalog.library,
    );
    const pinSpy = vi.spyOn(catalog.library, "getExtensionCaptureAsset");
    try {
      // Independently prove the exact revision is passed to storage and that
      // changes between receipt discovery and the verified read fail closed.
      for (const change of [
        { revisionId: crypto.randomUUID() },
        { sha256: "0".repeat(64) },
        { versionId: "different-version" },
      ]) {
        pinSpy.mockImplementationOnce(async (...args) => {
          expect(args.slice(1)).toEqual([
            projectId,
            receipt.captureId,
            top.role,
            top.revisionId,
          ]);
          const kept = await readPinned(...args);
          return { ...kept, receipt: { ...kept.receipt, ...change } };
        });
        const rejected = await post(input);
        expect(rejected.statusCode, rejected.body).toBe(409);
      }
      expect(pinSpy).toHaveBeenCalledTimes(3);
    } finally {
      pinSpy.mockRestore();
    }

    // A wrong source kind must be refused before reading picture bytes,
    // independently of the final catalog source-kind check.
    const getSource = catalog.library.getSource.bind(catalog.library);
    const sourceSpy = vi.spyOn(catalog.library, "getSource");
    const noRead = vi.spyOn(store, "get");
    try {
      sourceSpy.mockImplementationOnce(
        async (...args) =>
          ({
            ...(await getSource(...args)),
            kind: "image",
          }) as Awaited<ReturnType<typeof getSource>>,
      );
      const rejected = await post(input);
      expect(rejected.statusCode, rejected.body).toBe(400);
      expect(noRead).not.toHaveBeenCalled();
    } finally {
      sourceSpy.mockRestore();
      noRead.mockRestore();
    }

    // Exercise the independent publication boundary even if a caller inside
    // the API supplied bad lineage. No output may be stored before rejection.
    const publish = catalog.library.publishStill.bind(catalog.library);
    const publicationSpy = vi.spyOn(catalog.library, "publishStill");
    const noPut = vi.spyOn(store, "put");
    try {
      for (const override of [
        { source: { id: otherSourceId } },
        {
          capturePicture: {
            captureId: crypto.randomUUID(),
            role: top.role,
            revisionId: top.revisionId,
          },
        },
        {
          capturePicture: {
            captureId: receipt.captureId,
            role: "passage" as const,
            revisionId: top.revisionId,
          },
        },
        {
          capturePicture: {
            captureId: receipt.captureId,
            role: top.role,
            revisionId: crypto.randomUUID(),
          },
        },
        { inputSha256: "0".repeat(64) },
        { pageUrl: "https://fixture.example/spoof" },
        { kind: "file" as const },
      ]) {
        publicationSpy.mockImplementationOnce(
          async (actor, project, publication) => {
            if ("source" in override)
              return publish(actor, project, {
                ...publication,
                source: override.source!,
              });
            return publish(actor, project, {
              ...publication,
              provenance: { ...publication.provenance, ...override },
            });
          },
        );
        const rejected = await post(input);
        expect(rejected.statusCode, rejected.body).toBe(409);
      }
      expect(noPut).not.toHaveBeenCalled();
    } finally {
      publicationSpy.mockRestore();
      noPut.mockRestore();
    }

    const getObject = store.get.bind(store);
    for (const missing of [true, false]) {
      const bad = vi
        .spyOn(store, "get")
        .mockImplementation(async (key, version) => {
          const object = await getObject(key, version);
          if (object && key.includes("/top/")) {
            if (missing) return undefined;
            const bytes = Buffer.from(object.bytes);
            bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
            return { ...object, bytes };
          }
          return object;
        });
      try {
        const rejected = await post(input);
        expect(rejected.statusCode, rejected.body).toBe(503);
      } finally {
        bad.mockRestore();
      }
    }
    const stillCount = async () =>
      (
        await database.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM library_items WHERE project_id=$1 AND kind='still'",
          [projectId],
        )
      ).rows[0]?.count;
    expect(await stillCount()).toBe("0");

    for (const [asset, bytes, key, blue] of [
      [top, TOP, "capture-crop", 0x26],
      [passage, PASSAGE, "passage-crop", 0x55],
    ] as const) {
      const payload = {
        ...input,
        role: asset.role,
        revisionId: asset.revisionId,
        idempotencyKey: key,
      };
      const saved = await post(payload);
      expect(saved.statusCode, saved.body).toBe(201);
      const item = saved.json<{ id: string; sourceId: string }>();
      expect(item.sourceId).toBe(receipt.sourceId);
      expect(item.id).not.toBe(receipt.itemId);
      const assets = root + "/stills/" + item.id + "/assets";
      const manifest = await get(assets);
      expect(manifest.statusCode, manifest.body).toBe(200);
      expect(manifest.json()).toMatchObject({
        assets: {
          original: { width: 2, height: 1 },
          display: { width: 2, height: 1 },
          thumbnail: { width: 2, height: 1 },
        },
        provenance: {
          kind: "page_picture",
          pageUrl: receipt.pageUrl,
          crop,
          capturePicture: {
            captureId: receipt.captureId,
            role: asset.role,
            revisionId: asset.revisionId,
          },
          inputSha256: createHash("sha256").update(bytes).digest("hex"),
        },
      });
      for (const role of ["original", "display", "thumbnail"]) {
        const image = await get(assets + "/" + role);
        expect(image.statusCode, image.body).toBe(200);
        const { data, info } = await sharp(image.rawPayload)
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        expect(info).toMatchObject({ width: 2, height: 1, channels: 4 });
        if (role !== "thumbnail")
          expect(data).toEqual(
            Buffer.from([0xec, 0x99, blue, 0xff, 0x22, 0x99, blue, 0xff]),
          );
      }
      const replay = await post(payload);
      expect(replay.statusCode, replay.body).toBe(201);
      expect(replay.json<{ id: string }>().id).toBe(item.id);
    }
    const sameBytes = second.assets.find((a) => a.role === "top")!;
    expect(sameBytes.sha256).toBe(top.sha256);
    for (const changed of [
      { ...input, crop: { x: 0, y: 0, width: 1, height: 1 } },
      { ...input, role: passage.role, revisionId: passage.revisionId },
      {
        ...input,
        captureId: second.captureId,
        revisionId: sameBytes.revisionId,
      },
    ]) {
      const conflict = await post(changed);
      expect(conflict.statusCode, conflict.body).toBe(409);
    }
    expect(await stillCount()).toBe("2");
    expect((await get(capturePath)).json()).toEqual(originalCapture.json());
    expect((await get(quotePath)).json()).toEqual(originalQuote.json());
    for (const [asset, bytes] of [
      [top, TOP],
      [passage, PASSAGE],
    ] as const) {
      const image = await get(
        capturePath +
          "/assets/" +
          asset.role +
          "?revisionId=" +
          asset.revisionId,
      );
      expect(image.rawPayload).toEqual(bytes);
    }
    expect(publicStillReader).not.toHaveBeenCalled();

    // A capture disappearing after output storage must not publish a child.
    const put = store.put.bind(store);
    let removed = false;
    const write = vi.spyOn(store, "put").mockImplementation(async (object) => {
      const saved = await put(object);
      if (!removed) {
        removed = true;
        await database.query(
          "DELETE FROM extension_capture_assets WHERE project_id=$1 AND capture_id=$2 AND role='top'",
          [projectId, second.captureId],
        );
      }
      return saved;
    });
    try {
      const failed = await post({
        ...input,
        captureId: second.captureId,
        revisionId: sameBytes.revisionId,
        idempotencyKey: "race",
      });
      expect(failed.statusCode, failed.body).toBe(409);
      expect(removed).toBe(true);
      expect(await stillCount()).toBe("2");
    } finally {
      write.mockRestore();
    }
  });

  it("repairs missing pictures on the original quote and preserves existing revisions on retry", async () => {
    const owner = await register("repair owner");
    const projectId = await createProject(owner);
    const input = captureBody(crypto.randomUUID());
    const post = (payload: object) =>
      cloud.inject({
        method: "POST",
        url: `/api/projects/${projectId}/extension-captures`,
        headers: auth(owner),
        payload,
      });
    const original = await post({
      ...input,
      passage: undefined,
      quote: { text: input.quote.text },
    });
    expect(original.statusCode).toBe(201);
    const receipt = original.json();
    expect(receipt.missingPictures).toEqual(["passage"]);
    const repair = {
      ...input,
      requestId: crypto.randomUUID(),
      repairCaptureId: receipt.captureId,
    };
    expect(
      (await post({ ...repair, quote: { text: "other passage" } })).statusCode,
    ).toBe(409);
    const saved = await post(repair);
    expect(saved.statusCode, saved.body).toBe(201);
    const result = saved.json();
    expect(result).toMatchObject({
      captureId: receipt.captureId,
      itemId: receipt.itemId,
      sourceId: receipt.sourceId,
      missingPictures: [],
    });
    expect(result.assets).toContainEqual(receipt.assets[0]);
    expect(result.assets).toHaveLength(2);
    expect((await post(repair)).json()).toEqual(result);
    const item = await cloud.inject({
      method: "GET",
      url: `/api/projects/${projectId}/items/${receipt.itemId}`,
      headers: auth(owner),
    });
    expect(item.json().content.highlight).toEqual(input.quote.highlight);
  });

  it("refuses a repair that would replace an edited highlight without adding assets", async () => {
    const owner = await register("repair original");
    const editor = await register("repair editor");
    const projectId = await createProject(owner);
    const base = `/api/projects/${projectId}`;
    await inviteAndAcceptHttpFixtureMember(
      fixtureHttpRequest(cloud, auth(owner)),
      fixtureHttpRequest(cloud, auth(editor)),
      base,
      "editor",
    );
    const input = captureBody(crypto.randomUUID());
    const post = (payload: object) =>
      cloud.inject({
        method: "POST",
        url: base + "/extension-captures",
        headers: auth(owner),
        payload,
      });
    const original = await post({
      ...input,
      passage: undefined,
      quote: { text: input.quote.text },
    });
    expect(original.statusCode, original.body).toBe(201);
    const receipt = original.json();
    const itemUrl = base + "/items/" + receipt.itemId;
    const changedHighlight = {
      rectangles: [{ x: 0, y: 0, width: 0.25, height: 1 }],
    };
    const edit = await cloud.inject({
      method: "PATCH",
      url: itemUrl,
      headers: auth(editor),
      payload: {
        expectedVersion: 1,
        content: { ...input.quote, highlight: changedHighlight },
      },
    });
    expect(edit.statusCode, edit.body).toBe(200);
    const assetsBefore = await database.query(
      "SELECT * FROM extension_capture_assets WHERE capture_id=$1 ORDER BY role",
      [receipt.captureId],
    );
    const repair = await post({
      ...input,
      requestId: crypto.randomUUID(),
      repairCaptureId: receipt.captureId,
    });
    expect(repair.statusCode, repair.body).toBe(409);
    expect(repair.body).toContain("repair editor");
    expect(
      await database.query(
        "SELECT * FROM extension_capture_assets WHERE capture_id=$1 ORDER BY role",
        [receipt.captureId],
      ),
    ).toEqual(assetsBefore);
    const item = await cloud.inject({
      method: "GET",
      url: itemUrl,
      headers: auth(owner),
    });
    expect(item.json()).toEqual(edit.json());
  });

  it("keeps page/audio captures itemless, reuses page sources, and denies outsiders", async () => {
    const owner = await register("page owner");
    const outsider = await register("page outsider");
    const projectId = await createProject(owner);
    const researcher = await register("Page researcher");
    await inviteAndAcceptHttpFixtureMember(
      fixtureHttpRequest(cloud, auth(owner)),
      fixtureHttpRequest(cloud, auth(researcher)),
      `/api/projects/${projectId}`,
      "researcher",
    );
    const pageId = crypto.randomUUID();
    const page = await cloud.inject({
      method: "POST",
      url: `/api/projects/${projectId}/extension-captures`,
      headers: auth(owner),
      payload: {
        kind: "page",
        requestId: pageId,
        url: "https://fixture.example/article?utm_campaign=one",
        metadata: { title: "Page" },
        articleText: "Visible article text",
        top: { data: TOP.toString("base64"), width: 4, height: 2 },
      },
    });
    expect(page.statusCode, page.body).toBe(201);
    const pageReceipt = page.json<{ sourceId: string; itemId?: string }>();
    expect(pageReceipt.itemId).toBeUndefined();
    expect(page.json().sourceDisposition).toBe("created");

    const repeated = captureBody(
      crypto.randomUUID(),
      "https://fixture.example/article?utm_campaign=two",
    );
    repeated.metadata.url = "https://fixture.example/article";
    const quote = await cloud.inject({
      method: "POST",
      url: `/api/projects/${projectId}/extension-captures`,
      headers: auth(researcher),
      payload: repeated,
    });
    expect(quote.statusCode, quote.body).toBe(201);
    expect(quote.json().sourceDisposition).toBe("reused");
    const replay = await cloud.inject({
      method: "POST",
      url: `/api/projects/${projectId}/extension-captures`,
      headers: auth(researcher),
      payload: repeated,
    });
    expect(replay.json()).toEqual(quote.json());
    expect(quote.json<{ sourceId: string }>().sourceId).toBe(
      pageReceipt.sourceId,
    );

    const audio = await cloud.inject({
      method: "POST",
      url: `/api/projects/${projectId}/extension-captures`,
      headers: auth(owner),
      payload: {
        kind: "audio",
        requestId: crypto.randomUUID(),
        url: "https://media.fixture.example/interview.mp3",
        pageUrl: "https://fixture.example/article",
        title: "Interview audio",
      },
    });
    expect(audio.statusCode, audio.body).toBe(201);
    expect(audio.json<{ itemId?: string }>().itemId).toBeUndefined();
    const audioSourceId = audio.json<{ sourceId: string }>().sourceId;
    for (const sourceId of [pageReceipt.sourceId, audioSourceId]) {
      const response = await cloud.inject({
        url: `/api/projects/${projectId}/sources/${sourceId}`,
        headers: auth(researcher),
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ addedBy: owner });
    }
    expect(
      (
        await database.query(
          "SELECT added_by FROM library_sources WHERE project_id=$1",
          [projectId],
        )
      ).rows,
    ).toEqual([{ added_by: owner }, { added_by: owner }]);

    const denied = await cloud.inject({
      method: "GET",
      url: `/api/projects/${projectId}/extension-captures/${pageId}`,
      headers: auth(outsider),
    });
    expect(denied.statusCode, denied.body).toBe(403);
  });

  it("keeps the source and quote invisible until both pinned images verify, then permits retry", async () => {
    const owner = await register("Retry fixture");
    const projectId = await createProject(owner);
    const requestId = crypto.randomUUID();
    const payload = captureBody(requestId);
    const url = `/api/projects/${projectId}/extension-captures`;
    const get = store.get.bind(store);
    const mock = vi
      .spyOn(store, "get")
      .mockImplementation(async (key, versionId) => {
        const object = await get(key, versionId);
        if (object && versionId && key.includes("/passage/"))
          return { ...object, bytes: TOP };
        return object;
      });
    try {
      expect(
        (
          await cloud.inject({
            method: "POST",
            url,
            headers: auth(owner),
            payload,
          })
        ).statusCode,
      ).toBe(503);
    } finally {
      mock.mockRestore();
    }
    for (const table of [
      "library_sources",
      "library_items",
      "extension_captures",
      "extension_capture_assets",
    ]) {
      expect(
        (
          await database.query(`SELECT 1 FROM ${table} WHERE project_id=$1`, [
            projectId,
          ])
        ).rows,
      ).toEqual([]);
    }
    const saved = await cloud.inject({
      method: "POST",
      url,
      headers: auth(owner),
      payload,
    });
    expect(saved.statusCode, saved.body).toBe(201);
    for (const [role, expected] of [
      ["top", TOP],
      ["passage", PASSAGE],
    ] as const) {
      const read = await cloud.inject({
        method: "GET",
        url: `${url}/${requestId}/assets/${role}`,
        headers: auth(owner),
      });
      expect(read.rawPayload).toEqual(expected);
    }
  });
  it("rejects mismatched PNG dimensions before creating catalog rows", async () => {
    const owner = await register("invalid capture owner");
    const projectId = await createProject(owner);
    const response = await cloud.inject({
      method: "POST",
      url: `/api/projects/${projectId}/extension-captures`,
      headers: auth(owner),
      payload: {
        kind: "page",
        requestId: crypto.randomUUID(),
        url: "https://fixture.example/invalid",
        metadata: {},
        top: { data: TOP.toString("base64"), width: 5, height: 2 },
      },
    });
    expect(response.statusCode, response.body).toBe(400);
    const captures = await database.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM extension_captures WHERE project_id=$1",
      [projectId],
    );
    expect(captures.rows[0]?.count).toBe("0");
  });
});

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
