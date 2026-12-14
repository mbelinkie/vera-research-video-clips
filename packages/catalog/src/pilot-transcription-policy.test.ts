import { describe, expect, it } from "vitest";
import {
  assertPilotQueueAdmission,
  utcDayBounds,
  type PilotQueueLimits,
} from "./pilot-transcription-policy.ts";

const limits = {
  personOutstanding: 5,
  projectOutstanding: 20,
  personDaily: 10,
  projectDaily: 50,
};
const below = {
  personOutstanding: 4,
  projectOutstanding: 19,
  personDaily: 9,
  projectDaily: 49,
};

describe("pilot queue policy", () => {
  it("allows the final available slot in every window", () => {
    expect(() => assertPilotQueueAdmission(limits, below)).not.toThrow();
  });
  it.each(Object.keys(limits) as (keyof PilotQueueLimits)[])(
    "refuses %s at and over its limit",
    (key) => {
      for (const count of [limits[key], limits[key] + 1]) {
        try {
          assertPilotQueueAdmission(limits, { ...below, [key]: count });
          throw new Error("Expected refusal");
        } catch (error) {
          expect(error).toMatchObject({
            statusCode: 429,
            code: "transcription_queue_limit",
            limitKey: key,
            limit: limits[key],
            message: expect.stringContaining(`(${limits[key]}) reached`),
          });
          expect((error as Error).message).toContain(
            key.endsWith("Daily")
              ? "midnight UTC"
              : "outstanding work finishes",
          );
        }
      }
    },
  );
  it("fails closed on corrupt accounting", () => {
    for (const bad of [-1, NaN, 1.5, Infinity]) {
      expect(() =>
        assertPilotQueueAdmission(limits, { ...below, personDaily: bad }),
      ).toThrow("Invalid pilot transcription queue accounting");
    }
  });
  it("uses a half-open UTC day across midnight, DST, and year rollover", () => {
    expect(utcDayBounds(new Date("2026-03-08T23:59:59.999Z"))).toEqual({
      start: "2026-03-08T00:00:00.000Z",
      end: "2026-03-09T00:00:00.000Z",
    });
    expect(utcDayBounds(new Date("2026-03-09T00:00:00.000Z"))).toEqual({
      start: "2026-03-09T00:00:00.000Z",
      end: "2026-03-10T00:00:00.000Z",
    });
    expect(utcDayBounds(new Date("2026-12-31T23:59:59.999Z"))).toEqual({
      start: "2026-12-31T00:00:00.000Z",
      end: "2027-01-01T00:00:00.000Z",
    });
    expect(() => utcDayBounds(new Date(NaN))).toThrow("Invalid admission time");
  });
});
