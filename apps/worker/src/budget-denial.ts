export type BudgetDenialCode =
  "monthly_limit_reached" | "paid_estimate_unavailable";

export function isBudgetDenialCode(code: unknown): code is BudgetDenialCode {
  return (
    code === "monthly_limit_reached" || code === "paid_estimate_unavailable"
  );
}

export function budgetDenialMessage(code: BudgetDenialCode): string {
  return code === "monthly_limit_reached"
    ? "This project's monthly limit for paid services is reached. Use the free local route instead."
    : "The paid service estimate is unavailable. Use the free local route instead.";
}

// Only carry the public code and bounded message across the worker boundary.
export class WorkerBudgetDeniedError extends Error {
  readonly retryable = false;
  constructor(readonly code: BudgetDenialCode) {
    super(budgetDenialMessage(code));
  }
}
