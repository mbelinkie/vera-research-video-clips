import { expect, test } from "vitest";
import {
  ObservedShellModeSchema,
  OwnProjectShellStateSchema,
  PlannedDowntimeDismissalSchema,
  ShellActivityRevisionSchema,
} from "./index.ts";

test("306 watermarks preserve bigint precision, reject invalid revisions and unknown fields", () => {
  for (const revision of ["0", "9007199254740993", "9223372036854775807"]) {
    expect(ShellActivityRevisionSchema.parse(revision)).toBe(revision);
  }
  for (const revision of [
    "-1",
    "01",
    "9223372036854775808",
    "1.5",
    "not-a-number",
    1,
  ]) {
    expect(ShellActivityRevisionSchema.safeParse(revision).success).toBe(false);
  }
  expect(
    ObservedShellModeSchema.safeParse({
      mode: "research",
      revision: null,
      admissionEpoch: 1,
    }).success,
  ).toBe(true);
  expect(
    ObservedShellModeSchema.safeParse({
      mode: "authoring",
      revision: "10",
      admissionEpoch: 1,
      userId: "other",
    }).success,
  ).toBe(false);
  expect(
    OwnProjectShellStateSchema.safeParse({
      lastMode: "view",
      researchSeenRevision: null,
      authoringSeenRevision: null,
    }).success,
  ).toBe(false);
  expect(
    PlannedDowntimeDismissalSchema.safeParse({
      revision: "00000000-0000-4000-8000-000000000001",
      userId: "other",
    }).success,
  ).toBe(false);
});
