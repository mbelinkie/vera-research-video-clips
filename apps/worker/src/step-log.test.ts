import { expect, it } from "vitest";

import { createTranscriptStepLog } from "./step-log.ts";

it("writes one line of step times per finished job", () => {
  const lines: string[] = [];
  const log = createTranscriptStepLog("captions", (line) => lines.push(line));
  const step = (
    stage: Parameters<typeof log>[0]["stage"],
    durationMs: number,
    outcome: "ok" | "error" = "ok",
  ) => log({ stage, durationMs, outcome });

  step("claim", 4);
  step("claim", 5);
  step("first-claim-age", 1200.4);
  step("caption-discovery", 6800.6);
  step("caption-direct-download", 90, "error");
  expect(lines).toEqual([]);
  step("attempt", 9000.2);
  step("claim", 3);
  step("attempt", 10, "error");

  expect(lines.map((line) => JSON.parse(line))).toEqual([
    {
      time: expect.any(String),
      lane: "captions",
      outcome: "ok",
      totalMs: 9000,
      steps: [
        // The claim that found this job, not the empty one before it.
        { stage: "claim", ms: 5 },
        { stage: "first-claim-age", ms: 1200 },
        { stage: "caption-discovery", ms: 6801 },
        { stage: "caption-direct-download", ms: 90, outcome: "error" },
      ],
    },
    {
      time: expect.any(String),
      lane: "captions",
      outcome: "error",
      totalMs: 10,
      steps: [{ stage: "claim", ms: 3 }],
    },
  ]);
});
