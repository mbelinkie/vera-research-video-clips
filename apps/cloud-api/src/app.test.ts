import {
  inviteAndAcceptFixtureMember,
  fixtureHttpRequest,
  inviteAndAcceptHttpFixtureMember,
} from "../../../tests/fixtures/project-membership.ts";
import { confirmRightsBasis } from "../../../tests/fixtures/rights-basis.ts";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { get } from "node:http";
import {
  copyFile,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import { AuthorizationError } from "@research-video/auth";
import { asCloudDatabase, runCloudMigrations } from "@research-video/db-cloud";
import { SqlYouTubeSearchBudget } from "./youtube-search-budget.ts";
import {
  SourceSearchProviderError,
  VideoMetadataLookupError,
} from "@research-video/providers";
import type { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SharedProjectCatalog } from "@research-video/catalog";
import {
  ClipCandidateSchema,
  type ClipCandidate,
  ClipRangeRevisionListSchema,
  HealthResponseSchema,
  SessionProfileSchema,
  UserHandleValidationMessage,
  ClipEvidenceVersionSchema,
  isCurrentClipEvidence,
  ClipEvidenceTracksResponseSchema,
  PublishedClipEvidenceTracksSchema,
  type CreateTranscriptionBatchResponse,
  type ProjectSummary,
  type TranscriptManifest,
  type NormalizedTranscript,
} from "@research-video/contracts";
import {
  FfmpegVideoRangeRenderer,
  FfprobeVideoInspector,
  hashMediaFile,
  SpawnMediaCommandRunner,
  YtDlpFullVideoAcquirer,
} from "@research-video/media";
import { createLocalAgent } from "../../local-agent/src/app.ts";
import {
  cutLoggedClips,
  locatePinnedClipCut,
  type CutClipResult,
} from "../../local-agent/src/clip-cutter.ts";
import { HttpProjectClipCatalog } from "../../local-agent/src/clip-cut-runtime.ts";
import wordFixture from "../../../tests/fixtures/transcripts/english-word.json" with { type: "json" };
import { currentExportWorkerAdvertisement } from "@research-video/export-settings";
import type {
  SourceSearchProvider,
  VideoMetadataProvider,
} from "@research-video/providers";
import {
  LocalStagedUploadUrlIssuer,
  LocalTranscriptObjectStore,
  MemoryTranscriptObjectStore,
} from "@research-video/storage";
import {
  buildClipLanguageEvidence,
  derivePlayerRangeTranscriptAttachment,
  deriveTranscriptSelection,
  normalizeTranscriptFixture,
  normalizeWebVttCaption,
} from "@research-video/transcript";

import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import multilingualFixture from "../../../tests/fixtures/transcripts/romanian-multilingual.json" with { type: "json" };

import { authenticateDevBearer, createCloudApi } from "./app.ts";
import { createAuthoringResearchApi } from "./authoring-research.ts";
import { cutClipFootage, remakeClipFootage } from "./clip-footage.ts";

const apps = new Set<ReturnType<typeof createCloudApi>>();
const databases = new Set<PGlite>();

async function createApiTestDatabase() {
  const database = await createMigratedCloudTestDatabase();
  databases.add(database);
  return database;
}

// Exercise the real upload/finalize path, including pinned object bytes.
async function publishReadFixture(
  catalog: SharedProjectCatalog,
  store: MemoryTranscriptObjectStore,
  actor: { userId: string; externalSubject: string },
  projectId: string,
  videoId: string,
  english: NormalizedTranscript,
  sourceLanguage: string,
  original?: NormalizedTranscript,
) {
  const grant = await catalog.createTranscriptUpload(actor, {
    projectId,
    catalogVideoId: videoId,
    lineageId: randomUUID(),
    version: english.track.version,
    artifactTypes: original
      ? ["original-normalized", "english-normalized"]
      : ["english-normalized"],
  });
  async function storeJson<
    T extends "original-normalized" | "english-normalized" | "manifest",
  >(type: T, value: unknown) {
    const objectKey = grant.targets.find(
      (target) => target.type === type,
    )!.objectKey;
    const bytes = Buffer.from(JSON.stringify(value));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const stored = await store.put({
      key: objectKey,
      bytes,
      sha256,
      contentType: "application/json",
    });
    return {
      type,
      objectKey,
      objectVersionId: stored.versionId,
      byteSize: bytes.length,
      sha256,
    };
  }
  const manifest: TranscriptManifest = {
    schemaVersion: 1,
    id: randomUUID(),
    projectId,
    catalogVideoId: videoId,
    videoId: english.track.videoId,
    lineageId: grant.lineageId,
    version: english.track.version,
    sourceLanguage,
    targetLanguage: "en",
    timingPrecision: english.track.timingPrecision,
    normalizationSchemaVersion: english.track.schemaVersion,
    provider: "fixture",
    jobId: grant.jobId,
    createdBy: actor.userId,
    createdAt: new Date().toISOString(),
    artifacts: [
      ...(original ? [await storeJson("original-normalized", original)] : []),
      await storeJson("english-normalized", english),
    ],
  };
  await catalog.finalizeTranscript(actor, {
    uploadId: grant.uploadId,
    idempotencyKey: manifest.id,
    manifest: await storeJson("manifest", manifest),
  });
  return manifest;
}

const presetSettings = {
  container: "mp4",
  videoCodec: "h264",
  videoRateControl: { mode: "crf", value: 20 },
  maxWidth: 1_920,
  frameRate: "source",
  audioCodec: "aac",
  audioKilobitsPerSecond: 192,
  omitSubtitleFilesForConfirmedEnglish: false,
  embedEnglishSubtitleTrack: false,
};
const sourceRightsForVideo = (youtubeVideoId: string) => ({
  schemaVersion: 1 as const,
  source: "youtube" as const,
  youtubeVideoId,
  confirmation: "authorized_to_process" as const,
  disclosureVersion: 1,
});

afterEach(async () => {
  await Promise.all([...apps].map((app) => app.close()));
  apps.clear();
  await Promise.all([...databases].map((database) => database.close()));
  databases.clear();
});

describe("cloud API", () => {
  it("enforces signed method, version and expiry on the real local binary HTTP routes", async () => {
    const root = await mkdtemp(join(tmpdir(), "research19-cloud-cap-"));
    try {
      const database = await createApiTestDatabase();
      let clock = Date.now();
      const issuer = new LocalStagedUploadUrlIssuer(
        "http://127.0.0.1:43111/",
        "research19-test-signing-secret-longer-than-32-bytes",
        () => clock,
      );
      const store = new LocalTranscriptObjectStore(root);
      const app = createCloudApi({
        catalog: new SharedProjectCatalog(
          database,
          store,
          () => new Date(),
          issuer,
        ),
        authenticate: authenticateDevBearer,
        localArtifacts: { store, issuer, objectRoot: root },
      });
      apps.add(app);
      const putUrl = await issuer.issuePutUrl({
        objectKey: "projects/test/transcripts/caption.json",
        projectId: null,
        expiresInSeconds: 60,
      });
      const path = new URL(putUrl).pathname;
      expect((await app.inject({ method: "GET", url: path })).statusCode).toBe(
        403,
      );
      const bytes = Buffer.from('{"verified":true}');
      const written = await app.inject({
        method: "PUT",
        url: path,
        payload: bytes,
        headers: { "content-type": "application/json" },
      });
      expect(written.statusCode).toBe(200);
      const objectVersionId = String(written.headers["x-amz-version-id"]);
      expect(objectVersionId).toMatch(/^[0-9a-f-]{36}$/u);
      const getUrl = await issuer.issueGetUrl({
        objectKey: "projects/test/transcripts/caption.json",
        projectId: null,
        objectVersionId,
        expiresInSeconds: 1,
      });
      const getPath = new URL(getUrl).pathname;
      expect(
        (
          await app.inject({
            method: "PUT",
            url: getPath,
            payload: bytes,
            headers: { "content-type": "application/json" },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (await app.inject({ method: "GET", url: getPath })).rawPayload,
      ).toEqual(bytes);
      clock += 2_000;
      expect(
        (await app.inject({ method: "GET", url: getPath })).statusCode,
      ).toBe(403);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("proxies authenticated development transcript artifact downloads", async () => {
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:memory-artifact-download",
    };
    const projectId = randomUUID();
    const videoId = randomUUID();
    const transcriptVersionId = randomUUID();
    const objectKey = `projects/${projectId}/transcripts/${transcriptVersionId}/manifest.json`;
    const objectVersionId = randomUUID();
    const getActiveTranscript = vi.fn(async () => ({
      transcriptVersionId,
      manifest: { id: transcriptVersionId },
      manifestObject: {
        type: "manifest",
        objectKey,
        objectVersionId,
        byteSize: 2,
        sha256: "a".repeat(64),
      },
      downloads: [
        {
          type: "manifest",
          objectKey,
          objectVersionId,
          byteSize: 2,
          sha256: "a".repeat(64),
          downloadUrl: `memory-download://${encodeURIComponent(objectKey)}`,
        },
      ],
    }));
    const getActiveTranscriptArtifact = vi.fn(async () => ({
      key: objectKey,
      versionId: objectVersionId,
      bytes: new TextEncoder().encode("{}"),
      contentType: "application/json",
      sha256: "a".repeat(64),
    }));
    const app = createCloudApi({
      catalog: {
        getActiveTranscript,
        getActiveTranscriptArtifact,
      } as unknown as SharedProjectCatalog,
      authenticate: authenticateDevBearer,
      publicApiOrigin: "https://api.example.test",
    });
    apps.add(app);
    const authorization = `Bearer ${actor.userId}|${actor.externalSubject}`;

    const active = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/videos/${videoId}/transcripts/active`,
      headers: { authorization },
    });
    expect(active.statusCode).toBe(200);
    expect(active.json().downloads[0].downloadUrl).toBe(
      `https://api.example.test/api/projects/${projectId}/videos/${videoId}/transcripts/${transcriptVersionId}/artifacts/manifest`,
    );

    const artifact = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/videos/${videoId}/transcripts/${transcriptVersionId}/artifacts/manifest`,
      headers: { authorization },
    });
    expect(artifact.statusCode).toBe(200);
    expect(artifact.headers["content-type"]).toContain("application/json");
    expect(artifact.body).toBe("{}");
    expect(getActiveTranscriptArtifact).toHaveBeenCalledWith(
      actor,
      projectId,
      videoId,
      transcriptVersionId,
      "manifest",
    );
  });

  it("routes the authenticated bounded notification feed", async () => {
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:notification-feed-route",
    };
    const listNotificationFeed = vi.fn(async () => ({
      events: [
        {
          id: randomUUID(),
          kind: "local_export_terminal" as const,
          status: "completed" as const,
          sourceLabel: "Safe source",
          navigation: {
            kind: "local_export" as const,
            requestId: randomUUID(),
          },
          createdAt: "2026-08-24T12:00:00.000Z",
        },
      ],
      fetchedAt: "2026-08-24T12:01:00.000Z",
    }));
    const app = createCloudApi({
      catalog: { listNotificationFeed } as unknown as SharedProjectCatalog,
      authenticate: authenticateDevBearer,
    });
    apps.add(app);
    const authorization = `Bearer ${actor.userId}|${actor.externalSubject}`;

    expect(
      (await app.inject({ method: "GET", url: "/api/notifications" }))
        .statusCode,
    ).toBe(401);
    const response = await app.inject({
      method: "GET",
      url: "/api/notifications?limit=10&cursor=abcdefghij&since=2026-08-24T12%3A00%3A00.000Z",
      headers: { authorization },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      events: [
        {
          kind: "local_export_terminal",
          sourceLabel: "Safe source",
        },
      ],
    });
    expect(listNotificationFeed).toHaveBeenCalledWith(actor, {
      limit: 10,
      cursor: "abcdefghij",
      since: "2026-08-24T12:00:00.000Z",
    });

    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/notifications?limit=51",
          headers: { authorization },
        })
      ).statusCode,
    ).toBe(400);
    expect(listNotificationFeed).toHaveBeenCalledTimes(1);
  });

  it("routes an exact authorized notification comment anchor", async () => {
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:notification-comment-route",
    };
    const projectId = randomUUID();
    const clipId = randomUUID();
    const commentId = randomUUID();
    const readClipComment = vi.fn(async () => ({ id: commentId }));
    const app = createCloudApi({
      catalog: { readClipComment } as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
    });
    apps.add(app);

    const response = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/clips/${clipId}/comments/${commentId}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ id: commentId });
    expect(readClipComment).toHaveBeenCalledWith(
      actor,
      projectId,
      clipId,
      commentId,
    );
  });

  it("routes strict project governance lifecycle commands", async () => {
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:governance-routes",
    };
    const projectId = randomUUID();
    const invitationId = randomUUID();
    const targetUserId = randomUUID();
    const invitationRequest = {
      idempotencyKey: "route-create-invitation",
      handle: "route_researcher",
      role: "researcher" as const,
      expiresInDays: 7,
    };
    const decisionRequest = {
      idempotencyKey: "route-accept-invitation",
      expectedVersion: 1,
      decision: "accept" as const,
    };
    const revokeRequest = {
      idempotencyKey: "route-revoke-invitation",
      expectedVersion: 1,
    };
    const joinRequest = { idempotencyKey: "route-open-join" };
    const governanceRequest = {
      idempotencyKey: "route-member-role",
      expectedVersion: 2,
      action: {
        type: "set_member_role" as const,
        userId: targetUserId,
        role: "administrator" as const,
        expectedMemberVersion: 1,
      },
    };
    const discoverOpenProjects = vi.fn(async () => [{ id: projectId }]);
    const listMyProjectInvitations = vi.fn(async () => [{ id: invitationId }]);
    const decideProjectInvitation = vi.fn(async () => ({
      id: invitationId,
      state: "accepted",
    }));
    const joinOpenProject = vi.fn(async () => ({ id: projectId }));
    const listProjectMembers = vi.fn(async () => [{ userId: targetUserId }]);
    const listGovernanceEvents = vi.fn(async () => [{ projectId }]);
    const createProjectInvitation = vi.fn(async () => ({ id: invitationId }));
    const listProjectInvitations = vi.fn(async () => [{ id: invitationId }]);
    const revokeProjectInvitation = vi.fn(async () => ({
      id: invitationId,
      state: "revoked",
    }));
    const updateProjectGovernance = vi.fn(async () => ({ id: projectId }));
    const app = createCloudApi({
      catalog: {
        discoverOpenProjects,
        listMyProjectInvitations,
        decideProjectInvitation,
        joinOpenProject,
        listProjectMembers,
        listGovernanceEvents,
        createProjectInvitation,
        listProjectInvitations,
        revokeProjectInvitation,
        updateProjectGovernance,
      } as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
    });
    apps.add(app);

    expect(
      (
        await app.inject({ method: "GET", url: "/api/projects/discover" })
      ).json(),
    ).toEqual([{ id: projectId }]);
    expect(
      (
        await app.inject({ method: "GET", url: "/api/project-invitations" })
      ).json(),
    ).toEqual([{ id: invitationId }]);
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/project-invitations/${invitationId}`,
          payload: decisionRequest,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/join`,
          payload: joinRequest,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/members`,
        })
      ).json(),
    ).toEqual([{ userId: targetUserId }]);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/governance-events`,
        })
      ).json(),
    ).toEqual([{ projectId }]);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/invitations`,
          payload: invitationRequest,
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/invitations`,
        })
      ).json(),
    ).toEqual([{ id: invitationId }]);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/api/projects/${projectId}/invitations/${invitationId}`,
          payload: revokeRequest,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/projects/${projectId}/governance`,
          payload: governanceRequest,
        })
      ).statusCode,
    ).toBe(200);

    expect(discoverOpenProjects).toHaveBeenCalledWith(actor);
    expect(listMyProjectInvitations).toHaveBeenCalledWith(actor);
    expect(decideProjectInvitation).toHaveBeenCalledWith(
      actor,
      invitationId,
      decisionRequest,
    );
    expect(joinOpenProject).toHaveBeenCalledWith(actor, projectId, joinRequest);
    expect(listProjectMembers).toHaveBeenCalledWith(actor, projectId);
    // A bearer/managed client cannot opt into Discord contact disclosure.
    await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/members?discordContact=1`,
    });
    expect(listProjectMembers).toHaveBeenLastCalledWith(actor, projectId);
    for (const enabled of [false, true]) {
      const hosted = createCloudApi({
        catalog: { listProjectMembers } as unknown as SharedProjectCatalog,
        authenticate: async () => actor,
        browserAuth: {
          discordSignInEnabled: enabled,
          routes: () => {},
          register: vi.fn(),
        },
      });
      apps.add(hosted);
      const roster = `/cloud-api/api/projects/${projectId}/members`;
      expect(
        (await hosted.inject({ method: "GET", url: roster })).statusCode,
      ).toBe(200);
      expect(listProjectMembers).toHaveBeenLastCalledWith(actor, projectId);
      expect(
        (
          await hosted.inject({
            method: "GET",
            url: roster + "?discordContact=1",
          })
        ).statusCode,
      ).toBe(200);
      if (enabled)
        expect(listProjectMembers).toHaveBeenLastCalledWith(
          actor,
          projectId,
          true,
        );
      else
        expect(listProjectMembers).toHaveBeenLastCalledWith(actor, projectId);
    }
    expect(listGovernanceEvents).toHaveBeenCalledWith(actor, projectId);
    expect(createProjectInvitation).toHaveBeenCalledWith(
      actor,
      projectId,
      invitationRequest,
    );
    expect(listProjectInvitations).toHaveBeenCalledWith(actor, projectId);
    expect(revokeProjectInvitation).toHaveBeenCalledWith(
      actor,
      projectId,
      invitationId,
      revokeRequest,
    );
    expect(updateProjectGovernance).toHaveBeenCalledWith(
      actor,
      projectId,
      governanceRequest,
    );

    const invalid = await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}/governance`,
      payload: { ...governanceRequest, unexpected: true },
    });
    expect(invalid.statusCode).toBe(400);
    expect(updateProjectGovernance).toHaveBeenCalledTimes(1);
  });

  it("preserves a frozen earlier pin through real authenticated HTTP and synthetic cuts", async () => {
    const database = await createApiTestDatabase();
    const store = new MemoryTranscriptObjectStore();
    const catalog = new SharedProjectCatalog(database, store);
    const cloud = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
    });
    apps.add(cloud);
    const root = await mkdtemp(join(tmpdir(), "vera121-http-cut-"));
    let local: ReturnType<typeof createLocalAgent> | undefined;
    let privateResearch:
      ReturnType<typeof createAuthoringResearchApi> | undefined;
    try {
      const cloudUrl = await cloud.listen({ host: "127.0.0.1", port: 0 });
      const owner = {
        userId: randomUUID(),
        externalSubject: "fixture:range-owner",
      };
      const outsider = {
        userId: randomUUID(),
        externalSubject: "fixture:range-outsider",
      };
      const token = (actor: typeof owner) =>
        `Bearer ${actor.userId}|${actor.externalSubject}`;
      const call = (
        base: string,
        path: string,
        body?: unknown,
        actor = owner,
      ) =>
        fetch(base + path, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            authorization: token(actor),
            ...(body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      await catalog.registerUser(owner, "Range owner", "range_http_owner");
      await catalog.registerUser(
        outsider,
        "Outside user",
        "range_http_outsider",
      );
      const project = await catalog.createProject(owner, {
        name: "Synthetic HTTP range acceptance",
      });
      await confirmRightsBasis(catalog, owner, project.id);
      const transcript = normalizeTranscriptFixture(wordFixture);
      const video = {
        youtubeVideoId: transcript.track.videoId,
        canonicalUrl: `https://www.youtube.com/watch?v=${transcript.track.videoId}`,
        title: "Synthetic clip",
        sourceLanguage: "en",
        durationMs: 6000,
      };
      const projectVideo = await catalog.addVideo(owner, project.id, video, {
        automaticLocalProcessing: false,
      });
      await publishReadFixture(
        catalog,
        store,
        owner,
        project.id,
        projectVideo.id,
        transcript,
        "en",
      );
      const range = (index: number) => {
        const segment = transcript.segments[index]!;
        const tokens = transcript.tokens.filter(
          (t) => t.segmentId === segment.id,
        );
        const selection = deriveTranscriptSelection({
          transcript,
          anchor: { segmentId: segment.id, tokenId: tokens[0]!.id },
          focus: { segmentId: segment.id, tokenId: tokens.at(-1)!.id },
          sourceDurationMs: 6000,
        });
        return {
          selection,
          languageEvidence: buildClipLanguageEvidence({
            original: transcript,
            english: transcript,
            startMs: selection.transcriptStartMs,
            endMs: selection.transcriptEndMs,
          }),
        };
      };
      const clipsPath = `/api/projects/${project.id}/clips`;
      const created = await call(cloudUrl, clipsPath, {
        idempotencyKey: "synthetic-http-range",
        video,
        ...range(0),
        notes: "Synthetic fixture",
        tags: [],
      });
      expect(created.status).toBe(201);
      const first = ClipCandidateSchema.parse(await created.json());
      const clipPath = `${clipsPath}/${first.id}`;
      const historyPath = `${clipPath}/range-revisions`;
      const snapshotRequest = {
        idempotencyKey: "synthetic-http-pin",
        clips: [
          {
            clipId: first.id,
            expectedClipVersion: first.version,
            promotedComments: [],
          },
        ],
      };
      const snapshotPath = `/api/authoring/projects/${project.id}/build-snapshots`;
      const snap = await call(cloudUrl, snapshotPath, snapshotRequest);
      expect(snap.status).toBe(201);
      const frozen = await snap.json();
      const runner = new SpawnMediaCommandRunner();
      const source = join(root, "source.mp4");
      await runner.run(
        "ffmpeg",
        [
          "-hide_banner",
          "-nostdin",
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          "testsrc2=s=160x90:r=25:d=6",
          "-f",
          "lavfi",
          "-i",
          "anoisesrc=color=white:amplitude=0.4:sample_rate=48000:duration=6:seed=121",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          "-c:a",
          "aac",
          "-n",
          source,
        ],
        { timeoutMs: 30000 },
      );
      const reader = new HttpProjectClipCatalog(cloudUrl);
      const exportDirectory = join(root, "exports");
      const media = {
        exportDirectory,
        inspector: new FfprobeVideoInspector(),
        renderer: new FfmpegVideoRangeRenderer(),
        acquirer: {
          acquireAuthorizedVideo: async ({
            videoId,
            scratchDirectory,
          }: {
            videoId: string;
            scratchDirectory: string;
          }) => {
            const scratchPath = join(scratchDirectory, `video-${videoId}.mp4`);
            await copyFile(source, scratchPath);
            return {
              videoId,
              scratchPath,
              format: "mp4" as const,
              byteSize: (await stat(scratchPath)).size,
              contentSha256: await hashMediaFile(scratchPath),
            };
          },
        },
      };
      local = createLocalAgent({
        cutLoggedClips: (input) =>
          cutLoggedClips(input, {
            ...media,
            catalog: reader,
            transcripts: {
              getVerifiedTracks: async ({ clip, authorization }) => {
                const response = await fetch(
                  `${cloudUrl}/api/projects/${clip.projectId}/transcripts/clip-evidence/${clip.video.youtubeVideoId}`,
                  { headers: { authorization } },
                );
                expect(response.status).toBe(200);
                const tracks = PublishedClipEvidenceTracksSchema.parse(
                  await response.json(),
                );
                return {
                  english: tracks.english,
                  transcriptVersionId: tracks.transcriptVersionId,
                  ...(tracks.original ? { original: tracks.original } : {}),
                };
              },
            },
          }),
        locatePinnedClipCut: (input) =>
          locatePinnedClipCut(input, { revisions: reader, exportDirectory }),
      });
      const localUrl = await local.listen({ host: "127.0.0.1", port: 0 });
      const cut = async (version: number) => {
        const response = await call(localUrl, `${clipsPath}/cut`, {
          clipIds: [first.id],
          expectedClipVersion: version,
          authorizationConfirmed: true,
        });
        expect(response.status, await response.clone().text()).toBe(200);
        return ((await response.json()) as { clips: CutClipResult[] })
          .clips[0]!;
      };
      const lookup = (version: number, actor = owner) =>
        call(
          localUrl,
          `${clipPath}/pinned-cut`,
          { clipVersion: version },
          actor,
        );
      const prior = await cut(first.version);
      const priorHash = await hashMediaFile(prior.mediaPath);
      const input = { expectedVersion: first.version, ...range(1) };
      const invalid = await call(cloudUrl, historyPath, {
        ...input,
        selection: { ...input.selection, text: "Forged quote" },
      });
      expect(invalid.status).toBe(422);
      const denied = await call(cloudUrl, historyPath, input, outsider);
      expect([403, 404]).toContain(denied.status);
      const afterDenied = ClipCandidateSchema.parse(
        await (await call(cloudUrl, clipPath)).json(),
      );
      expect(afterDenied).toEqual(first);
      const saved = await call(cloudUrl, historyPath, input);
      expect(saved.status, await saved.clone().text()).toBe(200);
      const revised = ClipCandidateSchema.parse(await saved.json());
      expect(revised).toMatchObject({
        id: first.id,
        video: first.video,
        version: first.version + 1,
        rangeRevision: 2,
        ...range(1),
      });
      expect((await call(cloudUrl, historyPath, input)).status).toBe(409);
      expect(
        ClipCandidateSchema.parse(
          await (await call(cloudUrl, clipPath)).json(),
        ),
      ).toEqual(revised);
      const history = ClipRangeRevisionListSchema.parse(
        await (await call(cloudUrl, historyPath)).json(),
      );
      expect(history.currentClipVersion).toBe(revised.version);
      expect(history.revisions.map((r) => r.selection)).toEqual([
        first.selection,
        revised.selection,
      ]);
      expect(history.revisions.map((r) => r.languageEvidence)).toEqual([
        first.languageEvidence,
        revised.languageEvidence,
      ]);
      expect(
        await (await call(cloudUrl, snapshotPath, snapshotRequest)).json(),
      ).toEqual(frozen);
      expect(await (await lookup(first.version)).json()).toMatchObject({
        state: "available",
        cut: { mediaPath: prior.mediaPath },
      });
      expect(await (await lookup(revised.version)).json()).toEqual({
        state: "unavailable",
        reason: "not_cut",
      });
      const next = await cut(revised.version);
      expect(next.folder).not.toBe(prior.folder);
      expect(await hashMediaFile(prior.mediaPath)).toBe(priorHash);
      expect(await (await lookup(revised.version)).json()).toMatchObject({
        state: "available",
        cut: { mediaPath: next.mediaPath },
      });
      expect(await (await lookup(first.version)).json()).toMatchObject({
        state: "available",
        cut: { mediaPath: prior.mediaPath },
      });
      expect(await (await lookup(revised.version + 1)).json()).toEqual({
        state: "unavailable",
        reason: "unknown_version",
      });
      expect([403, 404]).toContain(
        (await lookup(first.version, outsider)).status,
      );
      await writeFile(prior.mediaPath, "tampered");
      expect(await (await lookup(first.version)).json()).toEqual({
        state: "unavailable",
        reason: "bytes_unverifiable",
      });

      const secret = "synthetic shared front-door secret";
      const privateExports = join(root, "authoring-exports");
      await catalog.createProject(outsider, { name: "Other project" });
      const editor = {
        userId: randomUUID(),
        externalSubject: "fixture:range-editor",
      };
      await catalog.registerUser(editor, "Second editor", "range_http_editor");
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        editor.userId,
        "editor",
      );
      let signalStarted!: () => void;
      let releaseAcquisition!: () => void;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      const released = new Promise<void>((resolve) => {
        releaseAcquisition = resolve;
      });
      // Replaced below by a real process that never finishes downloading.
      let slowDownload: YtDlpFullVideoAcquirer | undefined;
      const acquireAuthorizedVideo = vi.fn(
        async (
          input: Parameters<
            YtDlpFullVideoAcquirer["acquireAuthorizedVideo"]
          >[0],
        ) => {
          if (slowDownload) return slowDownload.acquireAuthorizedVideo(input);
          signalStarted();
          await released;
          return media.acquirer.acquireAuthorizedVideo(input);
        },
      );
      let proofTime = Date.now();
      const createPrivateResearch = () =>
        createAuthoringResearchApi({
          catalog,
          database: asCloudDatabase(database),
          secret,
          cutMedia: {
            ...media,
            exportDirectory: privateExports,
            acquirer: { acquireAuthorizedVideo },
          },
          now: () => proofTime,
        });
      privateResearch = createPrivateResearch();
      let privateUrl = await privateResearch.listen({
        host: "127.0.0.1",
        port: 0,
      });
      const mint = async (person: typeof owner) => {
        const body = JSON.stringify({
          personId: person.userId,
          admissionGeneration: "0",
          issuedAt: ++proofTime,
        });
        const proof = createHmac("sha256", secret)
          .update("vera-authoring-research/v1\n")
          .update(body)
          .digest("base64url");
        const exchange = await fetch(
          privateUrl + "/internal/authoring/v1/credential",
          {
            method: "POST",
            body,
            headers: {
              "content-type": "application/json",
              "x-vera-authoring-proof": proof,
            },
          },
        );
        expect(exchange.status, await exchange.text()).toBe(204);
        return `Bearer ${exchange.headers.get("x-vera-research-credential")}`;
      };
      const authorization = await mint(owner);
      const editorAuthorization = await mint(editor);
      const outsiderAuthorization = await mint(outsider);
      const workspaceVideo = await catalog.addVideo(
        owner,
        project.id,
        {
          youtubeVideoId: "English0001",
          canonicalUrl: "https://www.youtube.com/watch?v=English0001",
          title: "English with original artifact",
          sourceLanguage: "en-US",
        },
        { automaticLocalProcessing: false },
      );
      const workspaceEnglish = {
        ...transcript,
        track: { ...transcript.track, videoId: workspaceVideo.youtubeVideoId },
      };
      await publishReadFixture(
        catalog,
        store,
        owner,
        project.id,
        workspaceVideo.id,
        workspaceEnglish,
        "en-US",
        {
          ...workspaceEnglish,
          track: {
            ...workspaceEnglish.track,
            id: randomUUID(),
            kind: "original",
          },
        },
      );
      const workspace = await fetch(
        `${privateUrl}/api/projects/${project.id}/videos/${workspaceVideo.id}/transcript?preferredLanguage=en`,
        { headers: { authorization } },
      );
      expect(workspace.status, await workspace.clone().text()).toBe(200);
      expect(await workspace.json()).toMatchObject({
        projectId: project.id,
        catalogVideoId: workspaceVideo.id,
        catalogState: "active_verified",
        english: workspaceEnglish,
        original: workspaceEnglish,
      });
      const authoringCut = (
        expectedClipVersion: number,
        bearer = authorization,
        clipId = revised.id,
        signal?: AbortSignal,
      ) =>
        fetch(privateUrl + clipsPath + "/cut", {
          method: "POST",
          ...(signal ? { signal } : {}),
          headers: {
            authorization: bearer,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            clipIds: [clipId],
            expectedClipVersion,
            authorizationConfirmed: true,
          }),
        });
      expect((await authoringCut(first.version)).status).toBe(422);
      const firstCut = authoringCut(revised.version);
      let secondCut: Promise<Response>;
      try {
        await Promise.race([
          started,
          firstCut.then(async (response) => {
            throw new Error(
              `Cut completed before acquisition: ${response.status} ${await response.clone().text()}`,
            );
          }),
        ]);
        secondCut = authoringCut(revised.version, editorAuthorization);
        expect(
          (await authoringCut(revised.version, outsiderAuthorization)).status,
        ).toBe(403);
        expect(
          await Promise.race([
            secondCut.then(() => "completed"),
            delay(150, "cutting"),
          ]),
        ).toBe("cutting");
      } finally {
        releaseAcquisition();
      }
      const [exact, joined] = await Promise.all([firstCut, secondCut]);
      expect(exact.status, await exact.clone().text()).toBe(200);
      expect(joined.status, await joined.clone().text()).toBe(200);
      const result = await exact.json();
      expect(await joined.json()).toEqual(result);
      expect(acquireAuthorizedVideo).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        clips: [
          {
            clipId: revised.id,
            folder: join(privateExports, `${revised.id}-v${revised.version}`),
          },
        ],
      });

      // The person who started the cut confirmed the source for it (#1189).
      const confirmed = await database.query(
        `SELECT clip_id, range_revision, made_by, confirmed_by
         FROM clip_footage_confirmations`,
      );
      expect(confirmed.rows).toEqual([
        {
          clip_id: revised.id,
          range_revision: 2,
          made_by: "authoring_cut",
          confirmed_by: owner.userId,
        },
      ]);

      // Every role may read the clip; only the ones that can edit may cut it.
      for (const [role, status] of [
        ["administrator", 422],
        ["editor", 422],
        ["researcher", 422],
        ["viewer", 403],
      ] as const) {
        const person = {
          userId: randomUUID(),
          externalSubject: `fixture:range-role-${role}`,
        };
        await catalog.registerUser(person, role, `range_role_${role}`);
        await inviteAndAcceptFixtureMember(
          catalog,
          owner,
          project.id,
          person.userId,
          role,
        );
        const bearer = await mint(person);
        const read = await fetch(privateUrl + clipPath, {
          headers: { authorization: bearer },
        });
        expect(read.status, role).toBe(200);
        // The clip is already cut, so a permitted request gets as far as that.
        const response = await authoringCut(revised.version, bearer);
        expect(response.status, role).toBe(status);
        expect((await response.json()).error, role).toMatchObject(
          status === 403
            ? { code: "project_access_denied" }
            : { message: expect.stringContaining("already exists") },
        );
      }
      expect((await authoringCut(revised.version)).status).toBe(422); // Owner.
      expect(acquireAuthorizedVideo).toHaveBeenCalledTimes(1);

      const more = [];
      for (const name of ["left", "second", "third"]) {
        const response = await call(cloudUrl, clipsPath, {
          idempotencyKey: `synthetic-http-${name}`,
          video,
          ...range(0),
          notes: name,
          tags: [],
        });
        expect(response.status, await response.clone().text()).toBe(201);
        more.push(ClipCandidateSchema.parse(await response.json()));
      }
      const [leftClip, secondClip, thirdClip] = more as [
        ClipCandidate,
        ClipCandidate,
        ClipCandidate,
      ];
      const downloadLog = join(root, "downloads.txt");
      const fakeYtDlp = join(root, "yt-dlp");
      await writeFile(
        fakeYtDlp,
        `#!/bin/sh
while [ "$1" != "--output" ]; do shift; done
echo partial > "$(dirname "$2")/partial.mp4"
echo $$ >> '${downloadLog}'
exec sleep 100
`,
        { mode: 0o700 },
      );
      const downloads = async () =>
        (await readFile(downloadLog, "utf8").catch(() => ""))
          .split("\n")
          .filter(Boolean)
          .map(Number);
      const downloading = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const partialFiles = async () => [
        ...(await readdir(privateExports)).filter(
          (name) => name.startsWith(".scratch-") || name.startsWith(".stage-"),
        ),
        ...(await readdir(join(privateExports, ".locks"))),
      ];
      const cutClip = (
        clip: ClipCandidate,
        bearer = authorization,
        signal?: AbortSignal,
      ) => authoringCut(clip.version, bearer, clip.id, signal);
      slowDownload = new YtDlpFullVideoAcquirer({ executable: fakeYtDlp });

      // A shared cut goes on until the last person waiting for it leaves.
      const firstCaller = new AbortController();
      const secondCaller = new AbortController();
      const gone = [
        cutClip(leftClip, authorization, firstCaller.signal),
        cutClip(leftClip, editorAuthorization, secondCaller.signal),
      ].map((cut) => cut.catch((error: Error) => error.name));
      await vi.waitFor(async () => expect(await downloads()).toHaveLength(1), {
        timeout: 5_000,
      });
      const [abandoned] = (await downloads()) as [number];
      expect(await partialFiles()).toHaveLength(2);
      await delay(150); // Both callers are in before one leaves.
      firstCaller.abort();
      await delay(150);
      expect(downloading(abandoned)).toBe(true);
      secondCaller.abort();
      expect(await Promise.all(gone)).toEqual(["AbortError", "AbortError"]);
      await vi.waitFor(
        async () => {
          expect(downloading(abandoned)).toBe(false);
          expect(await partialFiles()).toEqual([]);
        },
        { timeout: 5_000 },
      );

      // Two cuts at once, and a third is told to try again.
      const running = [cutClip(leftClip), cutClip(secondClip)];
      await vi.waitFor(async () => expect(await downloads()).toHaveLength(3), {
        timeout: 5_000,
      });
      const refusedCut = await cutClip(thirdClip);
      expect(refusedCut.status).toBe(503);
      expect(refusedCut.headers.get("retry-after")).toBe("30");
      expect((await refusedCut.json()).error).toMatchObject({
        code: "clip_cuts_busy",
        message: expect.stringContaining("Try again"),
        retryable: true,
      });
      expect(await downloads()).toHaveLength(3);

      // Closing the service stops both and answers the people still waiting.
      await privateResearch.close();
      for (const response of await Promise.all(running)) {
        expect(response.status).toBe(503);
        expect((await response.json()).error.code).toBe("clip_cut_stopped");
      }
      expect((await downloads()).some(downloading)).toBe(false);
      expect(await partialFiles()).toEqual([]);
      expect(
        (await readdir(privateExports)).filter((name) => !name.startsWith(".")),
      ).toEqual([`${revised.id}-v${revised.version}`]);

      // The next start can cut the clip whose download was stopped.
      slowDownload = undefined;
      privateResearch = createPrivateResearch();
      privateUrl = await privateResearch.listen({ host: "127.0.0.1", port: 0 });
      const again = await cutClip(leftClip, await mint(owner));
      expect(again.status, await again.clone().text()).toBe(200);

      // Cut a player-marked range over captions before timing its speech.
      const captionVideo = {
        ...video,
        youtubeVideoId: "PlayerClip1",
        canonicalUrl: "https://www.youtube.com/watch?v=PlayerClip1",
      };
      const captions = await normalizeWebVttCaption({
        contents: Buffer.from(
          "WEBVTT\n\n00:00.000 --> 00:02.000\nHello there world\n",
        ),
        videoId: captionVideo.youtubeVideoId,
        language: "en",
        source: "youtube-manual",
        provider: "fixture",
      });
      const captionSource = await catalog.addVideo(
        owner,
        project.id,
        captionVideo,
        {
          automaticLocalProcessing: false,
        },
      );
      await publishReadFixture(
        catalog,
        store,
        owner,
        project.id,
        captionSource.id,
        captions,
        "en",
      );
      const playerRange = {
        sourceStartMs: 450,
        sourceEndMs: 1500,
        exportStartMs: 450,
        exportEndMs: 1500,
      };
      const attachment = derivePlayerRangeTranscriptAttachment({
        transcript: captions,
        ...playerRange,
      })!;
      const marked = await call(cloudUrl, clipsPath, {
        idempotencyKey: "player-footage-remake",
        video: captionVideo,
        selection: {
          selectionType: "player_time_range",
          origin: "manual_player",
          speechStatus: "speech",
          ...playerRange,
          transcriptAttachment: attachment,
        },
        languageEvidence: buildClipLanguageEvidence({
          original: captions,
          english: captions,
          startMs: attachment.transcriptStartMs,
          endMs: attachment.transcriptEndMs,
        }),
        tags: [],
        notes: "",
      });
      expect(marked.status, await marked.clone().text()).toBe(201);
      const playerClip = ClipCandidateSchema.parse(await marked.json());
      const playerAuthorization = await mint(owner);
      const playerCut = await cutClip(playerClip, await mint(editor));
      expect(playerCut.status, await playerCut.clone().text()).toBe(200);
      const timing = (await catalog.claimWordTimingJob(owner, 120))!;
      expect(timing.transcript.track.videoId).toBe(captionVideo.youtubeVideoId);
      await expect(
        catalog.completeWordTiming(owner, timing.jobId, {
          attempt: timing.attempt,
          artifactId: "fixture-player-cut",
          tokens: timing.transcript.tokens.map((token, index) => ({
            tokenId: token.id,
            status: "acoustic",
            startMs: index * 500 + 10,
            endMs: index * 500 + 400,
          })),
        }),
      ).resolves.toEqual({ outcome: "published" });
      const timed = await catalog.getClipCandidate(
        owner,
        project.id,
        playerClip.id,
      );
      expect(timed.selection).toMatchObject({
        ...playerRange,
        transcriptAttachment: { transcriptVersion: 2, timingPrecision: "word" },
      });
      const due = (await catalog.claimClipFootageRemake(owner, new Date()))!;
      expect(due).toMatchObject({
        clipId: playerClip.id,
        clipVersion: timed.version,
      });
      // The timed cut goes where Authoring looks, beside the earlier cut.
      const downloaded = acquireAuthorizedVideo.mock.calls.length;
      const basisVersion = async () =>
        (await catalog.getProjectRightsBasis(owner, project.id)).version;
      const confirmedBasis = await basisVersion();
      const remakeAt = (
        clipVersion: number,
        rightsBasisVersion = confirmedBasis,
      ) =>
        remakeClipFootage(
          catalog,
          {
            ...due,
            clipVersion,
            rightsBasisVersion,
          },
          {
            ...media,
            exportDirectory: privateExports,
            acquirer: { acquireAuthorizedVideo },
          },
          new AbortController().signal,
        );
      const inPlace = (clip: ClipCandidate) =>
        join(privateExports, `${clip.id}-v${clip.version}`, `${clip.id}.mp4`);
      const kept = await hashMediaFile(inPlace(playerClip));
      await expect(remakeAt(timed.version + 1)).rejects.toThrow(
        "no longer matches",
      );
      // Checked again at the download, not only when the remake was claimed.
      await expect(remakeAt(timed.version, confirmedBasis + 1)).rejects.toThrow(
        "rights basis changed",
      );
      await database.query(
        "UPDATE project_members SET role = 'viewer' WHERE project_id = $1 AND user_id = $2",
        [project.id, editor.userId],
      );
      const readTimed = await fetch(
        `${privateUrl}${clipsPath}/${playerClip.id}`,
        {
          headers: { authorization: playerAuthorization },
        },
      );
      expect(readTimed.status).toBe(200);
      expect(await readTimed.json()).toMatchObject({
        version: timed.version,
        footageConfirmation: {
          code: "fresh_confirmation_required",
          reason: "confirmer_lost_access",
        },
      });
      await expect(remakeAt(timed.version)).rejects.toThrow();
      expect(acquireAuthorizedVideo).toHaveBeenCalledTimes(downloaded);
      await database.query(
        "UPDATE project_members SET role = 'editor' WHERE project_id = $1 AND user_id = $2",
        [project.id, editor.userId],
      );
      await remakeAt(timed.version);
      await remakeAt(timed.version);
      await catalog.completeClipFootageRemake(owner, due);
      expect(acquireAuthorizedVideo).toHaveBeenCalledTimes(downloaded + 1);
      expect((await stat(inPlace(timed))).size).toBeGreaterThan(0);
      expect(await hashMediaFile(inPlace(playerClip))).toBe(kept);

      // A rights basis changed during a cut is not what that cut was confirmed on.
      const onMade = vi.fn(async () => undefined);
      await cutClipFootage(
        catalog,
        owner,
        {
          projectId: project.id,
          clipIds: [secondClip.id],
          expectedClipVersion: secondClip.version,
          authorizationConfirmed: true,
          authorization: "Bearer in-process",
        },
        {
          ...media,
          exportDirectory: privateExports,
          acquirer: {
            async acquireAuthorizedVideo(input) {
              await catalog.updateProjectRightsBasis(owner, project.id, {
                basis: "permission_on_file",
                expectedVersion: confirmedBasis,
                idempotencyKey: randomUUID(),
              });
              return acquireAuthorizedVideo(input);
            },
          },
        },
        new AbortController().signal,
        onMade,
      );
      expect(await basisVersion()).toBe(confirmedBasis + 1);
      expect(onMade).toHaveBeenCalledWith(
        expect.objectContaining({ id: secondClip.id }),
        confirmedBasis,
      );
    } finally {
      await privateResearch?.close();
      await local?.close();
      await cloud.close();
      apps.delete(cloud);
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("routes strict clip range revisions and history", async () => {
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:range-revision-routes",
    };
    const projectId = randomUUID();
    const clipId = randomUUID();
    const trackId = randomUUID();
    const revision = {
      expectedVersion: 3,
      selection: {
        trackId,
        transcriptVersion: 1,
        firstSegmentId: randomUUID(),
        lastSegmentId: randomUUID(),
        transcriptStartMs: 2_000,
        transcriptEndMs: 4_000,
        exportStartMs: 1_500,
        exportEndMs: 4_500,
        text: "Revised quote",
        timingPrecision: "cue" as const,
      },
      languageEvidence: {
        schemaVersion: 2 as const,
        native: {
          role: "native" as const,
          language: "en",
          text: "Revised quote",
          trackId,
          trackVersion: 1,
          timingPrecision: "cue" as const,
        },
        english: {
          role: "english" as const,
          language: "en",
          text: "Revised quote",
          trackId,
          trackVersion: 1,
          timingPrecision: "cue" as const,
        },
      },
    };
    const reviseClipRange = vi.fn(async () => ({ id: clipId, version: 4 }));
    const listClipRangeRevisions = vi.fn(async () => ({ clipId }));
    const app = createCloudApi({
      catalog: {
        reviseClipRange,
        listClipRangeRevisions,
      } as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
    });
    apps.add(app);

    const saved = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips/${clipId}/range-revisions`,
      payload: revision,
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ id: clipId, version: 4 });
    expect(reviseClipRange).toHaveBeenCalledWith(
      actor,
      projectId,
      clipId,
      revision,
    );
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/clips/${clipId}/range-revisions`,
        })
      ).json(),
    ).toEqual({ clipId });
    expect(listClipRangeRevisions).toHaveBeenCalledWith(
      actor,
      projectId,
      clipId,
    );

    for (const payload of [
      { ...revision, unexpected: true },
      { ...revision, expectedVersion: 0 },
      { selection: revision.selection, expectedVersion: 3 },
    ]) {
      const invalid = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/clips/${clipId}/range-revisions`,
        payload,
      });
      expect(invalid.statusCode).toBe(400);
    }
    expect(reviseClipRange).toHaveBeenCalledTimes(1);
  });

  it("reports provider capabilities and searches without mutating project state", async () => {
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:source-search",
    };
    const projectId = randomUUID();
    const getProject = vi.fn(async () => ({ id: projectId }));
    const authorizeSourceWrite = vi.fn(async () => {});
    const findProjectYouTubeMediaIds = vi.fn(
      async () => new Set(["M7lc1UVf-VE"]),
    );
    const database = await createApiTestDatabase();
    const budget = new SqlYouTubeSearchBudget(
      asCloudDatabase(database),
      "fixture-search-key",
      5,
      () => new Date("2026-12-22T12:00:00Z"),
    );
    const search = vi.fn<SourceSearchProvider["search"]>(async () => ({
      candidates: [
        {
          sourceIdentity: {
            schemaVersion: 1,
            provider: "youtube",
            providerMediaId: "M7lc1UVf-VE",
            canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
          },
          title: "Fixture result",
          availability: "available",
          provenance: { provider: "youtube", resultPosition: 0 },
        },
      ],
      nextCursor: "next-page",
    }));
    const app = createCloudApi({
      catalog: {
        getProject,
        authorizeSourceWrite,
        findProjectYouTubeMediaIds,
      } as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
      youtubeSearchBudget: budget,
      sourceSearchProviders: {
        youtube: { provider: "youtube", search },
      },
    });
    apps.add(app);

    const capabilityResponse = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/source-capabilities`,
    });
    expect(capabilityResponse.statusCode).toBe(200);
    expect(capabilityResponse.json()).toMatchObject({
      youtubeSearchBudget: { day: "2026-12-22", limit: 5, remaining: 5 },
      providers: [
        {
          provider: "youtube",
          operations: expect.arrayContaining([
            expect.objectContaining({
              operation: "search",
              state: "available",
            }),
          ]),
        },
        {
          provider: "tiktok",
          operations: expect.arrayContaining([
            expect.objectContaining({
              operation: "search",
              state: "unsupported",
            }),
          ]),
        },
        { provider: "instagram" },
        {
          provider: "facebook",
          operations: expect.arrayContaining([
            expect.objectContaining({
              operation: "search",
              state: "unsupported",
            }),
          ]),
        },
      ],
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/source-search`,
      payload: {
        query: "fixture query",
        providers: ["youtube", "tiktok"],
        pageSize: 12,
        youtubeFilters: { videoDefinition: "high" },
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      youtubeSearchBudget: { remaining: 4 },
      outcomes: [
        {
          provider: "youtube",
          state: "success",
          candidates: [
            expect.objectContaining({
              inProject: true,
              sourceIdentity: expect.objectContaining({
                providerMediaId: "M7lc1UVf-VE",
              }),
            }),
          ],
          nextCursor: "next-page",
        },
        { provider: "tiktok", state: "unsupported", candidates: [] },
      ],
    });
    expect(search).toHaveBeenCalledWith({
      query: "fixture query",
      pageSize: 12,
      youtubeFilters: { videoDefinition: "high" },
    });
    expect(getProject).toHaveBeenCalledTimes(1);
    expect(authorizeSourceWrite).toHaveBeenCalledWith(actor, projectId);
    expect(findProjectYouTubeMediaIds).toHaveBeenCalledWith(actor, projectId, [
      "M7lc1UVf-VE",
    ]);
    const post = (payload: unknown) =>
      app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/source-search`,
        payload: payload as object,
      });
    const request = { query: "fixture query", providers: ["youtube"] };
    expect((await post({ ...request, query: " " })).statusCode).toBe(400);
    authorizeSourceWrite.mockRejectedValueOnce(
      new AuthorizationError("project is read-only"),
    );
    expect((await post(request)).statusCode).toBe(403);
    expect(
      (await post({ query: "fixture query", providers: ["tiktok"] })).json(),
    ).toMatchObject({ youtubeSearchBudget: { remaining: 4 } });
    expect(search).toHaveBeenCalledTimes(1);
    expect(await budget.read()).toMatchObject({ remaining: 4 });
    search.mockRejectedValueOnce(
      new SourceSearchProviderError("temporary rate limit", "quota-limited"),
    );
    expect(
      (await post({ ...request, cursors: { youtube: "next-page" } })).json(),
    ).toMatchObject({
      youtubeSearchBudget: { remaining: 3 },
      outcomes: [{ state: "quota-limited" }],
    });
    expect(search).toHaveBeenLastCalledWith({
      query: "fixture query",
      pageSize: 12,
      cursor: "next-page",
    });
    search.mockResolvedValueOnce({ candidates: [], dailyQuotaExhausted: true });
    expect((await post(request)).json()).toMatchObject({
      youtubeSearchBudget: { remaining: 0 },
      outcomes: [{ state: "success" }],
    });
    expect((await post(request)).json()).toMatchObject({
      youtubeSearchBudget: { remaining: 0 },
      outcomes: [{ state: "quota-limited" }],
    });
    expect(search).toHaveBeenCalledTimes(3);

    const unsupportedIngest = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/videos`,
      payload: {
        youtubeVideoId: "legacy-facebook-id",
        canonicalUrl: "https://www.facebook.com/watch/?v=123456789012345",
        sourceIdentity: {
          schemaVersion: 1,
          provider: "facebook",
          providerMediaId: "123456789012345",
          canonicalUrl: "https://www.facebook.com/watch/?v=123456789012345",
        },
        title: "Not product-qualified",
      },
    });
    expect(unsupportedIngest.statusCode).toBe(400);
    expect(unsupportedIngest.json()).toMatchObject({
      error: { code: "invalid_request" },
    });
  });
  it("lets only people who can add sources spend the team's daily YouTube searches", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const budget = new SqlYouTubeSearchBudget(
      asCloudDatabase(database),
      "fixture-role-key",
      5,
    );
    const search = vi.fn<SourceSearchProvider["search"]>(async () => ({
      candidates: [],
    }));
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
      youtubeSearchBudget: budget,
      sourceSearchProviders: { youtube: { provider: "youtube", search } },
    });
    apps.add(app);
    const user = async (label: string) => {
      const actor = {
        userId: randomUUID(),
        externalSubject: "fixture:youtube-search-" + label,
      };
      await catalog.registerUser(actor, label);
      return actor;
    };
    const owner = await user("owner");
    const project = await catalog.createProject(owner, {
      name: "Search role fixture",
    });
    const members = [];
    for (const role of ["researcher", "editor", "viewer"] as const) {
      const actor = await user(role);
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        actor.userId,
        role,
      );
      members.push(actor);
    }
    const [researcher, editor, viewer] = members;
    const call = (
      actor: { userId: string; externalSubject: string },
      method: "GET" | "POST",
      path: string,
    ) =>
      app.inject({
        method,
        url: `/api/projects/${project.id}/${path}`,
        headers: {
          authorization: `Bearer ${actor.userId}|${actor.externalSubject}`,
        },
        ...(method === "POST"
          ? { payload: { query: "heat", providers: ["youtube"] } }
          : {}),
      });
    for (const refused of [viewer!, await user("outsider")])
      expect((await call(refused, "POST", "source-search")).statusCode).toBe(
        403,
      );
    expect(search).not.toHaveBeenCalled();
    expect(await budget.read()).toMatchObject({ remaining: 5 });
    // A Viewer may still see the count.
    expect(
      (await call(viewer!, "GET", "source-capabilities")).json(),
    ).toMatchObject({ youtubeSearchBudget: { remaining: 5 } });
    for (const [index, allowed] of [owner, researcher!, editor!].entries())
      expect(
        (await call(allowed, "POST", "source-search")).json(),
      ).toMatchObject({ youtubeSearchBudget: { remaining: 4 - index } });
    expect(search).toHaveBeenCalledTimes(3);
  });
  it("enforces Producer keyword create and rescan HTTP contracts and current conflicts", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
    });
    apps.add(app);
    const user = async (label: string) => {
      const actor = {
        userId: randomUUID(),
        externalSubject: "fixture:keyword-create-" + label,
      };
      await catalog.registerUser(actor, label);
      return {
        actor,
        headers: {
          authorization: `Bearer ${actor.userId}|${actor.externalSubject}`,
        },
      };
    };
    const owner = await user("owner");
    const admin = await user("admin");
    const researcher = await user("researcher");
    const editor = await user("editor");
    const viewer = await user("viewer");
    const outsider = await user("outsider");
    const project = await catalog.createProject(owner.actor, {
      name: "Keyword route fixture",
    });
    for (const [member, role] of [
      [admin, "administrator"],
      [researcher, "researcher"],
      [editor, "editor"],
      [viewer, "viewer"],
    ] as const) {
      await inviteAndAcceptFixtureMember(
        catalog,
        owner.actor,
        project.id,
        member.actor.userId,
        role,
      );
    }
    const url = `/api/projects/${project.id}/keywords`;
    const post = (payload: object, headers = owner.headers, suffix = "") =>
      app.inject({ method: "POST", url: url + suffix, payload, headers });
    const command = { label: "Climate", idempotencyKey: "quick" };
    expect(
      (await app.inject({ method: "POST", url, payload: command })).statusCode,
    ).toBe(401);
    for (const member of [researcher, editor, viewer, outsider]) {
      expect((await post(command, member.headers)).statusCode).toBe(403);
      expect(
        (await post({ idempotencyKey: "rescan" }, member.headers, "/rescan"))
          .statusCode,
      ).toBe(403);
    }
    expect(
      (await post({ ...command, expectedKeywordSetVersion: 1 })).statusCode,
    ).toBe(400);
    expect(
      (
        await post(
          { idempotencyKey: "rescan", extra: true },
          owner.headers,
          "/rescan",
        )
      ).statusCode,
    ).toBe(400);
    const created = await post(command);
    expect(created.statusCode).toBe(201);
    const body = created.json();
    expect(body).toMatchObject({
      projectId: project.id,
      keywordSetVersion: 2,
      keyword: {
        label: "Climate",
        matchCount: 0,
        sourceCount: 0,
        aliases: [{ language: "mul", phrase: "Climate" }],
      },
    });
    const replay = await post(command);
    expect(replay.statusCode).toBe(201);
    expect(replay.json()).toEqual(body);
    const duplicate = await post({
      label: " CLIMATE ",
      idempotencyKey: "duplicate",
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error).toMatchObject({
      code: "keyword_exists",
      current: body.keyword,
    });
    const conflict = await post(
      {
        label: "Another label",
        aliases: [{ language: "fr", phrase: "climate" }],
        idempotencyKey: "conflict",
      },
      admin.headers,
    );
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error).toMatchObject({
      code: "phrase_owned",
      current: {
        phrase: "Climate",
        keywordId: body.keyword.id,
        label: "Climate",
      },
    });
    const changed = await post({ ...command, label: "Other" });
    expect(changed.statusCode).toBe(409);
    expect(changed.json().error.code).toBe("idempotency_conflict");
    const scan = await post(
      { idempotencyKey: "rescan" },
      admin.headers,
      "/rescan",
    );
    expect(scan.statusCode).toBe(200);
    expect(scan.json()).toEqual({
      projectId: project.id,
      counts: {
        updating: false,
        pendingSourceCount: 0,
        failedSourceCount: 0,
        notCurrentSourceCount: 0,
        countedSourceCount: 0,
      },
    });
    const listed = await app.inject({
      method: "GET",
      url,
      headers: viewer.headers,
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toMatchObject({
      keywordSetVersion: 2,
      keywords: [body.keyword],
    });
    const other = await post(
      { label: "Ocean", idempotencyKey: "other" },
      admin.headers,
    );
    expect(other.statusCode).toBe(201);
    const otherKeyword = other.json().keyword;
    const patch = (suffix: string, payload: object, headers = owner.headers) =>
      app.inject({ method: "PATCH", url: url + suffix, payload, headers });
    const edit = {
      description: "Updated description",
      expectedKeywordVersion: 1,
      expectedKeywordSetVersion: 3,
      idempotencyKey: "edit",
    };
    const keywordPath = "/" + body.keyword.id;
    const edited = await patch(keywordPath, edit);
    expect(edited.statusCode).toBe(200);
    const otherEdit = await patch(
      "/" + otherKeyword.id,
      {
        ...edit,
        enabled: false,
        idempotencyKey: "disable-other",
      },
      admin.headers,
    );
    expect(otherEdit.statusCode).toBe(200);
    expect(otherEdit.json().keywordSetVersion).toBe(5);
    const stale = await patch(
      keywordPath,
      { ...edit, idempotencyKey: "stale" },
      admin.headers,
    );
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toMatchObject({
      code: "stale_change",
      current: edited.json().keyword,
    });
    const aliasPath = keywordPath + "/aliases/" + body.keyword.aliases[0].id;
    const aliasEdit = {
      language: "fr",
      phrase: "Ocean",
      expectedAliasVersion: 1,
      expectedKeywordSetVersion: 3,
      idempotencyKey: "edit-alias",
    };
    const owned = await patch(aliasPath, aliasEdit);
    expect(owned.statusCode).toBe(409);
    expect(owned.json().error).toMatchObject({
      code: "phrase_owned",
      current: { keywordId: otherKeyword.id, label: "Ocean" },
    });
    const aliasEdited = await patch(aliasPath, {
      ...aliasEdit,
      phrase: "Atmosphere",
    });
    expect(aliasEdited.statusCode).toBe(200);
    expect(aliasEdited.json().keywordSetVersion).toBe(6);
    const staleAlias = await patch(
      aliasPath,
      { ...aliasEdit, idempotencyKey: "stale-alias" },
      admin.headers,
    );
    expect(staleAlias.statusCode).toBe(409);
    expect(staleAlias.json().error).toMatchObject({
      code: "stale_change",
      current: aliasEdited.json().keyword,
    });
    expect(
      (await patch(aliasPath, aliasEdit, researcher.headers)).statusCode,
    ).toBe(403);
    const detailsPath = keywordPath + "/details";
    const details = {
      label: "New climate",
      description: null,
      expectedKeywordVersion: 2,
      aliases: aliasEdited
        .json()
        .keyword.aliases.map(
          ({
            id,
            version,
            language,
            phrase,
            enabled,
          }: {
            id: string;
            version: number;
            language: string;
            phrase: string;
            enabled: boolean;
          }) => ({
            id,
            expectedAliasVersion: version,
            language,
            phrase,
            enabled,
          }),
        ),
      idempotencyKey: "details",
    };
    for (const member of [researcher, editor, viewer, outsider]) {
      expect(
        (await patch(detailsPath, details, member.headers)).statusCode,
      ).toBe(403);
    }
    expect(
      (await patch(detailsPath, { ...details, enabled: true })).statusCode,
    ).toBe(400);
    const detailConflict = await patch(detailsPath, {
      ...details,
      aliases: [
        ...details.aliases,
        { language: "de", phrase: "Ocean", enabled: true },
      ],
    });
    expect(detailConflict.statusCode).toBe(409);
    expect(detailConflict.json().error.code).toBe("phrase_owned");
    const detailSaved = await patch(detailsPath, details, admin.headers);
    expect(detailSaved.statusCode).toBe(200);
    expect(detailSaved.json()).toMatchObject({
      keywordSetVersion: 7,
      keyword: {
        label: "New climate",
        version: 3,
        aliases: expect.arrayContaining([
          expect.objectContaining({
            language: "mul",
            phrase: "New climate",
            enabled: true,
          }),
        ]),
      },
    });
    expect((await patch(detailsPath, details, admin.headers)).json()).toEqual(
      detailSaved.json(),
    );
    const detailStale = await patch(detailsPath, {
      ...details,
      idempotencyKey: "stale-details",
    });
    expect(detailStale.statusCode).toBe(409);
    expect(detailStale.json().error.code).toBe("stale_change");
    const suggestion = await catalog.suggestProjectKeyword(
      researcher.actor,
      project.id,
      {
        keywordId: body.keyword.id,
        language: "de",
        phrase: "Ocean",
        idempotencyKey: "suggest-owned",
      },
    );
    if (suggestion.resolution === "already_approved")
      throw new Error("Expected pending suggestion");
    const review = await app.inject({
      method: "POST",
      url: `/api/projects/${project.id}/keyword-suggestions/${suggestion.suggestion.id}/review`,
      headers: owner.headers,
      payload: {
        action: "approve",
        expectedSuggestionVersion: 1,
        expectedKeywordSetVersion: 7,
        idempotencyKey: "review-owned",
      },
    });
    expect(review.statusCode).toBe(409);
    expect(review.json().error).toMatchObject({
      code: "phrase_owned",
      current: { keywordId: otherKeyword.id },
    });
    await database.query(
      `INSERT INTO project_keywords (id, project_id, label, normalized_label, created_by, updated_by)
       SELECT gen_random_uuid(), $1, 'Fixture ' || n, 'fixture ' || n, $2, $2
       FROM generate_series(1,198) n`,
      [project.id, owner.actor.userId],
    );
    const limit = await post({ label: "Keyword 201", idempotencyKey: "limit" });
    expect(limit.statusCode).toBe(409);
    expect(limit.json().error.code).toBe("keyword_limit");
  });

  it("routes strict project keyword catalog, suggestion, and review commands", async () => {
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:keyword-routes",
    };
    const projectId = randomUUID();
    const suggestionId = randomUUID();
    const catalogResponse = {
      projectId,
      keywordSetVersion: 1,
      counts: {
        updating: false,
        pendingSourceCount: 0,
        failedSourceCount: 0,
        notCurrentSourceCount: 0,
        countedSourceCount: 0,
      },
      phraseConflicts: [],
      keywords: [],
      suggestions: [],
    };
    const suggestion = {
      keywordId: randomUUID(),
      language: "es",
      phrase: "Cambio climático",
      idempotencyKey: "suggest-spanish-route",
    };
    const review = {
      action: "reject" as const,
      expectedSuggestionVersion: 1,
      expectedKeywordSetVersion: 1,
      reason: "Needs a more specific phrase",
      idempotencyKey: "reject-spanish-route",
    };
    const withdrawal = {
      expectedSuggestionVersion: 1,
      reason: "No longer needed",
      idempotencyKey: "withdraw-spanish-route",
    };
    const keywordId = randomUUID();
    const aliasId = randomUUID();
    const keywordUpdate = {
      description: "Updated description",
      expectedKeywordVersion: 1,
      expectedKeywordSetVersion: 1,
      idempotencyKey: "update-keyword-route",
    };
    const aliasUpdate = {
      language: "en-US",
      phrase: "Updated phrase",
      expectedAliasVersion: 1,
      expectedKeywordSetVersion: 2,
      idempotencyKey: "update-alias-route",
    };
    const listProjectKeywords = vi.fn(async () => catalogResponse);
    const suggestProjectKeyword = vi.fn(async () => ({
      resolution: "created" as const,
      suggestion: { id: suggestionId },
    }));
    const reviewProjectKeywordSuggestion = vi.fn(async () => ({
      projectId,
      keywordSetVersion: 1,
      suggestion: { id: suggestionId, state: "rejected" },
    }));
    const withdrawProjectKeywordSuggestion = vi.fn(async () => ({
      projectId,
      keywordSetVersion: 1,
      suggestion: { id: suggestionId, state: "withdrawn" },
    }));
    const updateProjectKeyword = vi.fn(async () => ({
      projectId,
      keywordSetVersion: 2,
      keyword: { id: keywordId },
    }));
    const updateProjectKeywordAlias = vi.fn(async () => ({
      projectId,
      keywordSetVersion: 3,
      keyword: { id: keywordId },
      alias: { id: aliasId },
    }));
    const app = createCloudApi({
      catalog: {
        listProjectKeywords,
        suggestProjectKeyword,
        reviewProjectKeywordSuggestion,
        withdrawProjectKeywordSuggestion,
        updateProjectKeyword,
        updateProjectKeywordAlias,
      } as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
    });
    apps.add(app);

    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/keywords`,
        })
      ).json(),
    ).toEqual(catalogResponse);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/keyword-suggestions`,
          payload: suggestion,
        })
      ).statusCode,
    ).toBe(200);
    expect(suggestProjectKeyword).toHaveBeenCalledWith(
      actor,
      projectId,
      suggestion,
    );
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/keyword-suggestions/${suggestionId}/review`,
          payload: review,
        })
      ).statusCode,
    ).toBe(200);
    expect(reviewProjectKeywordSuggestion).toHaveBeenCalledWith(
      actor,
      projectId,
      suggestionId,
      review,
    );
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/keyword-suggestions/${suggestionId}/withdraw`,
          payload: withdrawal,
        })
      ).statusCode,
    ).toBe(200);
    expect(withdrawProjectKeywordSuggestion).toHaveBeenCalledWith(
      actor,
      projectId,
      suggestionId,
      withdrawal,
    );
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/projects/${projectId}/keywords/${keywordId}`,
          payload: keywordUpdate,
        })
      ).statusCode,
    ).toBe(200);
    expect(updateProjectKeyword).toHaveBeenCalledWith(
      actor,
      projectId,
      keywordId,
      keywordUpdate,
    );
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/projects/${projectId}/keywords/${keywordId}/aliases/${aliasId}`,
          payload: aliasUpdate,
        })
      ).statusCode,
    ).toBe(200);
    expect(updateProjectKeywordAlias).toHaveBeenCalledWith(
      actor,
      projectId,
      keywordId,
      aliasId,
      aliasUpdate,
    );
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/keyword-suggestions`,
          payload: { ...suggestion, proposedLabel: "Not allowed with keyword" },
        })
      ).statusCode,
    ).toBe(400);
    expect(suggestProjectKeyword).toHaveBeenCalledTimes(1);
  });

  it("routes strict project bookmark reads and mutation commands", async () => {
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:bookmark-routes",
    };
    const projectId = randomUUID();
    const videoId = randomUUID();
    const bookmarkId = randomUUID();
    const listProjectBookmarks = vi.fn(async () => ({
      projectId,
      items: [],
    }));
    const createProjectBookmark = vi.fn(async () => ({
      bookmark: { id: bookmarkId },
    }));
    const updateProjectBookmark = vi.fn(async () => ({
      bookmark: { id: bookmarkId, version: 2 },
    }));
    const archiveProjectBookmark = vi.fn(async () => ({
      bookmark: { id: bookmarkId, state: "archived" },
    }));
    const restoreProjectBookmark = vi.fn(async () => ({
      bookmark: { id: bookmarkId, state: "active" },
    }));
    const app = createCloudApi({
      catalog: {
        listProjectBookmarks,
        createProjectBookmark,
        updateProjectBookmark,
        archiveProjectBookmark,
        restoreProjectBookmark,
      } as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
    });
    apps.add(app);

    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/bookmarks?scope=video&videoId=${videoId}&state=all&limit=25&search=%EF%BC%A3%EF%BD%8C%EF%BD%89%EF%BD%8D%EF%BD%81%EF%BD%94%EF%BD%85`,
        })
      ).statusCode,
    ).toBe(200);
    const createRequest = {
      videoId,
      sourceTimeMs: 0,
      idempotencyKey: "route-create-bookmark",
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/bookmarks`,
          payload: createRequest,
        })
      ).statusCode,
    ).toBe(200);
    const updateRequest = {
      title: "Opening claim",
      note: "Searchable evidence",
      expectedVersion: 1,
      idempotencyKey: "route-update-bookmark",
    };
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/projects/${projectId}/bookmarks/${bookmarkId}`,
          payload: updateRequest,
        })
      ).statusCode,
    ).toBe(200);
    for (const action of ["archive", "restore"] as const) {
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/projects/${projectId}/bookmarks/${bookmarkId}/${action}`,
            payload: {
              expectedVersion: action === "archive" ? 2 : 3,
              idempotencyKey: `route-${action}-bookmark`,
            },
          })
        ).statusCode,
      ).toBe(200);
    }
    expect(listProjectBookmarks).toHaveBeenCalledWith(
      actor,
      projectId,
      expect.objectContaining({
        scope: "video",
        videoId,
        state: "all",
        limit: 25,
      }),
    );
    expect(createProjectBookmark).toHaveBeenCalledWith(
      actor,
      projectId,
      createRequest,
    );
    expect(updateProjectBookmark).toHaveBeenCalledWith(
      actor,
      projectId,
      bookmarkId,
      updateRequest,
    );
    expect(archiveProjectBookmark).toHaveBeenCalledTimes(1);
    expect(restoreProjectBookmark).toHaveBeenCalledTimes(1);
  });

  it("routes strict project keyword scan lifecycle and artifact commands", async () => {
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:keyword-scan-routes",
    };
    const projectId = randomUUID();
    const videoId = randomUUID();
    const scanId = randomUUID();
    const summary = { projectId, projectVideoId: videoId, status: "queued" };
    const methods = {
      getProjectKeywordScanSummary: vi.fn(async () => summary),
      scheduleProjectKeywordScan: vi.fn(async () => summary),
      claimProjectKeywordScan: vi.fn(async () => ({ scanId })),
      getProjectKeywordScanInput: vi.fn(async () => ({ scanId })),
      heartbeatProjectKeywordScan: vi.fn(async () => ({ scanId })),
      createProjectKeywordScanArtifactUpload: vi.fn(async () => ({ scanId })),
      finalizeProjectKeywordScan: vi.fn(async () => ({
        ...summary,
        status: "current",
      })),
      failProjectKeywordScan: vi.fn(async () => ({
        ...summary,
        status: "failed",
      })),
      getProjectKeywordScanArtifactDownload: vi.fn(async () => ({ scanId })),
    };
    const app = createCloudApi({
      catalog: methods as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
    });
    apps.add(app);

    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/worklist/${videoId}/keyword-scan`,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/worklist/${videoId}/keyword-scan`,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/keyword-scans/claim`,
          payload: { leaseSeconds: 60 },
        })
      ).statusCode,
    ).toBe(200);
    expect(methods.claimProjectKeywordScan).toHaveBeenCalledWith(
      actor,
      projectId,
      {
        leaseSeconds: 60,
      },
    );
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/keyword-scans/claim",
          payload: { leaseSeconds: 60 },
        })
      ).statusCode,
    ).toBe(200);
    expect(methods.claimProjectKeywordScan).toHaveBeenCalledWith(
      actor,
      undefined,
      { leaseSeconds: 60 },
    );
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/keyword-scans/${scanId}/input`,
          payload: { attempt: 1 },
        })
      ).statusCode,
    ).toBe(200);
    expect(methods.getProjectKeywordScanInput).toHaveBeenCalledWith(
      actor,
      projectId,
      scanId,
      { attempt: 1 },
    );
    for (const [suffix, payload] of [
      ["heartbeat", { attempt: 1, leaseSeconds: 60 }],
      ["artifact-upload", { attempt: 1 }],
      [
        "finalize",
        {
          attempt: 1,
          artifact: {
            objectKey: `keyword-scans/${projectId}/${videoId}/${scanId}/matches.json`,
            objectVersionId: "version-1",
            sha256: "a".repeat(64),
            sizeBytes: 100,
            schemaVersion: 1,
          },
          occurrenceCount: 0,
          matchedKeywordCount: 0,
          keywordCounts: [],
        },
      ],
      [
        "fail",
        {
          attempt: 1,
          error: { code: "scan_failed", message: "Fixture failure" },
        },
      ],
    ] as const) {
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/projects/${projectId}/keyword-scans/${scanId}/${suffix}`,
            payload,
          })
        ).statusCode,
      ).toBe(200);
    }
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/keyword-scans/${scanId}/artifact-download`,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/keyword-scans/claim`,
          payload: { leaseSeconds: 1 },
        })
      ).statusCode,
    ).toBe(400);
    expect(methods.claimProjectKeywordScan).toHaveBeenCalledTimes(2);
  });

  it("routes strict project local-processing status and policy commands", async () => {
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:local-processing-route",
    };
    const projectId = randomUUID();
    const status = {
      projectId,
      policy: { state: "automatic" as const, version: 1 },
      workload: {
        queuedJobs: 1,
        activeJobs: 0,
        queuedKnownDurationMs: 60_000,
        activeKnownDurationMs: 0,
        queuedUnknownDurationCount: 0,
        activeUnknownDurationCount: 0,
        unprocessedActiveVideoCount: 1,
      },
    };
    const command = {
      state: "paused" as const,
      expectedVersion: 1,
      idempotencyKey: "pause-local-route-v1",
    };
    const updated = {
      ...status,
      policy: { state: "paused" as const, version: 2 },
      enqueuedCount: 0,
      remainingUnprocessedCount: 1,
    };
    const getProjectLocalProcessingStatus = vi.fn(async () => status);
    const updateProjectLocalProcessing = vi.fn(async () => updated);
    const app = createCloudApi({
      catalog: {
        getProjectLocalProcessingStatus,
        updateProjectLocalProcessing,
      } as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
    });
    apps.add(app);

    const read = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/local-processing`,
    });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual(status);
    expect(getProjectLocalProcessingStatus).toHaveBeenCalledWith(
      actor,
      projectId,
    );
    const changed = await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}/local-processing`,
      payload: command,
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toEqual(updated);
    expect(updateProjectLocalProcessing).toHaveBeenCalledWith(
      actor,
      projectId,
      command,
    );
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/projects/${projectId}/local-processing`,
          payload: { ...command, state: "overnight" },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: "/api/projects/not-a-uuid/local-processing",
          payload: command,
        })
      ).statusCode,
    ).toBe(400);
    expect(updateProjectLocalProcessing).toHaveBeenCalledTimes(1);
  });

  it("routes strict hosted transcription approval commands", async () => {
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:hosted-approval-route",
    };
    const projectId = randomUUID();
    const batchId = randomUUID();
    const now = "2026-08-24T12:00:00.000Z";
    const command = {
      action: "approve" as const,
      idempotencyKey: "hosted-route-v1",
      expectedVersion: 1,
    };
    const response = {
      projectId,
      batchId,
      approval: {
        state: "approved" as const,
        version: 2,
        decidedBy: {
          userId: actor.userId,
          handle: "hosted_route_admin",
          displayName: "Hosted Route Admin",
        },
        decidedAt: now,
      },
    };
    const updateHostedTranscriptionApproval = vi.fn(async () => response);
    const app = createCloudApi({
      catalog: {
        updateHostedTranscriptionApproval,
      } as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
    });
    apps.add(app);

    const approved = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/transcription-batches/${batchId}/hosted-approval`,
      payload: command,
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toEqual(response);
    expect(updateHostedTranscriptionApproval).toHaveBeenCalledWith(
      actor,
      projectId,
      batchId,
      command,
    );
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/transcription-batches/${batchId}/hosted-approval`,
          payload: { ...command, unexpected: true },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/transcription-batches/not-a-uuid/hosted-approval`,
          payload: command,
        })
      ).statusCode,
    ).toBe(400);
    expect(updateHostedTranscriptionApproval).toHaveBeenCalledTimes(1);
  });

  it("routes bounded canonical worklist reads and optimistic own-flag changes", async () => {
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:worklist-routes",
    };
    const projectId = randomUUID();
    const videoId = randomUUID();
    const now = "2026-08-24T12:00:00.000Z";
    const page = { items: [], total: 0 };
    const priorityResponse = {
      projectId,
      priority: "high" as const,
      items: [
        {
          projectId,
          videoId,
          priority: "high" as const,
          completionPolicy: "researcher_or_administrator" as const,
          projectVideoVersion: 2,
          updatedAt: now,
        },
      ],
    };
    const flagResponse = {
      projectId,
      videoId,
      flag: {
        active: false,
        version: 2,
        createdAt: now,
        updatedAt: now,
        deactivatedAt: now,
      },
    };
    const listProjectVideoWorklist = vi.fn(async () => page);
    const updateOwnProjectVideoFlag = vi.fn(async () => flagResponse);
    const bulkUpdateProjectVideoPriority = vi.fn(async () => priorityResponse);
    const app = createCloudApi({
      catalog: {
        listProjectVideoWorklist,
        updateOwnProjectVideoFlag,
        bulkUpdateProjectVideoPriority,
      } as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
    });
    apps.add(app);

    const listed = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/worklist?limit=10&view=queue`,
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual(page);
    expect(listProjectVideoWorklist).toHaveBeenCalledWith(actor, projectId, {
      limit: 10,
      view: "queue",
    });
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/worklist?limit=51`,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/worklist?unexpected=true`,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/worklist?view=archived`,
        })
      ).statusCode,
    ).toBe(400);

    const updated = await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}/worklist/${videoId}/flag`,
      payload: { active: false, expectedVersion: 1 },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toEqual(flagResponse);
    expect(updateOwnProjectVideoFlag).toHaveBeenCalledWith(
      actor,
      projectId,
      videoId,
      { active: false, expectedVersion: 1 },
    );
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/projects/${projectId}/worklist/${videoId}/flag`,
          payload: { active: true, expectedVersion: 2, unexpected: true },
        })
      ).statusCode,
    ).toBe(400);

    const priorityCommand = {
      priority: "high",
      items: [{ videoId, expectedProjectVideoVersion: 1 }],
      idempotencyKey: "bulk-priority-v1",
    };
    const prioritized = await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}/worklist/priority`,
      payload: priorityCommand,
    });
    expect(prioritized.statusCode).toBe(200);
    expect(prioritized.json()).toEqual(priorityResponse);
    expect(bulkUpdateProjectVideoPriority).toHaveBeenCalledWith(
      actor,
      projectId,
      priorityCommand,
    );
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/projects/${projectId}/worklist/priority`,
          payload: { ...priorityCommand, unexpected: true },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/projects/${projectId}/worklist/priority`,
          payload: {
            ...priorityCommand,
            items: [priorityCommand.items[0], priorityCommand.items[0]],
          },
        })
      ).statusCode,
    ).toBe(400);
    expect(bulkUpdateProjectVideoPriority).toHaveBeenCalledTimes(1);
  });

  it("routes strict bulk triage and per-user activity commands", async () => {
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:triage-activity-routes",
    };
    const projectId = randomUUID();
    const videoId = randomUUID();
    const eventId = randomUUID();
    const now = "2026-08-24T12:00:00.000Z";
    const triageCommand = {
      action: "dismiss" as const,
      idempotencyKey: "dismiss-route-v1",
      items: [{ videoId, expectedProjectVideoVersion: 3 }],
      reason: "Not relevant to this cut.",
    };
    const actorSummary = {
      userId: actor.userId,
      handle: "triage_admin",
      displayName: "Triage Admin",
    };
    const triageResponse = {
      projectId,
      items: [
        {
          videoId,
          projectVideoVersion: 4,
          triage: {
            state: "dismissed" as const,
            version: 2,
            dismissedAt: now,
            dismissedBy: actorSummary,
            reason: triageCommand.reason,
          },
        },
      ],
      cancellation: {
        queuedJobsCanceled: 1,
        activeJobsRequested: 0,
        requestsRevoked: 0,
      },
    };
    const receipt = {
      eventId,
      projectId,
      videoId,
      videoTitle: "Activity fixture",
      eventType: "video_dismissed" as const,
      actor: actorSummary,
      reason: triageCommand.reason,
      state: "unread" as const,
      version: 1,
      createdAt: now,
    };
    const activityPage = { items: [receipt], unreadCount: 1 };
    const seenResponse = {
      projectId,
      items: [{ ...receipt, state: "seen" as const, version: 2, seenAt: now }],
    };
    const updateProjectVideoTriage = vi.fn(async () => triageResponse);
    const listProjectVideoActivity = vi.fn(async () => activityPage);
    const markProjectVideoActivitySeen = vi.fn(async () => seenResponse);
    const app = createCloudApi({
      catalog: {
        updateProjectVideoTriage,
        listProjectVideoActivity,
        markProjectVideoActivitySeen,
      } as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
    });
    apps.add(app);

    const dismissed = await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}/worklist/triage`,
      payload: triageCommand,
    });
    expect(dismissed.statusCode).toBe(200);
    expect(dismissed.json()).toEqual(triageResponse);
    expect(updateProjectVideoTriage).toHaveBeenCalledWith(
      actor,
      projectId,
      triageCommand,
    );

    const activity = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/activity?state=unread&limit=10&cursor=next`,
    });
    expect(activity.statusCode).toBe(200);
    expect(activity.json()).toEqual(activityPage);
    expect(listProjectVideoActivity).toHaveBeenCalledWith(actor, projectId, {
      state: "unread",
      limit: 10,
      cursor: "next",
    });

    const seenCommand = { items: [{ eventId, expectedVersion: 1 }] };
    const seen = await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}/activity/seen`,
      payload: seenCommand,
    });
    expect(seen.statusCode).toBe(200);
    expect(seen.json()).toEqual(seenResponse);
    expect(markProjectVideoActivitySeen).toHaveBeenCalledWith(
      actor,
      projectId,
      seenCommand,
    );

    for (const request of [
      {
        method: "PATCH" as const,
        url: `/api/projects/${projectId}/worklist/triage`,
        payload: { ...triageCommand, unexpected: true },
      },
      {
        method: "GET" as const,
        url: `/api/projects/${projectId}/activity?state=pending`,
      },
      {
        method: "PATCH" as const,
        url: `/api/projects/${projectId}/activity/seen`,
        payload: { ...seenCommand, unexpected: true },
      },
    ]) {
      expect((await app.inject(request)).statusCode).toBe(400);
    }
  });

  it("returns the worker cancellation heartbeat outcome without renewing a lease", async () => {
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:canceled-heartbeat-route",
    };
    const jobId = randomUUID();
    const requestedAt = "2026-08-24T12:00:00.000Z";
    const progress = { percent: 25, reachedMs: 60_000, elapsedMs: 65_000 };
    const heartbeatTranscriptionJob = vi.fn(async () => ({
      status: "cancellation_requested" as const,
      requestedAt,
    }));
    const app = createCloudApi({
      catalog: {
        heartbeatTranscriptionJob,
      } as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
    });
    apps.add(app);

    const response = await app.inject({
      method: "POST",
      url: `/api/transcription-jobs/${jobId}/heartbeat`,
      payload: {
        attempt: 2,
        leaseSeconds: 120,
        stage: "transcribing",
        progress,
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: "cancellation_requested",
      requestedAt,
    });
    expect(heartbeatTranscriptionJob).toHaveBeenCalledWith(
      actor,
      jobId,
      2,
      120,
      "transcribing",
      progress,
    );
  });

  it("routes strict claim, governance, and review-cycle commands", async () => {
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:review-coordination-routes",
    };
    const projectId = randomUUID();
    const videoId = randomUUID();
    const cycleId = randomUUID();
    const now = "2026-08-24T12:00:00.000Z";
    const claimResponse = {
      projectId,
      videoId,
      claim: {
        claimant: {
          userId: actor.userId,
          handle: "review_coordinator",
          displayName: "Review Coordinator",
        },
        isCurrentUser: true,
        active: true,
        generation: 1,
        version: 1,
        claimedAt: now,
        heartbeatAt: now,
        expiresAt: "2026-08-24T12:05:00.000Z",
      },
    };
    const governanceResponse = {
      projectId,
      videoId,
      priority: "high",
      completionPolicy: "administrator_only",
      projectVideoVersion: 2,
      updatedAt: now,
    };
    const reviewResponse = {
      projectId,
      videoId,
      review: {
        id: cycleId,
        cycleNumber: 1,
        status: "completed",
        version: 2,
        openedAt: now,
        completionPolicy: "administrator_only",
        completedAt: now,
        completedBy: {
          userId: actor.userId,
          handle: "review_coordinator",
          displayName: "Review Coordinator",
        },
        completionBasis: "without_ready_transcript_acknowledged",
      },
    };
    const updateProjectVideoClaim = vi.fn(async () => claimResponse);
    const updateProjectVideoGovernance = vi.fn(async () => governanceResponse);
    const updateProjectVideoReview = vi.fn(async () => reviewResponse);
    const app = createCloudApi({
      catalog: {
        updateProjectVideoClaim,
        updateProjectVideoGovernance,
        updateProjectVideoReview,
      } as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
    });
    apps.add(app);

    const claim = {
      action: "claim",
      idempotencyKey: "route-claim",
      expectedClaimVersion: 0,
      leaseSeconds: 300,
      takeoverConfirmed: false,
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/worklist/${videoId}/claim`,
          payload: claim,
        })
      ).json(),
    ).toEqual(claimResponse);
    expect(updateProjectVideoClaim).toHaveBeenCalledWith(
      actor,
      projectId,
      videoId,
      claim,
    );

    const governance = {
      idempotencyKey: "route-governance",
      expectedProjectVideoVersion: 1,
      priority: "high",
      completionPolicy: "administrator_only",
    };
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/projects/${projectId}/worklist/${videoId}/governance`,
          payload: governance,
        })
      ).json(),
    ).toEqual(governanceResponse);
    expect(updateProjectVideoGovernance).toHaveBeenCalledWith(
      actor,
      projectId,
      videoId,
      governance,
    );

    const review = {
      action: "complete",
      idempotencyKey: "route-review",
      expectedCycleId: cycleId,
      expectedCycleVersion: 1,
      acknowledgeTranscriptUnavailable: true,
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/worklist/${videoId}/review`,
          payload: review,
        })
      ).json(),
    ).toEqual(reviewResponse);
    expect(updateProjectVideoReview).toHaveBeenCalledWith(
      actor,
      projectId,
      videoId,
      review,
    );

    for (const [path, payload] of [
      ["claim", { ...claim, unexpected: true }],
      ["governance", { ...governance, unexpected: true }],
      ["review", { ...review, unexpected: true }],
    ] as const) {
      expect(
        (
          await app.inject({
            method: path === "governance" ? "PATCH" : "POST",
            url: `/api/projects/${projectId}/worklist/${videoId}/${path}`,
            payload,
          })
        ).statusCode,
      ).toBe(400);
    }
  });

  it("routes strict timed transcript import commands through the project-video boundary", async () => {
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:manual-importer",
    };
    const projectId = randomUUID();
    const videoId = randomUUID();
    const importId = randomUUID();
    const batchItemId = randomUUID();
    const decisionId = randomUUID();
    const candidateId = randomUUID();
    const transcriptVersionId = randomUUID();
    const originalKey = "private-original";
    const englishKey = "private-english";
    const grant = {
      importId,
      projectId,
      catalogVideoId: videoId,
      batchItemId,
      sourceLanguage: "dz",
      languageDecisionId: decisionId,
      languageDecisionVersion: 1,
      expiresAt: "2026-08-24T00:15:00.000Z",
      targets: [
        {
          role: "original" as const,
          format: "srt" as const,
          objectKey: originalKey,
          uploadUrl: "memory://original",
        },
        {
          role: "english" as const,
          format: "vtt" as const,
          objectKey: englishKey,
          uploadUrl: "memory://english",
        },
      ],
    };
    const status = {
      importId,
      projectId,
      catalogVideoId: videoId,
      batchItemId,
      state: "staged" as const,
      version: 1,
      sourceLanguage: "dz",
      targetLanguage: "en" as const,
      languageDecisionId: decisionId,
      languageDecisionVersion: 1,
      createdAt: "2026-08-24T00:00:00.000Z",
      expiresAt: "2026-08-24T00:15:00.000Z",
    };
    const createManualTimedTranscriptImport = vi.fn(async () => grant);
    const finalizeManualTimedTranscriptImport = vi.fn(async () => status);
    const getManualTimedTranscriptImportForBatchItem = vi.fn(
      async () => status,
    );
    const reviewManualTimedTranscriptCandidate = vi.fn(async () => ({
      candidateId,
    }));
    const activateManualTimedTranscriptCandidate = vi.fn(async () => ({
      candidateId,
      state: "activated",
    }));
    const app = createCloudApi({
      catalog: {
        createManualTimedTranscriptImport,
        finalizeManualTimedTranscriptImport,
        getManualTimedTranscriptImportForBatchItem,
        reviewManualTimedTranscriptCandidate,
        activateManualTimedTranscriptCandidate,
      } as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
    });
    apps.add(app);
    const create = {
      idempotencyKey: "manual-import-v1",
      languageDecisionId: decisionId,
      expectedDecisionVersion: 1,
      batchItemId,
      expectedBatchItemVersion: 1,
      original: { format: "srt", byteSize: 12, sha256: "a".repeat(64) },
      english: { format: "vtt", byteSize: 18, sha256: "b".repeat(64) },
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/videos/${videoId}/timed-transcript-imports`,
          payload: create,
        })
      ).statusCode,
    ).toBe(201);
    expect(createManualTimedTranscriptImport).toHaveBeenCalledWith(
      actor,
      projectId,
      videoId,
      create,
    );
    const finalize = {
      idempotencyKey: "manual-finalize-v1",
      original: { objectVersionId: "v1", byteSize: 12, sha256: "a".repeat(64) },
      english: { objectVersionId: "v2", byteSize: 18, sha256: "b".repeat(64) },
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/videos/${videoId}/timed-transcript-imports/${importId}/finalize`,
          payload: finalize,
        })
      ).statusCode,
    ).toBe(200);
    expect(finalizeManualTimedTranscriptImport).toHaveBeenCalledWith(
      actor,
      projectId,
      videoId,
      importId,
      finalize,
    );
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/videos/${videoId}/timed-transcript-imports?batchItemId=${batchItemId}`,
        })
      ).statusCode,
    ).toBe(200);
    expect(getManualTimedTranscriptImportForBatchItem).toHaveBeenCalledWith(
      actor,
      projectId,
      videoId,
      batchItemId,
    );
    const reviewUrl = `/api/projects/${projectId}/videos/${videoId}/timed-transcript-candidates/${candidateId}/review`;
    expect(
      (
        await app.inject({
          method: "GET",
          url: `${reviewUrl}?offset=25&limit=50`,
        })
      ).statusCode,
    ).toBe(200);
    expect(reviewManualTimedTranscriptCandidate).toHaveBeenCalledWith(
      actor,
      projectId,
      videoId,
      candidateId,
      { offset: 25, limit: 50 },
    );
    expect(
      (await app.inject({ method: "GET", url: `${reviewUrl}?limit=101` }))
        .statusCode,
    ).toBe(400);
    const activation = {
      idempotencyKey: "activate-manual-v1",
      importId,
      candidateId,
      transcriptVersionId,
      expectedProjectVideoVersion: 3,
      languageDecisionId: decisionId,
      expectedLanguageDecisionVersion: 1,
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/videos/${videoId}/timed-transcript-candidates/${candidateId}/activate`,
          payload: activation,
        })
      ).statusCode,
    ).toBe(200);
    expect(activateManualTimedTranscriptCandidate).toHaveBeenCalledWith(
      actor,
      projectId,
      videoId,
      activation,
    );
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/videos/${videoId}/timed-transcript-candidates/${randomUUID()}/activate`,
          payload: activation,
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/videos/${videoId}/timed-transcript-imports`,
          payload: {
            ...create,
            original: { ...create.original, localPath: "/private" },
          },
        })
      ).statusCode,
    ).toBe(400);
  });

  it("routes bounded project-video language commands without accepting raw evidence", async () => {
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:language-owner",
    };
    const projectId = randomUUID();
    const videoId = randomUUID();
    const jobId = randomUUID();
    const decisionId = randomUUID();
    const evidenceId = randomUUID();
    const gate = {
      state: "ready" as const,
      status: "confirmed" as const,
      decision: {
        id: decisionId,
        projectId,
        videoId,
        decisionVersion: 1,
        status: "confirmed" as const,
        basis: "user_confirmation" as const,
        resolvedLanguage: "dz",
        actorId: actor.userId,
        createdAt: "2024-01-01T00:00:00.000Z",
      },
      remediationReason: "none" as const,
    };
    const getProjectVideoLanguageGate = vi.fn(async () => gate);
    const confirmProjectVideoLanguageDecision = vi.fn(async () => ({
      decision: gate.decision,
      gate,
    }));
    const observeWorkerLanguageEvidence = vi.fn(async () => ({
      evidence: {
        id: evidenceId,
        projectId,
        videoId,
        source: "caption" as const,
        provider: "youtube",
        reportedLanguage: "ko",
        captionKind: "automatic" as const,
        jobId,
        attempt: 1,
        createdAt: "2024-01-01T00:00:00.000Z",
      },
      gate,
    }));
    const app = createCloudApi({
      catalog: {
        getProjectVideoLanguageGate,
        confirmProjectVideoLanguageDecision,
        observeWorkerLanguageEvidence,
      } as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
    });
    apps.add(app);

    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/videos/${videoId}/language-gate`,
        })
      ).statusCode,
    ).toBe(200);
    const command = {
      idempotencyKey: "confirm-dz-v1",
      expectedDecisionVersion: 0,
      resolvedLanguage: "dz",
      basis: "user_confirmation",
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/videos/${videoId}/language-decisions`,
          payload: command,
        })
      ).statusCode,
    ).toBe(200);
    expect(confirmProjectVideoLanguageDecision).toHaveBeenCalledWith(
      actor,
      projectId,
      videoId,
      command,
    );

    const observation = {
      attempt: 1,
      evidence: {
        id: evidenceId,
        projectId,
        videoId,
        source: "caption",
        provider: "youtube",
        reportedLanguage: "ko",
        captionKind: "automatic",
        jobId,
        attempt: 1,
        createdAt: "2024-01-01T00:00:00.000Z",
      },
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/transcription-jobs/${jobId}/language-evidence`,
          payload: observation,
        })
      ).statusCode,
    ).toBe(200);
    expect(observeWorkerLanguageEvidence).toHaveBeenCalledWith(
      actor,
      jobId,
      observation,
    );
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/transcription-jobs/${jobId}/language-evidence`,
          payload: {
            ...observation,
            evidence: { ...observation.evidence, rawTrackUrl: "private://x" },
          },
        })
      ).statusCode,
    ).toBe(400);
  });

  it("reports a contract-valid health response", async () => {
    const app = createCloudApi();
    apps.add(app);
    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(200);
    expect(HealthResponseSchema.parse(response.json()).service).toBe(
      "cloud-api",
    );
  });

  it("logs 500s with the route and error location without logging private input", async () => {
    const app = createCloudApi();
    apps.add(app);
    app.post("/test-errors/:id", async () => {
      throw Object.assign(new TypeError("private-transcript-text"), {
        code: "EIO",
        detail: "private-error-detail",
      });
    });
    app.get("/test-explicit-error", async (_request, reply) => {
      return reply.code(500).send({ detail: "private-response-text" });
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await app.inject({
        method: "POST",
        url: "/test-errors/private-path?token=private-query",
        headers: {
          authorization: "Bearer private-token",
          cookie: "session=private-cookie",
        },
        payload: { text: "private-body" },
      });
      expect(response.statusCode).toBe(500);
      expect(response.json().error.message).toBe("Internal server error.");
      expect((await app.inject("/test-explicit-error")).statusCode).toBe(500);
      expect((await app.inject("/missing")).statusCode).toBe(404);
      expect(log).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
        method: "POST",
        route: "/test-errors/:id",
        statusCode: 500,
        error: {
          type: "TypeError",
          code: "EIO",
          stack: expect.stringContaining("app.test.ts"),
        },
      });
      expect(JSON.parse(String(log.mock.calls[1]?.[0]))).toMatchObject({
        method: "GET",
        route: "/test-explicit-error",
        statusCode: 500,
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain("private-");
    } finally {
      log.mockRestore();
    }
  });

  it.each(["23505", "42P01"])(
    "retains PostgreSQL SQLSTATE %s without logging the error message",
    async (code) => {
      const app = createCloudApi();
      apps.add(app);
      app.get("/test-database-error", async () => {
        throw Object.assign(new Error("private-database-message"), { code });
      });
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const response = await app.inject("/test-database-error");
        expect(response.statusCode).toBe(500);
        expect(response.json().error.code).toBe(code);
        expect(log).toHaveBeenCalledTimes(1);
        expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
          route: "/test-database-error",
          error: { code },
        });
        expect(JSON.stringify(log.mock.calls)).not.toContain("private-");
      } finally {
        log.mockRestore();
      }
    },
  );

  it("logs a streamed 500 once even when the client disconnects mid-body", async () => {
    const app = createCloudApi();
    apps.add(app);
    const stream = new PassThrough();
    const closed = new Promise<void>((resolve) => {
      app.get("/test-stream-error/:id", async (_request, reply) => {
        reply.raw.once("close", resolve);
        stream.write("private-stream-body");
        return reply.code(500).type("text/plain").send(stream);
      });
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      const received = await new Promise((resolve, reject) => {
        const client = get(
          `${address}/test-stream-error/private-path`,
          (response) => {
            response.once("error", reject);
            response.once("data", (chunk: Buffer) => {
              resolve({
                status: response.statusCode,
                body: chunk.toString(),
                logsAtFirstChunk: log.mock.calls.length,
              });
              response.destroy();
            });
          },
        );
        client.once("error", reject);
      });
      await closed;
      expect(received).toEqual({
        status: 500,
        body: "private-stream-body",
        logsAtFirstChunk: 1,
      });
      expect(log).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
        method: "GET",
        route: "/test-stream-error/:id",
        statusCode: 500,
        error: { code: "internal_error" },
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain("private-");
    } finally {
      stream.destroy();
      log.mockRestore();
    }
  });

  it("validates a runtime caller without exposing session identity", async () => {
    const authenticate = vi.fn(async () => ({
      userId: randomUUID(),
      externalSubject: "fixture:runtime",
    }));
    const app = createCloudApi({
      catalog: {} as SharedProjectCatalog,
      authenticate,
    });
    apps.add(app);
    const response = await app.inject({
      method: "GET",
      url: "/api/session",
      headers: { authorization: "Bearer validated" },
    });
    expect(response.statusCode).toBe(204);
    expect(response.body).toBe("");
    expect(authenticate).toHaveBeenCalledTimes(1);
  });

  it("routes strict Clip Library re-export commands to the exact artifact version", async () => {
    const projectId = randomUUID();
    const clipId = randomUUID();
    const artifactVersionId = randomUUID();
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:artifact-researcher",
    };
    const reexportArtifactVersion = vi.fn(async () => ({ id: randomUUID() }));
    const resolveArtifactVersionCompatibility = vi.fn(async () => ({
      state: "incompatible" as const,
      artifactVersionId,
    }));
    const app = createCloudApi({
      catalog: {
        reexportArtifactVersion,
        resolveArtifactVersionCompatibility,
      } as unknown as SharedProjectCatalog,
      authenticate: async () => actor,
    });
    apps.add(app);
    const command = {
      idempotencyKey: "reexport-v1",
      sourceLanguageClass: "confirmed_english",
      settingsSelection: { base: "application_default", overrides: {} },
      expectedResolutionFingerprint: "a".repeat(64),
      sourceRights: sourceRightsForVideo("M7lc1UVf-VE"),
    };
    const response = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips/${clipId}/artifact-versions/${artifactVersionId}/reexport`,
      payload: command,
    });
    expect(response.statusCode).toBe(201);
    expect(reexportArtifactVersion).toHaveBeenCalledWith(
      actor,
      projectId,
      clipId,
      artifactVersionId,
      { ...command, requestOrigin: "clip_library" },
    );
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/clips/${clipId}/artifact-versions/${artifactVersionId}/reexport`,
          payload: { ...command, requestOrigin: "authoring_build" },
        })
      ).statusCode,
    ).toBe(201);
    expect(reexportArtifactVersion).toHaveBeenLastCalledWith(
      actor,
      projectId,
      clipId,
      artifactVersionId,
      { ...command, requestOrigin: "authoring_build" },
    );

    const requirements = {
      clipId,
      selection: {
        trackId: randomUUID(),
        transcriptVersion: 1,
        firstSegmentId: randomUUID(),
        lastSegmentId: randomUUID(),
        transcriptStartMs: 1_000,
        transcriptEndMs: 2_000,
        exportStartMs: 1_000,
        exportEndMs: 2_000,
        timingPrecision: "word",
      },
      resolvedBounds: { startMs: 1_000, endMs: 2_000 },
      sourceLanguageClass: "confirmed_english",
      subtitlePolicy: { requiredSidecars: ["english"] },
      requiredArtifactRoles: [
        "video_mp4",
        "clip_metadata_json",
        "thumbnail_jpg",
        "manifest_json",
      ],
      acceptedManifestSchemas: [2],
      settings: {
        mode: "exact_fingerprint",
        resolutionFingerprint: "a".repeat(64),
      },
    };
    const compatibility = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips/${clipId}/artifact-versions/${artifactVersionId}/compatibility`,
      payload: { requirements },
    });
    expect(compatibility.statusCode).toBe(200);
    expect(compatibility.json()).toEqual({
      state: "incompatible",
      artifactVersionId,
    });
    expect(resolveArtifactVersionCompatibility).toHaveBeenCalledWith(
      actor,
      projectId,
      clipId,
      artifactVersionId,
      requirements,
    );
  });

  it("authenticates a user and exposes only their project catalog", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
    });
    apps.add(app);
    const userId = randomUUID();
    const authorization = `Bearer ${userId}|fixture:api-user`;

    expect(
      (await app.inject({ method: "GET", url: "/api/projects" })).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/session/register",
          headers: { authorization },
          payload: { displayName: "API User" },
        })
      ).statusCode,
    ).toBe(200);
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization },
      payload: { name: "Shared research" },
    });
    expect(created.statusCode).toBe(201);
    const listed = await app.inject({
      method: "GET",
      url: "/api/projects",
      headers: { authorization },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toMatchObject([{ name: "Shared research" }]);
  });

  it("enforces strict handle, project-authority, summary, and member routes", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
    });
    apps.add(app);
    const identities = Object.fromEntries(
      ["owner", "administrator", "researcher", "second-administrator"].map(
        (name) => {
          const id = randomUUID();
          return [
            name,
            {
              id,
              authorization: `Bearer ${id}|fixture:authority-api:${name}`,
            },
          ];
        },
      ),
    ) as Record<string, { id: string; authorization: string }>;
    const owner = identities.owner!;

    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/session/register",
          headers: { authorization: owner.authorization },
          payload: { displayName: "Owner", handle: "@Authority_Owner" },
        })
      ).json(),
    ).toMatchObject({ handle: "authority_owner", displayName: "Owner" });
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/session/register",
          headers: {
            authorization: identities.administrator!.authorization,
          },
          payload: {
            displayName: "Collision",
            handle: "AUTHORITY_OWNER",
          },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/session/register",
          headers: { authorization: identities.researcher!.authorization },
          payload: { displayName: "Invalid", handle: "not-valid-handle" },
        })
      ).statusCode,
    ).toBe(400);
    for (const [name, identity] of Object.entries(identities).filter(
      ([name]) => name !== "owner",
    )) {
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/session/register",
            headers: { authorization: identity.authorization },
            payload: {
              displayName: name,
              handle: `api_${name.replaceAll("-", "_")}`,
            },
          })
        ).statusCode,
      ).toBe(200);
    }

    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/projects",
          headers: { authorization: owner.authorization },
          payload: {
            name: "Invalid personal",
            kind: "personal",
            visibility: "open_to_join",
          },
        })
      ).statusCode,
    ).toBe(400);
    const personalResponse = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: owner.authorization },
      payload: { name: "Personal authority", kind: "personal" },
    });
    expect(personalResponse.statusCode).toBe(201);
    expect(personalResponse.json()).toMatchObject({
      kind: "personal",
      visibility: "private",
    });
    const sharedResponse = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: owner.authorization },
      payload: {
        name: "Shared authority",
        kind: "shared",
        visibility: "invitation_only",
      },
    });
    expect(sharedResponse.statusCode).toBe(201);
    const sharedProjectId = sharedResponse.json<{ id: string }>().id;

    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${sharedProjectId}/members`,
          headers: { authorization: owner.authorization },
          payload: { userId: identities.researcher!.id, role: "owner" },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${personalResponse.json<{ id: string }>().id}/members`,
          headers: { authorization: owner.authorization },
          payload: {
            userId: identities.researcher!.id,
            role: "researcher",
          },
        })
      ).statusCode,
    ).toBe(410);
    const request = (identity: { authorization: string }) =>
      fixtureHttpRequest(app, { authorization: identity.authorization });
    const projectPath = `/api/projects/${sharedProjectId}`;
    await inviteAndAcceptHttpFixtureMember(
      request(owner),
      request(identities.administrator!),
      projectPath,
      "administrator",
    );
    await inviteAndAcceptHttpFixtureMember(
      request(identities.administrator!),
      request(identities.researcher!),
      projectPath,
      "researcher",
    );
    await inviteAndAcceptHttpFixtureMember(
      request(identities.administrator!),
      request(identities["second-administrator"]!),
      projectPath,
      "administrator",
    );

    const ownerProjects = await app.inject({
      method: "GET",
      url: "/api/projects",
      headers: { authorization: owner.authorization },
    });
    expect(ownerProjects.statusCode).toBe(200);
    expect(ownerProjects.json()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: sharedProjectId,
          kind: "shared",
          visibility: "invitation_only",
          currentUserRole: "owner",
          memberCount: 4,
        }),
      ]),
    );
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/projects",
          headers: { authorization: identities.researcher!.authorization },
        })
      ).json(),
    ).toEqual([
      expect.objectContaining({
        id: sharedProjectId,
        currentUserRole: "researcher",
        memberCount: 4,
      }),
    ]);
  });

  it("serves self-only personal and authorized project preset catalogs through strict routes", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
    });
    apps.add(app);
    const userId = randomUUID();
    const outsiderId = randomUUID();
    const authorization = `Bearer ${userId}|fixture:preset-api`;
    const outsiderAuthorization = `Bearer ${outsiderId}|fixture:preset-outsider`;
    for (const [header, displayName] of [
      [authorization, "Preset API User"],
      [outsiderAuthorization, "Preset Outsider"],
    ]) {
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/session/register",
            headers: { authorization: header },
            payload: { displayName },
          })
        ).statusCode,
      ).toBe(200);
    }
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization },
      payload: { name: "Preset API Project" },
    });
    const projectId = project.json<{ id: string }>().id;
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/export-presets",
          headers: { authorization },
          payload: {
            idempotencyKey: "personal-create",
            name: "Personal Editing",
            description: "Personal catalog entry",
            settings: presetSettings,
            userId: outsiderId,
          },
        })
      ).statusCode,
    ).toBe(400);
    const personal = await app.inject({
      method: "POST",
      url: "/api/export-presets",
      headers: { authorization },
      payload: {
        idempotencyKey: "personal-create",
        name: "Personal Editing",
        description: "Personal catalog entry",
        settings: presetSettings,
      },
    });
    expect(personal.statusCode).toBe(201);
    const personalId = personal.json<{ id: string }>().id;
    const revised = await app.inject({
      method: "PATCH",
      url: "/api/export-presets",
      headers: { authorization },
      payload: {
        idempotencyKey: "personal-revise",
        presetId: personalId,
        expectedEntityVersion: 1,
        name: "Personal Editing",
        description: "Revision two",
        settings: { ...presetSettings, maxWidth: 1_280 },
      },
    });
    expect(revised.json()).toMatchObject({
      currentVersion: 2,
      entityVersion: 2,
    });
    const personalDefault = await app.inject({
      method: "PUT",
      url: "/api/export-presets/default",
      headers: { authorization },
      payload: {
        idempotencyKey: "personal-default",
        expectedEntityVersion: 0,
        presetId: personalId,
        presetVersion: 1,
      },
    });
    expect(personalDefault.json()).toMatchObject({
      default: { presetVersion: 1, snapshot: { name: "Personal Editing" } },
    });
    const projectPreset = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/export-presets`,
      headers: { authorization },
      payload: {
        idempotencyKey: "project-create",
        name: "Project Editing",
        description: "Shared catalog entry",
        settings: presetSettings,
      },
    });
    expect(projectPreset.statusCode).toBe(201);
    const projectPresetId = projectPreset.json<{ id: string }>().id;
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/api/projects/${projectId}/export-presets/default`,
          headers: { authorization },
          payload: {
            idempotencyKey: "project-default",
            expectedEntityVersion: 0,
            presetId: projectPresetId,
            presetVersion: 1,
          },
        })
      ).statusCode,
    ).toBe(200);
    const discovered = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/export-presets`,
      headers: { authorization },
    });
    expect(discovered.json()).toMatchObject({
      projectPresets: [{ current: { name: "Project Editing" } }],
      projectDefault: { snapshot: { name: "Project Editing" } },
      personalPresets: [{ currentVersion: 2 }],
      personalDefault: { presetVersion: 1 },
    });
    const preview = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/export-settings/preview`,
      headers: { authorization },
      payload: {
        sourceLanguageClass: "foreign",
        selection: {
          base: "context_default",
          selectedPreset: {
            scope: "personal",
            presetId: personalId,
            presetVersion: 1,
          },
          overrides: {
            maxWidth: null,
            audioKilobitsPerSecond: null,
            omitSubtitleFilesForConfirmedEnglish: true,
          },
        },
      },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({
      snapshot: {
        contextDefault: { presetId: projectPresetId, presetVersion: 1 },
        selectedPreset: { presetId: personalId, presetVersion: 1 },
        selectedPresetScope: "personal",
        settings: { omitSubtitleFilesForConfirmedEnglish: true },
      },
      issues: [],
      effectiveSubtitlePolicy: {
        requiredSidecars: ["original", "english"],
      },
    });
    expect(preview.json().snapshot.settings).not.toHaveProperty("maxWidth");
    expect(preview.json().snapshot.resolutionFingerprint).toMatch(
      /^[a-f0-9]{64}$/,
    );
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/export-presets`,
          headers: { authorization: outsiderAuthorization },
        })
      ).statusCode,
    ).toBe(403);
  });

  it("applies the independent five-role Research route matrix to roster, reads and shared settings", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
    });
    apps.add(app);
    const roles = [
      "owner",
      "administrator",
      "editor",
      "researcher",
      "viewer",
      "outsider",
    ] as const;
    const identities = await Promise.all(
      roles.map(async (role) => {
        const userId = randomUUID();
        const externalSubject = "fixture:route-matrix-" + role;
        const headers = {
          authorization: `Bearer ${userId}|${externalSubject}`,
        };
        const registered = await app.inject({
          method: "POST",
          url: "/api/session/register",
          headers,
          payload: { displayName: role },
        });
        expect(registered.statusCode, registered.body).toBe(200);
        await catalog.associateVerifiedMemberEmail(externalSubject, {
          email: `${role}@example.test`,
          observedAt: new Date(),
        });
        return { role, headers, userId };
      }),
    );
    const owner = identities[0]!;
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: owner.headers,
      payload: { name: "Role matrix fixture" },
    });
    expect(project.statusCode).toBe(201);
    const base = "/api/projects/" + project.json<{ id: string }>().id;
    for (const member of identities.slice(1, 5)) {
      if (member.role === "owner" || member.role === "outsider")
        throw Error("Invalid fixture role");
      await inviteAndAcceptHttpFixtureMember(
        fixtureHttpRequest(app, owner.headers),
        fixtureHttpRequest(app, member.headers),
        base,
        member.role,
      );
    }
    const readPaths = [
      "/members",
      "/my-membership",
      "/governance-events",
      "/videos",
      "/worklist",
      "/local-processing",
      "/settings/source-captions",
      "/keywords",
      "/paid-services",
      "/export-presets",
      "/export-presets/default",
      "/sources",
      "/source-counts",
      "/item-count",
      "/items",
      "/clips",
      "/clip-library",
      "/clips.csv",
      "/clip-comments.csv",
      "/clip-tags",
      "/export-batches",
      "/transcription-batches",
      "/review-inbox",
      "/bookmarks?scope=project&state=all&limit=25",
      "/activity",
    ];
    const seed = await app.inject({
      method: "POST",
      url: base + "/export-presets",
      headers: owner.headers,
      payload: {
        idempotencyKey: "seed",
        name: "Seed preset",
        description: "",
        settings: presetSettings,
      },
    });
    expect(seed.statusCode, seed.body).toBe(201);
    const seedId = seed.json<{ id: string }>().id;
    for (const { role, headers } of identities) {
      const member = role !== "outsider";
      const producer = role === "owner" || role === "administrator";
      const writer = producer || role === "editor" || role === "researcher";
      for (const path of readPaths) {
        const response = await app.inject({
          method: "GET",
          url: base + path,
          headers,
        });
        expect(
          response.statusCode,
          role + " GET " + path + ": " + response.body,
        ).toBe(member ? 200 : 403);
      }
      if (member) {
        const response = await app.inject({
          method: "GET",
          url: base + "/members",
          headers,
        });
        expect(response.json()).toHaveLength(5);
        for (const row of response.json<
          Array<{
            role: string;
            displayName: string;
            verifiedEmail: string | null;
          }>
        >()) {
          expect(row.displayName).toBe(row.role);
          expect(row.verifiedEmail).toBe(
            producer ? row.role + "@example.test" : undefined,
          );
        }
      }
      const invitations = await app.inject({
        method: "GET",
        url: base + "/invitations",
        headers,
      });
      expect(invitations.statusCode).toBe(producer ? 200 : 403);
      const created = await app.inject({
        method: "POST",
        url: base + "/sources",
        headers,
        payload: { kind: "offline" },
      });
      expect(created.statusCode, role + " create source: " + created.body).toBe(
        writer ? 201 : 403,
      );
      // Each role gets a fresh, real fixture with known current versions,
      // so forbidden requests cannot accidentally pass on missing data.
      const request = (
        method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
        path: string,
        payload?: object,
        actorHeaders = headers,
      ) =>
        app.inject({
          method,
          url: base + path,
          headers: actorHeaders,
          ...(payload === undefined ? {} : { payload }),
        });
      const seededSource = await request(
        "POST",
        "/sources",
        {
          kind: "offline",
        },
        owner.headers,
      );
      expect(seededSource.statusCode, seededSource.body).toBe(201);
      const source = seededSource.json<{ id: string; version: number }>();
      const sourcePath = "/sources/" + source.id;
      const sourceBefore = (
        await request("GET", sourcePath, undefined, owner.headers)
      ).json();
      expect((await request("GET", sourcePath)).statusCode).toBe(
        member ? 200 : 403,
      );
      const sourceEdit = await request("PATCH", sourcePath, {
        expectedVersion: source.version,
        bibliography: {
          title: { value: "Fixture " + role, state: "confirmed" },
        },
      });
      expect(
        sourceEdit.statusCode,
        role + " source edit: " + sourceEdit.body,
      ).toBe(writer ? 200 : 403);
      const sourceAfter = (
        await request("GET", sourcePath, undefined, owner.headers)
      ).json();
      if (writer) {
        expect(sourceAfter).toMatchObject({
          version: source.version + 1,
          bibliography: { title: { value: "Fixture " + role } },
        });
      } else {
        expect(sourceAfter).toEqual(sourceBefore);
      }
      const sourceHide = await request("PATCH", sourcePath, {
        expectedVersion: sourceAfter.version,
        hidden: true,
      });
      expect(
        sourceHide.statusCode,
        role + " source hide: " + sourceHide.body,
      ).toBe(producer ? 200 : 403);
      const sourceHidden = (
        await request("GET", sourcePath, undefined, owner.headers)
      ).json();
      if (producer) expect(sourceHidden.hidden).toBe(true);
      else expect(sourceHidden).toEqual(sourceAfter);
      if (producer) {
        const restore = await request(
          "PATCH",
          sourcePath,
          { expectedVersion: sourceHidden.version, hidden: false },
          owner.headers,
        );
        expect(restore.statusCode, restore.body).toBe(200);
      }

      const discussionSource = await request(
        "POST",
        "/sources",
        {
          kind: "web_page",
          bibliography: {
            url: {
              value: "https://example.org/matrix/" + role,
              state: "confirmed",
            },
          },
          idempotencyKey: "matrix-discussion-" + role,
        },
        owner.headers,
      );
      expect(discussionSource.statusCode, discussionSource.body).toBe(201);
      const discussionSourceId = discussionSource.json<{ id: string }>().id;
      const discussionPath = "/sources/" + discussionSourceId + "/discussion";
      const discussion = await request("GET", discussionPath);
      expect(discussion.statusCode).toBe(member ? 200 : 403);
      const priorReply = { id: randomUUID(), body: "Seed reply " + role };
      const seededReply = await request(
        "POST",
        discussionPath,
        priorReply,
        owner.headers,
      );
      expect(seededReply.statusCode, seededReply.body).toBe(201);
      const reply = { id: randomUUID(), body: "Reply " + role };
      const addedReply = await request("POST", discussionPath, reply);
      expect(addedReply.statusCode, role + " reply: " + addedReply.body).toBe(
        writer ? 201 : 403,
      );
      const comments = (
        await request("GET", discussionPath, undefined, owner.headers)
      ).json().comments;
      expect(
        comments.some((comment: { id: string }) => comment.id === reply.id),
      ).toBe(writer);
      expect(
        (
          await request(
            "GET",
            "/source-discussion-counts?ids=" + discussionSourceId,
          )
        ).statusCode,
      ).toBe(member ? 200 : 403);
      const marker = await request("POST", discussionPath + "/read", [
        priorReply.id,
      ]);
      expect(marker.statusCode, role + " mark read: " + marker.body).toBe(
        member ? 200 : 403,
      );

      const itemPayload = {
        sourceId: source.id,
        kind: "quote",
        content: { text: "Fixture quote " + role },
      };
      const createdItem = await request("POST", "/items", itemPayload);
      expect(
        createdItem.statusCode,
        role + " create item: " + createdItem.body,
      ).toBe(writer ? 201 : 403);
      const seededItem = await request(
        "POST",
        "/items",
        itemPayload,
        owner.headers,
      );
      expect(seededItem.statusCode, seededItem.body).toBe(201);
      const item = seededItem.json<{ id: string; version: number }>();
      const itemPath = "/items/" + item.id;
      const beforeItem = (
        await request("GET", itemPath, undefined, owner.headers)
      ).json();
      expect((await request("GET", itemPath)).statusCode).toBe(
        member ? 200 : 403,
      );
      const edit = await request("PATCH", itemPath, {
        expectedVersion: item.version,
        notes: "Role edit " + role,
      });
      expect(edit.statusCode, role + " item edit: " + edit.body).toBe(
        writer ? 200 : 403,
      );
      const afterItem = (
        await request("GET", itemPath, undefined, owner.headers)
      ).json();
      if (writer)
        expect(afterItem).toMatchObject({
          notes: "Role edit " + role,
          version: item.version + 1,
        });
      else expect(afterItem).toEqual(beforeItem);
      const hidden = await request("PUT", itemPath + "/hidden", {
        hidden: true,
      });
      expect(hidden.statusCode, role + " item hide: " + hidden.body).toBe(
        writer ? 200 : 403,
      );
      const hiddenItem = (
        await request("GET", itemPath, undefined, owner.headers)
      ).json();
      if (writer) expect(hiddenItem.hidden).toBe(true);
      else expect(hiddenItem).toEqual(afterItem);
      const deleted = await request("DELETE", itemPath, {
        expectedVersion: hiddenItem.version,
      });
      expect(deleted.statusCode, role + " delete quote: " + deleted.body).toBe(
        writer ? 204 : 403,
      );
      const afterDelete = await request(
        "GET",
        itemPath,
        undefined,
        owner.headers,
      );
      expect(afterDelete.statusCode).toBe(writer ? 404 : 200);
      if (!writer) expect(afterDelete.json()).toEqual(hiddenItem);

      const newPreset = await app.inject({
        method: "POST",
        url: base + "/export-presets",
        headers,
        payload: {
          idempotencyKey: "create-" + role,
          name: "Preset " + role,
          description: "",
          settings: presetSettings,
        },
      });
      expect(
        newPreset.statusCode,
        role + " create preset: " + newPreset.body,
      ).toBe(producer ? 201 : 403);
      const revised = await app.inject({
        method: "PATCH",
        url: base + "/export-presets",
        headers,
        payload: {
          idempotencyKey: "revise-" + role,
          presetId: seedId,
          expectedEntityVersion:
            role === "owner" ? 1 : role === "administrator" ? 2 : 3,
          name: "Seed preset",
          description: "Revision " + role,
          settings: presetSettings,
        },
      });
      expect(revised.statusCode, role + " revise preset: " + revised.body).toBe(
        producer ? 200 : 403,
      );
      const defaultResponse = await app.inject({
        method: "PUT",
        url: base + "/export-presets/default",
        headers,
        payload: {
          idempotencyKey: "default-" + role,
          presetId: seedId,
          presetVersion: 1,
          expectedEntityVersion:
            role === "owner" ? 0 : role === "administrator" ? 1 : 2,
        },
      });
      expect(
        defaultResponse.statusCode,
        role + " preset default: " + defaultResponse.body,
      ).toBe(producer ? 200 : 403);
    }
    const roster = await app.inject({
      method: "GET",
      url: base + "/members",
      headers: {
        authorization: `Bearer ${owner.userId}|fixture:wrong-subject`,
      },
    });
    expect(roster.statusCode).toBe(403);
    const presets = await app.inject({
      method: "GET",
      url: base + "/export-presets",
      headers: owner.headers,
    });
    expect(presets.json()).toMatchObject({
      projectPresets: expect.arrayContaining([
        expect.objectContaining({ id: seedId, currentVersion: 3 }),
      ]),
      projectDefault: { entityVersion: 2 },
    });
    expect(presets.json().projectPresets).toHaveLength(3);
  }, 120_000);

  it("atomically logs an idempotent tagged clip without creating an export job", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
    });
    apps.add(app);
    const userId = randomUUID();
    const authorization = `Bearer ${userId}|fixture:clip-owner`;
    const collaboratorId = randomUUID();
    const collaboratorAuthorization = `Bearer ${collaboratorId}|fixture:clip-collaborator`;
    await app.inject({
      method: "POST",
      url: "/api/session/register",
      headers: { authorization },
      payload: { displayName: "Clip Owner" },
    });
    await app.inject({
      method: "POST",
      url: "/api/session/register",
      headers: { authorization: collaboratorAuthorization },
      payload: { displayName: "Clip Collaborator" },
    });
    const projectResponse = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization },
      payload: { name: "Clip research" },
    });
    const projectId = projectResponse.json<{ id: string }>().id;
    await confirmRightsBasis(
      catalog,
      { userId, externalSubject: "fixture:clip-owner" },
      projectId,
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      { userId, externalSubject: "fixture:clip-owner" },
      projectId,
      collaboratorId,
      "researcher",
    );
    const selectionTrackId = randomUUID();
    const payload = {
      idempotencyKey: "queue:fixture-selection-1",
      video: {
        youtubeVideoId: "M7lc1UVf-VE",
        canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
        title: "IFrame API demo",
      },
      selection: {
        trackId: selectionTrackId,
        transcriptVersion: 1,
        firstSegmentId: randomUUID(),
        lastSegmentId: randomUUID(),
        firstTokenId: randomUUID(),
        lastTokenId: randomUUID(),
        transcriptStartMs: 300,
        transcriptEndMs: 2_900,
        exportStartMs: 0,
        exportEndMs: 3_400,
        text: "A useful selected passage",
        timingPrecision: "word",
      },
      languageEvidence: {
        schemaVersion: 2,
        native: {
          role: "native",
          language: "en",
          text: "A useful selected passage",
          trackId: selectionTrackId,
          trackVersion: 1,
          timingPrecision: "word",
        },
        english: {
          role: "english",
          language: "en",
          text: "A useful selected passage",
          trackId: selectionTrackId,
          trackVersion: 1,
          timingPrecision: "word",
        },
      },
      notes: "Use this to establish the central argument.",
      tags: ["Person: Ada", "person: ada", "Opening"],
      firstComment: {
        body: "Confirm the attribution before handoff.",
        sourceTimeMs: 1_200,
      },
    };

    const created = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips`,
      headers: { authorization },
      payload,
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      projectId,
      notes: "Use this to establish the central argument.",
      tags: ["Opening", "Person: Ada"],
      researchStatus: "candidate",
      exportStatus: "not_requested",
      firstComment: {
        status: "active",
        body: "Confirm the attribution before handoff.",
        sourceTimeMs: 1_200,
        version: 1,
      },
    });

    const retried = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips`,
      headers: { authorization },
      payload,
    });
    expect(retried.statusCode).toBe(201);
    expect(retried.json<{ id: string }>().id).toBe(
      created.json<{ id: string }>().id,
    );
    expect(retried.json()).toMatchObject({
      video: { title: payload.video.title },
      notes: payload.notes,
      firstComment: { body: payload.firstComment.body },
    });

    const divergentRetry = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips`,
      headers: { authorization },
      payload: {
        ...payload,
        notes: "A divergent retry must conflict.",
      },
    });
    expect(divergentRetry.statusCode).toBe(409);
    expect(divergentRetry.json()).toMatchObject({
      error: { code: "idempotency_conflict" },
    });

    const commentClipId = created.json<{ id: string }>().id;
    const firstCommentId = created.json<{ firstComment: { id: string } }>()
      .firstComment.id;
    const clipVersion = created.json<{ version: number }>().version;

    const unfollowed = await app.inject({
      method: "PUT",
      url: `/api/projects/${projectId}/clips/${commentClipId}/follow`,
      headers: { authorization },
      payload: {
        idempotencyKey: "clip-owner-unfollow",
        following: false,
      },
    });
    expect(unfollowed.statusCode).toBe(200);
    expect(unfollowed.json()).toMatchObject({ following: false });
    const refollowed = await app.inject({
      method: "PUT",
      url: `/api/projects/${projectId}/clips/${commentClipId}/follow`,
      headers: { authorization },
      payload: {
        idempotencyKey: "clip-owner-refollow",
        following: true,
      },
    });
    expect(refollowed.json()).toMatchObject({ following: true });

    const collaboratorComment = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips/${commentClipId}/comments`,
      headers: { authorization: collaboratorAuthorization },
      payload: {
        idempotencyKey: "comment:collaborator:1",
        body: "A collaborator adds route-level notice evidence.",
        sourceTimeMs: 1_500,
      },
    });
    expect(collaboratorComment.statusCode).toBe(201);
    const collaboratorCommentId = collaboratorComment.json<{ id: string }>().id;

    const notices = await app.inject({
      method: "GET",
      url: "/api/activity/clip-comments",
      headers: { authorization },
    });
    expect(notices.statusCode).toBe(200);
    expect(notices.json()).toMatchObject({
      unreadCount: 1,
      notices: [
        {
          commentId: collaboratorCommentId,
          reason: "followed_comment",
          state: "unread",
        },
      ],
    });
    const notice = notices.json<{
      notices: Array<{ id: string; version: number }>;
    }>().notices[0]!;
    const seenNotice = await app.inject({
      method: "PATCH",
      url: `/api/activity/clip-comments/${notice.id}/seen`,
      headers: { authorization },
      payload: { expectedVersion: notice.version },
    });
    expect(seenNotice.statusCode).toBe(200);
    expect(seenNotice.json()).toMatchObject({ state: "seen", version: 2 });

    const authoringClips = await app.inject({
      method: "GET",
      url: `/api/authoring/projects/${projectId}/clips?topics=Opening&topicMatch=all&limit=25&completed=any`,
      headers: { authorization },
    });
    expect(authoringClips.statusCode).toBe(200);
    expect(authoringClips.json()).toMatchObject({
      entries: [
        {
          clip: { id: commentClipId, tags: ["Opening", "Person: Ada"] },
        },
      ],
    });
    const compactPath = `/api/authoring/projects/${projectId}/clip-catalog`;
    const compact = await app.inject({
      method: "GET",
      url: compactPath + "?limit=1",
      headers: { authorization },
    });
    expect(compact.statusCode).toBe(200);
    expect(compact.headers["cache-control"]).toBe("private, no-store");
    expect(compact.json()).toMatchObject({
      projectId,
      clips: [
        {
          id: commentClipId,
          tags: ["Opening", "Person: Ada"],
          version: clipVersion,
        },
      ],
      nextCursor: null,
      syncCursor: expect.stringMatching(/^(0|[1-9][0-9]*)$/),
    });
    expect(compact.json().clips[0]).not.toHaveProperty("languageEvidence");
    expect(compact.json()).not.toHaveProperty("entries");
    for (const query of [
      "limit=51",
      "limit=0",
      "query=secret",
      "cursor=invalid",
    ]) {
      const invalid = await app.inject({
        method: "GET",
        url: compactPath + "?" + query,
        headers: { authorization },
      });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json()).not.toHaveProperty("clips");
    }
    const opted = await app.inject({
      method: "GET",
      url: compactPath + "?includeLibraryClips=true",
      headers: { authorization },
    });
    expect(opted.statusCode).toBe(200);
    expect(opted.json().clips).toEqual(compact.json().clips);
    const libraryClipPath = `/api/authoring/projects/${projectId}/library-clips/${commentClipId}`;
    for (const [query, headers, statusCode] of [
      ["?version=1", { authorization }, 404],
      ["", { authorization }, 400],
      ["?version=1", {}, 401],
    ] as const) {
      const read = await app.inject({
        method: "GET",
        url: libraryClipPath + query,
        headers,
      });
      expect(read.statusCode).toBe(statusCode);
      expect(read.headers["cache-control"]).toBe("private, no-store");
    }
    const denied = await app.inject({ method: "GET", url: compactPath });
    expect(denied.statusCode).toBe(401);
    expect(denied.json()).not.toHaveProperty("clips");
    const authoringComments = await app.inject({
      method: "GET",
      url: `/api/authoring/projects/${projectId}/clips/${commentClipId}/comments?limit=50`,
      headers: { authorization },
    });
    expect(authoringComments.statusCode).toBe(200);
    expect(authoringComments.json()).toMatchObject({
      comments: expect.arrayContaining([
        expect.objectContaining({ id: firstCommentId }),
        expect.objectContaining({ id: collaboratorCommentId }),
      ]),
    });
    const snapshot = await app.inject({
      method: "POST",
      url: `/api/authoring/projects/${projectId}/build-snapshots`,
      headers: { authorization },
      payload: {
        idempotencyKey: "route-authoring-snapshot",
        clips: [
          {
            clipId: commentClipId,
            expectedClipVersion: clipVersion,
            promotedComments: [
              { commentId: firstCommentId, expectedVersion: 1 },
            ],
          },
        ],
      },
    });
    expect(snapshot.statusCode).toBe(201);
    expect(snapshot.json()).toMatchObject({
      projectId,
      clips: [
        {
          clipId: commentClipId,
          clipVersion,
          topics: ["Opening", "Person: Ada"],
          promotedComments: [{ commentId: firstCommentId, version: 1 }],
        },
      ],
    });
    const commentsCsv = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/clip-comments.csv`,
      headers: { authorization },
    });
    expect(commentsCsv.statusCode).toBe(200);
    expect(commentsCsv.headers["content-type"]).toContain("text/csv");
    expect(commentsCsv.body).toContain(collaboratorCommentId);

    const createdComment = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips/${commentClipId}/comments`,
      headers: { authorization },
      payload: {
        idempotencyKey: "comment:create:1",
        body: "Second chronological contribution",
        sourceTimeMs: 2_000,
      },
    });
    expect(createdComment.statusCode).toBe(201);
    expect(createdComment.json()).toMatchObject({
      projectId,
      clipId: commentClipId,
      status: "active",
      body: "Second chronological contribution",
      sourceTimeMs: 2_000,
      version: 1,
    });
    const commentId = createdComment.json<{ id: string }>().id;

    const firstPage = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/clips/${commentClipId}/comments?limit=1`,
      headers: { authorization },
    });
    expect(firstPage.statusCode).toBe(200);
    expect(firstPage.json()).toMatchObject({
      projectId,
      clipId: commentClipId,
      comments: [{ body: payload.firstComment.body }],
    });
    const cursor = firstPage.json<{ nextCursor: string }>().nextCursor;
    const secondPage = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/clips/${commentClipId}/comments?limit=1&cursor=${cursor}`,
      headers: { authorization },
    });
    expect(secondPage.json()).toMatchObject({
      comments: [
        {
          id: collaboratorCommentId,
          body: "A collaborator adds route-level notice evidence.",
        },
      ],
    });
    const thirdPage = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/clips/${commentClipId}/comments?limit=1&cursor=${secondPage.json<{ nextCursor: string }>().nextCursor}`,
      headers: { authorization },
    });
    expect(thirdPage.json()).toMatchObject({
      comments: [{ id: commentId, body: "Second chronological contribution" }],
    });

    const updatedComment = await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}/clips/${commentClipId}/comments/${commentId}`,
      headers: { authorization },
      payload: {
        idempotencyKey: "comment:update:1",
        expectedVersion: 1,
        body: "Revised contribution",
        sourceTimeMs: null,
      },
    });
    expect(updatedComment.json()).toMatchObject({
      body: "Revised contribution",
      version: 2,
    });
    expect(updatedComment.json()).not.toHaveProperty("sourceTimeMs");

    const deletedComment = await app.inject({
      method: "DELETE",
      url: `/api/projects/${projectId}/clips/${commentClipId}/comments/${commentId}`,
      headers: { authorization },
      payload: {
        idempotencyKey: "comment:delete:1",
        expectedVersion: 2,
      },
    });
    expect(deletedComment.json()).toMatchObject({
      id: commentId,
      status: "deleted",
      deletionKind: "author",
      version: 3,
    });
    expect(deletedComment.json()).not.toHaveProperty("body");
    const csvAfterDeletion = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/clip-comments.csv`,
      headers: { authorization },
    });
    expect(csvAfterDeletion.body).toContain(commentId);
    expect(csvAfterDeletion.body).not.toContain("Revised contribution");

    const moderationTarget = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips/${commentClipId}/comments`,
      headers: { authorization },
      payload: {
        idempotencyKey: "comment:create:moderation-target",
        body: "Moderation target",
      },
    });
    const moderationTargetId = moderationTarget.json<{ id: string }>().id;
    const moderatedComment = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips/${commentClipId}/comments/${moderationTargetId}/moderate`,
      headers: { authorization },
      payload: {
        idempotencyKey: "comment:moderate:1",
        expectedVersion: 1,
      },
    });
    expect(moderatedComment.statusCode).toBe(200);
    expect(moderatedComment.json()).toMatchObject({
      id: moderationTargetId,
      status: "deleted",
      deletionKind: "moderation",
      version: 2,
    });
    expect(moderatedComment.json()).not.toHaveProperty("body");

    const listed = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/clips`,
      headers: { authorization },
    });
    expect(listed.json()).toHaveLength(1);
    const jobs = await database.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM jobs WHERE project_id = $1",
      [projectId],
    );
    const events = await database.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM sync_events WHERE project_id = $1 AND event_type = 'clip_candidate.created'",
      [projectId],
    );
    expect(jobs.rows[0]?.count).toBe("0");
    expect(events.rows[0]?.count).toBe("1");

    const updated = await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}/clips/${created.json<{ id: string }>().id}`,
      headers: { authorization },
      payload: {
        expectedVersion: 1,
        notes: "Use this as the revised opening.",
        tags: ["Opening", "Theme: Institutions"],
      },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({
      notes: "Use this as the revised opening.",
      tags: ["Opening", "Theme: Institutions"],
      version: 2,
    });
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/clip-tags`,
          headers: { authorization },
        })
      ).json(),
    ).toEqual(["Opening", "Person: Ada", "Theme: Institutions"]);
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/projects/${projectId}/clips/${created.json<{ id: string }>().id}`,
          headers: { authorization },
          payload: {
            expectedVersion: 1,
            notes: "Stale edit",
            tags: [],
          },
        })
      ).statusCode,
    ).toBe(409);
    const csv = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/clips.csv`,
      headers: { authorization },
    });
    expect(csv.statusCode).toBe(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.headers["content-disposition"]).toContain(
      `project-clips-${projectId}.csv`,
    );
    expect(csv.body).toContain(
      '"project_id","project_name","clip_id","research_status"',
    );
    expect(csv.body).toContain(`"${projectId}","Clip research"`);
    expect(csv.body).toContain('"Opening | Theme: Institutions"');

    const exportPayload = {
      idempotencyKey: "fixture-logged-export",
      sourceLanguageClass: "confirmed_english",
      sourceRights: sourceRightsForVideo(payload.video.youtubeVideoId),
      preset: {
        presetVersion: 1,
        name: "Editing MP4",
        settings: {
          container: "mp4",
          videoCodec: "h264",
          videoRateControl: { mode: "crf", value: 20 },
          maxWidth: 1_920,
          frameRate: "source",
          audioCodec: "aac",
          audioKilobitsPerSecond: 192,
          omitSubtitleFilesForConfirmedEnglish: false,
          embedEnglishSubtitleTrack: false,
        },
      },
    };
    const exported = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips/${created.json<{ id: string }>().id}/exports`,
      headers: { authorization },
      payload: exportPayload,
    });
    expect(exported.statusCode).toBe(201);
    expect(exported.json()).toMatchObject({
      mode: "logged",
      projectId,
      clipId: created.json<{ id: string }>().id,
      state: "queued",
      preset: { name: "Editing MP4", presetVersion: 1 },
    });
    const exportRetry = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips/${created.json<{ id: string }>().id}/exports`,
      headers: { authorization },
      payload: {
        ...exportPayload,
        preset: { ...exportPayload.preset, name: "Changed retry" },
      },
    });
    expect(exportRetry.statusCode).toBe(409);
    expect(exportRetry.json()).toMatchObject({
      error: { code: "idempotency_conflict" },
    });
    const queuedJobs = await database.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM jobs WHERE project_id = $1 AND kind = 'export' AND state = 'queued'",
      [projectId],
    );
    expect(queuedJobs.rows[0]?.count).toBe("1");
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/clips`,
          headers: { authorization },
        })
      ).json(),
    ).toMatchObject([{ exportStatus: "queued", version: 3 }]);

    const clipId = created.json<{ id: string }>().id;
    const settingsPreview = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/export-settings/preview`,
      headers: { authorization },
      payload: {
        sourceLanguageClass: "confirmed_english",
        selection: { base: "application_default", overrides: {} },
      },
    });
    expect(settingsPreview.statusCode).toBe(200);
    const expectedResolutionFingerprint = settingsPreview.json<{
      snapshot: { resolutionFingerprint: string };
    }>().snapshot.resolutionFingerprint;
    const catalogExport = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips/${clipId}/exports`,
      headers: { authorization },
      payload: {
        idempotencyKey: "catalog-resolved-export",
        sourceLanguageClass: "confirmed_english",
        sourceRights: sourceRightsForVideo(payload.video.youtubeVideoId),
        settingsSelection: { base: "application_default", overrides: {} },
        expectedResolutionFingerprint,
      },
    });
    expect(catalogExport.statusCode).toBe(201);
    expect(catalogExport.json()).toMatchObject({
      resolvedSettingsSnapshot: {
        resolutionKind: "catalog",
        settings: {
          container: "mp4",
          videoCodec: "h264",
          frameRate: "source",
          omitSubtitleFilesForConfirmedEnglish: false,
        },
        resolutionFingerprint: expectedResolutionFingerprint,
      },
    });
    const stored = await database.query<{
      request_snapshot: Record<string, unknown>;
      job_snapshot: Record<string, unknown>;
    }>(
      `SELECT er.resolved_settings_snapshot AS request_snapshot,
              j.payload->'resolvedSettingsSnapshot' AS job_snapshot
       FROM export_requests er JOIN jobs j ON j.id = er.job_id
       WHERE er.id = $1`,
      [catalogExport.json<{ id: string }>().id],
    );
    expect(stored.rows[0]!.job_snapshot).toEqual(
      stored.rows[0]!.request_snapshot,
    );
    const catalogReplay = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips/${clipId}/exports`,
      headers: { authorization },
      payload: {
        idempotencyKey: "catalog-resolved-export",
        sourceLanguageClass: "confirmed_english",
        sourceRights: sourceRightsForVideo(payload.video.youtubeVideoId),
        settingsSelection: {
          base: "context_default",
          selectedPreset: {
            scope: "project",
            presetId: randomUUID(),
            presetVersion: 99,
          },
          overrides: {},
        },
        expectedResolutionFingerprint: "f".repeat(64),
      },
    });
    expect(catalogReplay.statusCode).toBe(409);
    expect(catalogReplay.json()).toMatchObject({
      error: { code: "idempotency_conflict" },
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/clips/${clipId}/exports`,
          headers: { authorization },
          payload: {
            idempotencyKey: "stale-catalog-export",
            sourceLanguageClass: "confirmed_english",
            sourceRights: sourceRightsForVideo(payload.video.youtubeVideoId),
            settingsSelection: {
              base: "application_default",
              overrides: {},
            },
            expectedResolutionFingerprint: "0".repeat(64),
          },
        })
      ).statusCode,
    ).toBe(409);
    await database.query(
      "DELETE FROM clip_language_evidence WHERE clip_id = $1",
      [clipId],
    );
    await database.query(
      `UPDATE clip_candidates
       SET language_evidence_schema_version = 1, selection_text = NULL
       WHERE id = $1`,
      [clipId],
    );
    const legacyRead = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/clips/${clipId}`,
      headers: { authorization },
    });
    expect(legacyRead.statusCode).toBe(200);
    expect(legacyRead.json()).toMatchObject({
      languageEvidence: {
        schemaVersion: 1,
        englishText: "A useful selected passage",
      },
    });
    expect(legacyRead.json().languageEvidence).not.toHaveProperty("preferred");

    const outsiderId = randomUUID();
    const outsiderAuthorization = `Bearer ${outsiderId}|fixture:clip-outsider`;
    await app.inject({
      method: "POST",
      url: "/api/session/register",
      headers: { authorization: outsiderAuthorization },
      payload: { displayName: "Outsider" },
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/clips`,
          headers: { authorization: outsiderAuthorization },
          payload: { ...payload, idempotencyKey: "queue:outsider" },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/clips.csv`,
          headers: { authorization: outsiderAuthorization },
        })
      ).statusCode,
    ).toBe(403);

    // Generated HTTP pagination fixture: keep all legacy route checks above
    // unchanged, then make the original authorized clip the oldest of 502.
    await database.query(
      `INSERT INTO clip_candidates
       SELECT (jsonb_populate_record(NULL::clip_candidates,
         to_jsonb(c) || jsonb_build_object(
           'id', ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid,
           'idempotency_key', 'compact-api-' || i,
           'created_at', c.created_at + interval '1 second' +
             (CASE WHEN i <= 250 THEN 0 ELSE 1 END) * interval '1 microsecond'
         ))).*
       FROM clip_candidates c CROSS JOIN generate_series(1, 501) i
       WHERE c.id = $1`,
      [clipId],
    );
    const ids: string[] = [];
    let nextCursor: string | null = null;
    let syncCursor: string | undefined;
    for (let pageNumber = 0; pageNumber < 11; pageNumber++) {
      const query = new URLSearchParams({ limit: "50" });
      if (nextCursor) query.set("cursor", nextCursor);
      const pageResponse = await app.inject({
        method: "GET",
        url: compactPath + "?" + query,
        headers: { authorization },
      });
      expect(pageResponse.statusCode).toBe(200);
      const page = pageResponse.json<{
        projectId: string;
        clips: Array<{ id: string; projectId: string }>;
        nextCursor: string | null;
        syncCursor: string;
      }>();
      expect(page.projectId).toBe(projectId);
      expect(page.clips).toHaveLength(pageNumber === 10 ? 2 : 50);
      expect(page.clips.every((row) => row.projectId === projectId)).toBe(true);
      if (syncCursor !== undefined) expect(page.syncCursor).toBe(syncCursor);
      syncCursor = page.syncCursor;
      ids.push(...page.clips.map((row) => row.id));
      nextCursor = page.nextCursor;
      if (pageNumber < 10) expect(nextCursor).not.toBeNull();
      if (pageNumber === 0) {
        const refused = await app.inject({
          method: "GET",
          url:
            compactPath +
            "?" +
            new URLSearchParams({ limit: "50", cursor: nextCursor! }),
          headers: { authorization: outsiderAuthorization },
        });
        expect(refused.statusCode).toBe(403);
        expect(refused.json()).not.toHaveProperty("clips");
      }
    }
    expect(nextCursor).toBeNull();
    expect(ids).toEqual(
      Array.from(
        { length: 501 },
        (_, i) =>
          `00000000-0000-4000-8000-${String(501 - i).padStart(12, "0")}`,
      ).concat(clipId),
    );
  });

  it("logs and exports attested no-speech player ranges while blocking transcript-free speech exports", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
      () => new Date("2026-08-24T12:00:00.000Z"),
    );
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
    });
    apps.add(app);
    const userId = randomUUID();
    const authorization = `Bearer ${userId}|fixture:player-range-owner`;
    const registration = await app.inject({
      method: "POST",
      url: "/api/session/register",
      headers: { authorization },
      payload: {
        displayName: "Player Range Owner",
        handle: "player_range_owner",
      },
    });
    const actor = registration.json<{
      id: string;
      handle: string;
      displayName: string;
    }>();
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization },
      payload: { name: "Player range API" },
    });
    const projectId = project.json<{ id: string }>().id;
    await confirmRightsBasis(
      catalog,
      { userId, externalSubject: "fixture:player-range-owner" },
      projectId,
    );
    const noSpeechAttestation = {
      schemaVersion: 1,
      actor: {
        id: actor.id,
        handle: actor.handle,
        displayName: actor.displayName,
      },
      attestedAt: "2026-08-24T12:00:00.000Z",
    };
    const video = {
      youtubeVideoId: "PlayerRangeApi1",
      canonicalUrl: "https://www.youtube.com/watch?v=PlayerRangeApi1",
      title: "Player range API fixture",
      sourceLanguage: "en",
    };
    const selection = {
      selectionType: "player_time_range",
      sourceStartMs: 1_000,
      sourceEndMs: 2_000,
      exportStartMs: 500,
      exportEndMs: 2_500,
      origin: "manual_player",
      speechStatus: "no_speech",
      noSpeechAttestation,
    };
    const noContext = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips`,
      headers: { authorization },
      payload: {
        idempotencyKey: "player-no-context",
        video,
        selection,
        notes: "",
        tags: [],
      },
    });
    expect(noContext.statusCode).toBe(400);

    const created = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips`,
      headers: { authorization },
      payload: {
        idempotencyKey: "player-no-speech",
        video,
        selection,
        notes: "Silent visual bridge.",
        tags: ["Opening montage"],
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      selection,
      languageEvidence: {
        schemaVersion: 3,
        state: "unavailable",
        reason: "no_speech",
      },
    });
    const preset = {
      presetVersion: 1,
      name: "Editing MP4",
      settings: {
        container: "mp4",
        videoCodec: "h264",
        videoRateControl: { mode: "crf", value: 20 },
        frameRate: "source",
        audioCodec: "aac",
        omitSubtitleFilesForConfirmedEnglish: true,
        embedEnglishSubtitleTrack: false,
      },
    };
    const exported = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips/${created.json<{ id: string }>().id}/exports`,
      headers: { authorization },
      payload: {
        idempotencyKey: "player-no-speech-export",
        sourceLanguageClass: "confirmed_english",
        noSpeechAttestation,
        sourceRights: sourceRightsForVideo(video.youtubeVideoId),
        preset,
      },
    });
    expect(exported.statusCode).toBe(201);
    expect(exported.json()).toMatchObject({
      selection,
      noSpeechAttestation,
      state: "queued",
    });

    const speech = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips`,
      headers: { authorization },
      payload: {
        idempotencyKey: "player-unattached-speech",
        video: {
          ...video,
          youtubeVideoId: "PlayerRangeApi2",
          canonicalUrl: "https://www.youtube.com/watch?v=PlayerRangeApi2",
        },
        selection: {
          ...selection,
          speechStatus: "speech",
          noSpeechAttestation: undefined,
        },
        notes: "Speech heard without exact transcript overlap.",
        tags: [],
      },
    });
    expect(speech.statusCode).toBe(201);
    const blockedExport = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips/${speech.json<{ id: string }>().id}/exports`,
      headers: { authorization },
      payload: {
        idempotencyKey: "player-unattached-speech-export",
        sourceLanguageClass: "confirmed_english",
        sourceRights: sourceRightsForVideo("PlayerRangeApi2"),
        preset,
      },
    });
    expect(blockedExport.statusCode).toBe(422);
    expect(blockedExport.json()).toMatchObject({
      error: { code: "invalid_language_evidence" },
    });
  });

  it("reads published clip evidence for native English and leaves missing translated native evidence unavailable", async () => {
    const database = await createApiTestDatabase();
    const store = new MemoryTranscriptObjectStore();
    const catalog = new SharedProjectCatalog(database, store);
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
    });
    apps.add(app);
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:read-evidence",
    };
    const authorization = `Bearer ${actor.userId}|${actor.externalSubject}`;
    await app.inject({
      method: "POST",
      url: "/api/session/register",
      headers: { authorization },
      payload: { displayName: "Read evidence owner" },
    });
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization },
      payload: { name: "Published read fixture" },
    });
    const projectId = project.json<{ id: string }>().id;
    for (const [youtubeVideoId, sourceLanguage] of [
      ["English0001", "en"],
      ["Romanian001", "ro"],
    ] as const) {
      const video = await catalog.addVideo(actor, projectId, {
        youtubeVideoId,
        canonicalUrl: `https://www.youtube.com/watch?v=${youtubeVideoId}`,
        title: "Evidence fixture",
        sourceLanguage,
      });
      const english = normalizeTranscriptFixture({
        ...multilingualFixture.english,
        track: {
          ...multilingualFixture.english.track,
          videoId: youtubeVideoId,
          ...(sourceLanguage === "en"
            ? { sourceTrackId: undefined, source: "fixture" as const }
            : {}),
        },
      });
      const manifest = await publishReadFixture(
        catalog,
        store,
        actor,
        projectId,
        video.id,
        english,
        sourceLanguage,
      );
      const url = `/api/projects/${projectId}/transcripts/clip-evidence/${youtubeVideoId}`;
      const response = await app.inject({
        method: "GET",
        url,
        headers: { authorization },
      });
      expect(response.statusCode).toBe(200);
      expect(
        (
          await app.inject({
            method: "GET",
            url: url.replace("clip-evidence", "clip-evidence-version"),
            headers: { authorization },
          })
        ).json(),
      ).toEqual({
        transcriptVersionId: manifest.id,
        preferredLanguage: "en",
        translationVersionIds: [],
      });
      expect(PublishedClipEvidenceTracksSchema.parse(response.json())).toEqual({
        transcriptVersionId: manifest.id,
        preferredLanguage: "en",
        english,
        ...(sourceLanguage === "en" ? { original: english } : {}),
      });
      // Older pages and installed apps ask for nothing, and get it unchanged.
      for (const query of ["?form=", "?form=other", "?form=compact&form=x"])
        expect(
          (
            await app.inject({
              method: "GET",
              url: url + query,
              headers: { authorization },
            })
          ).body,
        ).toBe(response.body);
      const compact = await app.inject({
        method: "GET",
        url: `${url}?form=compact`,
        headers: { authorization },
      });
      expect(compact.statusCode).toBe(200);
      expect(compact.headers["cache-control"]).toBe("no-store");
      expect(compact.json().original).toBe(
        sourceLanguage === "en" ? "english" : undefined,
      );
      const read = ClipEvidenceTracksResponseSchema.parse(compact.json());
      expect(read).toStrictEqual(
        PublishedClipEvidenceTracksSchema.parse(response.json()),
      );
      expect(read.original).toBe(
        sourceLanguage === "en" ? read.english : undefined,
      );
      expect(
        (await app.inject({ method: "GET", url: `${url}?form=compact` }))
          .statusCode,
      ).toBe(401);
      const legacy = await app.inject({
        method: "GET",
        url: `/api/projects/${projectId}/transcripts/english/${youtubeVideoId}`,
        headers: { authorization },
      });
      expect(legacy.json()).toEqual({
        transcriptVersionId: manifest.id,
        transcript: english,
      });
    }
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/transcripts/clip-evidence/Unknown0001`,
          headers: { authorization },
        })
      ).statusCode,
    ).toBe(404);
  });

  it("edits only the signed-in profile and derives platform administrator from each authenticated actor", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const first = randomUUID();
    const second = randomUUID();
    let administrator = true;
    const app = createCloudApi({
      catalog,
      authenticate: async (request) => {
        const actor = await authenticateDevBearer(request);
        return actor.userId === first && administrator
          ? { ...actor, platformCapabilities: ["manage_language_services"] }
          : actor;
      },
    });
    apps.add(app);
    const headers = { authorization: `Bearer ${first}|fixture:profile-first` };
    const otherHeaders = {
      authorization: `Bearer ${second}|fixture:profile-second`,
    };
    const path = "/api/session/profile";
    const register = (
      headers: { authorization: string },
      displayName: string,
      handle: string,
    ) =>
      app.inject({
        method: "POST",
        url: "/api/session/register",
        headers,
        payload: { displayName, handle },
      });
    const patch = (payload: Record<string, unknown>, actorHeaders = headers) =>
      app.inject({
        method: "PATCH",
        url: path,
        headers: actorHeaders,
        payload,
      });
    const get = (actorHeaders = headers) =>
      app.inject({ method: "GET", url: path, headers: actorHeaders });
    expect((await app.inject({ method: "GET", url: path })).statusCode).toBe(
      401,
    );
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: path,
          payload: { displayName: "No" },
        })
      ).statusCode,
    ).toBe(401);
    expect((await get()).statusCode).toBe(404);
    expect((await patch({ displayName: "No" })).statusCode).toBe(404);
    const registered = await register(headers, "Original", "original_profile");
    expect(registered.statusCode).toBe(200);
    expect(registered.json()).not.toHaveProperty("platformAdministrator");
    expect(
      (await register(otherHeaders, "Private Other Name", "other_profile"))
        .statusCode,
    ).toBe(200);
    const firstProfile = SessionProfileSchema.parse((await get()).json());
    expect(firstProfile).toMatchObject({
      id: first,
      platformAdministrator: true,
      displayName: "Original",
      handle: "original_profile",
    });
    const otherProfile = SessionProfileSchema.parse(
      (await get(otherHeaders)).json(),
    );
    expect(otherProfile).toMatchObject({
      id: second,
      platformAdministrator: false,
    });
    const name = await patch({ displayName: "  New Name  " });
    expect(name.statusCode).toBe(200);
    expect(name.json()).toMatchObject({
      displayName: "New Name",
      handle: "original_profile",
      preferredLanguage: "en",
      platformAdministrator: true,
    });
    const handle = await patch({ handle: "@New_Name" });
    expect(handle.statusCode).toBe(200);
    expect(handle.json()).toMatchObject({
      displayName: "New Name",
      handle: "new_name",
    });
    const both = await patch({ handle: "NEW_NAME", displayName: "Final Name" });
    expect(both.statusCode).toBe(200);
    expect(both.json()).toMatchObject({
      displayName: "Final Name",
      handle: "new_name",
    });
    administrator = false;
    const language = await patch({ preferredLanguage: "ES_mx" });
    expect(language.statusCode).toBe(200);
    expect(language.json()).toMatchObject({
      preferredLanguage: "es-MX",
      displayName: "Final Name",
      handle: "new_name",
      platformAdministrator: false,
    });
    expect((await get()).json()).toEqual(language.json());
    const duplicate = await patch({
      handle: "@OTHER_PROFILE",
      displayName: "Must not change",
      preferredLanguage: "fr",
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toEqual({
      error: {
        code: "conflict",
        message: "That handle is already in use.",
        retryable: false,
      },
    });
    for (const acceptedHandle of ["ab", "jordan.okafor"]) {
      const accepted = await patch({ handle: acceptedHandle });
      expect(accepted.statusCode).toBe(200);
      expect(accepted.json()).toMatchObject({
        id: first,
        handle: acceptedHandle,
        displayName: "Final Name",
        platformAdministrator: false,
      });
    }
    const restored = await patch({ handle: "new_name" });
    expect(restored.statusCode).toBe(200);
    const restoredProfile = SessionProfileSchema.parse(restored.json());
    expect(restoredProfile).toEqual({
      ...language.json(),
      updatedAt: restoredProfile.updatedAt,
    });
    for (const invalidHandle of [
      "a",
      "a..b",
      "a".repeat(34),
      "bad-handle",
      null,
    ]) {
      const invalid = await patch({ handle: invalidHandle });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json()).toMatchObject({
        error: {
          code: "invalid_request",
          message: UserHandleValidationMessage,
        },
      });
    }
    for (const invalid of [
      {},
      { displayName: " " },
      { preferredLanguage: "not a language" },
      { displayName: "Spoof", userId: second },
      { displayName: "Spoof", platformAdministrator: true },
      {
        displayName: "Spoof",
        platformCapabilities: ["manage_language_services"],
      },
    ]) {
      expect((await patch(invalid)).statusCode).toBe(400);
    }
    expect(
      (
        await patch(
          { displayName: "Wrong" },
          { authorization: `Bearer ${first}|fixture:profile-second` },
        )
      ).statusCode,
    ).toBe(404);
    expect((await get()).json()).toEqual(restoredProfile);
    expect((await get(otherHeaders)).json()).toEqual(otherProfile);
    const ordinary = await patch(
      { displayName: "Other Updated" },
      otherHeaders,
    );
    expect(ordinary.statusCode).toBe(200);
    expect(ordinary.json()).toMatchObject({
      id: second,
      platformAdministrator: false,
    });
  });

  it("reuses a project-authorized Spanish derivative and freezes Romanian, English, and Spanish clip evidence", async () => {
    const database = await createApiTestDatabase();
    const store = new MemoryTranscriptObjectStore();
    const catalog = new SharedProjectCatalog(database, store);
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
    });
    apps.add(app);
    const userId = randomUUID();
    const authorization = `Bearer ${userId}|fixture:multilingual-owner`;
    await app.inject({
      method: "POST",
      url: "/api/session/register",
      headers: { authorization },
      payload: { displayName: "Multilingual Owner" },
    });
    const preference = await app.inject({
      method: "PATCH",
      url: "/api/session/profile",
      headers: { authorization },
      payload: { preferredLanguage: "es-MX" },
    });
    expect(preference.json()).toMatchObject({ preferredLanguage: "es-MX" });
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: "/api/session/profile",
          headers: { authorization },
          payload: { preferredLanguage: "not a language" },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/session/profile",
          headers: { authorization },
        })
      ).json(),
    ).toMatchObject({ preferredLanguage: "es-MX" });
    const projectResponse = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization },
      payload: { name: "Multilingual proof" },
    });
    const projectId = projectResponse.json<{ id: string }>().id;
    const actor = { userId, externalSubject: "fixture:multilingual-owner" };
    const video = await catalog.addVideo(actor, projectId, {
      youtubeVideoId: "Romanian001",
      canonicalUrl: "https://www.youtube.com/watch?v=Romanian001",
      title: "Romanian fixture",
      sourceLanguage: "ro",
    });
    const original = normalizeTranscriptFixture(multilingualFixture.original);
    const english = normalizeTranscriptFixture(multilingualFixture.english);
    const spanish = normalizeTranscriptFixture(multilingualFixture.spanish);
    const { id: baseVersionId } = await publishReadFixture(
      catalog,
      store,
      actor,
      projectId,
      video.id,
      english,
      "ro",
      original,
    );
    const evidenceUrl = `/api/projects/${projectId}/transcripts/clip-evidence/Romanian001`;
    const beforePreferred = await app.inject({
      method: "GET",
      url: evidenceUrl,
      headers: { authorization },
    });
    expect(beforePreferred.statusCode).toBe(200);
    expect(beforePreferred.headers["cache-control"]).toBe("no-store");
    expect(
      PublishedClipEvidenceTracksSchema.parse(beforePreferred.json()),
    ).toEqual({
      transcriptVersionId: baseVersionId,
      preferredLanguage: "es-MX",
      original,
      english,
    });
    /** A foreign video reads the same in the compact form, track by track. */
    const expectSameCompact = async (full: { json(): unknown }) => {
      const compact = await app.inject({
        method: "GET",
        url: `${evidenceUrl}?form=compact`,
        headers: { authorization },
      });
      expect(compact.json().original).toMatchObject({ track: original.track });
      expect(
        ClipEvidenceTracksResponseSchema.parse(compact.json()),
      ).toStrictEqual(PublishedClipEvidenceTracksSchema.parse(full.json()));
    };
    await expectSameCompact(beforePreferred);
    const readVersion = (headers = { authorization }) =>
      app.inject({
        method: "GET",
        url: evidenceUrl.replace("clip-evidence", "clip-evidence-version"),
        headers,
      });
    const matches = (
      evidence: { json(): unknown },
      version: { json(): unknown },
    ) =>
      isCurrentClipEvidence(
        PublishedClipEvidenceTracksSchema.parse(evidence.json()),
        ClipEvidenceVersionSchema.parse(version.json()),
      );
    const storeReads = vi.spyOn(store, "get");
    const versionBefore = await readVersion();
    expect(storeReads).not.toHaveBeenCalled();
    storeReads.mockRestore();
    expect(versionBefore.headers["cache-control"]).toBe("no-store");
    expect(matches(beforePreferred, versionBefore)).toBe(true);
    const legacy = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/transcripts/english/Romanian001`,
      headers: { authorization },
    });
    expect(legacy.statusCode).toBe(200);
    expect(legacy.json()).toEqual({
      transcriptVersionId: baseVersionId,
      transcript: english,
    });
    const identity = {
      projectId,
      catalogVideoId: video.id,
      baseTranscriptVersionId: baseVersionId,
      originalTrackId: original.track.id,
      originalContentSha256: original.track.contentSha256,
      targetLanguage: "es-MX",
      provider: spanish.track.provider,
      normalizationSchemaVersion: spanish.track.schemaVersion,
    };
    const published = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/videos/${video.id}/derived-translations/publish`,
      headers: { authorization },
      payload: {
        identity,
        idempotencyKey: `translation:${baseVersionId}:es`,
        transcript: spanish,
      },
    });
    expect(published.statusCode).toBe(201);
    expect(published.json()).toMatchObject({
      transcript: {
        track: {
          kind: "translation",
          language: "es",
          sourceTrackId: original.track.id,
        },
      },
    });
    const readPreferred = await app.inject({
      method: "GET",
      url: evidenceUrl,
      headers: { authorization },
    });
    expect(readPreferred.statusCode).toBe(200);
    expect(
      PublishedClipEvidenceTracksSchema.parse(readPreferred.json()),
    ).toEqual({
      transcriptVersionId: baseVersionId,
      preferredLanguage: "es-MX",
      original,
      english,
      preferred: spanish,
      preferredTranslationVersionId: published.json().manifest.id,
    });
    await expectSameCompact(readPreferred);
    // The base version is unchanged: only the translation tells them apart.
    const versionAfter = await readVersion();
    expect(versionAfter.json()).toEqual({
      transcriptVersionId: baseVersionId,
      preferredLanguage: "es-MX",
      translationVersionIds: [published.json().manifest.id],
    });
    expect(matches(beforePreferred, versionAfter)).toBe(false);
    expect(matches(readPreferred, versionAfter)).toBe(true);
    const viewerId = randomUUID();
    const viewerAuthorization = `Bearer ${viewerId}|fixture:multilingual-viewer`;
    const viewerVersion = () =>
      readVersion({ authorization: viewerAuthorization });
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/session/register",
          headers: { authorization: viewerAuthorization },
          payload: { displayName: "Multilingual Viewer" },
        })
      ).statusCode,
    ).toBe(200);
    const viewerRead = () =>
      app.inject({
        method: "GET",
        url: evidenceUrl,
        headers: { authorization: viewerAuthorization },
      });
    expect((await viewerRead()).statusCode).toBe(403);
    expect((await viewerVersion()).statusCode).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: evidenceUrl })).statusCode,
    ).toBe(401);
    await inviteAndAcceptFixtureMember(
      catalog,
      actor,
      projectId,
      viewerId,
      "viewer",
    );
    const viewer = await viewerRead();
    expect(viewer.statusCode).toBe(200);
    const viewerNow = await viewerVersion();
    expect(matches(viewer, viewerNow)).toBe(true);
    // Another member's preferred language is another publication.
    expect(matches(readPreferred, viewerNow)).toBe(false);
    expect(viewer.json()).toEqual({
      transcriptVersionId: baseVersionId,
      preferredLanguage: "en",
      original,
      english,
    });
    const member = (await catalog.listProjectMembers(actor, projectId)).find(
      (row) => row.userId === viewerId,
    )!;
    await catalog.removeMember(actor, projectId, viewerId, member.version);
    expect((await viewerRead()).statusCode).toBe(403);
    expect((await viewerVersion()).statusCode).toBe(403);
    const lookedUp = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/videos/${video.id}/derived-translations/lookup`,
      headers: { authorization },
      payload: { identity },
    });
    expect(lookedUp.statusCode).toBe(200);
    expect(lookedUp.json()).toMatchObject({
      manifest: { identity: { baseTranscriptVersionId: baseVersionId } },
    });
    const resolved = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/videos/${video.id}/derived-translations/resolve`,
      headers: { authorization },
      payload: {
        identity,
        idempotencyKey: `translation:${baseVersionId}:es:retry`,
      },
    });
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json()).toMatchObject({
      manifest: { identity: { baseTranscriptVersionId: baseVersionId } },
    });
    expect(
      (
        await database.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM transcript_translation_jobs",
        )
      ).rows[0]?.count,
    ).toBe("1");

    const missingIdentity = {
      ...identity,
      targetLanguage: "fr-CA",
    };
    const missingLookup = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/videos/${video.id}/derived-translations/lookup`,
      headers: { authorization },
      payload: { identity: missingIdentity },
    });
    expect(missingLookup.statusCode).toBe(204);
    expect(
      (
        await database.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM transcript_translation_jobs",
        )
      ).rows[0]?.count,
    ).toBe("1");
    expect(
      (
        await database.query<{ active_transcript_version_id: string }>(
          `SELECT active_transcript_version_id FROM project_videos
           WHERE project_id = $1 AND video_id = $2`,
          [projectId, video.id],
        )
      ).rows[0]?.active_transcript_version_id,
    ).toBe(baseVersionId);

    const languageEvidence = buildClipLanguageEvidence({
      original,
      english,
      preferred: spanish,
      startMs: 0,
      endMs: 4_000,
    });
    const clipPayload = {
      idempotencyKey: "queue:romanian-spanish",
      video: {
        youtubeVideoId: "Romanian001",
        canonicalUrl: "https://www.youtube.com/watch?v=Romanian001",
        title: "Romanian fixture",
        sourceLanguage: "ro",
      },
      selection: {
        trackId: spanish.track.id,
        transcriptVersion: spanish.track.version,
        firstSegmentId: spanish.segments[0]!.id,
        lastSegmentId: spanish.segments[1]!.id,
        transcriptStartMs: 0,
        transcriptEndMs: 4_000,
        exportStartMs: 0,
        exportEndMs: 4_000,
        text: spanish.segments.map((segment) => segment.text).join(" "),
        timingPrecision: "cue",
      },
      languageEvidence,
      notes: "Preserve all three languages.",
      tags: ["Multilingual"],
    };
    const rejected = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips`,
      headers: { authorization },
      payload: {
        ...clipPayload,
        idempotencyKey: "queue:missing-spanish",
        languageEvidence: {
          schemaVersion: 2,
          native: languageEvidence.native,
          english: languageEvidence.english,
        },
      },
    });
    expect(rejected.statusCode).toBe(422);
    const wrongTarget = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips`,
      headers: { authorization },
      payload: {
        ...clipPayload,
        idempotencyKey: "queue:wrong-spanish-target",
        languageEvidence: {
          ...languageEvidence,
          preferred: {
            ...languageEvidence.preferred,
            language: "fr",
          },
        },
      },
    });
    expect(wrongTarget.statusCode).toBe(422);
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM clip_candidates
           WHERE project_id = $1`,
          [projectId],
        )
      ).rows[0]?.count,
    ).toBe("0");
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM sync_events
           WHERE project_id = $1 AND event_type = 'clip_candidate.created'`,
          [projectId],
        )
      ).rows[0]?.count,
    ).toBe("0");
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM jobs
           WHERE project_id = $1 AND kind = 'export'`,
          [projectId],
        )
      ).rows[0]?.count,
    ).toBe("0");
    const created = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/clips`,
      headers: { authorization },
      payload: clipPayload,
    });
    expect(created.statusCode).toBe(201);
    const frozen = created.json<{
      id: string;
      languageEvidence: { preferred: { text: string } };
    }>();
    expect(frozen.languageEvidence).toEqual(languageEvidence);
    expect(
      (
        await database.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM clip_language_evidence WHERE clip_id = $1",
          [frozen.id],
        )
      ).rows[0]?.count,
    ).toBe("3");
    const hosted = {
      clip: {
        ...clipPayload,
        idempotencyKey: "hosted:romanian-spanish",
        selection: deriveTranscriptSelection({
          transcript: spanish,
          anchor: { segmentId: spanish.segments[0]!.id },
          focus: { segmentId: spanish.segments[1]!.id },
        }),
      },
      transcriptVersionId: baseVersionId,
      preferredTranslationVersionId: published.json().manifest.id as string,
    };
    const postHosted = (payload: unknown, auth = authorization) =>
      app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/clips/hosted`,
        headers: { authorization: auth },
        payload: payload as typeof hosted,
      });
    const writeCounts = async () =>
      (
        await database.query(`
        SELECT
          (SELECT count(*)::int FROM clip_candidates) AS clips,
          (SELECT count(*)::int FROM clip_language_evidence) AS evidence,
          (SELECT count(*)::int FROM clip_comments) AS comments,
          (SELECT count(*)::int FROM sync_events WHERE event_type = 'clip_candidate.created') AS events,
          (SELECT count(*)::int FROM jobs WHERE kind = 'export') AS exports
      `)
      ).rows[0];
    const beforeHosted = await writeCounts();
    expect(
      (await postHosted({ ...hosted, preferredLanguage: "es" })).statusCode,
    ).toBe(400);
    expect(
      (await postHosted({ ...hosted, transcriptVersionId: randomUUID() }))
        .statusCode,
    ).toBe(409);
    expect(
      (
        await postHosted({
          ...hosted,
          preferredTranslationVersionId: randomUUID(),
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await postHosted({
          ...hosted,
          clip: {
            ...hosted.clip,
            languageEvidence: {
              ...languageEvidence,
              english: {
                ...languageEvidence.english,
                text: "Different published text",
              },
            },
          },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await postHosted({
          ...hosted,
          clip: {
            ...hosted.clip,
            selection: {
              ...hosted.clip.selection,
              text: "Different selection",
            },
          },
        })
      ).statusCode,
    ).toBe(409);
    await inviteAndAcceptFixtureMember(
      catalog,
      actor,
      projectId,
      viewerId,
      "viewer",
    );
    expect((await postHosted(hosted, viewerAuthorization)).statusCode).toBe(
      403,
    );
    expect(await writeCounts()).toEqual(beforeHosted);
    const hostedCreated = await postHosted(hosted);
    expect(hostedCreated.statusCode).toBe(201);
    expect(hostedCreated.json()).toMatchObject({
      languageEvidence,
      selection: hosted.clip.selection,
      exportStatus: "not_requested",
    });
    const hostedId = hostedCreated.json().id;
    const afterHosted = await writeCounts();
    expect(afterHosted).toMatchObject({
      clips: 2,
      evidence: 6,
      events: 2,
      exports: 0,
    });
    expect((await postHosted(hosted)).json().id).toBe(hostedId);
    expect(
      (
        await postHosted({
          ...hosted,
          preferredTranslationVersionId: randomUUID(),
        })
      ).json().error.code,
    ).toBe("idempotency_conflict");
    expect(await writeCounts()).toEqual(afterHosted);
    await app.inject({
      method: "PATCH",
      url: "/api/session/profile",
      headers: { authorization },
      payload: { preferredLanguage: "en" },
    });
    expect(
      (
        await postHosted({
          ...hosted,
          clip: { ...hosted.clip, idempotencyKey: "hosted:stale-preference" },
        })
      ).statusCode,
    ).toBe(409);
    expect((await postHosted(hosted)).json().id).toBe(hostedId);
    const englishHosted = {
      transcriptVersionId: baseVersionId,
      clip: {
        ...hosted.clip,
        idempotencyKey: "hosted:romanian-english",
        selection: deriveTranscriptSelection({
          transcript: english,
          anchor: { segmentId: english.segments[0]!.id },
          focus: { segmentId: english.segments[1]!.id },
        }),
        languageEvidence: buildClipLanguageEvidence({
          original,
          english,
          startMs: 0,
          endMs: 4000,
        }),
      },
    };
    const englishCreated = await postHosted(englishHosted);
    expect(englishCreated.statusCode).toBe(201);
    expect(englishCreated.json().languageEvidence).toEqual(
      englishHosted.clip.languageEvidence,
    );
    // Capture Frame uses the Library item endpoint and the same pinned
    // publication transaction, including a clipped manual attachment.
    const postCapture = (payload: object, auth = authorization) =>
      app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/items`,
        headers: { authorization: auth },
        payload,
      });
    const capture = {
      kind: "clip",
      sourceId: video.id,
      publication: { transcriptVersionId: baseVersionId },
      clip: { ...englishHosted.clip, idempotencyKey: "capture:english" },
    };
    const beforeCapture = await writeCounts();
    expect(
      (await postCapture({ ...capture, sourceId: randomUUID() })).statusCode,
    ).toBe(404);
    expect((await postCapture(capture, viewerAuthorization)).statusCode).toBe(
      403,
    );
    expect(
      (
        await postCapture({
          ...capture,
          publication: { transcriptVersionId: randomUUID() },
        })
      ).statusCode,
    ).toBe(409);
    expect(await writeCounts()).toEqual(beforeCapture);
    const captureCreated = await postCapture(capture);
    expect(captureCreated.statusCode).toBe(201);
    expect(captureCreated.json()).toMatchObject({
      kind: "clip",
      sourceId: video.id,
      content: { startMs: 0, endMs: 4000 },
    });
    const bounds = {
      sourceStartMs: 500,
      sourceEndMs: 3500,
      exportStartMs: 500,
      exportEndMs: 3500,
    };
    const attachment = derivePlayerRangeTranscriptAttachment({
      transcript: english,
      ...bounds,
    })!;
    const manual = {
      ...capture,
      clip: {
        ...capture.clip,
        idempotencyKey: "capture:manual",
        selection: {
          selectionType: "player_time_range",
          origin: "manual_player",
          speechStatus: "speech",
          ...bounds,
          transcriptAttachment: attachment,
        },
        languageEvidence: buildClipLanguageEvidence({
          original,
          english,
          startMs: attachment.transcriptStartMs,
          endMs: attachment.transcriptEndMs,
        }),
      },
    };
    const beforeManual = await writeCounts();
    expect(
      (
        await postCapture({
          ...manual,
          clip: {
            ...manual.clip,
            selection: {
              ...manual.clip.selection,
              transcriptAttachment: {
                ...attachment,
                text: "fabricated evidence",
              },
            },
          },
        })
      ).statusCode,
    ).toBe(409);
    expect(await writeCounts()).toEqual(beforeManual);
    const manualCreated = await postCapture(manual);
    expect(manualCreated.statusCode).toBe(201);
    expect(manualCreated.json()).toMatchObject({
      kind: "clip",
      sourceId: video.id,
      content: { startMs: 500, endMs: 3500 },
    });
    expect((await postCapture(manual)).json().id).toBe(manualCreated.json().id);
    const afterEnglish = await writeCounts();
    const newBase = await publishReadFixture(
      catalog,
      store,
      actor,
      projectId,
      video.id,
      { ...english, track: { ...english.track, version: 2 } },
      "ro",
      { ...original, track: { ...original.track, version: 2 } },
    );
    expect(newBase.id).not.toBe(baseVersionId);
    expect(
      (
        await postHosted({
          ...englishHosted,
          clip: { ...englishHosted.clip, idempotencyKey: "hosted:stale-base" },
        })
      ).statusCode,
    ).toBe(409);
    expect((await postHosted(englishHosted)).json().id).toBe(
      englishCreated.json().id,
    );
    expect((await postHosted(hosted)).json().id).toBe(hostedId);
    expect(
      (
        await postCapture({
          ...capture,
          clip: { ...capture.clip, idempotencyKey: "capture:stale" },
        })
      ).statusCode,
    ).toBe(409);
    expect((await postCapture(capture)).json().id).toBe(
      captureCreated.json().id,
    );
    expect(await writeCounts()).toEqual(afterEnglish);
    const reloaded = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/clips/${frozen.id}`,
      headers: { authorization },
    });
    expect(reloaded.json().languageEvidence).toEqual(languageEvidence);
    const csv = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/clips.csv`,
      headers: { authorization },
    });
    expect(csv.body).toContain('"preferred_language","preferred_text"');
    expect(csv.body).toContain('"es","Este es un ejemplo rumano.');

    const outsiderId = randomUUID();
    const outsiderAuthorization = `Bearer ${outsiderId}|fixture:outsider`;
    await app.inject({
      method: "POST",
      url: "/api/session/register",
      headers: { authorization: outsiderAuthorization },
      payload: { displayName: "Outsider" },
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/videos/${video.id}/derived-translations/resolve`,
          headers: { authorization: outsiderAuthorization },
          payload: {
            identity,
            idempotencyKey: "outsider-discovery",
          },
        })
      ).statusCode,
    ).toBe(403);
    const outsiderLookup = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/videos/${video.id}/derived-translations/lookup`,
      headers: { authorization: outsiderAuthorization },
      payload: { identity },
    });
    expect(outsiderLookup.statusCode).toBe(403);
  });

  it("marks a video this project already holds in the batch check, whatever its transcription state (#776)", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
      videoMetadataProvider: {
        resolve: async (videoId) => {
          if (videoId === "GoneVideo01") throw new Error("fixture failure");
          return { videoId, title: `Fixture ${videoId}`, durationMs: 90_000 };
        },
      },
    });
    apps.add(app);
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:already-here",
    };
    await catalog.registerUser(actor, "Already Here", "already_here");
    const project = await catalog.createProject(actor, { name: "Holds it" });
    const other = await catalog.createProject(actor, { name: "Does not" });
    const post = (projectId: string, endpoint: string, payload: object) =>
      app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/${endpoint}`,
        headers: {
          authorization: `Bearer ${actor.userId}|${actor.externalSubject}`,
        },
        payload,
      });
    // Past one page of the shared lookup, so the last video needs a second.
    const inputs = [
      ...Array.from(
        { length: 26 },
        (_, index) => `NewVideo${String(index).padStart(3, "0")}`,
      ),
      "GoneVideo01",
      "WaitingVid1",
    ];
    const check = async (projectId: string, options: object = {}) => {
      const response = await post(projectId, "videos/preflight", {
        inputs,
        ...options,
      });
      expect(response.statusCode).toBe(200);
      return response
        .json<{
          items: { input: string; status: string; error?: { code: string } }[];
        }>()
        .items.filter((item) => item.error?.code === "already_in_project")
        .map((item) => [item.input, item.status]);
    };
    expect(await check(project.id)).toEqual([]);
    // A teammate adds one after the pick: it waits for transcription.
    const added = await post(project.id, "transcription-batches", {
      name: "Teammate batch",
      inputs: ["WaitingVid1"],
    });
    expect(added.statusCode).toBe(201);
    expect(added.json().items[0]).toMatchObject({ status: "ready" });
    await catalog.addVideo(actor, project.id, {
      youtubeVideoId: "GoneVideo01",
      canonicalUrl: "https://www.youtube.com/watch?v=GoneVideo01",
      title: "No longer on YouTube",
    });
    const here = [
      ["GoneVideo01", "metadata-failed"],
      ["WaitingVid1", "ready"],
    ];
    expect(await check(project.id)).toEqual(here);
    expect(await check(project.id, { sourcePolicy: "force-generate" })).toEqual(
      here,
    );
    // Another project's membership never leaks into this check.
    expect(await check(other.id)).toEqual([]);
    // Creating a batch keeps its own dispositions, so retries still work.
    const again = await post(project.id, "transcription-batches", {
      name: "Explicit retry",
      inputs: ["WaitingVid1"],
    });
    expect(again.json().items[0]).toMatchObject({ status: "ready" });
    expect(again.json().items[0].error).toBeUndefined();
  });

  it("normalizes a YouTube URL, resolves metadata, and persists the project video", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const metadataProvider: VideoMetadataProvider = {
      resolve: async (videoId) => ({
        videoId,
        title: "IFrame API demo",
        channel: "Google Developers",
        durationMs: 60_000,
        sourceLanguage: "en",
      }),
    };
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
      videoMetadataProvider: metadataProvider,
    });
    apps.add(app);
    const userId = randomUUID();
    const authorization = `Bearer ${userId}|fixture:video-resolver`;
    await app.inject({
      method: "POST",
      url: "/api/session/register",
      headers: { authorization },
      payload: { displayName: "Resolver User" },
    });
    const projectResponse = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization },
      payload: { name: "Resolved videos" },
    });
    const projectId = projectResponse.json<{ id: string }>().id;

    const resolved = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/videos/resolve`,
      headers: { authorization },
      payload: { url: "https://youtu.be/M7lc1UVf-VE?t=12" },
    });
    expect(resolved.statusCode).toBe(201);
    expect(resolved.json()).toMatchObject({
      youtubeVideoId: "M7lc1UVf-VE",
      canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
      title: "IFrame API demo",
      channel: "Google Developers",
      durationMs: 60_000,
      sourceLanguage: "en",
    });

    const localProcessing = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/local-processing`,
      headers: { authorization },
    });
    expect(localProcessing.statusCode).toBe(200);
    expect(localProcessing.json()).toMatchObject({
      policy: { state: "automatic", version: 1 },
      workload: {
        queuedJobs: 1,
        queuedKnownDurationMs: 60_000,
        unprocessedActiveVideoCount: 0,
      },
    });
    expect(
      (
        await database.query<{
          source_policy: string;
          processing_origin: string;
        }>(
          `SELECT b.source_policy, b.processing_origin
           FROM transcription_batch_items bi
           JOIN transcription_batches b ON b.id = bi.batch_id
           WHERE b.project_id = $1`,
          [projectId],
        )
      ).rows,
    ).toEqual([
      {
        source_policy: "captions-then-generate",
        processing_origin: "project_local",
      },
    ]);

    const listed = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/videos`,
      headers: { authorization },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toMatchObject([
      { youtubeVideoId: "M7lc1UVf-VE", title: "IFrame API demo" },
    ]);
  });

  it("bounds batch metadata calls and preserves input order despite a hung lookup", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const ids = Array.from({ length: 100 }, (_, index) =>
      index.toString(36).padStart(11, "a"),
    );
    const calls: string[] = [];
    let active = 0;
    let peak = 0;
    let aborted = false;
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
      videoMetadataProvider: {
        async resolve(videoId, signal) {
          calls.push(videoId);
          peak = Math.max(peak, ++active);
          try {
            if (videoId === ids[0]) {
              await new Promise<void>((resolve, reject) => {
                if (!signal) {
                  setTimeout(resolve, 100);
                  return;
                }
                signal.addEventListener(
                  "abort",
                  () => {
                    aborted = true;
                    reject(signal.reason);
                  },
                  { once: true },
                );
              });
            } else {
              await new Promise((resolve) => setTimeout(resolve, 150));
            }
            return { videoId, title: videoId, durationMs: 90_000 };
          } finally {
            active--;
          }
        },
      },
    });
    apps.add(app);
    const authorization = `Bearer ${randomUUID()}|fixture:bounded-batch-owner`;
    await app.inject({
      method: "POST",
      url: "/api/session/register",
      headers: { authorization },
      payload: { displayName: "Bounded Batch Owner" },
    });
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization },
      payload: { name: "Bounded batch project" },
    });
    const projectId = project.json<{ id: string }>().id;
    const inputs = [
      ...ids,
      `https://youtu.be/${ids[1]}`,
      "https://example.com/not-youtube",
    ];
    const startedAt = performance.now();
    const response = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/videos/preflight`,
      headers: { authorization },
      payload: { inputs },
    });
    const elapsedMs = performance.now() - startedAt;
    console.info("100-link generated preflight", {
      elapsedMs: Math.round(elapsedMs),
      peak,
      calls: calls.length,
      aborted,
    });
    expect(response.statusCode).toBe(200);
    expect(elapsedMs).toBeLessThan(5_000);
    expect(peak).toBe(8);
    expect(aborted).toBe(true);
    expect(calls).toEqual(ids);
    expect(active).toBe(0);
    const items = response.json().items;
    expect(items.map((item: { input: string }) => item.input)).toEqual(inputs);
    expect(items.map((item: { status: string }) => item.status)).toEqual([
      "metadata-failed",
      ...ids.slice(1).map(() => "ready"),
      "duplicate",
      "unsupported",
    ]);
    expect(items[ids.length].duplicateOfInputIndex).toBe(1);
  });

  it("treats altered, expired and foreign batch review IDs as fresh metadata lookups", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const resolve = vi.fn(async (videoId: string) => ({
      videoId,
      title: "Generated video",
      durationMs: 1000,
    }));
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
      videoMetadataProvider: { resolve },
    });
    apps.add(app);
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:review-owner",
    };
    const member = {
      userId: randomUUID(),
      externalSubject: "fixture:review-member",
    };
    await catalog.registerUser(actor, "Review Owner", "review_owner");
    await catalog.registerUser(member, "Review Member", "review_member");
    const project = await catalog.createProject(actor, {
      name: "Review fixture",
    });
    const other = await catalog.createProject(actor, { name: "Other fixture" });
    await inviteAndAcceptFixtureMember(
      catalog,
      actor,
      project.id,
      member.userId,
      "researcher",
    );
    const inputs = ["ReadyVideo1"];
    const post = (
      endpoint: string,
      body: object,
      projectId = project.id,
      who = actor,
    ) =>
      app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/${endpoint}`,
        headers: {
          authorization: `Bearer ${who.userId}|${who.externalSubject}`,
        },
        payload: body,
      });
    const review = await post("videos/preflight", { inputs });
    expect(review.statusCode).toBe(200);
    const reviewId = review.json().reviewId;
    expect(reviewId).toEqual(expect.any(String));
    const create = (
      overrides: object = {},
      projectId = project.id,
      who = actor,
    ) =>
      post(
        "transcription-batches",
        { name: "Review fixture", inputs, reviewId, ...overrides },
        projectId,
        who,
      );
    for (const attempt of [
      () => create({ inputs: ["OtherVideo1"] }),
      () => create({ transcriptionProfile: "alternate" }),
      () => create({}, other.id),
      () => create({}, project.id, member),
      () => create({ reviewId: randomUUID() }),
    ]) {
      resolve.mockClear();
      const result = await attempt();
      expect(result.statusCode, result.body).toBe(201);
      expect(resolve).toHaveBeenCalledTimes(1);
    }
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_001);
    try {
      resolve.mockClear();
      expect((await create()).statusCode).toBe(201);
      expect(resolve).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
    const memberReview = await post(
      "videos/preflight",
      { inputs },
      project.id,
      member,
    );
    expect(memberReview.statusCode).toBe(200);
    expect(memberReview.json().reviewId).toEqual(expect.any(String));
    const counts = async () =>
      (
        await database.query(
          "SELECT (SELECT count(*) FROM transcription_batches) AS batches, (SELECT count(*) FROM jobs) AS jobs",
        )
      ).rows;
    const before = await counts();
    await database.query(
      "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
      [project.id, member.userId],
    );
    expect(
      (
        await create(
          { reviewId: memberReview.json().reviewId },
          project.id,
          member,
        )
      ).statusCode,
    ).toBe(403);
    expect(await counts()).toEqual(before);
  });

  it("#1028 refuses a failed direct YouTube add before persistence and admits one retry", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const videoId = "R715Fixture";
    const canonicalUrl = "https://www.youtube.com/watch?v=" + videoId;
    let available = false;
    const resolved: string[] = [];
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
      videoMetadataProvider: {
        async resolve(id) {
          resolved.push(id);
          if (!available || id === "FailedVid01")
            throw new VideoMetadataLookupError(
              "http",
              "private-provider-response",
              503,
            );
          return {
            videoId: id,
            title: "Synthetic video",
            sourceLanguage: "en",
            durationMs: 90_000,
          };
        },
      },
    });
    apps.add(app);
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:r1028-owner",
    };
    await catalog.registerUser(actor, "R1028 Owner", "r1028_owner");
    const project = await catalog.createProject(actor, {
      name: "R1028 fixture",
    });
    const projectId = project.id;
    await confirmRightsBasis(catalog, actor, projectId);
    const authorization = `Bearer ${actor.userId}|${actor.externalSubject}`;
    const url = `/api/projects/${projectId}/transcription-batches`;
    const body = {
      name: "Immediate review",
      inputs: [canonicalUrl],
      directAdd: true,
      sourcePolicy: "prefer-existing",
      executionLocation: "local",
      priority: "normal",
      transcriptionExecutionPolicy: {
        schemaVersion: 1,
        execution: "local",
        fallback: "local",
      },
    };
    const submit = (payload: object) =>
      app.inject({
        method: "POST",
        url,
        headers: { authorization },
        payload,
      });
    const list = async () => {
      const response = await app.inject({
        method: "GET",
        url,
        headers: { authorization },
      });
      expect(response.statusCode).toBe(200);
      return response.json().batches;
    };
    const counts = async () => ({
      batches: (
        await database.query(
          "SELECT id FROM transcription_batches WHERE project_id=$1",
          [projectId],
        )
      ).rows.length,
      items: (
        await database.query(
          "SELECT bi.id FROM transcription_batch_items bi JOIN transcription_batches b ON b.id=bi.batch_id WHERE b.project_id=$1",
          [projectId],
        )
      ).rows.length,
      sources: (
        await database.query(
          "SELECT id FROM library_sources WHERE project_id=$1",
          [projectId],
        )
      ).rows.length,
      jobs: (
        await database.query(
          "SELECT id FROM jobs WHERE project_id=$1 AND kind='transcription'",
          [projectId],
        )
      ).rows.length,
    });
    expect(await counts()).toEqual({
      batches: 0,
      items: 0,
      sources: 0,
      jobs: 0,
    });
    const warnings: string[] = [];
    const warning = vi.spyOn(console, "warn").mockImplementation((entry) => {
      warnings.push(String(entry));
    });
    const refused = await submit(body).finally(() => warning.mockRestore());
    expect(warnings).toHaveLength(1);
    expect(JSON.parse(warnings[0]!)).toMatchObject({
      event: "youtube_metadata_lookup_failed",
      reason: "http",
      upstreamStatus: 503,
    });
    expect(warnings[0]).not.toContain("private-provider-response");
    expect(warnings[0]).not.toContain(canonicalUrl);
    // Assert DB state independently of the HTTP status; a 422 sent after
    // insert is still a defect.
    expect(
      await counts(),
      `HTTP ${refused.statusCode}: ${refused.body}`,
    ).toEqual({ batches: 0, items: 0, sources: 0, jobs: 0 });
    expect(await list()).toEqual([]);
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({
      error: { code: "direct_youtube_metadata_unavailable" },
    });
    expect(resolved).toEqual([videoId]);
    available = true;
    const retry = await submit(body);
    expect(retry.statusCode).toBe(201);
    const receipt = retry.json<CreateTranscriptionBatchResponse>();
    expect(receipt.items).toHaveLength(1);
    expect(receipt.items[0]).toMatchObject({
      status: "ready",
      canonicalUrl,
      youtubeVideoId: videoId,
    });
    expect(receipt.items[0]?.catalogVideoId).toBeTruthy();
    expect(receipt.items[0]?.jobId).toBeTruthy();
    expect(await counts()).toEqual({
      batches: 1,
      items: 1,
      sources: 1,
      jobs: 1,
    });
    expect(await list()).toEqual([
      expect.objectContaining({
        batch: expect.objectContaining({
          id: receipt.batch.id,
          name: "Immediate review",
        }),
      }),
    ]);
    expect(resolved).toEqual([videoId, videoId]);

    // Same literal name does NOT make a named submission a direct add.
    available = false;
    const bad = "FailedVid01";
    const named = await submit({
      name: "Immediate review",
      inputs: [bad],
      sourcePolicy: "prefer-existing",
      executionLocation: "local",
    });
    expect(named.statusCode).toBe(201);
    expect(named.json().items).toEqual([
      expect.objectContaining({
        input: bad,
        status: "metadata-failed",
        error: expect.objectContaining({ code: "metadata_lookup_failed" }),
      }),
    ]);
    const failure = {
      input: bad,
      status: "metadata-failed",
      state: "blocked",
      error: expect.objectContaining({ code: "metadata_lookup_failed" }),
    };
    const namedId = named.json<CreateTranscriptionBatchResponse>().batch.id;
    const detail = await app.inject({
      method: "GET",
      url: url + "/" + namedId,
      headers: { authorization },
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().items).toEqual([expect.objectContaining(failure)]);
    expect(await counts()).toEqual({
      batches: 2,
      items: 2,
      sources: 1,
      jobs: 1,
    });
    expect(await list()).toHaveLength(2);

    const preview = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/videos/preflight`,
      headers: { authorization },
      payload: {
        inputs: [bad],
        sourcePolicy: "prefer-existing",
        executionLocation: "local",
      },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({
      summary: { metadataFailed: 1 },
      items: [{ status: "metadata-failed" }],
    });

    const namedOther = await submit({
      name: "Explicit group",
      inputs: [bad],
      sourcePolicy: "prefer-existing",
    });
    expect(namedOther.statusCode).toBe(201);
    expect(namedOther.json().items).toEqual([expect.objectContaining(failure)]);
    const otherDetail = await app.inject({
      method: "GET",
      url:
        url +
        "/" +
        namedOther.json<CreateTranscriptionBatchResponse>().batch.id,
      headers: { authorization },
    });
    expect(otherDetail.statusCode).toBe(200);
    expect(otherDetail.json().items).toEqual([
      expect.objectContaining(failure),
    ]);

    const viewer = {
      userId: randomUUID(),
      externalSubject: "fixture:r1028-viewer",
    };
    await catalog.registerUser(viewer, "R1028 Viewer");
    await inviteAndAcceptFixtureMember(
      catalog,
      actor,
      projectId,
      viewer.userId,
      "viewer",
    );
    const lookupsBefore = resolved.length;
    const forbidden = await app.inject({
      method: "POST",
      url,
      headers: {
        authorization: `Bearer ${viewer.userId}|${viewer.externalSubject}`,
      },
      payload: { ...body, inputs: [bad] },
    });
    expect(forbidden.statusCode).toBe(403);
    for (const malformed of [
      { ...body, directAdd: false },
      { ...body, directAdd: "true" },
      { ...body, inputs: [bad, videoId] },
      { ...body, inputs: [] },
    ]) {
      expect((await submit(malformed)).statusCode).toBe(400);
    }
    expect(resolved).toHaveLength(lookupsBefore);
    expect(await counts()).toEqual({
      batches: 3,
      items: 3,
      sources: 1,
      jobs: 1,
    });

    available = true;
    const mixed = await submit({
      name: "Mixed group",
      inputs: ["ReadyVideo1", bad],
      sourcePolicy: "prefer-existing",
    });
    expect(mixed.statusCode).toBe(201);
    expect(mixed.json().items).toEqual([
      expect.objectContaining({
        status: "ready",
        youtubeVideoId: "ReadyVideo1",
        catalogVideoId: expect.any(String),
        jobId: expect.any(String),
      }),
      expect.objectContaining(failure),
    ]);
    const mixedDetail = await app.inject({
      method: "GET",
      url: url + "/" + mixed.json<CreateTranscriptionBatchResponse>().batch.id,
      headers: { authorization },
    });
    expect(mixedDetail.statusCode).toBe(200);
    expect(mixedDetail.json().items).toEqual(mixed.json().items);
    expect(await counts()).toEqual({
      batches: 4,
      items: 5,
      sources: 2,
      jobs: 2,
    });
    expect(await list()).toHaveLength(4);
  });

  it("admits one ordinary pasted YouTube URL without a review ID using server policy and one durable job", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const videoId = "R715Fixture";
    const canonicalUrl = "https://www.youtube.com/watch?v=" + videoId;
    const resolved: string[] = [];
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
      videoMetadataProvider: {
        resolve: async (id) => {
          resolved.push(id);
          await new Promise((resolve) => setTimeout(resolve, 600));
          return {
            videoId: id,
            title: "R715 synthetic",
            sourceLanguage: "en",
            durationMs: 90000,
          };
        },
      },
    });
    apps.add(app);
    const userId = randomUUID();
    const authorization = `Bearer ${userId}|fixture:r715-owner`;
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/session/register",
          headers: { authorization },
          payload: { displayName: "R715 Owner" },
        })
      ).statusCode,
    ).toBe(200);
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization },
      payload: { name: "Ordinary single-link" },
    });
    expect(project.statusCode).toBe(201);
    const projectId = project.json<{ id: string }>().id;
    await confirmRightsBasis(
      catalog,
      { userId, externalSubject: "fixture:r715-owner" },
      projectId,
    );
    const path = `/api/projects/${projectId}/transcription-batches`;
    const payload = {
      name: "Immediate review",
      inputs: [canonicalUrl],
      directAdd: true,
      sourcePolicy: "prefer-existing",
      executionLocation: "local",
      priority: "normal",
      transcriptionExecutionPolicy: {
        schemaVersion: 1,
        execution: "local",
        fallback: "local",
      },
    };
    const first = await app.inject({
      method: "POST",
      url: path,
      headers: { authorization },
      payload,
    });
    expect(first.statusCode).toBe(201);
    const receipt = first.json<CreateTranscriptionBatchResponse>();
    const sourceId = receipt.items[0]!.catalogVideoId;
    const jobId = receipt.items[0]!.jobId;
    expect(sourceId).toBeTruthy();
    expect(jobId).toBeTruthy();
    expect(receipt.items[0]).toMatchObject({
      canonicalUrl,
      youtubeVideoId: videoId,
    });
    expect(resolved).toEqual([videoId]);
    const second = await app.inject({
      method: "POST",
      url: path,
      headers: { authorization },
      payload: { ...payload, inputs: ["https://youtu.be/" + videoId] },
    });
    expect(second.statusCode).toBe(201);
    expect(
      second.json<CreateTranscriptionBatchResponse>().items[0],
    ).toMatchObject({ catalogVideoId: sourceId, jobId, canonicalUrl });
    const denied = await app.inject({
      method: "POST",
      url: path,
      headers: { authorization },
      payload: {
        ...payload,
        transcriptionExecutionPolicy: {
          schemaVersion: 1,
          execution: "cloud",
          providerId: "openai",
          fallback: "local",
        },
      },
    });
    expect(denied.statusCode).toBe(403);
    expect(
      (
        await database.query(
          "SELECT id FROM jobs WHERE project_id=$1 AND kind='transcription' AND payload->>'catalogVideoId'=$2",
          [projectId, sourceId],
        )
      ).rows,
    ).toEqual([{ id: jobId }]);
    expect(
      (
        await database.query(
          "SELECT id FROM library_sources WHERE project_id=$1 AND id=$2",
          [projectId, sourceId],
        )
      ).rows,
    ).toEqual([{ id: sourceId }]);
  });

  it("replays a named desktop batch submission without creating a duplicate", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const videoId = "R715Fixture";
    const canonicalUrl = "https://www.youtube.com/watch?v=" + videoId;
    const resolved: string[] = [];
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
      videoMetadataProvider: {
        resolve: async (id) => {
          resolved.push(id);
          return {
            videoId: id,
            title: "R715 synthetic",
            sourceLanguage: "en",
            durationMs: 90000,
          };
        },
      },
    });
    apps.add(app);
    const userId = randomUUID();
    const authorization = `Bearer ${userId}|fixture:r715-owner`;
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/session/register",
          headers: { authorization },
          payload: { displayName: "R715 Owner" },
        })
      ).statusCode,
    ).toBe(200);
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization },
      payload: { name: "Ordinary single-link" },
    });
    expect(project.statusCode).toBe(201);
    const projectId = project.json<{ id: string }>().id;
    const path = `/api/projects/${projectId}/transcription-batches`;
    const payload = {
      name: "Immediate review",
      inputs: [canonicalUrl],
      sourcePolicy: "prefer-existing",
      executionLocation: "local",
      priority: "normal",
      transcriptionExecutionPolicy: {
        schemaVersion: 1,
        execution: "local",
        fallback: "local",
      },
    };
    const submissionId = randomUUID();
    const submit = (body: object) =>
      app.inject({
        method: "POST",
        url: path,
        headers: { authorization },
        payload: body,
      });
    const first = await submit({ ...payload, submissionId });
    expect(first.statusCode).toBe(201);
    const providerCalls = [...resolved];
    const replay = await submit({
      ...payload,
      submissionId,
      reviewId: randomUUID(),
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.json().batch.id).toBe(first.json().batch.id);
    expect(replay.json().items).toEqual(first.json().items);
    expect(resolved).toEqual(providerCalls);
    const countBatches = async () =>
      (
        await database.query(
          "SELECT id FROM transcription_batches WHERE project_id=$1",
          [projectId],
        )
      ).rows.length;
    expect(await countBatches()).toBe(1);
    // Checking the same batch again can change the price it was shown.
    const repriced = await submit({
      ...payload,
      submissionId,
      acceptedEstimateMicros: 1_240_000,
    });
    expect(repriced.statusCode).toBe(201);
    expect(repriced.json().batch.id).toBe(first.json().batch.id);
    const changed = await submit({
      ...payload,
      name: "Different",
      submissionId,
    });
    expect(changed.statusCode).toBe(409);
    expect(await countBatches()).toBe(1);
    const fresh = await submit({ ...payload, submissionId: randomUUID() });
    expect(fresh.statusCode).toBe(201);
    expect(fresh.json().batch.id).not.toBe(first.json().batch.id);
    expect(await countBatches()).toBe(2);

    // A new API/catalog instance has no review cache or in-memory receipt.
    const restarted = createCloudApi({
      catalog: new SharedProjectCatalog(
        database,
        new MemoryTranscriptObjectStore(),
      ),
      authenticate: authenticateDevBearer,
      videoMetadataProvider: {
        resolve: async () => {
          throw new Error("Replay must not resolve provider metadata");
        },
      },
    });
    apps.add(restarted);
    const afterRestart = await restarted.inject({
      method: "POST",
      url: path,
      headers: { authorization },
      payload: { ...payload, submissionId },
    });
    expect(afterRestart.statusCode).toBe(201);
    expect(afterRestart.json().batch.id).toBe(first.json().batch.id);
    expect(await countBatches()).toBe(2);

    const member = {
      userId: randomUUID(),
      externalSubject: "fixture:976-member",
    };
    const owner = { userId, externalSubject: "fixture:r715-owner" };
    await catalog.registerUser(member, "Batch member");
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      projectId,
      member.userId,
      "editor",
    );
    const submitAsMember = () =>
      app.inject({
        method: "POST",
        url: path,
        headers: {
          authorization: `Bearer ${member.userId}|${member.externalSubject}`,
        },
        payload: { ...payload, submissionId },
      });
    const memberBatch = await submitAsMember();
    expect(memberBatch.statusCode).toBe(201);
    expect(memberBatch.json().batch.id).not.toBe(first.json().batch.id);
    expect(await countBatches()).toBe(3);
    const membership = (await catalog.listMembers(owner, projectId)).find(
      (row) => row.userId === member.userId,
    )!;
    await catalog.changeMemberRole(
      owner,
      projectId,
      member.userId,
      "viewer",
      membership.version,
    );
    expect((await submitAsMember()).statusCode).toBe(403);
    expect(await countBatches()).toBe(3);

    const otherProject = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization },
      payload: { name: "Another project" },
    });
    const otherId = otherProject.json<{ id: string }>().id;
    const elsewhere = await app.inject({
      method: "POST",
      url: `/api/projects/${otherId}/transcription-batches`,
      headers: { authorization },
      payload: { ...payload, submissionId },
    });
    expect(elsewhere.statusCode).toBe(201);
    expect(elsewhere.json().batch).toMatchObject({ projectId: otherId });
    expect(elsewhere.json().batch.id).not.toBe(first.json().batch.id);

    const together = { ...payload, submissionId: randomUUID() };
    const [left, right] = await Promise.all([
      submit(together),
      submit(together),
    ]);
    expect([left.statusCode, right.statusCode]).toEqual([201, 201]);
    expect(left.json().batch.id).toBe(right.json().batch.id);
    expect(await countBatches()).toBe(4);
  });

  it("preflights and persists a deduplicated required-project batch while reusing a shared transcript", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const resolved: string[] = [];
    const metadataProvider: VideoMetadataProvider = {
      resolve: async (videoId) => {
        resolved.push(videoId);
        if (videoId === "FailedVid01") throw new Error("fixture failure");
        return {
          videoId,
          title: `Fixture ${videoId}`,
          channel: "Fixture channel",
          durationMs: 90_000,
          sourceLanguage: "en",
        };
      },
    };
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
      videoMetadataProvider: metadataProvider,
    });
    apps.add(app);
    const userId = randomUUID();
    const authorization = `Bearer ${userId}|fixture:batch-owner`;
    await app.inject({
      method: "POST",
      url: "/api/session/register",
      headers: { authorization },
      payload: { displayName: "Batch Owner" },
    });
    const projectResponse = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization },
      payload: { name: "Batch project" },
    });
    const projectId = projectResponse.json<{ id: string }>().id;
    const existingVideo = await catalog.addVideo(
      { userId, externalSubject: "fixture:batch-owner" },
      projectId,
      {
        youtubeVideoId: "Existing001",
        canonicalUrl: "https://www.youtube.com/watch?v=Existing001",
        title: "Existing fixture",
      },
    );
    const transcriptVersionId = randomUUID();
    await database.query(
      `INSERT INTO transcript_versions
         (id, project_id, video_id, lineage_id, version, schema_version,
          source_language, target_language, timing_precision,
          manifest_object_key, manifest_sha256, finalized_at)
       VALUES ($1, $2, $3, $4, 1, 1, 'en', 'en', 'cue', $5, $6, now())`,
      [
        transcriptVersionId,
        projectId,
        existingVideo.id,
        randomUUID(),
        "fixture/manifest.json",
        "a".repeat(64),
      ],
    );
    await database.query(
      `UPDATE project_videos SET active_transcript_version_id = $1
       WHERE project_id = $2 AND video_id = $3`,
      [transcriptVersionId, projectId, existingVideo.id],
    );
    const inputs = [
      "https://youtu.be/Existing001",
      "ReadyVideo1",
      "RaceVideo01",
      "https://www.youtube.com/watch?v=ReadyVideo1&t=5",
      "https://example.com/not-youtube",
      "FailedVid01",
    ];

    const preflight = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/videos/preflight`,
      headers: { authorization },
      payload: { inputs, transcriptionProfile: "balanced" },
    });
    expect(preflight.statusCode).toBe(200);
    expect(preflight.json()).toMatchObject({
      limitMicros: null,
      paidEstimate: null,
      spending: { spentMicros: 0, heldMicros: 0, remainingMicros: null },
      summary: {
        total: 6,
        ready: 2,
        existingTranscripts: 1,
        duplicates: 1,
        unsupported: 1,
        metadataFailed: 1,
      },
      items: [
        {
          status: "existing-transcript",
          activeTranscriptVersionId: transcriptVersionId,
        },
        { status: "ready", processingNeed: "transcription" },
        { status: "ready", processingNeed: "transcription" },
        { status: "duplicate", duplicateOfInputIndex: 1 },
        { status: "unsupported" },
        { status: "metadata-failed" },
      ],
    });

    expect(resolved.sort()).toEqual([
      "FailedVid01",
      "RaceVideo01",
      "ReadyVideo1",
    ]);
    resolved.length = 0;
    expect(preflight.json().reviewId).toEqual(expect.any(String));

    const racedVideo = await catalog.addVideo(
      { userId, externalSubject: "fixture:batch-owner" },
      projectId,
      {
        youtubeVideoId: "RaceVideo01",
        canonicalUrl: "https://www.youtube.com/watch?v=RaceVideo01",
        title: "Raced shared transcript",
      },
    );
    const racedTranscriptVersionId = randomUUID();
    await database.query(
      `INSERT INTO transcript_versions
         (id, project_id, video_id, lineage_id, version, schema_version,
          source_language, target_language, timing_precision,
          manifest_object_key, manifest_sha256, finalized_at)
       VALUES ($1, $2, $3, $4, 1, 1, 'en', 'en', 'cue', $5, $6, now())`,
      [
        racedTranscriptVersionId,
        projectId,
        racedVideo.id,
        randomUUID(),
        "fixture/raced-manifest.json",
        "b".repeat(64),
      ],
    );
    await database.query(
      `UPDATE project_videos SET active_transcript_version_id = $1
       WHERE project_id = $2 AND video_id = $3`,
      [racedTranscriptVersionId, projectId, racedVideo.id],
    );

    const createPayload = {
      name: "Mixed fixture batch",
      reviewId: preflight.json().reviewId,
      inputs,
      transcriptionProfile: "balanced",
    };
    const admission = vi.spyOn(catalog, "createTranscriptionBatch");
    const created = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/transcription-batches`,
      headers: { authorization },
      payload: createPayload,
    });
    expect(created.statusCode).toBe(201);
    // Fresh state wins over reviewed provider metadata; failures are retried.
    expect(resolved).toEqual(["FailedVid01"]);
    // Assert the fresh API disposition before the catalog independently
    // reconciles active versions during transactional admission.
    expect(admission.mock.calls[0]?.[1].items[2]).toMatchObject({
      status: "existing-transcript",
      activeTranscriptVersionId: racedTranscriptVersionId,
    });
    expect(created.json()).toMatchObject({
      batch: {
        projectId,
        name: "Mixed fixture batch",
        transcriptionProfile: "balanced",
      },
      items: [
        { state: "ready_for_review", reviewStatus: "unreviewed" },
        { state: "queued", reviewStatus: "unreviewed" },
        {
          status: "existing-transcript",
          state: "ready_for_review",
          activeTranscriptVersionId: racedTranscriptVersionId,
        },
        { state: "canceled" },
        { state: "blocked" },
        { state: "blocked" },
      ],
    });
    const attribution = await database.query(
      `SELECT v.youtube_video_id, s.added_by, pv.added_by AS link_creator
       FROM library_sources s JOIN project_videos pv ON pv.project_id=s.project_id AND pv.video_id=s.id
       JOIN videos v ON v.id=pv.video_id WHERE s.project_id=$1 ORDER BY v.youtube_video_id`,
      [projectId],
    );
    expect(attribution.rows).toEqual(
      ["Existing001", "RaceVideo01", "ReadyVideo1"].map((youtube_video_id) => ({
        youtube_video_id,
        added_by: userId,
        link_creator: userId,
      })),
    );
    const batchId = created.json<{ batch: { id: string } }>().batch.id;
    const loaded = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/transcription-batches/${batchId}`,
      headers: { authorization },
    });
    expect(loaded.statusCode).toBe(200);
    expect(loaded.json()).toEqual(created.json());

    const listedBatches = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/transcription-batches`,
      headers: { authorization },
    });
    expect(listedBatches.json()).toMatchObject({
      batches: [
        {
          batch: { id: batchId, name: "Mixed fixture batch" },
          progress: {
            total: 6,
            queued: 1,
            active: 0,
            readyForReview: 2,
            blocked: 2,
            canceled: 1,
          },
        },
      ],
    });
    const reviewInbox = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/review-inbox`,
      headers: { authorization },
    });
    const reviewBody = reviewInbox.json<{
      items: { id: string; version: number; reviewStatus: string }[];
    }>();
    expect(reviewInbox.statusCode).toBe(200);
    expect(reviewBody.items).toHaveLength(2);
    expect(reviewBody.items[0]).toMatchObject({
      version: 1,
      reviewStatus: "unreviewed",
    });
    const reviewItem = reviewBody.items[0]!;
    const reviewing = await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}/review-inbox/${reviewItem.id}`,
      headers: { authorization },
      payload: { reviewStatus: "reviewing", expectedVersion: 1 },
    });
    expect(reviewing.json()).toMatchObject({
      id: reviewItem.id,
      version: 2,
      reviewStatus: "reviewing",
      batchName: "Mixed fixture batch",
    });
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/projects/${projectId}/review-inbox/${reviewItem.id}`,
          headers: { authorization },
          payload: { reviewStatus: "reviewed", expectedVersion: 1 },
        })
      ).statusCode,
    ).toBe(409);

    const detailUrl = `/api/projects/${projectId}/transcription-batches/${batchId}`;
    const readBatch = async () =>
      (
        await app.inject({
          method: "GET",
          url: detailUrl,
          headers: { authorization },
        })
      ).json();
    const readInbox = async () =>
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/review-inbox`,
          headers: { authorization },
        })
      ).json();
    const readySnapshot = async () => ({
      batch: await readBatch(),
      inbox: await readInbox(),
      receipts: (
        await database.query(
          "SELECT * FROM transcription_batch_item_cancel_commands WHERE item_id = $1",
          [reviewItem.id],
        )
      ).rows,
      links: (
        await database.query(
          "SELECT * FROM project_videos WHERE project_id = $1 ORDER BY video_id",
          [projectId],
        )
      ).rows,
    });
    const readyBefore = await readySnapshot();
    for (const expectedVersion of [1, 2]) {
      const denied = await app.inject({
        method: "POST",
        url: `${detailUrl}/items/${reviewItem.id}/cancel`,
        headers: { authorization },
        payload: {
          idempotencyKey: `ready-cancel-${expectedVersion}`,
          expectedVersion,
        },
      });
      expect(denied.statusCode).toBe(409);
      expect(await readySnapshot()).toEqual(readyBefore);
    }

    const repeated = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/transcription-batches`,
      headers: { authorization },
      payload: createPayload,
    });
    expect(repeated.statusCode).toBe(201);
    const jobs = await database.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM jobs WHERE kind = 'transcription'",
    );
    expect(jobs.rows[0]?.count).toBe("1");
    const queued = readyBefore.batch.items.find(
      (row: { state: string }) => row.state === "queued",
    )!;
    const queuedCancel = {
      method: "POST" as const,
      url: `${detailUrl}/items/${queued.id}/cancel`,
      headers: { authorization },
      payload: {
        idempotencyKey: "cancel-queued-with-sibling",
        expectedVersion: queued.version,
      },
    };
    const canceledQueued = await app.inject(queuedCancel);
    expect(canceledQueued.statusCode).toBe(200);
    expect(canceledQueued.json()).toMatchObject({
      outcome: "canceled",
      jobCancellationRequested: false,
    });
    expect((await app.inject(queuedCancel)).json()).toEqual(
      canceledQueued.json(),
    );
    const repeatedBody = repeated.json<{
      batch: { id: string; version: number };
      items: { id: string; state: string; jobId?: string }[];
    }>();
    const sibling = repeatedBody.items.find((row) => row.state === "queued")!;
    expect(sibling.jobId).toBe(queued.jobId);
    expect(
      (
        await database.query("SELECT state FROM jobs WHERE id = $1", [
          queued.jobId,
        ])
      ).rows,
    ).toEqual([{ state: "queued" }]);
    const blocked = readyBefore.batch.items.find(
      (row: { state: string }) => row.state === "blocked",
    )!;
    const canceledBlocked = await app.inject({
      method: "POST",
      url: `${detailUrl}/items/${blocked.id}/cancel`,
      headers: { authorization },
      payload: {
        idempotencyKey: "cancel-blocked-item",
        expectedVersion: blocked.version,
      },
    });
    expect(canceledBlocked.statusCode).toBe(200);
    expect(canceledBlocked.json()).toMatchObject({
      outcome: "canceled",
      item: { id: blocked.id, state: "canceled" },
      jobCancellationRequested: false,
    });
    const repeatedUrl = `/api/projects/${projectId}/transcription-batches/${repeatedBody.batch.id}`;
    const inboxBeforeBulk = await readInbox();
    const bulk = await app.inject({
      method: "POST",
      url: `${repeatedUrl}/control`,
      headers: { authorization },
      payload: {
        action: "cancel_all",
        expectedVersion: repeatedBody.batch.version,
      },
    });
    expect(bulk.statusCode).toBe(200);
    expect(bulk.json()).toMatchObject({
      progress: { readyForReview: 2, blocked: 0, canceled: 4, queued: 0 },
    });
    expect(
      bulk
        .json()
        .items.filter((row: { state: string }) => row.state !== "canceled"),
    ).toEqual(
      repeatedBody.items.filter((row) => row.state === "ready_for_review"),
    );
    expect(await readInbox()).toEqual(inboxBeforeBulk);

    const outsiderId = randomUUID();
    const outsiderAuthorization = `Bearer ${outsiderId}|fixture:batch-outsider`;
    await app.inject({
      method: "POST",
      url: "/api/session/register",
      headers: { authorization: outsiderAuthorization },
      payload: { displayName: "Outsider" },
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/videos/preflight`,
          headers: { authorization: outsiderAuthorization },
          payload: { inputs: ["ReadyVideo1"] },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/review-inbox`,
          headers: { authorization: outsiderAuthorization },
        })
      ).statusCode,
    ).toBe(403);
  });

  it.each(["cancel_all", "cancel_unstarted"] as const)(
    "retries only retained retryable failures after mixed batch %s",
    async (action) => {
      const database = await createApiTestDatabase();
      const catalog = new SharedProjectCatalog(
        database,
        new MemoryTranscriptObjectStore(),
      );
      const app = createCloudApi({
        catalog,
        authenticate: authenticateDevBearer,
        videoMetadataProvider: {
          async resolve(videoId) {
            return {
              videoId,
              title: videoId,
              durationMs: 90_000,
              sourceLanguage: "en",
            };
          },
        },
      });
      apps.add(app);
      const actor = {
        userId: randomUUID(),
        externalSubject: "fixture:mixed-retry",
      };
      const headers = {
        authorization: `Bearer ${actor.userId}|${actor.externalSubject}`,
      };
      await catalog.registerUser(actor, "Mixed retry owner");
      const project = await app.inject({
        method: "POST",
        url: "/api/projects",
        headers,
        payload: { name: "Mixed retry fixture" },
      });
      expect(project.statusCode).toBe(201);
      const projectId = project.json<{ id: string }>().id;
      const readyVideo = await catalog.addVideo(actor, projectId, {
        youtubeVideoId: "RetryReady1",
        canonicalUrl: "https://www.youtube.com/watch?v=RetryReady1",
        title: "Retained ready",
      });
      const versionId = randomUUID();
      await database.query(
        `INSERT INTO transcript_versions
          (id, project_id, video_id, lineage_id, version, schema_version,
           source_language, target_language, timing_precision,
           manifest_object_key, manifest_sha256, finalized_at)
         VALUES ($1, $2, $3, $4, 1, 1, 'en', 'en', 'cue', $5, $6, now())`,
        [
          versionId,
          projectId,
          readyVideo.id,
          randomUUID(),
          "fixture/manifest.json",
          "a".repeat(64),
        ],
      );
      await database.query(
        "UPDATE project_videos SET active_transcript_version_id = $1 WHERE project_id = $2 AND video_id = $3",
        [versionId, projectId, readyVideo.id],
      );
      const created = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/transcription-batches`,
        headers,
        payload: {
          name: "Mixed retry batch",
          inputs: ["RetryReady1", "RetryMix001", "RetryMix002", "RetryMix003"],
        },
      });
      expect(created.statusCode).toBe(201);
      const initial = created.json<CreateTranscriptionBatchResponse>();
      expect(initial.progress).toMatchObject({ readyForReview: 1, queued: 3 });
      const url = `/api/projects/${projectId}/transcription-batches/${initial.batch.id}`;
      const read = async () => {
        const response = await app.inject({ method: "GET", url, headers });
        expect(response.statusCode).toBe(200);
        return response.json<CreateTranscriptionBatchResponse>();
      };
      const control = (action: string, expectedVersion: number) =>
        app.inject({
          method: "POST",
          url: `${url}/control`,
          headers,
          payload: { action, expectedVersion },
        });
      const claim = () =>
        app.inject({
          method: "POST",
          url: "/api/transcription-jobs/claim",
          headers,
          payload: { executionLocation: "local", leaseSeconds: 30 },
        });
      for (const retryable of [true, false]) {
        const claimed = await claim();
        expect(claimed.statusCode).toBe(200);
        const { job, lease } = claimed.json<{
          job: { id: string };
          lease: { attempt: number };
        }>();
        expect(
          (
            await app.inject({
              method: "POST",
              url: `/api/transcription-jobs/${job.id}/fail`,
              headers,
              payload: {
                attempt: lease.attempt,
                code: "fixture_failure",
                message: "Fixture failure",
                retryable,
              },
            })
          ).statusCode,
        ).toBe(204);
      }
      const mixed = await read();
      expect(mixed.progress).toMatchObject({
        readyForReview: 1,
        failed: 2,
        retryableFailed: 1,
        queued: 1,
      });
      const canceled = await control(action, mixed.batch.version);
      expect(canceled.statusCode).toBe(200);
      const reopened = await read();
      expect(reopened).toEqual(canceled.json());
      expect(reopened.batch.dispatchStatus).toBe("canceled");
      expect(reopened.progress).toMatchObject({
        readyForReview: 1,
        failed: 2,
        retryableFailed: 1,
        queued: 0,
        canceled: 1,
      });
      expect(reopened.items.filter((row) => row.state !== "canceled")).toEqual(
        mixed.items.filter((row) => row.state !== "queued"),
      );
      const failed = reopened.items.find(
        (row) => row.state === "failed" && row.error?.retryable,
      )!;
      const canceledSibling = reopened.items.find(
        (row) => row.state === "canceled",
      )!;
      const inbox = async () =>
        (
          await app.inject({
            method: "GET",
            url: `/api/projects/${projectId}/review-inbox`,
            headers,
          })
        ).json();
      const inboxBefore = await inbox();
      expect((await control("resume", reopened.batch.version)).statusCode).toBe(
        409,
      );
      expect(
        (await control("pause_pending", reopened.batch.version)).statusCode,
      ).toBe(409);
      expect(
        (await control("retry_failed", reopened.batch.version - 1)).statusCode,
      ).toBe(409);
      expect(await read()).toEqual(reopened);
      expect((await claim()).statusCode).toBe(204);

      const retried = await control("retry_failed", reopened.batch.version);
      expect(retried.statusCode).toBe(200);
      const after = await read();
      expect(after).toEqual(retried.json());
      expect(after.batch.dispatchStatus).toBe("active");
      expect(after.progress).toMatchObject({
        readyForReview: 1,
        failed: 1,
        retryableFailed: 0,
        queued: 1,
        canceled: 1,
      });
      expect(after.items.filter((row) => row.id !== failed.id)).toEqual(
        reopened.items.filter((row) => row.id !== failed.id),
      );
      expect(after.items.find((row) => row.id === failed.id)).toMatchObject({
        state: "queued",
        jobId: failed.jobId,
      });
      expect(
        after.items.find((row) => row.id === failed.id)?.error,
      ).toBeUndefined();
      expect(await inbox()).toEqual(inboxBefore);
      expect(
        (
          await database.query("SELECT state FROM jobs WHERE id = $1", [
            canceledSibling.jobId,
          ])
        ).rows,
      ).toEqual([{ state: "canceled" }]);
      const next = await claim();
      expect(next.statusCode).toBe(200);
      expect(next.json()).toMatchObject({ job: { id: failed.jobId } });
      expect((await claim()).statusCode).toBe(204);
    },
  );

  it("uses the versioned source captions setting for omitted manual batch policy and preserves explicit choices", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const resolve = vi.fn(async (videoId: string) => ({
      videoId,
      title: `Fixture ${videoId}`,
      channel: "Fixture channel",
      durationMs: 90_000,
      sourceLanguage: "en",
    }));
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
      videoMetadataProvider: { resolve },
    });
    apps.add(app);
    const user = async (label: string) => {
      const actor = {
        userId: randomUUID(),
        externalSubject: `fixture:captions-${label}`,
      };
      await catalog.registerUser(actor, label);
      return {
        actor,
        headers: {
          authorization: `Bearer ${actor.userId}|${actor.externalSubject}`,
        },
      };
    };
    const owner = await user("owner");
    const administrator = await user("administrator");
    const editor = await user("editor");
    const researcher = await user("researcher");
    const viewer = await user("viewer");
    const outsider = await user("outsider");
    const project = await catalog.createProject(owner.actor, {
      name: "Captions fixture",
    });
    const other = await catalog.createProject(owner.actor, {
      name: "Other captions fixture",
    });
    for (const [member, role] of [
      [administrator, "administrator"],
      [editor, "editor"],
      [researcher, "researcher"],
      [viewer, "viewer"],
    ] as const) {
      await inviteAndAcceptFixtureMember(
        catalog,
        owner.actor,
        project.id,
        member.actor.userId,
        role,
      );
    }
    const settings = `/api/projects/${project.id}/settings/source-captions`;
    const read = (headers = owner.headers) =>
      app.inject({ method: "GET", url: settings, headers });
    const patch = (payload: object, headers = owner.headers) =>
      app.inject({ method: "PATCH", url: settings, headers, payload });
    const off = { preferred: false, expectedVersion: 1, idempotencyKey: "off" };
    const initial = { preferred: true, version: 1 };
    expect((await read()).json()).toEqual(initial);
    expect((await read(viewer.headers)).json()).toEqual(initial);
    expect((await read(outsider.headers)).statusCode).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: settings })).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ method: "PATCH", url: settings, payload: off }))
        .statusCode,
    ).toBe(401);
    expect((await patch(off, editor.headers)).statusCode).toBe(403);
    expect((await patch(off, researcher.headers)).statusCode).toBe(403);
    expect((await patch(off, viewer.headers)).statusCode).toBe(403);
    expect((await patch(off, outsider.headers)).statusCode).toBe(403);
    expect((await patch({ ...off, extra: true })).statusCode).toBe(400);
    expect((await patch({ ...off, expectedVersion: 0 })).statusCode).toBe(400);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/projects/not-a-uuid/settings/source-captions",
          headers: owner.headers,
        })
      ).statusCode,
    ).toBe(400);
    expect((await read()).json()).toEqual(initial);
    const videoId = "Existing001";
    const existing = await catalog.addVideo(owner.actor, project.id, {
      youtubeVideoId: videoId,
      canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
      title: "Existing fixture",
    });
    const transcriptVersionId = randomUUID();
    await database.query(
      `INSERT INTO transcript_versions
         (id, project_id, video_id, lineage_id, version, schema_version,
          source_language, target_language, timing_precision,
          manifest_object_key, manifest_sha256, finalized_at)
       VALUES ($1, $2, $3, $4, 1, 1, 'en', 'en', 'cue', $5, $6, now())`,
      [
        transcriptVersionId,
        project.id,
        existing.id,
        randomUUID(),
        "fixture/manifest.json",
        "a".repeat(64),
      ],
    );
    await database.query(
      `UPDATE project_videos SET active_transcript_version_id=$1 WHERE project_id=$2 AND video_id=$3`,
      [transcriptVersionId, project.id, existing.id],
    );
    const preflight = (
      payload: object = {},
      projectId = project.id,
      headers = owner.headers,
    ) =>
      app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/videos/preflight`,
        headers,
        payload: { inputs: [videoId], ...payload },
      });
    const create = (
      name: string,
      payload: object = {},
      projectId = project.id,
      headers = owner.headers,
    ) =>
      app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/transcription-batches`,
        headers,
        payload: { name, inputs: [videoId], ...payload },
      });
    const expectPreflight = async (
      response: Awaited<ReturnType<typeof preflight>>,
      policy: string,
      status: string,
    ) => {
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        options: { sourcePolicy: policy },
        items: [{ status }],
      });
    };
    await expectPreflight(
      await preflight(),
      "prefer-existing",
      "existing-transcript",
    );
    const before = await create("Default on");
    expect(before.statusCode).toBe(201);
    expect(before.json()).toMatchObject({
      batch: { sourcePolicy: "prefer-existing" },
      items: [
        {
          state: "ready_for_review",
          activeTranscriptVersionId: transcriptVersionId,
        },
      ],
    });
    const changed = await patch(off, administrator.headers);
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toMatchObject({
      preferred: false,
      version: 2,
      updatedBy: { userId: administrator.actor.userId },
      updatedAt: expect.any(String),
    });
    expect((await read()).json()).toEqual(changed.json());
    const stale = await patch({
      preferred: true,
      expectedVersion: 1,
      idempotencyKey: "stale",
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({
      error: {
        code: "stale_change",
        retryable: false,
        current: changed.json(),
      },
    });
    expect((await read()).json()).toEqual(changed.json());
    expect((await patch(off, administrator.headers)).json()).toEqual(
      changed.json(),
    );
    const rejectedReview = await create("Stale reviewed policy", {
      reviewedSourcePolicy: "prefer-existing",
    });
    expect(rejectedReview.statusCode).toBe(409);
    expect(rejectedReview.json().error.code).toBe(
      "batch_source_policy_changed",
    );
    expect(
      await catalog.listTranscriptionBatches(owner.actor, project.id),
    ).toMatchObject({
      batches: [{ batch: { id: before.json().batch.id } }],
    });
    expect(resolve).not.toHaveBeenCalled();
    const newVideoId = "NewCaptions";
    const listInputs = [videoId, newVideoId];
    const listPreflight = await preflight({ inputs: listInputs });
    expect(listPreflight.statusCode).toBe(200);
    expect(listPreflight.json()).toMatchObject({
      options: { sourcePolicy: "force-generate" },
      items: [{ status: "existing-transcript" }, { status: "ready" }],
    });
    const immediate = await create("Immediate review", { priority: "high" });
    expect(immediate.statusCode).toBe(201);
    expect(immediate.json()).toMatchObject({
      batch: { sourcePolicy: "force-generate", priority: "high" },
      items: [
        {
          state: "ready_for_review",
          catalogVideoId: existing.id,
          activeTranscriptVersionId: transcriptVersionId,
        },
      ],
    });
    expect(immediate.json().items[0]).not.toHaveProperty("jobId");
    await expectPreflight(
      await preflight({ sourcePolicy: "prefer-existing" }),
      "prefer-existing",
      "existing-transcript",
    );
    await expectPreflight(
      await preflight({ sourcePolicy: "captions-then-generate" }),
      "captions-then-generate",
      "existing-transcript",
    );
    await expectPreflight(
      await preflight({}, other.id),
      "prefer-existing",
      "ready",
    );
    expect((await preflight({}, project.id, outsider.headers)).statusCode).toBe(
      403,
    );
    expect(
      (await create("Forbidden", {}, project.id, outsider.headers)).statusCode,
    ).toBe(403);
    const forced = await create("Default off", {
      inputs: listInputs,
      reviewedSourcePolicy: "force-generate",
    });
    expect(forced.statusCode).toBe(201);
    expect(forced.json()).toMatchObject({
      batch: { sourcePolicy: "force-generate" },
      items: [
        {
          state: "ready_for_review",
          activeTranscriptVersionId: transcriptVersionId,
        },
        { state: "queued", status: "ready" },
      ],
    });
    expect(forced.json().items[0]).not.toHaveProperty("jobId");
    expect(
      (
        await database.query(
          "SELECT id FROM jobs WHERE project_id=$1 AND kind='transcription'",
          [project.id],
        )
      ).rows,
    ).toEqual([{ id: forced.json().items[1].jobId }]);
    const override = await create("Explicit reuse", {
      sourcePolicy: "prefer-existing",
      reviewedSourcePolicy: "prefer-existing",
    });
    expect(override.statusCode).toBe(201);
    expect(override.json()).toMatchObject({
      batch: { sourcePolicy: "prefer-existing" },
      items: [{ state: "ready_for_review" }],
    });
    const enabled = await patch({
      preferred: true,
      expectedVersion: 2,
      idempotencyKey: "on",
    });
    expect(enabled.statusCode).toBe(200);
    await expectPreflight(
      await preflight({ sourcePolicy: "force-generate" }),
      "force-generate",
      "ready",
    );
    const explicitForce = await create("Explicit force", {
      sourcePolicy: "force-generate",
    });
    expect(explicitForce.statusCode).toBe(201);
    expect(explicitForce.json()).toMatchObject({
      batch: { sourcePolicy: "force-generate" },
      items: [{ state: "queued" }],
    });
    const persisted = await database.query<{
      source_policy: string;
      job_policy: string;
    }>(
      `SELECT b.source_policy, j.payload->>'sourcePolicy' AS job_policy
       FROM transcription_batches b JOIN transcription_batch_items i ON i.batch_id=b.id
       JOIN jobs j ON j.id=i.job_id WHERE b.id=$1`,
      [forced.json().batch.id],
    );
    expect(persisted.rows).toEqual([
      { source_policy: "force-generate", job_policy: "force-generate" },
    ]);
    const historical = await app.inject({
      method: "GET",
      url: `/api/projects/${project.id}/transcription-batches/${before.json().batch.id}`,
      headers: owner.headers,
    });
    expect(historical.json()).toMatchObject({
      batch: { sourcePolicy: "prefer-existing" },
      items: [{ state: "ready_for_review" }],
    });
    const receipts = await database.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM project_settings_commands WHERE project_id=$1",
      [project.id],
    );
    expect(receipts.rows[0]?.count).toBe("2");
  });

  it("queues work when verified preflight rejects a stale active transcript pointer", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
      verifyActiveTranscriptArtifacts: true,
      videoMetadataProvider: {
        resolve: async (videoId) => ({
          videoId,
          title: "Fresh caption candidate",
          channel: "Fixture channel",
          sourceLanguage: "en",
        }),
      },
    });
    apps.add(app);
    const userId = randomUUID();
    const actor = {
      userId,
      externalSubject: "fixture:stale-transcript-owner",
    };
    const authorization = `Bearer ${userId}|${actor.externalSubject}`;
    await app.inject({
      method: "POST",
      url: "/api/session/register",
      headers: { authorization },
      payload: { displayName: "Stale Transcript Owner" },
    });
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization },
      payload: { name: "Stale transcript project" },
    });
    const projectId = project.json<{ id: string }>().id;
    const video = await catalog.addVideo(actor, projectId, {
      youtubeVideoId: "StaleCap001",
      canonicalUrl: "https://www.youtube.com/watch?v=StaleCap001",
      title: "Stale caption candidate",
    });
    const staleTranscriptVersionId = randomUUID();
    await database.query(
      `INSERT INTO transcript_versions
         (id, project_id, video_id, lineage_id, version, schema_version,
          source_language, target_language, timing_precision,
          manifest_object_key, manifest_sha256, finalized_at)
       VALUES ($1, $2, $3, $4, 1, 1, 'en', 'en', 'cue', $5, $6, now())`,
      [
        staleTranscriptVersionId,
        projectId,
        video.id,
        randomUUID(),
        "fixture/missing-manifest.json",
        "f".repeat(64),
      ],
    );
    await database.query(
      `UPDATE project_videos SET active_transcript_version_id = $1
       WHERE project_id = $2 AND video_id = $3`,
      [staleTranscriptVersionId, projectId, video.id],
    );

    const created = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/transcription-batches`,
      headers: { authorization },
      payload: {
        name: "Recover stale transcript",
        inputs: ["StaleCap001"],
        sourcePolicy: "captions-then-generate",
        transcriptionProfile: "caption-recovery",
      },
    });

    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      summary: { ready: 1, existingTranscripts: 0 },
      progress: { queued: 1, readyForReview: 0 },
      items: [
        {
          status: "ready",
          processingNeed: "transcription",
          state: "queued",
          catalogVideoId: video.id,
        },
      ],
    });
  });

  it("claims with an expiring lease, rejects stale workers, and persists the selected source plan", async () => {
    let currentTime = new Date("2026-08-01T12:00:00.000Z");
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
      () => new Date(currentTime),
    );
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
      videoMetadataProvider: {
        resolve: async (videoId) => ({
          videoId,
          title: "Lease fixture",
          sourceLanguage: "es",
        }),
      },
    });
    apps.add(app);
    const ownerId = randomUUID();
    const authorization = `Bearer ${ownerId}|fixture:lease-owner`;
    await app.inject({
      method: "POST",
      url: "/api/session/register",
      headers: { authorization },
      payload: { displayName: "Lease Owner" },
    });
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization },
      payload: { name: "Lease project" },
    });
    const projectId = project.json<{ id: string }>().id;
    const created = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/transcription-batches`,
      headers: { authorization },
      payload: { name: "Lease batch", inputs: ["ReadyVideo1"] },
    });
    const createdBody = created.json<{
      batch: { id: string };
      items: { jobId: string }[];
    }>();
    const jobId = createdBody.items[0]!.jobId;

    const firstClaim = await app.inject({
      method: "POST",
      url: "/api/transcription-jobs/claim",
      headers: { authorization },
      payload: { executionLocation: "local", leaseSeconds: 15 },
    });
    expect(firstClaim.statusCode).toBe(200);
    expect(firstClaim.json()).toMatchObject({
      job: { id: jobId, state: "claimed", attempt: 1 },
      lease: { workerId: ownerId, attempt: 1 },
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/transcription-jobs/claim",
          headers: { authorization },
          payload: { executionLocation: "local", leaseSeconds: 15 },
        })
      ).statusCode,
    ).toBe(204);

    const heartbeat = await app.inject({
      method: "POST",
      url: `/api/transcription-jobs/${jobId}/heartbeat`,
      headers: { authorization },
      payload: { attempt: 1, leaseSeconds: 15, stage: "resolving" },
    });
    expect(heartbeat.statusCode).toBe(200);
    expect(heartbeat.json()).toMatchObject({
      status: "active",
      lease: { jobId, workerId: ownerId, attempt: 1 },
    });
    const pausedAfterStart = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/transcription-batches/${createdBody.batch.id}/control`,
      headers: { authorization },
      payload: { action: "pause_pending", expectedVersion: 1 },
    });
    expect(pausedAfterStart.json()).toMatchObject({
      batch: { dispatchStatus: "paused", version: 2 },
      progress: { active: 1 },
    });
    currentTime = new Date(currentTime.getTime() + 16_000);
    const recovered = await app.inject({
      method: "POST",
      url: "/api/transcription-jobs/claim",
      headers: { authorization },
      payload: { executionLocation: "local", leaseSeconds: 30 },
    });
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json()).toMatchObject({
      job: { id: jobId, attempt: 2 },
      lease: { attempt: 2 },
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/transcription-jobs/${jobId}/heartbeat`,
          headers: { authorization },
          payload: { attempt: 1, leaseSeconds: 30, stage: "acquiring" },
        })
      ).statusCode,
    ).toBe(409);

    const outsiderId = randomUUID();
    const outsiderAuthorization = `Bearer ${outsiderId}|fixture:lease-outsider`;
    await app.inject({
      method: "POST",
      url: "/api/session/register",
      headers: { authorization: outsiderAuthorization },
      payload: { displayName: "Lease Outsider" },
    });
    const plan = {
      strategy: "caption",
      track: {
        id: "spanish-manual",
        language: "es",
        kind: "manual",
        translatable: true,
        downloadAccess: "available",
      },
      sourceLanguage: "es",
      targetLanguage: "en",
      requiresTranslation: true,
      reason: "manual-original-language",
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/transcription-jobs/${jobId}/source-plan`,
          headers: { authorization: outsiderAuthorization },
          payload: { attempt: 2, plan },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/transcription-jobs/${jobId}/source-plan`,
          headers: { authorization },
          payload: { attempt: 2, plan },
        })
      ).statusCode,
    ).toBe(204);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/transcription-jobs/${jobId}/heartbeat`,
          headers: { authorization },
          payload: { attempt: 2, leaseSeconds: 30, stage: "acquiring" },
        })
      ).statusCode,
    ).toBe(200);

    const batch = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/transcription-batches/${createdBody.batch.id}`,
      headers: { authorization },
    });
    expect(batch.json()).toMatchObject({
      items: [
        {
          attempt: 2,
          state: "acquiring",
          sourcePlan: plan,
          sourceResolvedAt: currentTime.toISOString(),
        },
      ],
    });

    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/transcription-jobs/${jobId}/fail`,
          headers: { authorization },
          payload: {
            attempt: 2,
            code: "caption_provider_unavailable",
            message: "The configured caption provider is unavailable.",
            retryable: true,
          },
        })
      ).statusCode,
    ).toBe(204);
    const failedBatch = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/transcription-batches/${createdBody.batch.id}`,
      headers: { authorization },
    });
    expect(failedBatch.json()).toMatchObject({
      items: [
        {
          state: "failed",
          error: {
            code: "caption_provider_unavailable",
            message: "The configured caption provider is unavailable.",
          },
        },
      ],
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/transcription-jobs/${jobId}/heartbeat`,
          headers: { authorization },
          payload: { attempt: 2, leaseSeconds: 30, stage: "acquiring" },
        })
      ).statusCode,
    ).toBe(403);
  });

  it("authorizes durable pause, resume, retry, and cancel-unstarted controls", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
      videoMetadataProvider: {
        resolve: async (videoId) => ({
          videoId,
          title: `Control fixture ${videoId}`,
          sourceLanguage: "en",
        }),
      },
    });
    apps.add(app);
    const ownerId = randomUUID();
    const authorization = `Bearer ${ownerId}|fixture:control-owner`;
    await app.inject({
      method: "POST",
      url: "/api/session/register",
      headers: { authorization },
      payload: { displayName: "Control Owner" },
    });
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization },
      payload: { name: "Controlled batch project" },
    });
    const projectId = project.json<{ id: string }>().id;
    const created = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/transcription-batches`,
      headers: { authorization },
      payload: {
        name: "Controlled batch",
        inputs: ["ControlVid1", "ControlVid2", "ControlVid3"],
      },
    });
    const createdBody = created.json<{
      batch: { id: string; version: number };
    }>();
    const controlUrl = `/api/projects/${projectId}/transcription-batches/${createdBody.batch.id}/control`;
    expect(created.json()).toMatchObject({
      batch: { dispatchStatus: "active", version: 1 },
      progress: { total: 3, queued: 3, active: 0 },
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/transcription-batches/${createdBody.batch.id}/archive`,
          headers: { authorization },
          payload: {
            idempotencyKey: "cannot-archive-live-batch",
            expectedVersion: 1,
          },
        })
      ).statusCode,
    ).toBe(409);

    const paused = await app.inject({
      method: "POST",
      url: controlUrl,
      headers: { authorization },
      payload: { action: "pause_pending", expectedVersion: 1 },
    });
    expect(paused.json()).toMatchObject({
      batch: { dispatchStatus: "paused", version: 2 },
      progress: { queued: 3 },
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/transcription-jobs/claim",
          headers: { authorization },
          payload: { executionLocation: "local", leaseSeconds: 30 },
        })
      ).statusCode,
    ).toBe(204);
    expect(
      (
        await app.inject({
          method: "POST",
          url: controlUrl,
          headers: { authorization },
          payload: { action: "resume", expectedVersion: 1 },
        })
      ).statusCode,
    ).toBe(409);

    const outsiderId = randomUUID();
    const outsiderAuthorization = `Bearer ${outsiderId}|fixture:control-outsider`;
    await app.inject({
      method: "POST",
      url: "/api/session/register",
      headers: { authorization: outsiderAuthorization },
      payload: { displayName: "Control Outsider" },
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: controlUrl,
          headers: { authorization: outsiderAuthorization },
          payload: { action: "resume", expectedVersion: 2 },
        })
      ).statusCode,
    ).toBe(403);

    const resumed = await app.inject({
      method: "POST",
      url: controlUrl,
      headers: { authorization },
      payload: { action: "resume", expectedVersion: 2 },
    });
    expect(resumed.json()).toMatchObject({
      batch: { dispatchStatus: "active", version: 3 },
    });

    for (const retryable of [true, false]) {
      const claim = await app.inject({
        method: "POST",
        url: "/api/transcription-jobs/claim",
        headers: { authorization },
        payload: { executionLocation: "local", leaseSeconds: 30 },
      });
      const claimed = claim.json<{
        job: { id: string };
        lease: { attempt: number };
      }>();
      expect(claim.statusCode).toBe(200);
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/transcription-jobs/${claimed.job.id}/fail`,
            headers: { authorization },
            payload: {
              attempt: claimed.lease.attempt,
              code: retryable ? "temporary_failure" : "unsupported_source",
              message: retryable
                ? "The provider is temporarily unavailable."
                : "This source cannot be processed.",
              retryable,
            },
          })
        ).statusCode,
      ).toBe(204);
    }

    const failedDetailUrl = `/api/projects/${projectId}/transcription-batches/${createdBody.batch.id}`;
    const failedDetail = await app.inject({
      method: "GET",
      url: failedDetailUrl,
      headers: { authorization },
    });
    const failedItems = failedDetail
      .json<{
        items: { id: string; state: string; version: number; jobId: string }[];
      }>()
      .items.filter((row) => row.state === "failed");
    expect(failedItems).toHaveLength(2);
    const failedSnapshot = async () => ({
      batch: (
        await app.inject({
          method: "GET",
          url: failedDetailUrl,
          headers: { authorization },
        })
      ).json(),
      jobs: (
        await database.query(
          "SELECT * FROM jobs WHERE project_id = $1 ORDER BY id",
          [projectId],
        )
      ).rows,
      receipts: (
        await database.query(
          "SELECT * FROM transcription_batch_item_cancel_commands WHERE project_id = $1",
          [projectId],
        )
      ).rows,
      requests: (
        await database.query(
          "SELECT * FROM transcription_job_cancel_requests WHERE project_id = $1",
          [projectId],
        )
      ).rows,
    });
    const failedBefore = await failedSnapshot();
    for (const row of failedItems) {
      expect(row.version).toBeGreaterThan(1);
      for (const expectedVersion of [1, row.version]) {
        const denied = await app.inject({
          method: "POST",
          url: `${failedDetailUrl}/items/${row.id}/cancel`,
          headers: { authorization },
          payload: {
            idempotencyKey: `failed-${row.id}-${expectedVersion}`,
            expectedVersion,
          },
        });
        expect(denied.statusCode).toBe(409);
        expect(await failedSnapshot()).toEqual(failedBefore);
      }
    }

    const retried = await app.inject({
      method: "POST",
      url: controlUrl,
      headers: { authorization },
      payload: { action: "retry_failed", expectedVersion: 3 },
    });
    const retriedBody = retried.json<{
      items: { state: string; error?: { retryable?: boolean } }[];
    }>();
    expect(retriedBody).toMatchObject({
      batch: { dispatchStatus: "active", version: 4 },
      progress: { queued: 2, failed: 1 },
    });
    expect(
      retriedBody.items.filter((item) => item.state === "queued"),
    ).toHaveLength(2);
    expect(
      retriedBody.items.find((item) => item.state === "failed")?.error,
    ).toMatchObject({ retryable: false });

    const retryClaim = await app.inject({
      method: "POST",
      url: "/api/transcription-jobs/claim",
      headers: { authorization },
      payload: { executionLocation: "local", leaseSeconds: 30 },
    });
    expect(retryClaim.statusCode).toBe(200);
    const retryClaimBody = retryClaim.json<{
      job: { id: string };
      lease: { attempt: number };
    }>();
    const canceled = await app.inject({
      method: "POST",
      url: controlUrl,
      headers: { authorization },
      payload: { action: "cancel_unstarted", expectedVersion: 4 },
    });
    expect(canceled.json()).toMatchObject({
      batch: { dispatchStatus: "canceled", version: 5 },
      progress: { active: 1, failed: 1, canceled: 1, queued: 0 },
    });
    const canceledBody = canceled.json<{
      batch: { version: number };
      items: { id: string; state: string; version: number }[];
    }>();
    const activeItem = canceledBody.items.find((item) =>
      [
        "resolving",
        "acquiring",
        "transcribing",
        "translating",
        "aligning",
        "uploading",
      ].includes(item.state),
    )!;
    const itemCancelUrl = `/api/projects/${projectId}/transcription-batches/${createdBody.batch.id}/items/${activeItem.id}/cancel`;
    const itemCancelCommand = {
      idempotencyKey: "control-active-item-cancel",
      expectedVersion: activeItem.version,
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: itemCancelUrl,
          headers: { authorization: outsiderAuthorization },
          payload: itemCancelCommand,
        })
      ).statusCode,
    ).toBe(403);
    const itemCanceled = await app.inject({
      method: "POST",
      url: itemCancelUrl,
      headers: { authorization },
      payload: itemCancelCommand,
    });
    expect(itemCanceled.statusCode).toBe(200);
    expect(itemCanceled.json()).toMatchObject({
      outcome: "canceling",
      jobCancellationRequested: true,
      item: { id: activeItem.id, state: "canceling" },
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: itemCancelUrl,
          headers: { authorization },
          payload: itemCancelCommand,
        })
      ).json(),
    ).toEqual(itemCanceled.json());
    const cancellationHeartbeat = await app.inject({
      method: "POST",
      url: `/api/transcription-jobs/${retryClaimBody.job.id}/heartbeat`,
      headers: { authorization },
      payload: {
        attempt: retryClaimBody.lease.attempt,
        leaseSeconds: 30,
        stage: "acquiring",
      },
    });
    expect(cancellationHeartbeat.json()).toMatchObject({
      status: "cancellation_requested",
    });
    const cancelAll = await app.inject({
      method: "POST",
      url: controlUrl,
      headers: { authorization },
      payload: { action: "cancel_all", expectedVersion: 5 },
    });
    expect(cancelAll.json()).toMatchObject({
      batch: { dispatchStatus: "canceled", version: 6 },
      progress: { canceled: 2, queued: 0, active: 0, failed: 1 },
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/transcription-jobs/claim",
          headers: { authorization },
          payload: { executionLocation: "local", leaseSeconds: 30 },
        })
      ).statusCode,
    ).toBe(204);

    const archiveUrl = `/api/projects/${projectId}/transcription-batches/${createdBody.batch.id}/archive`;
    const archiveCommand = {
      idempotencyKey: "archive-controlled-batch",
      expectedVersion: 6,
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: archiveUrl,
          headers: { authorization: outsiderAuthorization },
          payload: archiveCommand,
        })
      ).statusCode,
    ).toBe(403);
    const archiveDenied = await app.inject({
      method: "POST",
      url: archiveUrl,
      headers: { authorization },
      payload: archiveCommand,
    });
    expect(archiveDenied.statusCode).toBe(409);
    expect(
      cancelAll
        .json()
        .items.find((row: { state: string }) => row.state === "failed"),
    ).toEqual(
      canceled
        .json()
        .items.find((row: { state: string }) => row.state === "failed"),
    );
    expect(
      (
        await app.inject({
          method: "GET",
          url: failedDetailUrl,
          headers: { authorization },
        })
      ).json(),
    ).toEqual(cancelAll.json());

    const archiveCreated = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/transcription-batches`,
      headers: { authorization },
      payload: {
        name: "All canceled archive fixture",
        inputs: ["ArchiveVid1"],
      },
    });
    expect(archiveCreated.statusCode).toBe(201);
    const archiveBatch = archiveCreated.json<{
      batch: { id: string; version: number };
    }>().batch;
    const archiveDetailUrl = `/api/projects/${projectId}/transcription-batches/${archiveBatch.id}`;
    const archiveCanceled = await app.inject({
      method: "POST",
      url: `${archiveDetailUrl}/control`,
      headers: { authorization },
      payload: { action: "cancel_all", expectedVersion: archiveBatch.version },
    });
    expect(archiveCanceled.json()).toMatchObject({ progress: { canceled: 1 } });
    expect(
      (
        await app.inject({
          method: "POST",
          url: `${archiveDetailUrl}/control`,
          headers: { authorization },
          payload: {
            action: "retry_failed",
            expectedVersion: archiveCanceled.json().batch.version,
          },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: "GET",
          url: archiveDetailUrl,
          headers: { authorization },
        })
      ).json(),
    ).toEqual(archiveCanceled.json());
    const archiveRequest = {
      method: "POST" as const,
      url: `${archiveDetailUrl}/archive`,
      headers: { authorization },
      payload: {
        idempotencyKey: "archive-all-canceled",
        expectedVersion: archiveCanceled.json().batch.version,
      },
    };
    const archived = await app.inject(archiveRequest);
    expect(archived.statusCode).toBe(200);
    expect(archived.json()).toMatchObject({
      projectId,
      outcome: "archived",
      batch: {
        id: archiveBatch.id,
        archivedBy: ownerId,
        dispatchStatus: "canceled",
      },
    });
    expect((await app.inject(archiveRequest)).json()).toEqual(archived.json());
    const listed = (
      await app.inject({
        method: "GET",
        url: `/api/projects/${projectId}/transcription-batches`,
        headers: { authorization },
      })
    ).json<{ batches: { batch: { id: string } }[] }>();
    expect(
      listed.batches.some((entry) => entry.batch.id === archiveBatch.id),
    ).toBe(false);
    expect(
      listed.batches.some((entry) => entry.batch.id === createdBody.batch.id),
    ).toBe(true);
    expect(
      (
        await app.inject({
          method: "GET",
          url: archiveDetailUrl,
          headers: { authorization },
        })
      ).json(),
    ).toMatchObject({
      batch: { id: archiveBatch.id, archivedBy: ownerId },
      progress: { canceled: 1 },
    });

    const exactCreated = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/transcription-batches`,
      headers: { authorization },
      payload: { name: "Exact retry batch", inputs: ["ExactRetry1"] },
    });
    const exactCreatedBody = exactCreated.json<{
      batch: { id: string };
      items: { id: string; version: number }[];
    }>();
    const exactClaim = await app.inject({
      method: "POST",
      url: "/api/transcription-jobs/claim",
      headers: { authorization },
      payload: { executionLocation: "local", leaseSeconds: 30 },
    });
    const exactClaimBody = exactClaim.json<{
      job: { id: string };
      lease: { attempt: number };
    }>();
    expect(exactClaim.statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/transcription-jobs/${exactClaimBody.job.id}/fail`,
          headers: { authorization },
          payload: {
            attempt: exactClaimBody.lease.attempt,
            code: "temporary_caption_failure",
            message: "Caption provider was temporarily unavailable.",
            retryable: true,
          },
        })
      ).statusCode,
    ).toBe(204);
    const exactDetail = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/transcription-batches/${exactCreatedBody.batch.id}`,
      headers: { authorization },
    });
    const failedExactItem = exactDetail.json<{
      items: { id: string; state: string; version: number }[];
    }>().items[0]!;
    expect(failedExactItem.state).toBe("failed");
    const exactRetryUrl = `/api/projects/${projectId}/transcription-batches/${exactCreatedBody.batch.id}/items/${failedExactItem.id}/retry`;
    const exactRetryCommand = {
      idempotencyKey: "retry-exact-caption-item",
      expectedVersion: failedExactItem.version,
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: exactRetryUrl,
          headers: { authorization: outsiderAuthorization },
          payload: exactRetryCommand,
        })
      ).statusCode,
    ).toBe(403);
    const exactRetried = await app.inject({
      method: "POST",
      url: exactRetryUrl,
      headers: { authorization },
      payload: exactRetryCommand,
    });
    expect(exactRetried.statusCode).toBe(200);
    expect(exactRetried.json()).toMatchObject({
      projectId,
      batchId: exactCreatedBody.batch.id,
      outcome: "queued",
      item: { id: failedExactItem.id, state: "queued" },
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: exactRetryUrl,
          headers: { authorization },
          payload: exactRetryCommand,
        })
      ).json(),
    ).toEqual(exactRetried.json());
  });
});

describe("registered export-worker API", () => {
  it("enforces strict advertisements, owner-only heartbeat, and project membership availability", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
    });
    apps.add(app);
    const ownerId = randomUUID();
    const outsiderId = randomUUID();
    const ownerAuthorization = `Bearer ${ownerId}|fixture:worker-api-owner`;
    const outsiderAuthorization = `Bearer ${outsiderId}|fixture:worker-api-outsider`;
    for (const [authorization, displayName] of [
      [ownerAuthorization, "Worker owner"],
      [outsiderAuthorization, "Worker outsider"],
    ]) {
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/session/register",
            headers: { authorization },
            payload: { displayName },
          })
        ).statusCode,
      ).toBe(200);
    }
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: ownerAuthorization },
      payload: { name: "Worker availability" },
    });
    const projectId = project.json<{ id: string }>().id;
    const advertisement = currentExportWorkerAdvertisement({
      ffmpegVersion: "8.1.2",
      encoders: ["libx264", "libx265", "prores_ks", "mov_text", "srt"],
      muxers: ["mp4", "matroska", "mov"],
      filters: ["scale", "fps"],
    });
    const workerId = randomUUID();
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/export-workers/self",
          payload: {
            workerId,
            epoch: 1,
            capability: advertisement.capability,
            availability: {
              discovery: "canonical_only",
              availableRendererIds: ["h264_mp4"],
              unavailableRendererIds: ["hevc_mkv", "prores_mov"],
            },
          },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/export-workers/self",
          headers: { authorization: ownerAuthorization },
          payload: {
            workerId,
            epoch: 1,
            capability: advertisement.capability,
            availability: {
              discovery: "canonical_only",
              availableRendererIds: ["h264_mp4"],
              unavailableRendererIds: ["hevc_mkv", "prores_mov"],
            },
          },
        })
      ).statusCode,
    ).toBe(400);
    const registered = await app.inject({
      method: "PUT",
      url: "/api/export-workers/self",
      headers: { authorization: ownerAuthorization },
      payload: { workerId, epoch: 1, ...advertisement },
    });
    expect(registered.statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/export-workers/self/heartbeat",
          headers: { authorization: outsiderAuthorization },
          payload: { workerId, epoch: 1 },
        })
      ).statusCode,
    ).toBe(403);
    const availability = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/export-workers/availability`,
      headers: { authorization: ownerAuthorization },
      payload: { capability: advertisement.capability, rendererId: "h264_mp4" },
    });
    expect(availability.json()).toEqual({
      compatible: true,
      availableWorkerCount: 1,
    });
    expect(availability.json()).not.toHaveProperty("workers");
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/export-workers/availability`,
          headers: { authorization: outsiderAuthorization },
          payload: {
            capability: advertisement.capability,
            rendererId: "h264_mp4",
          },
        })
      ).statusCode,
    ).toBe(403);
  });
});

describe("logged export delivery API", () => {
  it("forwards the authenticated worker epoch and exact reservation generation/token", async () => {
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:delivery-api-owner",
    };
    const claimLoggedExportDelivery = vi.fn(async () => ({}));
    const acceptLoggedExportDelivery = vi.fn(async () => ({ accepted: true }));
    const reconcileLoggedExportSuccess = vi.fn(async () => ({ ok: true }));
    const reconcileLoggedExportFailure = vi.fn(async () => ({ failed: true }));
    const startLoggedExportExecution = vi.fn(async () => ({ started: true }));
    const heartbeatLoggedExportExecution = vi.fn(async () => ({ alive: true }));
    const getLoggedExportProgress = vi.fn(async () => ({ progress: true }));
    const createLoggedExportBatch = vi.fn(async () => ({ created: true }));
    const listLoggedExportBatches = vi.fn(async () => ({ batches: [] }));
    const getLoggedExportBatch = vi.fn(async () => ({ batch: true }));
    const reconcileLoggedExportCanceled = vi.fn(async () => ({
      canceled: true,
    }));
    const cancelLoggedExport = vi.fn(async () => ({ requested: true }));
    const retryLoggedExport = vi.fn(async () => ({ retried: true }));
    const listClipLibrary = vi.fn(async () => ({
      projectId: randomUUID(),
      entries: [],
      syncCursor: "0",
      fetchedAt: "2026-08-22T12:00:00.000Z",
    }));
    const listArtifactVersionHistory = vi.fn(async () => ({ versions: [] }));
    const getArtifactVersion = vi.fn(async () => ({ exact: true }));
    const catalog = {
      claimLoggedExportDelivery,
      acceptLoggedExportDelivery,
      reconcileLoggedExportSuccess,
      reconcileLoggedExportFailure,
      startLoggedExportExecution,
      heartbeatLoggedExportExecution,
      getLoggedExportProgress,
      createLoggedExportBatch,
      listLoggedExportBatches,
      getLoggedExportBatch,
      reconcileLoggedExportCanceled,
      cancelLoggedExport,
      retryLoggedExport,
      listClipLibrary,
      listArtifactVersionHistory,
      getArtifactVersion,
    } as unknown as SharedProjectCatalog;
    const app = createCloudApi({ catalog, authenticate: async () => actor });
    apps.add(app);
    const workerId = randomUUID();
    const deliveryId = randomUUID();
    const reservationToken = randomUUID();
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/export-deliveries/claim",
          payload: { workerId, workerEpoch: 4 },
        })
      ).json(),
    ).toEqual({});
    expect(claimLoggedExportDelivery).toHaveBeenCalledWith(actor, {
      workerId,
      workerEpoch: 4,
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/export-deliveries/accept",
          payload: {
            workerId,
            workerEpoch: 4,
            deliveryId,
            generation: 2,
          },
        })
      ).statusCode,
    ).toBe(400);
    const accepted = await app.inject({
      method: "POST",
      url: "/api/export-deliveries/accept",
      payload: {
        workerId,
        workerEpoch: 4,
        deliveryId,
        generation: 2,
        reservationToken,
      },
    });
    expect(accepted.json()).toEqual({ accepted: true });
    expect(acceptLoggedExportDelivery).toHaveBeenCalledWith(actor, {
      workerId,
      workerEpoch: 4,
      deliveryId,
      generation: 2,
      reservationToken,
    });
    const result = apiSuccessResultFixture();
    const reconciled = await app.inject({
      method: "POST",
      url: "/api/export-deliveries/reconcile-success",
      payload: {
        workerId,
        workerEpoch: 4,
        deliveryId,
        generation: 2,
        reservationToken,
        result,
      },
    });
    expect(reconciled.json()).toEqual({ ok: true });
    expect(reconcileLoggedExportSuccess).toHaveBeenCalledWith(actor, {
      workerId,
      workerEpoch: 4,
      deliveryId,
      generation: 2,
      reservationToken,
      result,
    });
    const failureResult = {
      schemaVersion: 1,
      requestId: result.requestId,
      jobId: result.jobId,
      projectId: result.projectId,
      clipId: result.clipId,
      error: { code: "provider_failed", message: "Provider failed." },
      attempt: 0,
      sourceCleanup: { lifecycle: "not_started" },
    };
    const failed = await app.inject({
      method: "POST",
      url: "/api/export-deliveries/reconcile-failure",
      payload: {
        workerId,
        workerEpoch: 4,
        deliveryId,
        generation: 2,
        reservationToken,
        result: failureResult,
      },
    });
    expect(failed.json()).toEqual({ failed: true });
    expect(reconcileLoggedExportFailure).toHaveBeenCalledWith(actor, {
      workerId,
      workerEpoch: 4,
      deliveryId,
      generation: 2,
      reservationToken,
      result: failureResult,
    });
    const executionId = randomUUID();
    const leaseToken = randomUUID();
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/export-deliveries/execution/start",
          payload: {
            workerId,
            workerEpoch: 4,
            deliveryId,
            generation: 2,
            reservationToken,
          },
        })
      ).json(),
    ).toEqual({ started: true });
    expect(startLoggedExportExecution).toHaveBeenCalledWith(actor, {
      workerId,
      workerEpoch: 4,
      deliveryId,
      generation: 2,
      reservationToken,
    });
    await app.inject({
      method: "POST",
      url: "/api/export-deliveries/execution/heartbeat",
      payload: {
        workerId,
        workerEpoch: 4,
        deliveryId,
        generation: 2,
        reservationToken,
        executionId,
        attempt: 1,
        leaseToken,
      },
    });
    expect(heartbeatLoggedExportExecution).toHaveBeenCalledWith(actor, {
      workerId,
      workerEpoch: 4,
      deliveryId,
      generation: 2,
      reservationToken,
      executionId,
      attempt: 1,
      leaseToken,
    });
    const progressProjectId = randomUUID();
    const progressRequestId = randomUUID();
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${progressProjectId}/export-requests/${progressRequestId}/progress`,
        })
      ).json(),
    ).toEqual({ progress: true });
    expect(getLoggedExportProgress).toHaveBeenCalledWith(
      actor,
      progressProjectId,
      progressRequestId,
    );
    const batchProjectId = randomUUID();
    const batchId = randomUUID();
    const preset = {
      presetVersion: 1,
      name: "Editing MP4",
      settings: {
        container: "mp4",
        videoCodec: "h264",
        videoRateControl: { mode: "crf", value: 20 },
        frameRate: "source",
        audioCodec: "aac",
        omitSubtitleFilesForConfirmedEnglish: false,
        embedEnglishSubtitleTrack: false,
      },
    };
    const batchCommand = {
      idempotencyKey: "api-batch-1",
      items: [0, 1].map((index) => ({
        clipId: randomUUID(),
        export: {
          idempotencyKey: `api-batch-item-${index}`,
          sourceLanguageClass: "confirmed_english",
          preset,
          sourceRights: sourceRightsForVideo(`M7-batch-${index}`),
        },
      })),
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${batchProjectId}/export-batches`,
          payload: batchCommand,
        })
      ).json(),
    ).toEqual({ created: true });
    expect(createLoggedExportBatch).toHaveBeenCalledWith(
      actor,
      batchProjectId,
      batchCommand,
    );
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${batchProjectId}/export-batches`,
        })
      ).json(),
    ).toEqual({ batches: [] });
    expect(listLoggedExportBatches).toHaveBeenCalledWith(actor, batchProjectId);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${batchProjectId}/export-batches/${batchId}`,
        })
      ).json(),
    ).toEqual({ batch: true });
    expect(getLoggedExportBatch).toHaveBeenCalledWith(
      actor,
      batchProjectId,
      batchId,
    );
    const historyClipId = randomUUID();
    const clipLibraryResponse = await app.inject({
      method: "GET",
      url: `/api/projects/${batchProjectId}/clip-library?limit=10&query=quote&completed=yes`,
    });
    expect(clipLibraryResponse.statusCode).toBe(200);
    expect(listClipLibrary).toHaveBeenCalledWith(actor, batchProjectId, {
      limit: 10,
      query: "quote",
      completed: "yes",
    });
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${batchProjectId}/clip-library?limit=1&clipId=${historyClipId}`,
        })
      ).statusCode,
    ).toBe(200);
    expect(listClipLibrary).toHaveBeenLastCalledWith(actor, batchProjectId, {
      limit: 1,
      clipId: historyClipId,
      completed: "any",
    });
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${batchProjectId}/clip-library?clipId=not-a-uuid`,
        })
      ).statusCode,
    ).toBe(400);

    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${batchProjectId}/clips/${historyClipId}/artifact-versions?limit=10`,
        })
      ).json(),
    ).toEqual({ versions: [] });
    expect(listArtifactVersionHistory).toHaveBeenCalledWith(
      actor,
      batchProjectId,
      historyClipId,
      { limit: 10 },
    );
    const artifactVersionId = randomUUID();
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${batchProjectId}/clips/${historyClipId}/artifact-versions/${artifactVersionId}`,
        })
      ).json(),
    ).toEqual({ exact: true });
    expect(getArtifactVersion).toHaveBeenCalledWith(
      actor,
      batchProjectId,
      historyClipId,
      artifactVersionId,
    );
    const canceledResult = {
      schemaVersion: 1,
      requestId: result.requestId,
      jobId: result.jobId,
      projectId: result.projectId,
      clipId: result.clipId,
      reason: "user_requested",
      attempt: 1,
      sourceCleanup: {
        lifecycle: "deleted",
        deletedAt: "2026-08-20T12:00:00.000Z",
      },
      executionId,
      executionAttempt: 1,
    };
    await app.inject({
      method: "POST",
      url: "/api/export-deliveries/reconcile-canceled",
      payload: {
        workerId,
        workerEpoch: 4,
        deliveryId,
        generation: 2,
        reservationToken,
        executionId,
        leaseToken,
        result: canceledResult,
      },
    });
    expect(reconcileLoggedExportCanceled).toHaveBeenCalledWith(actor, {
      workerId,
      workerEpoch: 4,
      deliveryId,
      generation: 2,
      reservationToken,
      executionId,
      leaseToken,
      result: canceledResult,
    });
    const projectId = randomUUID();
    const requestId = randomUUID();
    await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/export-requests/${requestId}/cancel`,
      payload: { idempotencyKey: "cancel-command-1" },
    });
    expect(cancelLoggedExport).toHaveBeenCalledWith(
      actor,
      projectId,
      requestId,
      {
        idempotencyKey: "cancel-command-1",
      },
    );
    const retried = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/export-requests/${requestId}/retry`,
      payload: { idempotencyKey: "retry-command-1" },
    });
    expect(retried.json()).toEqual({ retried: true });
    expect(retryLoggedExport).toHaveBeenCalledWith(
      actor,
      projectId,
      requestId,
      { idempotencyKey: "retry-command-1" },
    );
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/export-requests/${requestId}/retry`,
          payload: {
            idempotencyKey: "retry-command-2",
            preset: "caller replacement forbidden",
          },
        })
      ).statusCode,
    ).toBe(400);
  });

  it("286 renames a project through its own address and refuses a bad name", async () => {
    const app = createCloudApi({
      catalog: new SharedProjectCatalog(
        await createApiTestDatabase(),
        new MemoryTranscriptObjectStore(),
      ),
      authenticate: authenticateDevBearer,
    });
    apps.add(app);
    const user = async (label: string) => {
      const headers = {
        authorization: "Bearer " + randomUUID() + "|fixture:" + label,
      };
      await app.inject({
        method: "POST",
        url: "/api/session/register",
        headers,
        payload: { displayName: label },
      });
      return headers;
    };
    const owner = await user("286 owner");
    const outsider = await user("286 outsider");
    const { id } = (
      await app.inject({
        method: "POST",
        url: "/api/projects",
        headers: owner,
        payload: { name: "Before" },
      })
    ).json<{ id: string }>();
    const rename = (headers: Record<string, string>, body: object) =>
      app.inject({
        method: "PATCH",
        url: "/api/projects/" + id,
        headers,
        payload: { expectedVersion: 1, idempotencyKey: "rename", ...body },
      });
    for (const name of ["", "   ", "x".repeat(161), 7, undefined])
      expect((await rename(owner, { name })).statusCode).toBe(400);
    expect((await rename(owner, { name: "A", extra: 1 })).statusCode).toBe(400);
    expect((await rename(outsider, { name: "Theirs" })).statusCode).toBe(403);
    const done = await rename(owner, { name: "  After  " });
    expect(done.statusCode).toBe(200);
    expect(done.json()).toMatchObject({ id, name: "After", version: 2 });
    const home = await app.inject({
      method: "GET",
      url: "/api/projects",
      headers: owner,
    });
    expect(home.json()).toMatchObject([{ id, name: "After" }]);
  });

  it("735 saves, replays, reads and clears a Producer's project description", async () => {
    const catalog = new SharedProjectCatalog(
      await createApiTestDatabase(),
      new MemoryTranscriptObjectStore(),
    );
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
    });
    apps.add(app);
    const user = async (label: string) => {
      const actor = {
        userId: randomUUID(),
        externalSubject: "fixture:" + label,
      };
      await catalog.registerUser(actor, label);
      return actor;
    };
    const owner = await user("Owner");
    const producer = await user("Producer");
    const project = await catalog.createProject(owner, {
      name: "Description fixture",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      producer.userId,
      "administrator",
    );
    const headers = {
      authorization: `Bearer ${producer.userId}|${producer.externalSubject}`,
    };
    const path = `/api/projects/${project.id}`;
    const patch = (url: string, payload: object) =>
      app.inject({ method: "PATCH", url, headers, payload });
    const save = (payload: object) => patch(path + "/description", payload);
    const read = async () => {
      const response = await app.inject({
        method: "GET",
        url: "/api/projects",
        headers,
      });
      expect(response.statusCode).toBe(200);
      return response.json<ProjectSummary[]>()[0];
    };
    const { version } = await catalog.getProject(producer, project.id);
    const description = "x".repeat(2_000);
    const request = {
      description: `  ${description}\n`,
      expectedVersion: version,
      idempotencyKey: "save-description",
    };
    for (const invalid of [
      { description: undefined },
      { description: null },
      { description: "x".repeat(2_001) },
      { expectedVersion: 0 },
      { idempotencyKey: " " },
      { name: "Unexpected rename" },
    ]) {
      expect((await save({ ...request, ...invalid })).statusCode).toBe(400);
    }
    expect((await patch(path, request)).statusCode).toBe(400);
    const saved = await save(request);
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      id: project.id,
      name: project.name,
      description,
      version: version + 1,
    });
    expect(await read()).toEqual({
      ...saved.json(),
      // Never in a saved receipt (#980): read fresh every time.
      releaseRevision: 0,
      ownerDisplayName: "Owner",
    });
    const unchanged = await save({
      ...request,
      expectedVersion: version + 1,
      idempotencyKey: "unchanged-description",
    });
    expect(unchanged.statusCode).toBe(200);
    expect(unchanged.json()).toEqual(saved.json());
    const sameKey = await save({ ...request, description: "Different" });
    expect(sameKey.statusCode).toBe(409);
    expect(sameKey.json().error.code).toBe("idempotency_conflict");

    const rename = {
      name: "After rename",
      expectedVersion: version + 1,
      idempotencyKey: "rename-after-description",
    };
    const renamed = await patch(path, rename);
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({
      name: rename.name,
      description,
      version: version + 2,
    });
    const stale = await save({
      description: "Stale",
      expectedVersion: rename.expectedVersion,
      idempotencyKey: "stale-after-rename",
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe("conflict");

    const clear = {
      description: "",
      expectedVersion: version + 2,
      idempotencyKey: "clear-description",
    };
    const cleared = await save(clear);
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toMatchObject({
      name: rename.name,
      description: "",
      version: version + 3,
    });
    const replay = await save(request);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(saved.json());
    expect(await read()).toEqual({
      ...cleared.json(),
      releaseRevision: 0,
      ownerDisplayName: "Owner",
    });
  });

  async function createRoleAttributionFixture() {
    const database = await createApiTestDatabase();
    let now = new Date("2026-12-26T12:00:00Z");
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
      () => now,
    );
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
    });
    apps.add(app);
    const register = async (name: string) => {
      const actor = {
        userId: randomUUID(),
        externalSubject: `fixture:${name}`,
      };
      await catalog.registerUser(actor, name);
      return actor;
    };
    const owner = await register("Mira Chen");
    const producer = await register("Ravi Shah");
    const target = await register("Sam Villanueva");
    const { id } = await catalog.createProject(owner, { name: "Role notices" });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      id,
      producer.userId,
      "administrator",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      id,
      target.userId,
      "researcher",
    );
    const version = async (actor = target) =>
      (await catalog.getOwnMembership(actor, id)).version;
    const path = `/api/authoring/projects/${id}/my-role-changed-by`;
    const read = (
      actor: typeof target | undefined,
      generation: number,
      extra = "",
    ) =>
      app.inject({
        method: "GET",
        url: `${path}?membershipVersion=${generation}${extra}`,
        headers: actor
          ? { authorization: `Bearer ${actor.userId}|${actor.externalSubject}` }
          : {},
      });
    const expectName = async (
      generation: number,
      roleChangedBy: string | null,
    ) => {
      const response = await read(target, generation);
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("private, no-store");
      expect(response.json()).toEqual({ roleChangedBy });
    };
    return {
      database,
      catalog,
      register,
      owner,
      producer,
      target,
      id,
      version,
      read,
      expectName,
      setTime: (time: string) => {
        now = new Date(time);
      },
    };
  }

  it("returns the current role changer's name only to the affected member", async () => {
    const {
      database,
      catalog,
      register,
      owner,
      producer,
      target,
      id,
      version,
      read,
      expectName,
      setTime,
    } = await createRoleAttributionFixture();
    const outsider = await register("Lou Vega");
    const initial = await version();
    await expectName(initial, null);

    setTime("2026-12-26T12:01:00Z");
    await catalog.changeMemberRole(owner, id, target.userId, "viewer", initial);
    const first = await version();
    await expectName(first, "Mira Chen");

    const setRole = async (role: "viewer" | "researcher", key: string) =>
      catalog.updateProjectGovernance(producer, id, {
        expectedVersion: (await catalog.getProject(producer, id)).version,
        idempotencyKey: key,
        action: {
          type: "set_member_role",
          userId: target.userId,
          role,
          expectedMemberVersion: await version(),
        },
      });
    await setRole("viewer", "same-role-no-op");
    await expectName(first, "Mira Chen");
    // The second change happens at the same timestamp as the first.
    await setRole("researcher", "second-role-change");
    const second = await version();
    const { rows: changes } = await database.query(
      `SELECT actor_user_id, target_member_version FROM project_governance_audit_events
       WHERE project_id = $1 AND target_user_id = $2 AND event_type = 'member_role_changed'
       ORDER BY target_member_version`,
      [id, target.userId],
    );
    expect(changes).toEqual([
      { actor_user_id: owner.userId, target_member_version: first },
      { actor_user_id: producer.userId, target_member_version: second },
    ]);
    await expectName(second, "Ravi Shah");
    await expectName(first, null);

    expect((await read(owner, second)).json()).toEqual({ roleChangedBy: null });
    expect(
      (await read(owner, second, `&userId=${target.userId}`)).statusCode,
    ).toBe(400);
    expect((await read(outsider, second)).statusCode).toBe(403);
    expect(
      (
        await read(
          { ...target, externalSubject: outsider.externalSubject },
          second,
        )
      ).statusCode,
    ).toBe(403);
    expect((await read(undefined, second)).statusCode).toBe(401);
    expect((await read(target, 2_147_483_648)).statusCode).toBe(400);

    await database.query("UPDATE users SET display_name = $2 WHERE id = $1", [
      producer.userId,
      "   ",
    ]);
    await expectName(second, null);
    await database.query("UPDATE users SET display_name = $2 WHERE id = $1", [
      producer.userId,
      "Ravi Shah",
    ]);
    await catalog.removeMember(
      owner,
      id,
      producer.userId,
      await version(producer),
    );
    await expectName(second, null);
    await catalog.removeMember(owner, id, target.userId, second);
    expect((await read(target, second)).statusCode).toBe(403);
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      id,
      target.userId,
      "researcher",
    );
    await expectName(await version(), null);
  });

  it.each(["active", "archived", "restored", "tied", "transferred"] as const)(
    "backfills legacy role attribution when %s",
    async (scenario) => {
      const {
        database,
        catalog,
        owner,
        producer,
        target,
        id,
        version,
        expectName,
        setTime,
      } = await createRoleAttributionFixture();
      setTime("2026-12-26T12:01:00Z");
      await catalog.changeMemberRole(
        owner,
        id,
        target.userId,
        "viewer",
        await version(),
      );
      if (scenario !== "tied") setTime("2026-12-26T12:02:00Z");
      await catalog.changeMemberRole(
        producer,
        id,
        target.userId,
        "administrator",
        await version(),
      );
      if (scenario === "transferred") {
        setTime("2026-12-26T12:03:00Z");
        await catalog.transferOwnership(
          owner,
          id,
          target.userId,
          await version(owner),
          await version(),
        );
      }
      const beforeLifecycle = await catalog.getOwnMembership(target, id);
      const manager = scenario === "transferred" ? target : owner;
      const changeState = async (
        command: "archive" | "restore",
        time: string,
      ) => {
        setTime(time);
        await catalog.changeProjectState(manager, id, command, {
          expectedVersion: (await catalog.getProject(manager, id)).version,
          idempotencyKey: command,
        });
      };
      if (scenario !== "active") {
        await changeState("archive", "2026-12-26T12:04:00Z");
        if (scenario !== "archived") {
          await changeState("restore", "2026-12-26T12:05:00Z");
        }
      }
      const membership = await catalog.getOwnMembership(target, id);
      expect(membership.version).toBe(beforeLifecycle.version);
      expect(membership.role).toBe(beforeLifecycle.role);
      if (scenario !== "active")
        expect(membership.updatedAt).not.toBe(beforeLifecycle.updatedAt);

      // Recreate the pre-0119 schema with its populated audit history intact.
      await database.exec(`
        ALTER TABLE project_governance_audit_events DROP COLUMN target_member_version;
        DELETE FROM schema_migrations WHERE version = '0119_role_change_member_version';
      `);
      expect(await runCloudMigrations(database)).toEqual([
        "0119_role_change_member_version",
      ]);
      await expectName(
        membership.version,
        scenario === "tied" || scenario === "transferred" ? null : "Ravi Shah",
      );
    },
  );

  it("307 refuses removed open-join requests and exposes only live own admission epochs", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
    });
    apps.add(app);
    const user = async (label: string) => {
      const id = randomUUID();
      const headers = { authorization: "Bearer " + id + "|fixture:" + label };
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/session/register",
            headers,
            payload: { displayName: label },
          })
        ).statusCode,
      ).toBe(200);
      return { id, headers };
    };
    const owner = await user("307 owner");
    const target = await user("307 target");
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: owner.headers,
      payload: { name: "Open join fixture" },
    });
    expect(created.statusCode).toBe(201);
    const path = "/api/projects/" + created.json<{ id: string }>().id;
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: path + "/governance",
          headers: owner.headers,
          payload: {
            expectedVersion: 1,
            idempotencyKey: "open",
            action: {
              type: "set_visibility",
              visibility: "open_to_join",
              confirmOpenToJoin: true,
            },
          },
        })
      ).statusCode,
    ).toBe(200);
    const join = (key: string) =>
      app.inject({
        method: "POST",
        url: path + "/join",
        headers: target.headers,
        payload: { idempotencyKey: key },
      });
    const own = () =>
      app.inject({
        method: "GET",
        url: path + "/my-membership",
        headers: target.headers,
      });
    expect((await join("initial")).statusCode).toBe(200);
    const initial = (await own()).json<{
      membership: { version: number; admissionEpoch: number };
    }>().membership;
    expect(initial.admissionEpoch).toBe(1);
    expect(initial.version).toBeGreaterThan(0);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: path + "/members/" + target.id,
          headers: owner.headers,
          payload: { expectedVersion: initial.version },
        })
      ).statusCode,
    ).toBe(204);
    expect((await own()).statusCode).toBe(403);
    expect((await join("initial")).statusCode).toBe(404);
    expect((await join("new")).statusCode).toBe(404);
    const discover = await app.inject({
      method: "GET",
      url: "/api/projects/discover",
      headers: target.headers,
    });
    expect(discover.statusCode).toBe(200);
    expect(discover.json()).toEqual([]);
    await inviteAndAcceptHttpFixtureMember(
      fixtureHttpRequest(app, owner.headers),
      fixtureHttpRequest(app, target.headers),
      path,
      "editor",
    );
    expect((await own()).json()).toMatchObject({
      membership: {
        admissionEpoch: initial.version + 2,
        version: initial.version + 2,
        role: "editor",
      },
    });
    expect((await join("initial")).statusCode).toBe(409);
  });

  it("307 returns a scoped stale member conflict on both role-change routes", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
    });
    apps.add(app);
    const user = async (label: string) => {
      const id = randomUUID();
      const authorization = "Bearer " + id + "|fixture:" + label;
      const response = await app.inject({
        method: "POST",
        url: "/api/session/register",
        headers: { authorization },
        payload: { displayName: label },
      });
      expect(response.statusCode).toBe(200);
      return { id, authorization };
    };
    const owner = await user("Owner");
    const producer = await user("Producer");
    const target = await user("Target");
    const outsider = await user("Outsider");
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: owner.authorization },
      payload: { name: "307 conflict fixture" },
    });
    expect(created.statusCode).toBe(201);
    const projectId = created.json<{ id: string }>().id;
    const path = "/api/projects/" + projectId;
    const request = (identity: { authorization: string }) =>
      fixtureHttpRequest(app, { authorization: identity.authorization });
    await inviteAndAcceptHttpFixtureMember(
      request(owner),
      request(producer),
      path,
      "administrator",
    );
    await inviteAndAcceptHttpFixtureMember(
      request(owner),
      request(target),
      path,
      "researcher",
    );
    const project = await app.inject({
      method: "GET",
      url: "/api/projects",
      headers: { authorization: producer.authorization },
    });
    expect(project.statusCode).toBe(200);
    const expectedVersion = project
      .json<{ id: string; version: number }[]>()
      .find((row) => row.id === projectId)!.version;
    const beforeMember = await app.inject({
      method: "GET",
      url: path + "/my-membership",
      headers: { authorization: target.authorization },
    });
    expect(beforeMember.statusCode).toBe(200);
    const initialMemberVersion = beforeMember.json<{
      membership: { version: number };
    }>().membership.version;
    expect(initialMemberVersion).toBeGreaterThan(0);
    const patch = (
      identity: { authorization: string },
      role: string,
      expectedVersion: number,
    ) =>
      app.inject({
        method: "PATCH",
        url: path + "/members/" + target.id,
        headers: { authorization: identity.authorization },
        payload: { role, expectedVersion },
      });
    const governance = (
      identity: { authorization: string },
      role: string,
      key: string,
    ) =>
      app.inject({
        method: "PATCH",
        url: path + "/governance",
        headers: { authorization: identity.authorization },
        payload: {
          expectedVersion,
          idempotencyKey: key,
          action: {
            type: "set_member_role",
            userId: target.id,
            role,
            expectedMemberVersion: initialMemberVersion,
          },
        },
      });
    expect(
      (await patch(owner, "editor", initialMemberVersion)).statusCode,
    ).toBe(204);
    const before = await app.inject({
      method: "GET",
      url: "/api/projects",
      headers: { authorization: owner.authorization },
    });
    const eventsBefore = await app.inject({
      method: "GET",
      url: path + "/governance-events",
      headers: { authorization: owner.authorization },
    });
    for (const role of ["viewer", "editor"]) {
      for (const response of [
        await patch(producer, role, initialMemberVersion),
        await governance(producer, role, "stale-" + role),
      ]) {
        expect(response.statusCode).toBe(409);
        expect(response.json().error).toMatchObject({
          code: "stale_change",
          retryable: false,
        });
        expect(response.json().error.current).toEqual({
          projectId,
          userId: target.id,
          role: "editor",
          version: initialMemberVersion + 1,
        });
      }
    }
    for (const identity of [target, outsider]) {
      for (const response of [
        await patch(identity, "viewer", initialMemberVersion),
        await governance(identity, "viewer", "unauthorized"),
      ]) {
        expect(response.statusCode).toBe(403);
        expect(response.json().error).not.toHaveProperty("current");
      }
    }
    const roster = await app.inject({
      method: "GET",
      url: path + "/members",
      headers: { authorization: owner.authorization },
    });
    expect(roster.json()).toContainEqual(
      expect.objectContaining({
        userId: target.id,
        role: "editor",
        version: initialMemberVersion + 1,
      }),
    );
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/projects",
          headers: { authorization: owner.authorization },
        })
      ).json(),
    ).toEqual(before.json());
    expect(
      (
        await app.inject({
          method: "GET",
          url: path + "/governance-events",
          headers: { authorization: owner.authorization },
        })
      ).json(),
    ).toEqual(eventsBefore.json());
  });

  it("enforces unified Producer membership APIs and denies previously authenticated revoked members", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
    });
    apps.add(app);
    const user = async (label: string) => {
      const id = randomUUID();
      const authorization = "Bearer " + id + "|fixture:" + label;
      const response = await app.inject({
        method: "POST",
        url: "/api/session/register",
        headers: { authorization },
        payload: { displayName: label },
      });
      expect(response.statusCode).toBe(200);
      return { id, authorization };
    };
    const owner = await user("owner");
    const producer = await user("producer");
    const editor = await user("editor");
    const viewer = await user("viewer");
    const outsider = await user("outsider");
    const projectResponse = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: owner.authorization },
      payload: { name: "Member API fixture" },
    });
    expect(projectResponse.statusCode).toBe(201);
    const projectId = projectResponse.json<{ id: string }>().id;
    const base = "/api/projects/" + projectId + "/members";
    const request = (identity: { authorization: string }) =>
      fixtureHttpRequest(app, { authorization: identity.authorization });
    const projectPath = `/api/projects/${projectId}`;
    await inviteAndAcceptHttpFixtureMember(
      request(owner),
      request(producer),
      projectPath,
      "administrator",
    );
    await inviteAndAcceptHttpFixtureMember(
      request(producer),
      request(editor),
      projectPath,
      "editor",
    );
    await inviteAndAcceptHttpFixtureMember(
      request(producer),
      request(viewer),
      projectPath,
      "viewer",
    );
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/__operator/people",
          headers: { authorization: producer.authorization },
          payload: { action: "list", projectId },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "POST",
          url: base + "/transfer",
          headers: { authorization: producer.authorization },
          payload: {
            targetUserId: viewer.id,
            expectedOwnerVersion: 1,
            expectedTargetVersion: 1,
          },
        })
      ).statusCode,
    ).toBe(403);
    // Numbers come from one shared counter, so read them, never assume them.
    const versionOf = async (person: { id: string }) =>
      (
        await app.inject({
          method: "GET",
          url: base,
          headers: { authorization: owner.authorization },
        })
      )
        .json<{ userId: string; version: number }[]>()
        .find((row) => row.userId === person.id)!.version;
    const versions = {
      owner: await versionOf(owner),
      editor: await versionOf(editor),
      viewer: await versionOf(viewer),
    };
    // An account that predates the display-name migration still has access
    // and must not prevent the Owner from viewing the roster.
    await database.query("UPDATE users SET display_name = '' WHERE id = $1", [
      viewer.id,
    ]);
    const listed = await app.inject({
      method: "GET",
      url: base,
      headers: { authorization: owner.authorization },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toHaveLength(4);
    expect(listed.json<Record<string, unknown>[]>()[0]).not.toHaveProperty(
      "externalSubject",
    );
    expect(listed.json()[0]).toMatchObject({
      displayName: "owner",
      verifiedEmail: null,
    });
    expect(listed.json()).toContainEqual(
      expect.objectContaining({
        userId: viewer.id,
        role: "viewer",
        displayName: "Registered member",
      }),
    );
    for (const current of [editor, viewer, outsider]) {
      expect(
        (
          await app.inject({
            method: "GET",
            url: base,
            headers: { authorization: current.authorization },
          })
        ).statusCode,
      ).toBe(current === outsider ? 403 : 200);
      expect(
        (
          await app.inject({
            method: "PATCH",
            url: base + "/" + editor.id,
            headers: { authorization: current.authorization },
            payload: { role: "viewer", expectedVersion: versions.editor },
          })
        ).statusCode,
      ).toBe(403);
    }
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: base + "/" + viewer.id,
          headers: { authorization: producer.authorization },
          payload: { role: "administrator", expectedVersion: versions.viewer },
        })
      ).statusCode,
    ).toBe(204);
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: base + "/" + viewer.id,
          headers: { authorization: producer.authorization },
          payload: { role: "viewer", expectedVersion: versions.viewer },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: base + "/" + owner.id,
          headers: { authorization: producer.authorization },
          payload: { expectedVersion: versions.owner },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: base + "/" + editor.id,
          headers: { authorization: producer.authorization },
          payload: { expectedVersion: versions.editor },
        })
      ).statusCode,
    ).toBe(204);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/projects/" + projectId + "/videos",
          headers: { authorization: editor.authorization },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: base + "/transfer",
          headers: { authorization: owner.authorization },
          payload: {
            targetUserId: viewer.id,
            expectedOwnerVersion: versions.owner,
            expectedTargetVersion: await versionOf(viewer),
          },
        })
      ).statusCode,
    ).toBe(204);
    expect(
      (
        await app.inject({
          method: "GET",
          url: base,
          headers: { authorization: owner.authorization },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "GET",
          url: base,
          headers: { authorization: viewer.authorization },
        })
      ).statusCode,
    ).toBe(200);
    const otherProject = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: outsider.authorization },
      payload: { name: "Private other project" },
    });
    const otherId = otherProject.json<{ id: string }>().id;
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/projects/" + otherId + "/members",
          headers: { authorization: viewer.authorization },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/projects/" + otherId + "/members/transfer",
          headers: { authorization: owner.authorization },
          payload: {
            targetUserId: outsider.id,
            expectedOwnerVersion: 1,
            expectedTargetVersion: 1,
          },
        })
      ).statusCode,
    ).toBe(403);
  });

  it("rejects malformed membership commands and never trusts a body actor", async () => {
    const database = await createApiTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
    });
    apps.add(app);
    const user = async (label: string) => {
      const id = randomUUID();
      const authorization = "Bearer " + id + "|fixture:" + label;
      await app.inject({
        method: "POST",
        url: "/api/session/register",
        headers: { authorization },
        payload: { displayName: label },
      });
      return { id, authorization };
    };
    const owner = await user("owner");
    const viewer = await user("viewer");
    const outsider = await user("outsider");
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: owner.authorization },
      payload: { name: "Malformed member fixture" },
    });
    const projectId = project.json<{ id: string }>().id;
    const base = "/api/projects/" + projectId + "/members";
    expect(
      (
        await app.inject({
          method: "POST",
          url: base,
          headers: { authorization: owner.authorization },
          payload: { userId: viewer.id, role: "owner" },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: base,
          headers: { authorization: owner.authorization },
          payload: { userId: viewer.id, role: "viewer" },
        })
      ).statusCode,
    ).toBe(410);
    await inviteAndAcceptHttpFixtureMember(
      fixtureHttpRequest(app, { authorization: owner.authorization }),
      fixtureHttpRequest(app, { authorization: viewer.authorization }),
      `/api/projects/${projectId}`,
      "viewer",
    );
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: base + "/" + viewer.id,
          headers: { authorization: owner.authorization },
          payload: { role: "editor", expectedVersion: 0 },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: base + "/" + viewer.id,
          headers: { authorization: owner.authorization },
          payload: {},
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: base + "/transfer",
          headers: { authorization: owner.authorization },
          payload: {
            targetUserId: viewer.id,
            expectedOwnerVersion: 1,
          },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: base + "/" + owner.id,
          headers: { authorization: outsider.authorization },
          payload: {
            role: "viewer",
            expectedVersion: 1,
            actorId: owner.id,
            userId: owner.id,
          },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: base,
          headers: { authorization: outsider.authorization },
          payload: { userId: outsider.id, role: "editor" },
        })
      ).statusCode,
    ).toBe(410);
    expect(
      (
        await app.inject({
          method: "POST",
          url: base,
          headers: { authorization: owner.authorization },
          payload: { userId: randomUUID(), role: "viewer" },
        })
      ).statusCode,
    ).toBe(410);
    const members = await app.inject({
      method: "GET",
      url: base,
      headers: { authorization: owner.authorization },
    });
    expect(members.json()).toHaveLength(2);
    expect(
      (members.json<{ role: string }[]>() ?? [])
        .map((member) => member.role)
        .sort(),
    ).toEqual(["owner", "viewer"]);
  });
});

