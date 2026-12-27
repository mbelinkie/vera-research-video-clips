import { describe, expect, it, vi } from "vitest";
import type { ProjectRole } from "@research-video/contracts";
import type { SqlDatabase } from "@research-video/db-cloud";
import {
  effectiveProjectRole,
  isVeraAdministrator,
  readEffectiveProjectRole,
} from "./project-authority.ts";

const actor = { userId: "person", externalSubject: "cognito:issuer#person" };
const policy = { ownerSubject: actor.externalSubject };
const projectId = "project";

function database({
  enabled = true,
  exists = true,
  role,
}: {
  enabled?: boolean;
  exists?: boolean;
  role?: ProjectRole | undefined;
} = {}) {
  const query = vi.fn(async (sql: string, args?: unknown[]) => {
    if (sql.includes("FROM users")) {
      expect(args).toEqual([actor.userId, actor.externalSubject]);
      expect(sql).toContain("NOT admission_disabled AND NOT profile_pending");
      return { rows: enabled ? [{ id: actor.userId }] : [] };
    }
    if (sql.includes("FROM projects")) {
      expect(args).toEqual([projectId]);
      expect(sql).toContain("state <> 'closed'");
      return { rows: exists ? [{ id: projectId }] : [] };
    }
    expect(sql).toContain("FROM project_members");
    expect(args).toEqual([projectId, actor.userId, actor.externalSubject]);
    expect(sql).toContain("NOT u.admission_disabled AND NOT u.profile_pending");
    return { rows: enabled && exists && role ? [{ role }] : [] };
  });
  return { db: { query } as unknown as Pick<SqlDatabase, "query">, query };
}

describe("configured VERA Administrator project authority", () => {
  it("grants owner-equivalent authority without a membership, or over any existing role", async () => {
    for (const role of [
      undefined,
      "owner",
      "administrator",
      "editor",
      "researcher",
      "viewer",
    ] as const) {
      const { db, query } = database({ role });
      expect(await readEffectiveProjectRole(db, actor, projectId, policy)).toBe(
        "owner",
      );
      expect(query).toHaveBeenCalledTimes(2);
      expect(
        query.mock.calls.some(([sql]) => sql.includes("project_members")),
      ).toBe(false);
      expect(effectiveProjectRole(role, true)).toBe("owner");
      expect(effectiveProjectRole(role, false)).toBe(role);
    }
  });

  it("does not infer administrator access from a Producer role or absent or different configuration", async () => {
    for (const configuration of [
      undefined,
      {},
      { ownerSubject: "cognito:other#person" },
    ]) {
      const { db, query } = database({ role: "administrator" });
      expect(await isVeraAdministrator(db, actor, configuration)).toBe(false);
      expect(query).not.toHaveBeenCalled();
      expect(
        await readEffectiveProjectRole(db, actor, projectId, configuration),
      ).toBe("administrator");
    }
  });

  it("requires the configured account to be live and the project to be nonclosed", async () => {
    const disabled = database({ enabled: false, role: "owner" });
    expect(await isVeraAdministrator(disabled.db, actor, policy)).toBe(false);
    expect(
      await readEffectiveProjectRole(disabled.db, actor, projectId, policy),
    ).toBeUndefined();
    const closed = database({ exists: false });
    expect(
      await readEffectiveProjectRole(closed.db, actor, projectId, policy),
    ).toBeUndefined();
  });

  it("locks the account rather than a fabricated membership for a transactional check", async () => {
    const { db, query } = database({ role: "viewer" });
    expect(
      await readEffectiveProjectRole(db, actor, projectId, policy, true),
    ).toBe("owner");
    expect(query.mock.calls[0]?.[0]).toContain("FOR KEY SHARE");
    expect(query.mock.calls[1]?.[0]).toContain("FOR SHARE");
    const ordinary = database({ role: "viewer" });
    expect(
      await readEffectiveProjectRole(
        ordinary.db,
        actor,
        projectId,
        undefined,
        true,
      ),
    ).toBe("viewer");
    expect(ordinary.query.mock.calls[0]?.[0]).toContain("FOR SHARE");
  });
});
