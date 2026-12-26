import {
  CreateTranscriptClipItemRequestSchema,
  LibraryItemSchema,
  languagesEquivalent,
  type CreateTranscriptClipItemRequest,
  type LibraryItem,
  type NormalizedTranscript,
  type PublishedClipEvidenceTracks,
  type TranscriptSelection,
  type PlayerTimeRangeSelection,
  youTubeClipVideoSnapshot,
} from "@research-video/contracts";
import { normalizeYouTubeUrl } from "@research-video/providers";
import {
  buildClipLanguageEvidence,
  derivePlayerRangeTranscriptAttachment,
  deriveTranscriptSelection,
} from "@research-video/transcript";
import {
  hostedClipLanguageEvidence,
  hostedLoggingTracks,
  hostedNativeEnglishTrack,
  hostedSelectionTrack,
} from "./clip-request.ts";
import {
  captureTopics,
  completeCaptureRange,
  parseCaptureTime,
  type CaptureMarks,
} from "./lifted/capture-frame-values.ts";
import {
  jsonWrite,
  projectPath,
  readResearch,
  ResearchRequestError,
  verifyItem,
  type ResearchRequest,
} from "./research-library-data.ts";

export type CaptureSpeech = PlayerTimeRangeSelection["speechStatus"];
export type CaptureAttestation = NonNullable<
  PlayerTimeRangeSelection["noSpeechAttestation"]
>;
type ClipItem = Extract<LibraryItem, { kind: "clip" }>;

export type DesktopPreferredEvidencePolicy =
  | { state: "not_required" }
  | { state: "checking" }
  | { state: "required"; language: string };

export type CaptureSaveInput = {
  desktopPreferredEvidence?: DesktopPreferredEvidencePolicy | undefined;
  canWrite: boolean;
  projectId: string;
  sourceId: string;
  userId: string | undefined;
  providerMediaId: string | undefined;
  details: { sourceId: string; url: string; title: string } | undefined;
  transcript: NormalizedTranscript | undefined;
  published?: PublishedClipEvidenceTracks | undefined;
  marks: CaptureMarks;
  durationMs: number | undefined;
  inText: string;
  outText: string;
  selection: TranscriptSelection | undefined;
  speech: CaptureSpeech | undefined;
  attach: boolean;
  attestation: CaptureAttestation | undefined;
  description: string;
  topics: string;
};

/** The published tracks a clip can be logged from, or why it can't be yet. The
 * save and the hint about where to pick clips both follow this. */
export function captureLoggingTracks(
  published: PublishedClipEvidenceTracks | undefined,
  policy: DesktopPreferredEvidencePolicy | undefined,
  videoId: string,
): { tracks?: ReturnType<typeof hostedLoggingTracks>; refusal?: string } {
  const tracks = published && hostedLoggingTracks(published);
  if (policy?.state === "checking")
    return {
      refusal:
        "Checking the required preferred-language transcript before logging.",
    };
  if (
    policy?.state === "required" &&
    (!published ||
      !tracks ||
      !languagesEquivalent(published.preferredLanguage, policy.language) ||
      tracks.original.track.videoId !== videoId ||
      tracks.english.track.videoId !== videoId ||
      tracks.display.track.videoId !== videoId)
  )
    return {
      refusal:
        "Logging requires the verified preferred-language transcript. Wait for it to become available.",
    };
  return { tracks };
}

