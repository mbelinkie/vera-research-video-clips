import { createHash } from "node:crypto";
import { extname } from "node:path";
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  AudioSpeechTranscriptSchema,
  AudioTranscriptStatusSchema,
  LibraryItemSchema,
  LibrarySourceSchema,
  LocalFileFormatSchema,
  LocalVideoTranscriptSchema,
  MaxAudioDurationMs,
  localFileRegistrationKey,
  sameLocalFile,
  type LibrarySource,
  type LocalFileDetails,
  type LocalFileIdentity,
} from "@research-video/contracts";
import type {
  LocalFileLocations,
  FileLocation,
} from "@research-video/db-local";
import {
  extractReferenceSpeech,
  SpeechDurationMessage,
  SpeechSizeMessage,
  probeReferenceImage,
  probeReferenceVideo,
  renderReferenceImage,
  renderReferenceVideo,
  streamReferencePlayback,
} from "@research-video/media/local-file-video";
import {
  prepareReferenceAudioFile,
  type WithVerifiedAudioFile,
} from "@research-video/providers/library-audio-media";
import {
  type LibraryAudioTranscriber,
  type LibraryReferenceAudioTranscriber,
} from "@research-video/providers/library-audio-speech";
import {
  hashOriginal,
  openOriginal,
  OriginalUnavailable,
  pickedLocation,
  resolveOriginal,
  streamVerified,
} from "./local-file-original.ts";

import { runAudioTranscriptJob } from "./audio-transcript-job.ts";

const Project = z.object({ projectId: z.uuid() });
const Source = Project.extend({ sourceId: z.uuid() });
const Selection = z.strictObject({
  path: z.string().min(1).max(4096),
  sourceId: z.uuid().optional(),
});
const base = "/api/projects/:projectId/local-files";
type Tools = { ffmpeg: string; ffprobe: string };
export type LocalFileDependencies = {
  cloudOrigin: string;
  locations: LocalFileLocations;
  tools: Tools;
  transcribe?: LibraryAudioTranscriber;
  transcribeReference?: LibraryReferenceAudioTranscriber;
  fetch?: typeof globalThis.fetch;
};

const mimeTypes = {
  mp4: "video/mp4",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  webm: "video/webm",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  flac: "audio/flac",
  ogg: "audio/ogg",
} as const;
const audioFormats = {
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/mp4": "m4a",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
  "audio/webm": "webm",
} as const;

function fileError(statusCode: number, message: string) {
  return Object.assign(new Error(message), {
    statusCode,
    code: "local_file_action_failed",
  });
}

const PlayableQuery = z.strictObject({ start: z.string().optional() });

function playbackStartSeconds(query: unknown, durationMs: number | undefined) {
  if (
    typeof durationMs !== "number" ||
    !Number.isSafeInteger(durationMs) ||
    durationMs <= 0
  )
    throw fileError(422, "This video has no verified duration.");

  const parsed = PlayableQuery.safeParse(query);
  if (!parsed.success) throw fileError(400, "Invalid playback start time.");
  if (parsed.data.start === undefined) return 0;
  const raw = parsed.data.start.trim();
  const seconds = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)
    ? Number(raw)
    : Number.NaN;
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > durationMs / 1000)
    throw fileError(400, "Invalid playback start time.");
  return seconds;
}

function verifiedAudioFile(
  location: FileLocation | undefined,
  identity: LocalFileIdentity,
  signal: AbortSignal,
): WithVerifiedAudioFile {
  return async (work) => {
    signal.throwIfAborted();
    const original = await resolveOriginal(location, identity, signal);
    try {
      const result = await work(original.file);
      signal.throwIfAborted();
      return result;
    } finally {
      try {
        // A decoder failure can also be caused by a replaced original.
        // Preserve the relink error in that case; cancellation stays primary.
        if (!signal.aborted) await original.check();
      } finally {
        await original.file.close();
      }
    }
  };
}

