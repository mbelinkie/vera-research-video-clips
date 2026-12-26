import { describe, expect, it } from "vitest";
import type { ProjectInvitation } from "@research-video/contracts";

import { invitedByLine } from "./invitation-names.ts";

const invitation = (createdAt: string): ProjectInvitation => ({
  id: "inv",
  projectId: "harbor",
  projectName: "Harbor Lights Explainer",
  invitee: { id: "theo", handle: "theo" },
  inviter: { id: "mira", handle: "mira" },
  role: "researcher",
  state: "pending",
  version: 1,
  expiresAt: "2026-12-25T12:00:00.000Z",
  createdAt,
  updatedAt: createdAt,
});
const members = [{ userId: "mira", displayName: "Mira Chen" }];

describe("invitedByLine (#918)", () => {
  it("gives the time today and the day before that, in local time", () => {
    const local = (day: number, hour: number, minute: number) =>
      new Date(2026, 11, day, hour, minute);
    const line = (at: Date) =>
      invitedByLine(invitation(at.toISOString()), members, local(4, 15, 0));
    expect(line(local(4, 10, 24))).toBe("Invited by Mira Chen · Today 10:24");
    expect(line(local(4, 0, 5))).toBe("Invited by Mira Chen · Today 00:05");
    expect(line(local(3, 23, 59))).toBe("Invited by Mira Chen · 3 Dec");
  });
});
