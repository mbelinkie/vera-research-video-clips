import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { rm } from "node:fs/promises";
import {
  AuthenticationError,
  AuthorizationError,
  requirePermission,
} from "@research-video/auth";
import {
  CatalogConflictError,
  CatalogNotFoundError,
  hasPassageRectangles,
  type SharedProjectCatalog,
} from "@research-video/catalog";
import type { AppConfig } from "@research-video/config";
import {
  clipExportProviderMediaId,
  languagesEquivalent,
  type AuthenticatedActor,
  type ProjectRole,
} from "@research-video/contracts";
import type { CloudDatabase } from "@research-video/db-cloud";
import {
  createFullVideoAcquirer,
  FfmpegVideoRangeRenderer,
  FfprobeVideoInspector,
} from "@research-video/media";
import { z } from "zod";
import { safeClipCutMessage } from "../../local-agent/src/app.ts";
import {
  cutLoggedClips,
  type ClipCutterDependencies,
} from "../../local-agent/src/clip-cutter.ts";
import { ClipSourceDisabledError } from "../../local-agent/src/clip-cut-runtime.ts";
import {
  createCloudApi,
  transcriptWorkspaceResponse,
  type CloudApiDependencies,
} from "./app.ts";
import { pdfPagePicturePath, QuotePicturePin } from "./pdf-import.ts";

const credentialPath = "/internal/authoring/v1/credential";
const project = "/api/projects/:projectId";
const cutPath = `${project}/clips/cut`;
const transcriptPath = `${project}/videos/:videoId/transcript`;
const pageRevision = `${project}/pages/:pageId/revisions/:revision`;
const savedPage = `${project}/saved-pages/:savedPageId`;
const picture = `${project}/library-reference-pictures/:ownerKind/:ownerId`;
const pictureAsset = `${picture}/:role`;
const captureAsset = `${project}/extension-captures/:captureId/assets/:role`;
const PassageCaptureParams = z.object({
  projectId: z.uuid(),
  captureId: z.uuid(),
});
const PassageCaptureQuery = z.strictObject({ revisionId: z.uuid() });
// Matched route templates, not path prefixes. Mirrors the read-only client
// behind Script to Timeline's shared-research.ts, and nothing it does not call.
const reads = new Set([
  "/api/projects",
  "/api/authoring/projects/:projectId/clip-catalog",
  "/api/authoring/projects/:projectId/library-clips/:clipId",
  "/api/authoring/projects/:projectId/my-role-changed-by",
  `${project}/members`,
  `${project}/clips/:clipId`,
  `${project}/items`,
  `${project}/items/:itemId`,
  `${project}/sources/:sourceId`,
  `${project}/audio/:sourceId`,
  `${project}/audio/:sourceId/playback`,
  `${project}/stills/:itemId/assets`,
  `${project}/stills/:itemId/assets/:role`,
  `${project}/sources/:sourceId/extension-captures`,
  captureAsset,
  pdfPagePicturePath,
  picture,
  pictureAsset,
  `${project}/sources/:sourceId/page`,
  pageRevision,
  `${pageRevision}/raster`,
  `${pageRevision}/pdf-representation/digest`,
  `${pageRevision}/pdf-representation`,
  `${pageRevision}/pdf-representation/artifacts/:artifactId`,
  savedPage,
  `${savedPage}/words`,
  `${savedPage}/strips/:index`,
  transcriptPath,
]);

const proofWindowMs = 5_000;
const credentialLifetimeMs = 30_000;
/**
 * Each cut keeps a whole source video on the host's disk and may run a full
 * video encode. A build asks for one cut at a time, so two lets a second build
 * go on during a long download without filling the Mac that serves everyone.
 */
