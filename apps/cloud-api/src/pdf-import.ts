import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  CreateSourceRequestSchema,
  MaxPdfBytes,
  MaxPdfUploadBytes,
  PdfFileImportSchema,
  PdfPageNumberSchema,
  PdfQuoteRequestSchema,
  PdfTypedQuoteRequestSchema,
  PdfCropRequestSchema,
  PdfPreparationActionSchema,
  PdfUrlImportSchema,
  type AuthenticatedActor,
} from "@research-video/contracts";
import { pdfProcessor } from "@research-video/media/pdf-documents";
import {
  CaptureDenied,
  NodePinnedTransport,
  PublicEgressGuard,
  SystemDnsResolver,
} from "@research-video/providers/public-egress";
import type { CloudApiDependencies } from "./app.ts";
import { publishKeptStill } from "./still-import.ts";
import { mediaSlots } from "./usage-control.ts";
import { downloadSlots } from "./usage-limits.ts";

const base = "/api/projects/:projectId/pdfs";
export const pdfPagePicturePath = base + "/:sourceId/pages/:page/picture";
export const QuotePicturePin = z.strictObject({
  quoteId: z.uuid(),
  versionId: z.string().min(1).max(1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
const ProjectParams = z.object({ projectId: z.uuid() });
const SourceParams = ProjectParams.extend({ sourceId: z.uuid() });
const PageParams = SourceParams.extend({
  page: z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(PdfPageNumberSchema),
});
const metadataLimit = 8192;

class PdfRequestError extends Error {
  readonly code = "pdf_request_failed";
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export function createPublicPdfReader(
  guard: Pick<PublicEgressGuard, "fetch"> = new PublicEgressGuard(
    new SystemDnsResolver(),
    new NodePinnedTransport(),
    { maxRedirects: 5, maxResponseBytes: MaxPdfBytes },
  ),
) {
  const enterDownload = downloadSlots();
  /** `person` is whose share of the download places is used. */
  return async (url: string, person?: string) => {
    const release = enterDownload(person);
    if (!release)
      throw new PdfRequestError(
        429,
        "Other PDFs are downloading. Try again shortly.",
      );
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fetch = guard.fetch(url, "GET", controller.signal).finally(release);
    try {
      const response = await Promise.race([
        fetch,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new PdfRequestError(504, "The PDF download timed out."));
            controller.abort();
          }, 12_000);
        }),
      ]);
      if (response.status !== 200)
        throw new PdfRequestError(
          422,
          "The URL did not return an accessible PDF.",
        );
      return response.body;
    } catch (error) {
      if (error instanceof PdfRequestError) throw error;
      if (error instanceof CaptureDenied)
        throw new PdfRequestError(
          error.code === "response_too_large" ? 413 : 400,
          error.safeMessage,
        );
      throw new PdfRequestError(422, "The PDF could not be downloaded.");
    } finally {
      clearTimeout(timer);
    }
  };
}

async function readUpload(request: FastifyRequest) {
  const invalid = () =>
    new PdfRequestError(
      400,
      "Send one PDF and its JSON metadata as multipart form data.",
    );
  const type = request.headers["content-type"];
  if (
    !type?.startsWith("multipart/form-data;") ||
    !Buffer.isBuffer(request.body)
  )
    throw invalid();
  let form: FormData;
  try {
    form = await new Response(new Uint8Array(request.body), {
      headers: { "content-type": type },
    }).formData();
  } catch {
    throw invalid();
  }
  const metadata = form.get("metadata");
  const pdf = form.get("pdf");
  if (
    [...form.keys()].length !== 2 ||
    typeof metadata !== "string" ||
    !pdf ||
    typeof pdf === "string" ||
    Buffer.byteLength(metadata) > metadataLimit
  )
    throw invalid();
  if (pdf.size > MaxPdfBytes)
    throw new PdfRequestError(413, "The PDF exceeds the 20 MiB limit.");
  let fields: unknown;
  try {
    fields = JSON.parse(metadata);
  } catch {
    throw invalid();
  }
  return {
    ...PdfFileImportSchema.parse(fields),
    bytes: new Uint8Array(await pdf.arrayBuffer()),
  };
}

