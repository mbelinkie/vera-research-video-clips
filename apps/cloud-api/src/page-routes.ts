import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  CreatePageRequestSchema,
  DiscardPendingPageCaptureSchema,
  EditPageRequestSchema,
  PageListQuerySchema,
  PageRevisionQuerySchema,
  PreparePageRefreshSchema,
  RefreshPageRequestSchema,
  SetPendingPageCaptureSchema,
} from "@research-video/contracts/page-library";
import {
  InvalidStillImage,
  prepareStill,
} from "@research-video/media/still-images";
import type { CloudApiDependencies } from "./app.ts";
import { mediaSlots } from "./usage-control.ts";

const root = "/api/projects/:projectId";
const Project = z.object({ projectId: z.uuid() });
const Source = Project.extend({ sourceId: z.uuid() });
const SourcePageQuery = z.object({
  includeCaptureMetadata: z.literal("1").optional(),
});
const Page = Project.extend({ pageId: z.uuid() });
const Review = Page.extend({ reviewId: z.uuid() });
const Revision = Page.extend({
  revision: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const PdfRepresentationQuery = z.strictObject({
  revisionHash: Digest,
  manifestDigest: Digest,
});
const PdfArtifact = Revision.extend({ artifactId: z.uuid() });
const Capture = z.strictObject({
  expectedSourceVersion: z.number().int().positive().max(2147483647),
  // An explicit author assertion of intended extent, not proof of actual full-page coverage.
  extent: z.literal("confirmed_page_picture"),
  pngBase64: z
    .string()
    .min(4)
    .max(28 * 1024 * 1024)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/u),
});
export function registerPageRoutes(
  app: FastifyInstance,
  { catalog, authenticate, pageEvidenceProvider }: CloudApiDependencies,
) {
  const lib = catalog.library;
  const enterSlot = mediaSlots();
  app.post(
    root + "/sources/:sourceId/page-captures",
    {
      bodyLimit: 29 * 1024 * 1024,
      onRequest: async (request) => {
        const { projectId } = Source.parse(request.params);
        const actor = await authenticate(request);
        await catalog.authorizeSourceWrite(actor, projectId);
        if (!enterSlot(request, actor.userId, projectId))
          throw Object.assign(
            new Error("Other captures are saving. Try again shortly."),
            { statusCode: 429, code: "captures_busy" },
          );
      },
    },
    async (request, reply) => {
      const { projectId, sourceId } = Source.parse(request.params);
      const actor = await authenticate(request);
      const body = Capture.parse(request.body);
      const bytes = Buffer.from(body.pngBase64, "base64");
      if (bytes.toString("base64") !== body.pngBase64)
        throw new z.ZodError([
          {
            code: "custom",
            path: ["pngBase64"],
            message: "Invalid canonical base64.",
          },
        ]);
      let image;
      try {
        image = (await prepareStill(bytes)).original;
      } catch (error) {
        if (error instanceof InvalidStillImage)
          throw new z.ZodError([
            { code: "custom", path: ["pngBase64"], message: error.message },
          ]);
        throw error;
      }
      if (image.mimeType !== "image/png")
        throw new z.ZodError([
          { code: "custom", path: ["pngBase64"], message: "Expected PNG." },
        ]);
      return reply
        .code(201)
        .header("cache-control", "private, no-store")
        .send(
          await lib.retainPageCapture(
            actor,
            projectId,
            sourceId,
            body.expectedSourceVersion,
            {
              bytes: image.bytes,
              width: image.width,
              height: image.height,
              intendedPageExtent: true,
            },
          ),
        );
    },
  );
  app.post(root + "/sources/:sourceId/page", async (request, reply) => {
    const { projectId, sourceId } = Source.parse(request.params);
    return reply
      .code(201)
      .header("cache-control", "private, no-store")
      .send(
        await lib.createPage(
          await authenticate(request),
          projectId,
          sourceId,
          CreatePageRequestSchema.parse(request.body),
        ),
      );
  });
  app.get(root + "/sources/:sourceId/page", async (request, reply) => {
    const { projectId, sourceId } = Source.parse(request.params);
    reply.header("cache-control", "private, no-store");
    const actor = await authenticate(request);
    const query = SourcePageQuery.parse(request.query);
    if (query.includeCaptureMetadata === "1")
      return lib.getSourcePageWithCaptureMetadata(actor, projectId, sourceId);
    const pages = await lib.listPages(actor, projectId, {
      sourceId,
      limit: 1,
    });
    return pages[0] ?? null;
  });
  app.get(root + "/pages", async (request, reply) => {
    const { projectId } = Project.parse(request.params);
    reply.header("cache-control", "private, no-store");
    return lib.listPages(
      await authenticate(request),
      projectId,
      PageListQuerySchema.parse(request.query),
    );
  });
  app.get(root + "/pages/:pageId", async (request, reply) => {
    const { projectId, pageId } = Page.parse(request.params);
    reply.header("cache-control", "private, no-store");
    return lib.getPage(await authenticate(request), projectId, pageId);
  });
  app.get(
    root + "/pages/:pageId/revisions/:revision",
    async (request, reply) => {
      const { projectId, pageId, revision } = Revision.parse(request.params);
      reply.header("cache-control", "private, no-store");
      return lib.getPageRevision(
        await authenticate(request),
        projectId,
        pageId,
        revision,
        PageRevisionQuerySchema.parse(request.query).revisionHash,
      );
    },
  );
  app.get(
    root + "/pages/:pageId/revisions/:revision/raster",
    async (request, reply) => {
      const { projectId, pageId, revision } = Revision.parse(request.params);
      const object = await lib.getPageRaster(
        await authenticate(request),
        projectId,
        pageId,
        revision,
        PageRevisionQuerySchema.parse(request.query).revisionHash,
      );
      return reply
        .header("cache-control", "private, no-store")
        .header("x-content-type-options", "nosniff")
        .type("image/png")
        .send(Buffer.from(object.bytes));
    },
  );
  app.get(
    root + "/pages/:pageId/revisions/:revision/pdf-representation/digest",
    async (request, reply) => {
      const { projectId, pageId, revision } = Revision.parse(request.params);
      const actor = await authenticate(request);
      const { revisionHash } = z
        .strictObject({ revisionHash: Digest })
        .parse(request.query);
      reply.header("cache-control", "private, no-store");
      return lib.getPagePdfRepresentationDigest(
        actor,
        projectId,
        pageId,
        revision,
        revisionHash,
      );
    },
  );
  app.get(
    root + "/pages/:pageId/revisions/:revision/pdf-representation",
    async (request, reply) => {
      reply.header("cache-control", "private, no-store");
      const { projectId, pageId, revision } = Revision.parse(request.params);
      const { manifest } = await lib.getPdfQuoteRepresentation(
        await authenticate(request),
        projectId,
        pageId,
        { revision, ...PdfRepresentationQuery.parse(request.query) },
      );
      return reply.header("cache-control", "private, no-store").send(manifest);
    },
  );
  app.get(
    root +
      "/pages/:pageId/revisions/:revision/pdf-representation/artifacts/:artifactId",
    async (request, reply) => {
      reply.header("cache-control", "private, no-store");
      const { projectId, pageId, revision, artifactId } = PdfArtifact.parse(
        request.params,
      );
      const { original } = await lib.getPdfQuoteRepresentation(
        await authenticate(request),
        projectId,
        pageId,
        { revision, ...PdfRepresentationQuery.parse(request.query) },
        artifactId,
      );
      return reply
        .header("cache-control", "private, no-store")
        .header("x-content-type-options", "nosniff")
        .header("content-disposition", 'attachment; filename="document.pdf"')
        .type("application/pdf")
        .send(Buffer.from(original.bytes));
    },
  );
  app.post(root + "/pages/:pageId/edits", async (request, reply) => {
    const { projectId, pageId } = Page.parse(request.params);
    reply.header("cache-control", "private, no-store");
    return lib.editPage(
      await authenticate(request),
      projectId,
      pageId,
      EditPageRequestSchema.parse(request.body),
    );
  });
  app.post(root + "/pages/:pageId/pending-capture", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const { projectId, pageId } = Page.parse(request.params);
    return lib.setPendingPageCapture(
      await authenticate(request),
      projectId,
      pageId,
      SetPendingPageCaptureSchema.parse(request.body),
    );
  });
  app.post(
    root + "/pages/:pageId/pending-capture/discard",
    async (request, reply) => {
      reply.header("cache-control", "private, no-store");
      const { projectId, pageId } = Page.parse(request.params);
      return lib.discardPendingPageCapture(
        await authenticate(request),
        projectId,
        pageId,
        DiscardPendingPageCaptureSchema.parse(request.body),
      );
    },
  );
  app.get(root + "/pages/:pageId/refresh/reviews", async (request, reply) => {
    const { projectId, pageId } = Page.parse(request.params);
    reply.header("cache-control", "private, no-store");
    return lib.getOwnPageReview(await authenticate(request), projectId, pageId);
  });
  app.get(
    root + "/pages/:pageId/refresh/reviews/:reviewId/raster",
    async (request, reply) => {
      const { projectId, pageId, reviewId } = Review.parse(request.params);
      reply.header("cache-control", "private, no-store");
      const object = await lib.getOwnPageReviewRaster(
        await authenticate(request),
        projectId,
        pageId,
        reviewId,
      );
      return reply
        .header("x-content-type-options", "nosniff")
        .type("image/png")
        .send(Buffer.from(object.bytes));
    },
  );
  app.post(root + "/pages/:pageId/refresh/reviews", async (request, reply) => {
    const { projectId, pageId } = Page.parse(request.params);
    reply.header("cache-control", "private, no-store");
    return lib.preparePageRefresh(
      await authenticate(request),
      projectId,
      pageId,
      PreparePageRefreshSchema.parse(request.body),
      pageEvidenceProvider,
    );
  });
  app.post(root + "/pages/:pageId/refresh", async (request, reply) => {
    const { projectId, pageId } = Page.parse(request.params);
    reply.header("cache-control", "private, no-store");
    return lib.refreshPage(
      await authenticate(request),
      projectId,
      pageId,
      RefreshPageRequestSchema.parse(request.body),
      pageEvidenceProvider,
    );
  });
}
