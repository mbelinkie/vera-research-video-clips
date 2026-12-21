import type { TranscriptSelection } from "@research-video/contracts";

export type CaptureDraftIdentity = Readonly<{
  projectId: string;
  sourceId: string;
  videoId: string;
  publication: string;
}>;
export type CaptureDraftEvidence = CaptureDraftIdentity &
  Readonly<{
    selection: TranscriptSelection;
    description: string;
    topics: string;
  }>;
export type CaptureRecoveryBinding = Readonly<{
  record(draft: CaptureDraftEvidence | undefined): void;
  take(identity: CaptureDraftIdentity): CaptureDraftEvidence | undefined;
  discard(): void;
}>;

type ScopedDraft = {
  generation: number;
  userId: string;
  draft: CaptureDraftEvidence;
};

/** Tab-local quarantine. Never expose a draft before fresh admission and evidence verification. */
export class CaptureExpiryDraft {
  private current: ScopedDraft | undefined;
  private pending: (ScopedDraft & { admittedGeneration?: number }) | undefined;

  get hasPending() {
    return Boolean(this.pending);
  }

  record(
    generation: number,
    userId: string,
    draft: CaptureDraftEvidence | undefined,
  ) {
    this.current = draft ? { generation, userId, draft } : undefined;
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
        : undefined;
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
  ) {
    const pending = this.pending;
    if (!pending) return undefined;
    if (generation === pending.generation) return undefined;
    if (
      !canWrite ||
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

  take(generation: number, userId: string, identity: CaptureDraftIdentity) {
    const pending = this.pending;
    if (!pending || pending.admittedGeneration === undefined) return undefined;
    this.pending = undefined;
    const { draft } = pending;
    return pending.admittedGeneration === generation &&
      pending.userId === userId &&
      draft.projectId === identity.projectId &&
      draft.sourceId === identity.sourceId &&
      draft.videoId === identity.videoId &&
      draft.publication === identity.publication
      ? draft
      : undefined;
  }
}
