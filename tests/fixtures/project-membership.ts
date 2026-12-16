import { randomUUID } from "node:crypto";
import type { SharedProjectCatalog } from "@research-video/catalog";
import type {
  AssignableProjectRole,
  AuthenticatedActor,
} from "@research-video/contracts";

// Test-only convenience for fixtures that need an accepted membership. Read
// the registered identity from the isolated test catalog, then exercise the
// same pending invitation/acceptance path as product users. No direct grant.
export async function inviteAndAcceptFixtureMember(
  catalog: SharedProjectCatalog,
  actor: AuthenticatedActor,
  projectId: string,
  userId: string,
  role: AssignableProjectRole,
): Promise<void> {
  const user = await catalog["database"].query<{
    handle: string;
    external_subject: string;
  }>("SELECT handle, external_subject FROM users WHERE id = $1", [userId]);
  const target = user.rows[0];
  // Unknown fixture identities use a valid nonexistent handle so that catalog
  // authorization still precedes target resolution.
  const invitation = await catalog.createProjectInvitation(actor, projectId, {
    handle:
      target?.handle ??
      `missing_${randomUUID().replaceAll("-", "").slice(0, 20)}`,
    role,
    idempotencyKey: randomUUID(),
    expiresInDays: 7,
  });
  await catalog.decideProjectInvitation(
    { userId, externalSubject: target!.external_subject },
    invitation.id,
    {
      decision: "accept",
      expectedVersion: invitation.version,
      idempotencyKey: randomUUID(),
    },
  );
}

// HTTP fixtures use real authenticated profile lookup, invitation, and
// invitee acceptance rather than the retired POST /members endpoint.
type FixtureResponse = { statusCode: number; body: string; json<T>(): T };
type FixtureRequest = (
  method: "GET" | "POST" | "PATCH",
  url: string,
  payload?: Record<string, unknown>,
) => PromiseLike<FixtureResponse>;

export async function inviteAndAcceptHttpFixtureMember(
  inviter: FixtureRequest,
  invitee: FixtureRequest,
  projectPath: string,
  role: AssignableProjectRole,
): Promise<void> {
  const profile = await invitee("GET", "/api/session/profile");
  if (profile.statusCode !== 200) throw new Error(profile.body);
  const invitation = await inviter("POST", projectPath + "/invitations", {
    handle: profile.json<{ handle: string }>().handle,
    role,
    idempotencyKey: randomUUID(),
    expiresInDays: 7,
  });
  if (invitation.statusCode !== 201) throw new Error(invitation.body);
  const pending = invitation.json<{
    id: string;
    version: number;
    state: string;
  }>();
  if (pending.state !== "pending")
    throw new Error("Expected pending invitation");
  const accepted = await invitee(
    "PATCH",
    "/api/project-invitations/" + pending.id,
    {
      decision: "accept",
      expectedVersion: pending.version,
      idempotencyKey: randomUUID(),
    },
  );
  if (accepted.statusCode !== 200) throw new Error(accepted.body);
}

export function fixtureHttpRequest(
  app: import("fastify").FastifyInstance,
  headers: Record<string, string>,
): FixtureRequest {
  return (method, url, payload) =>
    app.inject({
      method,
      url,
      headers,
      ...(payload === undefined ? {} : { payload }),
    });
}
