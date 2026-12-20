import { createHash, randomUUID } from "node:crypto";
import {
  BatchOptionsSchema,
  type AuthenticatedActor,
  type BatchOptions,
} from "@research-video/contracts";
import type { VideoMetadata } from "@research-video/providers";

/** Bind the hint to the exact ordered reviewed inputs and resolved options. */
export function reviewScope(
  actor: AuthenticatedActor,
  projectId: string,
  inputs: readonly string[],
  options: BatchOptions,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        actor.userId,
        actor.externalSubject,
        projectId,
        inputs.map((input) => input.trim()),
        BatchOptionsSchema.parse(options),
      ]),
    )
    .digest("hex");
}

type Snapshot = {
  scope: string;
  expiresAt: number;
  metadata: Map<string, VideoMetadata>;
};

function copyMetadata(metadata: ReadonlyMap<string, VideoMetadata>) {
  return new Map(
    [...metadata].map(([key, value]) => [
      key,
      {
        videoId: value.videoId,
        title: value.title,
        ...(value.channel === undefined ? {} : { channel: value.channel }),
        ...(value.durationMs === undefined
          ? {}
          : { durationMs: value.durationMs }),
        ...(value.sourceLanguage === undefined
          ? {}
          : { sourceLanguage: value.sourceLanguage }),
      },
    ]),
  );
}

/** Process-local performance hint only; never contains authority or admission state. */
export class BatchReviewMetadata {
  private readonly entries = new Map<string, Snapshot>();

  constructor(
    private readonly now = () => Date.now(),
    private readonly ttlMs = 120_000,
    private readonly capacity = 64,
  ) {
    if (
      !Number.isSafeInteger(ttlMs) ||
      ttlMs <= 0 ||
      !Number.isSafeInteger(capacity) ||
      capacity <= 0
    )
      throw new RangeError("Invalid batch review cache limits.");
  }

  put(
    scope: string,
    metadata: ReadonlyMap<string, VideoMetadata>,
  ): string | undefined {
    if (!metadata.size || metadata.size > 500) return undefined;
    const now = this.now();
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(id);
    }
    while (this.entries.size >= this.capacity) {
      const first = this.entries.keys().next();
      if (first.done) break;
      this.entries.delete(first.value);
    }
    const id = randomUUID();
    this.entries.set(id, {
      scope,
      expiresAt: now + this.ttlMs,
      metadata: copyMetadata(metadata),
    });
    return id;
  }

  get(
    id: string | undefined,
    scope: string,
  ): ReadonlyMap<string, VideoMetadata> | undefined {
    if (!id) return undefined;
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(id);
      return undefined;
    }
    return entry.scope === scope ? copyMetadata(entry.metadata) : undefined;
  }
}