async function deriveRegistration(
  location: FileLocation,
  identity: LocalFileIdentity,
  tools: Tools,
  signal: AbortSignal,
) {
  const extension = extname(location.filename).slice(1).toLowerCase();
  const title =
    location.filename
      .replace(/[\\\x00-\x1f]/gu, " ")
      .trim()
      .slice(0, 500) || "Local media";
  if (["jpeg", "jpg", "png", "webp"].includes(extension)) {
    const withOriginal = async <T>(work: (fd: number) => Promise<T>) => {
      const original = await resolveOriginal(location, identity, signal);
      try {
        const result = await work(original.file.fd);
        await original.check();
        return result;
      } finally {
        await original.file.close();
      }
    };
    const { format, width, height } = await withOriginal((fd) =>
      probeReferenceImage(fd, tools, signal),
    );
    let thumbnail = await withOriginal((fd) =>
      renderReferenceImage(fd, tools, signal),
    );
    if (
      createHash("sha256").update(thumbnail).digest("hex") === identity.sha256
    )
      thumbnail = await withOriginal((fd) =>
        renderReferenceImage(fd, tools, signal, true),
      );
    return {
      kind: "image" as const,
      title,
      identity: { ...identity, format },
      width,
      height,
      thumbnail: thumbnail.toString("base64"),
    };
  }
  if (["mp4", "mov", "mkv", "webm"].includes(extension)) {
    let metadata: Awaited<ReturnType<typeof probeReferenceVideo>> | undefined;
    const original = await resolveOriginal(location, identity, signal);
    try {
      metadata = await probeReferenceVideo(original.file.fd, tools, signal);
      await original.check();
    } catch (error) {
      if (
        error instanceof OriginalUnavailable ||
        !["mp4", "webm"].includes(extension)
      )
        throw error;
      // MP4 and WebM can also be audio-only.
    } finally {
      await original.file.close();
    }
    if (metadata) {
      const format = LocalFileFormatSchema.parse(extension);
      if (
        metadata.container.startsWith("mov") !== ["mp4", "mov"].includes(format)
      )
        throw fileError(
          422,
          "The selected video's format does not match its extension.",
        );
      const input = await resolveOriginal(location, identity, signal);
      try {
        const { thumbnail, preview } = await renderReferenceVideo(
          input.file.fd,
          tools,
          signal,
        );
        await input.check();
        return {
          kind: "local_video" as const,
          title,
          identity: { ...identity, format },
          width: metadata.width,
          height: metadata.height,
          durationMs: metadata.durationMs,
          thumbnail: thumbnail!.toString("base64"),
          preview: preview.toString("base64"),
        };
      } finally {
        await input.file.close();
      }
    }
  }
  const decoded = await prepareReferenceAudioFile(
    verifiedAudioFile(location, identity, signal),
    identity.sha256,
    tools.ffmpeg,
    signal,
  );
  const localFile = { ...identity, format: audioFormats[decoded.mimeType] };
  return {
    kind: "audio" as const,
    title,
    localFile,
    originalSha256: identity.sha256,
    durationMs: decoded.durationMs,
    peaks: decoded.peaks,
    waveformDetail: decoded.waveformDetail,
    previewBase64: decoded.preview.toString("base64"),
    idempotencyKey: localFileRegistrationKey(localFile),
  };
}

function mediaRange(range: string | undefined, size: number) {
  if (!range) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/u.exec(range);
  if (!match || (!match[1] && !match[2])) return;
  const start = match[1]
    ? Number(match[1])
    : Math.max(0, size - Number(match[2]));
  const end =
    match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start <= end &&
    start < size
  )
    return { start, end };
}

function disconnectSignal(reply: FastifyReply) {
  const abort = new AbortController();
  reply.raw.once("close", () => abort.abort());
  return abort.signal;
}

export async function requestLocalFileCloud<T>(
  dependencies: Pick<LocalFileDependencies, "cloudOrigin">,
  requestCloud: typeof globalThis.fetch,
  authorization: string | undefined,
  path: string,
  schema: z.ZodType<T>,
  signal: AbortSignal,
  method: "GET" | "HEAD" | "POST" = "GET",
  body?: unknown,
) {
  if (!authorization)
    throw fileError(401, "Sign in to access the selected project.");
  signal.throwIfAborted();
  let response: Response;
  try {
    response = await requestCloud(`${dependencies.cloudOrigin}${path}`, {
      method,
      headers: {
        authorization,
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(method === "POST" ? 75_000 : 10_000),
      ]),
    });
  } catch {
    signal.throwIfAborted();
    throw fileError(
      503,
      "The project service could not be reached. Try again.",
    );
  }
  signal.throwIfAborted();
  if (!response.ok)
    throw fileError(
      response.status,
      response.status === 401 || response.status === 403
        ? "Sign in with access to this project."
        : "The project service could not complete the file request. Try again.",
    );
  const bodyValue = method === "HEAD" ? undefined : await response.json();
  signal.throwIfAborted();
  return schema.parse(bodyValue);
}

