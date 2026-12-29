import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { AuthorizationError } from "@research-video/auth";
import {
  EnrollmentClaimCommandSchema,
  EnrollmentInviteCommandSchema,
  EnrollmentTokenSchema,
} from "@research-video/contracts";
import type { CloudApiDependencies } from "./app.ts";

/** Private port: complete only the new account bound to this invitation,
 * never reset a pre-existing account. Retry reconciles its exact provider ID. */
export interface EnrollmentAdmission {
  provision(input: {
    requestId: string;
    email: string;
    displayName: string;
  }): Promise<{ subject: string }>;
  complete(input: {
    requestId: string;
    email: string;
    subject: string;
    password: string;
  }): Promise<void>;
}

export function projectEnrollmentAvailable(deps: CloudApiDependencies) {
  return Boolean(
    deps.projectEnrollmentEnabled === true &&
    deps.accountRegistrationEnabled === true &&
    deps.enrollmentAdmission &&
    deps.registrationAdmission &&
    deps.registrationPassword &&
    deps.registrationMail &&
    deps.browserAuth &&
    deps.accountCreatorSubject &&
    deps.publicApiOrigin &&
    deps.catalog.accountRegistrationSupported &&
    !deps.ownerSubject,
  );
}

export function registerProjectEnrollmentRoutes(
  app: FastifyInstance,
  deps: CloudApiDependencies,
) {
  const admission = deps.enrollmentAdmission;
  const enabled = projectEnrollmentAvailable(deps);
  const discordEnabled =
    enabled && deps.browserAuth?.discordSignInEnabled === true;
  app.get("/auth/enrollment-capability", async (request, reply) => {
    reply.header("cache-control", "no-store").header("vary", "Origin");
    const origin = request.headers.origin;
    if (
      typeof origin === "string" &&
      /^chrome-extension:\/\/[a-p]{32}$/u.test(origin)
    )
      reply.header("access-control-allow-origin", origin);
    return { enabled, ...(discordEnabled ? { discordEnabled: true } : {}) };
  });
  if (!enabled || !admission) return;
  const origin = new URL(deps.publicApiOrigin!).origin;
  const { catalog, authenticate } = deps;
  const attempts = new Map<string, number[]>();
  const limit = (key: string) => {
    const now = Date.now(),
      cutoff = now - 600_000;
    for (const [id, values] of attempts)
      if (values.at(-1)! <= cutoff) attempts.delete(id);
    const recent = attempts.get(key)?.filter((value) => value > cutoff) ?? [];
    if (recent.length >= 10 || (!recent.length && attempts.size >= 1000))
      throw Object.assign(
        new Error("Too many invitation attempts. Try again in 10 minutes."),
        { statusCode: 429, code: "enrollment_rate_limited" },
      );
    attempts.set(key, [...recent, now]);
  };
  const publicRequest = (request: FastifyRequest) => {
    if (request.headers.origin !== origin)
      throw new AuthorizationError("Request origin is not allowed.");
    limit("public:" + (deps.publicClientKey?.(request) ?? request.ip));
  };
  const projectParams = z.object({ projectId: z.uuid() });
  const inviteParams = projectParams.extend({ id: z.uuid() });
  const idParams = z.object({ id: z.uuid() });
  app.post(
    "/api/projects/:projectId/enrollment",
    { bodyLimit: 4096 },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const actor = await authenticate(request);
      const { projectId } = projectParams.parse(request.params);
      const command = EnrollmentInviteCommandSchema.parse(request.body);
      if (command.target.kind === "discord") {
        if (!discordEnabled)
          throw new AuthorizationError("Discord enrollment is unavailable.");
        return reply
          .code(201)
          .send(
            await catalog.inviteEnrollmentByDiscord(
              actor,
              projectId,
              command,
              () => limit("actor:" + actor.userId),
            ),
          );
      }
      return reply
        .code(201)
        .send(
          await catalog.inviteEnrollmentByEmail(actor, projectId, command, () =>
            limit("actor:" + actor.userId),
          ),
        );
    },
  );
  app.get("/api/projects/:projectId/enrollment", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return {
      invitations: await catalog.listProjectEnrollment(
        await authenticate(request),
        projectParams.parse(request.params).projectId,
      ),
    };
  });
  app.post(
    "/api/projects/:projectId/enrollment/:id/cancel",
    { bodyLimit: 1024 },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const { projectId, id } = inviteParams.parse(request.params);
      return catalog.cancelProjectEnrollment(
        await authenticate(request),
        projectId,
        id,
        request.body,
      );
    },
  );
  app.get("/api/enrollment/policy", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return catalog.enrollmentPolicy(await authenticate(request));
  });
  app.put(
    "/api/enrollment/policy",
    { bodyLimit: 1024 },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      return catalog.changeEnrollmentPolicy(
        await authenticate(request),
        request.body,
      );
    },
  );
  app.get("/api/enrollment/review", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const actor = await authenticate(request);
    return {
      requests:
        await catalog.accountRegistrationRequests.listEnrollmentReview(actor),
      projects: await catalog.accountRegistrationRequests.projects(actor),
    };
  });
  for (const decision of ["approve", "decline"] as const) {
    app.post(
      "/api/enrollment/review/:id/" + decision,
      { bodyLimit: 1024 },
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        return catalog.decideProjectEnrollment(
          await authenticate(request),
          idParams.parse(request.params).id,
          request.body,
          decision === "approve",
        );
      },
    );
  }
  if (discordEnabled) {
    for (const decision of ["approve", "decline"] as const) {
      app.post(
        "/api/enrollment/discord-requests/:id/" + decision,
        { bodyLimit: 4096 },
        async (request, reply) => {
          reply.header("cache-control", "no-store");
          const actor = await authenticate(request);
          const { id } = idParams.parse(request.params);
          return decision === "approve"
            ? catalog.approveDiscordRegistration(actor, id, request.body)
            : catalog.accountRegistrationRequests.declineDiscord(actor, id);
        },
      );
    }
  }
  app.post(
    "/auth/enrollment/inspect",
    { bodyLimit: 1024 },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      publicRequest(request);
      const { token } = EnrollmentClaimCommandSchema.parse(request.body);
      return catalog.inspectEnrollment(token);
    },
  );
  app.post(
    "/auth/enrollment/email-setup",
    { bodyLimit: 4096 },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      publicRequest(request);
      const body = z
        .strictObject({
          token: EnrollmentTokenSchema,
          displayName: z
            .string()
            .trim()
            .min(1)
            .max(160)
            .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u),
          password: z.string().min(8).max(256),
          handoff: EnrollmentTokenSchema.optional(),
        })
        .parse(request.body);
      try {
        return await catalog.claimEmailEnrollment(body, admission, (source) => {
          if (body.handoff)
            deps.browserAuth?.extensionEnrollment?.bind(body.handoff, source);
        });
      } catch (error) {
        // Public token routes never disclose an unrelated account, project,
        // or provider conflict. Input/password errors remain actionable.
        const status = (error as { statusCode?: number }).statusCode;
        if (
          status === 403 ||
          status === 404 ||
          status === 409 ||
          status === 410
        )
          return reply.code(410).send({ state: "unavailable" });
        throw error;
      }
    },
  );
}
