import type {
  PublishedClipEvidenceTracks,
  TranscriptSelection,
} from "@research-video/contracts";
import type { CaptureDraft } from "./youtube-source-view.tsx";

export type CaptureDraftIdentity = Readonly<{
  projectId: string;
  sourceId: string;
  videoId: string;
  publication: string;
}>;
export type CaptureDraftEvidence = CaptureDraftIdentity &
  Readonly<{
    selection: TranscriptSelection;
    timingPublication?: PublishedClipEvidenceTracks;
    description: string;
    topics: string;
  }>;
export type CaptureMetadataDraft = CaptureDraftIdentity &
  Readonly<{
    description: string;
    topics: string;
    manual?: Omit<CaptureDraft, "selection">;
    selection?: never;
    timingPublication?: never;
  }>;
export type CaptureRecordedDraft = CaptureDraftEvidence | CaptureMetadataDraft;
/** A changed publication carries historical evidence, never a ready-to-use selection. */
export type CaptureRecoveryResult =
  | Readonly<{ kind: "exact" | "changed"; draft: CaptureDraftEvidence }>
  | Readonly<{ kind: "metadata"; draft: CaptureMetadataDraft }>;

export type CaptureRecoveryBinding = Readonly<{
  record(draft: CaptureRecordedDraft | undefined): void;
  take(identity: CaptureDraftIdentity): CaptureRecoveryResult | undefined;
  discard(): void;
}>;

type ScopedDraft = {
  generation: number;
  userId: string;
  admissionEpoch: number;
  draft: CaptureRecordedDraft;
};

/** Tab-local quarantine. Never expose a draft before fresh admission and evidence verification. */
export class CaptureExpiryDraft {
  private current: ScopedDraft | undefined;
  private pending:
    | (ScopedDraft & { admittedGeneration?: number; sameGeneration?: boolean })
    | undefined;

  get hasPending() {
    return Boolean(this.pending);
  }

  record(
    generation: number,
    userId: string,
    draft: CaptureRecordedDraft | undefined,
    admissionEpoch: number,
  ) {
    this.current =
      draft && Number.isSafeInteger(admissionEpoch) && admissionEpoch > 0
        ? { generation, userId, admissionEpoch, draft }
        : undefined;
  }

  clearCurrent() {
    this.current = undefined;
  }

  clear() {
    this.clearCurrent();
    this.pending = undefined;
  }

  expire(generation: number, userId: string) {
    const current = this.current;
    this.clearCurrent();
    this.pending =
      current?.generation === generation && current.userId === userId
        ? current
        : this.pending?.userId === userId &&
            this.pending.admittedGeneration === undefined
          ? { ...this.pending, sameGeneration: false }
          : undefined;
  }

  /** An unavailable membership read hides the live draft without deleting it. */
  quarantine(generation: number, userId: string) {
    const current = this.current;
    this.clearCurrent();
    if (current?.generation === generation && current.userId === userId)
      this.pending = { ...current, sameGeneration: true };
    else if (this.pending?.userId === userId)
      delete this.pending.admittedGeneration;
  }

  acceptAccount(userId: string | undefined) {
    if (this.pending && this.pending.userId !== userId) this.clear();
  }

  projectFor(userId: string) {
    const pending = this.pending;
    return pending?.userId === userId ? pending.draft.projectId : undefined;
  }

  admit(
    generation: number,
    userId: string,
    projectId: string,
    canWrite: boolean,
    admissionEpoch: number,
  ) {
    const pending = this.pending;
    if (!pending) return undefined;
    if (generation === pending.generation && !pending.sameGeneration)
      return undefined;
    if (
      !canWrite ||
      pending.admissionEpoch !== admissionEpoch ||
      pending.userId !== userId ||
      pending.draft.projectId !== projectId ||
      (pending.admittedGeneration !== undefined &&
        pending.admittedGeneration !== generation)
    ) {
      this.clear();
      return undefined;
    }
    pending.admittedGeneration = generation;
    return { projectId, sourceId: pending.draft.sourceId };
  }

  take(
    generation: number,
    userId: string,
    identity: CaptureDraftIdentity,
    admissionEpoch: number,
  ): CaptureRecoveryResult | undefined {
    const pending = this.pending;
    if (!pending || pending.admittedGeneration === undefined) return undefined;
    this.pending = undefined;
    const { draft } = pending;
    return pending.admittedGeneration === generation &&
      pending.userId === userId &&
      pending.admissionEpoch === admissionEpoch &&
      draft.projectId === identity.projectId &&
      draft.sourceId === identity.sourceId &&
      draft.videoId === identity.videoId
      ? draft.selection
        ? {
            kind:
              draft.publication === identity.publication ? "exact" : "changed",
            draft,
          }
        : { kind: "metadata", draft }
      : undefined;
  }
}