function apiSuccessResultFixture() {
  const at = "2026-08-20T12:00:00.000Z";
  const requestId = randomUUID();
  const packageIdentity = `clip-${requestId}`;
  const artifact = (role: string, digit: string) => ({
    role,
    packageIdentity,
    byteSize: 128,
    contentSha256: digit.repeat(64),
    sourceAttempt: 1,
    validatedAt: at,
  });
  return {
    schemaVersion: 1,
    requestId,
    jobId: randomUUID(),
    projectId: randomUUID(),
    clipId: randomUUID(),
    sourceLanguageClass: "confirmed_english",
    resolvedExportBounds: {
      startMs: 0,
      endMs: 1_000,
      sourceAttempt: 1,
      resolvedAt: at,
    },
    renderedMediaProvenance: {
      durationMs: 1_000,
      containerFormat: "mp4",
      videoCodec: "h264",
      audioCodec: "aac",
      ffprobeVersion: "8.1.2",
      ffmpegVersion: "8.1.2",
      verificationSchemaVersion: 1,
      settingsSha256: "a".repeat(64),
      observedProperties: {
        schemaVersion: 1,
        container: { formatNames: ["mp4"] },
        streamCounts: {
          total: 2,
          video: 1,
          audio: 1,
          subtitle: 0,
          data: 0,
          other: 0,
        },
        video: {
          codec: "h264",
          profile: "High",
          pixelFormat: "yuv420p",
          width: 1_920,
          height: 1_080,
          sampleAspectRatio: { numerator: 1, denominator: 1 },
          displayAspectRatio: { numerator: 16, denominator: 9 },
          averageFrameRate: { numerator: 30, denominator: 1 },
        },
        audio: {
          codec: "aac",
          sampleRate: 48_000,
          channels: 2,
          channelLayout: "stereo",
        },
        durationMs: 1_000,
        ffprobeVersion: "8.1.2",
      },
      sourceAttempt: 1,
      validatedAt: at,
    },
    thumbnailProvenance: {
      extractionTimeMs: 500,
      width: 640,
      height: 360,
      sourceAttempt: 1,
      validatedAt: at,
    },
    subtitleOmissionProvenance: {
      policy: "confirmed_english_user_setting",
      sourceAttempt: 1,
      validatedAt: at,
    },
    artifacts: [
      artifact("clip_metadata_json", "1"),
      artifact("manifest_json", "2"),
      artifact("thumbnail_jpg", "3"),
      artifact("video_mp4", "4"),
    ],
  };
}