export function captureSaveCommand(
  input: CaptureSaveInput,
  idempotencyKey: string,
): CreateTranscriptClipItemRequest {
  if (!input.canWrite || !input.userId)
    throw new Error("This project is read-only for the current member.");
  const range = completeCaptureRange(input.marks, input.durationMs);
  if (
    !range ||
    parseCaptureTime(input.inText) !== range.startMs ||
    parseCaptureTime(input.outText) !== range.endMs
  )
    throw new Error("Choose a complete, valid In and Out range.");
  const details = input.details;
  if (!details || details.sourceId !== input.sourceId || !input.providerMediaId)
    throw new Error("The selected source is not available.");
  const video = normalizeYouTubeUrl(details.url);
  if (
    video.videoId !== input.providerMediaId ||
    (input.transcript && input.transcript.track.videoId !== video.videoId)
  )
    throw new Error("The video or transcript belongs to another source.");
  const { tracks, refusal } = captureLoggingTracks(
    input.published,
    input.desktopPreferredEvidence,
    video.videoId,
  );
  if (refusal) throw new Error(refusal);
  const native = input.published
    ? tracks?.original
    : hostedNativeEnglishTrack(input.transcript);
  const loaded = input.transcript;
  const display = input.published
    ? loaded &&
      hostedSelectionTrack(tracks, {
        trackId: loaded.track.id,
        transcriptVersion: loaded.track.version,
      })
    : native;
  if (
    (tracks && !display) ||
    (display &&
      (display.track.videoId !== video.videoId ||
        display.track.id !== input.transcript?.track.id ||
        display.track.version !== input.transcript.track.version ||
        display.track.contentSha256 !== input.transcript.track.contentSha256))
  )
    throw new Error(
      "The published transcript changed. Select the passage again.",
    );
  let evidence: TranscriptSelection | undefined;
  let selection: TranscriptSelection | PlayerTimeRangeSelection;
  if (input.selection) {
    const selected = input.published
      ? hostedSelectionTrack(tracks, input.selection)
      : display;
    if (!selected)
      throw new Error(
        tracks
          ? "The transcript selection changed. Select the passage again."
          : "Logging requires verified native and required preferred-language tracks.",
      );
    const draft = input.selection;
    evidence = deriveTranscriptSelection({
      transcript: selected,
      anchor: {
        segmentId: draft.firstSegmentId,
        ...(draft.firstTokenId ? { tokenId: draft.firstTokenId } : {}),
      },
      focus: {
        segmentId: draft.lastSegmentId,
        ...(draft.lastTokenId ? { tokenId: draft.lastTokenId } : {}),
      },
      sourceDurationMs: input.durationMs!,
    });
    if (
      draft.trackId !== evidence.trackId ||
      draft.transcriptVersion !== evidence.transcriptVersion ||
      evidence.transcriptStartMs !== range.startMs ||
      evidence.transcriptEndMs !== range.endMs ||
      draft.text !== evidence.text ||
      draft.timingPrecision !== evidence.timingPrecision ||
      draft.transcriptStartMs !== evidence.transcriptStartMs ||
      draft.transcriptEndMs !== evidence.transcriptEndMs
    )
      throw new Error(
        "The transcript selection changed. Select the passage again.",
      );
    selection = evidence;
  } else {
    if (!input.speech)
      throw new Error("Choose the speech status for this manual range.");
    if (
      input.speech === "no_speech" &&
      input.attestation?.actor.id !== input.userId
    )
      throw new Error(
        "A current member must explicitly attest that this range has no speech.",
      );
    if (input.speech === "speech" && !input.attach && !input.description.trim())
      throw new Error(
        "Attach transcript evidence or describe the speech in this range.",
      );
    if (input.speech !== "speech" && !input.description.trim())
      throw new Error("Add a description of what’s on screen in this range.");
    if (input.speech === "speech" && input.attach) {
      if (!display)
        throw new Error(
          "Verified native and required preferred-language transcript evidence is unavailable.",
        );
      evidence = derivePlayerRangeTranscriptAttachment({
        transcript: display,
        sourceStartMs: range.startMs,
        sourceEndMs: range.endMs,
        exportStartMs: range.startMs,
        exportEndMs: range.endMs,
      });
      if (!evidence)
        throw new Error(
          "No verified transcript overlaps this range. Adjust the marks or log with explicit context.",
        );
    }
    selection = {
      selectionType: "player_time_range",
      sourceStartMs: range.startMs,
      sourceEndMs: range.endMs,
      exportStartMs: range.startMs,
      exportEndMs: range.endMs,
      origin: "manual_player",
      speechStatus: input.speech,
      ...(evidence ? { transcriptAttachment: evidence } : {}),
      ...(input.speech === "no_speech" && input.attestation
        ? { noSpeechAttestation: input.attestation }
        : {}),
    };
  }
  const command = CreateTranscriptClipItemRequestSchema.safeParse({
    kind: "clip",
    sourceId: input.sourceId,
    ...(input.published && evidence
      ? {
          publication: {
            transcriptVersionId: input.published.transcriptVersionId,
            ...(input.published.preferredTranslationVersionId
              ? {
                  preferredTranslationVersionId:
                    input.published.preferredTranslationVersionId,
                }
              : {}),
          },
        }
      : {}),
    clip: {
      idempotencyKey,
      video: youTubeClipVideoSnapshot({
        providerMediaId: video.videoId,
        canonicalUrl: video.canonicalUrl,
        title: details.title,
        ...(native ? { sourceLanguage: native.track.language } : {}),
      }),
      selection,
      ...(native && evidence
        ? {
            languageEvidence: tracks
              ? buildClipLanguageEvidence({
                  original: tracks.original,
                  english: tracks.english,
                  ...(tracks.preferred ? { preferred: tracks.preferred } : {}),
                  startMs: evidence.transcriptStartMs,
                  endMs: evidence.transcriptEndMs,
                })
              : hostedClipLanguageEvidence(native, evidence),
          }
        : {}),
      notes: input.description,
      tags: captureTopics(input.topics),
    },
  });
  // A schema error's own message is its raw JSON; show the rule's sentence.
  if (!command.success)
    throw new Error(command.error.issues[0]?.message ?? "Invalid clip.");
  return command.data;
}

