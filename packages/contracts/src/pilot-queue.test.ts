import { describe, expect, it } from "vitest";
import {
  PilotQueueRowSchema,
  PilotQueueListSchema,
  PilotQueueCancelSchema,
  PilotQueueCancelResultSchema,
} from "./pilot-queue.ts";

const row = {
  jobId: "12345678-1234-4234-8234-123456789abc",
  project: "Project",
  title: "Synthetic",
  submitter: null,
  admittedAt: "2026-12-15T10:00:00-05:00",
  attempt: 0,
  generation: 1,
  state: "queued",
};
const cancel = {
  jobId: row.jobId,
  expectedAttempt: 0,
  expectedGeneration: 1,
  idempotencyKey: "cancel-1",
};

describe("private pilot queue contracts", () => {
  it("parses every known state and exact valid envelopes", () => {
    for (const state of ["queued", "running", "canceling", "ineligible"]) {
      const value = { ...row, state };
      expect(PilotQueueRowSchema.parse(value)).toEqual(value);
    }
    const bounds = {
      ...row,
      project: "p".repeat(256),
      title: "t".repeat(256),
      submitter: "s".repeat(256),
      admittedAt: "2026-12-15T15:00:00Z",
      attempt: 1,
      generation: 2,
    };
    expect(PilotQueueRowSchema.parse(bounds)).toEqual(bounds);
    expect(
      PilotQueueListSchema.parse({ jobs: [row, bounds], truncated: false }),
    ).toEqual({ jobs: [row, bounds], truncated: false });
    expect(PilotQueueListSchema.parse({ jobs: [], truncated: true })).toEqual({
      jobs: [],
      truncated: true,
    });
    expect(PilotQueueCancelSchema.parse(cancel)).toEqual(cancel);
    for (const outcome of ["canceled", "canceling"]) {
      expect(PilotQueueCancelResultSchema.parse({ outcome })).toEqual({
        outcome,
      });
    }
  });

  it("rejects every missing required field, extra keys and nonobject envelopes", () => {
    for (const [schema, fixture] of [
      [PilotQueueRowSchema, row],
      [PilotQueueListSchema, { jobs: [row], truncated: false }],
      [PilotQueueCancelSchema, cancel],
      [PilotQueueCancelResultSchema, { outcome: "canceled" }],
    ] as const) {
      for (const key of Object.keys(fixture)) {
        const bad: Record<string, unknown> = { ...fixture };
        delete bad[key];
        expect(schema.safeParse(bad).success, key).toBe(false);
      }
      expect(schema.safeParse({ ...fixture, unexpected: true }).success).toBe(
        false,
      );
      for (const bad of [null, [], "invalid", 1]) {
        expect(schema.safeParse(bad).success).toBe(false);
      }
    }
  });

  it("rejects wrong row field types, bounds and unknown states", () => {
    for (const patch of [
      { jobId: "bad" },
      { jobId: 1 },
      { project: 1 },
      { project: "p".repeat(257) },
      { title: null },
      { title: "t".repeat(257) },
      { submitter: false },
      { submitter: "s".repeat(257) },
      { admittedAt: 1 },
      { admittedAt: "2026-12-15" },
      { admittedAt: "2026-12-15T10:00:00" },
      { attempt: -1 },
      { attempt: 0.5 },
      { attempt: "0" },
      { attempt: Number.MAX_SAFE_INTEGER + 1 },
      { generation: 0 },
      { generation: -1 },
      { generation: 1.5 },
      { generation: "1" },
      { generation: Number.MAX_SAFE_INTEGER + 1 },
      { state: "completed" },
      { state: 1 },
    ]) {
      expect(
        PilotQueueRowSchema.safeParse({ ...row, ...patch }).success,
        JSON.stringify(patch),
      ).toBe(false);
    }
  });

  it("validates nested rows, list type, truncation and the 100-row limit", () => {
    const { submitter: _submitter, ...missingSubmitter } = row;
    for (const jobs of [
      null,
      row,
      "jobs",
      [null],
      [row, { ...row, state: "unknown" }],
      [row, { ...row, unexpected: true }],
      [row, missingSubmitter],
      Array(101).fill(row),
    ]) {
      expect(
        PilotQueueListSchema.safeParse({ jobs, truncated: false }).success,
      ).toBe(false);
    }
    expect(
      PilotQueueListSchema.safeParse({ jobs: [row], truncated: "false" })
        .success,
    ).toBe(false);
    const full = { jobs: Array(100).fill(row), truncated: true };
    expect(PilotQueueListSchema.parse(full)).toEqual(full);
  });

  it("rejects invalid cancel intent and results, accepting exact key bounds", () => {
    for (const patch of [
      { jobId: 1 },
      { jobId: "invalid" },
      { expectedAttempt: -1 },
      { expectedAttempt: 0.1 },
      { expectedAttempt: "0" },
      { expectedAttempt: Number.MAX_SAFE_INTEGER + 1 },
      { expectedGeneration: 0 },
      { expectedGeneration: -1 },
      { expectedGeneration: 1.5 },
      { expectedGeneration: "1" },
      { expectedGeneration: Number.MAX_SAFE_INTEGER + 1 },
      { idempotencyKey: "" },
      { idempotencyKey: "x".repeat(129) },
      { idempotencyKey: 1 },
    ]) {
      expect(
        PilotQueueCancelSchema.safeParse({ ...cancel, ...patch }).success,
        JSON.stringify(patch),
      ).toBe(false);
    }
    for (const idempotencyKey of ["x", "x".repeat(128)]) {
      const value = {
        ...cancel,
        idempotencyKey,
        expectedAttempt: 2,
        expectedGeneration: 3,
      };
      expect(PilotQueueCancelSchema.parse(value)).toEqual(value);
    }
    for (const outcome of ["queued", "cancelled", 1, null]) {
      expect(PilotQueueCancelResultSchema.safeParse({ outcome }).success).toBe(
        false,
      );
    }
  });
});
