import { createHash, randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";

import {
  ClipCandidateSchema,
  rightsBasisRequiredMessage,
  type ClipCandidate,
  type ClipRangeRevisionList,
} from "@research-video/contracts";
import {
  assertRegularMediaFile,
  assertSafeDirectory,
  hashMediaFile,
  type FullSourceAcquirer,
  type MediaInspector,
  type RangeRenderer,
  type SourceAudioClock,
} from "@research-video/media";
import type { VerifiedLoggedClipTracks } from "@research-video/sync";
import {
  clipRelativeSrt,
  deriveClipRelativeSrtCues,
} from "@research-video/transcript";
import { z } from "zod";

import {
  commitCutClock,
  verifyCutAudioStartOffset,
  type TranscriptClockEvidence,
} from "./clip-cut-clock.ts";

const ClipCutRequestSchema = z
  .object({
    projectId: z.uuid(),
    clipIds: z.array(z.uuid()).min(1).max(20),
    authorization: z.string().regex(/^Bearer\s+[^\s]+$/u),
    authorizationConfirmed: z.literal(true),
    expectedClipVersion: z.number().int().positive().optional(),
  })
  .refine(
    (request) => new Set(request.clipIds).size === request.clipIds.length,
    {
      message: "Duplicate clip IDs are not allowed.",
    },
  )
  .refine(
    (request) =>
      request.expectedClipVersion === undefined || request.clipIds.length === 1,
    { message: "An expected clip revision requires exactly one clip ID." },
  );

type SourceLanguageClass =
  "confirmed_english" | "foreign" | "mixed" | "unknown";

export interface ClipCatalogReader {
  /** Must GET through authenticated project-scoped cloud catalog, never from caller JSON. */
  getAuthorizedClip(input: {
    projectId: string;
    clipId: string;
    authorization: string;
  }): Promise<ClipCandidate>;
  isRightsBasisConfirmed(input: {
    projectId: string;
    authorization: string;
  }): Promise<boolean>;
}

export class ClipCutRightsBasisRequiredError extends Error {
  readonly statusCode = 409;
  readonly code = "rights_basis_required";

  constructor() {
    super(rightsBasisRequiredMessage);
  }
}

export interface TranscriptReader {
  /** Must return checked immutable artifacts bound to the logged track/version. */
  getVerifiedTracks(input: {
    clip: ClipCandidate;
    authorization: string;
    sourceLanguageClass: SourceLanguageClass;
  }): Promise<VerifiedLoggedClipTracks>;
}

export type CutLoggedClipsRequest = z.input<typeof ClipCutRequestSchema>;

export type CutClipResult = {
  clipId: string;
  videoId: string;
  folder: string;
  mediaPath: string;
  subtitlePaths: string[];
  manifestPath: string;
};

export type ClipCutterDependencies = {
  catalog: ClipCatalogReader;
  transcripts: TranscriptReader;
  acquirer: FullSourceAcquirer;
  inspector: MediaInspector;
  renderer: RangeRenderer;
  /** A fixed operator-configured absolute directory, not a request field. */
  exportDirectory: string;
  /** Test seam: failing cleanup must never be translated to success. */
  removeScratch?: (scratchDirectory: string) => Promise<void>;
  /** Test seam at the actual package publication boundary. */
  beforePromote?: (stage: string, target: string) => Promise<void>;
  afterPromote?: (target: string) => Promise<void>;
};

type PreparedClip = {
  clip: ClipCandidate;
  transcriptSelection: { trackId: string; transcriptVersion: number };
  tracks: VerifiedLoggedClipTracks;
  sourceLanguageClass: SourceLanguageClass;
  target: string;
};

function pinnedTrack({ transcriptSelection, tracks }: PreparedClip) {
  return [tracks.english.track, tracks.original?.track].find(
    (track) => track?.id === transcriptSelection.trackId,
  );
}

function sourceLanguageClass(clip: ClipCandidate): SourceLanguageClass {
  const language = clip.video.sourceLanguage?.toLowerCase();
  if (language && /^en(?:-|$)/u.test(language)) return "confirmed_english";
  if (language === "mixed") return "mixed";
  if (!language || language === "und" || language === "unknown")
    return "unknown";
  return "foreign";
}

/**
 * Package folder for one saved range of a clip. A clip never revised keeps
 * its historical `<clipId>` folder; every later saved range gets its own
 * `<clipId>-r<N>` folder, so a new cut can never overwrite or be mistaken for
 * the verified bytes of an earlier range.
 */
export function clipCutPackageName(
  clipId: string,
  rangeRevision: number | undefined,
): string {
  return rangeRevision && rangeRevision > 1
    ? `${clipId}-r${rangeRevision}`
    : clipId;
}

function assertPinnedTracks(item: PreparedClip): void {
  const { clip, tracks, sourceLanguageClass: kind } = item;
  const { trackId, transcriptVersion } = item.transcriptSelection;
  if (
    tracks.english.track.kind !== "english" ||
    !/^en(?:-|$)/iu.test(tracks.english.track.language) ||
    tracks.english.track.videoId !== clip.video.youtubeVideoId ||
    tracks.english.track.version !== transcriptVersion ||
    (kind !== "confirmed_english" &&
      (!tracks.original ||
        tracks.original.track.kind !== "original" ||
        tracks.original.track.videoId !== clip.video.youtubeVideoId ||
        (clip.video.sourceLanguage !== undefined &&
          kind === "foreign" &&
          tracks.original.track.language.toLowerCase() !==
            clip.video.sourceLanguage.toLowerCase()) ||
        tracks.original.track.version !== transcriptVersion ||
        tracks.original.track.id === tracks.english.track.id ||
        tracks.english.track.sourceTrackId !== tracks.original.track.id)) ||
    ![tracks.english.track.id, tracks.original?.track.id].includes(trackId)
  ) {
    throw new Error(
      "Logged clip has no matching verified original/English track and version.",
    );
  }
  // The authenticated composition is responsible for verifying the bundle's
  // project/video/manifest identity; this boundary rechecks the exposed tracks.
  const { exportStartMs, exportEndMs } = clip.selection;
  clipRelativeSrt({
    transcript: tracks.english,
    startMs: exportStartMs,
    endMs: exportEndMs,
  });
  if (kind !== "confirmed_english") {
    clipRelativeSrt({
      transcript: tracks.original!,
      startMs: exportStartMs,
      endMs: exportEndMs,
    });
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function verifyGone(path: string): Promise<void> {
  if (await exists(path)) {
    throw new Error("Full source cleanup could not be verified.");
  }
}

async function createExportRoot(root: string): Promise<void> {
  if (!isAbsolute(root) || root.includes("\0")) {
    throw new Error("Export root must be an absolute configured directory.");
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  await assertSafeDirectory(root);
}

type ManifestArtifact = {
  name: string;
  byteSize: number;
  sha256: string;
  language?: string;
  trackId?: string;
  trackVersion?: number;
  cueCount?: number;
};

async function verifiedArtifact(
  stage: string,
  name: string,
): Promise<ManifestArtifact> {
  const path = join(stage, name);
  return {
    name,
    byteSize: await assertRegularMediaFile(path),
    sha256: await hashMediaFile(path),
  };
}

async function verifyPackage(
  directory: string,
  manifestName: string,
  manifestSha256: string,
  artifacts: ManifestArtifact[],
): Promise<void> {
  await assertSafeDirectory(directory);
  const expected = [
    manifestName,
    ...artifacts.map((artifact) => artifact.name),
  ].sort();
  const actual = (await readdir(directory)).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error("Clip package contains missing or unverified files.");
  }
  for (const artifact of artifacts) {
    const verified = await verifiedArtifact(directory, artifact.name);
    if (
      verified.byteSize !== artifact.byteSize ||
      verified.sha256 !== artifact.sha256
    ) {
      throw new Error("Clip package bytes changed during staging.");
    }
  }
  if ((await hashMediaFile(join(directory, manifestName))) !== manifestSha256) {
    throw new Error("Clip package manifest changed during staging.");
  }
  const manifest = JSON.parse(
    await readFile(join(directory, manifestName), "utf8"),
  ) as {
    artifacts?: ManifestArtifact[];
  };
  if (JSON.stringify(manifest.artifacts) !== JSON.stringify(artifacts)) {
    throw new Error("Clip package manifest did not match verified artifacts.");
  }
}

type CutStageWitness = {
  name: string;
  dev: string;
  ino: string;
  birthtimeNs: string;
};

/**
 * What the cutter itself verified when it prepared a package, kept outside the
 * package folder. The folder's own manifest only vouches for itself, so a
 * later lookup trusts these digests, never hashes read back from the package.
 */
type CutDigestRecord = {
  schemaVersion: 1;
  clipId: string;
  rangeRevision: number;
  exportStartMs: number;
  exportEndMs: number;
  manifestSha256: string;
  artifacts: ManifestArtifact[];
  /**
   * Set when the record was written by the first lookup of a package cut
   * before records existed, not by the cutter. Its digests are what the
   * package's own checksums said at that lookup.
   */
  legacyAdopted?: true;
  /** The private directory renamed into the package at publication. */
  stageWitness?: CutStageWitness;
};

const CutDigestDirectory = ".cut-digests";

function cutDigestPath(root: string, packageName: string): string {
  return join(root, CutDigestDirectory, `${packageName}.json`);
}

async function writeCutDigestRecord(
  root: string,
  packageName: string,
  record: CutDigestRecord,
): Promise<string> {
  const directory = join(root, CutDigestDirectory);
  await mkdir(directory, { mode: 0o700, recursive: true });
  await assertSafeDirectory(directory);
  const path = cutDigestPath(root, packageName);
  // Publish a complete file atomically, without replacing an existing record.
  const scratch = await mkdtemp(join(directory, ".record-"));
  try {
    const staged = join(scratch, "digest.json");
    await writeFile(staged, JSON.stringify(record, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    await link(staged, path);
    return path;
  } finally {
    await rm(scratch, { recursive: true });
  }
}

function validArtifact(value: unknown): value is ManifestArtifact {
  const artifact = value as Partial<ManifestArtifact> | null;
  return (
    !!artifact &&
    typeof artifact.name === "string" &&
    artifact.name === basename(artifact.name) &&
    artifact.name !== "." &&
    artifact.name !== ".." &&
    !artifact.name.includes("\\") &&
    !artifact.name.includes("\0") &&
    typeof artifact.byteSize === "number" &&
    Number.isSafeInteger(artifact.byteSize) &&
    artifact.byteSize > 0 &&
    typeof artifact.sha256 === "string" &&
    /^[a-f0-9]{64}$/u.test(artifact.sha256)
  );
}

function validCutStageWitness(value: unknown): value is CutStageWitness {
  const witness = value as Partial<CutStageWitness> | null;
  return (
    !!witness &&
    typeof witness.name === "string" &&
    /^\.stage-[A-Za-z0-9]{6}$/u.test(witness.name) &&
    typeof witness.dev === "string" &&
    /^(0|[1-9][0-9]*)$/u.test(witness.dev) &&
    typeof witness.ino === "string" &&
    /^[1-9][0-9]*$/u.test(witness.ino) &&
    typeof witness.birthtimeNs === "string" &&
    /^-?(0|[1-9][0-9]*)$/u.test(witness.birthtimeNs)
  );
}

async function cutStageWitness(stage: string): Promise<CutStageWitness> {
  const entry = await lstat(stage, { bigint: true });
  const witness = {
    name: basename(stage),
    dev: entry.dev.toString(),
    ino: entry.ino.toString(),
    birthtimeNs: entry.birthtimeNs.toString(),
  };
  if (!entry.isDirectory() || !validCutStageWitness(witness)) {
    throw new Error("Cut stage identity is invalid.");
  }
  return witness;
}

async function matchesPrivateCutStage(
  root: string,
  witness: CutStageWitness,
): Promise<boolean> {
  try {
    const entry = await lstat(join(root, witness.name), { bigint: true });
    return (
      entry.isDirectory() &&
      entry.dev.toString() === witness.dev &&
      entry.ino.toString() === witness.ino &&
      entry.birthtimeNs.toString() === witness.birthtimeNs
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function parseCutDigestRecord(bytes: string): CutDigestRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(bytes);
  } catch {
    return undefined;
  }
  const record = value as Partial<CutDigestRecord> | null;
  if (
    !record ||
    record.schemaVersion !== 1 ||
    typeof record.clipId !== "string" ||
    !Number.isSafeInteger(record.rangeRevision) ||
    !Number.isSafeInteger(record.exportStartMs) ||
    !Number.isSafeInteger(record.exportEndMs) ||
    (record.legacyAdopted !== undefined && record.legacyAdopted !== true) ||
    (record.stageWitness !== undefined &&
      (record.legacyAdopted || !validCutStageWitness(record.stageWitness))) ||
    typeof record.manifestSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(record.manifestSha256) ||
    !Array.isArray(record.artifacts) ||
    !record.artifacts.length ||
    !record.artifacts.every(validArtifact) ||
    new Set(record.artifacts.map((artifact) => artifact.name)).size !==
      record.artifacts.length
  ) {
    return undefined;
  }
  return record as CutDigestRecord;
}

/**
 * Called only under the exclusive per-clip writer lock. A missing package is
 * not proof of a failed promotion: only the exact surviving private directory
 * from the digest's own attempt proves it has not been renamed into place.
 */
async function retireUnpromotedCutDigest(
  root: string,
  target: string,
  expected: CutDigestRecord,
  ownedOnly = false,
): Promise<boolean> {
  const path = cutDigestPath(root, basename(target));
  if (await exists(target)) return false;
  if (!(await exists(path))) return false;
  await assertSafeDirectory(join(root, CutDigestDirectory));
  await assertRegularMediaFile(path);
  const record = parseCutDigestRecord(await readFile(path, "utf8"));
  if (
    !record?.stageWitness ||
    record.legacyAdopted ||
    record.clipId !== expected.clipId ||
    record.rangeRevision !== expected.rangeRevision ||
    record.exportStartMs !== expected.exportStartMs ||
    record.exportEndMs !== expected.exportEndMs ||
    (ownedOnly &&
      (record.stageWitness.name !== expected.stageWitness?.name ||
        record.stageWitness.dev !== expected.stageWitness.dev ||
        record.stageWitness.ino !== expected.stageWitness.ino ||
        record.stageWitness.birthtimeNs !==
          expected.stageWitness.birthtimeNs)) ||
    !(await matchesPrivateCutStage(root, record.stageWitness)) ||
    (await exists(target))
  ) {
    return false;
  }
  // Retire the digest FIRST: losing the stage first would erase the proof
  // that this record is safe to replace.
  await rm(path);
  await rm(join(root, record.stageWitness.name), { recursive: true });
  return true;
}

// Allow small timestamp/encoder rounding (and a video frame for slower
// footage), never the container's duration as a substitute for stream evidence.
function coversRequestedRange(
  startMs: number | undefined,
  durationMs: number | undefined,
  wantedMs: number,
  toleranceMs: number,
): boolean {
  return (
    startMs !== undefined &&
    durationMs !== undefined &&
    Number.isSafeInteger(startMs) &&
    Number.isSafeInteger(durationMs) &&
    durationMs > 0 &&
    Math.abs(startMs) <= toleranceMs &&
    durationMs >= wantedMs - toleranceMs &&
    startMs + durationMs >= wantedMs - toleranceMs
  );
}

async function renderClip(
  item: PreparedClip,
  sourcePath: string,
  sourceDurationMs: number,
  root: string,
  deps: ClipCutterDependencies,
  sourceAudioClock: SourceAudioClock | undefined,
  signal?: AbortSignal,
): Promise<CutClipResult> {
  const { clip, tracks, sourceLanguageClass: kind } = item;
  const { exportStartMs: startMs, exportEndMs: endMs } = clip.selection;
  if (endMs > sourceDurationMs) {
    throw new Error("Logged clip range is beyond the available source video.");
  }
  const target = item.target;
  if (await exists(target))
    throw new Error("Clip package already exists; refusing overwrite.");
  const stage = await mkdtemp(join(root, ".stage-"));
  let preserveStage = false;
  let promoted = false;
  const mediaName = `${clip.id}.mp4`;
  const manifestName = `${clip.id}.json`;
  const mediaPath = join(stage, mediaName);
  const identity = {
    clipId: clip.id,
    clipVersion: clip.version,
    projectId: clip.projectId,
    exportStartMs: startMs,
    exportEndMs: endMs,
  };
  try {
    if (signal?.aborted) throw new Error("Clip cut canceled.");
    const selectedTrack = pinnedTrack(item);
    const alignment = selectedTrack?.alignment;
    const clock = await deps.renderer.render({
      sourcePath,
      outputPath: mediaPath,
      startMs,
      endMs,
      ...(alignment?.audio ? { alignmentAudio: alignment.audio } : {}),
      ...(sourceAudioClock ? { sourceAudioClock } : {}),
      ...(signal ? { signal } : {}),
    });
    await assertRegularMediaFile(mediaPath);
    const media = await deps.inspector.inspect(mediaPath);
    const wanted = endMs - startMs;
    if (
      media.videoCodec !== "h264" ||
      media.audioCodec !== "aac" ||
      !Number.isSafeInteger(media.durationMs) ||
      Math.abs(media.durationMs - wanted) > 500
    ) {
      throw new Error(
        "Rendered MP4 failed duration or H.264/AAC verification.",
      );
    }
    // MP4 time is clip-relative. Cap frame rounding at the existing
    // container tolerance; AAC encoder rounding normally fits within 100 ms.
    const frameMs = media.videoFrameDurationMs;
    const videoToleranceMs =
      frameMs !== undefined && Number.isSafeInteger(frameMs) && frameMs > 0
        ? Math.min(500, Math.max(100, frameMs))
        : 100;
    if (
      !coversRequestedRange(
        media.videoStartMs,
        media.videoDurationMs,
        wanted,
        videoToleranceMs,
      ) ||
      !coversRequestedRange(
        media.audioStartMs,
        media.audioDurationMs,
        wanted,
        100,
      )
    ) {
      throw new Error(
        "Rendered MP4 failed per-stream range coverage verification.",
      );
    }
    const clockEvidence: TranscriptClockEvidence | undefined =
      clock && selectedTrack && alignment?.audio
        ? {
            schemaVersion: 1,
            transcriptVersionId: tracks.transcriptVersionId,
            trackId: selectedTrack.id,
            trackVersion: selectedTrack.version,
            trackContentSha256: selectedTrack.contentSha256,
            alignmentFingerprint: alignment.fingerprint,
            alignmentAudioSha256: alignment.audio.hash,
            firstFrame: clock.firstFrame,
            frameDuration: clock.frameDuration,
            frameCount: clock.frameCount,
          }
        : undefined;
    if (clock && clockEvidence)
      await commitCutClock(
        mediaPath,
        identity,
        clockEvidence,
        clock.audioStartOffset,
      );
    const videoArtifact = await verifiedArtifact(stage, mediaName);
    const artifacts: ManifestArtifact[] = [videoArtifact];
    const subtitleNames: string[] = [];
    // An encoder may produce a slightly shorter actual duration. Sidecars
    // must never extend beyond it, regardless of the requested cut length.
    const subtitleEndMs = Math.min(endMs, startMs + media.durationMs);
    const sidecars = [
      { name: `${clip.id}.en.srt`, transcript: tracks.english, language: "en" },
      ...(kind === "confirmed_english"
        ? []
        : [
            {
              name: `${clip.id}.${tracks.original!.track.language}.srt`,
              transcript: tracks.original!,
              language: tracks.original!.track.language,
            },
          ]),
    ];
    for (const sidecar of sidecars) {
      if (
        !/^[A-Za-z0-9-]{2,35}$/u.test(sidecar.language) ||
        (sidecar.name === `${clip.id}.en.srt` && sidecar.language !== "en")
      ) {
        throw new Error("Required subtitle language identifier is unsafe.");
      }
      const cues = deriveClipRelativeSrtCues({
        transcript: sidecar.transcript,
        startMs,
        endMs: subtitleEndMs,
      });
      if (cues.some((cue) => cue.endMs > media.durationMs)) {
        throw new Error("Subtitle cue exceeds the verified output duration.");
      }
      await writeFile(
        join(stage, sidecar.name),
        clipRelativeSrt({
          transcript: sidecar.transcript,
          startMs,
          endMs: subtitleEndMs,
        }),
        { flag: "wx", mode: 0o600 },
      );
      const verified = await verifiedArtifact(stage, sidecar.name);
      artifacts.push({
        ...verified,
        language: sidecar.language,
        trackId: sidecar.transcript.track.id,
        trackVersion: sidecar.transcript.track.version,
        cueCount: cues.length,
      });
      subtitleNames.push(sidecar.name);
    }
    const manifest = {
      schemaVersion: 1,
      ...identity,
      cutDigestRequired: true,
      catalogVideoId: clip.catalogVideoId,
      sourceVideoId: clip.video.youtubeVideoId,
      transcriptVersionId: tracks.transcriptVersionId,
      selectionTrackId: item.transcriptSelection.trackId,
      selectionTrackVersion: item.transcriptSelection.transcriptVersion,
      ...(clip.rangeRevision && clip.rangeRevision > 1
        ? { rangeRevision: clip.rangeRevision }
        : {}),
      sourceLanguageClass: kind,
      outputDurationMs: media.durationMs,
      ...(clock && clockEvidence
        ? {
            audioStartOffset: clock.audioStartOffset,
            transcriptClock: {
              mediaSha256: videoArtifact.sha256,
              ...clockEvidence,
            },
          }
        : {}),
      artifacts,
    };
    if (clockEvidence) {
      await verifyCutAudioStartOffset(mediaPath, manifest, {
        ...identity,
        mediaSha256: videoArtifact.sha256,
      });
    }
    const manifestBytes = JSON.stringify(manifest, null, 2) + "\n";
    const manifestSha256 = createHash("sha256")
      .update(manifestBytes)
      .digest("hex");
    await writeFile(join(stage, manifestName), manifestBytes, {
      flag: "wx",
      mode: 0o600,
    });
    await verifyPackage(stage, manifestName, manifestSha256, artifacts);
    if (await exists(target))
      throw new Error("Clip package already exists; refusing overwrite.");
    const packageName = basename(target);
    // A recut may restore the package, but the first trusted digest still
    // determines whether a saved pin can use it.
    const record: CutDigestRecord = {
      schemaVersion: 1,
      clipId: clip.id,
      rangeRevision: clip.rangeRevision ?? 1,
      exportStartMs: startMs,
      exportEndMs: endMs,
      manifestSha256,
      artifacts,
      stageWitness: await cutStageWitness(stage),
    };
    await retireUnpromotedCutDigest(root, target, record);
    // Keep the witness if publication or retirement becomes ambiguous.
    preserveStage = true;
    try {
      await writeCutDigestRecord(root, packageName, record).catch(
        (error: NodeJS.ErrnoException & { dest?: string }) => {
          if (
            error.code !== "EEXIST" ||
            (error.dest ?? error.path) !== cutDigestPath(root, packageName)
          ) {
            throw error;
          }
          // This attempt did not publish the existing immutable record.
          preserveStage = false;
        },
      );
      await deps.beforePromote?.(stage, target);
      if (await exists(target))
        throw new Error("Clip package already exists; refusing overwrite.");
      await rename(stage, target);
      promoted = true;
      preserveStage = false;
      await deps.afterPromote?.(target);
      await verifyPackage(target, manifestName, manifestSha256, artifacts);
    } catch (error) {
      if (!promoted && preserveStage) {
        if (
          (await retireUnpromotedCutDigest(root, target, record, true)) ||
          !(await exists(cutDigestPath(root, packageName)))
        ) {
          preserveStage = false;
        }
      }
      throw error;
    }
    return {
      clipId: clip.id,
      videoId: clip.video.youtubeVideoId,
      folder: target,
      mediaPath: join(target, mediaName),
      subtitlePaths: subtitleNames.map((name) => join(target, name)),
      manifestPath: join(target, manifestName),
    };
  } finally {
    // Never touch a promoted package or a stage still witnessing a digest.
    if (!promoted && !preserveStage && (await exists(stage)))
      await rm(stage, { recursive: true });
  }
}

/**
 * Foreground, local-only owner. The caller's bearer is passed to authenticated
 * readers; no caller-supplied source URL, path or transcript bytes are trusted.
 */
export async function cutLoggedClips(
  requestInput: CutLoggedClipsRequest,
  deps: ClipCutterDependencies,
  signal?: AbortSignal,
): Promise<CutClipResult[]> {
  const request = ClipCutRequestSchema.parse(requestInput);
  if (signal?.aborted) throw new Error("Clip cut canceled.");
  const prepared: PreparedClip[] = [];
  // All authorization, pinned-track, language and cue checks happen BEFORE
  // creating any source scratch or invoking yt-dlp.
  for (const clipId of request.clipIds) {
    const clip = ClipCandidateSchema.parse(
      await deps.catalog.getAuthorizedClip({
        projectId: request.projectId,
        clipId,
        authorization: request.authorization,
      }),
    );
    if (
      clip.id !== clipId ||
      clip.projectId !== request.projectId ||
      !/^[A-Za-z0-9_-]{11}$/u.test(clip.video.youtubeVideoId)
    ) {
      throw new Error(
        "Authenticated clip identity or source video does not match.",
      );
    }
    if (
      request.expectedClipVersion !== undefined &&
      clip.version !== request.expectedClipVersion
    ) {
      throw new Error(
        "Research catalog no longer matches the expected clip revision.",
      );
    }
    const kind = sourceLanguageClass(clip);
    const tracks = await deps.transcripts.getVerifiedTracks({
      clip,
      authorization: request.authorization,
      sourceLanguageClass: kind,
    });
    const transcriptSelection =
      clip.selection.selectionType === "player_time_range"
        ? clip.selection.transcriptAttachment
        : clip.selection;
    if (!transcriptSelection)
      throw new Error(
        "Logged clip has no matching verified original/English track and version.",
      );
    const target = join(
      deps.exportDirectory,
      request.expectedClipVersion === undefined
        ? clipCutPackageName(clip.id, clip.rangeRevision)
        : `${clip.id}-v${clip.version}`,
    );
    const item = {
      clip,
      transcriptSelection,
      tracks,
      sourceLanguageClass: kind,
      target,
    };
    assertPinnedTracks(item);
    prepared.push(item);
  }
  // A foreground cut needs confirmed rights unless this revision was exported.
  if (
    prepared.some(({ clip }) => clip.exportStatus !== "complete") &&
    !(await deps.catalog.isRightsBasisConfirmed({
      projectId: request.projectId,
      authorization: request.authorization,
    }))
  )
    throw new ClipCutRightsBasisRequiredError();
  await createExportRoot(deps.exportDirectory);
  const lockRoot = join(deps.exportDirectory, ".locks");
  await mkdir(lockRoot, { mode: 0o700, recursive: true });
  await assertSafeDirectory(lockRoot);
  const acquiredLocks: string[] = [];
  try {
    for (const item of prepared) {
      if (await exists(item.target))
        throw new Error("Clip package already exists; refusing overwrite.");
      const lockPath = join(lockRoot, `${item.clip.id}.lock`);
      const handle = await open(lockPath, "wx", 0o600);
      acquiredLocks.push(lockPath);
      await handle.close();
    }
    const byVideo = new Map<string, PreparedClip[]>();
    for (const item of prepared) {
      const id = item.clip.video.youtubeVideoId;
      const group = byVideo.get(id) ?? [];
      group.push(item);
      byVideo.set(id, group);
    }
    const results: CutClipResult[] = [];
    for (const [videoId, group] of byVideo) {
      if (signal?.aborted) throw new Error("Clip cut canceled.");
      const scratch = await mkdtemp(join(deps.exportDirectory, ".scratch-"));
      let groupError: unknown;
      try {
        const video = await deps.acquirer.acquireAuthorizedVideo({
          videoId,
          scratchDirectory: scratch,
          authorizationConfirmed: true,
          ...(signal ? { signal } : {}),
        });
        if (
          video.videoId !== videoId ||
          video.format !== "mp4" ||
          video.scratchPath !== join(scratch, `video-${videoId}.mp4`) ||
          video.byteSize !==
            (await assertRegularMediaFile(video.scratchPath)) ||
          video.contentSha256 !== (await hashMediaFile(video.scratchPath)) ||
          JSON.stringify(await readdir(scratch)) !==
            JSON.stringify([`video-${videoId}.mp4`])
        ) {
          throw new Error(
            "Source media did not match the verified acquisition.",
          );
        }
        const info = await deps.inspector.inspect(video.scratchPath);
        if (!Number.isSafeInteger(info.durationMs) || info.durationMs <= 0) {
          throw new Error("Source video duration is invalid.");
        }
        const hasAlignment = group.some(
          (item) => pinnedTrack(item)?.alignment?.audio,
        );
        const sourceAudioClock = hasAlignment
          ? await deps.renderer.prepareSourceClock?.({
              sourcePath: video.scratchPath,
              scratchDirectory: scratch,
              ...(signal ? { signal } : {}),
            })
          : undefined;
        for (const item of group) {
          results.push(
            await renderClip(
              item,
              video.scratchPath,
              info.durationMs,
              deps.exportDirectory,
              deps,
              sourceAudioClock,
              signal,
            ),
          );
        }
      } catch (error) {
        groupError = error;
      }
      try {
        await (deps.removeScratch ?? ((path) => rm(path, { recursive: true })))(
          scratch,
        );
        await verifyGone(scratch);
      } catch {
        // Safety dominates even a completed, playable staged package.
        throw new Error(
          "Full source cleanup failed; clip export is not complete.",
        );
      }
      if (groupError) throw groupError;
    }
    return results;
  } finally {
    // Only remove our exclusive lock files. Existing exported folders survive.
    for (const lock of acquiredLocks.reverse()) await rm(lock);
  }
}

/**
 * A package cut before the cutter kept digest records has nothing trusted to
 * compare with. On its first lookup it is adopted: its own checksums must
 * verify against the files, and its clip, revision and bounds must be those of
 * the revision the pin resolves to. Its digests are then recorded as
 * legacy-adopted and used from then on, so anything replaced after adoption is
 * caught. Anything already changed on disk before this first lookup goes
 * unnoticed, which is the accepted cost of keeping intact old cuts usable.
 */
async function adoptLegacyCut(input: {
  exportDirectory: string;
  packageName: string;
  folder: string;
  manifestName: string;
  manifestBytes: Buffer;
  clipId: string;
  rangeRevision: number;
  exportStartMs: number;
  exportEndMs: number;
}): Promise<
  | { record: CutDigestRecord }
  | { unavailable: "range_mismatch" | "bytes_unverifiable" }
> {
  const unverifiable = { unavailable: "bytes_unverifiable" as const };
  let manifest: {
    clipId?: unknown;
    rangeRevision?: unknown;
    exportStartMs?: unknown;
    exportEndMs?: unknown;
    artifacts?: unknown;
  };
  try {
    manifest = JSON.parse(input.manifestBytes.toString("utf8"));
  } catch {
    return unverifiable;
  }
  if (manifest.clipId !== input.clipId) return unverifiable;
  if (
    (manifest.rangeRevision ?? 1) !== input.rangeRevision ||
    manifest.exportStartMs !== input.exportStartMs ||
    manifest.exportEndMs !== input.exportEndMs
  ) {
    return { unavailable: "range_mismatch" };
  }
  const artifacts = manifest.artifacts;
  if (
    !Array.isArray(artifacts) ||
    !artifacts.length ||
    !artifacts.every(
      (artifact) =>
        artifact &&
        typeof artifact.name === "string" &&
        artifact.name === basename(artifact.name) &&
        Number.isSafeInteger(artifact.byteSize) &&
        typeof artifact.sha256 === "string" &&
        /^[a-f0-9]{64}$/u.test(artifact.sha256),
    )
  ) {
    return unverifiable;
  }
  const manifestSha256 = createHash("sha256")
    .update(input.manifestBytes)
    .digest("hex");
  try {
    await verifyPackage(
      input.folder,
      input.manifestName,
      manifestSha256,
      artifacts as ManifestArtifact[],
    );
  } catch {
    return unverifiable;
  }
  const record: CutDigestRecord = {
    schemaVersion: 1,
    clipId: input.clipId,
    rangeRevision: input.rangeRevision,
    exportStartMs: input.exportStartMs,
    exportEndMs: input.exportEndMs,
    manifestSha256,
    artifacts: artifacts as ManifestArtifact[],
    legacyAdopted: true,
  };
  try {
    await writeCutDigestRecord(
      input.exportDirectory,
      input.packageName,
      record,
    );
  } catch (error) {
    // A concurrent lookup adopted it first: use what it recorded.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return unverifiable;
    try {
      await assertRegularMediaFile(
        cutDigestPath(input.exportDirectory, input.packageName),
      );
      const existing = parseCutDigestRecord(
        await readFile(
          cutDigestPath(input.exportDirectory, input.packageName),
          "utf8",
        ),
      );
      return existing ? { record: existing } : unverifiable;
    } catch {
      return unverifiable;
    }
  }
  return { record };
}

export type VerifiedClipCutLookup =
  | { state: "available"; cut: CutClipResult }
  | {
      state: "unavailable";
      reason: "not_cut" | "range_mismatch" | "bytes_unverifiable";
    };

/**
 * Finds the already verified cut for one exact saved range of a clip, for
 * example the earlier range an authoring snapshot is pinned to. It never cuts
 * and never substitutes: if that range was never cut, if a package under that
 * name was cut from different bounds, or if its bytes no longer verify, the
 * condition is reported instead of returning another revision's media.
 */
type VerifiedCutInput = {
  exportDirectory: string;
  clipId: string;
  rangeRevision?: number;
  exportStartMs: number;
  exportEndMs: number;
  projectId?: string;
  sourceVideoId?: string;
  firstClipVersion?: number;
  lastClipVersion?: number;
  exactClipVersion?: number;
};

export async function locateVerifiedClipCut(
  input: VerifiedCutInput,
): Promise<VerifiedClipCutLookup> {
  const unavailable = {
    state: "unavailable",
    reason: "bytes_unverifiable",
  } as const;
  if (
    !z.uuid().safeParse(input.clipId).success ||
    !Number.isSafeInteger(input.rangeRevision ?? 1) ||
    (input.rangeRevision ?? 1) < 1 ||
    (input.exactClipVersion !== undefined &&
      (!Number.isSafeInteger(input.exactClipVersion) ||
        input.exactClipVersion < 1))
  )
    return unavailable;
  const packageName =
    input.exactClipVersion === undefined
      ? clipCutPackageName(input.clipId, input.rangeRevision)
      : `${input.clipId}-v${input.exactClipVersion}`;
  const folder = join(input.exportDirectory, packageName);
  const manifestName = `${input.clipId}.json`;
  const manifestPath = join(folder, manifestName);
  let manifestBytes: Buffer;
  try {
    await assertRegularMediaFile(manifestPath);
    manifestBytes = await readFile(manifestPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { state: "unavailable", reason: "not_cut" };
    return unavailable;
  }
  let manifest: {
    clipId?: unknown;
    projectId?: unknown;
    sourceVideoId?: unknown;
    clipVersion?: number;
    cutDigestRequired?: unknown;
    rangeRevision?: number;
    exportStartMs?: number;
    exportEndMs?: number;
    artifacts?: ManifestArtifact[];
  };
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    return unavailable;
  }
  if (
    !manifest ||
    manifest.clipId !== input.clipId ||
    (input.projectId !== undefined && manifest.projectId !== input.projectId) ||
    (input.sourceVideoId !== undefined &&
      manifest.sourceVideoId !== input.sourceVideoId) ||
    typeof manifest.sourceVideoId !== "string" ||
    (input.exactClipVersion !== undefined &&
      manifest.clipVersion !== input.exactClipVersion) ||
    (manifest.clipVersion !== undefined &&
      (!Number.isSafeInteger(manifest.clipVersion) ||
        manifest.clipVersion < (input.firstClipVersion ?? 1) ||
        manifest.clipVersion > (input.lastClipVersion ?? Infinity))) ||
    ((input.rangeRevision ?? 1) > 1 && manifest.clipVersion === undefined)
  )
    return unavailable;
  if (
    (manifest.rangeRevision ?? 1) !== (input.rangeRevision ?? 1) ||
    manifest.exportStartMs !== input.exportStartMs ||
    manifest.exportEndMs !== input.exportEndMs
  )
    return { state: "unavailable", reason: "range_mismatch" };
  if (
    !Array.isArray(manifest.artifacts) ||
    !manifest.artifacts.every(validArtifact) ||
    !manifest.artifacts.some(
      (artifact) => artifact.name === `${input.clipId}.mp4`,
    )
  )
    return unavailable;
  // The digests recorded when the cutter prepared this package are the only
  // trusted source. Hashes the package reports about itself prove nothing: a
  // replaced MP4 can come with a rewritten manifest entry that agrees with it.
  let record: CutDigestRecord | undefined;
  let missing = false;
  const digestPath = cutDigestPath(input.exportDirectory, packageName);
  try {
    await assertRegularMediaFile(digestPath);
    record = parseCutDigestRecord(await readFile(digestPath, "utf8"));
  } catch (error) {
    missing = (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  if (!record) {
    // Never bootstrap trust for a revised cut, nor replace a malformed record.
    if (
      !missing ||
      (input.rangeRevision ?? 1) !== 1 ||
      manifest.cutDigestRequired !== undefined
    )
      return unavailable;
    const adopted = await adoptLegacyCut({
      exportDirectory: input.exportDirectory,
      packageName,
      folder,
      manifestName,
      manifestBytes,
      clipId: input.clipId,
      rangeRevision: input.rangeRevision ?? 1,
      exportStartMs: input.exportStartMs,
      exportEndMs: input.exportEndMs,
    });
    if ("unavailable" in adopted) {
      return { state: "unavailable", reason: adopted.unavailable };
    }
    record = adopted.record;
  }
  if (
    record.clipId !== input.clipId ||
    (record.legacyAdopted &&
      ((input.rangeRevision ?? 1) !== 1 ||
        manifest.cutDigestRequired !== undefined))
  ) {
    return { state: "unavailable", reason: "bytes_unverifiable" };
  }
  if (
    record.rangeRevision !== (input.rangeRevision ?? 1) ||
    record.exportStartMs !== input.exportStartMs ||
    record.exportEndMs !== input.exportEndMs
  ) {
    return { state: "unavailable", reason: "range_mismatch" };
  }
  if (
    createHash("sha256").update(manifestBytes).digest("hex") !==
    record.manifestSha256
  ) {
    return { state: "unavailable", reason: "bytes_unverifiable" };
  }
  if (JSON.stringify(manifest.artifacts) !== JSON.stringify(record.artifacts)) {
    return { state: "unavailable", reason: "bytes_unverifiable" };
  }
  try {
    // A visible package alongside the exact still-private stage is not a
    // committed publication of this digest. Never bootstrap trust from it.
    if (
      record.stageWitness &&
      (await exists(join(input.exportDirectory, record.stageWitness.name)))
    ) {
      return unavailable;
    }
    await verifyPackage(
      folder,
      manifestName,
      record.manifestSha256,
      record.artifacts,
    );
  } catch {
    return { state: "unavailable", reason: "bytes_unverifiable" };
  }
  const media = record.artifacts.find(
    (artifact) => artifact.name === `${input.clipId}.mp4`,
  );
  if (!media) return { state: "unavailable", reason: "bytes_unverifiable" };
  return {
    state: "available",
    cut: {
      clipId: input.clipId,
      // The catalog video id is not repeated in the manifest; the source video
      // id is, and is what callers of a cut result use.
      videoId: String(manifest.sourceVideoId ?? ""),
      folder,
      mediaPath: join(folder, media.name),
      subtitlePaths: record.artifacts
        .filter((artifact) => artifact.name.endsWith(".srt"))
        .map((artifact) => join(folder, artifact.name)),
      manifestPath,
    },
  };
}

export interface ClipRevisionCatalogReader {
  /** Must GET through the authenticated project-scoped cloud catalog. */
  getAuthorizedRangeRevisions(input: {
    projectId: string;
    clipId: string;
    authorization: string;
  }): Promise<ClipRangeRevisionList>;
}

export type PinnedClipCutLookup =
  VerifiedClipCutLookup | { state: "unavailable"; reason: "unknown_version" };

/**
 * The verified cut for the saved range a pin names. A pin is a clip version
 * (for example an authoring snapshot's `clipVersion`); the range it resolves
 * to comes from the authenticated catalog's revision history, never from the
 * caller, and never from the clip's current range. A pin that no revision
 * covers, or a range never cut or no longer verifiable, is reported as such.
 */
export async function locatePinnedClipCut(
  input: {
    projectId: string;
    clipId: string;
    clipVersion: number;
    authorization: string;
  },
  deps: { revisions: ClipRevisionCatalogReader; exportDirectory: string },
): Promise<PinnedClipCutLookup> {
  const history = await deps.revisions.getAuthorizedRangeRevisions({
    projectId: input.projectId,
    clipId: input.clipId,
    authorization: input.authorization,
  });
  if (
    history.projectId !== input.projectId ||
    history.clipId !== input.clipId
  ) {
    throw new Error("Authenticated clip identity does not match.");
  }
  // A pin outside 1..currentClipVersion names a version that never existed. It
  // never resolves to the current media.
  if (
    !Number.isSafeInteger(input.clipVersion) ||
    input.clipVersion < 1 ||
    input.clipVersion > history.currentClipVersion
  ) {
    return { state: "unavailable", reason: "unknown_version" };
  }
  const revision = history.revisions.find(
    (candidate) =>
      candidate.clipId === input.clipId &&
      candidate.projectId === input.projectId &&
      candidate.firstClipVersion <= input.clipVersion &&
      input.clipVersion <= (candidate.lastClipVersion ?? Infinity),
  );
  if (!revision) return { state: "unavailable", reason: "unknown_version" };
  const lookup = {
    exportDirectory: deps.exportDirectory,
    clipId: input.clipId,
    projectId: input.projectId,
    sourceVideoId: revision.video.youtubeVideoId,
    rangeRevision: revision.rangeRevision,
    firstClipVersion: revision.firstClipVersion,
    lastClipVersion: revision.lastClipVersion ?? history.currentClipVersion,
    exportStartMs: revision.selection.exportStartMs,
    exportEndMs: revision.selection.exportEndMs,
  };
  // A version-specific preparation has precedence, and may not be replaced
  // with a different cut if its existing package fails verification.
  const versionPackage = `${input.clipId}-v${input.clipVersion}`;
  if (
    (await exists(join(deps.exportDirectory, versionPackage))) ||
    (await exists(cutDigestPath(deps.exportDirectory, versionPackage)))
  ) {
    return locateVerifiedClipCut({
      ...lookup,
      exactClipVersion: input.clipVersion,
    });
  }
  return locateVerifiedClipCut(lookup);
}