function registeredSourceContext(
  source: LibrarySource,
  key: { userId: string; projectId: string; sourceId: string },
  locations: LocalFileLocations,
) {
  const identity: LocalFileDetails | undefined =
    "localFile" in source.details ? source.details.localFile : undefined;
  if (
    !identity ||
    source.projectId !== key.projectId ||
    source.id !== key.sourceId
  )
    return undefined;
  return { source, identity, key, location: locations.get(key) };
}

export type LocalClipOriginalResult =
  | { kind: "not_local" }
  | {
      kind: "available";
      id: string;
      projectId: string;
      sourceId: string;
      sha256: string;
      startMs: number;
      endMs: number;
    }
  | { kind: "relink_required" };

export type LocalClipOriginalDependencies = Pick<
  LocalFileDependencies,
  "cloudOrigin" | "locations" | "fetch"
> & { authorization: string };

/**
 * Internal-only check. The caller must supply the trusted account ID obtained
 * from the authenticated profile for dependencies.authorization, never a
 * client-provided user ID. The catalog independently authorizes both reads.
 */
export async function checkLocalClipOriginal(
  input: {
    projectId: string;
    clipId: string;
    userId: string;
    signal: AbortSignal;
  },
  dependencies: LocalClipOriginalDependencies,
): Promise<LocalClipOriginalResult> {
  const { projectId, clipId, userId } = Project.extend({
    clipId: z.uuid(),
    userId: z.uuid(),
  }).parse(input);
  const { signal } = input;
  signal.throwIfAborted();
  const requestCloud = dependencies.fetch ?? globalThis.fetch;
  const cloud = <T>(path: string, schema: z.ZodType<T>) =>
    requestLocalFileCloud(
      dependencies,
      requestCloud,
      dependencies.authorization,
      path,
      schema,
      signal,
    );

  let item;
  try {
    item = await cloud(
      `/api/projects/${projectId}/items/${clipId}`,
      LibraryItemSchema,
    );
  } catch (error) {
    signal.throwIfAborted();
    if (
      error instanceof Error &&
      "statusCode" in error &&
      error.statusCode === 404
    )
      return { kind: "not_local" };
    throw error;
  }
  signal.throwIfAborted();
  if (item.projectId !== projectId || item.id !== clipId)
    throw fileError(
      502,
      "The project service returned a different Library item.",
    );
  if (item.kind !== "clip") return { kind: "not_local" };

  const source = await cloud(
    `/api/projects/${projectId}/sources/${item.sourceId}`,
    LibrarySourceSchema,
  );
  signal.throwIfAborted();
  if (source.projectId !== projectId || source.id !== item.sourceId)
    throw fileError(502, "The project service returned a different source.");
  if (source.kind !== "local_video") return { kind: "not_local" };
  const context = registeredSourceContext(
    source,
    { userId, projectId, sourceId: item.sourceId },
    dependencies.locations,
  );
  if (!context) return { kind: "not_local" };

  let original;
  try {
    original = await resolveOriginal(
      context.location,
      context.identity,
      signal,
    );
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof OriginalUnavailable)
      return { kind: "relink_required" };
    throw error;
  }
  await original.file.close();
  signal.throwIfAborted();
  return {
    kind: "available",
    id: clipId,
    projectId,
    sourceId: item.sourceId,
    sha256: context.identity.sha256,
    startMs: item.content.startMs,
    endMs: item.content.endMs,
  };
}

/**
 * Export preflight has a bearer but no trusted account ID. Resolve the
 * profile with that same bearer before consulting any account-local locator.
 */
export function createLocalClipOriginalChecker(
  dependencies: Omit<LocalClipOriginalDependencies, "authorization">,
) {
  return async (input: {
    projectId: string;
    clipId: string;
    authorization: string;
    signal: AbortSignal;
  }): Promise<LocalClipOriginalResult> => {
    const { projectId, clipId, authorization, signal } = input;
    signal.throwIfAborted();
    const requestCloud = dependencies.fetch ?? globalThis.fetch;
    const profile = await requestLocalFileCloud(
      dependencies,
      requestCloud,
      authorization,
      "/api/session/profile",
      z.object({ id: z.uuid() }),
      signal,
    );
    signal.throwIfAborted();
    return checkLocalClipOriginal(
      { projectId, clipId, userId: profile.id, signal },
      { ...dependencies, fetch: requestCloud, authorization },
    );
  };
}

