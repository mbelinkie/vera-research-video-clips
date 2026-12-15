import { describe, expect, it } from "vitest";
import {
  budgetDenialMessage,
  isBudgetDenialCode,
  WorkerBudgetDeniedError,
} from "./budget-denial.ts";

describe("worker budget denial", () => {
  it.each([
    [
      "monthly_limit_reached",
      "This project's monthly limit for paid services is reached. Use the free local route instead.",
    ],
    [
      "paid_estimate_unavailable",
      "The paid service estimate is unavailable. Use the free local route instead.",
    ],
  ] as const)(
    "maps %s to an exact nonretryable public error",
    (code, message) => {
      expect(isBudgetDenialCode(code)).toBe(true);
      expect(budgetDenialMessage(code)).toBe(message);
      const error = new WorkerBudgetDeniedError(code);
      expect(error).toBeInstanceOf(Error);
      expect(error).toBeInstanceOf(WorkerBudgetDeniedError);
      expect(error.code).toBe(code);
      expect(error.message).toBe(message);
      expect(error.retryable).toBe(false);
    },
  );

  it("rejects unknown codes without coercion", () => {
    for (const value of [
      undefined,
      null,
      false,
      1,
      "",
      "paid_service_not_allowed",
      "transcription_queue_limit",
      "MONTHLY_LIMIT_REACHED",
      "monthly_limit_reached ",
      "paid_estimate_unavailable ",
      { code: "monthly_limit_reached" },
      ["monthly_limit_reached"],
      new String("paid_estimate_unavailable"),
    ]) {
      expect(isBudgetDenialCode(value), String(value)).toBe(false);
    }
  });
});
