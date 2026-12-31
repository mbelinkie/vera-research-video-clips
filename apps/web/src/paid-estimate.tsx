import type {
  BatchPreflightResponse,
  TranscriptionExecutionPolicy,
} from "@research-video/contracts";

type ShownEstimate = Pick<
  NonNullable<BatchPreflightResponse["paidEstimate"]>,
  "estimateMicros" | "fits"
>;

/** The cost of a reviewed batch, in the same words wherever one is created. */
export function PaidEstimateLine({ estimate }: { estimate: ShownEstimate }) {
  return (
    <p>
      {estimate.estimateMicros === null
        ? "Paid estimate unavailable"
        : `Estimated paid processing: $${(estimate.estimateMicros / 1_000_000).toFixed(2)}`}
      {!estimate.fits && " — exceeds available budget."}
    </p>
  );
}

/**
 * What a batch screen must show for a preflight, and what Create batch may
 * send. An accepted amount only ever comes with the estimate to show.
 */
export function reviewPaidStart(
  preflight: BatchPreflightResponse,
  policy: TranscriptionExecutionPolicy | undefined,
): {
  estimate?: ShownEstimate;
  canStart: boolean;
  notice?: string;
  /** Added to the create request, after the chosen options. */
  start: { acceptedEstimateMicros?: number; translationConsent?: undefined };
} {
  const estimate = preflight.paidEstimate;
  if (estimate) {
    if (estimate.estimateMicros === null)
      return { estimate, canStart: false, start: {} };
    return {
      estimate,
      canStart: estimate.fits,
      start: { acceptedEstimateMicros: estimate.estimateMicros },
    };
  }
  if (policy?.execution === "cloud" && preflight.summary.ready > 0)
    return {
      estimate: { estimateMicros: null, fits: true },
      canStart: false,
      start: {},
    };
  // No cost was shown, so this batch is free. Leave paid translation out of it:
  // a source that turns out to need translating uses the free route.
  return {
    canStart: true,
    ...(preflight.options.translationConsent && preflight.summary.ready > 0
      ? {
          notice:
            "Paid translation did not run because its cost could not be estimated.",
        }
      : {}),
    start: { translationConsent: undefined },
  };
}
