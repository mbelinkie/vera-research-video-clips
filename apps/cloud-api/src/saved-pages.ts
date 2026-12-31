import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

import {
  readSavedPageRequest,
  SavedPageMaxRequestBytes,
  SavedPageMaxStrips,
  SavedPageQuoteRequestSchema,
  SavedPageQuoteUpdateSchema,
  type AuthenticatedActor,
} from "@research-video/contracts";
import {
  SavedPageRefusedError,
  type VerifiedSavedPage,
} from "@research-video/catalog";
import {
  inspectPageStrip,
  InvalidStillImage,
  WrongStripSize,
} from "@research-video/media/still-images";

import type { CloudApiDependencies } from "./app.ts";
import { QuotePicturePin } from "./pdf-import.ts";
import type { CaptureSlots } from "./extension-capture.ts";
import { onWorkEnd, UsageLimitError } from "./usage-control.ts";
import { downloadSlots } from "./usage-limits.ts";

const ProjectParams = z.object({ projectId: z.uuid() });
const CaptureParams = ProjectParams.extend({ captureId: z.uuid() });
const SourceParams = ProjectParams.extend({ sourceId: z.uuid() });
const PageParams = ProjectParams.extend({ savedPageId: z.uuid() });
const QuoteParams = ProjectParams.extend({ itemId: z.uuid() });
const StripParams = PageParams.extend({
  index: z
    .string()
    .regex(/^(?:0|[1-9]\d?)$/u)
    .transform(Number)
    .pipe(z.number().max(SavedPageMaxStrips - 1)),
});

const pagePath = "/api/projects/:projectId/saved-pages/:savedPageId";
const wordsPath = `${pagePath}/words`;
const stripPath = `${pagePath}/strips/:index`;

export function isSavedPageDownload(request: FastifyRequest) {
  const route = request.routeOptions.url;
  return route === wordsPath || route === stripPath;
}

/**
 * Checks everything about a page, then stores it. Refusals name a rule and
 * never repeat the page's text or address.
 */
export async function saveChromePage(
  catalog: CloudApiDependencies["catalog"],
  actor: AuthenticatedActor,
  projectId: string,
  captureId: string,
  body: unknown,
) {
  const read = readSavedPageRequest(body);
  if (read.status === "refused") throw new SavedPageRefusedError(read.reason);
  const { page } = read;
  const strips: VerifiedSavedPage["strips"][number][] = [];
  // One at a time: a decoded strip can take 100 MB.
  for (const { top, height, data } of page.strips) {
    const bytes = Buffer.from(data, "base64");
    // Buffer skips characters that aren't base64 instead of refusing them.
    if (bytes.toString("base64") !== data)
      throw new SavedPageRefusedError("invalid");
    try {
      const mimeType = await inspectPageStrip(bytes, {
        width: page.raster.width,
        height,
      });
      strips.push({ top, height, mimeType, bytes });
    } catch (error) {
      if (!(error instanceof InvalidStillImage)) throw error;
      throw new SavedPageRefusedError(
        error instanceof WrongStripSize ? "wrong_size" : "invalid",
      );
    }
  }
  return catalog.library.saveSavedPage(actor, projectId, captureId, {
    ...page,
    strips,
  });
}

