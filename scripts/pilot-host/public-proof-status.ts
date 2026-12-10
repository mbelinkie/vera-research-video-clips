/** Presentation only: local readiness does not establish public proof. */
export type PublicProofState =
  "passed" | "unverified" | "not-configured" | "invalid" | "unknown";

export function publicProofState(
  monitor:
    | {
        configuration: "configured" | "not-configured" | "invalid";
        publicProof: boolean;
      }
    | undefined,
): PublicProofState {
  if (!monitor) return "unknown";
  switch (monitor.configuration) {
    case "configured":
      return monitor.publicProof === true ? "passed" : "unverified";
    case "not-configured":
      return "not-configured";
    case "invalid":
      return "invalid";
  }
}

export function localReadyPublicSummary(state: PublicProofState): string {
  switch (state) {
    case "passed":
      return "Recent protected public probe passed; friend-specific sign-in is not verified.";
    case "unverified":
      return "Tunnel and Research are up, but the configured protected public check has not passed recently. Public reachability is unverified; friend-specific sign-in is not verified.";
    case "not-configured":
      return "Tunnel and Research are up; no external public probe is configured, and friend-specific sign-in is not verified.";
    case "invalid":
      return "Tunnel and Research are up, but the external reachability monitor configuration is invalid. Public reachability and friend-specific sign-in are unverified.";
    case "unknown":
      return "Tunnel and Research are up, but external monitoring status is unknown. Public reachability and friend-specific sign-in are unverified.";
  }
}