describe("project release API", () => {
  it("shares search allowance with source search, rejects non-Producers and links before spending, and resolves writes on the server", async () => {
    const database = await createApiTestDatabase();
    const now = new Date("2026-12-26T00:00:00Z");
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
      () => now,
    );
    const owner = {
      userId: randomUUID(),
      externalSubject: "fixture:release-owner",
    };
    const viewer = {
      userId: randomUUID(),
      externalSubject: "fixture:release-viewer",
    };
    const outsider = {
      userId: randomUUID(),
      externalSubject: "fixture:release-outsider",
    };
    for (const [actor, name] of [
      [owner, "Owner"],
      [viewer, "Viewer"],
      [outsider, "Outsider"],
    ] as const)
      await catalog.registerUser(actor, name);
    const project = await catalog.createProject(owner, {
      name: "Release API fixture",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      viewer.userId,
      "viewer",
    );
    const video = {
      videoId: "M7lc1UVf-VE",
      title: "Server-only title",
      publishedAt: "2026-10-01T00:00:00.000Z",
      metadataFetchedAt: now.toISOString(),
    };
    const budget = new SqlYouTubeSearchBudget(
      asCloudDatabase(database),
      "fixture-release",
      2,
      () => now,
    );
    const search = vi.fn<SourceSearchProvider["search"]>(async () => ({
      candidates: [],
    }));
    const resolveMany = vi.fn(
      async (_ids: readonly string[]) => new Map([[video.videoId, video]]),
    );
    let current = owner;
    const app = createCloudApi({
      catalog,
      authenticate: async () => current,
      youtubeSearchBudget: budget,
      sourceSearchProviders: { youtube: { provider: "youtube", search } },
      releaseVideoProvider: { resolveMany },
    });
    apps.add(app);
    const post = (path: string, payload: object) =>
      app.inject({
        method: "POST",
        url: `/api/projects/${project.id}/${path}`,
        payload,
      });
    const read = () =>
      app.inject({ method: "GET", url: `/api/projects/${project.id}/release` });
    const mark = {
      expectedRevision: 0,
      idempotencyKey: "mark",
      videoId: video.videoId,
    };
    for (const actor of [viewer, outsider]) {
      current = actor;
      for (const [path, payload] of [
        ["release/search", { query: "fixture video" }],
        ["release/lookup", { link: "https://youtu.be/M7lc1UVf-VE" }],
        ["release/mark", mark],
      ] as const)
        expect((await post(path, payload)).statusCode).toBe(403);
    }
    expect((await read()).statusCode).toBe(403);
    expect(search).not.toHaveBeenCalled();
    expect(resolveMany).not.toHaveBeenCalled();
    expect(await budget.read()).toMatchObject({ remaining: 2 });
    current = owner;
    expect(
      (await post("release/search", { query: "https://example.com" }))
        .statusCode,
    ).toBe(400);
    expect(
      (await post("release/lookup", { link: "https://example.com" }))
        .statusCode,
    ).toBe(400);
    expect(
      (
        await post("release/lookup", { link: "https://youtu.be/M7lc1UVf-VE" })
      ).json(),
    ).toEqual({ video });
    expect(await budget.read()).toMatchObject({ remaining: 2 });
    expect(
      (await post("release/search", { query: "immigration" })).json(),
    ).toMatchObject({ youtubeSearchBudget: { remaining: 1 } });
    // An ordinary eleven-letter word is a search, not a video ID (#980).
    expect(search).toHaveBeenLastCalledWith({
      query: "immigration",
      pageSize: 12,
      releaseSearch: true,
    });
    expect(
      (
        await post("source-search", {
          query: "fixture video",
          providers: ["youtube"],
        })
      ).json(),
    ).toMatchObject({ youtubeSearchBudget: { remaining: 0 } });
    expect(
      (await post("release/search", { query: "another fixture" })).json(),
    ).toMatchObject({ outcomes: [{ state: "quota-limited" }] });
    expect(search).toHaveBeenCalledTimes(2);
    expect(
      (await post("release/mark", { ...mark, title: "Forged" })).statusCode,
    ).toBe(400);
    const marked = await post("release/mark", mark);
    expect(marked.statusCode).toBe(200);
    expect(marked.json()).toMatchObject({ revision: 1 });
    expect(marked.body).not.toContain(video.title);
    expect((await post("release/mark", mark)).json()).toEqual(marked.json());
    expect(resolveMany).toHaveBeenCalledTimes(2);
    current = viewer;
    expect((await read()).json()).toMatchObject({ release: { video } });
    current = owner;
    const change = {
      expectedRevision: 1,
      idempotencyKey: "change",
      videoId: "abcdefghijk",
    };
    resolveMany.mockRejectedValueOnce(new Error("upstream failed"));
    expect((await post("release/change-video", change)).statusCode).toBe(503);
    resolveMany.mockResolvedValueOnce(new Map());
    expect((await post("release/change-video", change)).statusCode).toBe(409);
    expect((await read()).json()).toMatchObject({
      releaseRevision: 1,
      release: { video },
    });
    expect(
      (await post("release/change-video", { ...change, videoId: null }))
        .statusCode,
    ).toBe(200);
    expect((await read()).json().release.video).toBeUndefined();
    expect(await budget.read()).toMatchObject({ remaining: 0 });
  });
});
