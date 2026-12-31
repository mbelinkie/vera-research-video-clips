/**
 * Why a switched-off control is off, for a screen reader (#914). Each entry is
 * a condition that turns the control off and what to say about it; the first
 * that holds wins. With none, the control is on and has no description.
 */
export function offReason(
  ...causes: readonly (readonly [cause: unknown, reason: string])[]
): string | undefined {
  return causes.find(([cause]) => cause)?.[1] || undefined;
}

export const waitReason = "Wait for the current operation to finish.";
export const viewerReason = "Read-only — you cannot change this project.";

/** For lifted buttons, which have no slot for a description. */
export function describeOff(
  control: Element | null | undefined,
  reason: string | undefined,
): void {
  if (reason) control?.setAttribute("aria-description", reason);
  else control?.removeAttribute("aria-description");
}
