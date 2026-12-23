import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import {
  CreateSourceRequestSchema,
  StillUploadSchema,
} from "@research-video/contracts";
import {
  CaptureDenied,
  type GuardedResponse,
  type PublicEgressGuard,
} from "@research-video/providers/public-egress";
import { MAX_STILL_BYTES } from "@research-video/media/still-images";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { authenticateDevBearer, createCloudApi } from "./app.ts";
import { createPublicStillReader, publishKeptStill } from "./still-import.ts";

const url = "https://images.example.org/start.png";
const finalUrl = "https://images.example.org/final.png";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGMQ0bABIgYIBQAMjgHhvJ622QAAAABJRU5ErkJggg==",
  "base64",
);
const otherPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGNwC4gCIgYIBQAZ/gPBRxYt5wAAAABJRU5ErkJggg==",
  "base64",
);

function response(status = 200): GuardedResponse {
  return {
    status,
    headers: { "content-type": "image/png" },
    body: png,
    finalUrl,
    redactedFinalUrl: finalUrl,
    trace: {
      dnsAdmissions: [],
      peerConnections: [],
      redirectChain: [],
      actualConnectionCount: 0,
      tls: {
        availability: "unavailable",
        protocol: null,
        cipher: null,
        peerCertificateSha256: null,
        unavailableReason: "Synthetic adapter response",
      },
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("public still reader", () => {
  it("returns the exact bytes and resolved URL using GET and an abort signal", async () => {
    vi.useFakeTimers();
    const fetch = vi
      .fn<PublicEgressGuard["fetch"]>()
      .mockResolvedValue(response());
    const read = createPublicStillReader({ fetch });
    const result = await read(url);
    expect(result).toEqual({ bytes: png, finalUrl });
    expect(result.bytes).toBe(png);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      url,
      "GET",
      expect.any(AbortSignal),
    );
    expect(fetch.mock.calls[0]?.[2]?.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects non-200 responses and releases admission after failures", async () => {
    vi.useFakeTimers();
    const failure = new Error("Synthetic transport failure");
    const fetch = vi
      .fn<PublicEgressGuard["fetch"]>()
      .mockResolvedValueOnce(response(206))
      .mockResolvedValueOnce(response(404))
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(response());
    const read = createPublicStillReader({ fetch });
    await expect(read(url)).rejects.toMatchObject({ statusCode: 422 });
    await expect(read(url)).rejects.toMatchObject({ statusCode: 422 });
    await expect(read(url)).rejects.toBe(failure);
    expect(await read(url)).toEqual({ bytes: png, finalUrl });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps timed-out downloads admitted until their underlying work settles", async () => {
    vi.useFakeTimers();
    // The limit people really get: four at once, whoever starts them.
    const downloads = Array.from({ length: 4 }, () =>
      deferred<GuardedResponse>(),
    );
    const [first, ...others] = downloads;
    const fetch = vi
      .fn<PublicEgressGuard["fetch"]>()
      .mockResolvedValue(response());
    for (const download of downloads)
      fetch.mockReturnValueOnce(download.promise);
    const read = createPublicStillReader({ fetch });
    const pending = downloads.map(() => read(url));
    const rejected = Promise.all(
      pending.map((p) =>
        expect(p).rejects.toMatchObject({
          statusCode: 504,
          code: "still_import_failed",
        }),
      ),
    );
    // Observe the rejections even if an earlier admission assertion fails.
    void rejected.catch(() => {});
    try {
      await expect(read(url)).rejects.toMatchObject({ statusCode: 429 });
      expect(fetch).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(11_999);
      expect(fetch.mock.calls.map((call) => call[2]?.aborted)).toEqual(
        downloads.map(() => false),
      );
      await vi.advanceTimersByTimeAsync(1);
      await rejected;
      expect(fetch.mock.calls.map((call) => call[2]?.aborted)).toEqual(
        downloads.map(() => true),
      );
      expect(vi.getTimerCount()).toBe(0);
      await expect(read(url)).rejects.toMatchObject({ statusCode: 429 });
      expect(fetch).toHaveBeenCalledTimes(4);
      first!.resolve(response());
      await first!.promise;
      expect(await read(url)).toEqual({ bytes: png, finalUrl });
      for (const other of others)
        other.reject(new Error("Late transport failure"));
      await Promise.allSettled(others.map((other) => other.promise));
      expect(await Promise.all(downloads.map(() => read(url)))).toEqual(
        downloads.map(() => ({ bytes: png, finalUrl })),
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      for (const download of downloads) download.resolve(response());
      await vi.runAllTimersAsync();
      await Promise.allSettled([...pending, rejected]);
    }
  });
});

async function fixture() {
  const db = await createMigratedCloudTestDatabase();
  try {
    const catalog = new SharedProjectCatalog(
      db,
      new MemoryTranscriptObjectStore(),
    );
    const owner = {
      userId: randomUUID(),
      externalSubject: "fixture:still-import-owner",
    };
    await catalog.registerUser(owner, "Owner", "direct_still_owner");
    const project = await catalog.createProject(owner, {
      name: "Direct stills",
      kind: "shared",
    });
    const reader = vi.fn(async (_url: string) => ({ bytes: png, finalUrl }));
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
      publicStillReader: reader,
    });
    return { db, catalog, owner, projectId: project.id, reader, app };
  } catch (error) {
    await db.close();
    throw error;
  }
}

const metadata = StillUploadSchema.parse({
  idempotencyKey: "direct-still",
  title: "Generated fixture",
  credit: "Fixture photographer",
  altText: "Two by two synthetic pixels",
  topics: ["Research"],
});
const provenance = {
  kind: "url" as const,
  sourceUrl: url,
  resolvedUrl: finalUrl,
};

describe("direct still publication (migrated catalog)", () => {
  it("retains one publication on identical replay, refuses divergence, and reads exact private bytes", async () => {
    const { db, catalog, owner, projectId, app } = await fixture();
    try {
      const publish = () =>
        publishKeptStill(catalog, owner, projectId, metadata, png, provenance);
      const first = await publish();
      const replay = await publish();
      expect(replay).toEqual(first);
      await expect(
        publishKeptStill(
          catalog,
          owner,
          projectId,
          { ...metadata, title: "Different" },
          png,
          provenance,
        ),
      ).rejects.toMatchObject({ statusCode: 409 });
      await expect(
        publishKeptStill(
          catalog,
          owner,
          projectId,
          metadata,
          otherPng,
          provenance,
        ),
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(
        (
          await db.query(
            "SELECT id, source_id FROM library_items WHERE project_id=$1",
            [projectId],
          )
        ).rows,
      ).toEqual([{ id: first.id, source_id: first.sourceId }]);
      expect(
        (
          await db.query("SELECT id FROM library_sources WHERE project_id=$1", [
            projectId,
          ])
        ).rows,
      ).toEqual([{ id: first.sourceId }]);
      expect(
        (
          await db.query(
            "SELECT role FROM library_still_assets WHERE project_id=$1 AND item_id=$2 ORDER BY role",
            [projectId, first.id],
          )
        ).rows,
      ).toEqual([
        { role: "display" },
        { role: "original" },
        { role: "thumbnail" },
      ]);
      const source = await catalog.library.getSource(
        owner,
        projectId,
        first.sourceId,
      );
      expect(source).toMatchObject({
        kind: "image",
        bibliography: {
          title: { value: metadata.title, state: "confirmed" },
          credit: { value: metadata.credit, state: "confirmed" },
          url: { value: url, state: "confirmed" },
        },
        details: {
          originalUrl: url,
          altText: metadata.altText,
          width: 2,
          height: 2,
        },
      });
      const manifest = await catalog.library.getStillManifest(
        owner,
        projectId,
        first.id,
      );
      const sha256 = createHash("sha256").update(png).digest("hex");
      expect(manifest).toMatchObject({
        assets: {
          original: {
            sha256,
            byteCount: png.length,
            mimeType: "image/png",
            width: 2,
            height: 2,
          },
        },
        provenance: {
          ...provenance,
          inputSha256: sha256,
          altText: metadata.altText,
        },
      });
      const result = await app.inject({
        url: `/api/projects/${projectId}/stills/${first.id}/assets/original`,
        headers: {
          authorization: `Bearer ${owner.userId}|${owner.externalSubject}`,
        },
      });
      expect(result.statusCode).toBe(200);
      expect(result.rawPayload).toEqual(png);
      expect(result.headers).toMatchObject({
        "content-type": "image/png",
        "cache-control": "private, no-store",
        "content-disposition": "attachment",
        "x-content-type-options": "nosniff",
      });
    } finally {
      await app.close();
      await db.close();
    }
  });

  it("rejects invalid/oversize input before publication and retains an explicitly chosen source", async () => {
    const { db, catalog, owner, projectId, app } = await fixture();
    try {
      await expect(
        publishKeptStill(
          catalog,
          owner,
          projectId,
          metadata,
          Buffer.from("not an image"),
          provenance,
        ),
      ).rejects.toMatchObject({ statusCode: 400 });
      await expect(
        publishKeptStill(
          catalog,
          owner,
          projectId,
          metadata,
          Buffer.alloc(MAX_STILL_BYTES + 1),
          provenance,
        ),
      ).rejects.toMatchObject({ statusCode: 413 });
      for (const table of [
        "library_sources",
        "library_items",
        "library_still_assets",
      ]) {
        expect(
          (
            await db.query(`SELECT * FROM ${table} WHERE project_id=$1`, [
              projectId,
            ])
          ).rows,
        ).toEqual([]);
      }
      const source = await catalog.library.createSource(
        owner,
        projectId,
        CreateSourceRequestSchema.parse({
          kind: "web_page",
          bibliography: { url: { value: url, state: "confirmed" } },
        }),
      );
      const crop = { x: 0, y: 0, width: 0.5, height: 1 };
      const pageProvenance = {
        kind: "page_picture" as const,
        pageUrl: url,
        crop,
      };
      const kept = await publishKeptStill(
        catalog,
        owner,
        projectId,
        metadata,
        png,
        pageProvenance,
        source.id,
      );
      expect(kept.sourceId).toBe(source.id);
      expect(
        (
          await db.query("SELECT id FROM library_sources WHERE project_id=$1", [
            projectId,
          ])
        ).rows,
      ).toEqual([{ id: source.id }]);
      expect(
        (await catalog.library.getStillManifest(owner, projectId, kept.id))
          .provenance,
      ).toMatchObject(pageProvenance);
    } finally {
      await app.close();
      await db.close();
    }
  });

  it("refuses unknown and unpublished originals and maps egress denials without publishing", async () => {
    const { db, catalog, owner, projectId, reader, app } = await fixture();
    const headers = {
      authorization: `Bearer ${owner.userId}|${owner.externalSubject}`,
    };
    const base = `/api/projects/${projectId}/stills`;
    try {
      const unknown = randomUUID();
      for (const suffix of ["assets", "assets/original"]) {
        const missing = await app.inject({
          url: `${base}/${unknown}/${suffix}`,
          headers,
        });
        expect(missing.statusCode).toBe(404);
      }
      const source = await catalog.library.createSource(
        owner,
        projectId,
        CreateSourceRequestSchema.parse({
          kind: "offline",
          details: { subtype: "other" },
        }),
      );
      const legacy = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/items`,
        headers,
        payload: {
          kind: "still",
          sourceId: source.id,
          content: { title: "Legacy" },
        },
      });
      expect(legacy.statusCode).toBe(201);
      const original = await app.inject({
        url: `${base}/${legacy.json<{ id: string }>().id}/assets/original`,
        headers,
      });
      expect(original.statusCode).toBe(404);
      reader.mockRejectedValueOnce(
        new CaptureDenied(
          "response_too_large",
          "Synthetic response too large",
          "response",
        ),
      );
      const oversized = await app.inject({
        method: "POST",
        url: `${base}/from-url`,
        headers,
        payload: { ...metadata, url },
      });
      expect(oversized.statusCode).toBe(413);
      reader.mockResolvedValueOnce({
        bytes: png,
        finalUrl: "http://127.0.0.1/private",
      });
      const redirect = await app.inject({
        method: "POST",
        url: `${base}/from-url`,
        headers,
        payload: { ...metadata, url },
      });
      expect(redirect.statusCode).toBe(400);
      expect(reader).toHaveBeenCalledTimes(2);
      expect(
        (
          await db.query("SELECT id FROM library_items WHERE project_id=$1", [
            projectId,
          ])
        ).rows,
      ).toEqual([{ id: legacy.json<{ id: string }>().id }]);
      expect(
        (
          await db.query("SELECT id FROM library_sources WHERE project_id=$1", [
            projectId,
          ])
        ).rows,
      ).toEqual([{ id: source.id }]);
      expect(
        (
          await db.query(
            "SELECT role FROM library_still_assets WHERE project_id=$1",
            [projectId],
          )
        ).rows,
      ).toEqual([]);
    } finally {
      await app.close();
      await db.close();
    }
  });
});
