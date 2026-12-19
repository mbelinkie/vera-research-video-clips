import { expect, it } from "vitest";
import {
  admissionReadFailure,
  membershipAdmission,
  sameAdmission,
} from "./membership-admission.ts";
const projectId = "1d78f47b-d087-4fba-8f6b-32a945d328d5";
const userId = "8af90887-f514-4f50-8a87-204109ca6411";
const row = {
  projectId,
  userId,
  role: "researcher",
  version: 1,
  admissionEpoch: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};
it("#307 retains only the exact scoped admission, not the role version", () => {
  const previous = membershipAdmission({ membership: row }, projectId, userId)!;
  expect(previous).toEqual({ projectId, userId, admissionEpoch: 1 });
  expect(
    sameAdmission(
      previous,
      membershipAdmission(
        { membership: { ...row, role: "editor", version: 2 } },
        projectId,
        userId,
      ),
    ),
  ).toBe(true);
  expect(
    sameAdmission(
      previous,
      membershipAdmission(
        { membership: { ...row, version: 3, admissionEpoch: 3 } },
        projectId,
        userId,
      ),
    ),
  ).toBe(false);
  for (const invalid of [
    undefined,
    {},
    { membership: { ...row, admissionEpoch: undefined } },
    { membership: { ...row, admissionEpoch: 0 } },
    { membership: { ...row, projectId: userId } },
    { membership: { ...row, userId: projectId } },
  ])
    expect(
      sameAdmission(previous, membershipAdmission(invalid, projectId, userId)),
    ).toBe(false);
  expect(sameAdmission(undefined, undefined)).toBe(false);
});

it("#307 distinguishes an explicit scoped denial from unavailable verification", () => {
  const error = (status: number, code: string) =>
    Object.assign(new Error("membership read failed"), { status, code });
  expect(admissionReadFailure(error(403, "project_access_denied"))).toEqual({
    status: "denied",
  });
  for (const failure of [
    error(503, "unavailable"),
    error(403, "forbidden"),
    error(404, "not_found"),
    error(401, "unauthenticated"),
    new TypeError("network"),
    undefined,
  ]) {
    expect(admissionReadFailure(failure)).toEqual({ status: "unavailable" });
  }
});
