import { rm } from "node:fs/promises";
import {
  CatalogConflictError,
  type ClipFootageRemake,
  type SharedProjectCatalog,
} from "@research-video/catalog";
import type { AppConfig } from "@research-video/config";
import {
  clipExportProviderMediaId,
  type AuthenticatedActor,
  type ClipCandidate,
} from "@research-video/contracts";
import {
  createFullVideoAcquirer,
  FfmpegVideoRangeRenderer,
  FfprobeVideoInspector,
} from "@research-video/media";
import {
  cutLoggedClips,
  locateVerifiedClipCut,
  type ClipCutterDependencies,
} from "../../local-agent/src/clip-cutter.ts";

export type ClipFootageMedia = Omit<
  ClipCutterDependencies,
  "catalog" | "transcripts"
>;

export function clipFootageMedia(
  config: AppConfig,
): ClipFootageMedia | undefined {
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
export async function publishedTracks(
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

/** Cuts a clip's footage as this member: their access and the project's rights
 * basis are checked again before anything is downloaded. */
export async function cutClipFootage(
  catalog: SharedProjectCatalog,
  actor: AuthenticatedActor,
  request: Parameters<typeof cutLoggedClips>[0],
  media: ClipFootageMedia,
  signal: AbortSignal,
  /** Told about each clip once its footage is verified and in place, with the
   * rights basis version in force before the cut started. */
  onMade?: (clip: ClipCandidate, rightsBasisVersion: number) => Promise<void>,
) {
  const { projectId } = request;
  const cut: ClipCandidate[] = [];
  const confirmed =
    onMade && (await catalog.getProjectRightsBasis(actor, projectId));
  const clips = await cutLoggedClips(
    request,
    {
      ...media,
      catalog: {
        async getAuthorizedClip({ clipId }) {
          const clip = await catalog.getClipCandidate(actor, projectId, clipId);
          cut.push(clip);
          return clip;
        },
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
          const selection =
            clip.selection.selectionType === "player_time_range"
              ? clip.selection.transcriptAttachment
              : clip.selection;
          if (
            providerMediaId !== clipExportProviderMediaId(clip.video) ||
            bundle.manifest.version !== selection?.transcriptVersion ||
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
  if (confirmed)
    for (const clip of cut) await onMade?.(clip, confirmed.version);
  return clips;
}

/** Makes a timed clip's footage again as the person who confirmed it (#1189),
 * under a new name, so nothing already made is replaced. */
export async function remakeClipFootage(
  catalog: SharedProjectCatalog,
  remake: ClipFootageRemake,
  media: ClipFootageMedia,
  signal: AbortSignal,
): Promise<void> {
  const { projectId, clipId, clipVersion, confirmedBy } = remake;
  const clip = await catalog.getClipCandidate(confirmedBy, projectId, clipId);
  // A stop between publishing the footage and recording it leaves it in place.
  const { state } = await locateVerifiedClipCut({
    exportDirectory: media.exportDirectory,
    projectId,
    clipId,
    sourceVideoId: clipExportProviderMediaId(clip.video),
    exactClipVersion: clipVersion,
    ...(clip.rangeRevision ? { rangeRevision: clip.rangeRevision } : {}),
    exportStartMs: clip.selection.exportStartMs,
    exportEndMs: clip.selection.exportEndMs,
  });
  if (state === "available") return;
  await cutClipFootage(
    catalog,
    confirmedBy,
    {
      projectId,
      clipIds: [clipId],
      expectedClipVersion: clipVersion,
      authorizationConfirmed: true,
      // The catalog is read in this process; no bearer is sent anywhere.
      authorization: "Bearer in-process",
    },
    {
      ...media,
      acquirer: {
        async acquireAuthorizedVideo(input) {
          await catalog.assertClipFootageRemakeAllowed(remake);
          return media.acquirer.acquireAuthorizedVideo(input);
        },
      },
    },
    signal,
  );
}
