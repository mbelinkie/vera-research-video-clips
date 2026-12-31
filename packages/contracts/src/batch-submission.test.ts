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

it("distinguishes single direct intent from named submissions", () => {
  const body = { name: "Immediate review", inputs: ["ReadyVideo1"] };
  expect(
    CreateTranscriptionBatchRequestSchema.parse(body).directAdd,
  ).toBeUndefined();
  expect(
    CreateTranscriptionBatchRequestSchema.parse({ ...body, directAdd: true })
      .directAdd,
  ).toBe(true);
  for (const directAdd of [false, "true", null, 1]) {
    expect(
      CreateTranscriptionBatchRequestSchema.safeParse({ ...body, directAdd })
        .success,
    ).toBe(false);
  }
  expect(
    CreateTranscriptionBatchRequestSchema.safeParse({
      ...body,
      directAdd: true,
      inputs: [],
    }).success,
  ).toBe(false);
  expect(
    CreateTranscriptionBatchRequestSchema.safeParse({
      ...body,
      directAdd: true,
      inputs: ["ReadyVideo1", "FailedVid01"],
    }).success,
  ).toBe(false);
  expect(
    CreateTranscriptionBatchRequestSchema.safeParse({
      ...body,
      inputs: ["ReadyVideo1", "FailedVid01"],
    }).success,
  ).toBe(true);
});
