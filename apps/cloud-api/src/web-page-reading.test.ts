import Fastify from "fastify";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { registerWebPageReading } from "./web-page-reading.ts";
import type { CloudApiDependencies } from "./app.ts";
import {
  LibrarySourceSchema,
  type LibrarySource,
} from "@research-video/contracts";

const projectId = "11111111-1111-4111-8111-111111111111";
const sourceId = "22222222-2222-4222-8222-222222222222";
const userId = "33333333-3333-4333-8333-333333333333";
const url = "https://fixture.example/story";
const base = `/api/projects/${projectId}/sources/${sourceId}`;
const article =
  "<html><head><title>New title</title></head><body><article><p>Generated article text for a local fixture. The researchers recorded their observations and checked them against their notes.</p></article></body></html>";

describe("same-source page retry route", () => {
  it("admits only a current failed source and updates extraction without altering its citation", async () => {
    const source = LibrarySourceSchema.parse({
      projectId,
      id: sourceId,
      version: 2,
      kind: "web_page",
      bibliography: { title: { value: "Confirmed title", state: "confirmed" } },
      details: {
        submittedUrl: url,
        extraction: { status: "failed", reason: "blocked" },
      },
    });
    const actor = { userId, externalSubject: "fixture" };
    const authorizeSourceWrite = vi.fn(async () => {});
    const getSource = vi.fn(async (): Promise<LibrarySource> => source);
    const updateSource = vi.fn(async () => ({ ...source, version: 3 }));
    const publicPageReader = vi.fn(async () => ({
      status: 200,
      headers: { "content-type": "text/html" },
      body: Buffer.from(article),
      finalUrl: url,
      redactedFinalUrl: url,
      trace: {
        actualConnectionCount: 0,
        dnsAdmissions: [],
        peerConnections: [],
        redirectChain: [],
        tls: {
          availability: "not_applicable",
          protocol: null,
          cipherSuite: null,
          unavailableReason: null,
        },
      },
    }));
    const app = Fastify();
    registerWebPageReading(app, {
      authenticate: async () => actor,
      catalog: { authorizeSourceWrite, library: { getSource, updateSource } },
      publicPageReader,
    } as unknown as CloudApiDependencies);
    try {
      const attempt = (expectedVersion: number) =>
        app.inject({
          method: "POST",
          url: base + "/retry-reading",
          payload: { expectedVersion },
        });
      expect((await attempt(1)).statusCode).toBe(409);
      expect(publicPageReader).not.toHaveBeenCalled();
      authorizeSourceWrite.mockRejectedValueOnce(
        Object.assign(new Error("Denied"), { statusCode: 403 }),
      );
      expect((await attempt(2)).statusCode).toBe(403);
      expect(publicPageReader).not.toHaveBeenCalled();
      getSource.mockResolvedValueOnce(
        LibrarySourceSchema.parse({
          ...source,
          details: {
            submittedUrl: url,
            extraction: { status: "ready", text: "Already read." },
          },
        }),
      );
      expect((await attempt(2)).statusCode).toBe(409);
      getSource.mockResolvedValueOnce(
        LibrarySourceSchema.parse({
          ...source,
          details: { extraction: { status: "failed", reason: "blocked" } },
        }),
      );
      expect((await attempt(2)).statusCode).toBe(409);
      expect(publicPageReader).not.toHaveBeenCalled();
      expect(updateSource).not.toHaveBeenCalled();
      expect((await attempt(2)).statusCode).toBe(200);
      expect(publicPageReader).toHaveBeenCalledWith(url);
      expect(updateSource).toHaveBeenCalledWith(actor, projectId, sourceId, {
        expectedVersion: 2,
        details: {
          submittedUrl: url,
          extraction: {
            status: "ready",
            text: expect.stringContaining("Generated article text"),
          },
        },
      });
    } finally {
      await app.close();
    }
  });
});

describe("version-bound article images", () => {
  it("authorizes the saved reference before download and rechecks access and version before returning raster bytes", async () => {
    const imageUrl = "https://fixture.example/picture.png";
    const source = LibrarySourceSchema.parse({
      projectId,
      id: sourceId,
      version: 2,
      kind: "web_page",
      bibliography: {},
      details: {
        extraction: {
          status: "ready",
          text: "Generated article text.",
          images: [{ url: imageUrl, caption: "Fixture", after: 12 }],
        },
      },
    });
    const actor = { userId, externalSubject: "fixture" };
    const denied = Object.assign(new Error("Denied"), { statusCode: 403 });
    const getSource = vi.fn(async () => source);
    const authenticate = vi.fn(async () => actor);
    const bytes = await sharp({
      create: { width: 4, height: 2, channels: 3, background: "#ffcc00" },
    })
      .png()
      .toBuffer();
    const publicStillReader = vi.fn(async () => ({
      bytes,
      finalUrl: imageUrl,
    }));
    const app = Fastify();
    registerWebPageReading(app, {
      authenticate,
      catalog: { library: { getSource } },
      publicStillReader,
    } as unknown as CloudApiDependencies);
    try {
      const image = (version = 2, index = 0) =>
        app.inject({
          method: "GET",
          url: base + "/article-images/" + version + "/" + index,
        });
      authenticate.mockRejectedValueOnce(denied);
      expect((await image()).statusCode).toBe(403);
      getSource.mockRejectedValueOnce(denied);
      expect((await image()).statusCode).toBe(403);
      expect((await image(1)).statusCode).toBe(404);
      expect((await image(2, 1)).statusCode).toBe(404);
      expect(publicStillReader).not.toHaveBeenCalled();
      getSource.mockResolvedValueOnce(source).mockRejectedValueOnce(denied);
      expect((await image()).statusCode).toBe(403);
      getSource
        .mockResolvedValueOnce(source)
        .mockResolvedValueOnce({ ...source, version: 3 });
      expect((await image()).statusCode).toBe(409);
      const result = await image();
      expect(result.statusCode).toBe(200);
      expect(result.headers["cache-control"]).toBe("private, no-store");
      expect(result.headers["x-content-type-options"]).toBe("nosniff");
      expect(result.headers["content-type"]).toBe("image/webp");
      expect(await sharp(result.rawPayload).metadata()).toMatchObject({
        width: 4,
        height: 2,
        format: "webp",
      });
      expect(publicStillReader).toHaveBeenCalledWith(imageUrl, userId);
      expect(getSource).toHaveBeenCalledWith(actor, projectId, sourceId);
    } finally {
      await app.close();
    }
  });
});