export function createPdfImporter({
  catalog,
  publicPdfReader,
  pdfProcessor: processor = pdfProcessor,
}: CloudApiDependencies) {
  const readPublicPdf = publicPdfReader ?? createPublicPdfReader();
  const enterSlot = mediaSlots();
  async function publish(
    actor: AuthenticatedActor,
    projectId: string,
    {
      title,
      idempotencyKey,
      bytes,
      url,
      reuseUrl = false,
      topics = [],
      savedAt,
    }: {
      title?: string;
      idempotencyKey: string;
      bytes: Uint8Array;
      url?: string;
      reuseUrl?: boolean;
      topics?: readonly string[];
      savedAt?: string;
    },
  ) {
    if (bytes.byteLength > MaxPdfBytes)
      throw new PdfRequestError(413, "The PDF exceeds the 20 MiB limit.");
    if (Buffer.from(bytes.subarray(0, 5)).toString("ascii") !== "%PDF-")
      throw new PdfRequestError(422, "Choose a valid PDF file.");
    const pageCount = PdfPageNumberSchema.parse(
      await processor.validate(bytes),
    );
    if (url !== undefined)
      return catalog.library.publishPdfUrl(
        actor,
        projectId,
        url,
        idempotencyKey,
        pageCount,
        bytes,
        reuseUrl,
        topics,
        savedAt,
      );
    const source = CreateSourceRequestSchema.parse({
      kind: "pdf",
      idempotencyKey,
      bibliography: {
        ...(title ? { title: { value: title, state: "automatic" } } : {}),
      },
      details: { pageCount },
    });
    return {
      source: await catalog.library.publishPdf(
        actor,
        projectId,
        source,
        pageCount,
        bytes,
      ),
      disposition: "created" as const,
    };
  }

  async function fromUrl(
    actor: AuthenticatedActor,
    projectId: string,
    input: unknown,
    reuseUrl = false,
    topics: readonly string[] = [],
    savedAt?: string,
  ) {
    const { url, idempotencyKey } = PdfUrlImportSchema.parse(input);
    const address = new URL(url);
    if (address.username || address.password)
      throw new PdfRequestError(
        400,
        "Use a public PDF URL without credentials.",
      );
    address.hash = "";
    const existing = reuseUrl
      ? await catalog.library.reusePdfUrl(
          actor,
          projectId,
          address.href,
          idempotencyKey,
          topics,
        )
      : await catalog.library.replayPdfUrlImport(
          actor,
          projectId,
          address.href,
          idempotencyKey,
        );
    if (existing) return existing;
    const bytes = await readPublicPdf(address.href, actor.userId);
    return publish(actor, projectId, {
      url: address.href,
      idempotencyKey,
      bytes,
      reuseUrl,
      topics,
      ...(savedAt && { savedAt }),
    });
  }
  return { publish, fromUrl, enterSlot };
}

export type PdfImporter = ReturnType<typeof createPdfImporter>;