const maxConcurrentCuts = 2;
const cutRetryAfterSeconds = 30;
const ProofClaims = z.strictObject({
  personId: z.uuid(),
  admissionGeneration: z.string().regex(/^(0|[1-9][0-9]{0,18})$/u),
  issuedAt: z.number().int().nonnegative(),
});
const ProjectParams = z.object({ projectId: z.uuid().optional() });
const ExactCut = z.strictObject({
  clipIds: z.tuple([z.uuid()]),
  authorizationConfirmed: z.literal(true),
  expectedClipVersion: z.number().int().positive(),
});

type Admission = Pick<
  z.infer<typeof ProofClaims>,
  "personId" | "admissionGeneration"
>;
type Credential = Admission & {
  expiresAt: number;
  /** Each project's membership number when it was issued. The catalog never
   * uses a number twice, so leaving and coming back is a different one. */
  memberships: ReadonlyMap<string, number>;
};
type CutMedia = Omit<ClipCutterDependencies, "catalog" | "transcripts">;
type RunningCut = {
  clips: ReturnType<typeof cutLoggedClips>;
  stop: AbortController;
  /** Callers still waiting. The last one to leave stops the cut. */
  callers: number;
};
const tryCutAgain = (code: string, message: string) =>
  Object.assign(new Error(message), { statusCode: 503, code });

export function authoringCutMedia(config: AppConfig): CutMedia | undefined {
  const acquirer = createFullVideoAcquirer({
    mode: config.exportSourceProvider,
    ytDlpPath: config.ytDlpPath,
  });
  if (!acquirer) return undefined;
  return {
    acquirer,
    inspector: new FfprobeVideoInspector({ executable: config.ffprobePath }),
    renderer: new FfmpegVideoRangeRenderer({
      executable: config.ffmpegPath,
      ffprobe: config.ffprobePath,
    }),
    exportDirectory: config.clipExportDir,
    // A stopped yt-dlp can leave its own ffmpeg writing for a moment, so a
    // folder that is briefly not empty is tried again before it is a failure.
    removeScratch: (path) =>
      rm(path, { recursive: true, maxRetries: 5, retryDelay: 200 }),
  };
}

/** The current transcript, or one exact earlier or clip-timed version of it. */
async function publishedTracks(
  catalog: SharedProjectCatalog,
  actor: AuthenticatedActor,
  projectId: string,
  videoId: string,
  transcriptVersionId?: string,
) {
  const bundle = await catalog.getActiveTranscript(
    actor,
    projectId,
    videoId,
    transcriptVersionId,
  );
  const providerMediaId = bundle.manifest.videoId;
  const tracks = await catalog.readPublishedClipEvidenceTracks(
    actor,
    projectId,
    providerMediaId,
    transcriptVersionId,
  );
  if (bundle.transcriptVersionId !== tracks.transcriptVersionId)
    throw new CatalogConflictError(
      "The active transcript changed during the read.",
    );
  return { bundle, providerMediaId, tracks };
}

