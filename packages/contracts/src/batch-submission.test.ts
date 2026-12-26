import { expect, it } from "vitest";
import { CreateTranscriptionBatchRequestSchema } from "./index.ts";

it("preserves a stable optional batch submission ID and rejects malformed IDs", () => {
  const body = { name: "Fixture", inputs: ["ReadyVideo1"] };
  const submissionId = "019fbb95-cd76-7920-93fa-e23ba755ee44";
  expect(
    CreateTranscriptionBatchRequestSchema.parse({ ...body, submissionId }),
  ).toMatchObject({ submissionId });
  expect(
    CreateTranscriptionBatchRequestSchema.parse(body).submissionId,
  ).toBeUndefined();
  expect(
    CreateTranscriptionBatchRequestSchema.safeParse({
      ...body,
      submissionId: "invalid",
    }).success,
  ).toBe(false);
});