export function registerPdfRoutes(
  app: FastifyInstance,
  {
    catalog,
    authenticate,
    authoringPassagePictures,
    pdfProcessor: processor = pdfProcessor,
  }: CloudApiDependencies,
  importer: PdfImporter,
) {
  const writes = new WeakMap<FastifyRequest, AuthenticatedActor>();
  const { enterSlot } = importer;
  function finish(request: FastifyRequest) {
    writes.delete(request);
  }
  app.addContentTypeParser(
    "multipart/form-data",
    { parseAs: "buffer", bodyLimit: MaxPdfUploadBytes },
    (_request, body, done) => done(null, body),
  );
  app.addHook("onRequest", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    if (request.method !== "POST") return;
    const { projectId } = ProjectParams.parse(request.params);
    const actor = await authenticate(request);
    await catalog.authorizeSourceWrite(actor, projectId);
    if (!enterSlot(request, actor.userId, projectId))
      throw new PdfRequestError(
        429,
        "Other PDFs are being processed. Try again shortly.",
      );
    writes.set(request, actor);
  });
  app.addHook("onResponse", async (request) => {
    finish(request);
  });
  app.addHook("onRequestAbort", async (request) => {
    finish(request);
  });

  function writer(request: FastifyRequest) {
    const actor = writes.get(request);
    if (!actor)
      throw new PdfRequestError(400, "The PDF request was interrupted.");
    return actor;
  }

  app.post(
    base + "/from-file",
    { bodyLimit: MaxPdfUploadBytes },
    async (request, reply) => {
      const { projectId } = ProjectParams.parse(request.params);
      const { source } = await importer.publish(
        writer(request),
        projectId,
        await readUpload(request),
      );
      return reply.code(201).send(source);
    },
  );

  app.post(base + "/from-url", async (request, reply) => {
    const { projectId } = ProjectParams.parse(request.params);
    const { source } = await importer.fromUrl(
      writer(request),
      projectId,
      request.body,
    );
    return reply.code(201).send(source);
  });

  app.get(base + "/:sourceId/preparation", async (request, reply) => {
    const { projectId, sourceId } = SourceParams.parse(request.params);
    return reply.send(
      await catalog.library.getPdfPreparation(
        await authenticate(request),
        projectId,
        sourceId,
      ),
    );
  });

  app.post(
    base + "/:sourceId/pages/:page/preparation",
    async (request, reply) => {
      const { projectId, sourceId, page } = PageParams.parse(request.params);
      return reply.send(
        await catalog.library.changePdfPreparation(
          writer(request),
          projectId,
          sourceId,
          page,
          PdfPreparationActionSchema.parse(request.body),
        ),
      );
    },
  );

  app.post(base + "/:sourceId/remove-unused", async (request, reply) => {
    const { projectId, sourceId } = SourceParams.parse(request.params);
    return reply.send(
      await catalog.library.removeUnusedPdf(
        writer(request),
        projectId,
        sourceId,
        request.body,
      ),
    );
  });

  app.get(base + "/:sourceId/quote-pages", async (request, reply) => {
    const { projectId, sourceId } = SourceParams.parse(request.params);
    return reply.send(
      await catalog.library.getPdfQuotePageSummary(
        await authenticate(request),
        projectId,
        sourceId,
      ),
    );
  });

  app.get(base + "/:sourceId/thumbnail", async (request, reply) => {
    const { projectId, sourceId } = SourceParams.parse(request.params);
    const thumbnail = await catalog.library.getPdfThumbnail(
      await authenticate(request),
      projectId,
      sourceId,
    );
    return reply
      .type(thumbnail.contentType)
      .header("etag", `"${thumbnail.sha256}"`)
      .header("x-content-type-options", "nosniff")
      .send(thumbnail.bytes);
  });

  app.get(base + "/:sourceId/document", async (request, reply) => {
    const { projectId, sourceId } = SourceParams.parse(request.params);
    const object = await catalog.library.getPdfDocument(
      await authenticate(request),
      projectId,
      sourceId,
    );
    return reply
      .type(object.contentType)
      .header("etag", `"${object.sha256}"`)
      .header("content-disposition", 'attachment; filename="document.pdf"')
      .header("x-content-type-options", "nosniff")
      .send(Buffer.from(object.bytes));
  });
  app.post(base + "/:sourceId/quotes", async (request, reply) => {
    const { projectId, sourceId } = SourceParams.parse(request.params);
    const quote = await catalog.library.capturePdfQuote(
      writer(request),
      projectId,
      sourceId,
      PdfQuoteRequestSchema.parse(request.body),
      (bytes, page) => processor.renderPage(bytes, page),
      processor.inspectPage
        ? (bytes, page) => processor.inspectPage!(bytes, page)
        : undefined,
    );
    return reply.code(201).send(quote);
  });

  app.post(base + "/:sourceId/typed-quotes", async (request, reply) => {
    const { projectId, sourceId } = SourceParams.parse(request.params);
    const quote = await catalog.library.capturePdfQuote(
      writer(request),
      projectId,
      sourceId,
      PdfTypedQuoteRequestSchema.parse(request.body),
      (bytes, page) => processor.renderPage(bytes, page),
      processor.inspectPage
        ? (bytes, page) => processor.inspectPage!(bytes, page)
        : undefined,
    );
    return reply.code(201).send(quote);
  });

  app.post(base + "/:sourceId/stills", async (request, reply) => {
    const { projectId, sourceId } = SourceParams.parse(request.params);
    const { page, documentSha256, crop, ...metadata } =
      PdfCropRequestSchema.parse(request.body);
    const actor = writer(request);
    const kept = await catalog.library.preparePdfCropPage(
      actor,
      projectId,
      sourceId,
      page,
      documentSha256,
      (bytes, n) => processor.renderPage(bytes, n),
      processor.inspectPage
        ? (bytes, n) => processor.inspectPage!(bytes, n)
        : undefined,
    );
    const still = await publishKeptStill(
      catalog,
      actor,
      projectId,
      metadata,
      Buffer.from(kept.bytes),
      {
        kind: "pdf_page_crop",
        crop,
        pdfPage: { page, documentSha256 },
      },
      sourceId,
      kept,
    );
    return reply.code(201).send(still);
  });

  // Discover a pin from an explicitly selected native PDF quote. This does
  // not change the legacy quote payload, nor create a representation on read.
  app.get(
    base + "/:sourceId/quotes/:quoteId/pdf-representation",
    async (request, reply) => {
      const { projectId, sourceId, quoteId } = SourceParams.extend({
        quoteId: z.uuid(),
      }).parse(request.params);
      const { manifest, manifestDigest } =
        await catalog.library.getPdfQuoteRepresentation(
          await authenticate(request),
          projectId,
          quoteId,
          { sourceId },
        );
      return reply.send({ manifest, manifestDigest });
    },
  );

  app.get(pdfPagePicturePath, async (request, reply) => {
    const { projectId, sourceId, page } = PageParams.parse(request.params);
    const query = request.query as Record<string, unknown>;
    const pin = authoringPassagePictures
      ? QuotePicturePin.parse(query)
      : undefined;
    const object = await catalog.library.getPdfPagePicture(
      await authenticate(request),
      projectId,
      sourceId,
      page,
      pin,
    );
    return reply
      .type(object.contentType)
      .header("etag", `"${object.sha256}"`)
      .header("x-content-type-options", "nosniff")
      .send(Buffer.from(object.bytes));
  });
}
