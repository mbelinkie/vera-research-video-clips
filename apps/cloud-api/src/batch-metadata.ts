import {
  VideoMetadataLookupError,
  type VideoMetadata,
  type VideoMetadataProvider,
} from "@research-video/providers";

type PendingLookup = {
  start: () => void;
  expire: () => void;
};

/**
 * Bound physical provider invocations, including timed-out noncooperative
 * calls. A caller may receive a timeout before the underlying call settles,
 * but its permit is not reusable until settlement.
 */
export class BatchMetadataScheduler {
  private active = 0;
  private readonly pending: PendingLookup[] = [];

  constructor(
    private readonly provider: VideoMetadataProvider,
    private readonly concurrency = 8,
    private readonly resolveDeadlineMs = 4_000,
    private readonly queueDeadlineMs = 30_000,
    private readonly queueCapacity = 1_000,
  ) {}

  resolve(videoId: string): Promise<VideoMetadata> {
    if (
      this.active >= this.concurrency &&
      this.pending.length >= this.queueCapacity
    ) {
      return Promise.reject(
        new VideoMetadataLookupError(
          "queue-full",
          "Metadata lookup queue is full.",
        ),
      );
    }
    return new Promise((resolve, reject) => {
      const entry: PendingLookup = {
        start: () => {
          clearTimeout(queueTimer);
          this.active++;
          const controller = new AbortController();
          const timer = setTimeout(() => {
            const error = new VideoMetadataLookupError(
              "lookup-timeout",
              "Metadata lookup timed out.",
            );
            reject(error);
            controller.abort(error);
          }, this.resolveDeadlineMs);
          // Capture synchronous throws and late rejections, including after
          // the deadline; only actual settlement releases physical capacity.
          void Promise.resolve()
            .then(() => this.provider.resolve(videoId, controller.signal))
            .then(resolve, reject)
            .finally(() => {
              clearTimeout(timer);
              this.active--;
              this.drain();
            });
        },
        expire: () => {
          const index = this.pending.indexOf(entry);
          if (index === -1) return;
          this.pending.splice(index, 1);
          reject(
            new VideoMetadataLookupError(
              "queue-timeout",
              "Metadata lookup queue timed out.",
            ),
          );
        },
      };
      const queueTimer = setTimeout(entry.expire, this.queueDeadlineMs);
      this.pending.push(entry);
      this.drain();
    });
  }

  private drain(): void {
    while (this.active < this.concurrency && this.pending.length > 0) {
      this.pending.shift()!.start();
    }
  }
}

// Shared by overlapping review/create and Chrome submissions using the same
// provider instance. Weak keys avoid retaining providers from closed APIs.
const schedulers = new WeakMap<VideoMetadataProvider, BatchMetadataScheduler>();

export function batchMetadataScheduler(
  provider: VideoMetadataProvider,
): BatchMetadataScheduler {
  let scheduler = schedulers.get(provider);
  if (!scheduler) {
    scheduler = new BatchMetadataScheduler(provider);
    schedulers.set(provider, scheduler);
  }
  return scheduler;
}
