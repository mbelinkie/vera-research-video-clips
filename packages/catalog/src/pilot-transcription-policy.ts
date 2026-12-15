export type PilotQueueLimits = Readonly<{
  personOutstanding: number;
  projectOutstanding: number;
  personDaily: number;
  projectDaily: number;
}>;

export type PilotQueueUsage = Readonly<Record<keyof PilotQueueLimits, number>>;

const checks = [
  ["personOutstanding", "Per-person outstanding transcription limit"],
  ["projectOutstanding", "Per-project outstanding transcription limit"],
  ["personDaily", "Per-person daily transcription limit"],
  ["projectDaily", "Per-project daily transcription limit"],
] as const;

export class PilotTranscriptionLimitError extends Error {
  readonly statusCode = 429;
  readonly code = "transcription_queue_limit";

  constructor(
    readonly limitKey: keyof PilotQueueLimits,
    readonly limit: number,
    label: string,
  ) {
    super(
      `${label} (${limit}) reached. ${limitKey.endsWith("Daily") ? "Try again after midnight UTC." : "Try again when outstanding work finishes."}`,
    );
  }
}

/** Called inside the admission transaction, once for each genuinely new admission. */
export function assertPilotQueueAdmission(
  limits: PilotQueueLimits,
  usage: PilotQueueUsage,
): void {
  for (const [key, label] of checks) {
    if (
      !Number.isSafeInteger(limits[key]) ||
      limits[key] < 1 ||
      !Number.isSafeInteger(usage[key]) ||
      usage[key] < 0
    ) {
      throw new Error("Invalid pilot transcription queue accounting.");
    }
    if (usage[key] >= limits[key]) {
      throw new PilotTranscriptionLimitError(key, limits[key], label);
    }
  }
}

export function utcDayBounds(at: Date): { start: string; end: string } {
  if (!Number.isFinite(at.getTime()))
    throw new Error("Invalid admission time.");
  const start = new Date(at);
  start.setUTCHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + 1);
  return { start: start.toISOString(), end: end.toISOString() };
}
