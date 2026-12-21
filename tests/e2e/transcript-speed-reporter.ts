import { readFileSync } from "node:fs";
import type {
  FullResult,
  Reporter,
  TestCase,
  TestResult,
} from "@playwright/test/reporter";

type Sample = {
  acknowledgmentMs: number;
  savedFindMs: number;
  readyVisibilityMs: number;
  targetMs: number;
  acknowledgmentTargetMet: boolean;
};

// The managed checkout is disposable. Emit the raw samples and summary in its
// durable command log, rather than depending on surviving attachment files.
export default class TranscriptSpeedReporter implements Reporter {
  private samples: Sample[] = [];

  onTestEnd(_test: TestCase, result: TestResult) {
    if (result.status !== "passed") return;
    const attachment = result.attachments.find(
      ({ name }) => name === "transcript-latency-695",
    );
    const bytes =
      attachment?.body ??
      (attachment?.path ? readFileSync(attachment.path) : undefined);
    if (bytes) {
      const sample: Sample = JSON.parse(bytes.toString("utf8"));
      if (
        [
          sample.acknowledgmentMs,
          sample.savedFindMs,
          sample.readyVisibilityMs,
        ].every((ms) => Number.isFinite(ms) && ms >= 0)
      )
        this.samples.push(sample);
    }
  }

  async onEnd(result: FullResult) {
    if (result.status !== "passed") return;
    if (this.samples.length !== 5) {
      console.error("Expected five completed #695 browser timing samples");
      return { status: "failed" as const };
    }
    const summary = Object.fromEntries(
      (["acknowledgmentMs", "savedFindMs", "readyVisibilityMs"] as const).map(
        (key) => {
          const sorted = this.samples.map((s) => s[key]).sort((a, b) => a - b);
          return [
            key,
            {
              p50Ms: sorted[Math.ceil(sorted.length * 0.5) - 1],
              p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
            },
          ];
        },
      ),
    );
    console.log(
      JSON.stringify({
        fixture: "mocked-network-browser",
        samples: this.samples,
        summary,
        acknowledgmentTargetMisses: this.samples.filter(
          (s) => !s.acknowledgmentTargetMet,
        ).length,
        targetMs: 500,
      }),
    );
  }
}