export function registerSavedPageRoutes(
  app: FastifyInstance,
  { catalog, authenticate, authoringPassagePictures }: CloudApiDependencies,
  enterSlot: CaptureSlots["savedPage"],
) {
  app.post(
    "/api/projects/:projectId/extension-captures/:captureId/saved-page",
    {
      bodyLimit: SavedPageMaxRequestBytes,
      onRequest: async (request, reply) => {
        const { projectId, captureId } = CaptureParams.parse(request.params);
        const actor = await authenticate(request);
        await catalog.authorizeSourceWrite(actor, projectId);
        await catalog.library.requireSavedPageCaptureOwner(
          actor,
          projectId,
          captureId,
        );
        if (!enterSlot(request, actor.userId, projectId)) {
          reply.header("retry-after", 5);
          throw Object.assign(
            new Error("Other pages are saving. Try again shortly."),
            { statusCode: 429, code: "captures_busy" },
          );
        }
      },
    },
    async (request, reply) => {
      const { projectId, captureId } = CaptureParams.parse(request.params);
      const saved = await saveChromePage(
        catalog,
        await authenticate(request),
        projectId,
        captureId,
        request.body,
      );
      return reply.code(201).send(saved);
    },
  );

  // Newest first. A person finds a source's page here; a highlight keeps its id.
  app.get(
    "/api/projects/:projectId/sources/:sourceId/saved-pages",
    async (request, reply) => {
      const { projectId, sourceId } = SourceParams.parse(request.params);
      const page = z
        .strictObject({
          limit: z.coerce.number().int().min(1).max(50).default(50),
          offset: z.coerce.number().int().min(0).max(2147483647).default(0),
        })
        .parse(request.query);
      reply.header("cache-control", "private, no-store");
      return catalog.library.listSavedPagesForSource(
        await authenticate(request),
        projectId,
        sourceId,
        page,
      );
    },
  );

  const enterDownload = downloadSlots();
  const admitDownload = async (request: FastifyRequest) => {
    const actor = await authenticate(request);
    const release = enterDownload(actor.userId);
    if (!release)
      throw new UsageLimitError(
        "saved_page_download_busy",
        "Other saved pages are downloading. Try again shortly.",
        5,
      );
    onWorkEnd(request, release);
    return actor;
  };

  app.get(pagePath, async (request, reply) => {
    const { projectId, savedPageId } = PageParams.parse(request.params);
    reply.header("cache-control", "private, no-store");
    return catalog.library.getSavedPage(
      await authenticate(request),
      projectId,
      savedPageId,
    );
  });
  app.get(wordsPath, async (request, reply) => {
    const { projectId, savedPageId } = PageParams.parse(request.params);
    const { object } = await catalog.library.getSavedPageWords(
      await admitDownload(request),
      projectId,
      savedPageId,
    );
    return reply
      .header("cache-control", "private, no-store")
      .header("x-content-type-options", "nosniff")
      .type("application/json; charset=utf-8")
      .send(Buffer.from(object.bytes));
  });
  app.get(stripPath, async (request, reply) => {
    const { projectId, savedPageId, index } = StripParams.parse(request.params);
    const actor = await admitDownload(request);
    const query = request.query as Record<string, unknown>;
    const object =
      authoringPassagePictures && Object.keys(query).length
        ? await catalog.library.getQuotePassageStrip(
            actor,
            projectId,
            savedPageId,
            index,
            QuotePicturePin.parse(query),
          )
        : await catalog.library.getSavedPageStrip(
            actor,
            projectId,
            savedPageId,
            index,
          );
    return reply
      .header("cache-control", "private, no-store")
      .header("x-content-type-options", "nosniff")
      .type(object.contentType)
      .send(Buffer.from(object.bytes));
  });

  // Quotes made by selecting words on a page (#865).
  app.post(`${pagePath}/quotes`, async (request, reply) => {
    const { projectId, savedPageId } = PageParams.parse(request.params);
    const actor = await authenticate(request);
    await catalog.authorizeSourceWrite(actor, projectId);
    const quote = await catalog.library.captureSavedPageQuote(
      actor,
      projectId,
      savedPageId,
      SavedPageQuoteRequestSchema.parse(request.body),
    );
    return reply.code(201).send(quote);
  });
  const quotes = "/api/projects/:projectId/saved-page-quotes/:itemId";
  app.get(quotes, async (request, reply) => {
    const { projectId, itemId } = QuoteParams.parse(request.params);
    const words = await catalog.library.getSavedPageQuote(
      await authenticate(request),
      projectId,
      itemId,
    );
    // A bare null would be sent as an empty body.
    return reply
      .header("cache-control", "private, no-store")
      .type("application/json; charset=utf-8")
      .send(JSON.stringify(words));
  });
  app.patch(quotes, async (request) => {
    const { projectId, itemId } = QuoteParams.parse(request.params);
    const actor = await authenticate(request);
    await catalog.authorizeSourceWrite(actor, projectId);
    return catalog.library.updateSavedPageQuote(
      actor,
      projectId,
      itemId,
      SavedPageQuoteUpdateSchema.parse(request.body),
    );
  });
}
