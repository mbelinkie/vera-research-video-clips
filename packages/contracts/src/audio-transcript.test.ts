import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  AudioTranscriptClaimRequestSchema,
  AudioTranscriptClaimSchema,
  AudioTranscriptCompletionSchema,
  AudioTranscriptStatusSchema,
} from "./index.ts";

const identity = {
  origin: "file" as const,
  audioSha256: "a".repeat(64),
  durationMs: 2000,
};
const lease = { ...identity, token: randomUUID() };

it("separates the public status from the private, exact-asset lease", () => {
  const status = { state: "pending", active: true, attempt: 1 };
  expect(AudioTranscriptStatusSchema.parse(status)).toEqual(status);
  expect(
    AudioTranscriptStatusSchema.safeParse({ ...status, token: lease.token })
      .success,
  ).toBe(false);
  expect(AudioTranscriptClaimSchema.parse({ status, lease })).toEqual({
    status,
    lease,
  });
  expect(AudioTranscriptClaimRequestSchema.parse(identity)).toEqual({
    ...identity,
    retry: false,
  });
  expect(
    AudioTranscriptClaimRequestSchema.safeParse({
      ...identity,
      token: lease.token,
    }).success,
  ).toBe(false);
  expect(
    AudioTranscriptClaimRequestSchema.safeParse({ ...identity, durationMs: 0 })
      .success,
  ).toBe(false);
  expect(
    AudioTranscriptClaimRequestSchema.safeParse({
      ...identity,
      audioSha256: "wrong",
    }).success,
  ).toBe(false);
});

it("requires a fence for each outcome and does not treat empty speech as a transcript", () => {
  for (const outcome of ["no_speech", "unavailable", "deferred"] as const) {
    expect(
      AudioTranscriptCompletionSchema.parse({ ...lease, outcome }),
    ).toEqual({ ...lease, outcome });
    expect(
      AudioTranscriptCompletionSchema.safeParse({ ...identity, outcome })
        .success,
    ).toBe(false);
  }
  const transcript = {
    audioSha256: identity.audioSha256,
    language: "en",
    model: "fixture",
    segments: [{ startMs: 0, endMs: 1000, text: "A phrase" }],
  };
  expect(
    AudioTranscriptCompletionSchema.parse({
      ...lease,
      outcome: "ready",
      transcript,
    }),
  ).toMatchObject({ outcome: "ready", transcript });
  expect(
    AudioTranscriptCompletionSchema.safeParse({
      ...lease,
      outcome: "ready",
      transcript: { ...transcript, segments: [] },
    }).success,
  ).toBe(false);
  expect(
    AudioTranscriptCompletionSchema.safeParse({
      ...lease,
      outcome: "no_speech",
      transcript,
    }).success,
  ).toBe(false);
});