export function registerLocalFileRoutes(
  app: FastifyInstance,
  dependencies: LocalFileDependencies,
  requireNativeAction: (request: FastifyRequest) => void,
) {
  const { locations, tools, transcribe, transcribeReference } = dependencies;
  const requestCloud = dependencies.fetch ?? globalThis.fetch;
  let registrationActive = false;
  let speechActive = false;

  function cloud<T>(
    request: FastifyRequest,
    path: string,
    schema: z.ZodType<T>,
    signal: AbortSignal,
    method: "GET" | "HEAD" | "POST" = "GET",
    body?: unknown,
  ) {
    return requestLocalFileCloud(
      dependencies,
      requestCloud,
      request.headers.authorization,
      path,
      schema,
      signal,
      method,
      body,
    );
  }

  async function sourceContext(
    request: FastifyRequest,
    projectId: string,
    sourceId: string,
    signal: AbortSignal,
    owner?: string,
  ) {
    const [source, user] = await Promise.all([
      cloud(
        request,
        `/api/projects/${projectId}/sources/${sourceId}`,
        LibrarySourceSchema,
        signal,
      ),
      owner
        ? Promise.resolve({ id: owner })
        : cloud(
            request,
            "/api/session/profile",
            z.object({ id: z.uuid() }),
            signal,
          ),
    ]);
    const context = registeredSourceContext(
      source,
      { userId: user.id, projectId, sourceId },
      locations,
    );
    if (!context)
      throw fileError(404, "This source has no registered original.");
    return context;
  }

  app.post(
    base + "/native-selection",
    { bodyLimit: 8192 },
    async (request, reply) => {
      requireNativeAction(request);
      const { projectId } = Project.parse(request.params);
      const { path, sourceId } = Selection.parse(request.body);
      if (registrationActive)
        throw fileError(
          429,
          "Another file is being checked. Try again shortly.",
        );
      registrationActive = true;
      const signal = disconnectSignal(reply);
      try {
        const [, { id: userId }] = await Promise.all([
          cloud(
            request,
            `/api/projects/${projectId}/source-write-access`,
            z.undefined(),
            signal,
            "HEAD",
          ),
          cloud(
            request,
            "/api/session/profile",
            z.object({ id: z.uuid() }),
            signal,
          ),
        ]);
        const context = sourceId
          ? await sourceContext(request, projectId, sourceId, signal, userId)
          : undefined;
        const location = await pickedLocation(path);
        const original = await openOriginal(location);
        let identity: LocalFileIdentity;
        try {
          identity = await hashOriginal(original, signal);
        } finally {
          await original.file.close();
        }
        if (context) {
          if (!sameLocalFile(context.identity, identity))
            throw new OriginalUnavailable(
              "This file does not match the registered original.",
            );
          if (
            !locations.save(context.key, location, context.location?.revision)
          )
            throw fileError(
              409,
              "The original was relinked elsewhere. Refresh before trying again.",
            );
          return context.source;
        }
        let registration: Awaited<ReturnType<typeof deriveRegistration>>;
        try {
          registration = await deriveRegistration(
            location,
            identity,
            tools,
            signal,
          );
        } catch (error) {
          if (
            error instanceof OriginalUnavailable ||
            (error instanceof Error && "statusCode" in error)
          )
            throw error;
          throw fileError(
            422,
            "Could not prepare this file. Choose a supported image, audio file or video and check FFmpeg setup.",
          );
        }
        const verified = await resolveOriginal(location, identity, signal);
        await verified.file.close();
        const source =
          registration.kind === "audio"
            ? await cloud(
                request,
                `/api/projects/${projectId}/audio/from-file`,
                LibrarySourceSchema,
                signal,
                "POST",
                {
                  title: registration.title,
                  localFile: registration.localFile,
                  originalSha256: registration.originalSha256,
                  durationMs: registration.durationMs,
                  peaks: registration.peaks,
                  waveformDetail: registration.waveformDetail,
                  previewBase64: registration.previewBase64,
                  idempotencyKey: registration.idempotencyKey,
                },
              )
            : await cloud(
                request,
                `/api/projects/${projectId}/local-files`,
                LibrarySourceSchema,
                signal,
                "POST",
                registration,
              );
        if (
          source.projectId !== projectId ||
          source.kind !== registration.kind ||
          !("localFile" in source.details) ||
          !source.details.localFile ||
          !sameLocalFile(source.details.localFile, identity)
        )
          throw fileError(
            502,
            "The project service returned a different file identity.",
          );
        // The cloud returns the existing source when this file was registered
        // before, so a stale locator may already be stored: replace it.
        const key = { userId, projectId, sourceId: source.id };
        if (!locations.save(key, location, locations.get(key)?.revision))
          throw fileError(
            409,
            "The original was relinked elsewhere. Refresh before trying again.",
          );
        return source;
      } finally {
        registrationActive = false;
      }
    },
  );

  app.get(base + "/:sourceId/availability", async (request, reply) => {
    const { projectId, sourceId } = Source.parse(request.params);
    const signal = disconnectSignal(reply);
    const { location, identity } = await sourceContext(
      request,
      projectId,
      sourceId,
      signal,
    );
    reply.header("Cache-Control", "private, no-store");
    try {
      const original = await resolveOriginal(location, identity, signal);
      await original.file.close();
      return { status: "available" };
    } catch (error) {
      if (error instanceof OriginalUnavailable)
        return { status: "relink_required" };
      throw error;
    }
  });

  app.get(base + "/:sourceId/original", async (request, reply) => {
    requireNativeAction(request);
    const { projectId, sourceId } = Source.parse(request.params);
    const signal = disconnectSignal(reply);
    const { location, identity, source } = await sourceContext(
      request,
      projectId,
      sourceId,
      signal,
    );
    const original = await resolveOriginal(location, identity, signal);
    const range = mediaRange(request.headers.range, original.byteSize);
    if (!range) {
      await original.file.close();
      return reply
        .header("Content-Range", `bytes */${original.byteSize}`)
        .code(416)
        .send();
    }
    const { start, end } = range;
    const raw = original.file.createReadStream({ start, end, signal });
    const stream = Readable.from(streamVerified(raw, original), {
      objectMode: false,
    });
    stream.once("close", () => raw.destroy());
    reply
      .header("Cache-Control", "private, no-store")
      .header("Accept-Ranges", "bytes")
      .header("Content-Length", end - start + 1)
      .header("X-Content-Type-Options", "nosniff");
    if (request.headers.range)
      reply
        .code(206)
        .header("Content-Range", `bytes ${start}-${end}/${original.byteSize}`);
    return reply
      .type(
        identity.format === "webm" && source.kind === "audio"
          ? "audio/webm"
          : mimeTypes[identity.format],
      )
      .send(stream);
  });

  app.get(base + "/:sourceId/playable", async (request, reply) => {
    requireNativeAction(request);
    const { projectId, sourceId } = Source.parse(request.params);
    const signal = disconnectSignal(reply);
    const { location, identity, source } = await sourceContext(
      request,
      projectId,
      sourceId,
      signal,
    );
    if (source.kind !== "local_video")
      throw fileError(404, "This source is not a local video.");
    const startSeconds = playbackStartSeconds(
      request.query,
      "durationMs" in source.details ? source.details.durationMs : undefined,
    );
    const original = await resolveOriginal(location, identity, signal);
    let playback: ReturnType<typeof streamReferencePlayback>;
    try {
      playback = streamReferencePlayback(original.file.fd, tools, {
        startSeconds,
        signal,
      });
    } catch (error) {
      await original.file.close();
      throw error;
    }

    // Keep the verified descriptor alive through the last output chunk and
    // child exit. All termination paths share one close operation, including
    // disconnects before the async iterator has started.
    let cleanup: Promise<void> | undefined;
    function release() {
      return (cleanup ??= (async () => {
        if (!playback.stream.readableEnded) playback.stream.destroy();
        // The response iterator propagates playback failures; cleanup must
        // still close the descriptor after the child has actually exited.
        await playback.done.catch(() => {});
        await original.file.close();
      })());
    }
    async function* verifiedPlayback() {
      try {
        yield* streamVerified(playback.stream, original);
        await playback.done;
        await original.checkContent();
      } finally {
        await release();
      }
    }
    const stream = Readable.from(verifiedPlayback(), { objectMode: false });
    stream.once("close", () => {
      void release().catch((error: unknown) => {
        request.log.error(
          { err: error },
          "Could not close playback descriptor",
        );
      });
    });
    reply.raw.once("close", () => {
      if (!stream.readableEnded) stream.destroy();
    });
    // Fragmented MP4 has no fixed byte length or byte ranges. Seek by
    // requesting a new stream with ?start=seconds.
    return reply
      .header("Cache-Control", "private, no-store")
      .header("X-Content-Type-Options", "nosniff")
      .type("video/mp4")
      .send(stream);
  });

  app.post(base + "/:sourceId/transcript", async (request, reply) => {
    const { projectId, sourceId } = Source.parse(request.params);
    if (speechActive)
      throw fileError(
        429,
        "Another video is being transcribed. Try again shortly.",
      );
    speechActive = true;
    const signal = disconnectSignal(reply);
    try {
      await cloud(
        request,
        `/api/projects/${projectId}/source-write-access`,
        z.undefined(),
        signal,
        "HEAD",
      );
      const { source, identity, location } = await sourceContext(
        request,
        projectId,
        sourceId,
        signal,
      );
      if (source.kind !== "audio" && source.kind !== "local_video")
        throw fileError(404, "This source cannot be transcribed.");
      const audio = source.kind === "audio";
      const path = `/api/projects/${projectId}/${audio ? "audio" : "local-files"}/${sourceId}/transcript`;
      const schema = z.union([
        AudioSpeechTranscriptSchema,
        LocalVideoTranscriptSchema,
      ]);
      const { transcript } = await cloud(
        request,
        path,
        z.object({ transcript: schema.nullable() }),
        signal,
      );
      if (transcript) return transcript;
      if (audio ? !transcribeReference : !transcribe)
        throw fileError(
          503,
          "Set up FFmpeg and local Whisper in Research before transcribing.",
        );
      const duration =
        "durationMs" in source.details ? source.details.durationMs : undefined;
      if (!duration)
        throw fileError(422, "This source has no verified duration.");
      if (!audio && duration > MaxAudioDurationMs)
        throw fileError(422, SpeechDurationMessage);
      if (audio) {
        const { retry } = z
          .object({ retry: z.enum(["true", "false"]).optional() })
          .parse(request.query);
        const status = await runAudioTranscriptJob({
          cloud: (suffix, schema, jobSignal, method, body) =>
            cloud(request, path + suffix, schema, jobSignal, method, body),
          identity: {
            origin: "file",
            audioSha256: identity.sha256,
            durationMs: duration,
          },
          retry: retry === "true",
          signal,
          verify: async (jobSignal) => {
            const verified = await resolveOriginal(
              location,
              identity,
              jobSignal,
            );
            await verified.file.close();
          },
          recognize: (jobSignal) =>
            transcribeReference!(
              sourceId,
              verifiedAudioFile(location, identity, jobSignal),
              identity.sha256,
              duration,
              jobSignal,
            ),
        });
        if (status.state === "ready") {
          const ready = await cloud(
            request,
            path,
            z.object({ transcript: AudioSpeechTranscriptSchema.nullable() }),
            signal,
          );
          if (ready.transcript) return ready.transcript;
        }
        return AudioTranscriptStatusSchema.parse(status);
      }
      const original = await resolveOriginal(location, identity, signal);
      let bytes: Buffer;
      try {
        bytes = await extractReferenceSpeech(
          original.file.fd,
          tools,
          duration,
          signal,
        ).catch((error: unknown) => {
          if (error instanceof Error && error.message === SpeechSizeMessage)
            throw fileError(422, SpeechSizeMessage);
          throw fileError(
            422,
            "Could not read the video's speech track. Check its audio and local FFmpeg setup.",
          );
        });
        await original.check();
      } finally {
        await original.file.close();
      }
      const { audioSha256: _audioSha256, ...speech } = await transcribe!(
        sourceId,
        bytes,
        duration,
        signal,
      );
      return cloud(request, path, schema, signal, "POST", {
        ...speech,
        original: {
          sha256: identity.sha256,
          byteSize: identity.byteSize,
        },
        timingPrecision: "cue",
      });
    } finally {
      speechActive = false;
    }
  });
}
