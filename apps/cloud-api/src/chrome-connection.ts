import { createHash, randomInt, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  ExtensionDraftSchema,
  TopicsSchema,
  StillUploadSchema,
  SavedPageMaxRequestBytes,
  EnrollmentTokenSchema,
  type AuthenticatedActor,
} from "@research-video/contracts";
import { normalizeYouTubeUrl } from "@research-video/providers";
import {
  preflightTranscriptionBatch,
  type CloudApiDependencies,
} from "./app.ts";
import { accessIdentity } from "./cloudflare-access.ts";
import { PublicWindowLimit, usageLimits } from "./usage-limits.ts";
import { publishKeptStill } from "./still-import.ts";
import { ingestChromeCapture, type CaptureSlots } from "./extension-capture.ts";
import { extensionAudioLoader } from "./audio-import.ts";
import { saveChromePage } from "./saved-pages.ts";
import type { PdfImporter } from "./pdf-import.ts";
import { projectEnrollmentAvailable } from "./project-enrollment-routes.ts";
import { digestSecret } from "./browser-auth/flow.ts";

const originPattern = /^chrome-extension:\/\/[a-p]{32}$/u;
const hexKey = z.string().regex(/^[0-9a-f]{64}$/u);
const captureProjectParams = z.object({ projectId: z.uuid() });
const savedPageParams = captureProjectParams.extend({ captureId: z.uuid() });
const minute = 60_000;
/**
 * Who a pending pairing counts against. Everyone behind the tunnel shares its
 * loopback address, so a person is the identity Access signed for. No header or
 * body the caller controls is used. Without an Access guard (local use only)
 * everyone at one socket address shares one allowance.
 */
const pairingOwner = (request: FastifyRequest) => {
  const identity = accessIdentity(request);
  return identity ? `access:${identity}` : `address:${request.ip}`;
};
function fail(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), {
    statusCode,
    code: "chrome_capture_refused",
  });
}

// The credential determines the author. The claimed original account is only
// a fail-closed assertion for a queued save, never an authority to impersonate.
function captureEnvelope(body: unknown, actor: AuthenticatedActor) {
  const { offlineSave, ...payload } = z
    .looseObject({
      offlineSave: z
        .strictObject({
          accountId: z.uuid(),
          savedAt: z.iso.datetime(),
        })
        .optional(),
    })
    .parse(body);
  if (offlineSave && offlineSave.accountId !== actor.userId)
    fail(401, "Connect to the account that started this save.");
  // A modest clock-skew allowance is safe, but arbitrary future dates are not.
  if (offlineSave && Date.parse(offlineSave.savedAt) > Date.now() + 5 * minute)
    fail(400, "The capture time is in the future.");
  return { payload, savedAt: offlineSave?.savedAt };
}

