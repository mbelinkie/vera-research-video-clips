import { describe, expect, it, vi } from "vitest";
import type { ProjectRole } from "@research-video/contracts";
import type { SqlDatabase } from "@research-video/db-cloud";
import {
  effectiveProjectRole,
  isVeraAdministrator,
  readEffectiveProjectRole,
  readResearchProjectAccess,
} from "./project-authority.ts";
import {
  OwnProjectAccessSchema,
  ResearchProjectAccessSchema,
} from "@research-video/contracts";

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
    expect(query.mock.calls[0]?.[0]).toContain("FOR NO KEY UPDATE");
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

describe("Research project access without a fabricated admission", () => {
  const person = {
    userId: "00000000-0000-4000-8000-000000000001",
    externalSubject: actor.externalSubject,
  };
  const id = "00000000-0000-4000-8000-000000000002";
  const timestamp = "2026-12-27T12:00:00.000Z";

  function accessDb(
    role: ProjectRole | null,
    live = true,
    state: "active" | "archived" | "closed" = "active",
  ) {
    const query = vi.fn(async (sql: string, args: unknown[]) => {
      expect(sql).toContain(
        "NOT u.admission_disabled AND NOT u.profile_pending",
      );
      expect(sql).toContain("p.state <> 'closed'");
      expect(sql).toContain("LEFT JOIN project_members");
      expect(sql).toContain("$4::boolean OR m.user_id IS NOT NULL");
      expect(args.slice(0, 3)).toEqual([
        id,
        person.userId,
        person.externalSubject,
      ]);
      return {
        rows:
          live && state !== "closed" && (role || args[3] === true)
            ? [
                {
                  project_id: id,
                  project_name: "A project",
                  project_version: 3,
                  project_state: state,
                  user_id: person.userId,
                  role,
                  member_version: role ? 2 : null,
                  member_created_at: role ? timestamp : null,
                  member_updated_at: role ? timestamp : null,
                  admission_epoch: role ? 7 : 1,
                },
              ]
            : [],
      };
    });
    return { db: { query } as unknown as Pick<SqlDatabase, "query">, query };
  }

  it("keeps actual membership separate from effective authority for every role and no membership", async () => {
    for (const role of [
      null,
      "owner",
      "administrator",
      "editor",
      "researcher",
      "viewer",
    ] as const) {
      const { db, query } = accessDb(role);
      const access = await readResearchProjectAccess(db, person, id, policy);
      expect(query).toHaveBeenCalledTimes(1);
      expect(access).toMatchObject({
        kind: "vera-administrator",
        effectiveRole: "owner",
        userId: person.userId,
        project: { id },
      });
      if (role)
        expect(access?.membership).toMatchObject({
          role,
          version: 2,
          admissionEpoch: 7,
        });
      else {
        expect(access?.membership).toBeNull();
        expect(OwnProjectAccessSchema.safeParse(access).success).toBe(false);
      }
    }
  });

  it("requires the exact configured live account and refuses closed projects", async () => {
    for (const config of [undefined, {}, { ownerSubject: "other" }]) {
      expect(
        await readResearchProjectAccess(accessDb(null).db, person, id, config),
      ).toBeUndefined();
      const access = await readResearchProjectAccess(
        accessDb("viewer").db,
        person,
        id,
        config,
      );
      expect(access).toMatchObject({
        kind: "member",
        effectiveRole: "viewer",
        membership: { role: "viewer" },
      });
    }
    expect(
      await readResearchProjectAccess(
        accessDb("owner", false).db,
        person,
        id,
        policy,
      ),
    ).toBeUndefined();
    expect(
      await readResearchProjectAccess(
        accessDb(null, true, "closed").db,
        person,
        id,
        policy,
      ),
    ).toBeUndefined();
    expect(
      await readResearchProjectAccess(
        accessDb(null, true, "archived").db,
        person,
        id,
        policy,
      ),
    ).toMatchObject({ project: { state: "archived" } });
  });

  it("rejects elevated ordinary members and receipts bound to a different person or project", async () => {
    const access = await readResearchProjectAccess(
      accessDb("viewer").db,
      person,
      id,
      undefined,
    );
    expect(ResearchProjectAccessSchema.safeParse(access).success).toBe(true);
    expect(
      ResearchProjectAccessSchema.safeParse({
        ...access,
        effectiveRole: "owner",
      }).success,
    ).toBe(false);
    expect(
      ResearchProjectAccessSchema.safeParse({ ...access, userId: id }).success,
    ).toBe(false);
    expect(
      ResearchProjectAccessSchema.safeParse({ ...access, membership: null })
        .success,
    ).toBe(false);
    const admin = await readResearchProjectAccess(
      accessDb(null).db,
      person,
      id,
      policy,
    );
    expect(
      ResearchProjectAccessSchema.safeParse({
        ...admin,
        effectiveRole: "viewer",
      }).success,
    ).toBe(false);
  });
});
