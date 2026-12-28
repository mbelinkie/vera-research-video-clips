import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { RetryWebPageRequestSchema } from "@research-video/contracts";
import {
  CatalogConflictError,
  CatalogNotFoundError,
} from "@research-video/catalog";
import {
  buildWebPageSource,
  createPublicPageReader,
} from "@research-video/providers/web-page-reader";
import { prepareStill } from "@research-video/media/still-images";
import { createPublicStillReader } from "./still-import.ts";
import type { CloudApiDependencies } from "./app.ts";
import { InFlightLimit, usageLimits } from "./usage-limits.ts";

const params = z.object({ projectId: z.uuid(), sourceId: z.uuid() });
const base = "/api/projects/:projectId/sources/:sourceId";
export type PublicPageReader = ReturnType<typeof createPublicPageReader>;

export function registerWebPageReading(
  app: FastifyInstance,
  dependencies: CloudApiDependencies,
) {
  const { catalog, authenticate } = dependencies;
  const read = dependencies.publicPageReader ?? createPublicPageReader();
  const readImage = dependencies.publicStillReader ?? createPublicStillReader();
  const slots = new InFlightLimit();
  app.post(`${base}/retry-reading`, async (request, reply) => {
    const { projectId, sourceId } = params.parse(request.params);
    const { expectedVersion } = RetryWebPageRequestSchema.parse(request.body);
    const actor = await authenticate(request);
    await catalog.authorizeSourceWrite(actor, projectId);
    const source = await catalog.library.getSource(actor, projectId, sourceId);
    if (
      source.version !== expectedVersion ||
      source.kind !== "web_page" ||
      !("extraction" in source.details) ||
      source.details.extraction?.status !== "failed"
    )
      throw new CatalogConflictError(
        "Only the current unreadable web page can be read again. Reload the source.",
      );
    const url =
      source.bibliography.url?.value ??
      ("submittedUrl" in source.details
        ? source.details.submittedUrl
        : undefined);
    if (!url)
      throw new CatalogConflictError(
        "No web address was saved for this source.",
      );
    const result = await buildWebPageSource({ mode: "public_url", url }, read);
    if (
      result.kind !== "web_page" ||
      !("extraction" in result.details) ||
      !result.details.extraction
    )
      throw new Error("The reader did not return an extraction result.");
    // Recheck permission and version atomically, without replacing bibliography,
    // source identity, logged quotes, page captures, or existing saved metadata.
    const saved = await catalog.library.updateSource(
      actor,
      projectId,
      sourceId,
      {
        expectedVersion,
        details: { ...source.details, extraction: result.details.extraction },
      },
    );
    return reply.header("Cache-Control", "private, no-store").send(saved);
  });
  app.get(`${base}/article-images/:version/:index`, async (request, reply) => {
    const { projectId, sourceId, version, index } = params
      .extend({
        version: z.coerce.number().int().positive(),
        index: z.coerce.number().int().min(0).max(7),
      })
      .parse(request.params);
    const actor = await authenticate(request);
    const source = await catalog.library.getSource(actor, projectId, sourceId);
    const extraction =
      "extraction" in source.details ? source.details.extraction : undefined;
    const image = extraction?.status === "ready" && extraction.images?.[index];
    if (source.kind !== "web_page" || source.version !== version || !image)
      throw new CatalogNotFoundError("Article image not found.");
    const release = slots.enter([
      ["total", usageLimits.media.total],
      [`person:${actor.userId}`, usageLimits.media.perPerson],
      [`project:${projectId}`, usageLimits.media.perProject],
    ]);
    if (typeof release === "string")
      throw Object.assign(
        new Error("Other images are being loaded. Try again shortly."),
        { statusCode: 429 },
      );
    try {
      const { bytes } = await readImage(image.url, actor.userId);
      const { display } = await prepareStill(bytes);
      // Re-admit after the guarded network and decode work.
      const current = await catalog.library.getSource(
        actor,
        projectId,
        sourceId,
      );
      if (current.version !== version)
        throw new CatalogConflictError("The source changed. Reload it.");
      return reply
        .header("Cache-Control", "private, no-store")
        .header("X-Content-Type-Options", "nosniff")
        .type(display.mimeType)
        .send(display.bytes);
    } finally {
      release();
    }
  });
}