/** The clip's own range, or a tighter one: words picked from captions take
 * their measured times as they are logged if those arrived meanwhile (#783). */
function savedRange(
  sent: CreateTranscriptClipItemRequest["clip"]["selection"],
  saved: { startMs: number; endMs: number },
) {
  if (saved.startMs === sent.exportStartMs && saved.endMs === sent.exportEndMs)
    return true;
  return (
    sent.selectionType !== "player_time_range" &&
    sent.timingPrecision !== "word" &&
    Boolean(sent.firstTokenId && sent.lastTokenId) &&
    saved.startMs < sent.exportEndMs &&
    saved.endMs > sent.exportStartMs
  );
}

export type CaptureSaveResult =
  | { state: "saved"; item: ClipItem }
  | { state: "refused"; message: string; stalePublication?: boolean }
  | { state: "ignored" };

/** One in-flight request per mounted source/publication. Ambiguous outcomes retain
 * their original payload/key; changing that payload requires reconciliation first. */
export class CaptureSaveSession {
  private active = true;
  private busy = false;
  private attempt:
    | {
        fingerprint: string;
        key: string;
        uncertain: boolean;
        item?: ClipItem;
      }
    | undefined;
  private controller: AbortController | undefined;
  constructor(
    private readonly newKey = () => "capture:" + crypto.randomUUID(),
  ) {}
  close() {
    this.active = false;
    this.controller?.abort();
  }
  reopen() {
    this.active = true;
  }
  get locked() {
    return this.busy || Boolean(this.attempt?.uncertain);
  }
  clearSaved() {
    if (!this.busy && this.attempt?.item) this.attempt = undefined;
  }
  async save(
    input: CaptureSaveInput,
    request: ResearchRequest,
  ): Promise<CaptureSaveResult> {
    if (!this.active || this.busy) return { state: "ignored" };
    let command: CreateTranscriptClipItemRequest;
    try {
      command = captureSaveCommand(input, "capture:pending");
    } catch (error) {
      return {
        state: "refused",
        message: error instanceof Error ? error.message : "Invalid clip.",
      };
    }
    const fingerprint = JSON.stringify([
      input.projectId,
      input.userId,
      command,
    ]);
    if (this.attempt?.fingerprint !== fingerprint) {
      if (this.attempt?.uncertain)
        return {
          state: "refused",
          message:
            "The previous save may have succeeded. Restore its range, speech, context and Topics and retry before logging a changed clip.",
        };
      this.attempt = { fingerprint, key: this.newKey(), uncertain: false };
    }
    const attempt = this.attempt;
    if (attempt.item) return { state: "ignored" };
    command.clip.idempotencyKey = attempt.key;
    const controller = new AbortController();
    this.controller = controller;
    this.busy = true;
    const previouslyUncertain = attempt.uncertain;
    attempt.uncertain = true;
    try {
      const item = verifyItem(
        await readResearch(
          request,
          projectPath(input.projectId) + "/items",
          LibraryItemSchema,
          {
            ...jsonWrite("POST", command),
            signal: controller.signal,
          },
        ),
        input.projectId,
        input.sourceId,
      );
      if (!this.active || controller.signal.aborted)
        return { state: "ignored" };
      if (
        item.kind !== "clip" ||
        item.createdBy !== input.userId ||
        !savedRange(command.clip.selection, item.content)
      )
        throw new Error(
          "The save receipt did not match this clip. Retry the same draft.",
        );
      attempt.item = item;
      attempt.uncertain = false;
      return { state: "saved", item };
    } catch (error) {
      if (!this.active || controller.signal.aborted)
        return { state: "ignored" };
      // The pinned server transaction checks replay before checking the active
      // publication. This specific conflict therefore proves no write occurred.
      if (
        command.publication &&
        error instanceof ResearchRequestError &&
        error.status === 409 &&
        error.message ===
          "Published clip evidence changed or is unavailable. Reload the transcript and reselect before logging."
      ) {
        attempt.uncertain = false;
        return {
          state: "refused",
          message: error.message,
          stalePublication: true,
        };
      }
      // A definitive validation/permission refusal can be corrected; transport,
      // conflicts and malformed receipts cannot prove the write did not happen.
      if (
        !previouslyUncertain &&
        error instanceof ResearchRequestError &&
        [400, 401, 403, 404, 422].includes(error.status)
      )
        attempt.uncertain = false;
      return {
        state: "refused",
        message: error instanceof Error ? error.message : "Unable to log clip.",
      };
    } finally {
      this.busy = false;
      this.controller = undefined;
    }
  }
}
