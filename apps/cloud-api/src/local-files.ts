import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  CreateSourceRequestSchema,
  LocalFilePublicationMaxBodyBytes,
  LocalFileThumbnailUploadMaxBytes,
  LocalFileVisualRegistrationSchema,
  LocalVideoTranscriptSchema,
  LocalVideoDimensionsRepairSchema,
  type AuthenticatedActor,
} from "@research-video/contracts";
import { prepareReferenceThumbnail } from "@research-video/media/still-images";
import { verifyReferencePreview } from "@research-video/media/local-file-video";
import type { CloudApiDependencies } from "./app.ts";
import { mediaSlots } from "./usage-control.ts";
import { localFilesUnavailableInPilot } from "./browser-auth/routes.ts";

const base = "/api/projects/:projectId/local-files";
const repairDimensions = base + "/:sourceId/display-dimensions";
const ProjectParams = z.object({ projectId: z.uuid() });
const SourceParams = ProjectParams.extend({ sourceId: z.uuid() });
const AssetParams = SourceParams.extend({
  role: z.enum(["thumbnail", "preview"]),
});

const tools = {
  ffmpeg: process.env.FFMPEG_PATH?.trim() || "ffmpeg",
  ffprobe: process.env.FFPROBE_PATH?.trim() || "ffprobe",
};
const digest = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
const invalidDerivative = () =>
  Object.assign(
    new Error(
      "The file's shared thumbnail or preview is invalid. Select the original again.",
    ),
    { statusCode: 422, code: "invalid_local_file_preview" },
  );

export function registerLocalFilePublication(
  app: FastifyInstance,
  { catalog, authenticate, browserAuth }: CloudApiDependencies,
) {
  const writers = new WeakMap<FastifyRequest, AuthenticatedActor>();
  const enterSlot = mediaSlots();
  const finish = (request: FastifyRequest) => writers.delete(request);
  app.addHook("onRequest", async (request) => {
    if (request.method !== "POST") return;
    if (
      browserAuth &&
      (request.routeOptions.url === base ||
        request.routeOptions.url === repairDimensions)
    )
      throw localFilesUnavailableInPilot();
    const { projectId } = ProjectParams.parse(request.params);
    const actor = await authenticate(request);
    await catalog.authorizeSourceWrite(actor, projectId);
    if (!enterSlot(request, actor.userId, projectId))
      throw Object.assign(
        new Error("Other files are being registered. Try again shortly."),
        {
          statusCode: 429,
          code: "local_file_registration_busy",
        },
      );
    writers.set(request, actor);
  });
  app.addHook("onResponse", async (request) => {
    finish(request);
  });
  app.addHook("onRequestAbort", async (request) => {
    finish(request);
  });

  app.post(
    base,
    { bodyLimit: LocalFilePublicationMaxBodyBytes },
    async (request, reply) => {
      const { projectId } = ProjectParams.parse(request.params);
      const input = LocalFileVisualRegistrationSchema.parse(request.body);
      const thumbnail = Buffer.from(input.thumbnail, "base64");
      const preview =
        input.kind === "local_video"
          ? Buffer.from(input.preview, "base64")
          : undefined;
      const image = ["jpeg", "png", "webp"].includes(input.identity.format);
      if (
        image !== (input.kind === "image") ||
        (!image &&
          !["mp4", "mov", "mkv", "webm"].includes(input.identity.format)) ||
        thumbnail.length > LocalFileThumbnailUploadMaxBytes ||
        digest(thumbnail) === input.identity.sha256 ||
        (preview && digest(preview) === input.identity.sha256)
      )
        throw invalidDerivative();
      const abort = new AbortController();
      const cancel = () => abort.abort();
      reply.raw.once("close", cancel);
      try {
        let keptThumbnail: Buffer;
        let keptPreview: Buffer | undefined;
        try {
          keptThumbnail = await prepareReferenceThumbnail(thumbnail);
          if (input.kind === "local_video" && preview)
            keptPreview = await verifyReferencePreview(
              preview,
              tools,
              input.durationMs,
              abort.signal,
            );
        } catch {
          throw invalidDerivative();
        }
        abort.signal.throwIfAborted();
        if (
          digest(keptThumbnail) === input.identity.sha256 ||
          (keptPreview && digest(keptPreview) === input.identity.sha256)
        )
          throw invalidDerivative();
        const source = await catalog.library.publishLocalVisual(
          writers.get(request)!,
          projectId,
          CreateSourceRequestSchema.parse({
            kind: input.kind,
            bibliography: { title: { value: input.title, state: "confirmed" } },
            details: {
              localFile: input.identity,
              width: input.width,
              height: input.height,
              ...(input.kind === "local_video" && {
                durationMs: input.durationMs,
              }),
            },
          }),
          keptThumbnail,
          keptPreview,
        );
        return reply.code(201).send(source);
      } finally {
        reply.raw.off("close", cancel);
      }
    },
  );

  app.post(repairDimensions, { bodyLimit: 4096 }, async (request, reply) => {
    const { projectId, sourceId } = SourceParams.parse(request.params);
    reply.header("Cache-Control", "private, no-store");
    return catalog.library.repairLocalVideoDisplayDimensions(
      writers.get(request)!,
      projectId,
      sourceId,
      LocalVideoDimensionsRepairSchema.parse(request.body),
    );
  });

  app.get(base + "/:sourceId/:role", async (request, reply) => {
    const { projectId, sourceId, role } = AssetParams.parse(request.params);
    const object = await catalog.library.getLocalFileAsset(
      await authenticate(request),
      projectId,
      sourceId,
      role,
    );
    return reply
      .header("Cache-Control", "private, no-store")
      .header("X-Content-Type-Options", "nosniff")
      .type(object.contentType)
      .send(Buffer.from(object.bytes));
  });

  const transcript = base + "/:sourceId/transcript";
  app.get(transcript, async (request, reply) => {
    const { projectId, sourceId } = SourceParams.parse(request.params);
    reply.header("Cache-Control", "private, no-store");
    return {
      transcript: await catalog.library.getLocalVideoTranscript(
        await authenticate(request),
        projectId,
        sourceId,
      ),
    };
  });
  app.post(transcript, { bodyLimit: 768 * 1024 }, async (request) => {
    const { projectId, sourceId } = SourceParams.parse(request.params);
    return catalog.library.publishLocalVideoTranscript(
      writers.get(request)!,
      projectId,
      sourceId,
      LocalVideoTranscriptSchema.parse(request.body),
    );
  });
}