export function createAuthoringResearchApi({
  database,
  secret,
  cutMedia,
  now = Date.now,
  ...dependencies
}: Pick<
  CloudApiDependencies,
  "catalog" | "sharedAdmission" | "localArtifacts"
> & {
  database: Pick<CloudDatabase, "query">;
  secret: string;
  cutMedia?: CutMedia | undefined;
  now?: () => number;
}) {
  const { catalog } = dependencies;
  // Authoring shares this host clock. Refusing proofs from before startup
  // keeps a restart from reopening the previous listener's replay window.
  const startedAt = now();
  const usedProofs = new Map<string, number>();
  const credentials = new Map<string, Credential>();
  const runningCuts = new Map<string, RunningCut>();
  let closing = false;
  const refused = () =>
    new AuthenticationError("Research credential was refused.");

  const accessRefused = () =>
    new AuthorizationError("Research access was refused.");
  const currentAccess = async ({
    personId,
    admissionGeneration,
  }: Admission) => {
    const { rows } = await database.query<{
      external_subject: string;
      project_id: string;
      version: number;
    }>(
      `SELECT u.external_subject, m.project_id, m.version FROM public.users u
       JOIN public.project_members m ON m.user_id = u.id
       WHERE u.id = $1 AND u.admission_generation::text = $2
         AND NOT u.admission_disabled AND NOT u.profile_pending`,
      [personId, admissionGeneration],
    );
    if (!rows[0]) throw accessRefused();
    return {
      externalSubject: rows[0].external_subject,
      memberships: new Map(rows.map((row) => [row.project_id, row.version])),
    };
  };
  /** Every membership this answers for must still be the one it was issued under. */
  const checkAdmission = async (credential: Credential, projectId?: string) => {
    const { externalSubject, memberships } = await currentAccess(credential);
    const answersFor = projectId
      ? [projectId.toLowerCase()]
      : [...credential.memberships.keys()];
    for (const id of answersFor) {
      const issued = credential.memberships.get(id);
      if (issued === undefined || memberships.get(id) !== issued)
        throw accessRefused();
    }
    return { userId: credential.personId, externalSubject };
  };

  const bearer = (authorization: string | undefined) => {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(
      authorization ?? "",
    )?.[1];
    const credential = token && credentials.get(token);
    if (!credential || credential.expiresAt <= now()) throw refused();
    return credential;
  };
  const app = createCloudApi({
    ...dependencies,
    authoringPassagePictures: true,
    authenticate: (request) =>
      checkAdmission(
        bearer(request.headers.authorization),
        ProjectParams.parse(request.params ?? {}).projectId,
      ),
    async ingressGuard(request) {
      const route = request.routeOptions.url;
      const role = (request.params as { role?: string } | undefined)?.role;
      if (
        request.hostname !== "127.0.0.1" ||
        request.headers.origin !== undefined
      )
        throw new AuthorizationError("Private Research request was refused.");
      if (request.method === "POST" && route === credentialPath) return;
      if (
        (request.method === "POST" && route === cutPath) ||
        (request.method === "GET" &&
          route &&
          reads.has(route) &&
          (route !== captureAsset ||
            role === "top" ||
            (role === "passage" &&
              PassageCaptureQuery.safeParse(request.query).success)) &&
          (route !== pdfPagePicturePath ||
            QuotePicturePin.safeParse(request.query).success) &&
          (route !== `${project}/stills/:itemId/assets/:role` ||
            role === "thumbnail") &&
          (route !== pictureAsset ||
            role === "original" ||
            role === "thumbnail"))
      ) {
        // Refuse unauthenticated callers before reading a body or taking a lease.
        const credential = bearer(request.headers.authorization);
        if (route === captureAsset && role === "passage") {
          const { projectId, captureId } = PassageCaptureParams.parse(
            request.params,
          );
          const actor = await checkAdmission(credential, projectId);
          const capture = await catalog.library.getExtensionCapture(
            actor,
            projectId,
            captureId,
          );
          const { revisionId } = PassageCaptureQuery.parse(request.query);
          const passage = capture.assets.find(
            (asset) =>
              asset.role === "passage" &&
              asset.revisionId === revisionId.toLowerCase(),
          );
          if (
            capture.kind !== "quote" ||
            !capture.itemId ||
            !passage ||
            !hasPassageRectangles(passage)
          )
            throw new CatalogNotFoundError("Quote passage picture not found.");
          const quote = await catalog.library.getVisibleQuote(
            actor,
            projectId,
            capture.itemId,
          );
          if (quote.sourceId !== capture.sourceId)
            throw new CatalogNotFoundError("Quote passage picture not found.");
        }
        return;
      }
      throw Object.assign(new Error("Not found."), { statusCode: 404 });
    },
  });

  app.register(async (exchange) => {
    exchange.removeContentTypeParser("application/json");
    exchange.addContentTypeParser(
      "application/json",
      { parseAs: "buffer" },
      (_request, body, done) => done(null, body),
    );
    exchange.post(
      credentialPath,
      { bodyLimit: 1_024 },
      async (request, reply) => {
        const proof = request.headers["x-vera-authoring-proof"];
        const body = request.body;
        if (
          typeof proof !== "string" ||
          !/^[A-Za-z0-9_-]{43}$/u.test(proof) ||
          !Buffer.isBuffer(body)
        )
          throw refused();
        const expected = createHmac("sha256", secret)
          .update("vera-authoring-research/v1\n")
          .update(body)
          .digest("base64url");
        if (!timingSafeEqual(Buffer.from(proof), Buffer.from(expected)))
          throw refused();
        let input: unknown;
        try {
          input = JSON.parse(body.toString("utf8"));
        } catch {
          throw refused();
        }
        const parsed = ProofClaims.safeParse(input);
        const time = now();
        if (!parsed.success) throw refused();
        const { issuedAt, ...admission } = parsed.data;
        if (
          issuedAt <= startedAt ||
          issuedAt > time ||
          time - issuedAt > proofWindowMs
        )
          throw refused();
        for (const [key, until] of usedProofs)
          if (until < time) usedProofs.delete(key);
        if (usedProofs.has(proof)) throw refused();
        // Reserve synchronously before the admission query, including concurrent replays.
        usedProofs.set(proof, issuedAt + proofWindowMs);
        const { memberships } = await currentAccess(admission);
        const issued = now();
        if (issued > issuedAt + proofWindowMs) throw refused();
        for (const [key, { expiresAt }] of credentials)
          if (expiresAt <= issued) credentials.delete(key);
        const token = randomBytes(32).toString("base64url");
        credentials.set(token, {
          ...admission,
          memberships,
          expiresAt: issued + credentialLifetimeMs,
        });
        return reply
          .header("cache-control", "no-store")
          .header("x-vera-research-credential", token)
          .code(204)
          .send();
      },
    );
  });

  app.get(transcriptPath, async (request, reply) => {
    const { projectId, videoId } = z
      .object({ projectId: z.uuid(), videoId: z.uuid() })
      .parse(request.params);
    const actor = await checkAdmission(
      bearer(request.headers.authorization),
      projectId,
    );
    const { transcriptVersionId } = z
      .object({ transcriptVersionId: z.uuid().optional() })
      .parse(request.query);
    const { bundle, providerMediaId, tracks } = await publishedTracks(
      catalog,
      actor,
      projectId,
      videoId,
      transcriptVersionId?.toLowerCase(),
    );
    const original = languagesEquivalent(bundle.manifest.sourceLanguage, "en")
      ? tracks.english
      : tracks.original;
    if (!original)
      throw new CatalogConflictError(
        "The active transcript has no original track.",
      );
    return reply.send(
      transcriptWorkspaceResponse(providerMediaId, {
        schemaVersion: 1,
        projectId,
        catalogVideoId: videoId,
        transcriptVersionId: tracks.transcriptVersionId,
        source: "shared-store",
        catalogState: "active_verified",
        original,
        english: tracks.english,
        preferred: {
          state: "ready",
          source: "english",
          transcript: tracks.english,
        },
      }),
    );
  });

  const startCut = (
    actor: AuthenticatedActor,
    request: Parameters<typeof cutLoggedClips>[0],
    media: CutMedia,
    signal: AbortSignal,
  ) => {
    const { projectId } = request;
    return cutLoggedClips(
      request,
      {
        ...media,
        catalog: {
          getAuthorizedClip: ({ clipId }) =>
            catalog.getClipCandidate(actor, projectId, clipId),
          isRightsBasisConfirmed: async () =>
            (await catalog.getProjectRightsBasis(actor, projectId)).state ===
            "confirmed",
        },
        transcripts: {
          async getVerifiedTracks({ clip, sourceLanguageClass }) {
            const own = await catalog.getClipTranscript(
              actor,
              projectId,
              clip.id,
            );
            const { bundle, providerMediaId, tracks } = await publishedTracks(
              catalog,
              actor,
              projectId,
              clip.catalogVideoId,
              own.transcriptVersionId,
            );
            if (
              providerMediaId !== clipExportProviderMediaId(clip.video) ||
              bundle.manifest.version !== clip.selection.transcriptVersion ||
              (clip.video.sourceLanguage &&
                bundle.manifest.sourceLanguage.toLowerCase() !==
                  clip.video.sourceLanguage.toLowerCase())
            )
              throw new CatalogConflictError(
                "The transcript does not match the logged clip.",
              );
            const { english, original, transcriptVersionId } = tracks;
            return {
              english,
              transcriptVersionId,
              ...(original && sourceLanguageClass !== "confirmed_english"
                ? { original }
                : {}),
            };
          },
        },
      },
      signal,
    );
  };

  // Runs before the listener closes, so no cut outlives it or leaves files.
  app.addHook("preClose", async () => {
    closing = true;
    const cuts = [...runningCuts.values()];
    for (const { stop } of cuts) stop.abort();
    await Promise.allSettled(cuts.map(({ clips }) => clips));
  });

  app.post(cutPath, { bodyLimit: 1_024 }, async (request, reply) => {
    const { projectId } = z
      .object({ projectId: z.uuid() })
      .parse(request.params);
    const actor = await checkAdmission(
      bearer(request.headers.authorization),
      projectId,
    );
    // Reading a clip needs membership; starting a download needs an editing role.
    const { rows } = await database.query<{ role: ProjectRole }>(
      `SELECT role FROM public.project_members
       WHERE project_id = $1 AND user_id = $2`,
      [projectId, actor.userId],
    );
    requirePermission(rows[0]?.role, "write");
    const body = ExactCut.parse(request.body);
    if (!cutMedia) throw new ClipSourceDisabledError();
    const key = `${projectId}/${body.clipIds[0]}/${body.expectedClipVersion}`;
    // No await between here and joining the cut, so the cap cannot be overrun.
    if (closing)
      throw tryCutAgain(
        "clip_cut_stopped",
        "Research is closing. Try this clip again shortly.",
      );
    let cut = runningCuts.get(key);
    const joined = cut !== undefined;
    // A stopped cut keeps its place until its files are gone.
    if (cut ? cut.stop.signal.aborted : runningCuts.size >= maxConcurrentCuts) {
      reply.header("retry-after", cutRetryAfterSeconds);
      throw tryCutAgain(
        "clip_cuts_busy",
        "Other clips are being cut right now. Try again in a moment.",
      );
    }
    if (!cut) {
      const stop = new AbortController();
      cut = {
        stop,
        callers: 0,
        clips: startCut(
          actor,
          { projectId, ...body, authorization: request.headers.authorization! },
          cutMedia,
          stop.signal,
        ).finally(() => runningCuts.delete(key)),
      };
      // Every caller may have left by the time it fails.
      cut.clips.catch(() => undefined);
      runningCuts.set(key, cut);
    }
    const { clips, stop } = cut;
    const running = cut;
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      if (--running.callers === 0) stop.abort();
    };
    running.callers++;
    // The request body has ended, so only the response shows a lost caller.
    reply.raw.once("close", leave);
    if (reply.raw.destroyed) leave();
    try {
      if (joined) {
        const clip = await catalog.getClipCandidate(
          actor,
          projectId,
          body.clipIds[0],
        );
        if (clip.version !== body.expectedClipVersion)
          throw new Error(
            "Research catalog no longer matches the expected clip revision.",
          );
      }
      return { clips: await clips };
    } catch (error) {
      if (error instanceof Error && "statusCode" in error) throw error;
      const message = safeClipCutMessage(error);
      if (stop.signal.aborted) throw tryCutAgain("clip_cut_stopped", message);
      throw Object.assign(new Error(message), {
        statusCode: 422,
        code: "clip_cut_failed",
      });
    } finally {
      reply.raw.off("close", leave);
      leave();
    }
  });
  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("cache-control", "no-store");
    return payload;
  });
  return app;
}
