import type { SavedPageRequest } from "@research-video/contracts";

export const LIMITS: Record<string, number>;
export const PAGE_POINTS: number;
export const TIMES: Record<string, number>;
export class LongPageStopped extends Error {
  constructor(reason: string);
  reason: string;
}
export function within<T>(
  promise: Promise<T>,
  ms: number,
  reason?: string,
): Promise<T>;
export function captureLongPage(input: {
  page: { call(name: string, input?: unknown): Promise<any> };
  photograph: (taken: () => void) => Promise<ImageBitmap>;
  quote?: boolean;
  onProgress?: (progress: number) => void;
  onTimeLimit?: () => void;
  onQuoteMoved?: () => void;
  onPicturesComing?: () => void;
  onRestored?: () => void;
  timings?: Record<string, number>;
}): Promise<SavedPageRequest>;
