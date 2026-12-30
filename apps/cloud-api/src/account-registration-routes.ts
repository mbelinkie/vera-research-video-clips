import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { registrationThanks } from "@research-video/catalog";
import { AuthorizationError } from "@research-video/auth";
import { accessIdentity } from "./cloudflare-access.ts";
import type { CloudApiDependencies } from "./app.ts";
import { describeWait, PublicWindowLimit } from "./usage-limits.ts";

const publicRegistrationBudget = [15, 120, 5 * 60_000] as const;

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
  const password = deps.registrationPassword;
  const reviewEnabled = Boolean(
    deps.registrationMail &&
    deps.browserAuth &&
    deps.accountCreatorSubject &&
    deps.catalog.accountRegistrationSupported,
  );
  const enabled = Boolean(
    deps.accountRegistrationEnabled === true &&
    admission &&
    password &&
    reviewEnabled &&
    deps.publicApiOrigin &&
    !deps.ownerSubject,
  );
  app.get("/auth/registration-capability", async (request, reply) => {
    reply.header("cache-control", "no-store");
    reply.header("vary", "Origin");
    const origin = request.headers.origin;
    if (
      typeof origin === "string" &&
      /^chrome-extension:\/\/[a-p]{32}$/u.test(origin)
    )
      reply.header("access-control-allow-origin", origin);
    return { enabled, ...(!enabled && reviewEnabled && { reviewEnabled }) };
  });
  if (!reviewEnabled) return;
  const requests = deps.catalog.accountRegistrationRequests;
  app.get("/api/account-requests", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const actor = await deps.authenticate(request);
    const waiting = await requests.list(actor);
    return {
      requests: enabled
        ? waiting
        : waiting.filter(({ state }) => state === "approved"),
      projects: enabled ? await requests.projects(actor) : [],
    };
  });
  // A deployment without explicit approval and the private admission adapter
  // does not expose registration. The existing ingress guard is never bypassed.
  if (!enabled || !admission || !password) return;
  const origin = new URL(deps.publicApiOrigin!).origin;
  // Bound work before the durable submission lock or password lookup. Keep
  // each route's budget independent so submissions cannot crowd out setup.
  const submissionAttempts = new PublicWindowLimit(...publicRegistrationBudget);
  const passwordAttempts = new PublicWindowLimit(...publicRegistrationBudget);
  const sourceFor = (request: FastifyRequest) =>
    deps.publicClientKey?.(request) ?? accessIdentity(request) ?? request.ip;
  app.post("/auth/account-request", async (request, reply) => {
    if (request.headers.origin !== origin)
      throw new AuthorizationError("Request origin is not allowed.");
    // The public site has no Access identity and every visitor arrives through
    // the tunnel, so repeats are counted by the visitor's own network there.
    const source = sourceFor(request);
    if (submissionAttempts.take(source))
      return reply.code(202).send(registrationThanks);
    await requests.submit(request.body, source);
    return reply.code(202).send(registrationThanks);
  });
  app.post("/auth/choose-registration-password", async (request, reply) => {
    if (request.headers.origin !== origin)
      throw new AuthorizationError("Request origin is not allowed.");
    const body = z
      .strictObject({
        token: z.string().max(128),
        password: z.string().min(8).max(256),
      })
      .parse(request.body);
    const wait = passwordAttempts.take(sourceFor(request));
    if (wait)
      return reply
        .header("retry-after", Math.ceil(wait / 1000))
        .code(429)
        .send({
          error: {
            code: "registration_password_limited",
            message: `Too many attempts. Wait ${describeWait(wait)}, then try choosing your password again.`,
            retryable: false,
          },
        });
    await requests.choosePassword(body.token, body.password, (input) =>
      password.setPassword(input),
    );
    return reply.code(204).send();
  });
  app.get("/api/account-registration/first-visit", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const registered = await requests.needsFirstVisit(
      await deps.authenticate(request),
    );
    return {
      registered,
      ...(registered && { addedBy: await requests.approverName() }),
    };
  });
  app.post("/api/account-registration/first-visit", async (request, reply) => {
    await requests.finishFirstVisit(await deps.authenticate(request));
    return reply.code(204).send();
  });
  app.post("/api/account-requests/:id/approve", async (request) => {
    const actor = await deps.authenticate(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const intent = await requests.prepareApproval(actor, id, request.body);
    if (intent.state === "approved") return intent;
    let identity: Awaited<ReturnType<RegistrationAdmission["provision"]>>;
    try {
      identity = await admission.provision({
        requestId: id,
        email: intent.email,
        displayName: intent.displayName,
      });
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      if (status === 403 || status === 409) await requests.reopen(actor, id);
      throw error;
    }
    // After provisioning, the provider identity is tied to this intent even
    // if the catalog refuses to commit. Keep the exact choices for a retry.
    return deps.catalog.finishAccountRegistration(actor, id, identity.subject);
  });
  app.post("/api/account-requests/:id/decline", async (request) => {
    const actor = await deps.authenticate(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    return requests.decline(actor, id);
  });
}
