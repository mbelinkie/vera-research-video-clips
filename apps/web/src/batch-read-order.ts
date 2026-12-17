import type { BatchScope } from "./source-batch-handoff.ts";

type BatchRead = Readonly<{ scope: BatchScope }>;

/** One foreground selection/refresh wins over earlier reads. Polling must not
 * supersede a foreground read or starve a slow request. */
export class BatchReadOrder {
  private pending: BatchRead | undefined;

  begin(scope: BatchScope, poll = false): BatchRead | undefined {
    if (poll && this.pending?.scope === scope) return;
    const read = { scope };
    this.pending = read;
    return read;
  }

  current(read: BatchRead, scope: BatchScope): boolean {
    return this.pending === read && read.scope === scope;
  }

  invalidate(): void {
    this.pending = undefined;
  }

  finish(read: BatchRead): void {
    if (this.pending === read) this.pending = undefined;
  }
}
