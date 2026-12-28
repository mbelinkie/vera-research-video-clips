import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { registrationThanks } from "@research-video/catalog";
import { AuthorizationError } from "@research-video/auth";
import { accessIdentity } from "./cloudflare-access.ts";
import type { CloudApiDependencies } from "./app.ts";

/** Host-owned port, not an HTTP credential or user-selectable provider.
 * Implementations must journal an immutable new identity by request ID, refuse
 * existing accounts, and reconcile ambiguous provider outcomes before retry.
 */
export interface RegistrationAdmission {
  provision(input: {
    requestId: string;
    email: string;
    displayName: string;
  }): Promise<{ subject: string }>;
}

export function registerAccountRegistrationRoutes(
  app: FastifyInstance,
  deps: CloudApiDependencies,
) {
  const admission = deps.registrationAdmission;
  const enabled = Boolean(
    deps.accountRegistrationEnabled === true &&
    admission &&
    deps.browserAuth &&
    deps.accountCreatorSubject &&
    deps.publicApiOrigin &&
    deps.catalog.accountRegistrationSupported &&
    !deps.ownerSubject,
  );
  app.get("/auth/registration-capability", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return { enabled };
  });
  // A deployment without explicit approval and the private admission adapter
  // does not expose registration. The existing ingress guard is never bypassed.
  if (!enabled || !admission) return;
  const requests = deps.catalog.accountRegistrationRequests;
  const origin = new URL(deps.publicApiOrigin!).origin;
  app.post("/auth/account-request", async (request, reply) => {
    if (request.headers.origin !== origin)
      throw new AuthorizationError("Request origin is not allowed.");
    await requests.submit(request.body, accessIdentity(request) ?? request.ip);
    return reply.code(202).send(registrationThanks);
  });
  app.get("/api/account-requests", async (request) => {
    const actor = await deps.authenticate(request);
    return {
      requests: await requests.list(actor),
      projects: await requests.projects(actor),
    };
  });
  app.post("/api/account-requests/:id/approve", async (request) => {
    const actor = await deps.authenticate(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const intent = await requests.prepareApproval(actor, id, request.body);
    if (intent.state === "approved") return intent;
    const identity = await admission.provision({
      requestId: id,
      email: intent.email,
      displayName: intent.displayName,
    });
    return deps.catalog.finishAccountRegistration(actor, id, identity.subject);
  });
  app.post("/api/account-requests/:id/decline", async (request) => {
    const actor = await deps.authenticate(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    return requests.decline(actor, id);
  });
}