export function registerChromeConnection(
  app: FastifyInstance,
  deps: CloudApiDependencies,
  slots: CaptureSlots,
  pdfImporter: PdfImporter,
) {
  const { catalog } = deps;
  const enrollment = projectEnrollmentAvailable(deps)
    ? deps.browserAuth?.extensionEnrollment
    : undefined;
  const limits = usageLimits.pairing;
  const publicPairings = new PublicWindowLimit(
    limits.perNetwork,
    limits.total,
    limits.windowMs,
    () => Date.now(),
  );
  const loadAudio = extensionAudioLoader(deps);
  const pending = new Map<
    string,
    {
      digest: string;
      origin: string;
      code: string;
      expires: number;
      attempts: number;
      owner: string;
      enrollmentDigest?: string;
    }
  >();
  const prune = () => {
    for (const [id, entry] of pending)
      if (entry.expires <= Date.now()) pending.delete(id);
  };

  app.post("/api/extension-connections", async (request) => {
    const actor = await deps.authenticate(request);
    const { requestId, code } = z
      .strictObject({ requestId: z.uuid(), code: z.string().regex(/^\d{8}$/u) })
      .parse(request.body);
    prune();
    const pairing = pending.get(requestId);
    if (!pairing) fail(403, "Start a new connection from the extension.");
    if (pairing.code !== code) {
      pairing.attempts++;
      if (pairing.attempts >= 5) pending.delete(requestId);
      fail(403, "Check the code or start a new connection.");
    }
    // Consume before the first await so two approvals cannot bind different accounts.
    pending.delete(requestId);
    if (pairing.enrollmentDigest) {
      const source = enrollment?.lookup(
        pairing.origin,
        pairing.enrollmentDigest,
      );
      const receipt =
        source && source !== "pending"
          ? await catalog.enrollmentReceipt(source)
          : undefined;
      if (
        receipt?.state !== "ready" ||
        receipt.accountId !== actor.userId ||
        !source ||
        source === "pending" ||
        !enrollment?.consume(pairing.origin, pairing.enrollmentDigest, source)
      )
        fail(403, "Sign in with the account that accepted the invitation.");
    }
    await catalog.connectChrome(actor, {
      id: requestId,
      digest: pairing.digest,
      origin: pairing.origin,
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * minute),
    });
    // Completing the onboarding marker is only a convenience, never a prerequisite for pairing.
    if (
      deps.accountRegistrationEnabled === true &&
      deps.registrationAdmission &&
      deps.registrationPassword &&
      deps.registrationMail
    )
      await catalog.accountRegistrationRequests
        .finishFirstVisit(actor)
        .catch(() => {});
    return { connected: true };
  });
  app.delete("/api/extension-connections", async (request) => {
    await catalog.disconnectChrome(await deps.authenticate(request));
    return { disconnected: true };
  });

  app.register(
    async (gateway) => {
      gateway.addHook("onRequest", async (request, reply) => {
        reply.header("cache-control", "no-store");
        const origin = request.headers.origin;
        if (
          typeof origin !== "string" ||
          !originPattern.test(origin) ||
          request.headers.cookie !== undefined ||
          request.headers.authorization !== undefined
        )
          fail(
            403,
            "Only the paired Chrome extension can use this connection.",
          );
      });
      if (enrollment) {
        const starts = new PublicWindowLimit(
          limits.perNetwork,
          limits.total,
          limits.windowMs,
        );
        gateway.post(
          "/enrollment-start",
          { bodyLimit: 512 },
          async (request, reply) => {
            const { digest } = z
              .strictObject({ digest: hexKey })
              .parse(request.body);
            const wait = starts.take(
              deps.publicClientKey?.(request) ?? pairingOwner(request),
            );
            if (wait) {
              reply.header("retry-after", Math.ceil(wait / 1000));
              fail(429, "Too many pending connections. Try again shortly.");
            }
            const handoff = enrollment.start(
              String(request.headers.origin),
              digest,
            );
            if (!handoff) fail(409, "Start a new enrollment from Chrome.");
            return { handoff };
          },
        );
        gateway.post(
          "/enrollment-status",
          { bodyLimit: 512 },
          async (request) => {
            const { key } = z
              .strictObject({ key: EnrollmentTokenSchema })
              .parse(request.body);
            const source = enrollment.lookup(
              String(request.headers.origin),
              digestSecret(key),
            );
            if (!source || source === "pending")
              return {
                state: source === "pending" ? "pending" : "unavailable",
              };
            const receipt = await catalog.enrollmentReceipt(source);
            if (receipt.state === "unavailable")
              enrollment.revoke(
                String(request.headers.origin),
                digestSecret(key),
              );
            return { state: receipt.state };
          },
        );
        gateway.post(
          "/enrollment-cancel",
          { bodyLimit: 512 },
          async (request) => {
            const { key } = z
              .strictObject({ key: EnrollmentTokenSchema })
              .parse(request.body);
            enrollment.revoke(
              String(request.headers.origin),
              digestSecret(key),
            );
            return { cancelled: true };
          },
        );
      }
      gateway.post("/pair", { bodyLimit: 512 }, async (request, reply) => {
        const { digest, enrollmentKey } = z
          .strictObject({
            digest: hexKey,
            enrollmentKey: EnrollmentTokenSchema.optional(),
          })
          .parse(request.body);
        const enrollmentDigest = enrollmentKey
          ? digestSecret(enrollmentKey)
          : undefined;
        if (enrollmentDigest) {
          const source = enrollment?.lookup(
            String(request.headers.origin),
            enrollmentDigest,
          );
          if (
            !source ||
            source === "pending" ||
            (await catalog.enrollmentReceipt(source)).state !== "ready"
          )
            fail(403, "Finish account enrollment before connecting Chrome.");
        }
        prune();
        const owner = deps.publicClientKey?.(request) ?? pairingOwner(request);
        if (
          pending.size >= limits.total ||
          [...pending.values()].filter((entry) => entry.owner === owner)
            .length >= limits.perNetwork
        )
          fail(
            429,
            "Too many connections are pending. Try again in five minutes.",
          );
        if (deps.publicClientKey) {
          const wait = publicPairings.take(owner);
          if (wait) {
            reply.header("retry-after", Math.ceil(wait / 1000));
            fail(
              429,
              "Too many connections are pending. Try again in five minutes.",
            );
          }
        }
        const requestId = randomUUID();
        const code = String(randomInt(0, 100_000_000)).padStart(8, "0");
        pending.set(requestId, {
          digest,
          origin: String(request.headers.origin),
          code,
          expires: Date.now() + 5 * minute,
          attempts: 0,
          owner,
          ...(enrollmentDigest ? { enrollmentDigest } : {}),
        });
        return { requestId, code };
      });
      async function authenticate(request: FastifyRequest) {
        const key = hexKey.safeParse(request.headers["x-vera-capture-key"]);
        if (!key.success) fail(401, "Connect the extension to VERA.");
        const digest = createHash("sha256")
          .update(key.data, "hex")
          .digest("hex");
        const actor = await catalog.chromeActor(
          String(request.headers.origin),
          digest,
        );
        if (
          !actor ||
          (deps.ownerSubject !== undefined &&
            (actor.externalSubject !== deps.ownerSubject ||
              (await catalog.subjectAdmission(deps.ownerSubject)).disabled))
        )
          fail(401, "This connection has expired or was disconnected.");
        return { actor, digest };
      }
      gateway.post("/connection-info", async (request) => {
        const { actor, digest } = await authenticate(request);
        const info = await catalog.chromeConnectionInfo(
          actor,
          String(request.headers.origin),
          digest,
        );
        if (!info)
          fail(401, "This connection has expired or was disconnected.");
        // The menu offers New project only to people who can start one (#944).
        return {
          ...info,
          canStartProjects: await catalog.canStartProjects(actor),
        };
      });
      gateway.post("/projects", async (request) => {
        const { actor } = await authenticate(request);
        return (await catalog.listProjects(actor, true)).map(
          ({ id, name }) => ({ id, name }),
        );
      });
      gateway.post(
        "/projects/:projectId/youtube-source",
        { bodyLimit: 8 * 1024 },
        async (request) => {
          const { actor } = await authenticate(request);
          const { projectId } = captureProjectParams.parse(request.params);
          const { url, reasonScope } = z
            .strictObject({
              url: z.url().max(4096),
              reasonScope: z.literal("author").optional(),
            })
            .parse(request.body);
          let videoId: string;
          try {
            videoId = normalizeYouTubeUrl(url).videoId;
          } catch {
            fail(400, "Select a YouTube video.");
          }
          return catalog.lookupYouTubeSource(
            actor,
            projectId,
            videoId,
            reasonScope,
          );
        },
      );
      gateway.post(
        "/projects/:projectId/capture-source",
        { bodyLimit: 8 * 1024 },
        async (request) => {
          const { actor } = await authenticate(request);
          const { projectId } = captureProjectParams.parse(request.params);
          const { kind, url } = z
            .strictObject({
              kind: z.enum(["page", "pdf"]),
              url: z.url().max(4096),
            })
            .parse(request.body);
          const address = new URL(url);
          if (
            !["http:", "https:"].includes(address.protocol) ||
            address.username ||
            address.password
          )
            fail(400, "Select a public web address.");
          await catalog.authorizeSourceWrite(actor, projectId);
          return catalog.library.lookupCaptureSource(
            actor,
            projectId,
            kind,
            url,
          );
        },
      );
      gateway.post(
        "/projects/:projectId/capture-topics",
        { bodyLimit: 2048 },
        async (request) => {
          const { actor } = await authenticate(request);
          const { projectId } = captureProjectParams.parse(request.params);
          const { search } = z
            .strictObject({ search: z.string().trim().max(80) })
            .parse(request.body);
          await catalog.authorizeSourceWrite(actor, projectId);
          return catalog.library.captureTopics(actor, projectId, search);
        },
      );
      gateway.post("/disconnect", async (request) => {
        const { actor, digest } = await authenticate(request);
        await catalog.disconnectChrome(actor, digest);
        return { disconnected: true };
      });
      // Weak, so an upload whose client left mid-save is freed with its request.
      const admitted = new WeakMap<
        FastifyRequest,
        { actor: AuthenticatedActor; projectId: string }
      >();
      const admit =
        (enterSlot: CaptureSlots[keyof CaptureSlots], savingPage = false) =>
        async (request: FastifyRequest, reply: FastifyReply) => {
          const { actor } = await authenticate(request);
          const { projectId } = captureProjectParams.parse(request.params);
          await catalog.authorizeSourceWrite(actor, projectId);
          if (savingPage) {
            const { captureId } = savedPageParams.parse(request.params);
            await catalog.library.requireSavedPageCaptureOwner(
              actor,
              projectId,
              captureId,
            );
          }
          // Before the upload is charged: being told to wait costs nothing.
          if (!enterSlot(request, actor.userId, projectId)) {
            reply.header("retry-after", 5);
            fail(429, "Other captures are saving. Try again shortly.");
          }
          deps.usage?.admit(request, {
            person: actor.externalSubject,
            project: projectId.toLowerCase(),
            bytes: Number(request.headers["content-length"] ?? 0),
          });
          admitted.set(request, { actor, projectId });
        };
      gateway.post(
        "/projects/:projectId/pdf",
        { bodyLimit: 32 * 1024, onRequest: admit(pdfImporter.enterSlot) },
        async (request, reply) => {
          const { actor, projectId } = admitted.get(request)!;
          const { payload, savedAt } = captureEnvelope(request.body, actor);
          const { url, requestId, topics } = z
            .strictObject({
              url: z.string(),
              requestId: z.uuid(),
              topics: TopicsSchema.optional(),
            })
            .parse(payload);
          const { source, disposition } = await pdfImporter.fromUrl(
            actor,
            projectId,
            { url, idempotencyKey: requestId },
            true,
            topics,
            savedAt,
          );
          return reply
            .code(disposition === "reused" ? 200 : 201)
            .send({ sourceId: source.id, sourceDisposition: disposition });
        },
      );
      // The long page for a capture this connection already saved (#904).
      gateway.post(
        "/projects/:projectId/captures/:captureId/saved-page",
        {
          bodyLimit: SavedPageMaxRequestBytes,
          onRequest: admit(slots.savedPage, true),
        },
        async (request, reply) => {
          const { actor, projectId } = admitted.get(request)!;
          const { captureId } = savedPageParams.parse(request.params);
          const { payload } = captureEnvelope(request.body, actor);
          return reply
            .code(201)
            .send(
              await saveChromePage(
                catalog,
                actor,
                projectId,
                captureId,
                payload,
              ),
            );
        },
      );
      gateway.post(
        "/projects/:projectId/captures",
        {
          bodyLimit: 29 * 1024 * 1024,
          onRequest: admit(slots.picture),
        },
        async (request, reply) => {
          const { actor, projectId } = admitted.get(request)!;
          const { payload, savedAt } = captureEnvelope(request.body, actor);
          const parsed = ExtensionDraftSchema.safeParse(payload);
          if (!parsed.success)
            fail(
              400,
              "This capture exceeds a limit or contains invalid fields.",
            );
          const draft = parsed.data;
          if (draft.kind === "still") {
            const saved = await publishKeptStill(
              catalog,
              actor,
              projectId,
              StillUploadSchema.parse({
                title: draft.title,
                idempotencyKey: draft.requestId,
                altText: draft.altText,
                credit: draft.credit,
                topics: draft.topics,
                originalUrl: draft.url,
                pageUrl: draft.pageUrl,
              }),
              Buffer.from(draft.data, "base64"),
              { kind: "file", sourceUrl: draft.url, pageUrl: draft.pageUrl },
              undefined,
              undefined,
              savedAt,
            );
            return reply
              .code(201)
              .send({ itemId: saved.id, sourceId: saved.sourceId });
          }
          if (draft.kind === "youtube") {
            const provider = deps.videoMetadataProvider;
            if (!provider) fail(503, "Video lookup is unavailable.");
            let canonicalUrl: string;
            try {
              canonicalUrl = normalizeYouTubeUrl(draft.url).canonicalUrl;
            } catch {
              fail(400, "Select a YouTube video to queue.");
            }
            const options = {
              targetLanguage: "en",
              transcriptionProfile: "default",
              sourcePolicy: (
                await catalog.getProjectSourceCaptions(actor, projectId)
              ).preferred
                ? "prefer-existing"
                : "force-generate",
              executionLocation: "local",
              priority: "high",
            } as const;
            const preflight = await preflightTranscriptionBatch(
              catalog,
              provider,
              actor,
              projectId,
              [canonicalUrl],
              options,
            );

            const result = await catalog.createTranscriptionBatch(actor, {
              projectId,
              name: "Immediate review",
              options: preflight.options,
              items: preflight.items,
              chromeRequestId: draft.requestId,
              ...(savedAt && { captureSavedAt: savedAt }),
              ...(draft.timecodeMs !== undefined && {
                timecodeMs: draft.timecodeMs,
              }),
              ...(draft.comment && { submissionComment: draft.comment }),
              ...(draft.youtubeDetails && {
                youtubeDetails: draft.youtubeDetails,
              }),
            });
            const item = result.items.find(
              (entry) =>
                entry.youtubeVideoId === preflight.items[0]?.youtubeVideoId,
            );
            const sourceId =
              result.captureReceipt?.sourceId ?? item?.catalogVideoId;
            return reply.code(201).send({
              batchId: result.batch.id,
              status: item?.state,
              ...(result.captureReceipt?.sourceDisposition && {
                sourceDisposition: result.captureReceipt.sourceDisposition,
              }),
              ...(sourceId && {
                sourceId,
                sourcePath: `/?${new URLSearchParams({ projectId, sourceId })}`,
              }),
            });
          }
          return reply
            .code(201)
            .send(
              await ingestChromeCapture(
                catalog,
                actor,
                projectId,
                draft,
                loadAudio,
                savedAt,
              ),
            );
        },
      );
    },
    { prefix: "/extension/v1" },
  );
}
