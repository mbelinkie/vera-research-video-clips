import type {
  TranscriptTimingSample,
  TranscriptTimingSink,
} from "./transcript-timing.ts";

/** One line per finished job saying how long each step took (#1179). A lane
 * runs one job at a time, so its last claim and everything since are that job's.
 * On the pilot the claim includes its health check. Claims that found nothing
 * are dropped. The total starts after the claim.
 * The samples hold no IDs, text, paths or addresses, and neither does this. */
export function createTranscriptStepLog(
  lane: "captions" | "speech",
  write: (line: string) => void = (line) => process.stderr.write(line),
): TranscriptTimingSink {
  let steps: TranscriptTimingSample[] = [];
  return (sample) => {
    if (sample.stage === "claim") {
      steps = [sample];
      return;
    }
    if (sample.stage !== "attempt") {
      steps.push(sample);
      return;
    }
    write(
      JSON.stringify({
        time: new Date().toISOString(),
        lane,
        outcome: sample.outcome,
        totalMs: Math.round(sample.durationMs),
        steps: steps.map(({ stage, durationMs, outcome }) => ({
          stage,
          ms: Math.round(durationMs),
          ...(outcome === "error" ? { outcome } : {}),
        })),
      }) + "\n",
    );
    steps = [];
  };
}
