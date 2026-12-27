import { expect, it, vi } from "vitest";
import { batchSubmissionFor } from "./source-batch-handoff.ts";

it("retains a failed submission ID only for the same scope and intent", () => {
  const scope = "project A, person A";
  let next = 0;
  const newId = vi.fn(() => String(++next));
  const intent = {
    name: "Fixture",
    inputs: ["ReadyVideo1"],
    priority: "normal",
  };
  const initial = batchSubmissionFor(undefined, scope, intent, newId);
  expect(batchSubmissionFor(initial, scope, { ...intent }, newId)).toBe(
    initial,
  );
  expect(newId).toHaveBeenCalledTimes(1);
  const changed = batchSubmissionFor(
    initial,
    scope,
    { ...intent, priority: "high" },
    newId,
  );
  expect(changed.id).not.toBe(initial.id);
  expect(
    batchSubmissionFor(initial, "project B, person A", intent, newId).id,
  ).not.toBe(initial.id);
  // Successful response clears the receipt; even identical form contents are new.
  expect(batchSubmissionFor(undefined, scope, intent, newId).id).not.toBe(
    initial.id,
  );
});
