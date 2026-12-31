import type { AppConfig } from "@research-video/config";
import {
  ClipCandidateSchema,
  ClipRangeRevisionListSchema,
  ProjectRightsBasisSchema,
} from "@research-video/contracts";
import {
  createFullVideoAcquirer,
  FfmpegVideoRangeRenderer,
  FfprobeVideoInspector,
} from "@research-video/media";
import {
  HttpActiveTranscriptCatalogClient,
  readVerifiedLoggedClipTracks,
  SharedFirstTranscriptResolver,
  type VerifiedTranscriptCache,
} from "@research-video/sync";

import {
  cutLoggedClips,
  locatePinnedClipCut,
  type ClipCatalogReader,
  type ClipCutterDependencies,
  type ClipRevisionCatalogReader,
  type CutLoggedClipsRequest,
  type PinnedClipCutLookup,
} from "./clip-cutter.ts";

/** Only authenticated catalog records, never request-body clip JSON, authorize cutting. */
export class HttpProjectClipCatalog
  implements ClipCatalogReader, ClipRevisionCatalogReader
{
  constructor(
    private readonly baseUrl: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async getAuthorizedClip(input: {
    projectId: string;
    clipId: string;
    authorization: string;
  }) {
    // Parsed and rechecked again against the requested IDs in cutLoggedClips.
    return ClipCandidateSchema.parse(
      await this.getJson(input, `clips/${encodeURIComponent(input.clipId)}`),
    );
  }

  async getAuthorizedRangeRevisions(input: {
    projectId: string;
    clipId: string;
    authorization: string;
  }) {
    return ClipRangeRevisionListSchema.parse(
      await this.getJson(
        input,
        `clips/${encodeURIComponent(input.clipId)}/range-revisions`,
      ),
    );
  }

  async isRightsBasisConfirmed(input: {
    projectId: string;
    authorization: string;
  }) {
    const basis = ProjectRightsBasisSchema.parse(
      await this.getJson(input, "rights-basis"),
    );
    return (
      basis.projectId === input.projectId.toLowerCase() &&
      basis.state === "confirmed"
    );
  }

  private async getJson(
    input: { projectId: string; authorization: string },
    path: string,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetcher(
        `${this.baseUrl}/api/projects/${encodeURIComponent(input.projectId)}/${path}`,
        {
          headers: {
            accept: "application/json",
            authorization: input.authorization,
          },
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        },
      );
    } catch {
      throw new ProjectClipAccessError(
        502,
        "Project clip catalog could not be reached.",
      );
    }
    if (!response.ok) {
      const status = [401, 403, 404].includes(response.status)
        ? response.status
        : 502;
      throw new ProjectClipAccessError(
        status,
        status === 401
          ? "Project clip authentication was refused."
          : status === 403 || status === 404
            ? "Project clip is unavailable to this member."
            : "Project clip catalog request failed.",
      );
    }
    return response.json();
  }
}

export class ProjectClipAccessError extends Error {
  readonly code = "project_clip_access_failed";

  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export class ClipSourceDisabledError extends Error {
  readonly statusCode = 503;
  readonly code = "clip_source_disabled";

  constructor() {
    super(
      "Clip cutting is disabled; set EXPORT_SOURCE_PROVIDER=yt-dlp locally.",
    );
  }
}

/** The foreground CLI and loopback API use the identical authorized cutter. */
export function createClipCutRunner(
  config: AppConfig,
  cache:
    | VerifiedTranscriptCache
    | ((authorization: string) => VerifiedTranscriptCache),
  cloudApiUrl = config.publicApiOrigin ??
    `http://${config.cloudApiHost}:${config.cloudApiPort}`,
): (request: CutLoggedClipsRequest) => ReturnType<typeof cutLoggedClips> {
  const acquirer = createFullVideoAcquirer({
    mode: config.exportSourceProvider,
    ytDlpPath: config.ytDlpPath,
  });
  if (!acquirer) {
    return async () => {
      throw new ClipSourceDisabledError();
    };
  }
  const deps: ClipCutterDependencies = {
    catalog: new HttpProjectClipCatalog(cloudApiUrl),
    transcripts: {
      getVerifiedTracks: async ({
        clip,
        authorization,
        sourceLanguageClass,
      }) => {
        const published = new HttpActiveTranscriptCatalogClient(
          cloudApiUrl,
          authorization,
        );
        const resolution = await new SharedFirstTranscriptResolver(
          {
            getActiveTranscript: () =>
              published.getClipTranscript(clip.projectId, clip.id),
          },
          typeof cache === "function" ? cache(authorization) : cache,
        ).resolve(clip.projectId, clip.catalogVideoId);
        return readVerifiedLoggedClipTracks({
          resolution,
          clip,
          sourceLanguageClass,
        });
      },
    },
    acquirer,
    inspector: new FfprobeVideoInspector({ executable: config.ffprobePath }),
    renderer: new FfmpegVideoRangeRenderer({
      executable: config.ffmpegPath,
      ffprobe: config.ffprobePath,
    }),
    exportDirectory: config.clipExportDir,
  };
  return (request) => cutLoggedClips(request, deps);
}

/**
 * Resolves a clip-version pin (an authoring snapshot's `clipVersion`) to the
 * verified local cut of exactly that saved range, or reports why there is none.
 */
export function createPinnedClipCutLocator(
  config: AppConfig,
  cloudApiUrl = config.publicApiOrigin ??
    `http://${config.cloudApiHost}:${config.cloudApiPort}`,
): (input: {
  projectId: string;
  clipId: string;
  clipVersion: number;
  authorization: string;
}) => Promise<PinnedClipCutLookup> {
  const revisions = new HttpProjectClipCatalog(cloudApiUrl);
  return (input) =>
    locatePinnedClipCut(input, {
      revisions,
      exportDirectory: config.clipExportDir,
    });
}
