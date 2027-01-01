import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import {
  confirmRightsBasis,
  everyRow,
} from "../../../tests/fixtures/rights-basis.ts";
import { allowFixturePaidTranslation } from "../../../tests/fixtures/paid-translation.ts";
import { createHash, randomUUID } from "node:crypto";

import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  asCloudDatabase,
  createPostgresCloudDatabase,
  runCloudMigrations,
  type CloudDatabase,
  type CloudQueryRow,
} from "@research-video/db-cloud";

import {
  CreateItemRequestSchema,
  CreateSourceRequestSchema,
  TranscriptionJobPayloadSchema,
  UpdateItemRequestSchema,
  type ArtifactCompatibilityRequirements,
  type ArtifactVersionSummary,
  type AuthenticatedActor,
  type ClipCandidate,
  type ExportRequest,
  type LoggedExportFailureResult,
  type LoggedExportSuccessResult,
  type NormalizedTranscript,
  type ReviseClipRangeRequest,
  type TranscriptManifest,
  LoggedExportAccessEndedCode,
  type UpdateProjectKeywordDetailsRequest,
  type SourceKeywordHitsQuery,
} from "@research-video/contracts";
import {
  canonicalJson,
  currentExportWorkerAdvertisement,
  exportWorkerAdvertisementFingerprint,
  sha256Fingerprint,
} from "@research-video/export-settings";
import {
  buildClipLanguageEvidence,
  derivePlayerRangeTranscriptAttachment,
  deriveTranscriptSelection,
  clipRelativeSrt,
  normalizeTranscriptFixture,
  normalizeGeneratedTranscript,
  normalizeTranslatedTranscript,
  parseSrt,
} from "@research-video/transcript";
import {
  MemoryTranscriptObjectStore,
  type TranscriptObjectStore,
} from "@research-video/storage";

import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { createSourceKeywordGuardDatabase } from "../../../tests/fixtures/source-keyword-guard-database.ts";

import {
  CatalogConflictError,
  CatalogStaleChangeError,
  SharedProjectCatalog,
} from "./index.ts";

const databases = new Set<{ close(): Promise<void> }>();

async function createCatalogTestDatabase() {
  const database = await createMigratedCloudTestDatabase();
  databases.add(database);
  return database;
}

afterEach(async () => {
  await Promise.all([...databases].map((database) => database.close()));
  databases.clear();
});

const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

function sourceRightsForVideo(youtubeVideoId: string) {
  return {
    schemaVersion: 1 as const,
    source: "youtube" as const,
    youtubeVideoId,
    confirmation: "authorized_to_process" as const,
    disclosureVersion: 1,
  };
}

async function authorityCatalog(now: () => Date = () => new Date()) {
  const database = await createCatalogTestDatabase();
  const store = new MemoryTranscriptObjectStore();
  return {
    database,
    store,
    catalog: new SharedProjectCatalog(database, store, now),
  };
}

it("durably and idempotently revokes only the named browser session digest", async () => {
  const { database, store, catalog } = await authorityCatalog();
  const first = digest(Buffer.from("first browser"));
  const other = digest(Buffer.from("other browser"));
  expect(await catalog.isBrowserSessionRevoked(first)).toBe(false);
  await catalog.revokeBrowserSession(first);
  await catalog.revokeBrowserSession(first);
  const restarted = new SharedProjectCatalog(database, store);
  expect(await restarted.isBrowserSessionRevoked(first)).toBe(true);
  expect(await restarted.isBrowserSessionRevoked(other)).toBe(false);
  expect(
    (await database.query("SELECT * FROM browser_session_revocations")).rows,
  ).toEqual([{ session_key_digest: first }]);
  await expect(catalog.revokeBrowserSession("not-a-digest")).rejects.toThrow();
});

function authorityActor(name: string): AuthenticatedActor {
  return {
    userId: randomUUID(),
    externalSubject: `fixture:authority:${name}`,
  };
}

describe("identity and project authority foundation", () => {
  it("#307 rejects a blank direct registration and persists a trimmed name", async () => {
    const { catalog } = await authorityCatalog();
    const actor = authorityActor("307-name");
    await expect(catalog.registerUser(actor, "   ")).rejects.toThrow();
    await expect(
      catalog.findUserByVerifiedSubject(actor.externalSubject),
    ).resolves.toBeUndefined();
    await expect(
      catalog.registerUser(actor, "  Fresh Name  "),
    ).resolves.toMatchObject({ displayName: "Fresh Name" });
    await expect(catalog.registerUser(actor, "  ")).rejects.toThrow();
    await expect(catalog.getCurrentUser(actor)).resolves.toMatchObject({
      displayName: "Fresh Name",
    });
  });
  it("normalizes requested handles, rejects case-equivalent collisions, and preserves an omitted handle", async () => {
    const { database, catalog } = await authorityCatalog();
    const first = authorityActor("first");
    const second = authorityActor("second");

    await expect(
      catalog.registerUser(first, "First Researcher", " @Research_Team "),
    ).resolves.toMatchObject({
      id: first.userId,
      handle: "research_team",
      displayName: "First Researcher",
    });
    await expect(
      catalog.registerUser(first, "Renamed Researcher"),
    ).resolves.toMatchObject({
      id: first.userId,
      handle: "research_team",
      displayName: "Renamed Researcher",
    });
    await expect(
      catalog.registerUser(second, "Second Researcher", "RESEARCH_TEAM"),
    ).rejects.toBeInstanceOf(CatalogConflictError);
    await expect(catalog.getCurrentUser(first)).resolves.toMatchObject({
      handle: "research_team",
      displayName: "Renamed Researcher",
    });

    const concurrent = await Promise.allSettled([
      catalog.registerUser(
        authorityActor("concurrent-a"),
        "Concurrent A",
        "Concurrent_Handle",
      ),
      catalog.registerUser(
        authorityActor("concurrent-b"),
        "Concurrent B",
        "concurrent_handle",
      ),
    ]);
    expect(
      concurrent.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      concurrent.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
    expect(
      (
        concurrent.find(
          (result) => result.status === "rejected",
        ) as PromiseRejectedResult
      ).reason,
    ).toBeInstanceOf(CatalogConflictError);
  });

  it("updates only the registered profile atomically, preserving unrelated fields and rejecting conflicting claims", async () => {
    let now = new Date("2026-01-01T00:00:00Z");
    const { catalog, database } = await authorityCatalog(() => now);
    const first = authorityActor("profile-first");
    const second = authorityActor("profile-second");
    const original = await catalog.registerUser(
      first,
      "First",
      "first_profile",
    );
    const other = await catalog.registerUser(
      second,
      "Second",
      "second_profile",
    );
    now = new Date("2026-01-02T00:00:00Z");
    await expect(
      catalog.updateSessionProfile(first, { handle: " @FIRST_PROFILE " }),
    ).resolves.toEqual({
      ...original,
      updatedAt: now.toISOString(),
    });
    await expect(
      catalog.updateSessionProfile(first, {
        displayName: "Changed",
        handle: "SECOND_PROFILE",
        preferredLanguage: "fr",
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "That handle is already in use.",
    });
    await expect(catalog.getCurrentUser(first)).resolves.toEqual({
      ...original,
      updatedAt: now.toISOString(),
    });
    await expect(catalog.getCurrentUser(second)).resolves.toEqual(other);
    for (const actor of [
      { ...first, externalSubject: second.externalSubject },
      { ...second, externalSubject: first.externalSubject },
      authorityActor("profile-unregistered"),
    ]) {
      await expect(
        catalog.updateSessionProfile(actor, { displayName: "Wrong" }),
      ).rejects.toMatchObject({ statusCode: 404 });
    }
    await Promise.all([
      catalog.updateSessionProfile(first, { displayName: "  Renamed  " }),
      catalog.updateSessionProfile(first, { preferredLanguage: "es-MX" }),
    ]);
    await expect(catalog.getCurrentUser(first)).resolves.toMatchObject({
      displayName: "Renamed",
      preferredLanguage: "es-MX",
      handle: "first_profile",
    });
    const results = await Promise.allSettled([
      catalog.updateSessionProfile(first, { handle: "@Claimed_Handle" }),
      catalog.updateSessionProfile(second, { handle: "claimed_handle" }),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toEqual([
      expect.objectContaining({
        reason: expect.objectContaining({
          code: "conflict",
          message: "That handle is already in use.",
        }),
      }),
    ]);
    const rows = await database.query<{
      handle: string;
      normalized_handle: string;
    }>("SELECT handle, normalized_handle FROM users ORDER BY handle");
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows.filter((row) => row.handle === "claimed_handle")).toEqual([
      { handle: "claimed_handle", normalized_handle: "claimed_handle" },
    ]);
    expect(rows.rows.every((row) => row.handle === row.normalized_handle)).toBe(
      true,
    );
  });

  it("creates valid personal/shared projects and returns membership-bounded summaries", async () => {
    const { catalog } = await authorityCatalog();
    const owner = authorityActor("summary-owner");
    const researcher = authorityActor("summary-researcher");
    const outsider = authorityActor("summary-outsider");
    await Promise.all([
      catalog.registerUser(owner, "Summary Owner", "summary_owner"),
      catalog.registerUser(
        researcher,
        "Summary Researcher",
        "summary_researcher",
      ),
      catalog.registerUser(outsider, "Summary Outsider", "summary_outsider"),
    ]);

    const personal = await catalog.createProject(owner, {
      name: "Personal research",
      kind: "personal",
    });
    const shared = await catalog.createProject(owner, {
      name: "Open shared research",
      kind: "shared",
      visibility: "invitation_only",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      shared.id,
      researcher.userId,
      "researcher",
    );

    expect(personal).toMatchObject({ kind: "personal", visibility: "private" });
    expect(shared).toMatchObject({
      kind: "shared",
      visibility: "invitation_only",
    });
    expect(await catalog.listProjects(owner)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: personal.id,
          currentUserRole: "owner",
          memberCount: 1,
        }),
        expect.objectContaining({
          id: shared.id,
          currentUserRole: "owner",
          memberCount: 2,
        }),
      ]),
    );
    expect(await catalog.listProjects(researcher)).toEqual([
      expect.objectContaining({
        id: shared.id,
        currentUserRole: "researcher",
        memberCount: 2,
      }),
    ]);
    await expect(catalog.listProjects(outsider)).resolves.toEqual([]);
    await expect(catalog.getProject(outsider, shared.id)).rejects.toMatchObject(
      {
        code: "project_access_denied",
      },
    );
    await expect(
      catalog.createProject(owner, {
        name: "No implicit open",
        kind: "shared",
        visibility: "open_to_join",
      }),
    ).rejects.toBeDefined();
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      personal.id,
      researcher.userId,
      "researcher",
    );
    expect(await catalog.getProject(owner, personal.id)).toMatchObject({
      kind: "shared",
      visibility: "invitation_only",
      version: 2,
    });
  });

  it("enforces target-role authority plus idempotent replay and conflicting-role denial", async () => {
    const { catalog } = await authorityCatalog();
    const actors = Object.fromEntries(
      [
        "owner",
        "administrator",
        "researcher",
        "viewer",
        "ownerResearcherTarget",
        "administratorResearcherTarget",
        "administratorTarget",
        "deniedTarget",
      ].map((name) => [name, authorityActor(name)]),
    ) as Record<string, AuthenticatedActor>;
    await Promise.all(
      Object.entries(actors).map(([name, actor]) =>
        catalog.registerUser(
          actor,
          name,
          `auth_${name.toLowerCase().slice(0, 26)}`,
        ),
      ),
    );
    const project = await catalog.createProject(actors.owner!, {
      name: "Authority matrix",
    });

    await inviteAndAcceptFixtureMember(
      catalog,
      actors.owner!,
      project.id,
      actors.administrator!.userId,
      "administrator",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      actors.owner!,
      project.id,
      actors.researcher!.userId,
      "researcher",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      actors.owner!,
      project.id,
      actors.viewer!.userId,
      "viewer",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      actors.owner!,
      project.id,
      actors.ownerResearcherTarget!.userId,
      "researcher",
    );
    await expect(
      inviteAndAcceptFixtureMember(
        catalog,
        actors.owner!,
        project.id,
        actors.ownerResearcherTarget!.userId,
        "researcher",
      ),
    ).rejects.toBeInstanceOf(CatalogConflictError);
    await expect(
      inviteAndAcceptFixtureMember(
        catalog,
        actors.owner!,
        project.id,
        actors.ownerResearcherTarget!.userId,
        "administrator",
      ),
    ).rejects.toBeInstanceOf(CatalogConflictError);

    await expect(
      inviteAndAcceptFixtureMember(
        catalog,
        actors.administrator!,
        project.id,
        actors.administratorResearcherTarget!.userId,
        "researcher",
      ),
    ).resolves.toBeUndefined();
    await expect(
      inviteAndAcceptFixtureMember(
        catalog,
        actors.administrator!,
        project.id,
        actors.administratorTarget!.userId,
        "administrator",
      ),
    ).resolves.toBeUndefined();
    for (const actor of [actors.researcher!, actors.viewer!]) {
      await expect(
        inviteAndAcceptFixtureMember(
          catalog,
          actor,
          project.id,
          actors.deniedTarget!.userId,
          "researcher",
        ),
      ).rejects.toMatchObject({ code: "project_access_denied" });
    }
  });

  it("allows an Administrator to claim project transcription work", async () => {
    const { catalog } = await authorityCatalog();
    const owner = authorityActor("claim-owner");
    const administrator = authorityActor("claim-administrator");
    await Promise.all([
      catalog.registerUser(owner, "Claim Owner", "claim_owner"),
      catalog.registerUser(
        administrator,
        "Claim Administrator",
        "claim_administrator",
      ),
    ]);
    const project = await catalog.createProject(owner, {
      name: "Administrator claim project",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      administrator.userId,
      "administrator",
    );
    const created = await catalog.createTranscriptionBatch(owner, {
      projectId: project.id,
      name: "Administrator claim batch",
      options: {
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy: "prefer-existing",
        executionLocation: "local",
        priority: "normal",
      },
      items: [
        {
          inputIndex: 0,
          input: "https://youtu.be/AdminClaim1",
          status: "ready",
          processingNeed: "transcription",
          youtubeVideoId: "AdminClaim1",
          canonicalUrl: "https://www.youtube.com/watch?v=AdminClaim1",
          title: "Administrator claim fixture",
          sourceLanguage: "en",
        },
      ],
    });

    await expect(
      catalog.claimTranscriptionJob(administrator, "local", 120),
    ).resolves.toMatchObject({ job: { id: created.items[0]!.jobId } });
  });

  it("emits one redacted action-needed event to the batch creator and active flaggers plus one first terminal summary", async () => {
    const now = new Date("2026-08-24T15:00:00.000Z");
    const { database, catalog } = await authorityCatalog(() => now);
    const owner = authorityActor("notification-owner");
    const researcher = authorityActor("notification-researcher");
    await Promise.all([
      catalog.registerUser(owner, "Notification Owner", "notification_owner"),
      catalog.registerUser(
        researcher,
        "Notification Researcher",
        "notification_researcher",
      ),
    ]);
    const project = await catalog.createProject(owner, {
      name: "Notification project",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      researcher.userId,
      "researcher",
    );
    const batch = await catalog.createTranscriptionBatch(researcher, {
      projectId: project.id,
      name: "Notification batch",
      options: {
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy: "prefer-existing",
        executionLocation: "local",
        priority: "normal",
      },
      items: [
        {
          inputIndex: 0,
          input: "https://youtu.be/NotifyFailure1",
          status: "ready",
          processingNeed: "transcription",
          youtubeVideoId: "NotifyFailure1",
          canonicalUrl: "https://www.youtube.com/watch?v=NotifyFailure1",
          title: "Safe source label",
          sourceLanguage: "en",
        },
      ],
    });
    await database.query(
      `INSERT INTO project_video_flags
         (project_id, video_id, user_id, active, version, created_at, updated_at)
       VALUES ($1, $2, $3, true, 1, $4, $4)
       ON CONFLICT (project_id, video_id, user_id) DO UPDATE
       SET active = true, deactivated_at = NULL, updated_at = EXCLUDED.updated_at`,
      [
        project.id,
        batch.items[0]!.catalogVideoId,
        owner.userId,
        now.toISOString(),
      ],
    );
    const claim = await catalog.claimTranscriptionJob(owner, "local", 120);
    await catalog.failTranscriptionJob(owner, claim!.job.id, {
      attempt: claim!.lease.attempt,
      code: "provider_secret_failure",
      message: "PRIVATE provider details must never enter notifications",
      retryable: true,
    });

    const creatorFeed = await catalog.listNotificationFeed(researcher, {
      limit: 25,
    });
    expect(creatorFeed.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "transcription_action_needed",
          status: "failed",
          sourceLabel: "Safe source label",
        }),
        expect.objectContaining({
          kind: "transcription_batch_terminal",
          status: "action_needed",
        }),
      ]),
    );
    expect(JSON.stringify(creatorFeed)).not.toContain(
      "PRIVATE provider details",
    );
    expect(
      (await catalog.listNotificationFeed(owner, { limit: 25 })).events,
    ).toEqual([
      expect.objectContaining({ kind: "transcription_action_needed" }),
    ]);
    expect(
      (
        await database.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM workflow_notification_events",
        )
      ).rows[0]?.count,
    ).toBe("3");
  });
});

describe("hosted transcription approval", () => {
  it("gates dispatch and claims on current Administrator approval with exact replay", async () => {
    const { database, catalog } = await authorityCatalog();
    const owner = authorityActor("hosted-owner");
    const administrator = authorityActor("hosted-administrator");
    const researcher = authorityActor("hosted-researcher");
    await Promise.all([
      catalog.registerUser(owner, "Hosted Owner", "hosted_owner"),
      catalog.registerUser(
        administrator,
        "Hosted Administrator",
        "hosted_administrator",
      ),
      catalog.registerUser(
        researcher,
        "Hosted Researcher",
        "hosted_researcher",
      ),
    ]);
    const project = await catalog.createProject(owner, {
      name: "Hosted approval project",
    });
    await confirmRightsBasis(catalog, owner, project.id);
    const otherProject = await catalog.createProject(owner, {
      name: "Other hosted approval project",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      administrator.userId,
      "administrator",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      researcher.userId,
      "researcher",
    );

    const createBatch = (
      executionLocation: "local" | "hosted",
      youtubeVideoId: string,
    ) =>
      catalog.createTranscriptionBatch(researcher, {
        projectId: project.id,
        name: `${executionLocation} approval fixture`,
        options: {
          targetLanguage: "en",
          transcriptionProfile: "default",
          sourcePolicy: "prefer-existing",
          executionLocation,
          priority: "normal",
        },
        items: [
          {
            inputIndex: 0,
            input: `https://youtu.be/${youtubeVideoId}`,
            status: "ready",
            processingNeed: "transcription",
            youtubeVideoId,
            canonicalUrl: `https://www.youtube.com/watch?v=${youtubeVideoId}`,
            title: `${executionLocation} approval fixture`,
            sourceLanguage: "en",
          },
        ],
      });
    const local = await createBatch("local", "HostedGateLocal1");
    const hosted = await createBatch("hosted", "HostedGatePaid1");
    const localJobId = local.items[0]!.jobId!;
    const hostedJobId = hosted.items[0]!.jobId!;
    expect(local.batch.hostedApproval).toBeUndefined();
    expect(hosted.batch.hostedApproval).toEqual({
      state: "pending",
      version: 1,
    });

    await expect(catalog.listUndispatchedTranscriptionJobs()).resolves.toEqual([
      { jobId: localJobId, executionLocation: "local" },
    ]);
    await expect(
      catalog.claimTranscriptionJob(researcher, "local", 120),
    ).resolves.toMatchObject({ job: { id: localJobId } });
    await catalog.markTranscriptionJobDispatched(hostedJobId);
    expect(
      (
        await database.query<{ dispatched_at: string | null }>(
          `SELECT payload->>'queueDispatchedAt' AS dispatched_at
           FROM jobs WHERE id = $1`,
          [hostedJobId],
        )
      ).rows[0]!.dispatched_at,
    ).toBeNull();
    await expect(
      catalog.markTranscriptionJobQueueDelivered(hostedJobId, "hosted"),
    ).resolves.toBe(false);
    await expect(
      catalog.claimTranscriptionJob(administrator, "hosted", 120),
    ).resolves.toBeUndefined();
    await expect(
      catalog.updateHostedTranscriptionApproval(
        researcher,
        project.id,
        hosted.batch.id,
        {
          action: "approve",
          idempotencyKey: "researcher-cannot-approve",
          expectedVersion: 1,
        },
      ),
    ).rejects.toMatchObject({ code: "project_access_denied" });

    const approve = {
      action: "approve" as const,
      idempotencyKey: "approve-hosted-v1",
      expectedVersion: 1,
    };
    const approved = await catalog.updateHostedTranscriptionApproval(
      administrator,
      project.id,
      hosted.batch.id,
      approve,
    );
    expect(approved).toMatchObject({
      projectId: project.id,
      batchId: hosted.batch.id,
      approval: {
        state: "approved",
        version: 2,
        decidedBy: {
          userId: administrator.userId,
          handle: "hosted_administrator",
        },
      },
    });
    await expect(
      catalog.updateHostedTranscriptionApproval(
        administrator,
        project.id,
        hosted.batch.id,
        approve,
      ),
    ).resolves.toEqual(approved);
    await expect(
      catalog.updateHostedTranscriptionApproval(
        administrator,
        project.id,
        hosted.batch.id,
        {
          action: "revoke",
          idempotencyKey: approve.idempotencyKey,
          expectedVersion: 2,
        },
      ),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(
      catalog.updateHostedTranscriptionApproval(
        owner,
        otherProject.id,
        hosted.batch.id,
        {
          action: "approve",
          idempotencyKey: "wrong-project",
          expectedVersion: 2,
        },
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(catalog.listUndispatchedTranscriptionJobs()).resolves.toEqual([
      { jobId: hostedJobId, executionLocation: "hosted" },
    ]);
    await catalog.markTranscriptionJobDispatched(hostedJobId);

    const revoked = await catalog.updateHostedTranscriptionApproval(
      administrator,
      project.id,
      hosted.batch.id,
      {
        action: "revoke",
        idempotencyKey: "revoke-hosted-v2",
        expectedVersion: 2,
      },
    );
    expect(revoked.approval).toMatchObject({ state: "revoked", version: 3 });
    await expect(
      catalog.markTranscriptionJobQueueDelivered(hostedJobId, "hosted"),
    ).resolves.toBe(false);
    await expect(
      catalog.claimTranscriptionJob(administrator, "hosted", 120),
    ).resolves.toBeUndefined();
    await expect(
      catalog.updateHostedTranscriptionApproval(
        administrator,
        project.id,
        hosted.batch.id,
        {
          action: "approve",
          idempotencyKey: "stale-hosted-v2",
          expectedVersion: 2,
        },
      ),
    ).rejects.toBeInstanceOf(CatalogConflictError);

    const reapproved = await catalog.updateHostedTranscriptionApproval(
      administrator,
      project.id,
      hosted.batch.id,
      {
        action: "approve",
        idempotencyKey: "reapprove-hosted-v3",
        expectedVersion: 3,
      },
    );
    expect(reapproved.approval).toMatchObject({
      state: "approved",
      version: 4,
    });
    await catalog.markTranscriptionJobDispatched(hostedJobId);
    await expect(
      catalog.markTranscriptionJobQueueDelivered(hostedJobId, "hosted"),
    ).resolves.toBe(true);
    await expect(
      catalog.claimTranscriptionJob(administrator, "hosted", 120, true),
    ).resolves.toMatchObject({ job: { id: hostedJobId } });

    await database.query(
      "DELETE FROM project_members WHERE project_id = $1 AND user_id = $2",
      [project.id, administrator.userId],
    );
    await expect(
      catalog.updateHostedTranscriptionApproval(
        administrator,
        project.id,
        hosted.batch.id,
        {
          action: "revoke",
          idempotencyKey: "removed-administrator",
          expectedVersion: 4,
        },
      ),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await expect(
      catalog.getTranscriptionBatch(owner, project.id, hosted.batch.id),
    ).resolves.toMatchObject({
      batch: {
        hostedApproval: {
          state: "approved",
          version: 4,
          decidedBy: {
            userId: administrator.userId,
            handle: "former_member",
            displayName: "Former project member",
          },
        },
      },
    });
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count
           FROM hosted_transcription_approval_commands
           WHERE batch_id = $1`,
          [hosted.batch.id],
        )
      ).rows[0]!.count,
    ).toBe("3");
  });
});

it("isolates catalog writes when reusing the migrated template", async () => {
  const actor = authorityActor("isolation");
  const first = await authorityCatalog();
  await first.catalog.registerUser(actor, "First database");
  await first.catalog.createProject(actor, { name: "First project" });

  const second = await authorityCatalog();
  expect((await second.database.query("SELECT id FROM users")).rows).toEqual(
    [],
  );
  expect((await second.database.query("SELECT id FROM projects")).rows).toEqual(
    [],
  );
  await second.catalog.registerUser(actor, "Second database");
  expect(await second.catalog.getCurrentUser(actor)).toMatchObject({
    displayName: "Second database",
  });
  expect(await first.catalog.getCurrentUser(actor)).toMatchObject({
    displayName: "First database",
  });
});

async function membershipFixture(ownerUserId?: string) {
  const database = await createCatalogTestDatabase();
  const catalog = new SharedProjectCatalog(
    database,
    new MemoryTranscriptObjectStore(),
  );
  const register = async (
    name: string,
    userId: string = randomUUID(),
  ): Promise<AuthenticatedActor> => {
    const actor: AuthenticatedActor = {
      userId,
      externalSubject: "fixture:" + randomUUID(),
    };
    await catalog.registerUser(actor, name);
    return actor;
  };
  const owner = await register("Owner", ownerUserId);
  const project = await catalog.createProject(owner, {
    name: "Membership fixture",
  });
  const member = async (userId: string) => {
    const rows = await database.query<{ role: string; version: number }>(
      "SELECT role, version FROM project_members WHERE project_id = $1 AND user_id = $2",
      [project.id, userId],
    );
    return rows.rows[0];
  };
  const ownerCount = async () => {
    const rows = await database.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM project_members WHERE project_id = $1 AND role = 'owner'",
      [project.id],
    );
    return Number(rows.rows[0]?.count);
  };
  const version = async (userId: string) => (await member(userId))!.version;
  return {
    database,
    catalog,
    register,
    owner,
    project,
    member,
    version,
    ownerCount,
  };
}

describe("derived caption provenance through the cloud catalog", () => {
  it("retains it in candidate reads, CSV, and a durable logged export snapshot", async () => {
    const f = await membershipFixture();
    const trackId = randomUUID();
    const firstSegmentId = randomUUID();
    const lastSegmentId = randomUUID();
    const firstTokenId = randomUUID();
    const lastTokenId = randomUUID();
    const selection = {
      trackId,
      transcriptVersion: 2,
      firstSegmentId,
      lastSegmentId,
      firstTokenId,
      lastTokenId,
      transcriptStartMs: 11_840,
      transcriptEndMs: 13_100,
      exportStartMs: 11_500,
      exportEndMs: 13_500,
      text: "closely now please",
      timingPrecision: "estimated" as const,
      endTiming: "derived" as const,
    };
    const expectedSelection = {
      ...selection,
      selectionType: "transcript_range" as const,
    };
    const video = {
      youtubeVideoId: "M7lc1UVf-VE",
      canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
      title: '=HYPERLINK("malicious")',
    };
    const created = await f.catalog.createClipCandidate(f.owner, f.project.id, {
      idempotencyKey: "derived-case",
      video,
      selection,
      languageEvidence: {
        schemaVersion: 2 as const,
        native: {
          role: "native" as const,
          language: "en",
          text: selection.text,
          trackId: selection.trackId,
          trackVersion: selection.transcriptVersion,
          timingPrecision: "estimated" as const,
        },
        english: {
          role: "english" as const,
          language: "en",
          text: selection.text,
          trackId: selection.trackId,
          trackVersion: selection.transcriptVersion,
          timingPrecision: "estimated" as const,
        },
      },
      notes: "source caption",
      tags: ["timed"],
    });
    expect(created.selection).toEqual(expectedSelection);
    expect(
      (await f.catalog.listClipCandidates(f.owner, f.project.id))[0]?.selection,
    ).toEqual(expectedSelection);
    const raw = await f.database.query<{ end_timing: string }>(
      "SELECT end_timing FROM clip_candidates WHERE id = $1",
      [created.id],
    );
    expect(raw.rows[0]?.end_timing).toBe("derived");
    await expect(
      f.database.query(
        "UPDATE clip_candidates SET end_timing = 'exact' WHERE id = $1",
        [created.id],
      ),
    ).rejects.toThrow();
    const csv = await f.catalog.exportClipCandidatesCsv(f.owner, f.project.id);
    expect(csv).toContain('"timing_precision","end_timing"');
    expect(csv).toContain('"estimated","derived"');
    expect(csv).toContain('"\'=HYPERLINK(""malicious"")"');

    const preset = {
      presetVersion: 1,
      name: "MP4",
      settings: {
        container: "mp4" as const,
        videoCodec: "h264" as const,
        videoRateControl: { mode: "crf" as const, value: 20 },
        maxWidth: 1_920,
        frameRate: "source" as const,
        audioCodec: "aac" as const,
        audioKilobitsPerSecond: 192,
        omitSubtitleFilesForConfirmedEnglish: false,
        embedEnglishSubtitleTrack: false,
      },
    };
    await confirmRightsBasis(f.catalog, f.owner, f.project.id);
    const exported = await f.catalog.createClipExport(
      f.owner,
      f.project.id,
      created.id,
      {
        idempotencyKey: "export-derived",
        sourceLanguageClass: "confirmed_english",
        sourceRights: sourceRightsForVideo(video.youtubeVideoId),
        preset,
      },
    );
    expect(exported.selection).toEqual(expectedSelection);
    expect(
      (
        await f.catalog.getLoggedExportRequest(
          f.owner,
          f.project.id,
          exported.id,
        )
      ).selection,
    ).toEqual(expectedSelection);
    const snapshot = await f.database.query<{ selection_snapshot: unknown }>(
      "SELECT selection_snapshot FROM export_requests WHERE id = $1",
      [exported.id],
    );
    expect(snapshot.rows[0]?.selection_snapshot).toEqual(expectedSelection);
  });

  it("reads legacy candidates without adding a fictitious derived end", async () => {
    const f = await membershipFixture();
    const selection = {
      trackId: randomUUID(),
      transcriptVersion: 1,
      firstSegmentId: randomUUID(),
      lastSegmentId: randomUUID(),
      transcriptStartMs: 0,
      transcriptEndMs: 1_000,
      exportStartMs: 0,
      exportEndMs: 1_000,
      text: "Legacy cue",
      timingPrecision: "cue" as const,
    };
    const expectedSelection = {
      ...selection,
      selectionType: "transcript_range" as const,
    };
    const created = await f.catalog.createClipCandidate(f.owner, f.project.id, {
      idempotencyKey: "legacy-case",
      video: {
        youtubeVideoId: "legacy-video-1",
        canonicalUrl: "https://youtu.be/legacy-video-1",
        title: "Legacy",
      },
      selection,
      languageEvidence: {
        schemaVersion: 2 as const,
        native: {
          role: "native" as const,
          language: "en",
          text: selection.text,
          trackId: selection.trackId,
          trackVersion: selection.transcriptVersion,
          timingPrecision: "cue" as const,
        },
        english: {
          role: "english" as const,
          language: "en",
          text: selection.text,
          trackId: selection.trackId,
          trackVersion: selection.transcriptVersion,
          timingPrecision: "cue" as const,
        },
      },
      notes: "",
      tags: [],
    });
    expect(created.selection).toEqual(expectedSelection);
    const rows = await f.database.query<{ end_timing: string | null }>(
      "SELECT end_timing FROM clip_candidates WHERE id = $1",
      [created.id],
    );
    expect(rows.rows[0]?.end_timing).toBeNull();
    expect(
      (await f.catalog.getClipCandidate(f.owner, f.project.id, created.id))
        .selection,
    ).toEqual(expectedSelection);
  });
});

describe("project membership grant safety", () => {
  it("rejects sole Owner self-demotion and preserves role/version/count", async () => {
    const f = await membershipFixture();
    await expect(
      inviteAndAcceptFixtureMember(
        f.catalog,
        f.owner,
        f.project.id,
        f.owner.userId,
        "viewer",
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: "conflict" });
    expect(await f.member(f.owner.userId)).toMatchObject({
      role: "owner",
      version: 1,
    });
    expect(await f.ownerCount()).toBe(1);
  });

  it("idempotently retries pending creation and acceptance without regranting removed Editor", async () => {
    const f = await membershipFixture();
    const editor = await f.register("Editor");
    const handle = (await f.catalog.getCurrentUser(editor)).handle;
    const input = {
      handle,
      role: "editor" as const,
      expiresInDays: 7,
      idempotencyKey: "pending-editor",
    };
    const pending = await f.catalog.createProjectInvitation(
      f.owner,
      f.project.id,
      input,
    );
    expect(pending).toMatchObject({
      role: "editor",
      state: "pending",
      version: 1,
    });
    expect(await f.member(editor.userId)).toBeUndefined();
    await expect(
      f.catalog.getProject(editor, f.project.id),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      f.catalog.createProjectInvitation(f.owner, f.project.id, input),
    ).resolves.toEqual(pending);
    await expect(
      f.catalog.createProjectInvitation(f.owner, f.project.id, {
        ...input,
        idempotencyKey: "duplicate",
      }),
    ).resolves.toEqual(pending);
    await expect(
      f.catalog.createProjectInvitation(f.owner, f.project.id, {
        ...input,
        role: "viewer",
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    const accept = {
      decision: "accept" as const,
      expectedVersion: 1,
      idempotencyKey: "accept-editor",
    };
    const accepted = await f.catalog.decideProjectInvitation(
      editor,
      pending.id,
      accept,
    );
    expect(accepted).toMatchObject({
      role: "editor",
      state: "accepted",
      version: 2,
    });
    const admitted = await f.version(editor.userId);
    expect(await f.member(editor.userId)).toMatchObject({ role: "editor" });
    expect(admitted).toBeGreaterThan(await f.version(f.owner.userId));
    await expect(
      f.catalog.decideProjectInvitation(editor, pending.id, accept),
    ).resolves.toEqual(accepted);
    await f.catalog.removeMember(
      f.owner,
      f.project.id,
      editor.userId,
      admitted,
    );
    await expect(
      f.catalog.decideProjectInvitation(editor, pending.id, accept),
    ).resolves.toEqual(accepted);
    expect(await f.member(editor.userId)).toBeUndefined();
  });

  it("rejects conflicting grant rather than overwriting role/version", async () => {
    const f = await membershipFixture();
    const editor = await f.register("Editor");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      editor.userId,
      "editor",
    );
    const before = await f.member(editor.userId);
    expect(before).toMatchObject({ role: "editor" });
    await expect(
      inviteAndAcceptFixtureMember(
        f.catalog,
        f.owner,
        f.project.id,
        editor.userId,
        "viewer",
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: "conflict" });
    expect(await f.member(editor.userId)).toEqual(before);
  });
});

describe("unified membership transitions", () => {
  it("#307 refuses unavailable verified emails uniformly before conversion or receipt", async () => {
    const { database, catalog } = await authorityCatalog();
    const owner = authorityActor("307-invite-owner");
    await catalog.registerUser(owner, "Owner");
    const project = await catalog.createProject(owner, {
      name: "Personal",
      kind: "personal",
    });
    const email = "unavailable@example.test";
    const request = {
      email,
      role: "editor" as const,
      expiresInDays: 7,
      idempotencyKey: "307-unavailable",
    };
    const attempt = vi.fn();
    const reject = async () => {
      await expect(
        catalog.createProjectInvitationByEmail(
          owner,
          project.id,
          request,
          attempt,
        ),
      ).rejects.toMatchObject({
        code: "member_account_unavailable",
        statusCode: 404,
        message: "No account is available to share with at this address.",
      });
      expect(await catalog.getProject(owner, project.id)).toMatchObject({
        kind: "personal",
        visibility: "private",
        version: 1,
      });
      expect(await catalog.listProjectInvitations(owner, project.id)).toEqual(
        [],
      );
      expect(await catalog.listGovernanceEvents(owner, project.id)).toEqual([]);
    };
    await reject();
    const first = await catalog.registerVerifiedSubject(
      "cognito:307-first",
      "First",
      { email, observedAt: new Date() },
    );
    await database.query(
      "UPDATE verified_member_emails SET observed_at = $1 WHERE user_id = $2",
      ["2000-01-01T00:00:00.000Z", first.id],
    );
    await reject();
    await database.query(
      "UPDATE verified_member_emails SET observed_at = $1 WHERE user_id = $2",
      [new Date().toISOString(), first.id],
    );
    await database.query(
      "UPDATE users SET admission_disabled = true WHERE id = $1",
      [first.id],
    );
    await reject();
    await database.query(
      "UPDATE users SET admission_disabled = false WHERE id = $1",
      [first.id],
    );
    const second = await catalog.registerVerifiedSubject(
      "cognito:307-second",
      "Second",
      { email, observedAt: new Date() },
    );
    await reject();
    await database.query(
      "DELETE FROM verified_member_emails WHERE user_id = $1",
      [second.id],
    );
    // Same key works once a real account is available: refusals stored no success receipt.
    expect(
      await catalog.createProjectInvitationByEmail(
        owner,
        project.id,
        request,
        attempt,
      ),
    ).toMatchObject({ state: "pending", role: "editor" });
    expect(attempt).toHaveBeenCalledTimes(5);
  });
  it("286 renames a project for any Producer, exactly once, and for nobody else", async () => {
    const f = await membershipFixture();
    const people = {} as Record<
      "administrator" | "editor" | "researcher" | "viewer",
      AuthenticatedActor
    >;
    for (const role of [
      "administrator",
      "editor",
      "researcher",
      "viewer",
    ] as const) {
      people[role] = await f.register(role);
      await inviteAndAcceptFixtureMember(
        f.catalog,
        f.owner,
        f.project.id,
        people[role].userId,
        role,
      );
    }
    const stored = async () =>
      (
        await f.database.query<{ name: string; version: number }>(
          "SELECT name, version FROM projects WHERE id = $1",
          [f.project.id],
        )
      ).rows[0]!;
    const events = async () =>
      (await f.catalog.listGovernanceEvents(f.owner, f.project.id)).filter(
        (e) => e.eventType === "project_renamed",
      );
    const { version } = await stored();
    const request = {
      name: "One name",
      expectedVersion: version,
      idempotencyKey: "rename-1",
    };
    for (const who of [
      people.editor,
      people.researcher,
      people.viewer,
      await f.register("Outsider"),
    ])
      await expect(
        f.catalog.renameProject(who, f.project.id, request),
      ).rejects.toMatchObject({ statusCode: 403 });
    expect(await stored()).toEqual({ name: "Membership fixture", version });

    const renamed = await f.catalog.renameProject(
      people.administrator,
      f.project.id,
      request,
    );
    expect(renamed).toMatchObject({ name: "One name", version: version + 1 });
    // A lost reply is answered again; the same key cannot carry another name.
    await expect(
      f.catalog.renameProject(people.administrator, f.project.id, request),
    ).resolves.toEqual(renamed);
    await expect(
      f.catalog.renameProject(people.administrator, f.project.id, {
        ...request,
        name: "Another",
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      f.catalog.renameProject(f.owner, f.project.id, {
        ...request,
        name: "Stale",
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await events()).toMatchObject([
      { actorId: people.administrator.userId },
    ]);

    // The same name adds no event, yet its receipt outlives a later change.
    const same = {
      name: "One name",
      expectedVersion: version + 1,
      idempotencyKey: "rename-same",
    };
    const unchanged = await f.catalog.renameProject(
      f.owner,
      f.project.id,
      same,
    );
    expect(unchanged.version).toBe(version + 1);
    await f.catalog.renameProject(f.owner, f.project.id, {
      name: "Newer",
      expectedVersion: version + 1,
      idempotencyKey: "rename-2",
    });
    await expect(
      f.catalog.renameProject(f.owner, f.project.id, same),
    ).resolves.toEqual(unchanged);
    expect(await stored()).toEqual({ name: "Newer", version: version + 2 });
    expect(await events()).toHaveLength(2);
    for (const who of [f.owner, people.viewer])
      expect(await f.catalog.listProjects(who)).toMatchObject([
        { name: "Newer" },
      ]);
    // Someone who has lost the role cannot replay their old rename.
    await f.catalog.changeMemberRole(
      f.owner,
      f.project.id,
      people.administrator.userId,
      "viewer",
      await f.version(people.administrator.userId),
    );
    await expect(
      f.catalog.renameProject(people.administrator, f.project.id, request),
    ).rejects.toMatchObject({ statusCode: 403 });
  });
  it("735 checks the live project role and state for description commands", async () => {
    const f = await membershipFixture();
    const producer = await f.register("Producer");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      producer.userId,
      "administrator",
    );
    const denied = [await f.register("Outsider")];
    for (const role of ["editor", "researcher", "viewer"] as const) {
      const actor = await f.register(role);
      await inviteAndAcceptFixtureMember(
        f.catalog,
        f.owner,
        f.project.id,
        actor.userId,
        role,
      );
      denied.push(actor);
    }
    const before = await f.catalog.getProject(f.owner, f.project.id);
    const request = {
      description: "New description",
      expectedVersion: before.version,
      idempotencyKey: "description-permissions",
    };
    const save = (actor: AuthenticatedActor, input = request) =>
      f.catalog.updateProjectDescription(actor, f.project.id, input);
    for (const actor of denied) {
      await expect(save(actor)).rejects.toMatchObject({ statusCode: 403 });
    }
    expect(await f.catalog.getProject(f.owner, f.project.id)).toEqual(before);
    const saved = await save(producer);
    await f.catalog.changeMemberRole(
      f.owner,
      f.project.id,
      producer.userId,
      "viewer",
      await f.version(producer.userId),
    );
    await expect(save(producer)).rejects.toMatchObject({
      statusCode: 403,
    });

    const current = await f.catalog.getProject(f.owner, f.project.id);
    const archived = await f.catalog.changeProjectState(
      f.owner,
      f.project.id,
      "archive",
      {
        expectedVersion: current.version,
        idempotencyKey: "archive-description",
      },
    );
    await expect(
      save(f.owner, {
        ...request,
        expectedVersion: archived.version,
        description: "",
      }),
    ).rejects.toMatchObject({
      code: "project_archived",
      statusCode: 409,
    });
    expect(await f.catalog.getProjectSummary(f.owner, f.project.id)).toEqual({
      ...archived,
      // Never in a saved receipt (#980): read fresh every time.
      releaseRevision: 0,
      ownerDisplayName: "Owner",
      archivedByDisplayName: "Owner",
      archivedAt: archived.updatedAt,
    });
    expect(archived.description).toBe(saved.description);
  });

  it.each(["rename", "description"] as const)(
    "735 detects concurrent changes to the shared project version (%s)",
    async (otherChange) => {
      const f = await membershipFixture();
      const request = {
        description: "Description A",
        expectedVersion: f.project.version,
        idempotencyKey: "description-a",
      };
      const save = () =>
        f.catalog.updateProjectDescription(f.owner, f.project.id, request);
      const compete = () =>
        otherChange === "rename"
          ? f.catalog.renameProject(f.owner, f.project.id, {
              name: "Renamed",
              expectedVersion: f.project.version,
              idempotencyKey: "rename-b",
            })
          : f.catalog.updateProjectDescription(f.owner, f.project.id, {
              ...request,
              description: "Description B",
              idempotencyKey: "description-b",
            });
      const outcomes = await Promise.allSettled([save(), compete()]);
      const successes = outcomes.filter(
        (result) => result.status === "fulfilled",
      );
      const failures = outcomes.filter(
        (result) => result.status === "rejected",
      );
      expect(successes).toHaveLength(1);
      expect(failures).toMatchObject([
        {
          reason: { statusCode: 409, message: "The project version is stale." },
        },
      ]);
      const current = await f.catalog.getProjectSummary(f.owner, f.project.id);
      expect(current).toEqual({
        ...successes[0]!.value,
        // Never in a saved receipt (#980): read fresh every time.
        releaseRevision: 0,
        ownerDisplayName: "Owner",
      });
      expect(current.version).toBe(f.project.version + 1);
    },
  );

  it("second Producer invites Editor by verified email, closes visibility, removes and regrants with a fresh version", async () => {
    const f = await membershipFixture();
    const producer = await f.register("Second Producer");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      producer.userId,
      "administrator",
    );
    const editor = await f.catalog.registerVerifiedSubject(
      "cognito:fixture:editor",
      "Invited Editor",
      {
        email: "editor@example.test",
        observedAt: new Date(),
      },
    );
    const editorActor = {
      userId: editor.id,
      externalSubject: editor.externalSubject,
    };
    const request = {
      email: "editor@example.test",
      role: "editor" as const,
      expiresInDays: 7,
      idempotencyKey: "email-editor",
    };
    const pending = await f.catalog.createProjectInvitationByEmail(
      producer,
      f.project.id,
      request,
      () => {},
    );
    expect(pending).toMatchObject({ role: "editor", state: "pending" });
    expect(await f.member(editor.id)).toBeUndefined();
    await expect(
      f.catalog.getProject(editorActor, f.project.id),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      f.catalog.createProjectInvitationByEmail(
        producer,
        f.project.id,
        request,
        () => {
          throw Error("replay must not spend an attempt");
        },
      ),
    ).resolves.toEqual(pending);
    await f.catalog.decideProjectInvitation(editorActor, pending.id, {
      decision: "accept",
      expectedVersion: 1,
      idempotencyKey: "accept-editor-email",
    });
    const admitted = await f.version(editor.id);
    expect(await f.member(editor.id)).toMatchObject({ role: "editor" });
    expect(admitted).toBeGreaterThan(await f.version(producer.userId));
    await f.catalog.updateProjectGovernance(producer, f.project.id, {
      expectedVersion: 1,
      idempotencyKey: "close-sharing",
      action: { type: "set_visibility", visibility: "invitation_only" },
    });
    await expect(
      f.catalog.updateProjectGovernance(producer, f.project.id, {
        expectedVersion: 2,
        idempotencyKey: "cannot-open",
        action: {
          type: "set_visibility",
          visibility: "open_to_join",
          confirmOpenToJoin: true,
        },
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    for (const actor of [f.owner, producer]) {
      await expect(
        f.catalog.removeMember(actor, f.project.id, f.owner.userId, 1),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        f.catalog.changeMemberRole(
          actor,
          f.project.id,
          f.owner.userId,
          "viewer",
          1,
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
    }
    await expect(
      f.catalog.transferOwnership(producer, f.project.id, editor.id, 1, 1),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      f.catalog.transferOwnership(f.owner, f.project.id, editor.id, 1, 1),
    ).rejects.toMatchObject({ statusCode: 403 });
    await f.catalog.updateProjectGovernance(producer, f.project.id, {
      expectedVersion: 2,
      idempotencyKey: "remove-editor",
      action: {
        type: "remove_member",
        userId: editor.id,
        expectedMemberVersion: admitted,
      },
    });
    await inviteAndAcceptFixtureMember(
      f.catalog,
      producer,
      f.project.id,
      editor.id,
      "editor",
    );
    expect(await f.member(editor.id)).toMatchObject({ role: "editor" });
    expect(await f.version(editor.id)).toBeGreaterThan(admitted);
    await expect(
      f.catalog.removeMember(producer, f.project.id, editor.id, admitted),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await f.ownerCount()).toBe(1);
  });

  it("denies acceptance and Producer replay after inviter demotion, permits bound rejection and withdrawal", async () => {
    const f = await membershipFixture();
    const producer = await f.register("Inviter");
    const invitee = await f.register("Invitee");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      producer.userId,
      "administrator",
    );
    const request = {
      handle: (await f.catalog.getCurrentUser(invitee)).handle,
      role: "viewer" as const,
      expiresInDays: 7,
      idempotencyKey: "invite-before-demotion",
    };
    const pending = await f.catalog.createProjectInvitation(
      producer,
      f.project.id,
      request,
    );
    await f.catalog.changeMemberRole(
      f.owner,
      f.project.id,
      producer.userId,
      "editor",
      await f.version(producer.userId),
    );
    await expect(
      f.catalog.createProjectInvitation(producer, f.project.id, request),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      f.catalog.decideProjectInvitation(invitee, pending.id, {
        decision: "accept",
        expectedVersion: 1,
        idempotencyKey: "denied-accept",
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(await f.member(invitee.userId)).toBeUndefined();
    await expect(
      f.catalog.decideProjectInvitation(invitee, pending.id, {
        decision: "reject",
        expectedVersion: 1,
        idempotencyKey: "bound-rejection",
      }),
    ).resolves.toMatchObject({ state: "rejected" });
    const replacement = await f.catalog.createProjectInvitation(
      f.owner,
      f.project.id,
      { ...request, idempotencyKey: "replacement" },
    );
    await f.catalog.revokeProjectInvitation(
      f.owner,
      f.project.id,
      replacement.id,
      { expectedVersion: 1, idempotencyKey: "withdraw" },
    );
    await expect(
      f.catalog.decideProjectInvitation(invitee, replacement.id, {
        decision: "accept",
        expectedVersion: 1,
        idempotencyKey: "revoked-accept",
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("rolls back personal conversion and membership if invitation mutation fails", async () => {
    const f = await membershipFixture();
    const personal = await f.catalog.createProject(f.owner, {
      name: "Atomic conversion",
      kind: "personal",
    });
    const invitee = await f.register("Invitee");
    const handle = (await f.catalog.getCurrentUser(invitee)).handle;
    const request = {
      handle,
      role: "editor" as const,
      expiresInDays: 7,
      idempotencyKey: "conversion",
    };
    await f.database.exec(`
      CREATE FUNCTION fail_invite() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'fixture invitation failure'; END; $$ LANGUAGE plpgsql;
      CREATE TRIGGER fail_invite BEFORE INSERT ON project_invitations FOR EACH ROW EXECUTE FUNCTION fail_invite();
    `);
    await expect(
      f.catalog.createProjectInvitation(f.owner, personal.id, request),
    ).rejects.toThrow("fixture invitation failure");
    expect(await f.catalog.getProject(f.owner, personal.id)).toMatchObject({
      kind: "personal",
      visibility: "private",
      version: 1,
    });
    expect(
      await f.catalog.listGovernanceEvents(f.owner, personal.id),
    ).toHaveLength(0);
    await f.database.exec("DROP TRIGGER fail_invite ON project_invitations");
    const pending = await f.catalog.createProjectInvitation(
      f.owner,
      personal.id,
      request,
    );
    await f.database.exec(`
      CREATE FUNCTION skip_accept() RETURNS trigger AS $$ BEGIN RETURN NULL; END; $$ LANGUAGE plpgsql;
      CREATE TRIGGER skip_accept BEFORE UPDATE ON project_invitations FOR EACH ROW WHEN (NEW.state = 'accepted') EXECUTE FUNCTION skip_accept();
    `);
    const decision = {
      decision: "accept" as const,
      expectedVersion: 1,
      idempotencyKey: "atomic-accept",
    };
    await expect(
      f.catalog.decideProjectInvitation(invitee, pending.id, decision),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      f.catalog.getOwnMembership(invitee, personal.id),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(await f.catalog.listMyProjectInvitations(invitee)).toMatchObject([
      { state: "pending", version: 1 },
    ]);
    await f.database.exec("DROP TRIGGER skip_accept ON project_invitations");
    await expect(
      f.catalog.decideProjectInvitation(invitee, pending.id, decision),
    ).resolves.toMatchObject({ state: "accepted" });
  });

  it("allows nonowner self-removal with only the historical actor receipt", async () => {
    const f = await membershipFixture();
    const producer = await f.register("Self-removing Producer");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      producer.userId,
      "administrator",
    );
    const request = {
      idempotencyKey: "self-remove",
      expectedVersion: 1,
      action: {
        type: "remove_member" as const,
        userId: producer.userId,
        expectedMemberVersion: await f.version(producer.userId),
      },
    };
    const receipt = await f.catalog.updateProjectGovernance(
      producer,
      f.project.id,
      request,
    );
    expect(await f.member(producer.userId)).toBeUndefined();
    await expect(
      f.catalog.getProjectSummary(producer, f.project.id),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      f.catalog.updateProjectGovernance(producer, f.project.id, request),
    ).resolves.toEqual(receipt);
    await expect(
      f.catalog.updateProjectGovernance(producer, f.project.id, {
        ...request,
        idempotencyKey: "new-command",
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe("safe project membership", () => {
  it("never reuses a revoked membership version after a new grant", async () => {
    const f = await membershipFixture();
    const member = await f.register("Reinvited member");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      member.userId,
      "viewer",
    );
    const first = await f.version(member.userId);
    await f.catalog.removeMember(f.owner, f.project.id, member.userId, first);
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      member.userId,
      "editor",
    );
    const current = await f.member(member.userId);
    expect(current).toMatchObject({ role: "editor" });
    expect(current!.version).toBeGreaterThan(first);
    await expect(
      f.catalog.changeMemberRole(
        f.owner,
        f.project.id,
        member.userId,
        "viewer",
        first,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      f.catalog.removeMember(f.owner, f.project.id, member.userId, first),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await f.member(member.userId)).toEqual(current);
    await f.catalog.removeMember(
      f.owner,
      f.project.id,
      member.userId,
      current!.version,
    );
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      member.userId,
      "viewer",
    );
    expect(await f.member(member.userId)).toMatchObject({ role: "viewer" });
    expect(await f.version(member.userId)).toBeGreaterThan(current!.version);
  });

  it("307 blocks removed open-join members and stale invitations until fresh acceptance", async () => {
    const f = await membershipFixture();
    const { catalog, owner, project, database } = f;
    const target = await f.register("Removed member");
    const outsider = await f.register("Still eligible");
    const other = await catalog.createProject(owner, { name: "Other project" });
    for (const id of [project.id, other.id]) {
      await catalog.updateProjectGovernance(owner, id, {
        expectedVersion: 1,
        idempotencyKey: randomUUID(),
        action: {
          type: "set_visibility",
          visibility: "open_to_join",
          confirmOpenToJoin: true,
        },
      });
    }
    const handle = (await catalog.getCurrentUser(target)).handle;
    const invite = (key: string) =>
      catalog.createProjectInvitation(owner, project.id, {
        handle,
        role: "editor",
        expiresInDays: 7,
        idempotencyKey: key,
      });
    const old = await invite("old-invite");
    const join = { idempotencyKey: "first-open-join" };
    expect(await catalog.discoverOpenProjects(target)).toHaveLength(2);
    const joined = await catalog.joinOpenProject(target, project.id, join);
    await expect(
      catalog.joinOpenProject(target, project.id, join),
    ).resolves.toEqual(joined);
    const initial = await catalog.getOwnMembership(target, project.id);
    expect(initial.admissionEpoch).toBe(1);
    expect(initial.version).toBeGreaterThan(0);
    await catalog.changeMemberRole(
      owner,
      project.id,
      target.userId,
      "viewer",
      initial.version,
    );
    expect(await catalog.getOwnMembership(target, project.id)).toMatchObject({
      version: initial.version + 1,
      admissionEpoch: 1,
    });
    await catalog.removeMember(
      owner,
      project.id,
      target.userId,
      initial.version + 1,
    );
    const removalVersion = initial.version + 2;
    const floor = async () =>
      (
        await database.query(
          "SELECT last_version, open_join_blocked FROM revoked_project_member_versions WHERE project_id=$1 AND user_id=$2",
          [project.id, target.userId],
        )
      ).rows[0];
    expect(await floor()).toEqual({
      last_version: removalVersion,
      open_join_blocked: true,
    });
    expect(await catalog.discoverOpenProjects(target)).toMatchObject([
      { id: other.id },
    ]);
    expect(await catalog.discoverOpenProjects(outsider)).toHaveLength(2);
    await catalog.joinOpenProject(outsider, project.id, {
      idempotencyKey: randomUUID(),
    });
    await catalog.joinOpenProject(target, other.id, {
      idempotencyKey: randomUUID(),
    });
    await expect(
      catalog.getOwnMembership(target, project.id),
    ).rejects.toMatchObject({ statusCode: 403 });
    for (const input of [join, { idempotencyKey: "new-open-join" }]) {
      await expect(
        catalog.joinOpenProject(target, project.id, input),
      ).rejects.toMatchObject({ statusCode: 404 });
    }
    expect(await catalog.listMyProjectInvitations(target)).not.toContainEqual(
      expect.objectContaining({ id: old.id, state: "pending" }),
    );
    expect(
      (
        await database.query(
          "SELECT state, version FROM project_invitations WHERE id=$1",
          [old.id],
        )
      ).rows,
    ).toEqual([{ state: "revoked", version: 2 }]);
    await expect(invite("old-invite")).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(
      catalog.decideProjectInvitation(target, old.id, {
        decision: "accept",
        expectedVersion: old.version,
        idempotencyKey: "old-accept",
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    const rejected = await invite("reject-invite");
    await catalog.decideProjectInvitation(target, rejected.id, {
      decision: "reject",
      expectedVersion: rejected.version,
      idempotencyKey: "reject",
    });
    expect(await floor()).toEqual({
      last_version: removalVersion,
      open_join_blocked: true,
    });
    const fresh = await invite("fresh-invite");
    const accept = {
      decision: "accept" as const,
      expectedVersion: fresh.version,
      idempotencyKey: "fresh-accept",
    };
    // Fail after grant and block clear, at the invitation state CAS.
    await database.exec(
      `ALTER TABLE project_invitations ADD CONSTRAINT reject_fixture_accept CHECK (NOT (id = '${fresh.id}'::uuid AND state = 'accepted'))`,
    );
    await expect(
      catalog.decideProjectInvitation(target, fresh.id, accept),
    ).rejects.toMatchObject({ code: "23514" });
    expect(await f.member(target.userId)).toBeUndefined();
    expect(await floor()).toEqual({
      last_version: removalVersion,
      open_join_blocked: true,
    });
    expect(
      (
        await database.query(
          "SELECT state, version FROM project_invitations WHERE id=$1",
          [fresh.id],
        )
      ).rows,
    ).toEqual([{ state: "pending", version: 1 }]);
    await database.exec(
      "ALTER TABLE project_invitations DROP CONSTRAINT reject_fixture_accept",
    );
    const accepted = await catalog.decideProjectInvitation(
      target,
      fresh.id,
      accept,
    );
    expect(await floor()).toEqual({
      last_version: removalVersion,
      open_join_blocked: false,
    });
    const rejoined = await catalog.getOwnMembership(target, project.id);
    expect(rejoined).toMatchObject({
      admissionEpoch: removalVersion + 1,
      role: "editor",
    });
    expect(rejoined.version).toBeGreaterThan(removalVersion);
    await expect(
      catalog.joinOpenProject(target, project.id, join),
    ).rejects.toMatchObject({ statusCode: 409 });
    await catalog.removeMember(
      owner,
      project.id,
      target.userId,
      rejoined.version,
    );
    await expect(
      catalog.decideProjectInvitation(target, fresh.id, accept),
    ).resolves.toEqual(accepted);
    expect(await floor()).toEqual({
      last_version: rejoined.version + 1,
      open_join_blocked: true,
    });
    expect(await f.member(target.userId)).toBeUndefined();
    expect(await catalog.getOwnMembership(target, other.id)).toMatchObject({
      admissionEpoch: 1,
    });
  });

  it("307 refuses stale role edits by two Producers with only the authorized current member", async () => {
    const f = await membershipFixture();
    const producer = await f.register("Second Producer");
    const target = await f.register("Target");
    const outsider = await f.register("Outsider");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      producer.userId,
      "administrator",
    );
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      target.userId,
      "researcher",
    );
    const project = await f.catalog.getProjectSummary(producer, f.project.id);
    const member = await f.catalog.getOwnMembership(target, f.project.id);
    await f.catalog.changeMemberRole(
      f.owner,
      f.project.id,
      target.userId,
      "editor",
      member.version,
    );
    const after = await f.catalog.getProjectSummary(f.owner, f.project.id);
    const events = await f.catalog.listGovernanceEvents(f.owner, f.project.id);
    const current = {
      projectId: f.project.id,
      userId: target.userId,
      role: "editor",
      version: member.version + 1,
    };
    for (const role of ["viewer", "editor"] as const) {
      const expected = { statusCode: 409, code: "stale_change", current };
      await expect(
        f.catalog.changeMemberRole(
          producer,
          f.project.id,
          target.userId,
          role,
          member.version,
        ),
      ).rejects.toMatchObject(expected);
      await expect(
        f.catalog.updateProjectGovernance(producer, f.project.id, {
          expectedVersion: project.version,
          idempotencyKey: "stale-" + role,
          action: {
            type: "set_member_role",
            userId: target.userId,
            role,
            expectedMemberVersion: member.version,
          },
        }),
      ).rejects.toMatchObject(expected);
    }
    // A fresh project snapshot does not override the stale member version.
    await expect(
      f.catalog.updateProjectGovernance(producer, f.project.id, {
        expectedVersion: after.version,
        idempotencyKey: "fresh-project-stale-member",
        action: {
          type: "set_member_role",
          userId: target.userId,
          role: "viewer",
          expectedMemberVersion: member.version,
        },
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "stale_change", current });
    // An unrelated project-version conflict is still a project conflict.
    await expect(
      f.catalog.updateProjectGovernance(producer, f.project.id, {
        expectedVersion: project.version,
        idempotencyKey: "stale-project-only",
        action: {
          type: "set_member_role",
          userId: target.userId,
          role: "viewer",
          expectedMemberVersion: current.version,
        },
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "conflict" });
    for (const actor of [target, outsider]) {
      await expect(
        f.catalog.changeMemberRole(
          actor,
          f.project.id,
          target.userId,
          "viewer",
          member.version,
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        f.catalog.updateProjectGovernance(actor, f.project.id, {
          expectedVersion: project.version,
          idempotencyKey: "unauthorized-stale",
          action: {
            type: "set_member_role",
            userId: target.userId,
            role: "viewer",
            expectedMemberVersion: member.version,
          },
        }),
      ).rejects.toMatchObject({ statusCode: 403 });
    }
    await expect(
      f.catalog.updateProjectGovernance(producer, f.project.id, {
        expectedVersion: project.version,
        idempotencyKey: "owner-stale",
        action: {
          type: "set_member_role",
          userId: f.owner.userId,
          role: "viewer",
          expectedMemberVersion: 999,
        },
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(await f.member(target.userId)).toEqual({
      role: "editor",
      version: current.version,
    });
    expect(await f.catalog.getProjectSummary(f.owner, f.project.id)).toEqual(
      after,
    );
    expect(await f.catalog.listGovernanceEvents(f.owner, f.project.id)).toEqual(
      events,
    );
  });

  it("version-checks explicit changes, no-op retries and revocations", async () => {
    const f = await membershipFixture();
    const editor = await f.register("Editor");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      editor.userId,
      "editor",
    );
    const first = await f.version(editor.userId);
    await f.catalog.changeMemberRole(
      f.owner,
      f.project.id,
      editor.userId,
      "viewer",
      first,
    );
    const changed = await f.version(editor.userId);
    expect(changed).toBeGreaterThan(first);
    expect(await f.member(editor.userId)).toMatchObject({
      role: "viewer",
      version: changed,
    });
    await f.catalog.changeMemberRole(
      f.owner,
      f.project.id,
      editor.userId,
      "viewer",
      changed,
    );
    expect(await f.member(editor.userId)).toMatchObject({
      role: "viewer",
      version: changed,
    });
    await expect(
      f.catalog.changeMemberRole(
        f.owner,
        f.project.id,
        editor.userId,
        "editor",
        first,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      f.catalog.removeMember(f.owner, f.project.id, editor.userId, first),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await f.member(editor.userId)).toMatchObject({
      role: "viewer",
      version: changed,
    });
    await f.catalog.removeMember(f.owner, f.project.id, editor.userId, changed);
    expect(await f.member(editor.userId)).toBeUndefined();
    await expect(
      f.catalog.removeMember(f.owner, f.project.id, editor.userId, changed),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      f.catalog.getProject(editor, f.project.id),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("does not interpret a missing proposed role as a revoke", async () => {
    const f = await membershipFixture();
    const editor = await f.register("Editor");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      editor.userId,
      "editor",
    );
    const beforeMember = await f.member(editor.userId);
    const before = await f.catalog.getProjectSummary(f.owner, f.project.id);
    await expect(
      f.catalog.changeMemberRole(
        f.owner,
        f.project.id,
        editor.userId,
        undefined as unknown as "editor",
        beforeMember!.version,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(await f.member(editor.userId)).toEqual(beforeMember);
    expect(await f.catalog.getProjectSummary(f.owner, f.project.id)).toEqual(
      before,
    );
  });

  it("rejects revoking or demoting the last Owner", async () => {
    const f = await membershipFixture();
    await expect(
      f.catalog.removeMember(f.owner, f.project.id, f.owner.userId, 1),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      f.catalog.changeMemberRole(
        f.owner,
        f.project.id,
        f.owner.userId,
        "viewer",
        1,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(await f.ownerCount()).toBe(1);
    expect(await f.member(f.owner.userId)).toMatchObject({
      role: "owner",
      version: 1,
    });
  });

  it("transfers atomically, rejects stale versions and preserves researcher", async () => {
    const f = await membershipFixture();
    const target = await f.register("Target");
    const researcher = await f.register("Legacy researcher");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      target.userId,
      "administrator",
    );
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      researcher.userId,
      "researcher",
    );
    const ownerVersion = await f.version(f.owner.userId);
    const targetVersion = await f.version(target.userId);
    const researcherVersion = await f.version(researcher.userId);
    await expect(
      f.catalog.transferOwnership(
        f.owner,
        f.project.id,
        target.userId,
        ownerVersion + 1,
        targetVersion,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      f.catalog.transferOwnership(
        f.owner,
        f.project.id,
        target.userId,
        ownerVersion,
        targetVersion + 1,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await f.member(f.owner.userId)).toMatchObject({
      role: "owner",
      version: ownerVersion,
    });
    expect(await f.member(target.userId)).toMatchObject({
      role: "administrator",
      version: targetVersion,
    });
    await f.catalog.transferOwnership(
      f.owner,
      f.project.id,
      target.userId,
      ownerVersion,
      targetVersion,
    );
    expect(await f.ownerCount()).toBe(1);
    expect(await f.member(target.userId)).toMatchObject({ role: "owner" });
    expect(await f.version(target.userId)).toBeGreaterThan(targetVersion);
    expect(await f.member(f.owner.userId)).toMatchObject({
      role: "administrator",
    });
    expect(await f.version(f.owner.userId)).toBeGreaterThan(ownerVersion);
    expect(await f.version(f.owner.userId)).not.toBe(
      await f.version(target.userId),
    );
    expect(await f.member(researcher.userId)).toMatchObject({
      role: "researcher",
      version: researcherVersion,
    });
    expect(await f.catalog.listMembers(f.owner, f.project.id)).toHaveLength(3);
    expect(await f.catalog.listMembers(target, f.project.id)).toHaveLength(3);
    await expect(
      f.catalog.transferOwnership(
        f.owner,
        f.project.id,
        target.userId,
        ownerVersion,
        targetVersion,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(await f.catalog.listMembers(researcher, f.project.id)).toHaveLength(
      3,
    );
    await expect(
      f.catalog.getProject(researcher, f.project.id),
    ).resolves.toMatchObject({ id: f.project.id });
  });

  it("rejects self-transfer and transfers to non-members or unknown users", async () => {
    const f = await membershipFixture();
    const outsider = await f.register("Outsider");
    await expect(
      f.catalog.transferOwnership(f.owner, f.project.id, f.owner.userId, 1, 1),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      f.catalog.transferOwnership(f.owner, f.project.id, outsider.userId, 1, 1),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      f.catalog.transferOwnership(f.owner, f.project.id, randomUUID(), 1, 1),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      inviteAndAcceptFixtureMember(
        f.catalog,
        f.owner,
        f.project.id,
        randomUUID(),
        "viewer",
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(await f.ownerCount()).toBe(1);
  });

  it("rejects case-variant self-transfer without changing the Owner", async () => {
    const f = await membershipFixture("abcdef01-2345-4678-9abc-def012345678");
    await expect(
      f.catalog.transferOwnership(
        f.owner,
        f.project.id,
        f.owner.userId.toUpperCase(),
        1,
        1,
      ),
    ).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(await f.member(f.owner.userId)).toMatchObject({
      role: "owner",
      version: 1,
    });
    expect(await f.ownerCount()).toBe(1);
  });

  it("rolls back the Owner demotion if the target promotion changes no row", async () => {
    const f = await membershipFixture();
    const target = await f.register("Target");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      target.userId,
      "administrator",
    );
    const ownerBefore = await f.member(f.owner.userId);
    const targetBefore = await f.member(target.userId);
    await f.database.exec(`
      CREATE FUNCTION skip_owner_promotion() RETURNS trigger AS $$
      BEGIN
        RETURN NULL;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER skip_owner_promotion
      BEFORE UPDATE ON project_members FOR EACH ROW
      WHEN (NEW.role = 'owner') EXECUTE FUNCTION skip_owner_promotion();
    `);
    await expect(
      f.catalog.transferOwnership(
        f.owner,
        f.project.id,
        target.userId,
        ownerBefore!.version,
        targetBefore!.version,
      ),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: "Target version has changed.",
    });
    expect(await f.member(f.owner.userId)).toEqual(ownerBefore);
    expect(await f.member(target.userId)).toEqual(targetBefore);
    expect(await f.ownerCount()).toBe(1);
  });

  it("serializes conflicting ownership transfers to a single Owner", async () => {
    const f = await membershipFixture();
    const first = await f.register("First target");
    const second = await f.register("Second target");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      first.userId,
      "administrator",
    );
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      second.userId,
      "administrator",
    );
    const ownerVersion = await f.version(f.owner.userId);
    const firstVersion = await f.version(first.userId);
    const secondVersion = await f.version(second.userId);
    const results = await Promise.allSettled([
      f.catalog.transferOwnership(
        f.owner,
        f.project.id,
        first.userId,
        ownerVersion,
        firstVersion,
      ),
      f.catalog.transferOwnership(
        f.owner,
        f.project.id,
        second.userId,
        ownerVersion,
        secondVersion,
      ),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await f.ownerCount()).toBe(1);
    expect(
      [
        (await f.member(first.userId))?.role,
        (await f.member(second.userId))?.role,
      ].filter((role) => role === "owner"),
    ).toHaveLength(1);
  });

  it("serializes concurrent transfer/revoke in PGlite without becoming ownerless", async () => {
    const f = await membershipFixture();
    const target = await f.register("Target");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      target.userId,
      "administrator",
    );
    const ownerVersion = await f.version(f.owner.userId);
    const targetVersion = await f.version(target.userId);
    const results = await Promise.allSettled([
      f.catalog.transferOwnership(
        f.owner,
        f.project.id,
        target.userId,
        ownerVersion,
        targetVersion,
      ),
      f.catalog.removeMember(
        f.owner,
        f.project.id,
        target.userId,
        targetVersion,
      ),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await f.ownerCount()).toBe(1);
    const ownerState = await f.member(f.owner.userId);
    const targetState = await f.member(target.userId);
    expect([ownerState?.role, targetState?.role]).toContain("owner");
  });

  it("denies Editor/Viewer/researcher/nonmember management and cross-project enumeration", async () => {
    const f = await membershipFixture();
    const editor = await f.register("Editor");
    const viewer = await f.register("Viewer");
    const researcher = await f.register("Researcher");
    const outsider = await f.register("Outsider");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      editor.userId,
      "editor",
    );
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      viewer.userId,
      "viewer",
    );
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      researcher.userId,
      "researcher",
    );
    const editorBefore = await f.member(editor.userId);
    expect(editorBefore).toMatchObject({ role: "editor" });
    for (const actor of [editor, viewer, researcher, outsider]) {
      if (actor === outsider) {
        await expect(
          f.catalog.listMembers(actor, f.project.id),
        ).rejects.toMatchObject({ statusCode: 403 });
      } else {
        expect(
          (await f.catalog.listMembers(actor, f.project.id)).every(
            (member) => member.verifiedEmail == null,
          ),
        ).toBe(true);
      }
      await expect(
        f.catalog.removeMember(actor, f.project.id, f.owner.userId, 1),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        inviteAndAcceptFixtureMember(
          f.catalog,
          actor,
          f.project.id,
          outsider.userId,
          "viewer",
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        f.catalog.changeMemberRole(
          actor,
          f.project.id,
          viewer.userId,
          "editor",
          1,
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        f.catalog.transferOwnership(actor, f.project.id, outsider.userId, 1, 1),
      ).rejects.toMatchObject({ statusCode: 403 });
    }
    const other = await f.catalog.createProject(outsider, { name: "Other" });
    await expect(
      f.catalog.listMembers(f.owner, other.id),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      inviteAndAcceptFixtureMember(
        f.catalog,
        f.owner,
        other.id,
        editor.userId,
        "viewer",
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(await f.member(editor.userId)).toEqual(editorBefore);
  });

  it("rejects a forged actor identity and keeps researcher write access", async () => {
    const f = await membershipFixture();
    const researcher = await f.register("Researcher");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      researcher.userId,
      "researcher",
    );
    const researcherBefore = await f.member(researcher.userId);
    expect(researcherBefore).toMatchObject({ role: "researcher" });
    const forged: AuthenticatedActor = {
      userId: f.owner.userId,
      externalSubject: "fixture:forged",
    };
    await expect(
      inviteAndAcceptFixtureMember(
        f.catalog,
        forged,
        f.project.id,
        researcher.userId,
        "editor",
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      f.catalog.transferOwnership(
        forged,
        f.project.id,
        researcher.userId,
        1,
        1,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    const video = await f.catalog.addVideo(researcher, f.project.id, {
      youtubeVideoId: "membershipFixture1",
      canonicalUrl: "https://www.youtube.com/watch?v=membershipFixture1",
      title: "Researcher video",
    });
    expect(video.youtubeVideoId).toBe("membershipFixture1");
    expect(await f.ownerCount()).toBe(1);
    expect(await f.member(researcher.userId)).toEqual(researcherBefore);
  });
});

describe("transcription batch retry and archive", () => {
  it.each(["retryable", "permanent", "canceled"] as const)(
    "resubmits a %s terminal job without silently starting another attempt",
    async (terminal) => {
      const { database, catalog } = await authorityCatalog();
      const owner = authorityActor("resubmit-owner");
      await catalog.registerUser(owner, "Resubmit Owner", "resubmit_owner");
      const project = await catalog.createProject(owner, {
        name: "Resubmission fixture",
      });
      const submit = () =>
        catalog.createTranscriptionBatch(owner, {
          projectId: project.id,
          name: "Immediate fixture",
          options: {
            targetLanguage: "en",
            transcriptionProfile: "default",
            sourcePolicy: "prefer-existing",
            executionLocation: "local",
            priority: "normal",
          },
          items: [
            {
              inputIndex: 0,
              input: "https://youtu.be/RetryItem01",
              status: "ready",
              processingNeed: "transcription",
              youtubeVideoId: "RetryItem01",
              canonicalUrl: "https://www.youtube.com/watch?v=RetryItem01",
              title: "Resubmission fixture",
              sourceLanguage: "en",
            },
          ],
        });
      const original = await submit();
      const jobId = original.items[0]!.jobId;
      const retryable = terminal === "retryable";
      const error = {
        code: "temporary_caption_failure",
        message: "Synthetic caption failure.",
        retryable,
      };
      let attempt = 0;
      if (terminal === "canceled") {
        await catalog.controlTranscriptionBatch(
          owner,
          project.id,
          original.batch.id,
          { action: "cancel_all", expectedVersion: original.batch.version },
        );
      } else {
        expect((await submit()).items[0]).toMatchObject({
          jobId,
          state: "queued",
        });
        const claim = await catalog.claimTranscriptionJob(owner, "local", 120);
        expect(claim?.job.id).toBe(jobId);
        attempt = claim!.lease.attempt;
        expect((await submit()).items[0]).toMatchObject({
          jobId,
          state: "queued",
        });
        expect(
          await catalog.claimTranscriptionJob(owner, "local", 120),
        ).toBeUndefined();
        await catalog.failTranscriptionJob(owner, claim!.job.id, {
          attempt,
          ...error,
        });
      }
      const state = terminal === "canceled" ? "canceled" : "failed";
      const resubmitted = await submit();
      const item = resubmitted.items[0]!;
      expect(item).toMatchObject({ jobId, state, attempt });
      expect(item.error).toEqual(state === "failed" ? error : undefined);
      expect(resubmitted.progress).toMatchObject({
        queued: 0,
        failed: state === "failed" ? 1 : 0,
        canceled: state === "canceled" ? 1 : 0,
        retryableFailed: retryable ? 1 : 0,
      });
      expect(
        (
          await catalog.getTranscriptionBatch(
            owner,
            project.id,
            resubmitted.batch.id,
          )
        ).items[0],
      ).toEqual(item);
      expect(
        (
          await database.query(
            "SELECT state, attempt FROM jobs WHERE project_id=$1 AND kind='transcription'",
            [project.id],
          )
        ).rows,
      ).toEqual([{ state, attempt }]);
      expect(
        await catalog.claimTranscriptionJob(owner, "local", 120),
      ).toBeUndefined();
      if (state === "failed") {
        const before = await catalog.getTranscriptionBatch(
          owner,
          project.id,
          original.batch.id,
        );
        const failedItem = before.items[0]!;
        expect(failedItem.version).toBeGreaterThan(original.items[0]!.version);
        const snapshot = async () => ({
          batch: await catalog.getTranscriptionBatch(
            owner,
            project.id,
            original.batch.id,
          ),
          job: (
            await database.query("SELECT * FROM jobs WHERE id = $1", [jobId])
          ).rows,
          receipts: (
            await database.query(
              "SELECT * FROM transcription_batch_item_cancel_commands WHERE item_id = $1",
              [failedItem.id],
            )
          ).rows,
          requests: (
            await database.query(
              "SELECT * FROM transcription_job_cancel_requests WHERE job_id = $1",
              [jobId],
            )
          ).rows,
        });
        const evidence = await snapshot();
        for (const expectedVersion of [
          original.items[0]!.version,
          failedItem.version,
        ]) {
          await expect(
            catalog.cancelTranscriptionBatchItem(
              owner,
              project.id,
              original.batch.id,
              failedItem.id,
              {
                idempotencyKey: `failed-cancel-${expectedVersion}`,
                expectedVersion,
              },
            ),
          ).rejects.toMatchObject({ code: "conflict" });
          expect(await snapshot()).toEqual(evidence);
        }
      }
      const retry = catalog.retryTranscriptionBatchItem(
        owner,
        project.id,
        resubmitted.batch.id,
        item.id,
        {
          idempotencyKey: "explicit-resubmit-retry",
          expectedVersion: item.version,
        },
      );
      if (!retryable) {
        await expect(retry).rejects.toMatchObject({ code: "conflict" });
        return;
      }
      await expect(retry).resolves.toMatchObject({
        outcome: "queued",
        item: { id: item.id, state: "queued" },
      });
      const reclaimed = await catalog.claimTranscriptionJob(
        owner,
        "local",
        120,
      );
      expect(reclaimed?.job.id).toBe(jobId);
      expect(reclaimed?.lease.attempt).toBe(attempt + 1);
    },
  );

  it("retries one exact failed item and archives only after every item is canceled", async () => {
    const { catalog } = await authorityCatalog();
    const owner = authorityActor("batch-repair-owner");
    await catalog.registerUser(
      owner,
      "Batch Repair Owner",
      "batch_repair_owner",
    );
    const project = await catalog.createProject(owner, {
      name: "Batch repair project",
    });
    const created = await catalog.createTranscriptionBatch(owner, {
      projectId: project.id,
      name: "Retry then archive",
      options: {
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy: "prefer-existing",
        executionLocation: "local",
        priority: "normal",
      },
      items: [
        {
          inputIndex: 0,
          input: "https://www.youtube.com/watch?v=RetryItem01",
          status: "ready",
          processingNeed: "transcription",
          youtubeVideoId: "RetryItem01",
          canonicalUrl: "https://www.youtube.com/watch?v=RetryItem01",
          title: "Retry item fixture",
          sourceLanguage: "en",
        },
      ],
    });
    await expect(
      catalog.archiveTranscriptionBatch(owner, project.id, created.batch.id, {
        idempotencyKey: "archive-live-batch",
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    const claim = await catalog.claimTranscriptionJob(owner, "local", 120);
    await catalog.failTranscriptionJob(owner, claim!.job.id, {
      attempt: claim!.lease.attempt,
      code: "temporary_caption_failure",
      message: "Caption provider is temporarily unavailable.",
      retryable: true,
    });
    const failed = await catalog.getTranscriptionBatch(
      owner,
      project.id,
      created.batch.id,
    );
    const failedItem = failed.items[0]!;
    expect(failedItem).toMatchObject({
      state: "failed",
      error: { retryable: true },
    });
    const retryCommand = {
      idempotencyKey: "retry-exact-item",
      expectedVersion: failedItem.version,
    };
    const retried = await catalog.retryTranscriptionBatchItem(
      owner,
      project.id,
      created.batch.id,
      failedItem.id,
      retryCommand,
    );
    expect(retried).toMatchObject({
      outcome: "queued",
      item: { id: failedItem.id, state: "queued" },
    });
    await expect(
      catalog.retryTranscriptionBatchItem(
        owner,
        project.id,
        created.batch.id,
        failedItem.id,
        retryCommand,
      ),
    ).resolves.toEqual(retried);

    const canceled = await catalog.controlTranscriptionBatch(
      owner,
      project.id,
      created.batch.id,
      { action: "cancel_all", expectedVersion: 2 },
    );
    expect(canceled).toMatchObject({
      batch: { dispatchStatus: "canceled", version: 3 },
      progress: { canceled: 1 },
    });
    const archiveCommand = {
      idempotencyKey: "archive-canceled-batch",
      expectedVersion: 3,
    };
    const archived = await catalog.archiveTranscriptionBatch(
      owner,
      project.id,
      created.batch.id,
      archiveCommand,
    );
    expect(archived).toMatchObject({
      outcome: "archived",
      batch: {
        id: created.batch.id,
        archivedBy: owner.userId,
        dispatchStatus: "canceled",
        version: 4,
      },
    });
    await expect(
      catalog.archiveTranscriptionBatch(
        owner,
        project.id,
        created.batch.id,
        archiveCommand,
      ),
    ).resolves.toEqual(archived);
    await expect(
      catalog.listTranscriptionBatches(owner, project.id),
    ).resolves.toEqual({ batches: [] });
    await expect(
      catalog.getTranscriptionBatch(owner, project.id, created.batch.id),
    ).resolves.toMatchObject({
      batch: { id: created.batch.id, archivedBy: owner.userId, version: 4 },
      progress: { canceled: 1 },
    });
  });
});

describe("source captions preference", () => {
  it("authorizes per-project settings, persists evidence and replays before stale checks", async () => {
    let now = new Date("2026-12-09T10:00:00.000Z");
    const { database, catalog } = await authorityCatalog(() => now);
    const owner = authorityActor("captions-owner");
    const admin = authorityActor("captions-admin");
    const editor = authorityActor("captions-editor");
    const researcher = authorityActor("captions-researcher");
    const viewer = authorityActor("captions-viewer");
    const outsider = authorityActor("captions-outsider");
    for (const [actor, handle] of [
      [owner, "captions_owner"],
      [admin, "captions_admin"],
      [editor, "captions_editor"],
      [researcher, "captions_researcher"],
      [viewer, "captions_viewer"],
      [outsider, "captions_outsider"],
    ] as const) {
      await catalog.registerUser(actor, handle, handle);
    }
    const project = await catalog.createProject(owner, { name: "Captions" });
    const other = await catalog.createProject(owner, {
      name: "Other captions",
    });
    for (const [actor, role] of [
      [admin, "administrator"],
      [editor, "editor"],
      [researcher, "researcher"],
      [viewer, "viewer"],
    ] as const) {
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        actor.userId,
        role,
      );
    }
    const command = {
      preferred: false,
      expectedVersion: 1,
      idempotencyKey: "same-key",
    };
    const initial = { preferred: true, version: 1 };
    for (const actor of [owner, admin, editor, researcher, viewer]) {
      expect(await catalog.getProjectSourceCaptions(actor, project.id)).toEqual(
        initial,
      );
    }
    for (const actor of [editor, researcher, viewer, outsider]) {
      await expect(
        catalog.updateProjectSourceCaptions(actor, project.id, command),
      ).rejects.toMatchObject({ code: "project_access_denied" });
    }
    await expect(
      catalog.getProjectSourceCaptions(outsider, project.id),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await expect(
      catalog.updateProjectSourceCaptions(admin, other.id, command),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    expect(await catalog.getProjectSourceCaptions(owner, project.id)).toEqual(
      initial,
    );
    expect(
      (await database.query("SELECT * FROM project_settings_commands")).rows,
    ).toEqual([]);
    const first = await catalog.updateProjectSourceCaptions(
      owner,
      project.id,
      command,
    );
    expect(first).toEqual({
      preferred: false,
      version: 2,
      updatedBy: {
        userId: owner.userId,
        handle: "captions_owner",
        displayName: "captions_owner",
      },
      updatedAt: now.toISOString(),
    });
    expect(await catalog.getProjectSourceCaptions(viewer, project.id)).toEqual(
      first,
    );
    expect(await catalog.getProjectSourceCaptions(owner, other.id)).toEqual(
      initial,
    );
    expect(
      (await catalog.getProjectLocalProcessingStatus(owner, project.id)).policy,
    ).toEqual({ state: "automatic", version: 1 });
    const stale = catalog.updateProjectSourceCaptions(admin, project.id, {
      ...command,
      idempotencyKey: "stale",
    });
    await expect(stale).rejects.toBeInstanceOf(CatalogStaleChangeError);
    await expect(stale).rejects.toMatchObject({
      statusCode: 409,
      code: "stale_change",
      current: first,
    });
    await expect(
      catalog.updateProjectSourceCaptions(owner, project.id, {
        ...command,
        preferred: true,
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect(
      (await database.query("SELECT * FROM project_settings_commands")).rows,
    ).toHaveLength(1);
    now = new Date("2026-12-09T11:00:00.000Z");
    const second = await catalog.updateProjectSourceCaptions(
      admin,
      project.id,
      { ...command, preferred: true, expectedVersion: 2 },
    );
    expect(second).toMatchObject({
      preferred: true,
      version: 3,
      updatedBy: { userId: admin.userId },
      updatedAt: now.toISOString(),
    });
    expect(
      await catalog.updateProjectSourceCaptions(owner, project.id, command),
    ).toEqual(first);
    expect(await catalog.getProjectSourceCaptions(owner, project.id)).toEqual(
      second,
    );
    const crossProject = await catalog.updateProjectSourceCaptions(
      owner,
      other.id,
      command,
    );
    expect(crossProject).toEqual({
      preferred: false,
      version: 2,
      updatedBy: expect.objectContaining({ userId: owner.userId }),
      updatedAt: now.toISOString(),
    });
    expect(crossProject.updatedAt).not.toBe(first.updatedAt);
    expect(await catalog.getProjectSourceCaptions(owner, other.id)).toEqual(
      crossProject,
    );
    expect(
      (await database.query("SELECT * FROM project_settings_commands")).rows,
    ).toHaveLength(3);
    await database.query(
      "DELETE FROM project_members WHERE project_id = $1 AND user_id = $2",
      [project.id, admin.userId],
    );
    await expect(
      catalog.updateProjectSourceCaptions(admin, project.id, {
        ...command,
        preferred: true,
        expectedVersion: 2,
      }),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    expect(await catalog.getProjectSourceCaptions(owner, project.id)).toEqual({
      ...second,
      updatedBy: {
        userId: admin.userId,
        handle: "former_member",
        displayName: "Former project member",
      },
    });
    expect(
      (
        await database.query(
          "SELECT source_captions_preferred, source_captions_version, source_captions_updated_by FROM projects WHERE id = $1",
          [project.id],
        )
      ).rows,
    ).toEqual([
      {
        source_captions_preferred: true,
        source_captions_version: 3,
        source_captions_updated_by: admin.userId,
      },
    ]);
    expect(
      (
        await database.query(
          "SELECT setting, actor_id, response_json FROM project_settings_commands WHERE project_id = $1 ORDER BY created_at",
          [project.id],
        )
      ).rows,
    ).toEqual([
      {
        setting: "source_captions",
        actor_id: owner.userId,
        response_json: first,
      },
      {
        setting: "source_captions",
        actor_id: admin.userId,
        response_json: second,
      },
    ]);
    expect(
      (await database.query("SELECT * FROM transcription_batches")).rows,
    ).toEqual([]);
  });
});

describe("project local processing policy", () => {
  it("keeps automatic source captions policy buckets immutable across toggles, pause, and language requeue", async () => {
    const { database, catalog } = await authorityCatalog();
    const actor = authorityActor("automatic-captions");
    await catalog.registerUser(actor, "Automatic captions");
    const project = await catalog.createProject(actor, {
      name: "Automatic captions",
    });
    const add = (id: string, known = true) =>
      catalog.addVideo(
        actor,
        project.id,
        {
          youtubeVideoId: id,
          canonicalUrl: `https://www.youtube.com/watch?v=${id}`,
          title: id,
          durationMs: 1000,
          ...(known ? { sourceLanguage: "en" } : {}),
        },
        { automaticLocalProcessing: true },
      );
    const rows = async () =>
      (
        await database.query<{
          batch_id: string;
          catalog_video_id: string;
          source_policy: string;
          job_policy: string | null;
          item_id: string;
          version: number;
          state: string;
        }>(
          `SELECT b.id AS batch_id, b.source_policy, bi.catalog_video_id,
              bi.id AS item_id, bi.version, bi.state, j.payload->>'sourcePolicy' AS job_policy
       FROM transcription_batches b
       JOIN transcription_batch_items bi ON bi.batch_id = b.id
       LEFT JOIN jobs j ON j.id = bi.job_id
       WHERE b.project_id = $1 AND b.processing_origin = 'project_local'
       ORDER BY bi.catalog_video_id`,
          [project.id],
        )
      ).rows;
    const first = await add("AutoCap0001");
    const unknown = await add("AutoCap0002", false);
    // Park the unreported language the way the worker does when captions
    // cannot settle it, so the requeue below still crosses policy buckets.
    await database.query(
      `UPDATE jobs SET state = 'needs_user_action'
       WHERE payload->>'catalogVideoId' = $1`,
      [unknown.id],
    );
    await database.query(
      `UPDATE transcription_batch_items
       SET state = 'needs_language_confirmation' WHERE catalog_video_id = $1`,
      [unknown.id],
    );
    const original = await rows();
    const firstItem = original.find(
      (row) => row.catalog_video_id === first.id,
    )!;
    const unknownItem = original.find(
      (row) => row.catalog_video_id === unknown.id,
    )!;
    expect(firstItem).toMatchObject({
      source_policy: "captions-then-generate",
      job_policy: "captions-then-generate",
    });
    expect(unknownItem).toMatchObject({
      batch_id: firstItem.batch_id,
      state: "needs_language_confirmation",
      job_policy: "captions-then-generate",
    });

    await catalog.updateProjectSourceCaptions(actor, project.id, {
      preferred: false,
      expectedVersion: 1,
      idempotencyKey: "off",
    });
    expect(await rows()).toEqual(original);
    const off = await add("AutoCap0003");
    const offItem = (await rows()).find(
      (row) => row.catalog_video_id === off.id,
    )!;
    expect(offItem).toMatchObject({
      source_policy: "force-generate",
      job_policy: "force-generate",
    });
    expect(offItem.batch_id).not.toBe(firstItem.batch_id);
    await add("AutoCap0001");
    await add("AutoCap0003");
    expect(await rows()).toHaveLength(3);
    await catalog.confirmProjectVideoLanguageDecision(
      actor,
      project.id,
      unknown.id,
      {
        idempotencyKey: "confirm-original-bucket",
        expectedDecisionVersion: 0,
        resolvedLanguage: "en",
        basis: "user_confirmation",
        batchItemId: unknownItem.item_id,
        expectedBatchItemVersion: unknownItem.version,
      },
    );
    expect(
      (await rows()).find((row) => row.catalog_video_id === unknown.id),
    ).toMatchObject({
      batch_id: firstItem.batch_id,
      source_policy: "captions-then-generate",
      job_policy: "captions-then-generate",
      state: "queued",
    });

    await catalog.updateProjectLocalProcessing(actor, project.id, {
      state: "paused",
      expectedVersion: 1,
      idempotencyKey: "pause",
    });
    const paused = await add("AutoCap0004");
    expect(await rows()).toHaveLength(3);
    expect(
      await catalog.claimTranscriptionJob(actor, "local", 120),
    ).toBeUndefined();
    await catalog.updateProjectSourceCaptions(actor, project.id, {
      preferred: true,
      expectedVersion: 2,
      idempotencyKey: "on",
    });
    expect(await rows()).toHaveLength(3);
    expect(
      await catalog.updateProjectLocalProcessing(actor, project.id, {
        state: "automatic",
        expectedVersion: 2,
        idempotencyKey: "resume",
      }),
    ).toMatchObject({ enqueuedCount: 1, remainingUnprocessedCount: 0 });
    const last = await add("AutoCap0005");
    const final = await rows();
    expect(final).toHaveLength(5);
    for (const video of [first, unknown, paused, last]) {
      expect(
        final.find((row) => row.catalog_video_id === video.id),
      ).toMatchObject({
        batch_id: firstItem.batch_id,
        source_policy: "captions-then-generate",
        job_policy: "captions-then-generate",
      });
    }
    expect(final.find((row) => row.catalog_video_id === off.id)).toEqual(
      offItem,
    );
    expect(await catalog.listTranscriptionBatches(actor, project.id)).toEqual({
      batches: [],
    });
    for (const batchId of [firstItem.batch_id, offItem.batch_id]) {
      await expect(
        catalog.controlTranscriptionBatch(actor, project.id, batchId, {
          action: "pause_pending",
          expectedVersion: 1,
        }),
      ).rejects.toMatchObject({ code: "conflict" });
    }
    expect(
      await catalog.getProjectLocalProcessingStatus(actor, project.id),
    ).toMatchObject({
      workload: {
        queuedJobs: 5,
        activeJobs: 0,
        queuedKnownDurationMs: 5000,
        unprocessedActiveVideoCount: 0,
      },
    });
    const worklist = await catalog.listProjectVideoWorklist(actor, project.id, {
      limit: 50,
      view: "all",
    });
    expect(worklist.items).toHaveLength(5);
    for (const row of final) {
      expect(
        worklist.items.find((item) => item.video.id === row.catalog_video_id)
          ?.processing,
      ).toMatchObject({
        batchId: row.batch_id,
        batchItemId: row.item_id,
      });
    }
  });

  it("exposes the exact hidden automatic failed item through the worklist and requeues it by version", async () => {
    const { catalog } = await authorityCatalog();
    const actor = authorityActor("automatic-retry");
    await catalog.registerUser(actor, "Automatic Retry", "automatic_retry");
    const project = await catalog.createProject(actor, {
      name: "Automatic retry",
    });
    const video = await catalog.addVideo(
      actor,
      project.id,
      {
        youtubeVideoId: "RetryItem01",
        canonicalUrl: "https://www.youtube.com/watch?v=RetryItem01",
        title: "Generated retry fixture",
        sourceLanguage: "en",
      },
      { automaticLocalProcessing: true },
    );
    const claim = await catalog.claimTranscriptionJob(actor, "local", 120);
    expect(claim).toBeDefined();
    await catalog.failTranscriptionJob(actor, claim!.job.id, {
      attempt: claim!.lease.attempt,
      code: "temporary_failure",
      message: "Generated retryable failure",
      retryable: true,
    });
    await expect(
      catalog.listTranscriptionBatches(actor, project.id),
    ).resolves.toEqual({ batches: [] });
    const page = await catalog.listProjectVideoWorklist(actor, project.id, {
      limit: 50,
      view: "all",
    });
    const processing = page.items.find(
      (item) => item.video.id === video.id,
    )!.processing;
    expect(processing).toMatchObject({
      state: "failed",
      jobId: claim!.job.id,
      error: { retryable: true },
    });
    const detail = await catalog.getTranscriptionBatch(
      actor,
      project.id,
      processing.batchId!,
    );
    const item = detail.items.find(
      (candidate) => candidate.id === processing.batchItemId,
    )!;
    expect(item).toMatchObject({
      catalogVideoId: video.id,
      state: "failed",
      error: { retryable: true },
    });
    const result = await catalog.retryTranscriptionBatchItem(
      actor,
      project.id,
      detail.batch.id,
      item.id,
      {
        idempotencyKey: "retry-generated-automatic-item",
        expectedVersion: item.version,
      },
    );
    expect(result).toMatchObject({
      outcome: "queued",
      item: { id: item.id, state: "queued" },
    });
    await expect(
      catalog.listTranscriptionBatches(actor, project.id),
    ).resolves.toEqual({ batches: [] });
    const reclaimed = await catalog.claimTranscriptionJob(actor, "local", 120);
    expect(reclaimed?.job.id).toBe(claim!.job.id);
    expect(reclaimed?.lease.attempt).toBe(claim!.lease.attempt + 1);
  });

  it("automates direct ingest, gates local starts, and replays Administrator policy commands", async () => {
    const { database, catalog } = await authorityCatalog();
    const owner = authorityActor("local-policy-owner");
    const administrator = authorityActor("local-policy-administrator");
    const researcher = authorityActor("local-policy-researcher");
    const viewer = authorityActor("local-policy-viewer");
    const outsider = authorityActor("local-policy-outsider");
    await Promise.all([
      catalog.registerUser(owner, "Local Policy Owner", "local_policy_owner"),
      catalog.registerUser(
        administrator,
        "Local Policy Administrator",
        "local_policy_administrator",
      ),
      catalog.registerUser(
        researcher,
        "Local Policy Researcher",
        "local_policy_researcher",
      ),
      catalog.registerUser(
        viewer,
        "Local Policy Viewer",
        "local_policy_viewer",
      ),
      catalog.registerUser(
        outsider,
        "Local Policy Outsider",
        "local_policy_outsider",
      ),
    ]);
    const project = await catalog.createProject(owner, {
      name: "Automatic local processing",
    });
    const otherProject = await catalog.createProject(outsider, {
      name: "Other local processing",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      administrator.userId,
      "administrator",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      researcher.userId,
      "researcher",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      viewer.userId,
      "viewer",
    );
    await expect(
      catalog.getProjectLocalProcessingStatus(owner, project.id),
    ).resolves.toMatchObject({
      projectId: project.id,
      policy: { state: "automatic", version: 1 },
      workload: { queuedJobs: 0, activeJobs: 0 },
    });

    const firstMetadata = {
      youtubeVideoId: "AutomaticLocal1",
      canonicalUrl: "https://www.youtube.com/watch?v=AutomaticLocal1",
      title: "Automatic local fixture",
      durationMs: 60_000,
      sourceLanguage: "en",
    };
    const [first, replayed] = await Promise.all([
      catalog.addVideo(owner, project.id, firstMetadata, {
        automaticLocalProcessing: true,
      }),
      catalog.addVideo(owner, project.id, firstMetadata, {
        automaticLocalProcessing: true,
      }),
    ]);
    expect(replayed.id).toBe(first.id);
    const automaticRows = await database.query<{
      batch_count: string;
      item_count: string;
      job_count: string;
    }>(
      `SELECT
         (SELECT count(*) FROM transcription_batches
          WHERE project_id = $1 AND processing_origin = 'project_local')::text
            AS batch_count,
         (SELECT count(*) FROM transcription_batch_items bi
          JOIN transcription_batches b ON b.id = bi.batch_id
          WHERE b.project_id = $1 AND b.processing_origin = 'project_local')::text
            AS item_count,
         (SELECT count(*) FROM jobs
          WHERE project_id = $1 AND kind = 'transcription')::text AS job_count`,
      [project.id],
    );
    expect(automaticRows.rows[0]).toEqual({
      batch_count: "1",
      item_count: "1",
      job_count: "1",
    });
    const automaticItem = (
      await database.query<{ batch_id: string; job_id: string }>(
        `SELECT bi.batch_id, bi.job_id
         FROM transcription_batch_items bi
         JOIN transcription_batches b ON b.id = bi.batch_id
         WHERE b.project_id = $1 AND b.processing_origin = 'project_local'`,
        [project.id],
      )
    ).rows[0]!;
    await expect(
      catalog.listTranscriptionBatches(owner, project.id),
    ).resolves.toEqual({ batches: [] });
    await expect(
      catalog.controlTranscriptionBatch(
        owner,
        project.id,
        automaticItem.batch_id,
        {
          action: "pause_pending",
          expectedVersion: 1,
        },
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      catalog.getProjectLocalProcessingStatus(researcher, project.id),
    ).resolves.toMatchObject({
      workload: {
        queuedJobs: 1,
        activeJobs: 0,
        queuedKnownDurationMs: 60_000,
        queuedUnknownDurationCount: 0,
      },
    });
    await expect(
      catalog.updateProjectLocalProcessing(researcher, project.id, {
        state: "paused",
        expectedVersion: 1,
        idempotencyKey: "researcher-cannot-pause",
      }),
    ).rejects.toMatchObject({ code: "project_access_denied" });

    const pauseCommand = {
      state: "paused" as const,
      expectedVersion: 1,
      idempotencyKey: "pause-local-v1",
    };
    const paused = await catalog.updateProjectLocalProcessing(
      administrator,
      project.id,
      pauseCommand,
    );
    expect(paused).toMatchObject({
      policy: {
        state: "paused",
        version: 2,
        updatedBy: { userId: administrator.userId },
      },
      enqueuedCount: 0,
      remainingUnprocessedCount: 0,
    });
    await expect(
      catalog.updateProjectLocalProcessing(
        administrator,
        project.id,
        pauseCommand,
      ),
    ).resolves.toEqual(paused);
    await expect(
      catalog.updateProjectLocalProcessing(administrator, project.id, {
        state: "automatic",
        expectedVersion: 2,
        idempotencyKey: pauseCommand.idempotencyKey,
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(catalog.listUndispatchedTranscriptionJobs()).resolves.toEqual(
      [],
    );
    await expect(
      catalog.markTranscriptionJobDispatched(automaticItem.job_id),
    ).resolves.toBe(false);
    await expect(
      catalog.claimTranscriptionJob(researcher, "local", 120),
    ).resolves.toBeUndefined();

    const pausedVideo = await catalog.addVideo(
      researcher,
      project.id,
      {
        youtubeVideoId: "AutomaticLocalPaused2",
        canonicalUrl: "https://www.youtube.com/watch?v=AutomaticLocalPaused2",
        title: "Paused automatic local fixture",
        sourceLanguage: "en",
      },
      { automaticLocalProcessing: true },
    );
    expect(pausedVideo.id).toBeTruthy();
    await expect(
      catalog.getProjectLocalProcessingStatus(owner, project.id),
    ).resolves.toMatchObject({
      policy: { state: "paused", version: 2 },
      workload: { queuedJobs: 1, unprocessedActiveVideoCount: 1 },
    });
    const resumed = await catalog.updateProjectLocalProcessing(
      owner,
      project.id,
      {
        state: "automatic",
        expectedVersion: 2,
        idempotencyKey: "resume-local-v2",
      },
    );
    expect(resumed).toMatchObject({
      policy: { state: "automatic", version: 3 },
      enqueuedCount: 1,
      remainingUnprocessedCount: 0,
      workload: {
        queuedJobs: 2,
        queuedKnownDurationMs: 60_000,
        queuedUnknownDurationCount: 1,
      },
    });
    await expect(
      catalog.updateProjectLocalProcessing(owner, otherProject.id, {
        state: "paused",
        expectedVersion: 3,
        idempotencyKey: "wrong-project-policy",
      }),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await expect(
      catalog.claimTranscriptionJob(researcher, "local", 120),
    ).resolves.toMatchObject({ job: { id: automaticItem.job_id } });
    await expect(
      catalog.getProjectLocalProcessingStatus(owner, project.id),
    ).resolves.toMatchObject({
      workload: { queuedJobs: 1, activeJobs: 1 },
    });
    await database.query(
      "DELETE FROM project_members WHERE project_id = $1 AND user_id = $2",
      [project.id, administrator.userId],
    );
    await expect(
      catalog.updateProjectLocalProcessing(administrator, project.id, {
        state: "paused",
        expectedVersion: 3,
        idempotencyKey: "removed-administrator",
      }),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await expect(
      catalog.getProjectLocalProcessingStatus(owner, project.id),
    ).resolves.toMatchObject({
      policy: {
        updatedBy: {
          userId: owner.userId,
          handle: "local_policy_owner",
        },
      },
    });
    await expect(
      catalog.getProjectLocalProcessingStatus(outsider, project.id),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count
           FROM project_local_processing_commands WHERE project_id = $1`,
          [project.id],
        )
      ).rows[0]!.count,
    ).toBe("2");
  });

  it("bounds resume catch-up to fifty active unprocessed videos", async () => {
    const { catalog } = await authorityCatalog();
    const owner = authorityActor("bounded-local-owner");
    await catalog.registerUser(
      owner,
      "Bounded Local Owner",
      "bounded_local_owner",
    );
    const project = await catalog.createProject(owner, {
      name: "Bounded local catch-up",
    });
    await catalog.updateProjectLocalProcessing(owner, project.id, {
      state: "paused",
      expectedVersion: 1,
      idempotencyKey: "pause-before-backlog",
    });
    for (let index = 0; index < 51; index += 1) {
      await catalog.addVideo(
        owner,
        project.id,
        {
          youtubeVideoId: `BoundedLocal${String(index).padStart(2, "0")}`,
          canonicalUrl: `https://www.youtube.com/watch?v=BoundedLocal${String(index).padStart(2, "0")}`,
          title: `Bounded local ${index}`,
          sourceLanguage: "en",
        },
        { automaticLocalProcessing: true },
      );
    }
    const firstResume = await catalog.updateProjectLocalProcessing(
      owner,
      project.id,
      {
        state: "automatic",
        expectedVersion: 2,
        idempotencyKey: "resume-first-fifty",
      },
    );
    expect(firstResume).toMatchObject({
      enqueuedCount: 50,
      remainingUnprocessedCount: 1,
      workload: { queuedJobs: 50, unprocessedActiveVideoCount: 1 },
    });
    const secondResume = await catalog.updateProjectLocalProcessing(
      owner,
      project.id,
      {
        state: "automatic",
        expectedVersion: 3,
        idempotencyKey: "resume-final-one",
      },
    );
    expect(secondResume).toMatchObject({
      enqueuedCount: 1,
      remainingUnprocessedCount: 0,
      workload: { queuedJobs: 51, unprocessedActiveVideoCount: 0 },
    });
  });

  it("governs normalized project keyword and alias suggestions with exact approval replay", async () => {
    const { catalog, database } = await authorityCatalog();
    const owner = authorityActor("keyword-owner");
    const administrator = authorityActor("keyword-administrator");
    const researcher = authorityActor("keyword-researcher");
    const viewer = authorityActor("keyword-viewer");
    const outsider = authorityActor("keyword-outsider");
    await Promise.all([
      catalog.registerUser(owner, "Keyword Owner", "keyword_owner"),
      catalog.registerUser(
        administrator,
        "Keyword Administrator",
        "keyword_administrator",
      ),
      catalog.registerUser(
        researcher,
        "Keyword Researcher",
        "keyword_researcher",
      ),
      catalog.registerUser(viewer, "Keyword Viewer", "keyword_viewer"),
      catalog.registerUser(outsider, "Keyword Outsider", "keyword_outsider"),
    ]);
    const project = await catalog.createProject(owner, {
      name: "Keyword governance",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      administrator.userId,
      "administrator",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      researcher.userId,
      "researcher",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      viewer.userId,
      "viewer",
    );
    await expect(
      catalog.listProjectKeywords(researcher, project.id),
    ).resolves.toEqual({
      projectId: project.id,
      currentUserId: researcher.userId,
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
    });

    const suggested = await catalog.suggestProjectKeyword(
      researcher,
      project.id,
      {
        proposedLabel: "Climate change",
        proposedDescription: "Positive literal research phrase",
        language: "en",
        phrase: " Climate   CHANGE ",
        rationale: "Core research vocabulary",
        idempotencyKey: "suggest-climate-v1",
      },
    );
    expect(suggested).toMatchObject({
      resolution: "created",
      suggestion: {
        normalizedPhrase: "climate change",
        state: "pending",
        proposedBy: { userId: researcher.userId },
      },
    });
    if (suggested.resolution === "already_approved") {
      throw new Error("Expected a pending suggestion.");
    }
    const suggestionId = suggested.suggestion.id;
    await expect(
      catalog.suggestProjectKeyword(researcher, project.id, {
        proposedLabel: "Climate change",
        proposedDescription: "Positive literal research phrase",
        language: "en",
        phrase: " Climate   CHANGE ",
        rationale: "Core research vocabulary",
        idempotencyKey: "suggest-climate-v1",
      }),
    ).resolves.toEqual(suggested);
    await expect(
      catalog.suggestProjectKeyword(administrator, project.id, {
        proposedLabel: "Duplicate label is ignored",
        language: "EN",
        phrase: "Ｃｌｉｍａｔｅ change",
        idempotencyKey: "equivalent-pending",
      }),
    ).resolves.toMatchObject({
      resolution: "existing_pending",
      suggestion: { id: suggestionId },
    });
    await expect(
      catalog.reviewProjectKeywordSuggestion(
        researcher,
        project.id,
        suggestionId,
        {
          action: "approve",
          expectedSuggestionVersion: 1,
          expectedKeywordSetVersion: 1,
          idempotencyKey: "researcher-cannot-approve",
        },
      ),
    ).rejects.toMatchObject({ code: "project_access_denied" });

    const approvalCommand = {
      action: "approve" as const,
      expectedSuggestionVersion: 1,
      expectedKeywordSetVersion: 1,
      idempotencyKey: "approve-climate-v1",
    };
    const approved = await catalog.reviewProjectKeywordSuggestion(
      administrator,
      project.id,
      suggestionId,
      approvalCommand,
    );
    expect(approved).toMatchObject({
      keywordSetVersion: 2,
      suggestion: { state: "approved", version: 2 },
      keyword: { label: "Climate change" },
      alias: {
        language: "en",
        normalizedPhrase: "climate change",
      },
    });
    await expect(
      catalog.reviewProjectKeywordSuggestion(
        administrator,
        project.id,
        suggestionId,
        approvalCommand,
      ),
    ).resolves.toEqual(approved);
    await expect(
      catalog.reviewProjectKeywordSuggestion(
        administrator,
        project.id,
        suggestionId,
        { ...approvalCommand, action: "reject" },
      ),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });

    const keywordId = approved.keyword!.id;
    // The keyword itself always matches, as when a Producer adds it directly.
    expect(
      approved.keyword!.aliases.map(({ language, phrase }) => [
        language,
        phrase,
      ]),
    ).toEqual([
      ["en", "Climate   CHANGE"],
      ["mul", "Climate change"],
    ]);
    const duplicateLabel = await catalog.suggestProjectKeyword(
      researcher,
      project.id,
      {
        proposedLabel: "Ｃｌｉｍａｔｅ   CHANGE",
        language: "en",
        phrase: "warming trend",
        idempotencyKey: "duplicate-normalized-label",
      },
    );
    if (duplicateLabel.resolution === "already_approved") {
      throw new Error("Expected a distinct pending phrase.");
    }
    await expect(
      catalog.reviewProjectKeywordSuggestion(
        administrator,
        project.id,
        duplicateLabel.suggestion.id,
        {
          action: "approve",
          expectedSuggestionVersion: 1,
          expectedKeywordSetVersion: 2,
          idempotencyKey: "reject-duplicate-normalized-label",
        },
      ),
    ).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("display label already exists"),
    });
    await expect(
      catalog.suggestProjectKeyword(researcher, project.id, {
        keywordId,
        language: "en-US",
        phrase: "climate change",
        idempotencyKey: "approved-regional-alias-is-distinct",
      }),
    ).resolves.toMatchObject({ resolution: "created" });
    const spanish = await catalog.suggestProjectKeyword(
      researcher,
      project.id,
      {
        keywordId,
        language: "es",
        phrase: "Cambio climático",
        idempotencyKey: "suggest-spanish-alias",
      },
    );
    expect(spanish).toMatchObject({ resolution: "created" });
    if (spanish.resolution === "already_approved") {
      throw new Error("Expected a pending Spanish alias.");
    }
    const rejected = await catalog.reviewProjectKeywordSuggestion(
      owner,
      project.id,
      spanish.suggestion.id,
      {
        action: "reject",
        expectedSuggestionVersion: 1,
        expectedKeywordSetVersion: 1,
        reason: "Use a more specific phrase",
        idempotencyKey: "reject-spanish-v1",
      },
    );
    expect(rejected).toMatchObject({
      keywordSetVersion: 2,
      suggestion: {
        state: "rejected",
        reviewReason: "Use a more specific phrase",
      },
    });
    await expect(
      catalog.reviewProjectKeywordSuggestion(
        owner,
        project.id,
        spanish.suggestion.id,
        {
          action: "reject",
          expectedSuggestionVersion: 1,
          expectedKeywordSetVersion: 1,
          reason: "Use a more specific phrase",
          idempotencyKey: "reject-spanish-v1",
        },
      ),
    ).resolves.toEqual(rejected);
    const otherProject = await catalog.createProject(owner, {
      name: "Other keyword project",
    });
    await expect(
      catalog.reviewProjectKeywordSuggestion(
        owner,
        otherProject.id,
        suggestionId,
        {
          action: "reject",
          expectedSuggestionVersion: 2,
          expectedKeywordSetVersion: 1,
          idempotencyKey: "wrong-project-suggestion",
        },
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      catalog.suggestProjectKeyword(viewer, project.id, {
        keywordId,
        language: "fr",
        phrase: "changement climatique",
        idempotencyKey: "viewer-cannot-suggest",
      }),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await expect(
      catalog.listProjectKeywords(outsider, project.id),
    ).rejects.toMatchObject({
      code: "project_access_denied",
    });
    await database.query(
      "DELETE FROM project_members WHERE project_id = $1 AND user_id = $2",
      [project.id, administrator.userId],
    );
    await expect(
      catalog.reviewProjectKeywordSuggestion(
        administrator,
        project.id,
        spanish.suggestion.id,
        {
          action: "reject",
          expectedSuggestionVersion: 2,
          expectedKeywordSetVersion: 2,
          idempotencyKey: "removed-admin-review",
        },
      ),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    expect(
      (
        await database.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM project_keywords WHERE project_id = $1",
          [project.id],
        )
      ).rows[0]!.count,
    ).toBe("1");
  });

  it("#1033 exact-ID readback refuses a real suggestion from another project", async () => {
    const { catalog } = await authorityCatalog();
    const owner = authorityActor("1033-boundary-owner");
    await catalog.registerUser(owner, "Boundary Owner", "boundary_owner");
    const project = await catalog.createProject(owner, {
      name: "Local project",
    });
    const foreign = await catalog.createProject(owner, {
      name: "Foreign project",
    });
    const pending = await catalog.suggestProjectKeyword(owner, foreign.id, {
      proposedLabel: "Foreign coast",
      language: "en",
      phrase: "Foreign coast",
      idempotencyKey: "1033-boundary-suggestion",
    });
    if (pending.resolution === "already_approved")
      throw new Error("Expected pending");
    const id = pending.suggestion.id;
    // Exercise the private query boundary directly: the public write path's
    // earlier project-scoped lock would otherwise mask a readback scope mutant.
    await expect(
      catalog["loadProjectKeywordSuggestion"](foreign.id, id),
    ).resolves.toMatchObject({ id, projectId: foreign.id });
    await expect(
      catalog["loadProjectKeywordSuggestion"](project.id, id),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it.each(["approve", "reject", "withdraw"] as const)(
    "#1033 resolves an old suggestion by ID when reviewed history exceeds the catalog limit (%s)",
    async (action) => {
      const { catalog, database, store } = await authorityCatalog(
        () => new Date("2026-01-01T00:00:00Z"),
      );
      const owner = authorityActor("1033-owner");
      const researcher = authorityActor("1033-researcher");
      await catalog.registerUser(owner, "History Owner", "history_owner");
      await catalog.registerUser(
        researcher,
        "History Researcher",
        "history_researcher",
      );
      const project = await catalog.createProject(owner, {
        name: "Long suggestion history",
      });
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        researcher.userId,
        "researcher",
      );
      const pending = await catalog.suggestProjectKeyword(
        researcher,
        project.id,
        {
          proposedLabel: "Old coast",
          language: "en",
          phrase: "Old coast",
          rationale: "Retained context",
          idempotencyKey: "1033-create-old",
        },
      );
      if (pending.resolution === "already_approved")
        throw new Error("Expected pending");
      const id = pending.suggestion.id;
      await database.query(
        `INSERT INTO project_keyword_suggestions
          (id, project_id, proposed_label, language, phrase, normalized_phrase,
           state, version, proposed_by, reviewed_by, reviewed_at, created_at, updated_at)
         SELECT gen_random_uuid(), $1, 'Newer filler ' || n, 'en',
           'Newer filler ' || n, 'newer filler ' || n,
           'rejected', 2, $2, $3, '2026-01-02T00:00:00Z'::timestamptz,
           '2026-01-02T00:00:00Z'::timestamptz,
           '2026-01-02T00:00:00Z'::timestamptz
         FROM generate_series(1, 201) AS n`,
        [project.id, researcher.userId, owner.userId],
      );
      const otherProject = await catalog.createProject(owner, {
        name: "Other suggestion history",
      });
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        otherProject.id,
        researcher.userId,
        "researcher",
      );
      // Membership in another project must not reveal a former member's identity.
      if (action !== "withdraw") {
        await database.query(
          "DELETE FROM project_members WHERE project_id = $1 AND user_id = $2",
          [project.id, researcher.userId],
        );
      }
      const before = await catalog.listProjectKeywords(owner, project.id);
      const projectedProposer = {
        userId: researcher.userId,
        handle: action === "withdraw" ? "history_researcher" : "former_member",
        displayName:
          action === "withdraw"
            ? "History Researcher"
            : "Former project member",
      };
      expect(before.suggestions[0]?.proposedBy).toEqual(projectedProposer);
      expect(
        (await catalog.listProjectKeywords(owner, otherProject.id)).suggestions,
      ).toEqual([]);
      expect(before.suggestions).toHaveLength(200);
      expect(before.suggestions[0]?.id).toBe(id);
      const key = "1033-resolve-old";
      const reason = "Decided after newer suggestions";
      const base = {
        expectedSuggestionVersion: 1,
        reason,
        idempotencyKey: key,
      };
      const run = (
        service: SharedProjectCatalog,
        targetProject = project.id,
        request = base,
        acting = action === "withdraw" ? researcher : owner,
      ) =>
        action === "withdraw"
          ? service.withdrawProjectKeywordSuggestion(
              acting,
              targetProject,
              id,
              request,
            )
          : service.reviewProjectKeywordSuggestion(acting, targetProject, id, {
              ...request,
              action,
              expectedKeywordSetVersion: before.keywordSetVersion,
            });
      await expect(run(catalog, otherProject.id)).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(
        run(catalog, project.id, {
          ...base,
          expectedSuggestionVersion: 2,
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      await expect(
        run(
          catalog,
          project.id,
          base,
          action === "withdraw" ? owner : researcher,
        ),
      ).rejects.toMatchObject({ code: "project_access_denied" });
      expect(
        (await catalog.listProjectKeywords(owner, project.id)).suggestions[0],
      ).toMatchObject({ id, state: "pending", version: 1 });
      const result = await run(catalog);
      const state =
        action === "approve"
          ? "approved"
          : action === "reject"
            ? "rejected"
            : "withdrawn";
      expect(result).toMatchObject({
        projectId: project.id,
        keywordSetVersion:
          before.keywordSetVersion + (action === "approve" ? 1 : 0),
        suggestion: {
          id,
          projectId: project.id,
          state,
          version: 2,
          normalizedPhrase: "old coast",
          rationale: "Retained context",
          proposedBy: projectedProposer,
          ...(action === "withdraw"
            ? {
                withdrawnBy: { userId: researcher.userId },
                withdrawReason: reason,
              }
            : { reviewedBy: { userId: owner.userId }, reviewReason: reason }),
        },
      });
      if (action === "approve") {
        expect(result).toMatchObject({
          keyword: { label: "Old coast" },
          alias: { language: "en", normalizedPhrase: "old coast" },
        });
      } else {
        expect(result).not.toHaveProperty("keyword");
        expect(result).not.toHaveProperty("alias");
      }
      const after = await catalog.listProjectKeywords(owner, project.id);
      expect(after.suggestions).toHaveLength(200);
      expect(after.suggestions.some((entry) => entry.id === id)).toBe(false);
      expect(after.keywordSetVersion).toBe(result.keywordSetVersion);
      expect(after.keywords).toHaveLength(action === "approve" ? 1 : 0);
      expect(
        (
          await database.query(
            "SELECT state, version FROM project_keyword_suggestions WHERE project_id = $1 AND id = $2",
            [project.id, id],
          )
        ).rows,
      ).toEqual([{ state, version: 2 }]);
      // Fresh service instance proves receipt comes from storage, not process cache.
      expect(await run(new SharedProjectCatalog(database, store))).toEqual(
        result,
      );
      await expect(
        run(catalog, project.id, { ...base, reason: "Different decision" }),
      ).rejects.toMatchObject({ code: "idempotency_conflict" });
      await expect(
        run(catalog, project.id, {
          ...base,
          idempotencyKey: "1033-stale-new-key",
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      if (action === "withdraw") {
        await database.query(
          "DELETE FROM project_members WHERE project_id = $1 AND user_id = $2",
          [project.id, researcher.userId],
        );
        await expect(run(catalog)).rejects.toMatchObject({
          code: "project_access_denied",
        });
      }
      const receipts = await database.query(
        "SELECT response_json FROM project_keyword_commands WHERE project_id = $1 AND actor_id = $2 AND idempotency_key = $3",
        [
          project.id,
          action === "withdraw" ? researcher.userId : owner.userId,
          key,
        ],
      );
      expect(receipts.rows).toEqual([{ response_json: result }]);
      expect(
        (await catalog.listProjectKeywords(owner, project.id))
          .keywordSetVersion,
      ).toBe(result.keywordSetVersion);
    },
  );

  it("withdraws own suggestions and maintains disabled keyword vocabulary with optimistic receipts", async () => {
    const { catalog, database } = await authorityCatalog();
    const owner = authorityActor("maintenance-owner");
    const researcher = authorityActor("maintenance-researcher");
    const other = authorityActor("maintenance-other");
    await Promise.all([
      catalog.registerUser(owner, "Maintenance Owner", "maintenance_owner"),
      catalog.registerUser(
        researcher,
        "Maintenance Researcher",
        "maintenance_researcher",
      ),
      catalog.registerUser(other, "Maintenance Other", "maintenance_other"),
    ]);
    const project = await catalog.createProject(owner, {
      name: "Keyword maintenance",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      researcher.userId,
      "researcher",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      other.userId,
      "researcher",
    );

    const pending = await catalog.suggestProjectKeyword(
      researcher,
      project.id,
      {
        proposedLabel: "Withdraw me",
        language: "en",
        phrase: "withdraw me",
        idempotencyKey: "suggest-withdraw-me",
      },
    );
    if (pending.resolution === "already_approved") throw new Error("pending");
    await expect(
      catalog.withdrawProjectKeywordSuggestion(
        other,
        project.id,
        pending.suggestion.id,
        {
          expectedSuggestionVersion: 1,
          idempotencyKey: "other-withdraw",
        },
      ),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    const withdrawalCommand = {
      expectedSuggestionVersion: 1,
      reason: "Research direction changed",
      idempotencyKey: "withdraw-own",
    };
    const withdrawn = await catalog.withdrawProjectKeywordSuggestion(
      researcher,
      project.id,
      pending.suggestion.id,
      withdrawalCommand,
    );
    expect(withdrawn).toMatchObject({
      keywordSetVersion: 1,
      suggestion: {
        state: "withdrawn",
        version: 2,
        withdrawnBy: { userId: researcher.userId },
        withdrawReason: "Research direction changed",
      },
    });
    await expect(
      catalog.withdrawProjectKeywordSuggestion(
        researcher,
        project.id,
        pending.suggestion.id,
        withdrawalCommand,
      ),
    ).resolves.toEqual(withdrawn);
    await expect(
      catalog.withdrawProjectKeywordSuggestion(
        researcher,
        project.id,
        pending.suggestion.id,
        { ...withdrawalCommand, reason: "Divergent" },
      ),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });

    const proposed = await catalog.suggestProjectKeyword(owner, project.id, {
      proposedLabel: "Public health",
      proposedDescription: "Original description",
      // One phrase only: the keyword itself, in any language.
      language: "mul",
      phrase: "public health",
      idempotencyKey: "suggest-maintained",
    });
    if (proposed.resolution === "already_approved") throw new Error("pending");
    const approved = await catalog.reviewProjectKeywordSuggestion(
      owner,
      project.id,
      proposed.suggestion.id,
      {
        action: "approve",
        expectedSuggestionVersion: 1,
        expectedKeywordSetVersion: 1,
        idempotencyKey: "approve-maintained",
      },
    );
    const keyword = approved.keyword!;
    const alias = approved.alias!;
    const updated = await catalog.updateProjectKeyword(
      owner,
      project.id,
      keyword.id,
      {
        label: "Public Health",
        description: "Updated description",
        expectedKeywordVersion: 1,
        expectedKeywordSetVersion: 2,
        idempotencyKey: "update-keyword-display",
      },
    );
    expect(updated).toMatchObject({
      keywordSetVersion: 3,
      keyword: {
        label: "Public Health",
        description: "Updated description",
        version: 2,
        updatedBy: { userId: owner.userId },
      },
    });
    await expect(
      catalog.updateProjectKeyword(owner, project.id, keyword.id, {
        label: "Public Health",
        description: "Updated description",
        expectedKeywordVersion: 1,
        expectedKeywordSetVersion: 2,
        idempotencyKey: "update-keyword-display",
      }),
    ).resolves.toEqual(updated);
    await expect(
      catalog.updateProjectKeywordAlias(
        owner,
        project.id,
        keyword.id,
        alias.id,
        {
          enabled: false,
          expectedAliasVersion: 1,
          expectedKeywordSetVersion: 3,
          idempotencyKey: "disable-last-alias-too-early",
        },
      ),
    ).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("last enabled alias"),
    });
    const disabledKeyword = await catalog.updateProjectKeyword(
      owner,
      project.id,
      keyword.id,
      {
        enabled: false,
        expectedKeywordVersion: 2,
        expectedKeywordSetVersion: 3,
        idempotencyKey: "disable-keyword",
      },
    );
    expect(disabledKeyword).toMatchObject({
      keywordSetVersion: 4,
      keyword: { enabled: false, version: 3 },
    });
    const disabledAlias = await catalog.updateProjectKeywordAlias(
      owner,
      project.id,
      keyword.id,
      alias.id,
      {
        enabled: false,
        expectedAliasVersion: 1,
        expectedKeywordSetVersion: 4,
        idempotencyKey: "disable-alias-after-keyword",
      },
    );
    expect(disabledAlias).toMatchObject({
      keywordSetVersion: 5,
      keyword: { enabled: false },
      alias: { enabled: false, version: 2 },
    });
    await expect(
      catalog.updateProjectKeyword(owner, project.id, keyword.id, {
        enabled: true,
        expectedKeywordVersion: 3,
        expectedKeywordSetVersion: 5,
        idempotencyKey: "enable-without-alias",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    const enabledAlias = await catalog.updateProjectKeywordAlias(
      owner,
      project.id,
      keyword.id,
      alias.id,
      {
        language: "EN_us",
        phrase: "Community health",
        enabled: true,
        expectedAliasVersion: 2,
        expectedKeywordSetVersion: 5,
        idempotencyKey: "restore-and-edit-alias",
      },
    );
    expect(enabledAlias).toMatchObject({
      keywordSetVersion: 6,
      keyword: { enabled: false },
      alias: {
        language: "en-US",
        normalizedPhrase: "community health",
        enabled: true,
      },
    });
    const disabledTargetSuggestion = await catalog.suggestProjectKeyword(
      researcher,
      project.id,
      {
        keywordId: keyword.id,
        language: "es",
        phrase: "salud pública",
        idempotencyKey: "suggest-disabled-target-alias",
      },
    );
    if (disabledTargetSuggestion.resolution === "already_approved") {
      throw new Error("Expected a pending alias suggestion.");
    }
    const disabledTargetApproval = await catalog.reviewProjectKeywordSuggestion(
      owner,
      project.id,
      disabledTargetSuggestion.suggestion.id,
      {
        action: "approve",
        expectedSuggestionVersion: 1,
        expectedKeywordSetVersion: 6,
        idempotencyKey: "approve-disabled-target-alias",
      },
    );
    expect(disabledTargetApproval).toMatchObject({
      keywordSetVersion: 7,
      keyword: { id: keyword.id, enabled: false },
      alias: { language: "es", normalizedPhrase: "salud pública" },
    });
    await expect(
      catalog.updateProjectKeywordAlias(
        researcher,
        project.id,
        keyword.id,
        alias.id,
        {
          phrase: "Unauthorized rewrite",
          expectedAliasVersion: 3,
          expectedKeywordSetVersion: 7,
          idempotencyKey: "researcher-maintenance-denied",
        },
      ),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    expect(
      (
        await database.query<{ command_kind: string }>(
          `SELECT command_kind FROM project_keyword_commands
           WHERE project_id = $1 ORDER BY created_at, command_kind`,
          [project.id],
        )
      ).rows.map((row) => row.command_kind),
    ).toEqual(
      expect.arrayContaining(["withdraw", "keyword_update", "alias_update"]),
    );
  });

  it("saves keyword details atomically with scoped snapshots and replay", async () => {
    const { database, catalog, store } = await authorityCatalog();
    const owner = authorityActor("details-owner");
    const admin = authorityActor("details-admin");
    const researcher = authorityActor("details-researcher");
    await catalog.registerUser(owner, "Details Owner", "details_owner");
    await catalog.registerUser(admin, "Details Admin", "details_admin");
    await catalog.registerUser(
      researcher,
      "Details Researcher",
      "details_researcher",
    );
    const project = await catalog.createProject(owner, { name: "Details" });
    const other = await catalog.createProject(owner, { name: "Other details" });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      admin.userId,
      "administrator",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      researcher.userId,
      "researcher",
    );
    const created = await catalog.createProjectKeyword(owner, project.id, {
      label: "Climate",
      description: "Old",
      aliases: [{ language: "es", phrase: "clima" }],
      idempotencyKey: "create",
    });
    const owned = await catalog.createProjectKeyword(owner, project.id, {
      label: "Ocean",
      idempotencyKey: "other",
    });
    const foreign = await catalog.createProjectKeyword(owner, other.id, {
      label: "Foreign",
      idempotencyKey: "foreign",
    });
    await catalog.updateProjectKeyword(owner, project.id, owned.keyword.id, {
      enabled: false,
      expectedKeywordVersion: 1,
      expectedKeywordSetVersion: 3,
      idempotencyKey: "disable",
    });
    const snapshot = (keyword: typeof created.keyword) =>
      keyword.aliases.map(({ id, version, language, phrase, enabled }) => ({
        id,
        expectedAliasVersion: version,
        language,
        phrase,
        enabled,
      }));
    const command: UpdateProjectKeywordDetailsRequest = {
      label: "Atmosphere",
      description: null,
      expectedKeywordVersion: 1,
      aliases: [
        ...snapshot(created.keyword).map((alias) =>
          alias.language === "es" ? { ...alias, enabled: false } : alias,
        ),
        { language: "fr", phrase: "air", enabled: true },
      ],
      idempotencyKey: "save",
    };
    const save = (input: typeof command, actor = owner) =>
      catalog.updateProjectKeywordDetails(
        actor,
        project.id,
        created.keyword.id,
        input,
      );
    const before = await catalog.listProjectKeywords(owner, project.id);
    const receiptCount = async () =>
      Number(
        (
          await database.query<{ count: string }>(
            "SELECT count(*) AS count FROM project_keyword_commands WHERE project_id=$1",
            [project.id],
          )
        ).rows[0]!.count,
      );
    const receipts = await receiptCount();
    await expect(save(command, researcher)).rejects.toMatchObject({
      code: "project_access_denied",
    });
    await expect(
      catalog.updateProjectKeywordDetails(
        owner,
        other.id,
        created.keyword.id,
        command,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      save({ ...command, expectedKeywordVersion: 2 }),
    ).rejects.toMatchObject({ code: "stale_change" });
    await expect(
      save({ ...command, aliases: command.aliases.slice(1) }),
    ).rejects.toMatchObject({ code: "stale_change" });
    await expect(
      save({
        ...command,
        aliases: [snapshot(foreign.keyword)[0]!, ...command.aliases.slice(1)],
      }),
    ).rejects.toMatchObject({ code: "stale_change" });
    await expect(
      save({
        ...command,
        aliases: command.aliases.map((alias) =>
          "id" in alias ? { ...alias, expectedAliasVersion: 9 } : alias,
        ),
      }),
    ).rejects.toMatchObject({ code: "stale_change" });
    const conflicting = {
      ...command,
      aliases: [
        ...command.aliases,
        { language: "de", phrase: " OCEAN ", enabled: true },
      ],
    };
    const inner = asCloudDatabase(database);
    const writes: string[] = [];
    const observed = new SharedProjectCatalog(
      {
        ...inner,
        query<Row extends Record<string, unknown>>(
          sql: string,
          values?: readonly unknown[],
        ) {
          if (/(UPDATE|INSERT INTO) project_keyword(?:s|_aliases)/i.test(sql))
            writes.push(sql);
          return inner.query<Row>(sql, values);
        },
      },
      store,
    );
    await expect(
      observed.updateProjectKeywordDetails(
        owner,
        project.id,
        created.keyword.id,
        conflicting,
      ),
    ).rejects.toMatchObject({
      code: "phrase_owned",
      current: { keywordId: owned.keyword.id },
    });
    expect(writes).toEqual([]);
    // Inject failure at receipt insertion, after all row changes and scan enqueue.
    const failing = new SharedProjectCatalog(
      {
        ...inner,
        query<Row extends Record<string, unknown>>(
          sql: string,
          values?: readonly unknown[],
        ) {
          if (/INSERT INTO project_keyword_commands/i.test(sql))
            return Promise.reject(new Error("injected receipt failure"));
          return inner.query<Row>(sql, values);
        },
      },
      store,
    );
    await expect(
      failing.updateProjectKeywordDetails(
        owner,
        project.id,
        created.keyword.id,
        command,
      ),
    ).rejects.toThrow("injected receipt failure");
    expect(await catalog.listProjectKeywords(owner, project.id)).toEqual(
      before,
    );
    expect(await receiptCount()).toBe(receipts);
    const changed = await save(command, admin);
    expect(changed.keywordSetVersion).toBe(before.keywordSetVersion + 1);
    expect(changed.keyword).toMatchObject({
      id: created.keyword.id,
      label: "Atmosphere",
      version: 2,
    });
    expect(changed.keyword.description).toBeUndefined();
    expect(changed.keyword.aliases).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: created.keyword.aliases.find((alias) => alias.language === "mul")!
            .id,
          language: "mul",
          phrase: "Atmosphere",
          enabled: true,
          version: 2,
        }),
        expect.objectContaining({
          language: "es",
          phrase: "clima",
          enabled: false,
          version: 2,
        }),
        expect.objectContaining({
          language: "fr",
          phrase: "air",
          enabled: true,
          version: 1,
        }),
      ]),
    );
    expect(changed.keyword.aliases).toHaveLength(3);
    await expect(save(command, admin)).resolves.toEqual(changed);
    await expect(
      save({ ...command, description: "Different" }, admin),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(save(command)).rejects.toMatchObject({ code: "stale_change" });
    expect(await receiptCount()).toBe(receipts + 1);
    const current = {
      ...command,
      expectedKeywordVersion: 2,
      aliases: snapshot(changed.keyword),
      idempotencyKey: "noop",
    };
    await expect(save(current)).rejects.toMatchObject({ code: "conflict" });
    const alternate = changed.keyword.aliases.find(
      (alias) => alias.language === "fr",
    )!;
    await catalog.updateProjectKeywordAlias(
      owner,
      project.id,
      created.keyword.id,
      alternate.id,
      {
        enabled: false,
        expectedAliasVersion: alternate.version,
        expectedKeywordSetVersion: changed.keywordSetVersion,
        idempotencyKey: "concurrent",
      },
    );
    await expect(
      save({ ...current, description: "Stale alias" }),
    ).rejects.toMatchObject({ code: "stale_change" });
    await database.query("UPDATE projects SET state='archived' WHERE id=$1", [
      project.id,
    ]);
    await expect(
      save({ ...current, description: "Archived" }),
    ).rejects.toMatchObject({ code: "project_archived" });
  });

  it("uses per-item keyword versions and preserves ownership across maintenance and review", async () => {
    const { database, catalog } = await authorityCatalog();
    const owner = authorityActor("item-owner");
    const admin = authorityActor("item-admin");
    await catalog.registerUser(owner, "Item Owner", "item_owner");
    await catalog.registerUser(admin, "Item Admin", "item_admin");
    const project = await catalog.createProject(owner, { name: "Item edits" });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      admin.userId,
      "administrator",
    );
    const first = await catalog.createProjectKeyword(owner, project.id, {
      label: "Climate",
      idempotencyKey: "first",
    });
    const second = await catalog.createProjectKeyword(owner, project.id, {
      label: "Ocean",
      idempotencyKey: "second",
    });
    const edit = {
      description: "Edited",
      expectedKeywordVersion: 1,
      expectedKeywordSetVersion: 3,
      idempotencyKey: "edit-first",
    };
    const left = await catalog.updateProjectKeyword(
      owner,
      project.id,
      first.keyword.id,
      edit,
    );
    const right = await catalog.updateProjectKeyword(
      admin,
      project.id,
      second.keyword.id,
      {
        ...edit,
        enabled: false,
        idempotencyKey: "edit-second",
      },
    );
    expect([left.keywordSetVersion, right.keywordSetVersion]).toEqual([4, 5]);
    await expect(
      catalog.updateProjectKeyword(admin, project.id, first.keyword.id, {
        ...edit,
        idempotencyKey: "stale-first",
      }),
    ).rejects.toMatchObject({ code: "stale_change", current: left.keyword });
    // Exercise the pre-count receipt compatibility without updating its historical response.
    await database.query(
      "UPDATE project_keyword_commands SET response_json = response_json #- '{keyword,matchCount}' #- '{keyword,sourceCount}' WHERE project_id=$1 AND actor_id=$2 AND idempotency_key=$3",
      [project.id, owner.userId, edit.idempotencyKey],
    );
    await expect(
      catalog.updateProjectKeyword(owner, project.id, first.keyword.id, edit),
    ).resolves.toEqual(left);
    const alias = first.keyword.aliases[0]!;
    const aliasCommand = {
      language: "fr",
      phrase: "Ocean",
      expectedAliasVersion: 1,
      expectedKeywordSetVersion: 3,
      idempotencyKey: "edit-alias",
    };
    await expect(
      catalog.updateProjectKeywordAlias(
        owner,
        project.id,
        first.keyword.id,
        alias.id,
        aliasCommand,
      ),
    ).rejects.toMatchObject({
      code: "phrase_owned",
      current: { keywordId: second.keyword.id, label: "Ocean" },
    });
    const changed = await catalog.updateProjectKeywordAlias(
      owner,
      project.id,
      first.keyword.id,
      alias.id,
      {
        ...aliasCommand,
        phrase: "Atmosphere",
      },
    );
    expect(changed.keywordSetVersion).toBe(6);
    await expect(
      catalog.updateProjectKeywordAlias(
        admin,
        project.id,
        first.keyword.id,
        alias.id,
        {
          ...aliasCommand,
          idempotencyKey: "stale-alias",
        },
      ),
    ).rejects.toMatchObject({ code: "stale_change", current: changed.keyword });
    const disabledAlias = await catalog.updateProjectKeywordAlias(
      admin,
      project.id,
      second.keyword.id,
      second.keyword.aliases[0]!.id,
      {
        enabled: false,
        expectedAliasVersion: 1,
        expectedKeywordSetVersion: 3,
        idempotencyKey: "disable-other-alias",
      },
    );
    expect(disabledAlias.keywordSetVersion).toBe(7);
    for (const target of [
      { proposedLabel: "New keyword" },
      { keywordId: first.keyword.id },
    ]) {
      const proposed = await catalog.suggestProjectKeyword(admin, project.id, {
        ...target,
        language: "de",
        phrase: "Ocean",
        idempotencyKey: "suggest-" + Object.keys(target)[0],
      });
      if (proposed.resolution === "already_approved")
        throw new Error("Expected pending suggestion");
      const before = await catalog.listProjectKeywords(owner, project.id);
      const review = {
        action: "approve" as const,
        expectedSuggestionVersion: 1,
        expectedKeywordSetVersion: 7,
        idempotencyKey: "review-" + Object.keys(target)[0],
      };
      await expect(
        catalog.reviewProjectKeywordSuggestion(
          owner,
          project.id,
          proposed.suggestion.id,
          review,
        ),
      ).rejects.toMatchObject({
        code: "phrase_owned",
        current: { keywordId: second.keyword.id, label: "Ocean" },
      });
      expect(await catalog.listProjectKeywords(owner, project.id)).toEqual(
        before,
      );
      await catalog.reviewProjectKeywordSuggestion(
        owner,
        project.id,
        proposed.suggestion.id,
        { ...review, action: "reject" },
      );
    }
    expect(
      (await catalog.listProjectKeywords(owner, project.id)).keywordSetVersion,
    ).toBe(7);
    await expect(
      catalog.updateProjectKeywordAlias(
        owner,
        project.id,
        first.keyword.id,
        alias.id,
        {
          ...aliasCommand,
          phrase: "Atmosphere",
        },
      ),
    ).resolves.toEqual(changed);
  });

  it("serializes suggestion withdrawal against owner review", async () => {
    const { catalog } = await authorityCatalog();
    const owner = authorityActor("withdraw-review-owner");
    const researcher = authorityActor("withdraw-review-researcher");
    await Promise.all([
      catalog.registerUser(
        owner,
        "Withdraw Review Owner",
        "withdraw_review_owner",
      ),
      catalog.registerUser(
        researcher,
        "Withdraw Review Researcher",
        "withdraw_review_researcher",
      ),
    ]);
    const project = await catalog.createProject(owner, {
      name: "Withdrawal review race",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      researcher.userId,
      "researcher",
    );
    const proposed = await catalog.suggestProjectKeyword(
      researcher,
      project.id,
      {
        proposedLabel: "Race phrase",
        language: "en",
        phrase: "race phrase",
        idempotencyKey: "suggest-race-phrase",
      },
    );
    if (proposed.resolution === "already_approved") throw new Error("pending");
    const results = await Promise.allSettled([
      catalog.withdrawProjectKeywordSuggestion(
        researcher,
        project.id,
        proposed.suggestion.id,
        {
          expectedSuggestionVersion: 1,
          idempotencyKey: "withdraw-race-phrase",
        },
      ),
      catalog.reviewProjectKeywordSuggestion(
        owner,
        project.id,
        proposed.suggestion.id,
        {
          action: "reject",
          expectedSuggestionVersion: 1,
          expectedKeywordSetVersion: 1,
          idempotencyKey: "reject-race-phrase",
        },
      ),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
    expect(
      (
        results.find(
          (result) => result.status === "rejected",
        ) as PromiseRejectedResult
      ).reason,
    ).toMatchObject({ code: "conflict" });
    const catalogAfter = await catalog.listProjectKeywords(owner, project.id);
    expect(["withdrawn", "rejected"]).toContain(
      catalogAfter.suggestions[0]?.state,
    );
  });

  it("shares bounded point bookmarks with creator edits and administrator archive authority", async () => {
    const { database, catalog } = await authorityCatalog();
    const owner = authorityActor("bookmark-owner");
    const researcher = authorityActor("bookmark-researcher");
    const other = authorityActor("bookmark-other");
    await Promise.all([
      catalog.registerUser(owner, "Bookmark Owner", "bookmark_owner"),
      catalog.registerUser(
        researcher,
        "Bookmark Researcher",
        "bookmark_researcher",
      ),
      catalog.registerUser(other, "Bookmark Other", "bookmark_other"),
    ]);
    const project = await catalog.createProject(owner, { name: "Bookmarks" });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      researcher.userId,
      "researcher",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      other.userId,
      "researcher",
    );
    const video = await catalog.addVideo(owner, project.id, {
      youtubeVideoId: "bookmark-video",
      canonicalUrl: "https://www.youtube.com/watch?v=bookmark-video",
      title: "Bookmark source",
      durationMs: 60_000,
    });
    const bareCommand = {
      videoId: video.id,
      sourceTimeMs: 12_000,
      idempotencyKey: "create-bare-bookmark",
    };
    const bare = await catalog.createProjectBookmark(
      researcher,
      project.id,
      bareCommand,
    );
    expect(bare.bookmark).toMatchObject({
      sourceTimeMs: 12_000,
      state: "active",
      version: 1,
    });
    await expect(
      catalog.createProjectBookmark(researcher, project.id, bareCommand),
    ).resolves.toEqual(bare);
    await expect(
      catalog.createProjectBookmark(researcher, project.id, {
        ...bareCommand,
        sourceTimeMs: 13_000,
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(
      catalog.createProjectBookmark(researcher, project.id, {
        ...bareCommand,
        sourceTimeMs: 60_001,
        idempotencyKey: "past-duration",
      }),
    ).rejects.toMatchObject({ code: "invalid_language_evidence" });
    const noted = await catalog.createProjectBookmark(researcher, project.id, {
      videoId: video.id,
      sourceTimeMs: 22_000,
      title: "Café evidence",
      note: "Résumé of the claim",
      idempotencyKey: "create-noted-bookmark",
    });
    const page = await catalog.listProjectBookmarks(other, project.id, {
      scope: "video",
      videoId: video.id,
      state: "active",
      search: "ＲÉSUMÉ",
      limit: 1,
    });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.id).toBe(noted.bookmark.id);
    expect(page.items[0]?.source).toEqual({
      youtubeVideoId: "bookmark-video",
      canonicalUrl: "https://www.youtube.com/watch?v=bookmark-video",
      title: "Bookmark source",
    });
    await expect(
      catalog.updateProjectBookmark(owner, project.id, noted.bookmark.id, {
        note: "Unauthorized rewrite",
        expectedVersion: 1,
        idempotencyKey: "other-edit",
      }),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    const edited = await catalog.updateProjectBookmark(
      researcher,
      project.id,
      noted.bookmark.id,
      {
        title: null,
        note: "Preserved creator text",
        expectedVersion: 1,
        idempotencyKey: "creator-edit",
      },
    );
    expect(edited.bookmark).toMatchObject({
      note: "Preserved creator text",
      version: 2,
    });
    const archived = await catalog.archiveProjectBookmark(
      owner,
      project.id,
      noted.bookmark.id,
      {
        expectedVersion: 2,
        idempotencyKey: "owner-archive",
      },
    );
    expect(archived.bookmark).toMatchObject({ state: "archived", version: 3 });
    await expect(
      catalog.restoreProjectBookmark(
        researcher,
        project.id,
        noted.bookmark.id,
        {
          expectedVersion: 2,
          idempotencyKey: "stale-restore",
        },
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    const restored = await catalog.restoreProjectBookmark(
      researcher,
      project.id,
      noted.bookmark.id,
      { expectedVersion: 3, idempotencyKey: "creator-restore" },
    );
    expect(restored.bookmark.state).toBe("active");

    const firstPage = await catalog.listProjectBookmarks(other, project.id, {
      scope: "project",
      state: "active",
      limit: 1,
    });
    expect(firstPage.items.map((bookmark) => bookmark.id)).toEqual([
      bare.bookmark.id,
    ]);
    expect(firstPage.nextCursor).toBeDefined();
    const secondPage = await catalog.listProjectBookmarks(other, project.id, {
      scope: "project",
      state: "active",
      limit: 1,
      cursor: firstPage.nextCursor!,
    });
    expect(secondPage.items.map((bookmark) => bookmark.id)).toEqual([
      noted.bookmark.id,
    ]);

    const racing = await catalog.createProjectBookmark(researcher, project.id, {
      videoId: video.id,
      sourceTimeMs: 30_000,
      title: "Concurrent command",
      idempotencyKey: "create-racing-bookmark",
    });
    const concurrent = await Promise.allSettled([
      catalog.updateProjectBookmark(
        researcher,
        project.id,
        racing.bookmark.id,
        {
          note: "Winning creator edit",
          expectedVersion: 1,
          idempotencyKey: "race-edit",
        },
      ),
      catalog.archiveProjectBookmark(owner, project.id, racing.bookmark.id, {
        expectedVersion: 1,
        idempotencyKey: "race-archive",
      }),
    ]);
    expect(
      concurrent.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      concurrent.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);

    const isolatedProject = await catalog.createProject(owner, {
      name: "Other bookmarks",
    });
    const isolatedVideo = await catalog.addVideo(owner, isolatedProject.id, {
      youtubeVideoId: "isolated-bookmark-video",
      canonicalUrl: "https://www.youtube.com/watch?v=isolated-bookmark-video",
      title: "Isolated bookmark source",
      durationMs: 40_000,
    });
    await catalog.createProjectBookmark(owner, isolatedProject.id, {
      videoId: isolatedVideo.id,
      sourceTimeMs: 1_000,
      idempotencyKey: "isolated-bookmark",
    });
    await expect(
      catalog.listProjectBookmarks(researcher, isolatedProject.id, {
        scope: "project",
        state: "all",
        limit: 50,
      }),
    ).rejects.toMatchObject({ code: "project_access_denied" });

    await database.query(
      "DELETE FROM project_members WHERE project_id = $1 AND user_id = $2",
      [project.id, researcher.userId],
    );
    await expect(
      catalog.listProjectBookmarks(researcher, project.id, {
        scope: "project",
        state: "all",
        limit: 50,
      }),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await expect(
      catalog.createProjectBookmark(researcher, project.id, bareCommand),
    ).rejects.toMatchObject({ code: "project_access_denied" });
  });

  it("serializes competing keyword approvals without duplicate aliases or version advances", async () => {
    const { database, catalog } = await authorityCatalog();
    const owner = authorityActor("keyword-race-owner");
    const administratorA = authorityActor("keyword-race-admin-a");
    const administratorB = authorityActor("keyword-race-admin-b");
    const researcher = authorityActor("keyword-race-researcher");
    await Promise.all([
      catalog.registerUser(owner, "Keyword Race Owner", "keyword_race_owner"),
      catalog.registerUser(
        administratorA,
        "Keyword Race Admin A",
        "keyword_race_admin_a",
      ),
      catalog.registerUser(
        administratorB,
        "Keyword Race Admin B",
        "keyword_race_admin_b",
      ),
      catalog.registerUser(
        researcher,
        "Keyword Race Researcher",
        "keyword_race_researcher",
      ),
    ]);
    const project = await catalog.createProject(owner, {
      name: "Keyword approval race",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      administratorA.userId,
      "administrator",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      administratorB.userId,
      "administrator",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      researcher.userId,
      "researcher",
    );
    const suggested = await catalog.suggestProjectKeyword(
      researcher,
      project.id,
      {
        proposedLabel: "Public health",
        language: "en",
        phrase: "public health",
        idempotencyKey: "suggest-public-health",
      },
    );
    if (suggested.resolution === "already_approved") {
      throw new Error("Expected a pending suggestion.");
    }
    const commands = [
      {
        actor: administratorA,
        idempotencyKey: "approve-public-health-a",
      },
      {
        actor: administratorB,
        idempotencyKey: "approve-public-health-b",
      },
    ];
    const results = await Promise.allSettled(
      commands.map(({ actor, idempotencyKey }) =>
        catalog.reviewProjectKeywordSuggestion(
          actor,
          project.id,
          suggested.suggestion.id,
          {
            action: "approve",
            expectedSuggestionVersion: 1,
            expectedKeywordSetVersion: 1,
            idempotencyKey,
          },
        ),
      ),
    );
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
    expect(
      (
        results.find(
          (result) => result.status === "rejected",
        ) as PromiseRejectedResult
      ).reason,
    ).toMatchObject({ code: "conflict" });
    const winnerIndex = results.findIndex(
      (result) => result.status === "fulfilled",
    );
    const winner = results[winnerIndex] as PromiseFulfilledResult<unknown>;
    await expect(
      catalog.reviewProjectKeywordSuggestion(
        commands[winnerIndex]!.actor,
        project.id,
        suggested.suggestion.id,
        {
          action: "approve",
          expectedSuggestionVersion: 1,
          expectedKeywordSetVersion: 1,
          idempotencyKey: commands[winnerIndex]!.idempotencyKey,
        },
      ),
    ).resolves.toEqual(winner.value);
    expect(
      (
        await database.query<{ keyword_set_version: number }>(
          "SELECT keyword_set_version FROM projects WHERE id = $1",
          [project.id],
        )
      ).rows[0],
    ).toEqual({ keyword_set_version: 2 });
    expect(
      (
        await database.query<{
          keywords: number;
          aliases: number;
          receipts: number;
        }>(
          `SELECT
             (SELECT count(*)::integer FROM project_keywords WHERE project_id = $1) AS keywords,
             (SELECT count(*)::integer FROM project_keyword_aliases WHERE project_id = $1) AS aliases,
             (SELECT count(*)::integer FROM project_keyword_commands
              WHERE project_id = $1 AND command_kind = 'review') AS receipts`,
          [project.id],
        )
      ).rows[0],
      // The suggested phrase, and the keyword itself in any language.
    ).toEqual({ keywords: 1, aliases: 2, receipts: 1 });
  });

  it.each([
    ["a new phrase", "mul", []],
    ["a saved phrase, edited", "mul", [{ language: "en", phrase: "water" }]],
    [
      "a name that was already a phrase",
      "mul",
      [{ language: "mul", phrase: "Sea" }],
    ],
  ] as const)(
    "keeps the old name when one save renames a keyword and lists it as %s",
    async (how, language, aliases) => {
      const { catalog } = await authorityCatalog();
      const owner = authorityActor("rename-owner");
      await catalog.registerUser(owner, "Rename Owner", "rename_owner");
      const project = await catalog.createProject(owner, { name: "Rename" });
      const { keyword } = await catalog.createProjectKeyword(
        owner,
        project.id,
        {
          label: "Ocean",
          aliases: aliases.map((alias) => ({ ...alias })),
          idempotencyKey: "create-ocean",
        },
      );
      const edits = how === "a saved phrase, edited";
      const saved = await catalog.updateProjectKeywordDetails(
        owner,
        project.id,
        keyword.id,
        {
          label: "Sea",
          description: null,
          expectedKeywordVersion: 1,
          aliases: [
            ...keyword.aliases.map((alias) => ({
              id: alias.id,
              expectedAliasVersion: alias.version,
              ...(edits && alias.phrase === "water"
                ? { language, phrase: "Ocean" }
                : { language: alias.language, phrase: alias.phrase }),
              enabled: true,
            })),
            ...(edits ? [] : [{ language, phrase: "Ocean", enabled: true }]),
          ],
          idempotencyKey: "rename-ocean",
        },
      );
      expect(saved.keyword.label).toBe("Sea");
      expect(
        saved.keyword.aliases
          .map((alias) => [alias.language, alias.phrase, alias.enabled])
          .sort(),
      ).toEqual([
        ["mul", "Ocean", true],
        ["mul", "Sea", true],
      ]);
    },
  );

  it("refuses a suggested keyword whose name another keyword already matches", async () => {
    const { database, catalog } = await authorityCatalog();
    const owner = authorityActor("suggested-name-owner");
    await catalog.registerUser(owner, "Name Owner", "suggested_name_owner");
    const project = await catalog.createProject(owner, { name: "Names" });
    const { keyword } = await catalog.createProjectKeyword(owner, project.id, {
      label: "Rip current",
      aliases: [{ language: "en", phrase: "riptide" }],
      idempotencyKey: "create-rip-current",
    });
    const suggested = await catalog.suggestProjectKeyword(owner, project.id, {
      proposedLabel: "Riptide",
      language: "en",
      phrase: "undertow",
      idempotencyKey: "suggest-riptide",
    });
    if (suggested.resolution === "already_approved") throw new Error("pending");
    await expect(
      catalog.reviewProjectKeywordSuggestion(
        owner,
        project.id,
        suggested.suggestion.id,
        {
          action: "approve",
          expectedSuggestionVersion: 1,
          expectedKeywordSetVersion: 2,
          idempotencyKey: "approve-riptide",
        },
      ),
    ).rejects.toMatchObject({
      code: "phrase_owned",
      current: { keywordId: keyword.id, phrase: "riptide" },
    });
    expect(
      (
        await database.query(
          `SELECT (SELECT count(*)::integer FROM project_keywords WHERE project_id = $1) AS keywords,
                  state FROM project_keyword_suggestions WHERE id = $2`,
          [project.id, suggested.suggestion.id],
        )
      ).rows[0],
    ).toEqual({ keywords: 1, state: "pending" });
  });

  it("rejects approval of alias 101 without partial review evidence", async () => {
    const { database, catalog } = await authorityCatalog();
    const createdAt = "2026-08-24T12:00:00.000Z";
    const owner = authorityActor("keyword-bound-owner");
    const administrator = authorityActor("keyword-bound-admin");
    const researcher = authorityActor("keyword-bound-researcher");
    await Promise.all([
      catalog.registerUser(owner, "Keyword Bound Owner", "keyword_bound_owner"),
      catalog.registerUser(
        administrator,
        "Keyword Bound Admin",
        "keyword_bound_admin",
      ),
      catalog.registerUser(
        researcher,
        "Keyword Bound Researcher",
        "keyword_bound_researcher",
      ),
    ]);
    const project = await catalog.createProject(owner, {
      name: "Keyword alias bound",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      administrator.userId,
      "administrator",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      researcher.userId,
      "researcher",
    );
    const initial = await catalog.suggestProjectKeyword(
      researcher,
      project.id,
      {
        proposedLabel: "Energy",
        language: "en",
        phrase: "energy",
        idempotencyKey: "suggest-energy",
      },
    );
    if (initial.resolution === "already_approved") {
      throw new Error("Expected a pending suggestion.");
    }
    const approved = await catalog.reviewProjectKeywordSuggestion(
      administrator,
      project.id,
      initial.suggestion.id,
      {
        action: "approve",
        expectedSuggestionVersion: 1,
        expectedKeywordSetVersion: 1,
        idempotencyKey: "approve-energy",
      },
    );
    await database.query(
      `INSERT INTO project_keyword_aliases
         (id, project_id, keyword_id, language, phrase, normalized_phrase,
          enabled, version, created_by, updated_by, created_at, updated_at)
       SELECT gen_random_uuid(), $1, $2, 'en', 'Energy alias ' || ordinal,
              'energy alias ' || ordinal, true, 1, $3, $3, $4, $4
       FROM generate_series(1, 98) AS ordinal`,
      [project.id, approved.keyword!.id, owner.userId, createdAt],
    );
    const overflow = await catalog.suggestProjectKeyword(
      researcher,
      project.id,
      {
        keywordId: approved.keyword!.id,
        language: "en",
        phrase: "Energy alias 100",
        idempotencyKey: "suggest-energy-alias-101",
      },
    );
    if (overflow.resolution === "already_approved") {
      throw new Error("Expected the overflow alias to remain pending.");
    }
    await expect(
      catalog.reviewProjectKeywordSuggestion(
        administrator,
        project.id,
        overflow.suggestion.id,
        {
          action: "approve",
          expectedSuggestionVersion: 1,
          expectedKeywordSetVersion: 2,
          idempotencyKey: "approve-energy-alias-101",
        },
      ),
    ).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("maximum 100 aliases"),
    });
    expect(
      (
        await database.query<{
          aliases: number;
          state: string;
          version: number;
        }>(
          `SELECT
             (SELECT count(*)::integer FROM project_keyword_aliases
              WHERE project_id = $1 AND keyword_id = $2) AS aliases,
             state,
             version
           FROM project_keyword_suggestions WHERE id = $3`,
          [project.id, approved.keyword!.id, overflow.suggestion.id],
        )
      ).rows[0],
    ).toEqual({ aliases: 100, state: "pending", version: 1 });
  });

  it("creates Producer keywords with normalized aliases, scoped replay and atomic conflicts", async () => {
    const { database, catalog, store } = await authorityCatalog();
    const owner = authorityActor("quick-add-owner");
    const administrator = authorityActor("quick-add-admin");
    const researcher = authorityActor("quick-add-researcher");
    const editor = authorityActor("quick-add-editor");
    const viewer = authorityActor("quick-add-viewer");
    const outsider = authorityActor("quick-add-outsider");
    for (const [actor, label] of [
      [owner, "Owner"],
      [administrator, "Admin"],
      [researcher, "Researcher"],
      [editor, "Editor"],
      [viewer, "Viewer"],
      [outsider, "Outsider"],
    ] as const) {
      await catalog.registerUser(
        actor,
        label,
        "quick_add_" + label.toLowerCase(),
      );
    }
    const project = await catalog.createProject(owner, { name: "Quick add" });
    const other = await catalog.createProject(owner, {
      name: "Quick add other",
    });
    for (const [actor, role] of [
      [administrator, "administrator"],
      [researcher, "researcher"],
      [editor, "editor"],
      [viewer, "viewer"],
    ] as const) {
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        actor.userId,
        role,
      );
    }
    const quick = { label: " Climate ", idempotencyKey: "same-key" };
    const video = await catalog.addVideo(
      owner,
      project.id,
      {
        youtubeVideoId: "QuickAdd001",
        canonicalUrl: "https://www.youtube.com/watch?v=QuickAdd001",
        title: "Synthetic keyword source",
      },
      { automaticLocalProcessing: false },
    );
    const transcriptId = randomUUID();
    await database.query(
      `INSERT INTO transcript_versions
        (id, project_id, video_id, lineage_id, version, schema_version, source_language,
         target_language, timing_precision, manifest_object_key, manifest_object_version_id,
         manifest_sha256, finalized_at)
       VALUES ($1,$2,$3,$4,1,1,'en','en','word','fixtures/quick-add.json','fixture-version',$5,now())`,
      [transcriptId, project.id, video.id, randomUUID(), "c".repeat(64)],
    );
    await database.query(
      "UPDATE project_videos SET active_transcript_version_id=$1 WHERE project_id=$2 AND video_id=$3",
      [transcriptId, project.id, video.id],
    );
    const created = await catalog.createProjectKeyword(
      owner,
      project.id,
      quick,
    );
    expect(created).toMatchObject({
      projectId: project.id,
      keywordSetVersion: 2,
      keyword: {
        label: "Climate",
        enabled: true,
        version: 1,
        matchCount: 0,
        sourceCount: 0,
        aliases: [
          {
            language: "mul",
            phrase: "Climate",
            normalizedPhrase: "climate",
            enabled: true,
            version: 1,
          },
        ],
      },
    });
    expect(created.keyword.createdBy.userId).toBe(owner.userId);
    expect(
      (
        await database.query(
          "SELECT keyword_set_version, state, approved_keyword_count FROM project_keyword_scans WHERE project_id=$1 AND video_id=$2 AND transcript_version_id=$3",
          [project.id, video.id, transcriptId],
        )
      ).rows,
    ).toEqual([
      { keyword_set_version: 2, state: "queued", approved_keyword_count: 1 },
    ]);
    for (const actor of [researcher, editor, viewer, outsider]) {
      await expect(
        catalog.createProjectKeyword(actor, project.id, quick),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        catalog.rescanProjectKeywords(actor, project.id, {
          idempotencyKey: "rescan",
        }),
      ).rejects.toMatchObject({ statusCode: 403 });
    }
    const detailedPromise = catalog.createProjectKeyword(
      administrator,
      project.id,
      {
        label: "Ocean",
        description: " Sea research ",
        aliases: [
          { language: "EN_us", phrase: "Blue  water" },
          { language: "en-US", phrase: "ＢＬＵＥ water" },
          { language: "fr", phrase: "Blue water" },
          { language: "MUL", phrase: "ＯＣＥＡＮ" },
        ],
        idempotencyKey: quick.idempotencyKey,
      },
    );
    await expect(detailedPromise).resolves.toMatchObject({
      projectId: project.id,
      keywordSetVersion: 3,
    });
    const detailed = await detailedPromise;
    expect(detailed.keywordSetVersion).toBe(3);
    expect(detailed.keyword.description).toBe("Sea research");
    expect(
      detailed.keyword.aliases.map(({ language, normalizedPhrase }) => ({
        language,
        normalizedPhrase,
      })),
    ).toEqual([
      { language: "en-US", normalizedPhrase: "blue water" },
      { language: "fr", normalizedPhrase: "blue water" },
      { language: "mul", normalizedPhrase: "ocean" },
    ]);
    expect(detailed.keyword.createdBy.userId).toBe(administrator.userId);
    const independent = await catalog.createProjectKeyword(
      owner,
      other.id,
      quick,
    );
    expect(independent.keyword.id).not.toBe(created.keyword.id);
    expect(
      await catalog.createProjectKeyword(owner, project.id, quick),
    ).toEqual(created);
    await expect(
      catalog.createProjectKeyword(owner, project.id, {
        ...quick,
        label: "Different",
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(
      catalog.rescanProjectKeywords(owner, project.id, {
        idempotencyKey: quick.idempotencyKey,
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(
      catalog.createProjectKeyword(owner, project.id, {
        label: "ＣＬＩＭＡＴＥ",
        idempotencyKey: "duplicate-label",
      }),
    ).rejects.toMatchObject({
      code: "keyword_exists",
      current: created.keyword,
    });
    // Disabled keywords and aliases still reserve their normalized phrases.
    await database.query(
      "UPDATE project_keywords SET enabled=false WHERE id=$1",
      [detailed.keyword.id],
    );
    await database.query(
      "UPDATE project_keyword_aliases SET enabled=false WHERE keyword_id=$1",
      [detailed.keyword.id],
    );
    const snapshot = async () =>
      (
        await database.query(
          `SELECT keyword_set_version,
         (SELECT count(*)::integer FROM project_keywords WHERE project_id=$1) AS keywords,
         (SELECT count(*)::integer FROM project_keyword_aliases WHERE project_id=$1) AS aliases,
         (SELECT count(*)::integer FROM project_keyword_commands WHERE project_id=$1) AS receipts,
         (SELECT count(*)::integer FROM project_keyword_scans WHERE project_id=$1) AS scans,
         (SELECT count(*)::integer FROM project_keyword_suggestions WHERE project_id=$1) AS suggestions
       FROM projects WHERE id=$1`,
          [project.id],
        )
      ).rows;
    const before = await snapshot();
    const conflicting = {
      label: "Unrelated",
      aliases: [{ language: "de", phrase: " BLUE water " }],
      idempotencyKey: "owned",
    };
    const inner = asCloudDatabase(database);
    const writes: string[] = [];
    const observedDatabase: CloudDatabase = {
      ...inner,
      query<Row extends Record<string, unknown>>(
        sql: string,
        values?: readonly unknown[],
      ) {
        if (/INSERT INTO project_keyword(?:s|_aliases)/i.test(sql))
          writes.push(sql);
        return inner.query<Row>(sql, values);
      },
    };
    const observed = new SharedProjectCatalog(observedDatabase, store);
    await expect(
      observed.createProjectKeyword(owner, project.id, conflicting),
    ).rejects.toMatchObject({
      code: "phrase_owned",
      current: { keywordId: detailed.keyword.id, label: "Ocean" },
    });
    // The catalog must refuse before attempting a write, independently of the
    // database's defensive constraint and its post-rollback error mapping.
    expect(writes).toEqual([]);
    expect(await snapshot()).toEqual(before);
    // A refusal never consumes the command key.
    const corrected = await catalog.createProjectKeyword(owner, project.id, {
      ...conflicting,
      aliases: [],
    });
    expect(corrected.keywordSetVersion).toBe(4);
    // Synthetic rows reach the boundary without issuing 196 full catalog commands.
    await database.query(
      `INSERT INTO project_keywords (id, project_id, label, normalized_label, created_by, updated_by)
       SELECT gen_random_uuid(), $1, 'Fixture ' || n, 'fixture ' || n, $2, $2
       FROM generate_series(1,196) n`,
      [project.id, owner.userId],
    );
    await database.query(
      `INSERT INTO project_keyword_aliases (id, project_id, keyword_id, language, phrase, normalized_phrase, created_by, updated_by)
       SELECT gen_random_uuid(), project_id, id, 'mul', label, normalized_label, $2, $2
       FROM project_keywords WHERE project_id=$1 AND normalized_label LIKE 'fixture %'`,
      [project.id, owner.userId],
    );
    const twoHundred = await catalog.createProjectKeyword(owner, project.id, {
      label: "Keyword 200",
      idempotencyKey: "at-limit",
    });
    expect(twoHundred.keywordSetVersion).toBe(5);
    const atLimit = await snapshot();
    expect(atLimit).toMatchObject([{ keywords: 200 }]);
    await expect(
      catalog.createProjectKeyword(owner, project.id, {
        label: "Keyword 201",
        idempotencyKey: "limit",
      }),
    ).rejects.toMatchObject({ code: "keyword_limit", statusCode: 409 });
    expect(await snapshot()).toEqual(atLimit);
    // Approving a suggestion that would create keyword 201 is refused too.
    const overflow = await catalog.suggestProjectKeyword(owner, project.id, {
      proposedLabel: "Aaa overflow",
      language: "en",
      phrase: "aaa overflow",
      idempotencyKey: "suggest-overflow",
    });
    if (overflow.resolution === "already_approved")
      throw new Error("Expected a pending overflow suggestion");
    await expect(
      catalog.reviewProjectKeywordSuggestion(
        owner,
        project.id,
        overflow.suggestion.id,
        {
          action: "approve",
          expectedSuggestionVersion: 1,
          expectedKeywordSetVersion: 5,
          idempotencyKey: "approve-overflow",
        },
      ),
    ).rejects.toMatchObject({ code: "keyword_limit", statusCode: 409 });
    const afterOverflow = await database.query<{ n: number }>(
      "SELECT count(*)::integer AS n FROM project_keywords WHERE project_id = $1",
      [project.id],
    );
    expect(afterOverflow.rows[0]?.n).toBe(200);
    expect(
      await catalog.createProjectKeyword(owner, project.id, quick),
    ).toEqual(created);
  });

  it("rescans every missing exact keyword scan beyond 500 without touching other jobs", async () => {
    const { database, catalog } = await authorityCatalog();
    const owner = authorityActor("rescan-all-owner");
    await catalog.registerUser(owner, "Rescan Owner", "rescan_all_owner");
    const project = await catalog.createProject(owner, { name: "Rescan all" });
    const other = await catalog.createProject(owner, { name: "Rescan other" });
    await catalog.createProjectKeyword(owner, project.id, {
      label: "Climate",
      idempotencyKey: "create",
    });
    await database.query(
      `INSERT INTO videos (id,youtube_video_id,source_provider,provider_media_id)
       SELECT gen_random_uuid(), 'Rescan' || lpad(n::text,5,'0'), 'youtube', 'Rescan' || lpad(n::text,5,'0')
       FROM generate_series(1,502) n`,
    );
    await database.query(
      "INSERT INTO project_videos (project_id,video_id) SELECT $1,id FROM videos",
      [project.id],
    );
    await database.query(
      "INSERT INTO project_videos (project_id,video_id) SELECT $1,id FROM videos ORDER BY id LIMIT 1",
      [other.id],
    );
    await database.query(
      `INSERT INTO transcript_versions (id,project_id,video_id,lineage_id,version,schema_version,source_language,
        target_language,timing_precision,manifest_object_key,manifest_object_version_id,manifest_sha256,finalized_at)
       SELECT gen_random_uuid(), pv.project_id, pv.video_id, gen_random_uuid(),1,1,'en','en','word',
        'fixtures/rescan.json','fixture-version',$1,now()
       FROM project_videos pv JOIN videos v ON v.id=pv.video_id
       WHERE pv.project_id=$2 OR v.youtube_video_id <> 'Rescan00502'`,
      ["c".repeat(64), other.id],
    );
    await database.query(
      `UPDATE project_videos pv SET active_transcript_version_id=t.id FROM transcript_versions t
       WHERE t.project_id=pv.project_id AND t.video_id=pv.video_id`,
    );
    // A previous set's job must not prevent an exact-current enqueue.
    await database.query(
      `INSERT INTO project_keyword_scans (id,project_id,video_id,transcript_version_id,keyword_set_version,scanner_schema_version,approved_keyword_count)
       SELECT gen_random_uuid(),project_id,video_id,active_transcript_version_id,1,1,0
       FROM project_videos WHERE project_id=$1 AND active_transcript_version_id IS NOT NULL
       ORDER BY video_id LIMIT 1`,
      [project.id],
    );
    await database.query(
      `INSERT INTO project_keyword_scans
        (id,project_id,video_id,transcript_version_id,keyword_set_version,scanner_schema_version,approved_keyword_count)
       SELECT gen_random_uuid(),project_id,video_id,active_transcript_version_id,2,2,1
       FROM project_videos WHERE project_id=$1 AND active_transcript_version_id IS NOT NULL
       ORDER BY video_id LIMIT 1`,
      [project.id],
    );
    const before = await catalog.listProjectKeywords(owner, project.id);
    expect(before.counts.notCurrentSourceCount).toBe(501);
    const command = { idempotencyKey: "rescan" };
    const response = await catalog.rescanProjectKeywords(
      owner,
      project.id,
      command,
    );
    expect(response).toEqual({
      projectId: project.id,
      counts: {
        updating: true,
        pendingSourceCount: 501,
        failedSourceCount: 0,
        notCurrentSourceCount: 0,
        countedSourceCount: 0,
      },
    });
    const scans = async () =>
      (
        await database.query<{
          id: string;
          project_id: string;
          video_id: string;
          transcript_version_id: string;
          keyword_set_version: number;
          scanner_schema_version: number;
          state: string;
          approved_keyword_count: number;
        }>(
          "SELECT id,project_id,video_id,transcript_version_id,keyword_set_version,scanner_schema_version,state,approved_keyword_count FROM project_keyword_scans ORDER BY id",
        )
      ).rows;
    const first = await scans();
    expect(first).toHaveLength(503);
    expect(
      first.filter(
        (row) =>
          row.keyword_set_version === 2 && row.scanner_schema_version === 1,
      ),
    ).toHaveLength(501);
    expect(
      first
        .filter(
          (row) =>
            row.keyword_set_version === 2 && row.scanner_schema_version === 1,
        )
        .every(
          (row) =>
            row.project_id === project.id &&
            row.approved_keyword_count === 1 &&
            row.scanner_schema_version === 1,
        ),
    ).toBe(true);
    expect(
      await catalog.rescanProjectKeywords(owner, project.id, command),
    ).toEqual(response);
    expect(
      await catalog.rescanProjectKeywords(owner, project.id, {
        idempotencyKey: "new-rescan",
      }),
    ).toEqual(response);
    expect(await scans()).toEqual(first);
    expect(
      (await catalog.listProjectKeywords(owner, project.id)).keywordSetVersion,
    ).toBe(2);
    expect(
      (
        await database.query(
          "SELECT command_kind,count(*)::integer AS count FROM project_keyword_commands WHERE project_id=$1 GROUP BY command_kind ORDER BY command_kind",
          [project.id],
        )
      ).rows,
    ).toEqual([
      { command_kind: "keyword_create", count: 1 },
      { command_kind: "keyword_rescan", count: 2 },
    ]);
    const failedJob = first.find(
      (row) =>
        row.keyword_set_version === 2 && row.scanner_schema_version === 1,
    )!;
    await database.query(
      `UPDATE project_keyword_scans SET state='failed', attempt=1, error_code='fixture', error_message='Synthetic failure',
        terminal_actor_id=$1, completed_at=now() WHERE id=$2`,
      [owner.userId, failedJob.id],
    );
    const afterFailure = await scans();
    const rescanAfterFailure = await catalog.rescanProjectKeywords(
      owner,
      project.id,
      { idempotencyKey: "failed-no-retry" },
    );
    expect(rescanAfterFailure.counts).toMatchObject({
      pendingSourceCount: 500,
      failedSourceCount: 1,
    });
    expect(await scans()).toEqual(afterFailure);
    // A new current transcript requires a different job; replay still returns the old receipt.
    const videoId = String(
      first.find(
        (row) =>
          row.keyword_set_version === 2 && row.scanner_schema_version === 1,
      )!.video_id,
    );
    const replacement = randomUUID();
    await database.query(
      `INSERT INTO transcript_versions (id,project_id,video_id,lineage_id,version,schema_version,source_language,
        target_language,timing_precision,manifest_object_key,manifest_object_version_id,manifest_sha256,finalized_at)
       VALUES ($1,$2,$3,$4,1,1,'en','en','word','fixtures/rescan-replacement.json','fixture-version',$5,now())`,
      [replacement, project.id, videoId, randomUUID(), "d".repeat(64)],
    );
    await database.query(
      "UPDATE project_videos SET active_transcript_version_id=$1 WHERE project_id=$2 AND video_id=$3",
      [replacement, project.id, videoId],
    );
    expect(
      (await catalog.listProjectKeywords(owner, project.id)).counts
        .notCurrentSourceCount,
    ).toBe(1);
    expect(
      await catalog.rescanProjectKeywords(owner, project.id, command),
    ).toEqual(response);
    expect(await scans()).toEqual(afterFailure);
    await catalog.rescanProjectKeywords(owner, project.id, {
      idempotencyKey: "replacement",
    });
    expect(await scans()).toHaveLength(504);
    expect(
      (await scans()).find((row) => row.transcript_version_id === replacement),
    ).toMatchObject({
      project_id: project.id,
      video_id: videoId,
      keyword_set_version: 2,
    });
  });

  it("projects keyword counts from only the latest completed scan per source", async () => {
    const database = await createSourceKeywordGuardDatabase();
    databases.add(database);
    const store = new MemoryTranscriptObjectStore();
    const catalog = new SharedProjectCatalog(database, store);
    const owner = authorityActor("latest-scan-owner");
    await catalog.registerUser(owner, "Latest Scan Owner", "latest_scan_owner");
    const project = await catalog.createProject(owner, {
      name: "Latest scan counts",
    });
    const suggestion = await catalog.suggestProjectKeyword(owner, project.id, {
      proposedLabel: "Climate",
      language: "en",
      phrase: "climate",
      idempotencyKey: "latest-scan-suggest",
    });
    if (suggestion.resolution === "already_approved")
      throw new Error("Expected suggestion");
    const approved = await catalog.reviewProjectKeywordSuggestion(
      owner,
      project.id,
      suggestion.suggestion.id,
      {
        action: "approve",
        expectedSuggestionVersion: 1,
        expectedKeywordSetVersion: 1,
        idempotencyKey: "latest-scan-approve",
      },
    );
    const keywordId = approved.keyword!.id;
    const sources: string[] = [];
    const transcripts: string[] = [];
    for (const [i, latestCount] of [2, 1, 0, null].entries()) {
      const youtubeVideoId = "LatestScan" + i;
      const video = await catalog.addVideo(
        owner,
        project.id,
        {
          youtubeVideoId,
          canonicalUrl: "https://www.youtube.com/watch?v=" + youtubeVideoId,
          title: "Latest scan fixture " + i,
          durationMs: 60_000,
          sourceLanguage: "en",
        },
        { automaticLocalProcessing: false },
      );
      sources.push(video.id);
      const transcript = randomUUID();
      transcripts.push(transcript);
      await database.query(
        `INSERT INTO transcript_versions
        (id, project_id, video_id, lineage_id, version, schema_version, source_language,
         target_language, timing_precision, manifest_object_key, manifest_object_version_id,
         manifest_sha256, finalized_at)
        VALUES ($1,$2,$3,$4,1,1,'en','en','word','fixtures/latest.json','fixture-version',$5,now())`,
        [transcript, project.id, video.id, randomUUID(), "c".repeat(64)],
      );
      await database.query(
        `UPDATE project_videos SET active_transcript_version_id=$1
        WHERE project_id=$2 AND video_id=$3`,
        [transcript, project.id, video.id],
      );
      for (const [version, count] of [
        [1, 9],
        [2, latestCount],
      ] as const) {
        await database.query(
          `INSERT INTO project_keyword_scans
          (id, project_id, video_id, transcript_version_id, keyword_set_version,
           scanner_schema_version, state, attempt, approved_keyword_count, artifact_object_key,
           artifact_object_version_id, artifact_sha256, artifact_size_bytes, artifact_schema_version,
           occurrence_count, matched_keyword_count, duration_ms, terminal_actor_id, completed_at, keyword_counts)
          VALUES ($1,$2,$3,$4,$5,1,'completed',1,1,'fixtures/latest-scan.json','fixture-version',
            $6,1,1,$7,$8,60000,$9,$10,$11)`,
          [
            i === 0 || i === 2
              ? `00000000-0000-4000-8000-0000000000${i}${version}`
              : randomUUID(),
            project.id,
            video.id,
            transcript,
            version,
            "a".repeat(64),
            count ?? 0,
            count ? 1 : 0,
            owner.userId,
            version === 1 && i === 2
              ? "2026-01-03T00:00:00Z" // stale scan completes after current
              : version === 1 && i !== 0 // source 0 ties, so scan ID decides
                ? "2026-01-01T00:00:00Z"
                : "2026-01-02T00:00:00Z",
            count === null
              ? null
              : JSON.stringify([{ keywordId, occurrenceCount: count }]),
          ],
        );
      }
    }
    // #1046: current-only projection differs deliberately from legacy fallback.
    const projection = await catalog.listSourceKeywordHits(owner, project.id, {
      selectedKeywordIds: [],
      sort: "hits",
      direction: "desc",
      hidden: "exclude",
      limit: 100,
      offset: 0,
    });
    expect(projection.totals).toEqual([
      { keywordId, label: "Climate", occurrenceCount: 3, sourceCount: 2 },
    ]);
    expect(
      projection.rows.map(({ source, hits }) => [
        source.id,
        hits.state,
        hits.total,
      ]),
    ).toEqual([
      [sources[0], "complete", 2],
      [sources[1], "complete", 1],
      [sources[2], "complete", 0],
      [sources[3], "pending", null],
    ]);
    expect(projection.matchedSourceCount).toBe(4);
    const outsider = authorityActor("1046-outsider");
    await catalog.registerUser(outsider, "Outside Project");
    await expect(
      catalog.listSourceKeywordHits(outsider, project.id, projection.query),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    expect(projection.rows[0]?.hits.identity).toEqual({
      kind: "video",
      transcriptVersionId: transcripts[0],
      scanId: "00000000-0000-4000-8000-000000000002",
    });
    const result = await catalog.listProjectKeywords(owner, project.id);
    expect(result.keywords).toMatchObject([
      { id: keywordId, matchCount: 3, sourceCount: 2 },
    ]);
    expect(result).toMatchObject({
      counts: {
        updating: false,
        pendingSourceCount: 0,
        failedSourceCount: 0,
        notCurrentSourceCount: 1,
        countedSourceCount: 3,
      },
      phraseConflicts: [],
    });
    // The scanner schema is part of the active identity, not a hard-coded
    // migration constant. A different schema falls back to the latest scan.
    const selectedForSchema = async (schemaVersion: number) =>
      (
        await database.query<{ scan_id: string }>(
          `SELECT scan_id FROM project_keyword_selected_scans($1, $2)
         WHERE video_id=$3`,
          [project.id, schemaVersion, sources[2]],
        )
      ).rows[0]!.scan_id;
    expect(await selectedForSchema(1)).toBe(
      "00000000-0000-4000-8000-000000000022",
    );
    expect(await selectedForSchema(2)).toBe(
      "00000000-0000-4000-8000-000000000021",
    );
    // Without an active transcript, all completed scans are historical and
    // the fallback must remain ordered by completion time.
    const selectedForSecondSource = async () =>
      (
        await database.query<{ scan_id: string }>(
          `SELECT scan_id FROM project_keyword_selected_scans($1, 1)
         WHERE video_id=$2`,
          [project.id, sources[1]],
        )
      ).rows[0]!.scan_id;
    const priorSelection = await selectedForSecondSource();
    await database.query(
      "UPDATE project_videos SET active_transcript_version_id=NULL WHERE project_id=$1 AND video_id=$2",
      [project.id, sources[1]],
    );
    expect(await selectedForSecondSource()).toBe(priorSelection);
    const noActive = await catalog.listSourceKeywordHits(
      owner,
      project.id,
      projection.query,
    );
    expect(
      noActive.rows.find(({ source }) => source.id === sources[1])?.hits,
    ).toEqual({ state: "no_text", total: null, counts: [], identity: null });
    expect(noActive.totals[0]?.occurrenceCount).toBe(2);
    await database.query(
      "UPDATE project_videos SET active_transcript_version_id=$1 WHERE project_id=$2 AND video_id=$3",
      [transcripts[1], project.id, sources[1]],
    );
    await database.query(
      `UPDATE project_keyword_scans SET scanner_schema_version=2,artifact_schema_version=2
       WHERE project_id=$1 AND video_id=$2 AND keyword_set_version=2`,
      [project.id, sources[0]],
    );
    const wrongSchema = await catalog.listSourceKeywordHits(
      owner,
      project.id,
      projection.query,
    );
    expect(
      wrongSchema.rows.find(({ source }) => source.id === sources[0])?.hits,
    ).toEqual({ state: "pending", total: null, counts: [], identity: null });
    expect(wrongSchema.totals[0]?.occurrenceCount).toBe(1);
    await database.query(
      `UPDATE project_keyword_scans SET scanner_schema_version=1,artifact_schema_version=1
       WHERE project_id=$1 AND video_id=$2 AND keyword_set_version=2`,
      [project.id, sources[0]],
    );
    const filter = { keywordId, limit: 50, offset: 0 };
    const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort();
    expect(
      ids(await catalog.library.listSources(owner, project.id, filter)),
    ).toEqual(sources.slice(0, 2).sort());
    expect(
      await catalog.library.listSources(owner, project.id, {
        ...filter,
        keywordId: randomUUID(),
      }),
    ).toEqual([]);
    expect(
      ids(
        await catalog.library.listSources(owner, project.id, {
          ...filter,
          limit: 1,
          offset: 1,
        }),
      ),
    ).toEqual(sources.slice(0, 2).sort().slice(1));
    expect(
      await catalog.library.listSources(owner, project.id, {
        ...filter,
        kind: "pdf",
      }),
    ).toEqual([]);
    await database.query(
      "UPDATE library_sources SET hidden_at=now(), hidden_by=$1 WHERE project_id=$2 AND id=$3",
      [owner.userId, project.id, sources[0]],
    );
    expect(
      ids(
        await catalog.library.listSources(owner, project.id, {
          ...filter,
          hidden: "exclude",
        }),
      ),
    ).toEqual([sources[1]]);
    expect(
      ids(
        await catalog.library.listSources(owner, project.id, {
          ...filter,
          hidden: "only",
        }),
      ),
    ).toEqual([sources[0]]);
    // A different active transcript makes the prior exact scan historical.
    // The most recently completed scan remains visible until a new one completes.
    const replacementTranscript = randomUUID();
    await database.query(
      `INSERT INTO transcript_versions
      (id, project_id, video_id, lineage_id, version, schema_version, source_language,
       target_language, timing_precision, manifest_object_key, manifest_object_version_id,
       manifest_sha256, finalized_at)
      VALUES ($1,$2,$3,$4,1,1,'en','en','word','fixtures/new.json','fixture-version',$5,now())`,
      [
        replacementTranscript,
        project.id,
        sources[2],
        randomUUID(),
        "d".repeat(64),
      ],
    );
    await database.query(
      "UPDATE project_videos SET active_transcript_version_id=$1 WHERE project_id=$2 AND video_id=$3",
      [replacementTranscript, project.id, sources[2]],
    );
    // Even an old completed scan with zero occurrences is not a current
    // zero: the new active transcript is pending until its own scan completes.
    const replacementProjection = await catalog.listSourceKeywordHits(
      owner,
      project.id,
      projection.query,
    );
    expect(
      replacementProjection.rows.find(({ source }) => source.id === sources[2])
        ?.hits,
    ).toEqual({ state: "pending", total: null, counts: [], identity: null });
    const currentOnly = await catalog.listSourceKeywordHits(owner, project.id, {
      selectedKeywordIds: [keywordId],
      sort: "hits",
      direction: "desc",
      hidden: "exclude",
      limit: 1,
      offset: 0,
    });
    expect(currentOnly.visibleSourceCount).toBe(3);
    expect(currentOnly.matchedSourceCount).toBe(1);
    expect(currentOnly.totals).toEqual([
      { keywordId, label: "Climate", occurrenceCount: 1, sourceCount: 1 },
    ]);
    expect(currentOnly.rows.map(({ source }) => source.id)).toEqual([
      sources[1],
    ]);
    expect(currentOnly.revision).not.toBe(projection.revision);
    const replaced = await catalog.listProjectKeywords(owner, project.id);
    expect(replaced.keywords).toMatchObject([
      { id: keywordId, matchCount: 12, sourceCount: 3 },
    ]);
    expect(
      ids(await catalog.library.listSources(owner, project.id, filter)),
    ).toEqual(sources.slice(0, 3).sort());
    await database.query(
      "UPDATE project_videos SET active_transcript_version_id=$1 WHERE project_id=$2 AND video_id=$3",
      [transcripts[2], project.id, sources[2]],
    );
    const other = await catalog.createProject(owner, {
      name: "Other scan tenant",
    });
    const otherVideo = await catalog.addVideo(
      owner,
      other.id,
      {
        youtubeVideoId: "LatestScan0",
        canonicalUrl: "https://www.youtube.com/watch?v=LatestScan0",
        title: "Latest scan fixture 0",
        durationMs: 60_000,
        sourceLanguage: "en",
      },
      { automaticLocalProcessing: false },
    );
    expect(await catalog.library.listSources(owner, other.id, filter)).toEqual(
      [],
    );
    // An authorized read of the other tenant must succeed and report exactly
    // its own source; sharing the provider video never duplicates or imports
    // rows or active scan identity from the first tenant.
    await expect(
      catalog.listSourceKeywordHits(owner, other.id, projection.query),
    ).resolves.toMatchObject({
      projectId: other.id,
      visibleSourceCount: 1,
      matchedSourceCount: 1,
      totals: [],
      rows: [
        {
          source: { id: otherVideo.id, projectId: other.id },
          hits: { state: "no_text", total: null, counts: [], identity: null },
        },
      ],
    });
    // The selection itself is project-scoped, not only the queries around it.
    expect(
      (
        await database.query(
          "SELECT scan_id FROM project_keyword_selected_scans($1, 1)",
          [other.id],
        )
      ).rows,
    ).toEqual([]);
    await database.query(
      "UPDATE projects SET keyword_set_version=3 WHERE id=$1",
      [project.id],
    );
    await database.query(
      `INSERT INTO project_keyword_scans (id, project_id, video_id, transcript_version_id,
        keyword_set_version, scanner_schema_version, approved_keyword_count)
        VALUES ($1,$2,$3,$4,3,1,1)`,
      [randomUUID(), project.id, sources[0], transcripts[0]],
    );
    await database.query(
      `INSERT INTO project_keyword_scans (id, project_id, video_id, transcript_version_id,
        keyword_set_version, scanner_schema_version, approved_keyword_count, state,
        attempt, error_code, error_message, terminal_actor_id, completed_at)
        VALUES ($1,$2,$3,$4,3,1,1,'failed',1,'fixture','Fixture failure',$5,now())`,
      [randomUUID(), project.id, sources[1], transcripts[1], owner.userId],
    );
    const exactPending = await catalog.listSourceKeywordHits(
      owner,
      project.id,
      projection.query,
    );
    expect(exactPending.rows).toHaveLength(3);
    expect(
      exactPending.rows.every(
        ({ hits }) => hits.state === "pending" && hits.total === null,
      ),
    ).toBe(true);
    expect(exactPending.totals[0]?.occurrenceCount).toBe(0);
    const queuedHidden = await catalog.listSourceKeywordHits(
      owner,
      project.id,
      { ...projection.query, hidden: "only" },
    );
    expect(queuedHidden.rows[0]?.hits.state).toBe("pending");
    const pending = await catalog.listProjectKeywords(owner, project.id);
    // With no completed scan for the new identity, fallback is by completion
    // time, then scan ID for source 0, whose two scans completed together.
    expect(pending.keywords).toMatchObject([
      { id: keywordId, matchCount: 12, sourceCount: 3 },
    ]);
    expect(pending.counts).toEqual({
      updating: true,
      pendingSourceCount: 1,
      failedSourceCount: 1,
      notCurrentSourceCount: 2,
      countedSourceCount: 3,
    });
    expect(
      ids(await catalog.library.listSources(owner, project.id, filter)),
    ).toEqual(sources.slice(0, 3).sort());
    // Simulate an immutable receipt from before the count fields existed.
    await database.query(
      `UPDATE project_keyword_commands SET response_json =
        response_json #- '{keyword,matchCount}' #- '{keyword,sourceCount}'
        WHERE project_id=$1 AND idempotency_key='latest-scan-approve'`,
      [project.id],
    );
    await expect(
      catalog.reviewProjectKeywordSuggestion(
        owner,
        project.id,
        suggestion.suggestion.id,
        {
          action: "approve",
          expectedSuggestionVersion: 1,
          expectedKeywordSetVersion: 1,
          idempotencyKey: "latest-scan-approve",
        },
      ),
    ).resolves.toEqual(approved);

    // Add a second active keyword and a disabled one. These are synthetic
    // persisted scan receipts, including a deliberately disabled count to
    // prove that the projection itself enforces the enabled vocabulary.
    const second = randomUUID();
    const disabled = randomUUID();
    await database.query(
      `INSERT INTO project_keywords (id,project_id,label,normalized_label,enabled,created_by,updated_by)
       VALUES ($1,$2,'Council','council',true,$3,$3),
              ($4,$2,'Disabled','disabled',false,$3,$3)`,
      [second, project.id, owner.userId, disabled],
    );
    await database.query(
      "UPDATE projects SET keyword_set_version=4 WHERE id=$1",
      [project.id],
    );
    const scanCounts = [
      [{ keywordId, occurrenceCount: 70 }],
      [{ keywordId: second, occurrenceCount: 3 }],
      [
        { keywordId, occurrenceCount: 5 },
        { keywordId: second, occurrenceCount: 2 },
        { keywordId: disabled, occurrenceCount: 100 },
      ],
    ];
    for (const [i, counts] of scanCounts.entries()) {
      await database.query(
        `INSERT INTO project_keyword_scans
         (id,project_id,video_id,transcript_version_id,keyword_set_version,
          scanner_schema_version,state,attempt,approved_keyword_count,artifact_object_key,
          artifact_object_version_id,artifact_sha256,artifact_size_bytes,artifact_schema_version,
          occurrence_count,matched_keyword_count,duration_ms,terminal_actor_id,completed_at,keyword_counts)
         VALUES ($1,$2,$3,$4,4,1,'completed',1,3,'fixtures/new-counts.json','fixture-version',
           $5,1,1,$6,$7,60000,$8,now(),$9)`,
        [
          randomUUID(),
          project.id,
          sources[i],
          transcripts[i],
          "e".repeat(64),
          counts.reduce((sum, c) => sum + c.occurrenceCount, 0),
          counts.length,
          owner.userId,
          JSON.stringify(counts),
        ],
      );
    }
    await database.query(
      `UPDATE library_sources SET recent_sort_at='2026-01-01T00:00:00Z' WHERE project_id=$1`,
      [project.id],
    );
    await database.query(
      `INSERT INTO library_sources(project_id,id,kind,bibliography,recent_sort_at)
       SELECT $1,gen_random_uuid(),'offline',
              jsonb_build_object('title',jsonb_build_object('value','Filler ' || n)),
              '2026-02-01T00:00:00Z'::timestamptz
       FROM generate_series(1,105) n`,
      [project.id],
    );
    const readHits = (overrides: Partial<SourceKeywordHitsQuery> = {}) =>
      catalog.listSourceKeywordHits(owner, project.id, {
        selectedKeywordIds: [],
        sort: "date",
        direction: "desc",
        hidden: "exclude",
        limit: 100,
        offset: 0,
        ...overrides,
      });
    const unfiltered = await readHits();
    expect(unfiltered.visibleSourceCount).toBe(108);
    expect(unfiltered.matchedSourceCount).toBe(108);
    expect(
      unfiltered.rows.every(
        ({ source, hits }) =>
          source.kind === "offline" &&
          hits.state === "no_text" &&
          hits.total === null,
      ),
    ).toBe(true);
    expect(unfiltered.totals).toEqual([
      { keywordId, label: "Climate", occurrenceCount: 5, sourceCount: 1 },
      {
        keywordId: second,
        label: "Council",
        occurrenceCount: 5,
        sourceCount: 2,
      },
    ]);
    const selectedKeywordIds = [keywordId, second];
    const sorted = await readHits({
      selectedKeywordIds,
      sort: "hits",
      limit: 1,
    });
    expect(sorted.matchedSourceCount).toBe(2);
    expect(sorted.totals).toEqual(unfiltered.totals);
    expect(
      sorted.rows.map(({ source, hits }) => [source.id, hits.total]),
    ).toEqual([[sources[2], 7]]);
    const next = await readHits({
      selectedKeywordIds,
      sort: "hits",
      limit: 1,
      offset: 1,
    });
    expect(
      next.rows.map(({ source, hits }) => [source.id, hits.total]),
    ).toEqual([[sources[1], 3]]);
    expect(
      (
        await readHits({ selectedKeywordIds, sort: "hits", direction: "asc" })
      ).rows.map(({ source }) => source.id),
    ).toEqual([sources[1], sources[2]]);
    expect(
      (
        await readHits({ selectedKeywordIds, sort: "title", direction: "asc" })
      ).rows.map(({ source }) => source.id),
    ).toEqual([sources[1], sources[2]]);
    expect(
      (
        await readHits({ selectedKeywordIds, sort: "title", direction: "desc" })
      ).rows.map(({ source }) => source.id),
    ).toEqual([sources[2], sources[1]]);
    expect(
      (await readHits({ selectedKeywordIds: [second], sort: "hits" })).rows.map(
        ({ source, hits }) => [source.id, hits.total],
      ),
    ).toEqual([
      [sources[1], 3],
      [sources[2], 2],
    ]);
    expect(
      (await readHits({ selectedKeywordIds: [disabled] })).matchedSourceCount,
    ).toBe(0);
    expect(
      (await readHits({ selectedKeywordIds, kind: "offline" }))
        .matchedSourceCount,
    ).toBe(0);
    expect(
      (await readHits({ selectedKeywordIds, q: "fixture 2" }))
        .matchedSourceCount,
    ).toBe(1);
    const hidden = await readHits({ hidden: "only", selectedKeywordIds });
    expect(
      hidden.rows.map(({ source, hits }) => [source.id, hits.total]),
    ).toEqual([[sources[0], 70]]);
    expect(hidden.totals).toEqual(unfiltered.totals);
    const tenant = await catalog.listSourceKeywordHits(owner, other.id, {
      ...unfiltered.query,
      selectedKeywordIds,
    });
    expect(tenant.totals).toEqual([]);
    expect(tenant.matchedSourceCount).toBe(0);
    const tenantUnfiltered = await catalog.listSourceKeywordHits(
      owner,
      other.id,
      {
        ...unfiltered.query,
        selectedKeywordIds: [],
      },
    );
    expect(tenantUnfiltered.rows.map(({ hits }) => hits.state)).toEqual([
      "no_text",
    ]);
    expect(
      (await readHits({ selectedKeywordIds, sort: "hits", limit: 1 })).revision,
    ).toBe(sorted.revision);
    // Store actual private scanner evidence for this current source. The
    // earliest Climate hit must not win when Council alone is selected.
    const {
      rows: [climateAlias],
    } = await database.query<{ id: string }>(
      "SELECT id FROM project_keyword_aliases WHERE project_id=$1 AND keyword_id=$2",
      [project.id, keywordId],
    );
    const councilAlias = randomUUID();
    await database.query(
      "INSERT INTO project_keyword_aliases(id,project_id,keyword_id,language,phrase,normalized_phrase,created_by,updated_by) VALUES($1,$2,$3,'en','council','council',$4,$4)",
      [councilAlias, project.id, second, owner.userId],
    );
    const trackId = randomUUID(),
      segmentId = randomUUID();
    const occurrences = [
      {
        keywordId,
        aliasId: String(climateAlias!.id),
        count: 5,
        start: 100,
        context: "Climate",
      },
      {
        keywordId: second,
        aliasId: councilAlias,
        count: 2,
        start: 2000,
        context: "Council",
      },
    ].flatMap((entry) =>
      Array.from({ length: entry.count }, (_, i) => {
        const startMs = entry.start + i * 100;
        const evidence = {
          keywordId: entry.keywordId,
          aliasId: entry.aliasId,
          trackId,
          language: "en",
          segmentIds: [segmentId],
          startMs,
          endMs: startMs + 90,
          timingPrecision: "word",
          context: entry.context,
        };
        return {
          id: randomUUID(),
          keywordId: entry.keywordId,
          startMs,
          endMs: startMs + 90,
          timingPrecision: "word",
          evidence: [evidence],
        };
      }),
    );
    const artifact = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        scannerSchemaVersion: 1,
        projectId: project.id,
        projectVideoId: sources[2],
        transcriptVersionId: transcripts[2],
        keywordSetVersion: 4,
        occurrences,
      }),
    );
    const stored = await store.put({
      key: "fixtures/1046-first-hit.json",
      bytes: artifact,
      sha256: createHash("sha256").update(artifact).digest("hex"),
      contentType: "application/json",
    });
    await database.query(
      "UPDATE project_keyword_scans SET artifact_object_key=$1,artifact_object_version_id=$2,artifact_sha256=$3,artifact_size_bytes=$4 WHERE project_id=$5 AND video_id=$6 AND keyword_set_version=4",
      [
        stored.key,
        stored.versionId,
        stored.sha256,
        artifact.length,
        project.id,
        sources[2],
      ],
    );
    const selected = await readHits({
      selectedKeywordIds: [second],
      q: "fixture 2",
    });
    const selectedRow = selected.rows[0]!;
    if (selectedRow.hits.state !== "complete")
      throw new Error("Expected current video hits");
    const resolverInput = {
      sourceId: selectedRow.source.id,
      identity: selectedRow.hits.identity,
      query: selected.query,
      keywordSetVersion: selected.keywordSetVersion,
    };
    await expect(
      catalog.resolveSourceKeywordHit(owner, project.id, resolverInput),
    ).resolves.toMatchObject({
      kind: "keyword",
      trackId,
      segmentIds: [segmentId],
      seekMs: 2000,
      aliasPhrase: "council",
      transcriptVersionId: transcripts[2],
    });
    await expect(
      catalog.resolveSourceKeywordHit(owner, project.id, {
        ...resolverInput,
        query: { ...selected.query, selectedKeywordIds: [keywordId, second] },
      }),
    ).resolves.toMatchObject({
      kind: "keyword",
      seekMs: 100,
      aliasPhrase: "climate",
    });
    await expect(
      catalog.resolveSourceKeywordHit(owner, other.id, resolverInput),
    ).resolves.toBeNull();
    await expect(
      catalog.resolveSourceKeywordHit(outsider, project.id, resolverInput),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await expect(
      catalog.resolveSourceKeywordHit(owner, project.id, {
        ...resolverInput,
        identity: {
          kind: "video",
          transcriptVersionId: transcripts[2]!,
          scanId: randomUUID(),
        },
      }),
    ).resolves.toBeNull();
    // A keyword edit advances the set version: the identical source rows can
    // no longer offer those exact hits, and the response revision must change.
    await database.query(
      "UPDATE projects SET keyword_set_version=5 WHERE id=$1",
      [project.id],
    );
    const edited = await readHits({
      selectedKeywordIds,
      sort: "hits",
      limit: 1,
    });
    expect(edited.matchedSourceCount).toBe(0);
    expect(edited.totals.every((total) => total.occurrenceCount === 0)).toBe(
      true,
    );
    expect(edited.revision).not.toBe(sorted.revision);
    await expect(
      catalog.resolveSourceKeywordHit(owner, project.id, resolverInput),
    ).resolves.toBeNull();
  });

  it.each(["researcher", "editor"] as const)(
    "runs an authorized lease-safe keyword scan lifecycle with exact finalize replay (%s)",
    async (memberRole) => {
      const { database, catalog, store } = await authorityCatalog();
      const owner = authorityActor("keyword-scan-owner");
      const worker = authorityActor("keyword-scan-worker");
      const outsider = authorityActor("keyword-scan-outsider");
      await Promise.all([
        catalog.registerUser(owner, "Keyword Scan Owner", "keyword_scan_owner"),
        catalog.registerUser(
          worker,
          "Keyword Scan Worker",
          "keyword_scan_worker",
        ),
        catalog.registerUser(
          outsider,
          "Keyword Scan Outsider",
          "keyword_scan_outsider",
        ),
      ]);
      const project = await catalog.createProject(owner, {
        name: "Keyword scan lifecycle",
      });
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        worker.userId,
        memberRole,
      );
      const video = await catalog.addVideo(
        owner,
        project.id,
        {
          youtubeVideoId: "KeywordScan01",
          canonicalUrl: "https://www.youtube.com/watch?v=KeywordScan01",
          title: "Keyword scan fixture",
          durationMs: 60_000,
          sourceLanguage: "en",
        },
        { automaticLocalProcessing: false },
      );
      const transcriptVersionId = randomUUID();
      await database.query(
        `INSERT INTO transcript_versions
         (id, project_id, video_id, lineage_id, version, schema_version,
          source_language, target_language, timing_precision,
          manifest_object_key, manifest_object_version_id, manifest_sha256,
          finalized_at)
       VALUES ($1, $2, $3, $4, 1, 1, 'en', 'en', 'word',
               'fixtures/keyword-scan.json', 'fixture-version', $5, now())`,
        [
          transcriptVersionId,
          project.id,
          video.id,
          randomUUID(),
          "c".repeat(64),
        ],
      );
      await database.query(
        `UPDATE project_videos SET active_transcript_version_id = $1
       WHERE project_id = $2 AND video_id = $3`,
        [transcriptVersionId, project.id, video.id],
      );
      const suggestion = await catalog.suggestProjectKeyword(
        owner,
        project.id,
        {
          proposedLabel: "Climate",
          language: "en",
          phrase: "climate change",
          idempotencyKey: "suggest-keyword-scan-climate",
        },
      );
      if (suggestion.resolution === "already_approved") {
        throw new Error("Expected a pending scan keyword.");
      }
      const approvedKeyword = await catalog.reviewProjectKeywordSuggestion(
        owner,
        project.id,
        suggestion.suggestion.id,
        {
          action: "approve",
          expectedSuggestionVersion: 1,
          expectedKeywordSetVersion: 1,
          idempotencyKey: "approve-keyword-scan-climate",
        },
      );

      expect(
        await catalog.getProjectKeywordScanSummary(owner, project.id, video.id),
      ).toMatchObject({ status: "queued", keywordSetVersion: 2 });
      const queued = await catalog.scheduleProjectKeywordScan(
        worker,
        project.id,
        video.id,
      );
      expect(queued).toMatchObject({
        status: "queued",
        transcriptVersionId,
        keywordSetVersion: 2,
        approvedKeywordCount: 1,
      });
      await expect(
        catalog.scheduleProjectKeywordScan(worker, project.id, video.id),
      ).resolves.toEqual(queued);
      const claim = await catalog.claimProjectKeywordScan(worker, project.id, {
        leaseSeconds: 60,
      });
      expect(claim).toMatchObject({
        job: { state: "scanning", transcriptVersionId, attempt: 1 },
        workerId: worker.userId,
        attempt: 1,
      });
      if (!claim) throw new Error("Expected a keyword scan claim.");
      await expect(
        catalog.heartbeatProjectKeywordScan(
          outsider,
          project.id,
          claim.job.id,
          {
            attempt: 1,
            leaseSeconds: 60,
          },
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
      await database.query(
        `UPDATE project_keyword_scans
       SET heartbeat_at = now() - interval '2 minutes',
           expires_at = now() - interval '1 minute'
       WHERE id = $1`,
        [claim.job.id],
      );
      await expect(
        catalog.createProjectKeywordScanArtifactUpload(
          worker,
          project.id,
          claim.job.id,
          { attempt: 1 },
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
      const activeClaim = await catalog.claimProjectKeywordScan(
        worker,
        project.id,
        { leaseSeconds: 60 },
      );
      expect(activeClaim).toMatchObject({
        job: { id: claim.job.id, attempt: 2 },
        attempt: 2,
      });
      if (!activeClaim) throw new Error("Expected an expired scan reclaim.");
      const artifactObject = {
        schemaVersion: 1 as const,
        projectId: project.id,
        projectVideoId: video.id,
        transcriptVersionId,
        keywordSetVersion: 2,
        scannerSchemaVersion: 1 as const,
        occurrences: [],
      };
      const upload = await catalog.createProjectKeywordScanArtifactUpload(
        worker,
        project.id,
        activeClaim.job.id,
        { attempt: 2 },
      );
      expect(upload).toMatchObject({
        scanId: activeClaim.job.id,
        objectKey: `keyword-scans/${project.id}/${video.id}/${activeClaim.job.id}/matches.json`,
      });
      const artifactBytes = new TextEncoder().encode(
        JSON.stringify(artifactObject),
      );
      const artifactKey = upload.objectKey;
      const storedArtifact = await store.put({
        key: artifactKey,
        bytes: artifactBytes,
        contentType: "application/json",
        sha256: digest(artifactBytes),
      });
      const artifact = {
        objectKey: artifactKey,
        objectVersionId: storedArtifact.versionId,
        sha256: digest(artifactBytes),
        sizeBytes: artifactBytes.byteLength,
        schemaVersion: 1 as const,
      };
      await expect(
        catalog.finalizeProjectKeywordScan(
          worker,
          project.id,
          activeClaim.job.id,
          {
            attempt: 2,
            artifact: {
              ...artifact,
              objectKey: `${artifact.objectKey}.alternate`,
            },
            occurrenceCount: 0,
            matchedKeywordCount: 0,
            keywordCounts: [],
            durationMs: 60_000,
          },
        ),
      ).rejects.toMatchObject({ statusCode: 422 });
      await expect(
        catalog.finalizeProjectKeywordScan(worker, project.id, claim.job.id, {
          attempt: 1,
          artifact,
          occurrenceCount: 0,
          matchedKeywordCount: 0,
          keywordCounts: [],
          durationMs: 60_000,
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
      await expect(
        catalog.failProjectKeywordScan(worker, project.id, claim.job.id, {
          attempt: 1,
          error: { code: "stale_attempt", message: "Stale worker failure" },
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
      const finalizeCommand = {
        attempt: 2,
        artifact,
        occurrenceCount: 0,
        matchedKeywordCount: 0,
        keywordCounts: [],
        durationMs: 60_000,
      };
      const [finalized, concurrentReplay] = await Promise.all([
        catalog.finalizeProjectKeywordScan(
          worker,
          project.id,
          activeClaim.job.id,
          finalizeCommand,
        ),
        catalog.finalizeProjectKeywordScan(
          worker,
          project.id,
          activeClaim.job.id,
          finalizeCommand,
        ),
      ]);
      expect(concurrentReplay).toEqual(finalized);
      expect(finalized).toMatchObject({
        status: "current",
        occurrenceCount: 0,
        matchedKeywordCount: 0,
        matchesPerMinute: 0,
        artifact,
      });
      await expect(
        catalog.getProjectKeywordScanArtifactDownload(
          owner,
          project.id,
          activeClaim.job.id,
        ),
      ).resolves.toMatchObject({
        scanId: activeClaim.job.id,
        artifact,
        downloadUrl: expect.stringContaining("memory-download://"),
      });
      await expect(
        catalog.finalizeProjectKeywordScan(
          worker,
          project.id,
          activeClaim.job.id,
          {
            attempt: 2,
            artifact,
            occurrenceCount: 0,
            matchedKeywordCount: 0,
            keywordCounts: [],
            durationMs: 60_000,
          },
        ),
      ).resolves.toEqual(finalized);
      await expect(
        catalog.finalizeProjectKeywordScan(
          worker,
          project.id,
          activeClaim.job.id,
          {
            attempt: 2,
            artifact: { ...artifact, sha256: "e".repeat(64) },
            occurrenceCount: 0,
            matchedKeywordCount: 0,
            keywordCounts: [],
            durationMs: 60_000,
          },
        ),
      ).rejects.toMatchObject({ statusCode: 409 });
      const ownerActivity = await catalog.listProjectVideoActivity(
        owner,
        project.id,
        { limit: 25, state: "unread" },
      );
      expect(ownerActivity).toMatchObject({ unreadCount: 1 });
      expect(ownerActivity.items[0]).toMatchObject({
        videoId: video.id,
        eventType: "keyword_scan_completed",
        state: "unread",
        actor: { userId: worker.userId },
      });
      expect(
        (
          await database.query<{ count: string }>(
            `SELECT count(*)::text AS count
           FROM project_video_activity_events
           WHERE project_id = $1 AND event_type = 'keyword_scan_completed'`,
            [project.id],
          )
        ).rows[0]!.count,
      ).toBe("1");
      const seen = await catalog.markProjectVideoActivitySeen(
        owner,
        project.id,
        {
          items: [
            {
              eventId: ownerActivity.items[0]!.eventId,
              expectedVersion: ownerActivity.items[0]!.version,
            },
          ],
        },
      );
      await expect(
        catalog.markProjectVideoActivitySeen(owner, project.id, {
          items: [
            {
              eventId: ownerActivity.items[0]!.eventId,
              expectedVersion: ownerActivity.items[0]!.version,
            },
          ],
        }),
      ).resolves.toEqual(seen);
      await expect(
        catalog.getProjectKeywordScanSummary(outsider, project.id, video.id),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        catalog.getProjectKeywordScanArtifactDownload(
          outsider,
          project.id,
          activeClaim.job.id,
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
      const aliasSuggestion = await catalog.suggestProjectKeyword(
        worker,
        project.id,
        {
          keywordId: approvedKeyword.keyword!.id,
          language: "es",
          phrase: "cambio climático",
          idempotencyKey: "suggest-scan-rescan-alias",
        },
      );
      if (aliasSuggestion.resolution === "already_approved") {
        throw new Error("Expected a pending rescan alias.");
      }
      await catalog.reviewProjectKeywordSuggestion(
        owner,
        project.id,
        aliasSuggestion.suggestion.id,
        {
          action: "approve",
          expectedSuggestionVersion: 1,
          expectedKeywordSetVersion: 2,
          idempotencyKey: "approve-scan-rescan-alias",
        },
      );
      await expect(
        catalog.getProjectKeywordScanSummary(owner, project.id, video.id),
      ).resolves.toMatchObject({
        status: "queued",
        keywordSetVersion: 3,
        priorResult: {
          scanId: activeClaim.job.id,
          keywordSetVersion: 2,
          occurrenceCount: 0,
          artifact,
        },
      });
      const replacementClaim = await catalog.claimProjectKeywordScan(
        worker,
        project.id,
        { leaseSeconds: 60 },
      );
      if (!replacementClaim)
        throw new Error("Expected a replacement scan claim.");
      await expect(
        catalog.failProjectKeywordScan(
          worker,
          project.id,
          replacementClaim.job.id,
          {
            attempt: replacementClaim.attempt,
            error: {
              code: "scan_input_unavailable",
              message: "Keyword scan input is temporarily unavailable.",
            },
          },
        ),
      ).resolves.toMatchObject({
        status: "failed",
        priorResult: { scanId: activeClaim.job.id, artifact },
      });
      const rescheduled = await catalog.scheduleProjectKeywordScan(
        owner,
        project.id,
        video.id,
      );
      expect(rescheduled).toMatchObject({
        status: "queued",
        scanId: replacementClaim.job.id,
      });
      expect(rescheduled.error).toBeUndefined();
      const retryClaim = await catalog.claimProjectKeywordScan(
        worker,
        project.id,
        { leaseSeconds: 60 },
      );
      if (!retryClaim) throw new Error("Expected a retry scan claim.");
      expect(retryClaim.job.id).toBe(replacementClaim.job.id);
      expect(retryClaim.attempt).toBe(replacementClaim.attempt + 1);
      await expect(
        catalog.getProjectKeywordScanSummary(owner, project.id, video.id),
      ).resolves.toMatchObject({
        status: "scanning",
        scanId: replacementClaim.job.id,
      });
      expect(
        (
          await catalog.getProjectKeywordScanSummary(
            owner,
            project.id,
            video.id,
          )
        ).error,
      ).toBeUndefined();
      await expect(
        catalog.getProjectKeywordScanArtifactDownload(
          owner,
          project.id,
          claim.job.id,
        ),
      ).resolves.toMatchObject({ artifact });
      expect(
        (
          await database.query<{ count: string }>(
            "SELECT count(*)::text AS count FROM project_keyword_scans WHERE project_id = $1",
            [project.id],
          )
        ).rows[0]!.count,
      ).toBe("2");
      await database.query(
        "DELETE FROM project_members WHERE project_id = $1 AND user_id = $2",
        [project.id, worker.userId],
      );
      await expect(
        catalog.getProjectKeywordScanSummary(worker, project.id, video.id),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        catalog.getProjectKeywordScanArtifactDownload(
          worker,
          project.id,
          activeClaim.job.id,
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
    },
  );
});

describe("canonical project-video worklist flags", () => {
  it("converges direct and batch ingest, preserves evidence, and isolates own flag changes", async () => {
    const { database, catalog } = await authorityCatalog();
    const owner = authorityActor("worklist-owner");
    const researcher = authorityActor("worklist-researcher");
    const outsider = authorityActor("worklist-outsider");
    await Promise.all([
      catalog.registerUser(owner, "Worklist Owner", "worklist_owner"),
      catalog.registerUser(
        researcher,
        "Worklist Researcher",
        "worklist_researcher",
      ),
      catalog.registerUser(outsider, "Worklist Outsider", "worklist_outsider"),
    ]);
    const project = await catalog.createProject(owner, {
      name: "Canonical worklist",
    });
    const otherProject = await catalog.createProject(outsider, {
      name: "Other canonical worklist",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      researcher.userId,
      "researcher",
    );
    const metadata = {
      youtubeVideoId: "CanonicalWorklist1",
      canonicalUrl: "https://www.youtube.com/watch?v=CanonicalWorklist1",
      title: "Canonical worklist fixture",
      channel: "Fixture channel",
      durationMs: 60_000,
      sourceLanguage: "en",
    };
    const [direct, replay] = await Promise.all([
      catalog.addVideo(owner, project.id, metadata),
      catalog.addVideo(owner, project.id, metadata),
    ]);
    expect(replay.id).toBe(direct.id);
    const batch = await catalog.createTranscriptionBatch(researcher, {
      projectId: project.id,
      name: "Converged batch",
      options: {
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy: "prefer-existing",
        executionLocation: "local",
        priority: "normal",
      },
      items: [
        {
          inputIndex: 0,
          input: metadata.canonicalUrl,
          status: "ready",
          processingNeed: "transcription",
          ...metadata,
        },
      ],
    });
    expect(batch.items[0]).toMatchObject({
      catalogVideoId: direct.id,
      sourceDisposition: "reused",
    });
    await catalog.addVideo(outsider, otherProject.id, metadata);

    const trackId = randomUUID();
    const clip = await catalog.createClipCandidate(owner, project.id, {
      idempotencyKey: "worklist-preserved-clip",
      video: metadata,
      selection: {
        trackId,
        transcriptVersion: 1,
        firstSegmentId: randomUUID(),
        lastSegmentId: randomUUID(),
        transcriptStartMs: 1_000,
        transcriptEndMs: 2_000,
        exportStartMs: 900,
        exportEndMs: 2_100,
        text: "Preserved worklist clip",
        timingPrecision: "cue",
      },
      languageEvidence: {
        schemaVersion: 2,
        native: {
          role: "native",
          language: "en",
          text: "Preserved worklist clip",
          trackId,
          trackVersion: 1,
          timingPrecision: "cue",
        },
        english: {
          role: "english",
          language: "en",
          text: "Preserved worklist clip",
          trackId,
          trackVersion: 1,
          timingPrecision: "cue",
        },
      },
      notes: "",
      tags: [],
    });
    const transcriptVersionId = randomUUID();
    await database.query(
      `INSERT INTO transcript_versions
         (id, project_id, video_id, lineage_id, version, schema_version,
          source_language, target_language, timing_precision,
          manifest_object_key, manifest_object_version_id, manifest_sha256,
          finalized_at)
       VALUES ($1, $2, $3, $4, 1, 1, 'en', 'en', 'cue', $5, 'fixture-v1',
               $6, now())`,
      [
        transcriptVersionId,
        project.id,
        direct.id,
        randomUUID(),
        "fixtures/worklist-manifest.json",
        "a".repeat(64),
      ],
    );
    await database.query(
      `UPDATE project_videos SET active_transcript_version_id = $1
       WHERE project_id = $2 AND video_id = $3`,
      [transcriptVersionId, project.id, direct.id],
    );

    const listed = await catalog.listProjectVideoWorklist(owner, project.id, {
      limit: 25,
    });
    expect(listed).toMatchObject({ total: 1 });
    expect(listed.items[0]).toMatchObject({
      projectId: project.id,
      video: { id: direct.id, youtubeVideoId: metadata.youtubeVideoId },
      activeTranscriptVersionId: transcriptVersionId,
      activeFlagCount: 2,
      flaggersTruncated: false,
      ownFlag: { active: true, version: 1 },
      processing: {
        state: "queued",
        batchId: batch.batch.id,
        batchItemId: batch.items[0]!.id,
        jobId: batch.items[0]!.jobId,
        attempt: 0,
      },
      clipCount: 1,
    });
    expect(listed.items[0]!.flaggers.map((flagger) => flagger.handle)).toEqual(
      expect.arrayContaining(["worklist_owner", "worklist_researcher"]),
    );

    const deactivated = await catalog.updateOwnProjectVideoFlag(
      owner,
      project.id,
      direct.id,
      { active: false, expectedVersion: 1 },
    );
    expect(deactivated.flag).toMatchObject({ active: false, version: 2 });
    const replayedDeactivation = await catalog.updateOwnProjectVideoFlag(
      owner,
      project.id,
      direct.id,
      { active: false, expectedVersion: 2 },
    );
    expect(replayedDeactivation).toEqual(deactivated);
    const afterDeactivation = await catalog.listProjectVideoWorklist(
      owner,
      project.id,
      { limit: 25 },
    );
    expect(afterDeactivation.items[0]).toMatchObject({
      activeFlagCount: 1,
      ownFlag: { active: false, version: 2 },
      activeTranscriptVersionId: transcriptVersionId,
      clipCount: 1,
      processing: { jobId: batch.items[0]!.jobId },
    });
    expect(afterDeactivation.items[0]!.flaggers).toHaveLength(1);
    expect(afterDeactivation.items[0]!.flaggers[0]!.userId).toBe(
      researcher.userId,
    );
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM clip_candidates
           WHERE project_id = $1 AND id = $2`,
          [project.id, clip.id],
        )
      ).rows[0]?.count,
    ).toBe("1");
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM jobs WHERE id = $1`,
          [batch.items[0]!.jobId],
        )
      ).rows[0]?.count,
    ).toBe("1");

    await catalog.addVideo(owner, project.id, metadata);
    const replayedBatch = await catalog.createTranscriptionBatch(researcher, {
      projectId: project.id,
      name: "Converged batch replay",
      options: batch.batch,
      items: [
        {
          inputIndex: 0,
          input: metadata.canonicalUrl,
          status: "ready",
          processingNeed: "transcription",
          ...metadata,
        },
      ],
    });
    expect(replayedBatch.items[0]).toMatchObject({
      catalogVideoId: direct.id,
      status: "existing-transcript",
      processingNeed: "reuse-shared",
      state: "ready_for_review",
    });
    expect(replayedBatch.items[0]!.jobId).toBeUndefined();
    const restored = await catalog.listProjectVideoWorklist(owner, project.id, {
      limit: 25,
    });
    expect(restored.items[0]).toMatchObject({
      activeFlagCount: 2,
      ownFlag: { active: true, version: 3 },
      clipCount: 1,
    });
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM project_videos
           WHERE video_id = $1`,
          [direct.id],
        )
      ).rows[0]?.count,
    ).toBe("2");
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM project_video_flags
           WHERE video_id = $1`,
          [direct.id],
        )
      ).rows[0]?.count,
    ).toBe("3");
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM jobs
           WHERE project_id = $1 AND kind = 'transcription'`,
          [project.id],
        )
      ).rows[0]?.count,
    ).toBe("1");
    await expect(
      catalog.listProjectVideoWorklist(outsider, project.id, { limit: 25 }),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await expect(
      catalog.updateOwnProjectVideoFlag(outsider, project.id, direct.id, {
        active: false,
        expectedVersion: 0,
      }),
    ).rejects.toMatchObject({ code: "project_access_denied" });
  });

  it("paginates stable canonical rows and rejects cross-project cursors", async () => {
    const { catalog } = await authorityCatalog();
    const actor = authorityActor("worklist-pagination");
    await catalog.registerUser(actor, "Worklist Pagination", "worklist_pages");
    const firstProject = await catalog.createProject(actor, {
      name: "First worklist pages",
    });
    const secondProject = await catalog.createProject(actor, {
      name: "Second worklist pages",
    });
    for (const suffix of ["A", "B", "C"]) {
      await catalog.addVideo(actor, firstProject.id, {
        youtubeVideoId: `WorklistPage${suffix}`,
        canonicalUrl: `https://www.youtube.com/watch?v=WorklistPage${suffix}`,
        title: `Worklist page ${suffix}`,
      });
    }
    await catalog.addVideo(actor, secondProject.id, {
      youtubeVideoId: "WorklistOtherPage",
      canonicalUrl: "https://www.youtube.com/watch?v=WorklistOtherPage",
      title: "Other project page",
    });

    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await catalog.listProjectVideoWorklist(
        actor,
        firstProject.id,
        { limit: 1, ...(cursor ? { cursor } : {}) },
      );
      expect(page.total).toBe(3);
      expect(page.items).toHaveLength(1);
      seen.add(page.items[0]!.video.youtubeVideoId);
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(
      new Set(["WorklistPageA", "WorklistPageB", "WorklistPageC"]),
    );
    const firstPage = await catalog.listProjectVideoWorklist(
      actor,
      firstProject.id,
      { limit: 1 },
    );
    await expect(
      catalog.listProjectVideoWorklist(actor, secondProject.id, {
        limit: 1,
        cursor: firstPage.nextCursor!,
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
  });
});

describe("project governance lifecycle", () => {
  it("converts, invites, joins, transfers ownership, and audits without pre-membership reads", async () => {
    const { catalog } = await authorityCatalog();
    const owner = authorityActor("governance-owner");
    const administrator = authorityActor("governance-administrator");
    const researcher = authorityActor("governance-researcher");
    const outsider = authorityActor("governance-outsider");
    const secondOutsider = authorityActor("governance-second-outsider");
    await Promise.all([
      catalog.registerUser(owner, "Governance Owner", "governance_owner"),
      catalog.registerUser(
        administrator,
        "Governance Administrator",
        "governance_admin",
      ),
      catalog.registerUser(
        researcher,
        "Governance Researcher",
        "governance_researcher",
      ),
      catalog.registerUser(
        outsider,
        "Governance Outsider",
        "governance_outsider",
      ),
      catalog.registerUser(
        secondOutsider,
        "Second Governance Outsider",
        "governance_second_outsider",
      ),
    ]);
    const personal = await catalog.createProject(owner, {
      name: "Governance fixture",
      kind: "personal",
    });
    // A failed first invitation must not convert the personal project.
    await expect(
      catalog.createProjectInvitation(owner, personal.id, {
        idempotencyKey: "invalid-first-invite",
        handle: "missing_account",
        role: "administrator",
        expiresInDays: 7,
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(await catalog.getProject(owner, personal.id)).toMatchObject({
      kind: "personal",
      visibility: "private",
      version: 1,
    });
    await expect(
      catalog.getProject(outsider, personal.id),
    ).rejects.toMatchObject({ code: "project_access_denied" });

    const invitation = await catalog.createProjectInvitation(
      owner,
      personal.id,
      {
        idempotencyKey: "invite-administrator",
        handle: "@GOVERNANCE_ADMIN",
        role: "administrator",
        expiresInDays: 7,
      },
    );
    expect(await catalog.getProject(owner, personal.id)).toMatchObject({
      kind: "shared",
      visibility: "invitation_only",
      version: 2,
    });
    expect(await catalog.listMyProjectInvitations(administrator)).toMatchObject(
      [{ id: invitation.id, state: "pending", role: "administrator" }],
    );
    const accepted = await catalog.decideProjectInvitation(
      administrator,
      invitation.id,
      {
        idempotencyKey: "accept-administrator",
        expectedVersion: invitation.version,
        decision: "accept",
      },
    );
    expect(accepted.state).toBe("accepted");
    await expect(
      catalog.decideProjectInvitation(administrator, invitation.id, {
        idempotencyKey: "accept-administrator",
        expectedVersion: invitation.version,
        decision: "accept",
      }),
    ).resolves.toEqual(accepted);

    const opened = await catalog.updateProjectGovernance(owner, personal.id, {
      idempotencyKey: "open-project",
      expectedVersion: 2,
      action: {
        type: "set_visibility",
        visibility: "open_to_join",
        confirmOpenToJoin: true,
      },
    });
    expect(opened).toMatchObject({ visibility: "open_to_join", version: 3 });
    expect(await catalog.discoverOpenProjects(outsider)).toMatchObject([
      { id: personal.id, name: "Governance fixture" },
    ]);
    await expect(
      catalog.getProject(outsider, personal.id),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await catalog.joinOpenProject(outsider, personal.id, {
      idempotencyKey: "join-open-project",
    });
    await catalog.joinOpenProject(secondOutsider, personal.id, {
      idempotencyKey: "join-open-project",
    });
    await expect(
      catalog.getProject(outsider, personal.id),
    ).resolves.toMatchObject({ id: personal.id });

    const researcherInvitation = await catalog.createProjectInvitation(
      administrator,
      personal.id,
      {
        idempotencyKey: "admin-invite-researcher",
        handle: "governance_researcher",
        role: "researcher",
        expiresInDays: 7,
      },
    );
    await catalog.decideProjectInvitation(researcher, researcherInvitation.id, {
      idempotencyKey: "accept-researcher",
      expectedVersion: 1,
      decision: "accept",
    });
    await expect(
      catalog.createProjectInvitation(administrator, personal.id, {
        idempotencyKey: "cannot-invite-existing-member",
        handle: "governance_researcher",
        role: "administrator",
        expiresInDays: 7,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    const transferred = await catalog.updateProjectGovernance(
      owner,
      personal.id,
      {
        idempotencyKey: "transfer-owner",
        expectedVersion: 3,
        action: { type: "transfer_ownership", userId: administrator.userId },
      },
    );
    expect(transferred).toMatchObject({
      id: personal.id,
      currentUserRole: "administrator",
      version: 4,
    });
    const members = await catalog.listProjectMembers(
      administrator,
      personal.id,
    );
    expect(members.filter((member) => member.role === "owner")).toHaveLength(1);
    expect(members.find((member) => member.userId === owner.userId)?.role).toBe(
      "administrator",
    );
    expect(
      await catalog.listGovernanceEvents(administrator, personal.id),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ eventType: "project_converted" }),
        expect.objectContaining({ eventType: "invitation_accepted" }),
        expect.objectContaining({ eventType: "open_joined" }),
        expect.objectContaining({ eventType: "ownership_transferred" }),
      ]),
    );
  });

  it("rejects, revokes, expires, and removes access with stale-safe replay", async () => {
    let now = new Date("2026-08-24T12:00:00.000Z");
    const { catalog } = await authorityCatalog(() => now);
    const owner = authorityActor("governance-lifecycle-owner");
    const rejectedUser = authorityActor("governance-rejected");
    const revokedUser = authorityActor("governance-revoked");
    const expiredUser = authorityActor("governance-expired");
    const removedUser = authorityActor("governance-removed");
    await Promise.all([
      catalog.registerUser(owner, "Lifecycle Owner", "lifecycle_owner"),
      catalog.registerUser(rejectedUser, "Rejected User", "lifecycle_rejected"),
      catalog.registerUser(revokedUser, "Revoked User", "lifecycle_revoked"),
      catalog.registerUser(expiredUser, "Expired User", "lifecycle_expired"),
      catalog.registerUser(removedUser, "Removed User", "lifecycle_removed"),
    ]);
    const project = await catalog.createProject(owner, {
      name: "Governance lifecycle",
    });

    const rejectedInvitation = await catalog.createProjectInvitation(
      owner,
      project.id,
      {
        idempotencyKey: "reject-invitation-create",
        handle: "lifecycle_rejected",
        role: "researcher",
        expiresInDays: 7,
      },
    );
    const rejected = await catalog.decideProjectInvitation(
      rejectedUser,
      rejectedInvitation.id,
      {
        idempotencyKey: "reject-invitation",
        expectedVersion: 1,
        decision: "reject",
      },
    );
    expect(rejected.state).toBe("rejected");
    await expect(
      catalog.decideProjectInvitation(rejectedUser, rejectedInvitation.id, {
        idempotencyKey: "reject-invitation",
        expectedVersion: 1,
        decision: "reject",
      }),
    ).resolves.toEqual(rejected);
    await expect(
      catalog.decideProjectInvitation(rejectedUser, rejectedInvitation.id, {
        idempotencyKey: "reject-invitation",
        expectedVersion: 2,
        decision: "reject",
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });

    const revokedInvitation = await catalog.createProjectInvitation(
      owner,
      project.id,
      {
        idempotencyKey: "revoke-invitation-create",
        handle: "lifecycle_revoked",
        role: "researcher",
        expiresInDays: 7,
      },
    );
    const revoked = await catalog.revokeProjectInvitation(
      owner,
      project.id,
      revokedInvitation.id,
      {
        idempotencyKey: "revoke-invitation",
        expectedVersion: 1,
      },
    );
    expect(revoked.state).toBe("revoked");
    await expect(
      catalog.revokeProjectInvitation(owner, project.id, revokedInvitation.id, {
        idempotencyKey: "revoke-invitation",
        expectedVersion: 1,
      }),
    ).resolves.toEqual(revoked);

    const expiredInvitation = await catalog.createProjectInvitation(
      owner,
      project.id,
      {
        idempotencyKey: "expire-invitation-create",
        handle: "lifecycle_expired",
        role: "researcher",
        expiresInDays: 1,
      },
    );
    now = new Date("2026-08-26T12:00:00.000Z");
    expect(await catalog.listMyProjectInvitations(expiredUser)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: expiredInvitation.id,
          state: "expired",
          version: 2,
        }),
      ]),
    );
    await expect(
      catalog.decideProjectInvitation(expiredUser, expiredInvitation.id, {
        idempotencyKey: "accept-expired",
        expectedVersion: 2,
        decision: "accept",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      removedUser.userId,
      "researcher",
    );
    const clip = await catalog.createClipCandidate(owner, project.id, {
      ...clipCandidateFixtureInput("governance-removed-clip"),
    });
    const removedMember = (
      await catalog.listProjectMembers(owner, project.id)
    ).find((member) => member.userId === removedUser.userId)!;
    const updated = await catalog.updateProjectGovernance(owner, project.id, {
      idempotencyKey: "remove-researcher",
      expectedVersion: project.version,
      action: {
        type: "remove_member",
        userId: removedUser.userId,
        expectedMemberVersion: removedMember.version,
      },
    });
    expect(updated).toMatchObject({ id: project.id, version: 2 });
    await expect(
      catalog.getProject(removedUser, project.id),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await expect(
      catalog.listProjectVideoWorklist(removedUser, project.id, { limit: 25 }),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await expect(
      catalog.listClipComments(removedUser, project.id, clip.id, { limit: 25 }),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await expect(
      catalog.listProjectVideoActivity(removedUser, project.id, {
        limit: 25,
        state: "all",
      }),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await expect(
      catalog.getProjectLocalProcessingStatus(removedUser, project.id),
    ).rejects.toMatchObject({ code: "project_access_denied" });
  });

  it("serializes ownership transfer and preserves exactly one current Owner", async () => {
    const { catalog } = await authorityCatalog();
    const owner = authorityActor("governance-concurrent-owner");
    const first = authorityActor("governance-concurrent-first");
    const second = authorityActor("governance-concurrent-second");
    await Promise.all([
      catalog.registerUser(owner, "Concurrent Owner", "concurrent_owner"),
      catalog.registerUser(first, "First Successor", "first_successor"),
      catalog.registerUser(second, "Second Successor", "second_successor"),
    ]);
    const project = await catalog.createProject(owner, {
      name: "Concurrent ownership",
    });
    await Promise.all([
      inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        first.userId,
        "administrator",
      ),
      inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        second.userId,
        "administrator",
      ),
    ]);

    const transfers = await Promise.allSettled([
      catalog.updateProjectGovernance(owner, project.id, {
        idempotencyKey: "concurrent-transfer-first",
        expectedVersion: project.version,
        action: { type: "transfer_ownership", userId: first.userId },
      }),
      catalog.updateProjectGovernance(owner, project.id, {
        idempotencyKey: "concurrent-transfer-second",
        expectedVersion: project.version,
        action: { type: "transfer_ownership", userId: second.userId },
      }),
    ]);
    expect(
      transfers.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    const currentOwner = transfers[0].status === "fulfilled" ? first : second;
    const members = await catalog.listProjectMembers(currentOwner, project.id);
    expect(members.filter((member) => member.role === "owner")).toHaveLength(1);
    await expect(
      catalog.updateProjectGovernance(owner, project.id, {
        idempotencyKey: "concurrent-transfer-first",
        expectedVersion: project.version,
        action: { type: "transfer_ownership", userId: first.userId },
      }),
    ).rejects.toMatchObject({ code: "project_access_denied" });
  });
});

describe("project clips CSV", () => {
  it("#972 exports all 501 authorized clips in recent-list order without lifting the screen cap", async () => {
    const { catalog, database } = await authorityCatalog();
    const owner = authorityActor("csv-owner");
    const outsider = authorityActor("csv-outsider");
    await catalog.registerUser(owner, "CSV Owner");
    await catalog.registerUser(outsider, "CSV Outsider");
    const project = await catalog.createProject(owner, { name: "CSV project" });
    const other = await catalog.createProject(outsider, {
      name: "Other project",
    });
    const original = await catalog.createClipCandidate(
      owner,
      project.id,
      clipCandidateFixtureInput("csv-original", { body: "A comment" }),
    );
    const unrelated = await catalog.createClipCandidate(
      outsider,
      other.id,
      clipCandidateFixtureInput("csv-unrelated"),
    );
    await database.query(
      `UPDATE clip_candidates SET created_at = '2026-08-21T12:00:00.000001Z'
       WHERE id = $1`,
      [original.id],
    );
    await database.query(
      `INSERT INTO clip_candidates
       SELECT (jsonb_populate_record(NULL::clip_candidates,
         to_jsonb(c) || jsonb_build_object(
           'id', ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid,
           'idempotency_key', 'csv-generated-' || i,
           'created_at', '2026-08-21T12:00:00.000001Z'::timestamptz +
             (CASE WHEN i <= 3 THEN 0 ELSE 1 END) * interval '1 microsecond'
         ))).*
       FROM clip_candidates c CROSS JOIN generate_series(1, 500) i
       WHERE c.id = $1`,
      [original.id],
    );
    const generated = Array.from(
      { length: 500 },
      (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    );
    const expected = generated
      .slice(3)
      .concat([...generated.slice(0, 3), original.id].sort());

    const csv = await catalog.exportClipCandidatesCsv(owner, project.id);
    const [header, ...rows] = csv.trimEnd().split("\r\n");
    expect(header).toContain('"project_id","project_name","clip_id"');
    expect(rows).toHaveLength(501);
    expect(rows.map((row) => row.split(",")[2])).toEqual(
      expected.map((id) => `"${id}"`),
    );
    expect(csv).not.toContain(unrelated.id);
    expect(rows.find((row) => row.includes(original.id))).toContain(
      '"Context","1",',
    );
    expect(csv.endsWith("\r\n")).toBe(true);

    const recent = await catalog.listClipCandidates(owner, project.id);
    expect(recent.map((clip) => clip.id)).toEqual(expected.slice(0, 500));
    await expect(
      catalog.exportClipCandidatesCsv(outsider, project.id),
    ).rejects.toMatchObject({ statusCode: 403 });
    const empty = await catalog.createProject(owner, { name: "Empty project" });
    expect(await catalog.exportClipCandidatesCsv(owner, empty.id)).toBe(
      header + "\r\n",
    );
  });
});

describe("clip comment authority and atomic first comment", () => {
  it.each([
    { body: "Music swells @12:34", mentionsAlice: false },
    { body: "Not sure, ask @alice...", mentionsAlice: true },
  ])(
    "preserves ordinary @ text in comments and first comments: $body",
    async ({ body, mentionsAlice }) => {
      const { catalog } = await authorityCatalog();
      const owner = authorityActor("ordinary-mention-owner");
      const alice = authorityActor("ordinary-mention-alice");
      await catalog.registerUser(owner, "Owner", "ordinary_owner");
      await catalog.registerUser(alice, "Alice", "alice");
      const project = await catalog.createProject(owner, {
        name: "Ordinary mention punctuation",
      });
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        alice.userId,
        "researcher",
      );
      const mentions = mentionsAlice
        ? [{ id: alice.userId, handle: "alice", displayName: "Alice" }]
        : [];
      const clip = await catalog.createClipCandidate(owner, project.id, {
        ...clipCandidateFixtureInput("ordinary-mention-clip"),
        firstComment: { body },
      });
      expect(clip.firstComment).toMatchObject({ body, mentions });
      const comment = await catalog.createClipComment(
        owner,
        project.id,
        clip.id,
        {
          idempotencyKey: "ordinary-mention-comment",
          body,
        },
      );
      expect(comment).toMatchObject({ body, mentions });
      await expect(
        catalog.readClipComment(owner, project.id, clip.id, comment.id),
      ).resolves.toEqual(comment);
      await expect(
        catalog.readClipComment(
          owner,
          project.id,
          clip.id,
          clip.firstComment!.id,
        ),
      ).resolves.toEqual(clip.firstComment);
    },
  );

  it.each(["jordan.okafor", "ab"])(
    "projects email-free Discord names (%s) while keeping invitation, roster and comment history IDs",
    async (username) => {
      const { catalog, database } = await authorityCatalog();
      const owner = authorityActor("discord-projection-owner");
      const outsider = authorityActor("discord-projection-outsider");
      const discord = {
        userId: randomUUID(),
        externalSubject: "discord:123456789",
      };
      await catalog.registerUser(owner, "Owner");
      await catalog.registerUser(outsider, "Outsider");
      const initialHandle =
        "user_" + discord.userId.replaceAll("-", "").slice(0, 20);
      await database.query(
        "INSERT INTO users(id,external_subject,display_name,handle,normalized_handle,profile_pending) VALUES($1,$2,'Invited',$3,$3,true)",
        [discord.userId, discord.externalSubject, initialHandle],
      );
      const before = "2026-12-26T12:00:00.000Z";
      await database.query(
        "INSERT INTO discord_account_identities(discord_id,user_id,username,observed_at) VALUES('123456789',$1,$2,$3)",
        [discord.userId, username, before],
      );
      const observe = (username: string, observedAt: string) =>
        catalog.resolveDiscordIdentity(
          { subject: "discord:123456789", username, observedAt },
          0,
        );
      await observe(username, before);
      const project = await catalog.createProject(owner, {
        name: "Discord projections",
      });
      const invitation = await catalog.createProjectInvitation(
        owner,
        project.id,
        {
          handle: username,
          role: "researcher",
          expiresInDays: 7,
          idempotencyKey: "discord-invite",
        },
      );
      expect(invitation.invitee).toEqual({
        id: discord.userId,
        handle: username,
      });
      expect(await catalog.listProjectInvitations(owner, project.id)).toEqual([
        invitation,
      ]);
      expect(
        await catalog.listProjectInvitations(owner, project.id, true),
      ).toEqual([invitation]);
      expect(
        await catalog.listProjectInvitations(owner, project.id, true, true),
      ).toEqual([
        {
          ...invitation,
          invitee: { ...invitation.invitee, displayName: username },
        },
      ]);
      await expect(
        catalog.listProjectInvitations(outsider, project.id, true, true),
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(
        (await catalog.listMyProjectInvitations(discord, true))[0],
      ).toMatchObject({ inviter: { id: owner.userId, displayName: "Owner" } });
      await catalog.decideProjectInvitation(discord, invitation.id, {
        decision: "accept",
        expectedVersion: 1,
        idempotencyKey: "discord-accept",
      });
      const clip = await catalog.createClipCandidate(
        owner,
        project.id,
        clipCandidateFixtureInput("discord-projection"),
      );
      const oldComment = await catalog.createClipComment(
        discord,
        project.id,
        clip.id,
        { idempotencyKey: "discord-before", body: "Before rename" },
      );
      const oldMention = await catalog.createClipComment(
        owner,
        project.id,
        clip.id,
        { idempotencyKey: "mention-before", body: `Ask @${username}.` },
      );
      const oldIdentity = {
        id: discord.userId,
        handle: username,
        displayName: username,
      };
      expect(oldComment.author).toEqual(oldIdentity);
      expect(oldMention.mentions).toEqual([oldIdentity]);
      await observe("new.name", "2026-12-26T12:01:00.000Z");
      const newIdentity = { ...oldIdentity, displayName: "new.name" };
      expect(
        (
          await catalog.listProjectInvitations(owner, project.id, true, true)
        )[0],
      ).toMatchObject({ id: invitation.id, invitee: newIdentity });
      const roster = await catalog.listProjectMembers(owner, project.id);
      expect(roster.find((row) => row.userId === discord.userId)).toMatchObject(
        {
          user: newIdentity,
          displayName: "new.name",
          verifiedEmail: null,
        },
      );
      const ownRow = (
        await catalog.listProjectMembers(discord, project.id)
      ).find((row) => row.userId === discord.userId);
      expect(ownRow).toMatchObject({ user: newIdentity });
      expect(ownRow).not.toHaveProperty("verifiedEmail");
      expect(
        await catalog.readClipComment(
          owner,
          project.id,
          clip.id,
          oldComment.id,
        ),
      ).toEqual(oldComment);
      expect(
        await catalog.readClipComment(
          owner,
          project.id,
          clip.id,
          oldMention.id,
        ),
      ).toEqual(oldMention);
      expect(
        (
          await catalog.createClipComment(discord, project.id, clip.id, {
            idempotencyKey: "discord-after",
            body: "After rename",
          })
        ).author,
      ).toEqual(newIdentity);
      expect(
        (
          await catalog.createClipComment(owner, project.id, clip.id, {
            idempotencyKey: "mention-after",
            body: `Ask @${username}.`,
          })
        ).mentions,
      ).toEqual([newIdentity]);
      expect(
        (await database.query("SELECT * FROM verified_member_emails")).rows,
      ).toEqual([]);
    },
  );

  it("preserves historical author and mention snapshots across a profile rename and handle reuse", async () => {
    const { catalog } = await authorityCatalog();
    const owner = authorityActor("rename-owner");
    const member = authorityActor("rename-member");
    const replacement = authorityActor("rename-replacement");
    await catalog.registerUser(owner, "Owner", "rename_owner");
    await catalog.registerUser(member, "Old Name", "old_handle");
    await catalog.registerUser(
      replacement,
      "Replacement",
      "replacement_handle",
    );
    const project = await catalog.createProject(owner, {
      name: "Profile snapshots",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      member.userId,
      "researcher",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      replacement.userId,
      "researcher",
    );
    const clip = await catalog.createClipCandidate(
      owner,
      project.id,
      clipCandidateFixtureInput("profile-snapshots"),
    );
    const beforeAuthor = await catalog.createClipComment(
      member,
      project.id,
      clip.id,
      {
        idempotencyKey: "before-author",
        body: "Original comment",
      },
    );
    const beforeMention = await catalog.createClipComment(
      owner,
      project.id,
      clip.id,
      {
        idempotencyKey: "before-mention",
        body: "Ask @old_handle.",
      },
    );
    const oldIdentity = {
      id: member.userId,
      handle: "old_handle",
      displayName: "Old Name",
    };
    expect(beforeAuthor.author).toEqual(oldIdentity);
    expect(beforeMention.mentions).toEqual([oldIdentity]);
    await catalog.updateSessionProfile(member, {
      displayName: "New Name",
      handle: "new_handle",
    });
    await expect(
      catalog.createClipComment(owner, project.id, clip.id, {
        idempotencyKey: "old-unclaimed",
        body: "Ask @old_handle.",
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    const afterMention = await catalog.createClipComment(
      owner,
      project.id,
      clip.id,
      {
        idempotencyKey: "new-mention",
        body: "Ask @new_handle.",
      },
    );
    const afterAuthor = await catalog.createClipComment(
      member,
      project.id,
      clip.id,
      {
        idempotencyKey: "new-author",
        body: "New comment",
      },
    );
    const newIdentity = {
      id: member.userId,
      handle: "new_handle",
      displayName: "New Name",
    };
    expect(afterMention.mentions).toEqual([newIdentity]);
    expect(afterAuthor.author).toEqual(newIdentity);
    await catalog.updateSessionProfile(replacement, { handle: "old_handle" });
    const reused = await catalog.createClipComment(owner, project.id, clip.id, {
      idempotencyKey: "reused-mention",
      body: "Ask @old_handle.",
    });
    expect(reused.mentions).toEqual([
      {
        id: replacement.userId,
        handle: "old_handle",
        displayName: "Replacement",
      },
    ]);
    await expect(
      catalog.readClipComment(owner, project.id, clip.id, beforeAuthor.id),
    ).resolves.toEqual(beforeAuthor);
    await expect(
      catalog.readClipComment(owner, project.id, clip.id, beforeMention.id),
    ).resolves.toEqual(beforeMention);
  });

  it("reads the current range revision with its evidence consistently after non-range edits", async () => {
    const { catalog, database } = await authorityCatalog();
    const owner = authorityActor("range-read-owner");
    await catalog.registerUser(owner, "Range Owner");
    const project = await catalog.createProject(owner, {
      name: "Range read fixture",
    });
    const clip = await catalog.createClipCandidate(
      owner,
      project.id,
      clipCandidateFixtureInput("range-read"),
    );
    expect(clip.rangeRevision).toBe(1);
    const edited = await catalog.updateClipCandidate(
      owner,
      project.id,
      clip.id,
      {
        expectedVersion: clip.version,
        notes: "New notes",
        tags: ["New topic"],
      },
    );
    expect(edited).toMatchObject({
      rangeRevision: 1,
      version: clip.version + 1,
      selection: clip.selection,
      languageEvidence: clip.languageEvidence,
    });
    expect(await catalog.getClipCandidate(owner, project.id, clip.id)).toEqual(
      edited,
    );
    expect(await catalog.listClipCandidates(owner, project.id)).toEqual([
      edited,
    ]);
    expect(
      (
        await catalog.listClipLibrary(owner, project.id, {
          limit: 10,
          completed: "any",
        })
      ).entries[0]?.clip,
    ).toEqual(edited);
    expect(
      (
        await database.query(
          "SELECT range_revision, range_revision_first_version FROM clip_candidates WHERE id = $1",
          [clip.id],
        )
      ).rows,
    ).toEqual([{ range_revision: 1, range_revision_first_version: 1 }]);
    expect(
      (
        await database.query(
          "SELECT clip_id FROM clip_range_revisions WHERE clip_id = $1",
          [clip.id],
        )
      ).rows,
    ).toEqual([]);
  });

  it("rechecks authoring snapshot authority at the transaction boundary for creation and replay", async () => {
    const { database, store, catalog } = await authorityCatalog();
    const owner = authorityActor("snapshot-owner");
    const reader = authorityActor("snapshot-reader");
    await catalog.registerUser(owner, "Snapshot Owner");
    await catalog.registerUser(reader, "Snapshot Reader");
    const project = await catalog.createProject(owner, {
      name: "Snapshot authority",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      reader.userId,
      "viewer",
    );
    const clip = await catalog.createClipCandidate(
      owner,
      project.id,
      clipCandidateFixtureInput("snapshot-authority"),
    );
    const input = {
      idempotencyKey: "snapshot-authority-replay",
      clips: [
        {
          clipId: clip.id,
          expectedClipVersion: clip.version,
          promotedComments: [],
        },
      ],
    };
    await catalog.createAuthoringBuildSnapshot(reader, project.id, input);
    const inner = asCloudDatabase(database);
    let beforeTransaction: (() => Promise<void>) | undefined;
    const wrapped: CloudDatabase = {
      ...inner,
      async transaction(action, options) {
        const pending = beforeTransaction;
        beforeTransaction = undefined;
        if (pending) await pending();
        return inner.transaction(action, options);
      },
    };
    const racing = new SharedProjectCatalog(wrapped, store);
    for (const request of [
      input,
      { ...input, idempotencyKey: "snapshot-authority-new" },
    ]) {
      beforeTransaction = async () => {
        const membership = await database.query<{ version: number }>(
          "SELECT version FROM project_members WHERE project_id = $1 AND user_id = $2",
          [project.id, reader.userId],
        );
        await catalog.removeMember(
          owner,
          project.id,
          reader.userId,
          membership.rows[0]!.version,
        );
      };
      await expect(
        racing.createAuthoringBuildSnapshot(reader, project.id, request),
      ).rejects.toMatchObject({ code: "project_access_denied" });
      expect(beforeTransaction).toBeUndefined();
      expect(
        (
          await database.query(
            "SELECT id FROM authoring_build_snapshots WHERE project_id = $1",
            [project.id],
          )
        ).rows,
      ).toHaveLength(1);
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        reader.userId,
        "viewer",
      );
    }
  });

  it("resolves member mentions, follows safely, searches comments and Topics, and freezes authoring snapshots", async () => {
    const { catalog } = await authorityCatalog();
    const owner = authorityActor("collaboration-owner");
    const alice = authorityActor("collaboration-alice");
    const bob = authorityActor("collaboration-bob");
    const outsider = authorityActor("collaboration-outsider");
    await Promise.all([
      catalog.registerUser(owner, "Collaboration Owner", "collab_owner"),
      catalog.registerUser(alice, "Alice", "collab_alice"),
      catalog.registerUser(bob, "Bob", "collab_bob"),
      catalog.registerUser(outsider, "Outsider", "collab_outsider"),
    ]);
    const project = await catalog.createProject(owner, {
      name: "Collaboration and Topics",
    });
    await Promise.all([
      inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        alice.userId,
        "researcher",
      ),
      inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        bob.userId,
        "researcher",
      ),
    ]);
    const clip = await catalog.createClipCandidate(owner, project.id, {
      ...clipCandidateFixtureInput("collaboration-topic-clip"),
      tags: ["Policy", "History"],
    });
    await catalog.createClipCandidate(owner, project.id, {
      ...clipCandidateFixtureInput("collaboration-other-clip"),
      tags: ["Policy"],
    });
    await catalog.createClipCandidate(owner, project.id, {
      ...clipCandidateFixtureInput("collaboration-untagged-clip"),
      tags: [],
    });

    expect(
      (
        await catalog.listClipLibrary(owner, project.id, {
          limit: 25,
          completed: "any",
        })
      ).entries,
    ).toHaveLength(3);

    await expect(
      catalog.createClipComment(alice, project.id, clip.id, {
        idempotencyKey: "reject-nonmember-mention",
        body: "Ask @collab_outsider to review.",
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });

    const promoted = await catalog.createClipComment(
      alice,
      project.id,
      clip.id,
      {
        idempotencyKey: "member-mention",
        body: "The policy transition matters, @collab_owner.",
        sourceTimeMs: 500,
      },
    );
    expect(promoted).toMatchObject({
      mentions: [{ id: owner.userId, handle: "collab_owner" }],
    });
    const ownerNotices = await catalog.listClipCommentNotices(owner);
    expect(ownerNotices).toMatchObject({
      unreadCount: 1,
      notices: [
        {
          commentId: promoted.id,
          reason: "mention",
          sourceTimeMs: 500,
        },
      ],
    });
    const mentionFeed = await catalog.listNotificationFeed(owner, {
      limit: 25,
    });
    expect(mentionFeed.events).toEqual([
      expect.objectContaining({
        id: ownerNotices.notices[0]!.id,
        kind: "mention",
        actorLabel: "Alice",
        navigation: {
          kind: "mention",
          projectId: project.id,
          clipId: clip.id,
          commentId: promoted.id,
          sourceTimeMs: 500,
        },
      }),
    ]);
    expect(JSON.stringify(mentionFeed)).not.toContain(
      "The policy transition matters",
    );
    await expect(
      catalog.readClipComment(owner, project.id, clip.id, promoted.id),
    ).resolves.toEqual(promoted);
    await expect(
      catalog.readClipComment(outsider, project.id, clip.id, promoted.id),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await catalog.markClipCommentNoticeSeen(
      owner,
      ownerNotices.notices[0]!.id,
      { expectedVersion: 1 },
    );
    expect((await catalog.listClipCommentNotices(owner)).unreadCount).toBe(0);

    await catalog.createClipComment(bob, project.id, clip.id, {
      idempotencyKey: "follower-fanout",
      body: "A second collaborator confirms the edit point.",
    });
    expect(
      (await catalog.listClipCommentNotices(alice)).notices[0],
    ).toMatchObject({ reason: "followed_comment" });
    expect(
      (await catalog.listNotificationFeed(alice, { limit: 25 })).events,
    ).toEqual([]);
    await catalog.updateClipFollow(owner, project.id, clip.id, {
      idempotencyKey: "owner-unfollow",
      following: false,
    });

    const commentSearch = await catalog.listClipLibrary(owner, project.id, {
      limit: 25,
      query: "policy transition",
      completed: "any",
    });
    expect(commentSearch.entries).toHaveLength(1);
    expect(commentSearch.entries[0]).toMatchObject({
      commentCount: 2,
      matchingComment: { commentId: promoted.id, sourceTimeMs: 500 },
    });
    expect(
      (
        await catalog.listClipLibrary(owner, project.id, {
          limit: 25,
          topics: ["policy", "history"],
          topicMatch: "all",
          completed: "any",
        })
      ).entries,
    ).toHaveLength(1);
    expect(
      (
        await catalog.listClipLibrary(owner, project.id, {
          limit: 25,
          topics: ["policy", "history"],
          topicMatch: "any",
          completed: "any",
        })
      ).entries,
    ).toHaveLength(2);

    const snapshot = await catalog.createAuthoringBuildSnapshot(
      owner,
      project.id,
      {
        idempotencyKey: "authoring-snapshot",
        clips: [
          {
            clipId: clip.id,
            expectedClipVersion: clip.version,
            promotedComments: [
              { commentId: promoted.id, expectedVersion: promoted.version },
            ],
          },
        ],
      },
    );
    expect(snapshot.clips[0]).toMatchObject({
      clipId: clip.id,
      clipVersion: clip.version,
      topics: ["History", "Policy"],
      promotedComments: [
        {
          commentId: promoted.id,
          version: 1,
          text: "The policy transition matters, @collab_owner.",
        },
      ],
    });
    await catalog.updateClipComment(alice, project.id, clip.id, promoted.id, {
      idempotencyKey: "later-comment-edit",
      expectedVersion: 1,
      body: "Later mutable wording, @collab_owner.",
    });
    await catalog.updateClipCandidate(owner, project.id, clip.id, {
      expectedVersion: clip.version,
      notes: clip.notes,
      tags: ["Changed later"],
    });
    expect(
      await catalog.createAuthoringBuildSnapshot(owner, project.id, {
        idempotencyKey: "authoring-snapshot",
        clips: [
          {
            clipId: clip.id,
            expectedClipVersion: clip.version,
            promotedComments: [
              { commentId: promoted.id, expectedVersion: promoted.version },
            ],
          },
        ],
      }),
    ).toEqual(snapshot);
    expect(await catalog.exportClipCommentsCsv(owner, project.id)).toContain(
      promoted.id,
    );
  });

  it("keeps flat comments ordered, independently versioned, attributable, idempotent, and safely moderated", async () => {
    const clock = { now: new Date("2026-08-24T12:00:00.000Z") };
    const { database, catalog } = await authorityCatalog(() => clock.now);
    const owner = authorityActor("comment-owner");
    const administrator = authorityActor("comment-administrator");
    const alice = authorityActor("comment-alice");
    const bob = authorityActor("comment-bob");
    const viewer = authorityActor("comment-viewer");
    await Promise.all([
      catalog.registerUser(owner, "Comment Owner", "comment_owner"),
      catalog.registerUser(
        administrator,
        "Comment Administrator",
        "comment_admin",
      ),
      catalog.registerUser(alice, "Alice Original", "alice_original"),
      catalog.registerUser(bob, "Bob Researcher", "bob_researcher"),
      catalog.registerUser(viewer, "Read Only Viewer", "comment_viewer"),
    ]);
    const project = await catalog.createProject(owner, {
      name: "Comment authority fixture",
    });
    await Promise.all([
      inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        administrator.userId,
        "administrator",
      ),
      inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        alice.userId,
        "researcher",
      ),
      inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        bob.userId,
        "researcher",
      ),
      inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        viewer.userId,
        "viewer",
      ),
    ]);
    const clip = await catalog.createClipCandidate(
      owner,
      project.id,
      clipCandidateFixtureInput("comment-authority"),
    );
    const originalClip = await catalog.getClipCandidate(
      owner,
      project.id,
      clip.id,
    );

    clock.now = new Date("2026-08-24T12:01:00.000Z");
    const aliceCreate = {
      idempotencyKey: "alice-create-1",
      body: "Alice contributes distinct context.",
      sourceTimeMs: 500,
    };
    const aliceComment = await catalog.createClipComment(
      alice,
      project.id,
      clip.id,
      aliceCreate,
    );
    await expect(
      catalog.createClipComment(alice, project.id, clip.id, aliceCreate),
    ).resolves.toEqual(aliceComment);
    await expect(
      catalog.createClipComment(alice, project.id, clip.id, {
        ...aliceCreate,
        body: "Divergent key reuse",
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(
      catalog.createClipComment(alice, project.id, clip.id, {
        idempotencyKey: "alice-anchor-outside",
        body: "Outside",
        sourceTimeMs: 3_501,
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      catalog.createClipComment(viewer, project.id, clip.id, {
        idempotencyKey: "viewer-create",
        body: "Viewer cannot write",
      }),
    ).rejects.toMatchObject({ code: "project_access_denied" });

    clock.now = new Date("2026-08-24T12:02:00.000Z");
    const bobComment = await catalog.createClipComment(
      bob,
      project.id,
      clip.id,
      {
        idempotencyKey: "bob-create-1",
        body: "Bob adds a later contribution.",
        sourceTimeMs: 3_500,
      },
    );
    const firstPage = await catalog.listClipComments(
      owner,
      project.id,
      clip.id,
      { limit: 1 },
    );
    expect(firstPage.comments).toEqual([aliceComment]);
    expect(firstPage.nextCursor).toBeTruthy();
    const secondPage = await catalog.listClipComments(
      owner,
      project.id,
      clip.id,
      { limit: 1, cursor: firstPage.nextCursor },
    );
    expect(secondPage.comments).toEqual([bobComment]);
    const otherClip = await catalog.createClipCandidate(
      owner,
      project.id,
      clipCandidateFixtureInput("comment-cursor-target"),
    );
    await expect(
      catalog.listClipComments(owner, project.id, otherClip.id, {
        limit: 1,
        cursor: firstPage.nextCursor,
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });

    clock.now = new Date("2026-08-24T12:03:00.000Z");
    const aliceUpdate = {
      idempotencyKey: "alice-update-1",
      expectedVersion: 1,
      body: "Alice revises her context.",
      sourceTimeMs: null,
    };
    const updatedAlice = await catalog.updateClipComment(
      alice,
      project.id,
      clip.id,
      aliceComment.id,
      aliceUpdate,
    );
    expect(updatedAlice).toMatchObject({
      status: "active",
      body: aliceUpdate.body,
      version: 2,
    });
    expect(updatedAlice).not.toHaveProperty("sourceTimeMs");
    await expect(
      catalog.updateClipComment(
        alice,
        project.id,
        clip.id,
        aliceComment.id,
        aliceUpdate,
      ),
    ).resolves.toEqual(updatedAlice);
    await expect(
      catalog.updateClipComment(alice, project.id, clip.id, aliceComment.id, {
        ...aliceUpdate,
        body: "Divergent update",
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(
      catalog.updateClipComment(alice, project.id, clip.id, aliceComment.id, {
        idempotencyKey: "alice-stale-update",
        expectedVersion: 1,
        body: "Stale update",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      catalog.updateClipComment(bob, project.id, clip.id, aliceComment.id, {
        idempotencyKey: "bob-edits-alice",
        expectedVersion: 2,
        body: "Not Bob's comment",
      }),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await expect(
      catalog.deleteOwnClipComment(bob, project.id, clip.id, aliceComment.id, {
        idempotencyKey: "bob-deletes-alice",
        expectedVersion: 2,
      }),
    ).rejects.toMatchObject({ code: "project_access_denied" });

    clock.now = new Date("2026-08-24T12:04:00.000Z");
    const moderatedBob = await catalog.moderateClipComment(
      owner,
      project.id,
      clip.id,
      bobComment.id,
      { idempotencyKey: "owner-moderates-bob", expectedVersion: 1 },
    );
    expect(moderatedBob).toMatchObject({
      status: "deleted",
      deletionKind: "moderation",
      version: 2,
      deletedBy: { id: owner.userId },
    });
    expect(moderatedBob).not.toHaveProperty("body");
    await expect(
      catalog.moderateClipComment(bob, project.id, clip.id, aliceComment.id, {
        idempotencyKey: "researcher-moderates",
        expectedVersion: 2,
      }),
    ).rejects.toMatchObject({ code: "project_access_denied" });

    const administratorTarget = await catalog.createClipComment(
      alice,
      project.id,
      clip.id,
      {
        idempotencyKey: "admin-target",
        body: "Administrator moderation target",
      },
    );
    await expect(
      catalog.moderateClipComment(
        administrator,
        project.id,
        clip.id,
        administratorTarget.id,
        { idempotencyKey: "admin-moderates", expectedVersion: 1 },
      ),
    ).resolves.toMatchObject({
      status: "deleted",
      deletionKind: "moderation",
      deletedBy: { id: administrator.userId },
    });

    clock.now = new Date("2026-08-24T12:05:00.000Z");
    const aliceDelete = {
      idempotencyKey: "alice-delete-1",
      expectedVersion: 2,
    };
    const deletedAlice = await catalog.deleteOwnClipComment(
      alice,
      project.id,
      clip.id,
      aliceComment.id,
      aliceDelete,
    );
    expect(deletedAlice).toMatchObject({
      status: "deleted",
      deletionKind: "author",
      version: 3,
    });
    expect(deletedAlice).not.toHaveProperty("body");
    await expect(
      catalog.deleteOwnClipComment(
        alice,
        project.id,
        clip.id,
        aliceComment.id,
        aliceDelete,
      ),
    ).resolves.toEqual(deletedAlice);

    await catalog.registerUser(alice, "Alice Renamed", "alice_renamed");
    await database.query(
      `DELETE FROM project_members WHERE project_id = $1 AND user_id = $2`,
      [project.id, alice.userId],
    );
    const safelyAttributed = await catalog.listClipComments(
      owner,
      project.id,
      clip.id,
      { limit: 50 },
    );
    expect(
      safelyAttributed.comments.find(
        (comment) => comment.id === aliceComment.id,
      ),
    ).toMatchObject({
      author: {
        id: alice.userId,
        handle: "alice_original",
        displayName: "Alice Original",
      },
    });

    expect(await catalog.getClipCandidate(owner, project.id, clip.id)).toEqual(
      originalClip,
    );
    const events = await database.query<{ payload: unknown }>(
      `SELECT payload FROM sync_events
       WHERE project_id = $1 AND event_type LIKE 'clip_comment.%'`,
      [project.id],
    );
    expect(events.rows.length).toBeGreaterThanOrEqual(7);
    expect(JSON.stringify(events.rows)).not.toContain(
      "Alice contributes distinct context.",
    );
    expect(JSON.stringify(events.rows)).not.toContain(
      "Bob adds a later contribution.",
    );
  });

  it("commits and replays an optional first comment with its clip atomically", async () => {
    const { database, catalog } = await authorityCatalog();
    const owner = authorityActor("atomic-first-comment-owner");
    await catalog.registerUser(
      owner,
      "Atomic Comment Owner",
      "atomic_comment_owner",
    );
    const project = await catalog.createProject(owner, {
      name: "Atomic first comment fixture",
    });
    const command = clipCandidateFixtureInput("atomic-first-comment", {
      body: "This comment must commit with the clip.",
      sourceTimeMs: 500,
    });
    const created = await catalog.createClipCandidate(
      owner,
      project.id,
      command,
    );
    expect(created.firstComment).toMatchObject({
      projectId: project.id,
      clipId: created.id,
      status: "active",
      body: command.firstComment!.body,
      sourceTimeMs: 500,
      version: 1,
    });
    await expect(
      catalog.createClipCandidate(owner, project.id, command),
    ).resolves.toEqual(created);
    await expect(
      catalog.createClipCandidate(owner, project.id, {
        ...command,
        firstComment: {
          ...command.firstComment,
          body: "Divergent first comment",
        },
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });

    const invalid = clipCandidateFixtureInput("atomic-invalid-anchor", {
      body: "This invalid anchor must roll everything back.",
      sourceTimeMs: 3_501,
    });
    await expect(
      catalog.createClipCandidate(owner, project.id, invalid),
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM clip_candidates
           WHERE project_id = $1 AND idempotency_key = $2`,
          [project.id, invalid.idempotencyKey],
        )
      ).rows[0]?.count,
    ).toBe("0");

    const concurrent = clipCandidateFixtureInput("atomic-concurrent", {
      body: "Only one concurrent first comment",
      sourceTimeMs: 3_500,
    });
    const [first, second] = await Promise.all([
      catalog.createClipCandidate(owner, project.id, concurrent),
      catalog.createClipCandidate(owner, project.id, concurrent),
    ]);
    expect(second).toEqual(first);
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM clip_comments
           WHERE project_id = $1 AND clip_id = $2 AND initial_comment`,
          [project.id, first.id],
        )
      ).rows[0]?.count,
    ).toBe("1");
  });
});

describe("player-range clip authority and export eligibility", () => {
  it("persists attested no-speech without transcript sentinels and replays exact commands", async () => {
    const clock = { now: new Date("2026-08-24T12:00:00.000Z") };
    const { database, catalog } = await authorityCatalog(() => clock.now);
    const owner = authorityActor("player-range-owner");
    await catalog.registerUser(
      owner,
      "Player Range Owner",
      "player_range_owner",
    );
    const project = await catalog.createProject(owner, {
      name: "Player range fixture",
    });
    await confirmRightsBasis(catalog, owner, project.id);
    const noSpeechAttestation = {
      schemaVersion: 1 as const,
      actor: {
        id: owner.userId,
        handle: "player_range_owner",
        displayName: "Player Range Owner",
      },
      attestedAt: clock.now.toISOString(),
    };
    const command = {
      idempotencyKey: "player-no-speech-log",
      video: {
        youtubeVideoId: "PlayerRangeNoSpeech1",
        canonicalUrl: "https://www.youtube.com/watch?v=PlayerRangeNoSpeech1",
        title: "Player no-speech fixture",
        sourceLanguage: "en",
      },
      selection: {
        selectionType: "player_time_range" as const,
        sourceStartMs: 10_000,
        sourceEndMs: 12_000,
        exportStartMs: 9_500,
        exportEndMs: 12_500,
        origin: "manual_player" as const,
        speechStatus: "no_speech" as const,
        noSpeechAttestation,
      },
      notes: "",
      tags: ["Visual context"],
      firstComment: { body: "A silent source range for the opening montage." },
    };
    const created = await catalog.createClipCandidate(
      owner,
      project.id,
      command,
    );
    expect(created).toMatchObject({
      selection: command.selection,
      notes: "",
      tags: ["Visual context"],
      firstComment: { body: command.firstComment.body },
    });
    expect(created).not.toHaveProperty("englishText");
    expect(created).not.toHaveProperty("originalText");
    expect(created.languageEvidence).toEqual({
      schemaVersion: 3,
      state: "unavailable",
      reason: "no_speech",
    });
    await expect(
      catalog.createClipCandidate(owner, project.id, command),
    ).resolves.toEqual(created);
    await expect(
      catalog.createClipCandidate(owner, project.id, {
        ...command,
        firstComment: { body: "Divergent replay" },
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(
      catalog.createClipCandidate(owner, project.id, {
        ...command,
        idempotencyKey: "player-no-context",
        notes: "",
        firstComment: undefined,
      }),
    ).rejects.toThrow(
      "No-speech and transcript-unavailable clips require a description or first comment.",
    );
    await expect(
      catalog.createClipCandidate(owner, project.id, {
        ...command,
        idempotencyKey: "player-wrong-attestor",
        selection: {
          ...command.selection,
          noSpeechAttestation: {
            ...noSpeechAttestation,
            actor: {
              ...noSpeechAttestation.actor,
              handle: "different_actor",
            },
          },
        },
      }),
    ).rejects.toMatchObject({ code: "invalid_language_evidence" });

    const concurrentCommand = {
      ...command,
      idempotencyKey: "player-no-speech-concurrent",
      firstComment: {
        body: "One atomic no-speech first comment.",
        sourceTimeMs: 11_000,
      },
    };
    const [concurrentFirst, concurrentSecond] = await Promise.all([
      catalog.createClipCandidate(owner, project.id, concurrentCommand),
      catalog.createClipCandidate(owner, project.id, concurrentCommand),
    ]);
    expect(concurrentSecond).toEqual(concurrentFirst);
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM clip_comments
           WHERE project_id = $1 AND clip_id = $2 AND initial_comment`,
          [project.id, concurrentFirst.id],
        )
      ).rows[0]!.count,
    ).toBe("1");
    const invalidAnchorCommand = {
      ...command,
      idempotencyKey: "player-no-speech-invalid-anchor",
      firstComment: {
        body: "This clip and comment must roll back together.",
        sourceTimeMs: 12_501,
      },
    };
    await expect(
      catalog.createClipCandidate(owner, project.id, invalidAnchorCommand),
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM clip_candidates
           WHERE project_id = $1 AND idempotency_key = $2`,
          [project.id, invalidAnchorCommand.idempotencyKey],
        )
      ).rows[0]!.count,
    ).toBe("0");

    const row = (
      await database.query<{
        selection_kind: string;
        speech_status: string;
        transcript_track_id: string | null;
        transcript_version: number | null;
        selection_text: string | null;
        english_text: string | null;
        no_speech_attested_by: string | null;
        no_speech_attested_handle: string | null;
        no_speech_attested_display_name: string | null;
        no_speech_attested_at: Date | string | null;
        no_speech_attestation_version: number | null;
      }>(
        `SELECT selection_kind, speech_status, transcript_track_id,
                transcript_version, selection_text, english_text,
                no_speech_attested_by, no_speech_attested_handle,
                no_speech_attested_display_name, no_speech_attested_at,
                no_speech_attestation_version
         FROM clip_candidates WHERE id = $1`,
        [created.id],
      )
    ).rows[0]!;
    expect(row).toMatchObject({
      selection_kind: "player_time_range",
      speech_status: "no_speech",
      transcript_track_id: null,
      transcript_version: null,
      selection_text: null,
      english_text: null,
      no_speech_attested_by: noSpeechAttestation.actor.id,
      no_speech_attested_handle: noSpeechAttestation.actor.handle,
      no_speech_attested_display_name: noSpeechAttestation.actor.displayName,
      no_speech_attestation_version: noSpeechAttestation.schemaVersion,
    });
    expect(new Date(row.no_speech_attested_at!).toISOString()).toBe(
      noSpeechAttestation.attestedAt,
    );
    expect(
      await catalog.getClipCandidate(owner, project.id, created.id),
    ).toMatchObject({ selection: command.selection });
    const listed = await catalog.listClipCandidates(owner, project.id);
    expect(listed).toHaveLength(2);
    expect(listed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: created.id,
          selection: command.selection,
        }),
      ]),
    );
    const csv = await catalog.exportClipCandidatesCsv(owner, project.id);
    expect(csv).toContain(
      '"player_time_range","no_speech","10000","12000","","","","","9500","12500"',
    );
    expect(csv).not.toContain(noSpeechAttestation.actor.id);

    const settingsSelection = {
      base: "application_default" as const,
      overrides: {},
    };
    const preview = await catalog.previewProjectExportSettings(
      owner,
      project.id,
      {
        sourceLanguageClass: "confirmed_english",
        selection: settingsSelection,
      },
    );
    const exportCommand = {
      idempotencyKey: "player-no-speech-export",
      requestOrigin: "selection_action" as const,
      sourceLanguageClass: "confirmed_english" as const,
      noSpeechAttestation,
      settingsSelection,
      expectedResolutionFingerprint: preview.snapshot.resolutionFingerprint!,
      sourceRights: sourceRightsForVideo(command.video.youtubeVideoId),
    };
    const requested = await catalog.createClipExport(
      owner,
      project.id,
      created.id,
      exportCommand,
    );
    expect(requested).toMatchObject({
      selection: command.selection,
      noSpeechAttestation,
      state: "queued",
    });
    expect(requested).not.toHaveProperty("subtitleTracks");
    await expect(
      catalog.createClipExport(owner, project.id, created.id, exportCommand),
    ).resolves.toEqual(requested);
    await expect(
      catalog.createClipExport(owner, project.id, created.id, {
        ...exportCommand,
        noSpeechAttestation: {
          ...noSpeechAttestation,
          attestedAt: "2026-08-24T12:00:01.000Z",
        },
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "idempotency_conflict",
    });
    // A new command still validates against the logged speech evidence.
    await expect(
      catalog.createClipExport(owner, project.id, created.id, {
        ...exportCommand,
        idempotencyKey: "player-no-speech-export-invalid-new",
        noSpeechAttestation: {
          ...noSpeechAttestation,
          attestedAt: "2026-08-24T12:00:01.000Z",
        },
      }),
    ).rejects.toMatchObject({
      statusCode: 422,
      code: "invalid_language_evidence",
    });
    await expect(
      catalog.createClipExport(owner, project.id, created.id, exportCommand),
    ).resolves.toEqual(requested);
    expect(
      (
        await database.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM export_requests WHERE clip_id = $1",
          [created.id],
        )
      ).rows[0]!.count,
    ).toBe("1");

    const advertisement = currentExportWorkerAdvertisement({
      ffmpegVersion: "8.1.2",
      encoders: ["libx264", "mov_text"],
      muxers: ["mp4"],
      filters: ["scale", "fps"],
    });
    const worker = { workerId: randomUUID(), epoch: 1, ...advertisement };
    await catalog.registerExportWorker(owner, worker);
    const reserved = (
      await catalog.claimLoggedExportDelivery(owner, {
        workerId: worker.workerId,
        workerEpoch: worker.epoch,
      })
    ).delivery!;
    const accepted = await catalog.acceptLoggedExportDelivery(owner, {
      workerId: worker.workerId,
      workerEpoch: worker.epoch,
      deliveryId: reserved.deliveryId,
      generation: reserved.generation,
      reservationToken: reserved.reservationToken,
    });
    expect(accepted.request).toMatchObject({
      selection: command.selection,
      noSpeechAttestation,
    });
    const successResult = loggedNoSpeechExportSuccessFixture(
      accepted.request,
      clock.now.toISOString(),
    );
    expect(successResult.subtitleSidecars).toEqual([
      expect.objectContaining({
        role: "english",
        emptyReason: "attested_no_speech",
        noSpeechAttestation,
        cueCount: 0,
        byteSize: 1,
        contentSha256: digest(new TextEncoder().encode("\n")),
        startMs: 0,
        endMs: 0,
      }),
    ]);
    const reconcileCommand = {
      workerId: accepted.workerId,
      workerEpoch: accepted.workerEpoch,
      deliveryId: accepted.deliveryId,
      generation: accepted.generation,
      reservationToken: accepted.reservationToken,
      result: successResult,
    };
    const completed = await catalog.reconcileLoggedExportSuccess(
      owner,
      reconcileCommand,
    );
    await expect(
      catalog.reconcileLoggedExportSuccess(owner, reconcileCommand),
    ).resolves.toEqual(completed);
    // Who confirmed the source for this exported range (#1189), once.
    const { rows: confirmations } = await database.query(
      `SELECT made.clip_id, made.range_revision, made.made_by,
              made.confirmed_by, made.confirmed_at = er.created_at AS then,
              made.rights_basis_version = er.rights_basis_version AS basis
       FROM clip_footage_confirmations made
       JOIN export_requests er ON er.clip_id = made.clip_id`,
    );
    expect(confirmations).toEqual([
      {
        clip_id: created.id,
        range_revision: 1,
        made_by: "library_export",
        confirmed_by: owner.userId,
        then: true,
        basis: true,
      },
    ]);
    const exportNotifications = await catalog.listNotificationFeed(owner, {
      limit: 25,
    });
    expect(
      exportNotifications.events.filter(
        (event) => event.kind === "logged_export_terminal",
      ),
    ).toEqual([
      expect.objectContaining({
        kind: "logged_export_terminal",
        status: "completed",
        navigation: {
          kind: "logged_export",
          projectId: project.id,
          clipId: created.id,
          requestId: requested.id,
        },
      }),
    ]);
    expect(JSON.stringify(exportNotifications)).not.toContain("lastError");
    await expect(
      catalog.getLoggedExportRequest(owner, project.id, requested.id),
    ).resolves.toMatchObject({
      state: "complete",
      selection: command.selection,
      noSpeechAttestation,
      subtitleSidecars: successResult.subtitleSidecars,
      finalArtifacts: successResult.artifacts,
    });
    await expect(
      catalog.listArtifactVersionHistory(owner, project.id, created.id, {
        limit: 10,
      }),
    ).resolves.toMatchObject({
      versions: [
        {
          artifactVersionId: completed.id,
          selection: command.selection,
          noSpeechAttestation,
          subtitleSidecars: successResult.subtitleSidecars,
          artifacts: successResult.artifacts,
        },
      ],
    });
    const divergentAttestation = {
      ...noSpeechAttestation,
      attestedAt: "2026-08-24T12:00:01.000Z",
    };
    await expect(
      catalog.reconcileLoggedExportSuccess(owner, {
        ...reconcileCommand,
        result: {
          ...successResult,
          noSpeechAttestation: divergentAttestation,
          subtitleSidecars: successResult.subtitleSidecars!.map((sidecar) => ({
            ...sidecar,
            noSpeechAttestation: divergentAttestation,
          })),
        },
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("keeps attached speech player-originated while persisting exact transcript evidence", async () => {
    const { database, catalog } = await authorityCatalog();
    const owner = authorityActor("player-attached-owner");
    await catalog.registerUser(
      owner,
      "Player Attached Owner",
      "player_attached_owner",
    );
    const project = await catalog.createProject(owner, {
      name: "Player attached fixture",
    });
    await confirmRightsBasis(catalog, owner, project.id);
    const transcript = clipCandidateFixtureInput("player-attached-speech");
    const transcriptAttachment = {
      ...transcript.selection,
      selectionType: "transcript_range" as const,
    };
    const command = {
      ...transcript,
      selection: {
        selectionType: "player_time_range" as const,
        sourceStartMs: transcript.selection.transcriptStartMs,
        sourceEndMs: transcript.selection.transcriptEndMs,
        exportStartMs: transcript.selection.exportStartMs,
        exportEndMs: transcript.selection.exportEndMs,
        origin: "manual_player" as const,
        speechStatus: "speech" as const,
        transcriptAttachment,
      },
    };
    const created = await catalog.createClipCandidate(
      owner,
      project.id,
      command,
    );
    expect(created).toMatchObject({
      selection: command.selection,
      languageEvidence: command.languageEvidence,
      englishText: command.languageEvidence.english.text,
    });
    expect(
      (
        await database.query<{
          selection_kind: string;
          speech_status: string;
          transcript_track_id: string | null;
          transcript_version: number | null;
          selection_snapshot: unknown;
        }>(
          `SELECT selection_kind, speech_status, transcript_track_id,
                  transcript_version, selection_snapshot
           FROM clip_candidates WHERE id = $1`,
          [created.id],
        )
      ).rows[0],
    ).toEqual({
      selection_kind: "player_time_range",
      speech_status: "speech",
      transcript_track_id: null,
      transcript_version: null,
      selection_snapshot: command.selection,
    });
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM clip_language_evidence
           WHERE clip_id = $1`,
          [created.id],
        )
      ).rows[0]!.count,
    ).toBe("2");

    const settingsSelection = {
      base: "application_default" as const,
      overrides: {},
    };
    const preview = await catalog.previewProjectExportSettings(
      owner,
      project.id,
      {
        sourceLanguageClass: "confirmed_english",
        selection: settingsSelection,
      },
    );
    await expect(
      catalog.createClipExport(owner, project.id, created.id, {
        idempotencyKey: "player-attached-export",
        sourceLanguageClass: "confirmed_english",
        settingsSelection,
        expectedResolutionFingerprint: preview.snapshot.resolutionFingerprint!,
        sourceRights: sourceRightsForVideo(command.video.youtubeVideoId),
      }),
    ).resolves.toMatchObject({ selection: command.selection, state: "queued" });
  });

  it("logs unattached speech and transcript-unavailable ranges but blocks their exports", async () => {
    const { catalog } = await authorityCatalog();
    const owner = authorityActor("player-unattached-owner");
    await catalog.registerUser(
      owner,
      "Player Unattached Owner",
      "player_unattached_owner",
    );
    const project = await catalog.createProject(owner, {
      name: "Player unattached fixture",
    });
    await confirmRightsBasis(catalog, owner, project.id);
    const video = {
      youtubeVideoId: "PlayerRangeUnattached1",
      canonicalUrl: "https://www.youtube.com/watch?v=PlayerRangeUnattached1",
      title: "Player unattached fixture",
      sourceLanguage: "en",
    };
    const playerBase = {
      selectionType: "player_time_range" as const,
      sourceStartMs: 1_000,
      sourceEndMs: 2_000,
      exportStartMs: 1_000,
      exportEndMs: 2_000,
      origin: "manual_player" as const,
    };
    const speech = await catalog.createClipCandidate(owner, project.id, {
      idempotencyKey: "unattached-speech-log",
      video,
      selection: { ...playerBase, speechStatus: "speech" as const },
      notes: "Speech heard while the verified transcript has no overlap.",
      tags: [],
    });
    const unavailable = await catalog.createClipCandidate(owner, project.id, {
      idempotencyKey: "transcript-unavailable-log",
      video,
      selection: {
        ...playerBase,
        sourceStartMs: 3_000,
        sourceEndMs: 4_000,
        exportStartMs: 3_000,
        exportEndMs: 4_000,
        speechStatus: "transcript_unavailable" as const,
      },
      notes: "Transcript unavailable for this exact range.",
      tags: [],
    });
    const settingsSelection = {
      base: "application_default" as const,
      overrides: {},
    };
    const preview = await catalog.previewProjectExportSettings(
      owner,
      project.id,
      {
        sourceLanguageClass: "confirmed_english",
        selection: settingsSelection,
      },
    );
    const exportInput = {
      idempotencyKey: "blocked-player-export",
      sourceLanguageClass: "confirmed_english" as const,
      settingsSelection,
      expectedResolutionFingerprint: preview.snapshot.resolutionFingerprint!,
      sourceRights: sourceRightsForVideo(video.youtubeVideoId),
    };
    await expect(
      catalog.createClipExport(owner, project.id, speech.id, exportInput),
    ).rejects.toMatchObject({ code: "invalid_language_evidence" });
    await expect(
      catalog.createClipExport(owner, project.id, unavailable.id, {
        ...exportInput,
        idempotencyKey: "blocked-unavailable-export",
      }),
    ).rejects.toMatchObject({ code: "invalid_language_evidence" });
  });
});

describe("project-video review coordination", () => {
  it("creates the initial review cycle when clip logging first introduces a video", async () => {
    const { catalog } = await authorityCatalog();
    const owner = authorityActor("review-clip-first-owner");
    await catalog.registerUser(
      owner,
      "Review Clip First Owner",
      "review_clip_first",
    );
    const project = await catalog.createProject(owner, {
      name: "Clip-first review coordination",
    });
    await createBatchClips(catalog, owner, project.id, 1);
    const listed = await catalog.listProjectVideoWorklist(owner, project.id, {
      limit: 25,
    });
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]!.review).toMatchObject({
      cycleNumber: 1,
      status: "open",
      version: 1,
      openedBy: { userId: owner.userId },
    });
  });

  it.each(["researcher", "editor"] as const)(
    "renews, explicitly takes over, expires, releases, and replays soft claims (%s)",
    async (memberRole) => {
      const database = await createCatalogTestDatabase();
      const clock = { now: new Date("2026-08-24T12:00:00.000Z") };
      const catalog = new SharedProjectCatalog(
        database,
        new MemoryTranscriptObjectStore(),
        () => clock.now,
      );
      const owner = authorityActor("claim-owner");
      const researcher = authorityActor("claim-researcher");
      const viewer = authorityActor("claim-viewer");
      const outsider = authorityActor("claim-outsider");
      await Promise.all([
        catalog.registerUser(owner, "Claim Owner", "claim_owner"),
        catalog.registerUser(
          researcher,
          "Claim Researcher",
          "claim_researcher",
        ),
        catalog.registerUser(viewer, "Claim Viewer", "claim_viewer"),
        catalog.registerUser(outsider, "Claim Outsider", "claim_outsider"),
      ]);
      const project = await catalog.createProject(owner, {
        name: "Claim coordination",
      });
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        researcher.userId,
        memberRole,
      );
      await database.query(
        `INSERT INTO project_members
         (project_id, user_id, role, created_at, updated_at)
       VALUES ($1, $2, 'viewer', now(), now())`,
        [project.id, viewer.userId],
      );
      const video = await catalog.addVideo(owner, project.id, {
        youtubeVideoId: "ClaimCoordination1",
        canonicalUrl: "https://www.youtube.com/watch?v=ClaimCoordination1",
        title: "Claim coordination fixture",
      });
      const firstCommand = {
        action: "claim" as const,
        idempotencyKey: "researcher-claim-1",
        expectedClaimVersion: 0,
        leaseSeconds: 300,
        takeoverConfirmed: false,
      };
      const first = await catalog.updateProjectVideoClaim(
        researcher,
        project.id,
        video.id,
        firstCommand,
      );
      expect(first.claim).toMatchObject({
        claimant: { userId: researcher.userId, handle: "claim_researcher" },
        generation: 1,
        version: 1,
        expiresAt: "2026-08-24T12:05:00.000Z",
      });
      await expect(
        catalog.updateProjectVideoClaim(
          researcher,
          project.id,
          video.id,
          firstCommand,
        ),
      ).resolves.toEqual(first);
      await expect(
        catalog.updateProjectVideoClaim(researcher, project.id, video.id, {
          ...firstCommand,
          leaseSeconds: 301,
        }),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "idempotency_conflict",
      });
      await expect(
        catalog.updateProjectVideoClaim(owner, project.id, video.id, {
          action: "claim",
          idempotencyKey: "owner-unconfirmed-takeover",
          expectedClaimVersion: 1,
          leaseSeconds: 300,
          takeoverConfirmed: false,
        }),
      ).rejects.toMatchObject({ statusCode: 409 });

      clock.now = new Date("2026-08-24T12:01:00.000Z");
      const renewed = await catalog.updateProjectVideoClaim(
        researcher,
        project.id,
        video.id,
        {
          action: "renew",
          idempotencyKey: "researcher-renew-1",
          expectedClaimVersion: 1,
          leaseSeconds: 600,
        },
      );
      expect(renewed.claim).toMatchObject({
        generation: 1,
        version: 2,
        expiresAt: "2026-08-24T12:11:00.000Z",
      });
      const takeover = await catalog.updateProjectVideoClaim(
        owner,
        project.id,
        video.id,
        {
          action: "claim",
          idempotencyKey: "owner-confirmed-takeover",
          expectedClaimVersion: 2,
          leaseSeconds: 120,
          takeoverConfirmed: true,
        },
      );
      expect(takeover.claim).toMatchObject({
        claimant: { userId: owner.userId },
        generation: 2,
        version: 3,
      });
      await expect(
        catalog.updateProjectVideoClaim(researcher, project.id, video.id, {
          action: "release",
          idempotencyKey: "researcher-cannot-release-owner",
          expectedClaimVersion: 3,
        }),
      ).rejects.toMatchObject({ statusCode: 409 });

      clock.now = new Date("2026-08-24T12:04:00.000Z");
      expect(
        (
          await catalog.listProjectVideoWorklist(owner, project.id, {
            limit: 25,
          })
        ).items[0]!.claim,
      ).toMatchObject({
        claimant: { userId: owner.userId },
        version: 3,
        active: false,
      });
      await expect(
        catalog.updateProjectVideoClaim(researcher, project.id, video.id, {
          action: "claim",
          idempotencyKey: "expired-unconfirmed-takeover",
          expectedClaimVersion: 0,
          leaseSeconds: 300,
          takeoverConfirmed: false,
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
      const expiredTakeover = await catalog.updateProjectVideoClaim(
        researcher,
        project.id,
        video.id,
        {
          action: "claim",
          idempotencyKey: "expired-confirmed-takeover",
          expectedClaimVersion: 0,
          leaseSeconds: 300,
          takeoverConfirmed: true,
        },
      );
      expect(expiredTakeover.claim).toMatchObject({
        generation: 3,
        version: 4,
      });
      const released = await catalog.updateProjectVideoClaim(
        researcher,
        project.id,
        video.id,
        {
          action: "release",
          idempotencyKey: "researcher-release",
          expectedClaimVersion: 4,
        },
      );
      expect(released.claim).toBeUndefined();
      await expect(
        catalog.updateProjectVideoClaim(researcher, project.id, video.id, {
          action: "release",
          idempotencyKey: "researcher-release",
          expectedClaimVersion: 4,
        }),
      ).resolves.toEqual(released);
      const concurrentFirstClaims = await Promise.allSettled([
        catalog.updateProjectVideoClaim(owner, project.id, video.id, {
          action: "claim",
          idempotencyKey: "owner-claim-after-release",
          expectedClaimVersion: 0,
          leaseSeconds: 300,
          takeoverConfirmed: false,
        }),
        catalog.updateProjectVideoClaim(researcher, project.id, video.id, {
          action: "claim",
          idempotencyKey: "researcher-claim-after-release",
          expectedClaimVersion: 0,
          leaseSeconds: 300,
          takeoverConfirmed: false,
        }),
      ]);
      expect(
        concurrentFirstClaims.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      expect(
        concurrentFirstClaims.filter((result) => result.status === "rejected"),
      ).toHaveLength(1);
      const afterRelease = (
        concurrentFirstClaims.find(
          (result) => result.status === "fulfilled",
        ) as PromiseFulfilledResult<
          Awaited<ReturnType<typeof catalog.updateProjectVideoClaim>>
        >
      ).value;
      expect(afterRelease.claim).toMatchObject({ generation: 4, version: 5 });
      expect(
        (
          await database.query<{ event_type: string }>(
            `SELECT event_type FROM project_video_claim_events
           WHERE project_id = $1 AND video_id = $2
           ORDER BY created_at, id`,
            [project.id, video.id],
          )
        ).rows.map((row) => row.event_type),
      ).toEqual(
        expect.arrayContaining([
          "claimed",
          "renewed",
          "taken_over",
          "released",
        ]),
      );
      await expect(
        catalog.updateProjectVideoClaim(viewer, project.id, video.id, {
          action: "claim",
          idempotencyKey: "viewer-claim",
          expectedClaimVersion: 5,
          leaseSeconds: 300,
        }),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        catalog.updateProjectVideoClaim(outsider, project.id, video.id, {
          action: "claim",
          idempotencyKey: "outsider-claim",
          expectedClaimVersion: 5,
          leaseSeconds: 300,
        }),
      ).rejects.toMatchObject({ statusCode: 403 });
    },
  );

  it.each(["researcher", "editor"] as const)(
    "keeps governance and append-only review cycles independent from processing (%s)",
    async (memberRole) => {
      const { database, catalog } = await authorityCatalog();
      const owner = authorityActor("review-owner");
      const administrator = authorityActor("review-administrator");
      const researcher = authorityActor("review-researcher");
      const viewer = authorityActor("review-viewer");
      await Promise.all([
        catalog.registerUser(owner, "Review Owner", "review_owner"),
        catalog.registerUser(
          administrator,
          "Review Administrator",
          "review_administrator",
        ),
        catalog.registerUser(
          researcher,
          "Review Researcher",
          "review_researcher",
        ),
        catalog.registerUser(viewer, "Review Viewer", "review_viewer"),
      ]);
      const project = await catalog.createProject(owner, {
        name: "Review coordination",
      });
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        administrator.userId,
        "administrator",
      );
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        researcher.userId,
        memberRole,
      );
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        viewer.userId,
        "viewer",
      );
      const video = await catalog.addVideo(owner, project.id, {
        youtubeVideoId: "ReviewCoordination1",
        canonicalUrl: "https://www.youtube.com/watch?v=ReviewCoordination1",
        title: "Review coordination fixture",
      });
      const initial = (
        await catalog.listProjectVideoWorklist(owner, project.id, { limit: 25 })
      ).items[0]!;
      expect(initial).toMatchObject({
        priority: "normal",
        completionPolicy: "researcher_or_administrator",
        review: { cycleNumber: 1, status: "open", version: 1 },
        processing: { state: "not_requested" },
        activeFlagCount: 1,
      });
      const governanceCommand = {
        idempotencyKey: "administrator-only-high",
        expectedProjectVideoVersion: initial.projectVideoVersion,
        priority: "high" as const,
        completionPolicy: "administrator_only" as const,
      };
      const governed = await catalog.updateProjectVideoGovernance(
        administrator,
        project.id,
        video.id,
        governanceCommand,
      );
      expect(governed).toMatchObject({
        priority: "high",
        completionPolicy: "administrator_only",
        projectVideoVersion: initial.projectVideoVersion + 1,
      });
      await expect(
        catalog.updateProjectVideoGovernance(
          administrator,
          project.id,
          video.id,
          governanceCommand,
        ),
      ).resolves.toEqual(governed);
      await expect(
        catalog.updateProjectVideoGovernance(
          administrator,
          project.id,
          video.id,
          {
            ...governanceCommand,
            priority: "low",
          },
        ),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "idempotency_conflict",
      });
      await expect(
        catalog.updateProjectVideoGovernance(researcher, project.id, video.id, {
          idempotencyKey: "researcher-governance",
          expectedProjectVideoVersion: governed.projectVideoVersion,
          priority: "low",
        }),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        catalog.updateProjectVideoGovernance(owner, project.id, video.id, {
          idempotencyKey: "stale-governance",
          expectedProjectVideoVersion: initial.projectVideoVersion,
          priority: "normal",
        }),
      ).rejects.toMatchObject({ statusCode: 409 });

      await expect(
        catalog.updateProjectVideoReview(researcher, project.id, video.id, {
          action: "complete",
          idempotencyKey: "researcher-blocked-complete",
          expectedCycleId: initial.review.id,
          expectedCycleVersion: initial.review.version,
          acknowledgeTranscriptUnavailable: true,
        }),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        catalog.updateProjectVideoReview(administrator, project.id, video.id, {
          action: "complete",
          idempotencyKey: "administrator-missing-ack",
          expectedCycleId: initial.review.id,
          expectedCycleVersion: initial.review.version,
          acknowledgeTranscriptUnavailable: false,
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
      const completeWithoutTranscriptCommand = {
        action: "complete" as const,
        idempotencyKey: "administrator-complete-without-transcript",
        expectedCycleId: initial.review.id,
        expectedCycleVersion: initial.review.version,
        acknowledgeTranscriptUnavailable: true,
      };
      const completedFirst = await catalog.updateProjectVideoReview(
        administrator,
        project.id,
        video.id,
        completeWithoutTranscriptCommand,
      );
      expect(completedFirst.review).toMatchObject({
        id: initial.review.id,
        status: "completed",
        version: 2,
        completionPolicy: "administrator_only",
        completedBy: { userId: administrator.userId },
        completionBasis: "without_ready_transcript_acknowledged",
      });
      await expect(
        catalog.updateProjectVideoReview(
          administrator,
          project.id,
          video.id,
          completeWithoutTranscriptCommand,
        ),
      ).resolves.toEqual(completedFirst);
      const reopened = await catalog.updateProjectVideoReview(
        researcher,
        project.id,
        video.id,
        {
          action: "reopen",
          idempotencyKey: "reopen-for-new-evidence",
          expectedCycleId: completedFirst.review.id,
          expectedCycleVersion: completedFirst.review.version,
          reason: "A second source needs review.",
        },
      );
      expect(reopened.review).toMatchObject({
        cycleNumber: 2,
        status: "open",
        version: 1,
        openedBy: { userId: researcher.userId },
        reopenReason: "A second source needs review.",
      });
      const ordinaryPolicy = await catalog.updateProjectVideoGovernance(
        owner,
        project.id,
        video.id,
        {
          idempotencyKey: "ordinary-completion-policy",
          expectedProjectVideoVersion: governed.projectVideoVersion,
          completionPolicy: "researcher_or_administrator",
        },
      );
      const transcriptVersionId = randomUUID();
      await database.query(
        `INSERT INTO transcript_versions
         (id, project_id, video_id, lineage_id, version, schema_version,
          source_language, target_language, timing_precision,
          manifest_object_key, manifest_object_version_id, manifest_sha256,
          finalized_at)
       VALUES ($1, $2, $3, $4, 1, 1, 'en', 'en', 'cue', $5, 'review-v1',
               $6, now())`,
        [
          transcriptVersionId,
          project.id,
          video.id,
          randomUUID(),
          "fixtures/review-manifest.json",
          "b".repeat(64),
        ],
      );
      await database.query(
        `UPDATE project_videos SET active_transcript_version_id = $1
       WHERE project_id = $2 AND video_id = $3`,
        [transcriptVersionId, project.id, video.id],
      );
      const completedSecond = await catalog.updateProjectVideoReview(
        researcher,
        project.id,
        video.id,
        {
          action: "complete",
          idempotencyKey: "researcher-complete-ready-transcript",
          expectedCycleId: reopened.review.id,
          expectedCycleVersion: reopened.review.version,
          acknowledgeTranscriptUnavailable: false,
        },
      );
      expect(completedSecond.review).toMatchObject({
        status: "completed",
        completionPolicy: "researcher_or_administrator",
        completionBasis: "ready_transcript",
        transcriptVersionId,
        completedBy: { userId: researcher.userId },
      });
      expect(
        (
          await database.query<{ count: string }>(
            `SELECT count(*)::text AS count
           FROM project_video_review_cycles
           WHERE project_id = $1 AND video_id = $2`,
            [project.id, video.id],
          )
        ).rows[0]!.count,
      ).toBe("2");
      expect(
        (
          await database.query<{
            status: string;
            completion_basis: string;
          }>(
            `SELECT status, completion_basis
           FROM project_video_review_cycles
           WHERE id = $1`,
            [initial.review.id],
          )
        ).rows[0],
      ).toEqual({
        status: "completed",
        completion_basis: "without_ready_transcript_acknowledged",
      });
      const final = (
        await catalog.listProjectVideoWorklist(owner, project.id, { limit: 25 })
      ).items[0]!;
      expect(final).toMatchObject({
        priority: "high",
        completionPolicy: "researcher_or_administrator",
        projectVideoVersion: ordinaryPolicy.projectVideoVersion,
        activeTranscriptVersionId: transcriptVersionId,
        activeFlagCount: 1,
        processing: { state: "not_requested" },
        review: {
          id: completedSecond.review.id,
          cycleNumber: 2,
          status: "completed",
        },
      });
      expect(
        await catalog.listProjectVideoActivity(owner, project.id, {
          limit: 25,
          state: "unread",
        }),
      ).toMatchObject({ unreadCount: 3 });
      expect(
        await catalog.listProjectVideoActivity(administrator, project.id, {
          limit: 25,
          state: "unread",
        }),
      ).toMatchObject({
        unreadCount: 1,
        items: [{ eventType: "review_reopened" }],
      });
      const concurrentVideo = await catalog.addVideo(owner, project.id, {
        youtubeVideoId: "ConcurrentReviewCoordination1",
        canonicalUrl:
          "https://www.youtube.com/watch?v=ConcurrentReviewCoordination1",
        title: "Concurrent review coordination fixture",
      });
      const concurrentItem = (
        await catalog.listProjectVideoWorklist(owner, project.id, { limit: 25 })
      ).items.find((item) => item.video.id === concurrentVideo.id)!;
      const concurrentCompletions = await Promise.allSettled([
        catalog.updateProjectVideoReview(
          owner,
          project.id,
          concurrentVideo.id,
          {
            action: "complete",
            idempotencyKey: "concurrent-owner-complete",
            expectedCycleId: concurrentItem.review.id,
            expectedCycleVersion: concurrentItem.review.version,
            acknowledgeTranscriptUnavailable: true,
          },
        ),
        catalog.updateProjectVideoReview(
          administrator,
          project.id,
          concurrentVideo.id,
          {
            action: "complete",
            idempotencyKey: "concurrent-administrator-complete",
            expectedCycleId: concurrentItem.review.id,
            expectedCycleVersion: concurrentItem.review.version,
            acknowledgeTranscriptUnavailable: true,
          },
        ),
      ]);
      expect(
        concurrentCompletions.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      expect(
        concurrentCompletions.filter((result) => result.status === "rejected"),
      ).toHaveLength(1);
      expect(
        (
          await database.query<{ count: string }>(
            `SELECT count(*)::text AS count FROM project_video_review_events
           WHERE project_id = $1 AND video_id = $2`,
            [project.id, concurrentVideo.id],
          )
        ).rows[0]!.count,
      ).toBe("1");
      await expect(
        catalog.updateProjectVideoReview(viewer, project.id, video.id, {
          action: "reopen",
          idempotencyKey: "viewer-reopen",
          expectedCycleId: completedSecond.review.id,
          expectedCycleVersion: completedSecond.review.version,
          reason: "Viewer must not reopen.",
        }),
      ).rejects.toMatchObject({ statusCode: 403 });
    },
  );

  it("updates selected priorities atomically with administrator authority and exact replay", async () => {
    const { catalog } = await authorityCatalog();
    const owner = authorityActor("bulk-priority-owner");
    const administrator = authorityActor("bulk-priority-administrator");
    const researcher = authorityActor("bulk-priority-researcher");
    await Promise.all([
      catalog.registerUser(owner, "Bulk Priority Owner", "bulk_priority_owner"),
      catalog.registerUser(
        administrator,
        "Bulk Priority Administrator",
        "bulk_priority_admin",
      ),
      catalog.registerUser(
        researcher,
        "Bulk Priority Researcher",
        "bulk_priority_researcher",
      ),
    ]);
    const project = await catalog.createProject(owner, {
      name: "Bulk priority authority",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      administrator.userId,
      "administrator",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      researcher.userId,
      "researcher",
    );
    for (const suffix of ["A", "B"]) {
      await catalog.addVideo(owner, project.id, {
        youtubeVideoId: `BulkPriority${suffix}`,
        canonicalUrl: `https://www.youtube.com/watch?v=BulkPriority${suffix}`,
        title: `Bulk priority ${suffix}`,
      });
    }
    const initial = await catalog.listProjectVideoWorklist(owner, project.id, {
      limit: 25,
    });
    expect(initial.items).toHaveLength(2);
    const first = initial.items[0]!;
    const second = initial.items[1]!;
    const individuallyUpdated = await catalog.updateProjectVideoGovernance(
      owner,
      project.id,
      first.video.id,
      {
        idempotencyKey: "bump-one-before-bulk",
        expectedProjectVideoVersion: first.projectVideoVersion,
        priority: "low",
      },
    );
    await expect(
      catalog.bulkUpdateProjectVideoPriority(administrator, project.id, {
        priority: "high",
        idempotencyKey: "stale-bulk-priority",
        items: initial.items.map((item) => ({
          videoId: item.video.id,
          expectedProjectVideoVersion: item.projectVideoVersion,
        })),
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    const afterConflict = await catalog.listProjectVideoWorklist(
      owner,
      project.id,
      { limit: 25 },
    );
    expect(
      afterConflict.items.find((item) => item.video.id === first.video.id),
    ).toMatchObject({
      priority: "low",
      projectVideoVersion: individuallyUpdated.projectVideoVersion,
    });
    expect(
      afterConflict.items.find((item) => item.video.id === second.video.id),
    ).toMatchObject({
      priority: "normal",
      projectVideoVersion: second.projectVideoVersion,
    });

    await expect(
      catalog.bulkUpdateProjectVideoPriority(researcher, project.id, {
        priority: "high",
        idempotencyKey: "researcher-bulk-priority",
        items: afterConflict.items.map((item) => ({
          videoId: item.video.id,
          expectedProjectVideoVersion: item.projectVideoVersion,
        })),
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    const command = {
      priority: "high" as const,
      idempotencyKey: "administrator-bulk-priority",
      items: afterConflict.items.map((item) => ({
        videoId: item.video.id,
        expectedProjectVideoVersion: item.projectVideoVersion,
      })),
    };
    const updated = await catalog.bulkUpdateProjectVideoPriority(
      administrator,
      project.id,
      command,
    );
    expect(updated.items).toHaveLength(2);
    expect(updated.items.map((item) => item.priority)).toEqual([
      "high",
      "high",
    ]);
    expect(updated.items.map((item) => item.videoId)).toEqual(
      [...updated.items.map((item) => item.videoId)].sort(),
    );
    await expect(
      catalog.bulkUpdateProjectVideoPriority(
        administrator,
        project.id,
        command,
      ),
    ).resolves.toEqual(updated);
    await expect(
      catalog.bulkUpdateProjectVideoPriority(administrator, project.id, {
        ...command,
        priority: "normal",
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "idempotency_conflict",
    });
  });

  it("bulk dismisses/restores with dependency-aware cancellation and durable receipts", async () => {
    const { database, catalog } = await authorityCatalog();
    const owner = authorityActor("triage-owner");
    const administrator = authorityActor("triage-administrator");
    const researcher = authorityActor("triage-researcher");
    await Promise.all([
      catalog.registerUser(owner, "Triage Owner", "triage_owner"),
      catalog.registerUser(
        administrator,
        "Triage Administrator",
        "triage_administrator",
      ),
      catalog.registerUser(
        researcher,
        "Triage Researcher",
        "triage_researcher",
      ),
    ]);
    const project = await catalog.createProject(owner, {
      name: "Bulk triage coordination",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      administrator.userId,
      "administrator",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      researcher.userId,
      "researcher",
    );
    const inputs = ["A", "B"].map((suffix, inputIndex) => ({
      inputIndex,
      input: `https://youtu.be/Triage${suffix}`,
      status: "ready" as const,
      processingNeed: "transcription" as const,
      youtubeVideoId: `Triage${suffix}`,
      canonicalUrl: `https://www.youtube.com/watch?v=Triage${suffix}`,
      title: `Triage fixture ${suffix}`,
      sourceLanguage: "en",
    }));
    const batch = await catalog.createTranscriptionBatch(researcher, {
      projectId: project.id,
      name: "Bulk triage batch",
      options: {
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy: "prefer-existing",
        executionLocation: "local",
        priority: "normal",
      },
      items: inputs,
    });
    for (const input of inputs)
      await catalog.addVideo(owner, project.id, input);
    const claimed = await catalog.claimTranscriptionJob(owner, "local", 120);
    expect(claimed).toBeDefined();
    const claimedItem = batch.items.find(
      (item) => item.jobId === claimed!.job.id,
    )!;
    const queuedItem = batch.items.find(
      (item) => item.jobId !== claimed!.job.id,
    )!;
    const initial = await catalog.listProjectVideoWorklist(owner, project.id, {
      limit: 25,
      view: "all",
    });
    await expect(
      catalog.updateProjectVideoTriage(researcher, project.id, {
        action: "dismiss",
        idempotencyKey: "researcher-cannot-dismiss",
        items: [
          {
            videoId: claimedItem.catalogVideoId!,
            expectedProjectVideoVersion: initial.items.find(
              (item) => item.video.id === claimedItem.catalogVideoId,
            )!.projectVideoVersion,
          },
        ],
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    const dismissCommand = {
      action: "dismiss" as const,
      idempotencyKey: "administrator-dismiss-bulk",
      items: initial.items.map((item) => ({
        videoId: item.video.id,
        expectedProjectVideoVersion: item.projectVideoVersion,
      })),
      reason: "Not relevant to the current research question.",
    };
    const dismissed = await catalog.updateProjectVideoTriage(
      administrator,
      project.id,
      dismissCommand,
    );
    expect(dismissed.cancellation).toEqual({
      queuedJobsCanceled: 1,
      activeJobsRequested: 1,
      requestsRevoked: 0,
    });
    await expect(
      catalog.updateProjectVideoTriage(
        administrator,
        project.id,
        dismissCommand,
      ),
    ).resolves.toEqual(dismissed);
    expect(
      await catalog.listProjectVideoWorklist(owner, project.id, {
        limit: 25,
        view: "queue",
      }),
    ).toMatchObject({ total: 0, items: [] });
    expect(
      await catalog.listProjectVideoWorklist(owner, project.id, {
        limit: 25,
        view: "dismissed",
      }),
    ).toMatchObject({ total: 2 });
    expect(
      (
        await database.query<{ state: string }>(
          "SELECT state FROM jobs WHERE id = $1",
          [queuedItem.jobId],
        )
      ).rows[0]!.state,
    ).toBe("canceled");

    const ownerActivity = await catalog.listProjectVideoActivity(
      owner,
      project.id,
      { limit: 25, state: "unread" },
    );
    expect(ownerActivity).toMatchObject({ unreadCount: 2 });
    expect(ownerActivity.items).toHaveLength(2);
    const firstUnreadPage = await catalog.listProjectVideoActivity(
      owner,
      project.id,
      { limit: 1, state: "unread" },
    );
    expect(firstUnreadPage.nextCursor).toBeDefined();
    await expect(
      catalog.listProjectVideoActivity(owner, project.id, {
        limit: 1,
        state: "seen",
        cursor: firstUnreadPage.nextCursor,
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      catalog.listProjectVideoActivity(owner, project.id, {
        limit: 1,
        state: "unread",
        cursor: firstUnreadPage.nextCursor,
      }),
    ).resolves.toMatchObject({ items: [expect.any(Object)] });
    const seen = await catalog.markProjectVideoActivitySeen(owner, project.id, {
      items: [
        {
          eventId: ownerActivity.items[0]!.eventId,
          expectedVersion: ownerActivity.items[0]!.version,
        },
      ],
    });
    expect(seen.items[0]).toMatchObject({ state: "seen", version: 2 });
    await expect(
      catalog.markProjectVideoActivitySeen(owner, project.id, {
        items: [
          {
            eventId: ownerActivity.items[0]!.eventId,
            expectedVersion: ownerActivity.items[0]!.version,
          },
        ],
      }),
    ).resolves.toEqual(seen);

    const claimedDismissed = dismissed.items.find(
      (item) => item.videoId === claimedItem.catalogVideoId,
    )!;
    const restored = await catalog.updateProjectVideoTriage(
      administrator,
      project.id,
      {
        action: "restore",
        idempotencyKey: "administrator-restore-active-job",
        items: [
          {
            videoId: claimedDismissed.videoId,
            expectedProjectVideoVersion: claimedDismissed.projectVideoVersion,
          },
        ],
      },
    );
    expect(restored.cancellation.requestsRevoked).toBe(1);
    await expect(
      catalog.heartbeatTranscriptionJob(
        owner,
        claimed!.job.id,
        claimed!.lease.attempt,
        120,
        "resolving",
      ),
    ).resolves.toMatchObject({ status: "active" });

    const dismissedAgain = await catalog.updateProjectVideoTriage(
      administrator,
      project.id,
      {
        action: "dismiss",
        idempotencyKey: "administrator-dismiss-active-job-again",
        items: [
          {
            videoId: claimedDismissed.videoId,
            expectedProjectVideoVersion: restored.items[0]!.projectVideoVersion,
          },
        ],
      },
    );
    expect(dismissedAgain.cancellation.activeJobsRequested).toBe(1);
    await expect(
      catalog.heartbeatTranscriptionJob(
        owner,
        claimed!.job.id,
        claimed!.lease.attempt,
        120,
        "resolving",
      ),
    ).resolves.toMatchObject({ status: "cancellation_requested" });
    expect(
      (
        await database.query<{ state: string }>(
          "SELECT state FROM jobs WHERE id = $1",
          [claimed!.job.id],
        )
      ).rows[0]!.state,
    ).toBe("canceled");
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM project_video_flags
           WHERE project_id = $1 AND video_id = ANY($2::uuid[])`,
          [project.id, batch.items.map((item) => item.catalogVideoId)],
        )
      ).rows[0]!.count,
    ).toBe("4");
    const durableActivityCount = Number(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count
           FROM project_video_activity_events WHERE project_id = $1`,
          [project.id],
        )
      ).rows[0]!.count,
    );
    expect(durableActivityCount).toBeGreaterThan(0);
    await database.query(
      "DELETE FROM project_members WHERE project_id = $1 AND user_id = $2",
      [project.id, administrator.userId],
    );
    const afterAdministratorRemoval = await catalog.listProjectVideoWorklist(
      owner,
      project.id,
      { limit: 25, view: "dismissed" },
    );
    expect(afterAdministratorRemoval.items).toHaveLength(2);
    expect(
      afterAdministratorRemoval.items.map(
        (item) => item.triage.dismissedBy?.handle,
      ),
    ).toEqual(["former_member", "former_member"]);
    expect(
      afterAdministratorRemoval.items.map((item) => item.unreadActivityCount),
    ).toEqual([0, 0]);
    await expect(
      catalog.listProjectVideoActivity(owner, project.id, {
        limit: 25,
        state: "all",
      }),
    ).resolves.toMatchObject({ items: [], unreadCount: 0 });
    expect(
      Number(
        (
          await database.query<{ count: string }>(
            `SELECT count(*)::text AS count
             FROM project_video_activity_events WHERE project_id = $1`,
            [project.id],
          )
        ).rows[0]!.count,
      ),
    ).toBe(durableActivityCount);
  });
});

describe("project-video language decisions", () => {
  it("finalizes a timed-import candidate without moving the active transcript pointer", async () => {
    const database = await createCatalogTestDatabase();
    const store = new MemoryTranscriptObjectStore();
    const catalog = new SharedProjectCatalog(database, store);
    const actor: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:timed-importer",
    };
    await catalog.registerUser(actor, "Timed importer");
    const project = await catalog.createProject(actor, {
      name: "Timed import",
    });
    const created = await catalog.createTranscriptionBatch(actor, {
      projectId: project.id,
      name: "Timed import batch",
      options: {
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy: "prefer-existing",
        executionLocation: "local",
        priority: "normal",
      },
      items: [
        {
          inputIndex: 0,
          input: "https://youtu.be/TimedImport1",
          status: "ready",
          processingNeed: "transcription",
          youtubeVideoId: "TimedImport1",
          canonicalUrl: "https://www.youtube.com/watch?v=TimedImport1",
          title: "Timed import fixture",
          durationMs: 60_000,
          sourceLanguage: "dz",
        },
      ],
    });
    const item = created.items[0]!;
    const initialGate = await catalog.getProjectVideoLanguageGate(
      actor,
      project.id,
      item.catalogVideoId!,
    );
    const decision = await catalog.confirmProjectVideoLanguageDecision(
      actor,
      project.id,
      item.catalogVideoId!,
      {
        idempotencyKey: "confirm-dz",
        expectedDecisionVersion: initialGate.decision?.decisionVersion ?? 0,
        resolvedLanguage: "dz",
        basis: "user_confirmation",
      },
    );
    await database.query(
      `UPDATE transcription_batch_items
       SET state = 'needs_language_confirmation' WHERE id = $1`,
      [item.id],
    );
    const previousTranscriptId = randomUUID();
    await database.query(
      `INSERT INTO transcript_versions
         (id, project_id, video_id, lineage_id, version, schema_version,
          source_language, target_language, timing_precision,
          manifest_object_key, manifest_object_version_id, manifest_sha256,
          finalized_at)
       VALUES ($1, $2, $3, $4, 1, 1, 'dz', 'en', 'cue', $5, 'fixture-v1', $6, now())`,
      [
        previousTranscriptId,
        project.id,
        item.catalogVideoId,
        randomUUID(),
        "fixtures/previous-manifest.json",
        "c".repeat(64),
      ],
    );
    await database.query(
      `UPDATE project_videos SET active_transcript_version_id = $1
       WHERE project_id = $2 AND video_id = $3`,
      [previousTranscriptId, project.id, item.catalogVideoId],
    );
    const originalBytes = new TextEncoder().encode(
      "1\n00:00:00,000 --> 00:00:04,000\nབཀྲ་ཤིས།\n\n2\n00:00:00,500 --> 00:00:01,000\nNative second\n\n3\n00:00:02,000 --> 00:00:03,000\nNative later\n",
    );
    const englishBytes = new TextEncoder().encode(
      "WEBVTT\n\n00:00.000 --> 00:04.000\nHello\n\n00:00.500 --> 00:01.000\nSecond speaker\n",
    );
    const command = {
      idempotencyKey: "timed-import-v1",
      languageDecisionId: decision.decision.id,
      expectedDecisionVersion: decision.decision.decisionVersion,
      batchItemId: item.id,
      expectedBatchItemVersion: 1,
      original: {
        format: "srt" as const,
        byteSize: originalBytes.byteLength,
        sha256: digest(originalBytes),
      },
      english: {
        format: "vtt" as const,
        byteSize: englishBytes.byteLength,
        sha256: digest(englishBytes),
      },
    };
    const secondConnectionCatalog = new SharedProjectCatalog(database, store);
    const [createdByFirstConnection, createdBySecondConnection] =
      await Promise.all([
        catalog.createManualTimedTranscriptImport(
          actor,
          project.id,
          item.catalogVideoId!,
          { ...command, idempotencyKey: "timed-import-concurrent-create" },
        ),
        secondConnectionCatalog.createManualTimedTranscriptImport(
          actor,
          project.id,
          item.catalogVideoId!,
          { ...command, idempotencyKey: "timed-import-concurrent-create" },
        ),
      ]);
    expect(createdByFirstConnection.importId).toBe(
      createdBySecondConnection.importId,
    );
    const grant = await catalog.createManualTimedTranscriptImport(
      actor,
      project.id,
      item.catalogVideoId!,
      command,
    );
    expect(
      await catalog.createManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        command,
      ),
    ).toMatchObject({ importId: grant.importId });
    await expect(
      catalog.createManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        {
          ...command,
          original: { ...command.original, sha256: "d".repeat(64) },
        },
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    const viewer: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:timed-import-viewer",
    };
    const outsider: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:timed-import-outsider",
    };
    await catalog.registerUser(viewer, "Timed viewer");
    await catalog.registerUser(outsider, "Timed outsider");
    await inviteAndAcceptFixtureMember(
      catalog,
      actor,
      project.id,
      viewer.userId,
      "viewer",
    );
    await expect(
      catalog.createManualTimedTranscriptImport(
        viewer,
        project.id,
        item.catalogVideoId!,
        { ...command, idempotencyKey: "viewer-import" },
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      catalog.getManualTimedTranscriptImportForBatchItem(
        viewer,
        project.id,
        item.catalogVideoId!,
        item.id,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      catalog.getManualTimedTranscriptImportForBatchItem(
        outsider,
        project.id,
        item.catalogVideoId!,
        item.id,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    const originalTarget = grant.targets.find(
      (target) => target.role === "original",
    )!;
    const englishTarget = grant.targets.find(
      (target) => target.role === "english",
    )!;
    const storedOriginal = await store.put({
      key: originalTarget.objectKey,
      bytes: originalBytes,
      contentType: "application/x-subrip",
      sha256: digest(originalBytes),
    });
    const storedEnglish = await store.put({
      key: englishTarget.objectKey,
      bytes: englishBytes,
      contentType: "text/vtt",
      sha256: digest(englishBytes),
    });
    const before = await database.query<{
      active_transcript_version_id: string | null;
    }>(
      `SELECT active_transcript_version_id FROM project_videos
       WHERE project_id = $1 AND video_id = $2`,
      [project.id, item.catalogVideoId!],
    );
    const finalizeCommand = {
      idempotencyKey: "timed-finalize-v1",
      original: {
        objectVersionId: storedOriginal.versionId,
        byteSize: storedOriginal.bytes.byteLength,
        sha256: storedOriginal.sha256,
      },
      english: {
        objectVersionId: storedEnglish.versionId,
        byteSize: storedEnglish.bytes.byteLength,
        sha256: storedEnglish.sha256,
      },
    };
    await expect(
      catalog.finalizeManualTimedTranscriptImport(
        viewer,
        project.id,
        item.catalogVideoId!,
        grant.importId,
        finalizeCommand,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    // A demotion before reservation must not even change the import version.
    await database.query(
      "UPDATE project_members SET role = 'editor' WHERE project_id = $1 AND user_id = $2",
      [project.id, viewer.userId],
    );
    const importSnapshot = () =>
      database.query(
        "SELECT * FROM manual_timed_transcript_imports WHERE id = $1",
        [grant.importId],
      );
    const beforeReservation = (await importSnapshot()).rows;
    const reservationAuthorizationRace = racingCatalog(database, store, {
      beforeWriteTransaction: async () => {
        await database.query(
          "UPDATE project_members SET role = 'viewer' WHERE project_id = $1 AND user_id = $2",
          [project.id, viewer.userId],
        );
      },
    });
    await expect(
      reservationAuthorizationRace.finalizeManualTimedTranscriptImport(
        viewer,
        project.id,
        item.catalogVideoId!,
        grant.importId,
        finalizeCommand,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect((await importSnapshot()).rows).toEqual(beforeReservation);
    // Revoke an initially authorized editor after candidate upload begins.
    await database.query(
      "UPDATE project_members SET role = 'editor' WHERE project_id = $1 AND user_id = $2",
      [project.id, viewer.userId],
    );
    const putCandidate = store.put.bind(store);
    const candidateUpload = vi
      .spyOn(store, "put")
      .mockImplementationOnce(async (input) => {
        const result = await putCandidate(input);
        await database.query(
          "UPDATE project_members SET role = 'viewer' WHERE project_id = $1 AND user_id = $2",
          [project.id, viewer.userId],
        );
        return result;
      });
    await expect(
      catalog.finalizeManualTimedTranscriptImport(
        viewer,
        project.id,
        item.catalogVideoId!,
        grant.importId,
        finalizeCommand,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(candidateUpload).toHaveBeenCalled();
    candidateUpload.mockRestore();
    expect(
      await store.list(
        `projects/${project.id}/videos/${item.catalogVideoId}/manual-imports/${grant.importId}/candidate`,
      ),
    ).toEqual([]);
    expect(
      (
        await database.query(
          "SELECT state FROM manual_timed_transcript_imports WHERE id = $1",
          [grant.importId],
        )
      ).rows,
    ).toEqual([{ state: "staged" }]);
    expect(
      (
        await database.query(
          "SELECT id FROM manual_timed_transcript_candidates WHERE import_id = $1",
          [grant.importId],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await database.query(
          "SELECT state FROM transcription_batch_items WHERE id = $1",
          [item.id],
        )
      ).rows,
    ).toEqual([{ state: "needs_language_confirmation" }]);
    expect(
      (
        await database.query(
          "SELECT id FROM transcript_versions WHERE project_id = $1",
          [project.id],
        )
      ).rows,
    ).toEqual([{ id: previousTranscriptId }]);
    const [finalized, concurrent] = await Promise.all([
      catalog.finalizeManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        grant.importId,
        finalizeCommand,
      ),
      catalog.finalizeManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        grant.importId,
        finalizeCommand,
      ),
    ]);
    expect([finalized.state, concurrent.state]).toContain("finalized");
    const winner = [finalized, concurrent].find(
      (status) => status.state === "finalized",
    )!;
    expect(winner).toMatchObject({
      state: "finalized",
      candidate: { timingPrecision: "cue" },
    });
    expect(
      (
        await database.query<{
          original_object_version_id: string;
          english_object_version_id: string;
        }>(
          `SELECT original_object_version_id, english_object_version_id
           FROM manual_timed_transcript_imports WHERE id = $1`,
          [grant.importId],
        )
      ).rows[0],
    ).toEqual({
      original_object_version_id: storedOriginal.versionId,
      english_object_version_id: storedEnglish.versionId,
    });
    expect(
      await catalog.finalizeManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        grant.importId,
        finalizeCommand,
      ),
    ).toEqual(winner);
    await expect(
      catalog.finalizeManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        grant.importId,
        {
          ...finalizeCommand,
          english: { ...finalizeCommand.english, sha256: "e".repeat(64) },
        },
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      (
        await database.query<{ active_transcript_version_id: string | null }>(
          `SELECT active_transcript_version_id FROM project_videos
           WHERE project_id = $1 AND video_id = $2`,
          [project.id, item.catalogVideoId!],
        )
      ).rows[0],
    ).toEqual(before.rows[0]);
    expect(before.rows[0]).toEqual({
      active_transcript_version_id: previousTranscriptId,
    });
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM manual_timed_transcript_candidates
           WHERE import_id = $1`,
          [grant.importId],
        )
      ).rows[0]?.count,
    ).toBe("1");
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM sync_events
           WHERE project_id = $1 AND event_type = 'transcript.activated'`,
          [project.id],
        )
      ).rows[0]?.count,
    ).toBe("0");

    await expect(
      catalog.reviewManualTimedTranscriptCandidate(
        viewer,
        project.id,
        item.catalogVideoId!,
        winner.candidate!.candidateId,
        { offset: 0, limit: 25 },
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      catalog.reviewManualTimedTranscriptCandidate(
        outsider,
        project.id,
        item.catalogVideoId!,
        winner.candidate!.candidateId,
        { offset: 0, limit: 25 },
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    const review = await catalog.reviewManualTimedTranscriptCandidate(
      actor,
      project.id,
      item.catalogVideoId!,
      winner.candidate!.candidateId,
      { offset: 0, limit: 3 },
    );
    expect(review).toMatchObject({
      candidateId: winner.candidate!.candidateId,
      importId: grant.importId,
      transcriptVersionId: winner.candidate!.transcriptVersionId,
      languageDecisionId: decision.decision.id,
      languageDecisionVersion: decision.decision.decisionVersion,
      offset: 0,
      limit: 3,
      hasMore: false,
      original: {
        language: "dz",
        kind: "original",
        source: "manual-import",
        timingPrecision: "cue",
        totalCues: 3,
        cues: [
          { startMs: 0, endMs: 4000, text: "བཀྲ་ཤིས།" },
          { startMs: 500, endMs: 1000, text: "Native second" },
          { startMs: 2000, endMs: 3000, text: "Native later" },
        ],
      },
      english: {
        language: "en",
        kind: "english",
        source: "manual-import",
        timingPrecision: "cue",
        totalCues: 2,
        cues: [
          { startMs: 0, endMs: 4000, text: "Hello" },
          { startMs: 500, endMs: 1000, text: "Second speaker" },
        ],
      },
    });
    expect(review.english.sourceTrackId).toBe(review.original.trackId);
    expect(review).not.toHaveProperty("objectKey");
    // An archived project stays readable (#286), for the same people only.
    const move = async (command: "archive" | "restore") =>
      catalog.changeProjectState(actor, project.id, command, {
        expectedVersion: (await catalog.getProject(actor, project.id)).version,
        idempotencyKey: randomUUID(),
      });
    await move("archive");
    const reviewAs = (who: typeof actor) =>
      catalog.reviewManualTimedTranscriptCandidate(
        who,
        project.id,
        item.catalogVideoId!,
        winner.candidate!.candidateId,
        { offset: 0, limit: 3 },
      );
    expect(await reviewAs(actor)).toEqual(review);
    for (const who of [viewer, outsider])
      await expect(reviewAs(who)).rejects.toMatchObject({ statusCode: 403 });
    await move("restore");

    const corruptedStore: TranscriptObjectStore = {
      put: (input) => store.put(input),
      get: (key, versionId) => store.get(key, versionId),
      getBounded: async (key, versionId, maxBytes) => {
        const stored = await store.getBounded(key, versionId, maxBytes);
        return stored && key.endsWith("original.normalized.json")
          ? { ...stored, bytes: new TextEncoder().encode("corrupt") }
          : stored;
      },
      deleteVersion: (key, versionId) => store.deleteVersion(key, versionId),
      delete: (key) => store.delete(key),
      list: (prefix) => store.list(prefix),
    };
    const corruptedCatalog = new SharedProjectCatalog(database, corruptedStore);
    await expect(
      corruptedCatalog.reviewManualTimedTranscriptCandidate(
        actor,
        project.id,
        item.catalogVideoId!,
        winner.candidate!.candidateId,
        { offset: 0, limit: 1 },
      ),
    ).rejects.toMatchObject({ statusCode: 422 });

    const activationBase = {
      importId: review.importId,
      candidateId: review.candidateId,
      transcriptVersionId: review.transcriptVersionId,
      expectedProjectVideoVersion: review.projectVideoVersion,
      languageDecisionId: review.languageDecisionId,
      expectedLanguageDecisionVersion: review.languageDecisionVersion,
    };
    await expect(
      catalog.activateManualTimedTranscriptCandidate(
        viewer,
        project.id,
        item.catalogVideoId!,
        { ...activationBase, idempotencyKey: "viewer-activation" },
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      corruptedCatalog.activateManualTimedTranscriptCandidate(
        actor,
        project.id,
        item.catalogVideoId!,
        { ...activationBase, idempotencyKey: "corrupt-activation" },
      ),
    ).rejects.toMatchObject({ statusCode: 422 });
    await database.query(
      "UPDATE project_members SET role = 'editor' WHERE project_id = $1 AND user_id = $2",
      [project.id, viewer.userId],
    );
    const readCandidate = store.getBounded.bind(store);
    const activationRead = vi
      .spyOn(store, "getBounded")
      .mockImplementationOnce(async (key, versionId, maxBytes) => {
        const result = await readCandidate(key, versionId, maxBytes);
        await database.query(
          "DELETE FROM project_members WHERE project_id = $1 AND user_id = $2",
          [project.id, viewer.userId],
        );
        return result;
      });
    await expect(
      catalog.activateManualTimedTranscriptCandidate(
        viewer,
        project.id,
        item.catalogVideoId!,
        { ...activationBase, idempotencyKey: "revoked-activation" },
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(activationRead).toHaveBeenCalled();
    activationRead.mockRestore();
    expect(
      (
        await database.query(
          "SELECT active_transcript_version_id FROM project_videos WHERE project_id = $1 AND video_id = $2",
          [project.id, item.catalogVideoId],
        )
      ).rows,
    ).toEqual(before.rows);
    expect(
      (
        await database.query(
          "SELECT id FROM manual_timed_transcript_activations WHERE candidate_id = $1",
          [review.candidateId],
        )
      ).rows,
    ).toEqual([]);
    const concurrentActivationCatalog = new SharedProjectCatalog(
      database,
      store,
    );
    const activationResults = await Promise.allSettled([
      catalog.activateManualTimedTranscriptCandidate(
        actor,
        project.id,
        item.catalogVideoId!,
        { ...activationBase, idempotencyKey: "activate-corrected-first" },
      ),
      concurrentActivationCatalog.activateManualTimedTranscriptCandidate(
        actor,
        project.id,
        item.catalogVideoId!,
        { ...activationBase, idempotencyKey: "activate-corrected-second" },
      ),
    ]);
    const activationWinner = activationResults.find(
      (result) => result.status === "fulfilled",
    );
    expect(
      activationResults.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      activationResults.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
    expect(activationWinner).toBeDefined();
    if (!activationWinner || activationWinner.status !== "fulfilled") {
      throw new Error("Activation race did not produce a winner.");
    }
    const winningKey =
      activationWinner.value.activationId ===
      (activationResults[0].status === "fulfilled"
        ? activationResults[0].value.activationId
        : undefined)
        ? "activate-corrected-first"
        : "activate-corrected-second";
    expect(activationWinner.value).toMatchObject({
      state: "activated",
      candidateId: review.candidateId,
      transcriptVersionId: review.transcriptVersionId,
      projectVideoVersion: review.projectVideoVersion + 1,
    });
    expect(
      await catalog.activateManualTimedTranscriptCandidate(
        actor,
        project.id,
        item.catalogVideoId!,
        { ...activationBase, idempotencyKey: winningKey },
      ),
    ).toEqual(activationWinner.value);
    await expect(
      catalog.activateManualTimedTranscriptCandidate(
        actor,
        project.id,
        item.catalogVideoId!,
        {
          ...activationBase,
          transcriptVersionId: randomUUID(),
          idempotencyKey: winningKey,
        },
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: "idempotency_conflict" });
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count
           FROM manual_timed_transcript_activations WHERE candidate_id = $1`,
          [review.candidateId],
        )
      ).rows[0]?.count,
    ).toBe("1");
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM sync_events
           WHERE project_id = $1 AND event_type = 'transcript.activated'
             AND entity_id = $2`,
          [project.id, review.transcriptVersionId],
        )
      ).rows[0]?.count,
    ).toBe("1");
    expect(
      await catalog.getActiveTranscript(
        actor,
        project.id,
        item.catalogVideoId!,
      ),
    ).toMatchObject({ transcriptVersionId: review.transcriptVersionId });
    const tracks = await catalog.readPublishedClipEvidenceTracks(
      actor,
      project.id,
      "TimedImport1",
    );
    const original = tracks.original!;
    const marks = {
      sourceStartMs: 0,
      sourceEndMs: 4000,
      exportStartMs: 0,
      exportEndMs: 4000,
    };
    const attachment = derivePlayerRangeTranscriptAttachment({
      transcript: tracks.english,
      ...marks,
    })!;
    expect(attachment.transcriptEndMs).toBe(4000);
    const video = {
      youtubeVideoId: "TimedImport1",
      canonicalUrl: "https://www.youtube.com/watch?v=TimedImport1",
      title: "Timed import fixture",
    };
    // The library's transcript-clip endpoint supplies the bound source ID.
    const player = await catalog.createClipCandidate(
      actor,
      project.id,
      {
        idempotencyKey: "overlap-player",
        video,
        selection: {
          selectionType: "player_time_range",
          origin: "manual_player",
          speechStatus: "speech",
          ...marks,
          transcriptAttachment: attachment,
        },
        languageEvidence: buildClipLanguageEvidence({
          original,
          english: tracks.english,
          startMs: 0,
          endMs: 4000,
        }),
        notes: "",
        tags: [],
      },
      item.catalogVideoId!,
      { transcriptVersionId: review.transcriptVersionId },
    );
    expect(player).toMatchObject({
      selection: { transcriptAttachment: { transcriptEndMs: 4000 } },
      languageEvidence: {
        native: { text: "བཀྲ་ཤིས། Native second Native later" },
        english: { text: "Hello Second speaker" },
      },
    });
    const french = await normalizeTranslatedTranscript({
      sourceTranscript: original,
      targetLanguage: "fr",
      provider: "fixture",
      translations: original.segments.map((segment, index) => ({
        sourceSegmentId: segment.id,
        text: ["Premier", "Deuxieme", "Plus tard"][index]!,
      })),
    });
    await catalog.updateSessionProfile(actor, { preferredLanguage: "fr" });
    const translation = await catalog.publishDerivedTranslation(
      actor,
      project.id,
      {
        identity: {
          projectId: project.id,
          catalogVideoId: item.catalogVideoId!,
          baseTranscriptVersionId: review.transcriptVersionId,
          originalTrackId: original.track.id,
          originalContentSha256: original.track.contentSha256,
          targetLanguage: "fr",
          provider: "fixture",
          normalizationSchemaVersion: original.track.schemaVersion,
        },
        idempotencyKey: "overlap-preferred-fr",
        transcript: french,
      },
    );
    const preferredTracks = await catalog.readPublishedClipEvidenceTracks(
      actor,
      project.id,
      "TimedImport1",
    );
    expect(preferredTracks.preferred).toEqual(french);
    const selection = deriveTranscriptSelection({
      transcript: french,
      anchor: { segmentId: french.segments[0]!.id },
      focus: { segmentId: french.segments[1]!.id },
    });
    expect(selection.exportEndMs).toBe(4000);
    const logged = await catalog.createHostedClipCandidate(actor, project.id, {
      transcriptVersionId: review.transcriptVersionId,
      preferredTranslationVersionId: translation.manifest.id,
      clip: {
        idempotencyKey: "overlap-preferred-clip",
        video,
        selection,
        languageEvidence: buildClipLanguageEvidence({
          original,
          english: tracks.english,
          preferred: french,
          startMs: selection.transcriptStartMs,
          endMs: selection.transcriptEndMs,
        }),
        notes: "",
        tags: [],
      },
    });
    expect(logged).toMatchObject({
      selection: { transcriptEndMs: 4000, exportEndMs: 4000 },
      languageEvidence: { preferred: { text: "Premier Deuxieme Plus tard" } },
    });
    expect(
      parseSrt(
        clipRelativeSrt({
          transcript: french,
          startMs: logged.selection.exportStartMs,
          endMs: logged.selection.exportEndMs,
        }),
      ),
    ).toEqual([
      { startMs: 0, endMs: 4000, text: "Premier" },
      { startMs: 500, endMs: 1000, text: "Deuxieme" },
      { startMs: 2000, endMs: 3000, text: "Plus tard" },
    ]);
    await catalog.updateSessionProfile(actor, { preferredLanguage: "en" });
    await database.query(
      `UPDATE project_videos
       SET active_transcript_version_id = $1, version = version + 1
       WHERE project_id = $2 AND video_id = $3`,
      [previousTranscriptId, project.id, item.catalogVideoId!],
    );
    expect(
      await catalog.activateManualTimedTranscriptCandidate(
        actor,
        project.id,
        item.catalogVideoId!,
        { ...activationBase, idempotencyKey: winningKey },
      ),
    ).toMatchObject({ state: "superseded" });
    expect(
      (
        await database.query<{ active_transcript_version_id: string }>(
          `SELECT active_transcript_version_id FROM project_videos
           WHERE project_id = $1 AND video_id = $2`,
          [project.id, item.catalogVideoId!],
        )
      ).rows[0]?.active_transcript_version_id,
    ).toBe(previousTranscriptId);
    const preparePendingImport = async (idempotencyKey: string) => {
      const itemSnapshot = await database.query<{ version: number }>(
        `UPDATE transcription_batch_items
         SET state = 'needs_language_confirmation',
             manual_timed_transcript_candidate_id = NULL,
             version = version + 1
         WHERE id = $1
         RETURNING version`,
        [item.id],
      );
      const decisionSnapshot = await database.query<{
        id: string;
        decision_version: number;
      }>(
        `SELECT d.id, d.decision_version
         FROM project_videos pv
         JOIN project_video_language_decisions d
           ON d.id = pv.current_language_decision_id
         WHERE pv.project_id = $1 AND pv.video_id = $2`,
        [project.id, item.catalogVideoId!],
      );
      const pendingCommand = {
        ...command,
        idempotencyKey,
        languageDecisionId: decisionSnapshot.rows[0]!.id,
        expectedDecisionVersion: decisionSnapshot.rows[0]!.decision_version,
        expectedBatchItemVersion: itemSnapshot.rows[0]!.version,
      };
      const pendingGrant = await catalog.createManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        pendingCommand,
      );
      const pendingOriginal = pendingGrant.targets.find(
        (target) => target.role === "original",
      )!;
      const pendingEnglish = pendingGrant.targets.find(
        (target) => target.role === "english",
      )!;
      const pendingStoredOriginal = await store.put({
        key: pendingOriginal.objectKey,
        bytes: originalBytes,
        contentType: "application/x-subrip",
        sha256: digest(originalBytes),
      });
      const pendingStoredEnglish = await store.put({
        key: pendingEnglish.objectKey,
        bytes: englishBytes,
        contentType: "text/vtt",
        sha256: digest(englishBytes),
      });
      return {
        grant: pendingGrant,
        command: pendingCommand,
        originalTarget: pendingOriginal,
        englishTarget: pendingEnglish,
        storedOriginal: pendingStoredOriginal,
        storedEnglish: pendingStoredEnglish,
        finalize: {
          idempotencyKey: `${idempotencyKey}-finalize`,
          original: {
            objectVersionId: pendingStoredOriginal.versionId,
            byteSize: pendingStoredOriginal.bytes.byteLength,
            sha256: pendingStoredOriginal.sha256,
          },
          english: {
            objectVersionId: pendingStoredEnglish.versionId,
            byteSize: pendingStoredEnglish.bytes.byteLength,
            sha256: pendingStoredEnglish.sha256,
          },
        },
      };
    };
    const invalid = await preparePendingImport("timed-import-invalid-object");
    await expect(
      catalog.finalizeManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        invalid.grant.importId,
        {
          ...invalid.finalize,
          original: {
            ...invalid.finalize.original,
            objectVersionId: randomUUID(),
          },
        },
      ),
    ).rejects.toMatchObject({
      statusCode: 422,
      code: "manual_import_object_invalid",
    });
    await expect(
      catalog.finalizeManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        invalid.grant.importId,
        {
          ...invalid.finalize,
          english: { ...invalid.finalize.english, sha256: "f".repeat(64) },
        },
      ),
    ).rejects.toMatchObject({
      statusCode: 422,
      code: "manual_import_object_invalid",
    });
    const oversized = await store.put({
      key: invalid.originalTarget.objectKey,
      bytes: new Uint8Array(21 * 1024 * 1024),
      contentType: "application/x-subrip",
      // Simulates a compromised staged object whose metadata claims the
      // original declared digest; bounded retrieval must reject it first.
      sha256: invalid.finalize.original.sha256,
    });
    await expect(
      catalog.finalizeManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        invalid.grant.importId,
        {
          ...invalid.finalize,
          original: {
            ...invalid.finalize.original,
            objectVersionId: oversized.versionId,
          },
        },
      ),
    ).rejects.toMatchObject({
      statusCode: 422,
      code: "manual_import_object_invalid",
    });
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM manual_timed_transcript_candidates
           WHERE import_id = $1`,
          [invalid.grant.importId],
        )
      ).rows[0]?.count,
    ).toBe("0");

    const staleDecision = await preparePendingImport(
      "timed-import-stale-decision",
    );
    const currentGate = await catalog.getProjectVideoLanguageGate(
      actor,
      project.id,
      item.catalogVideoId!,
    );
    await catalog.confirmProjectVideoLanguageDecision(
      actor,
      project.id,
      item.catalogVideoId!,
      {
        idempotencyKey: "confirm-dz-v2",
        expectedDecisionVersion: currentGate.decision!.decisionVersion,
        resolvedLanguage: "dz",
        basis: "user_confirmation",
      },
    );
    await expect(
      catalog.finalizeManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        staleDecision.grant.importId,
        staleDecision.finalize,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });

    const staleItem = await preparePendingImport("timed-import-stale-item");
    await database.query(
      `UPDATE transcription_batch_items SET version = version + 1 WHERE id = $1`,
      [item.id],
    );
    await expect(
      catalog.finalizeManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        staleItem.grant.importId,
        staleItem.finalize,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });

    const staleDuration = await preparePendingImport(
      "timed-import-stale-duration",
    );
    await database.query(
      `UPDATE videos SET duration_ms = duration_ms + 1, updated_at = now()
       WHERE id = $1`,
      [item.catalogVideoId!],
    );
    await expect(
      catalog.finalizeManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        staleDuration.grant.importId,
        staleDuration.finalize,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM manual_timed_transcript_candidates
           WHERE import_id IN ($1, $2, $3)`,
          [
            staleDecision.grant.importId,
            staleItem.grant.importId,
            staleDuration.grant.importId,
          ],
        )
      ).rows[0]?.count,
    ).toBe("0");

    const partialArtifactFailure = await preparePendingImport(
      "timed-import-partial-artifact-failure",
    );
    let candidatePutCount = 0;
    const partialFailureStore: TranscriptObjectStore = {
      put: async (input) => {
        if (
          input.key.includes(
            `/${partialArtifactFailure.grant.importId}/candidate/`,
          )
        ) {
          candidatePutCount += 1;
          if (candidatePutCount === 2) {
            throw new Error("fixture candidate artifact failure");
          }
        }
        return store.put(input);
      },
      get: (key, versionId) => store.get(key, versionId),
      getBounded: (key, versionId, maxBytes) =>
        store.getBounded(key, versionId, maxBytes),
      deleteVersion: (key, versionId) => store.deleteVersion(key, versionId),
      delete: (key) => store.delete(key),
      list: (prefix) => store.list(prefix),
    };
    const partialFailureCatalog = new SharedProjectCatalog(
      database,
      partialFailureStore,
    );
    await expect(
      partialFailureCatalog.finalizeManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        partialArtifactFailure.grant.importId,
        partialArtifactFailure.finalize,
      ),
    ).rejects.toThrow("fixture candidate artifact failure");
    expect(
      await store.list(
        `projects/${project.id}/videos/${item.catalogVideoId}/manual-imports/${partialArtifactFailure.grant.importId}/candidate`,
      ),
    ).toEqual([]);
    expect(
      (
        await database.query<{ state: string }>(
          `SELECT state FROM manual_timed_transcript_imports WHERE id = $1`,
          [partialArtifactFailure.grant.importId],
        )
      ).rows[0],
    ).toEqual({ state: "staged" });
    expect(
      await catalog.getManualTimedTranscriptImportForBatchItem(
        actor,
        project.id,
        item.catalogVideoId!,
        item.id,
      ),
    ).toEqual(winner);
    const resumed = await preparePendingImport("timed-import-resume");
    const resumeRequestSha256 = digest(
      new TextEncoder().encode(canonicalJson(resumed.finalize)),
    );
    await database.query(
      `UPDATE manual_timed_transcript_imports
       SET state = 'finalizing', finalize_idempotency_key = $1,
           finalize_request_sha256 = $2, finalization_token = $3,
           finalization_started_at = '2000-01-01T00:00:00.000Z',
           original_object_version_id = $4, english_object_version_id = $5
       WHERE id = $6`,
      [
        resumed.finalize.idempotencyKey,
        resumeRequestSha256,
        randomUUID(),
        resumed.storedOriginal.versionId,
        resumed.storedEnglish.versionId,
        resumed.grant.importId,
      ],
    );
    // A stale reservation must not be taken over by a removed editor.
    await database.query(
      "INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, 'editor')",
      [project.id, viewer.userId],
    );
    const resumeSnapshot = () =>
      database.query(
        "SELECT * FROM manual_timed_transcript_imports WHERE id = $1",
        [resumed.grant.importId],
      );
    const beforeTakeover = (await resumeSnapshot()).rows;
    const takeoverRace = racingCatalog(database, store, {
      afterQuery: {
        sqlFragment:
          "SELECT * FROM manual_timed_transcript_imports WHERE id = $1",
        run: async () => {
          await database.query(
            "DELETE FROM project_members WHERE project_id = $1 AND user_id = $2",
            [project.id, viewer.userId],
          );
        },
      },
    });
    await expect(
      takeoverRace.finalizeManualTimedTranscriptImport(
        viewer,
        project.id,
        item.catalogVideoId!,
        resumed.grant.importId,
        resumed.finalize,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect((await resumeSnapshot()).rows).toEqual(beforeTakeover);
    await expect(
      catalog.finalizeManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        resumed.grant.importId,
        resumed.finalize,
      ),
    ).resolves.toMatchObject({
      importId: resumed.grant.importId,
      state: "finalized",
    });

    const expiring = await preparePendingImport("timed-import-expiring");
    await database.query(
      `UPDATE manual_timed_transcript_imports
       SET original_object_version_id = $1, english_object_version_id = $2,
           expires_at = '2000-01-01T00:00:00.000Z'
       WHERE id = $3`,
      [
        expiring.storedOriginal.versionId,
        expiring.storedEnglish.versionId,
        expiring.grant.importId,
      ],
    );
    const replayCreate = () =>
      catalog.createManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        expiring.command,
      );
    await expect(replayCreate()).rejects.toMatchObject({
      statusCode: 409,
      code: "timed_transcript_import_expired",
    });
    await expect(
      catalog.finalizeManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        expiring.grant.importId,
        expiring.finalize,
      ),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "timed_transcript_import_expired",
    });
    expect(
      (
        await database.query<{ state: string }>(
          `SELECT state FROM manual_timed_transcript_imports WHERE id = $1`,
          [expiring.grant.importId],
        )
      ).rows[0],
    ).toEqual({ state: "expired" });
    expect(
      await store.get(
        expiring.originalTarget.objectKey,
        expiring.storedOriginal.versionId,
      ),
    ).toBeUndefined();
    expect(
      await store.get(
        expiring.englishTarget.objectKey,
        expiring.storedEnglish.versionId,
      ),
    ).toBeUndefined();

    // Both a clock-expired staged grant and a persisted expired grant must
    // provide the same terminal signal. A new key creates a different grant.
    await expect(replayCreate()).rejects.toMatchObject({
      statusCode: 409,
      code: "timed_transcript_import_expired",
    });
    const retryCommand = {
      ...expiring.command,
      idempotencyKey: "timed-import-expiring-fresh",
    };
    const freshGrant = await catalog.createManualTimedTranscriptImport(
      actor,
      project.id,
      item.catalogVideoId!,
      retryCommand,
    );
    expect(freshGrant.importId).not.toBe(expiring.grant.importId);
    expect(freshGrant.targets.map((target) => target.objectKey)).not.toEqual(
      expiring.grant.targets.map((target) => target.objectKey),
    );
    await expect(
      catalog.createManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        retryCommand,
      ),
    ).resolves.toMatchObject({ importId: freshGrant.importId });

    const expiringFinalization = await preparePendingImport(
      "timed-import-expiring-finalization",
    );
    await database.query(
      `UPDATE manual_timed_transcript_imports
       SET state = 'finalizing', finalize_idempotency_key = $1,
           finalize_request_sha256 = $2, finalization_token = $3,
           finalization_started_at = '2000-01-01T00:00:00.000Z',
           original_object_version_id = $4, english_object_version_id = $5,
           expires_at = '2000-01-01T00:00:01.000Z'
       WHERE id = $6`,
      [
        expiringFinalization.finalize.idempotencyKey,
        digest(
          new TextEncoder().encode(
            canonicalJson(expiringFinalization.finalize),
          ),
        ),
        randomUUID(),
        expiringFinalization.storedOriginal.versionId,
        expiringFinalization.storedEnglish.versionId,
        expiringFinalization.grant.importId,
      ],
    );
    await expect(
      catalog.finalizeManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        expiringFinalization.grant.importId,
        expiringFinalization.finalize,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      (
        await database.query<{ state: string }>(
          `SELECT state FROM manual_timed_transcript_imports WHERE id = $1`,
          [expiringFinalization.grant.importId],
        )
      ).rows[0],
    ).toEqual({ state: "expired" });
    expect(
      await store.get(
        expiringFinalization.originalTarget.objectKey,
        expiringFinalization.storedOriginal.versionId,
      ),
    ).toBeUndefined();
    expect(
      await store.get(
        expiringFinalization.englishTarget.objectKey,
        expiringFinalization.storedEnglish.versionId,
      ),
    ).toBeUndefined();

    const reservationRace = await preparePendingImport(
      "timed-import-expiry-reservation-race",
    );
    let boundedReads = 0;
    const reservationRaceStore: TranscriptObjectStore = {
      put: (input) => store.put(input),
      get: (key, versionId) => store.get(key, versionId),
      getBounded: async (key, versionId, maxBytes) => {
        const value = await store.getBounded(key, versionId, maxBytes);
        boundedReads += 1;
        if (boundedReads === 2) {
          await database.query(
            `UPDATE manual_timed_transcript_imports
             SET state = 'expired', version = version + 1
             WHERE id = $1`,
            [reservationRace.grant.importId],
          );
        }
        return value;
      },
      deleteVersion: (key, versionId) => store.deleteVersion(key, versionId),
      delete: (key) => store.delete(key),
      list: (prefix) => store.list(prefix),
    };
    const reservationRaceCatalog = new SharedProjectCatalog(
      database,
      reservationRaceStore,
    );
    await expect(
      reservationRaceCatalog.finalizeManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        reservationRace.grant.importId,
        reservationRace.finalize,
      ),
    ).resolves.toMatchObject({ state: "expired" });
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count
           FROM manual_timed_transcript_candidates WHERE import_id = $1`,
          [reservationRace.grant.importId],
        )
      ).rows[0]?.count,
    ).toBe("0");

    const publishRace = await preparePendingImport(
      "timed-import-expiry-publish-race",
    );
    let expiredDuringPublish = false;
    const publishRaceStore: TranscriptObjectStore = {
      put: async (input) => {
        const value = await store.put(input);
        if (
          !expiredDuringPublish &&
          input.key.includes(`/${publishRace.grant.importId}/candidate/`)
        ) {
          expiredDuringPublish = true;
          await database.query(
            `UPDATE manual_timed_transcript_imports
             SET expires_at = '2000-01-01T00:00:00.000Z'
             WHERE id = $1`,
            [publishRace.grant.importId],
          );
        }
        return value;
      },
      get: (key, versionId) => store.get(key, versionId),
      getBounded: (key, versionId, maxBytes) =>
        store.getBounded(key, versionId, maxBytes),
      deleteVersion: (key, versionId) => store.deleteVersion(key, versionId),
      delete: (key) => store.delete(key),
      list: (prefix) => store.list(prefix),
    };
    const publishRaceCatalog = new SharedProjectCatalog(
      database,
      publishRaceStore,
    );
    await expect(
      publishRaceCatalog.finalizeManualTimedTranscriptImport(
        actor,
        project.id,
        item.catalogVideoId!,
        publishRace.grant.importId,
        publishRace.finalize,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      (
        await database.query<{ state: string }>(
          `SELECT state FROM manual_timed_transcript_imports WHERE id = $1`,
          [publishRace.grant.importId],
        )
      ).rows[0],
    ).toEqual({ state: "expired" });
    expect(
      await store.list(
        `projects/${project.id}/videos/${item.catalogVideoId}/manual-imports/${publishRace.grant.importId}/candidate`,
      ),
    ).toEqual([]);
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count
           FROM manual_timed_transcript_candidates WHERE import_id = $1`,
          [publishRace.grant.importId],
        )
      ).rows[0]?.count,
    ).toBe("0");
    expect(
      await catalog.getManualTimedTranscriptImportForBatchItem(
        actor,
        project.id,
        item.catalogVideoId!,
        item.id,
      ),
    ).toMatchObject({
      importId: resumed.grant.importId,
      state: "finalized",
    });
  });

  it("cancels language-confirmation items individually and in bulk, allowing archive", async () => {
    const database = await createCatalogTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const actor: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:cancel-waiting-language",
    };
    await catalog.registerUser(actor, "Waiting language owner");
    const project = await catalog.createProject(actor, {
      name: "Waiting language cancellation",
    });
    for (const mode of ["individual", "bulk"] as const) {
      const created = await catalog.createTranscriptionBatch(actor, {
        projectId: project.id,
        name: `Waiting language ${mode}`,
        options: {
          targetLanguage: "en",
          transcriptionProfile: "default",
          sourcePolicy: "force-generate",
          executionLocation: "local",
          priority: "normal",
        },
        items: [
          {
            inputIndex: 0,
            input: "https://youtu.be/M7lc1UVf-VE",
            status: "ready",
            processingNeed: "transcription",
            youtubeVideoId: "M7lc1UVf-VE",
            canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
            title: "Unknown fixture video",
          },
        ],
      });
      const item = created.items[0]!;
      expect(item.state).toBe("needs_language_confirmation");
      expect(item.jobId).toBeUndefined();
      if (mode === "individual") {
        await expect(
          catalog.cancelTranscriptionBatchItem(
            actor,
            project.id,
            created.batch.id,
            item.id,
            {
              idempotencyKey: "cancel-waiting-language",
              expectedVersion: item.version,
            },
          ),
        ).resolves.toMatchObject({
          outcome: "canceled",
          item: { state: "canceled" },
          jobCancellationRequested: false,
        });
      } else {
        await expect(
          catalog.controlTranscriptionBatch(
            actor,
            project.id,
            created.batch.id,
            {
              action: "cancel_all",
              expectedVersion: created.batch.version,
            },
          ),
        ).resolves.toMatchObject({ items: [{ state: "canceled" }] });
      }
      const detail = await catalog.getTranscriptionBatch(
        actor,
        project.id,
        created.batch.id,
      );
      expect(detail.items[0]!.state).toBe("canceled");
      await expect(
        catalog.archiveTranscriptionBatch(actor, project.id, created.batch.id, {
          idempotencyKey: `archive-waiting-language-${mode}`,
          expectedVersion: detail.batch.version,
        }),
      ).resolves.toMatchObject({ outcome: "archived" });
    }
  });

  it("blocks unknown language, preserves exact confirmation replays, and exposes the current gate", async () => {
    const database = await createCatalogTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const actor: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:language-owner",
    };
    await catalog.registerUser(actor, "Language owner");
    const project = await catalog.createProject(actor, {
      name: "Language project",
    });
    const unknown = await catalog.createTranscriptionBatch(actor, {
      projectId: project.id,
      name: "Unknown-language batch",
      options: {
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy: "force-generate",
        executionLocation: "local",
        priority: "normal",
      },
      items: [
        {
          inputIndex: 0,
          input: "https://youtu.be/M7lc1UVf-VE",
          status: "ready",
          processingNeed: "transcription",
          youtubeVideoId: "M7lc1UVf-VE",
          canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
          title: "Unknown fixture video",
        },
      ],
    });
    expect(unknown.items[0]).toMatchObject({
      state: "needs_language_confirmation",
    });
    expect(unknown.items[0]?.jobId).toBeUndefined();
    const videoId = unknown.items[0]!.catalogVideoId!;
    expect(
      await catalog.getProjectVideoLanguageGate(actor, project.id, videoId),
    ).toMatchObject({
      state: "needs_language_confirmation",
      status: "unverified",
      remediationReason: "confirm_language",
    });

    const command = {
      idempotencyKey: "confirm-dz-v1",
      expectedDecisionVersion: 0,
      resolvedLanguage: "dz",
      basis: "user_confirmation" as const,
    };
    const viewer: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:language-viewer",
    };
    const outsider: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:language-outsider",
    };
    await catalog.registerUser(viewer, "Language viewer");
    await catalog.registerUser(outsider, "Language outsider");
    await database.query(
      `INSERT INTO project_members
         (project_id, user_id, role, created_at, updated_at)
       VALUES ($1, $2, 'viewer', now(), now())`,
      [project.id, viewer.userId],
    );
    await expect(
      catalog.getProjectVideoLanguageGate(viewer, project.id, videoId),
    ).resolves.toMatchObject({ state: "needs_language_confirmation" });
    await expect(
      catalog.confirmProjectVideoLanguageDecision(
        viewer,
        project.id,
        videoId,
        command,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      catalog.confirmProjectVideoLanguageDecision(
        outsider,
        project.id,
        videoId,
        command,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    const confirmed = await catalog.confirmProjectVideoLanguageDecision(
      actor,
      project.id,
      videoId,
      command,
    );
    const replay = await catalog.confirmProjectVideoLanguageDecision(
      actor,
      project.id,
      videoId,
      command,
    );
    expect(replay).toEqual(confirmed);
    expect(confirmed).toMatchObject({
      decision: {
        decisionVersion: 1,
        status: "confirmed",
        resolvedLanguage: "dz",
      },
      gate: { state: "ready", status: "confirmed" },
    });
    await expect(
      catalog.confirmProjectVideoLanguageDecision(actor, project.id, videoId, {
        ...command,
        resolvedLanguage: "ko",
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      catalog.confirmProjectVideoLanguageDecision(actor, project.id, videoId, {
        ...command,
        idempotencyKey: "stale-decision-version",
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("queues an unreported language so captions can settle it, then asks once they cannot", async () => {
    const database = await createCatalogTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const actor: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:unreported-language",
    };
    await catalog.registerUser(actor, "Unreported language owner");
    const project = await catalog.createProject(actor, {
      name: "Unreported language",
    });
    const paste = (name: string) =>
      catalog.createTranscriptionBatch(actor, {
        projectId: project.id,
        name,
        options: {
          targetLanguage: "en",
          transcriptionProfile: "default",
          sourcePolicy: "prefer-existing",
          executionLocation: "local",
          priority: "normal",
        },
        items: [
          {
            inputIndex: 0,
            input: "https://youtu.be/M7lc1UVf-VE",
            status: "ready",
            processingNeed: "transcription",
            youtubeVideoId: "M7lc1UVf-VE",
            canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
            title: "Unreported language fixture",
          },
        ],
      });

    const first = await paste("First paste");
    expect(first.items[0]).toMatchObject({ state: "queued" });
    // Both batch screens ask for a language whenever the item carries an open
    // question, and the server refuses an answer until the worker has asked.
    expect(first.items[0]!.languageGate).toBeUndefined();
    const again = await paste("Second paste");
    expect(again.items[0]).toMatchObject({
      state: "queued",
      jobId: first.items[0]!.jobId,
    });

    await catalog.markTranscriptionJobQueueDelivered(
      first.items[0]!.jobId!,
      "local",
    );
    const claimed = (await catalog.claimTranscriptionJob(
      actor,
      "local",
      120,
      true,
    ))!;
    expect(claimed.job.payload.languageDecision).toBeUndefined();
    await catalog.observeWorkerLanguageEvidence(actor, claimed.job.id, {
      attempt: claimed.lease.attempt,
      evidence: {
        id: randomUUID(),
        projectId: project.id,
        videoId: first.items[0]!.catalogVideoId!,
        source: "caption",
        provider: "caption-discovery",
        captionKind: "manual",
        jobId: claimed.job.id,
        attempt: claimed.lease.attempt,
        createdAt: "2024-01-01T00:00:00.000Z",
      },
    });

    // The parked job is not claimable, so a later paste must not look queued.
    const parked = await paste("Paste after captions could not settle it");
    expect(parked.items[0]).toMatchObject({
      state: "needs_language_confirmation",
      languageGate: { state: "needs_language_confirmation" },
    });
    expect(parked.items[0]!.jobId).toBeUndefined();
    const confirmed = await catalog.confirmProjectVideoLanguageDecision(
      actor,
      project.id,
      first.items[0]!.catalogVideoId!,
      {
        idempotencyKey: "confirm-after-captions",
        expectedDecisionVersion: 0,
        resolvedLanguage: "en",
        basis: "user_confirmation",
        batchItemId: parked.items[0]!.id,
        expectedBatchItemVersion: parked.items[0]!.version,
      },
    );
    expect(confirmed.gate).toMatchObject({ state: "ready" });
    expect(
      (await catalog.getTranscriptionBatch(actor, project.id, parked.batch.id))
        .items[0],
    ).toMatchObject({ state: "queued" });
  });

  it("blocks unknown worker evidence and lets a confirmed decision supersede stale creator metadata", async () => {
    const database = await createCatalogTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const actor: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:language-worker",
    };
    await catalog.registerUser(actor, "Language worker");
    const project = await catalog.createProject(actor, {
      name: "Worker language project",
    });
    const unconfirmed = await catalog.createTranscriptionBatch(actor, {
      projectId: project.id,
      name: "Unconfirmed worker evidence",
      options: {
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy: "prefer-existing",
        executionLocation: "local",
        priority: "normal",
      },
      items: [
        {
          inputIndex: 0,
          input: "https://youtu.be/M7lc1UVf-VE",
          status: "ready",
          processingNeed: "transcription",
          youtubeVideoId: "M7lc1UVf-VE",
          canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
          title: "Creator Korean fixture",
          sourceLanguage: "ko",
        },
      ],
    });
    await catalog.markTranscriptionJobQueueDelivered(
      unconfirmed.items[0]!.jobId!,
      "local",
    );
    const unconfirmedJob = (await catalog.claimTranscriptionJob(
      actor,
      "local",
      120,
      true,
    ))!;
    expect(unconfirmedJob.job.payload.languageDecision).toMatchObject({
      status: "unverified",
      basis: "creator_metadata",
      resolvedLanguage: "ko",
    });
    expect(unconfirmed.items[0]?.jobId).toBeDefined();
    const noLanguage = await catalog.observeWorkerLanguageEvidence(
      actor,
      unconfirmedJob.job.id,
      {
        attempt: unconfirmedJob.lease.attempt,
        evidence: {
          id: randomUUID(),
          projectId: project.id,
          videoId: unconfirmed.items[0]!.catalogVideoId!,
          source: "speech_detection",
          provider: "fixture",
          jobId: unconfirmedJob.job.id,
          attempt: unconfirmedJob.lease.attempt,
          createdAt: "2024-01-01T00:00:00.000Z",
        },
      },
    );
    expect(noLanguage.gate).toMatchObject({
      state: "needs_language_confirmation",
      remediationReason: "confirm_language",
    });
    expect(
      await catalog.getTranscriptionBatch(
        actor,
        project.id,
        unconfirmed.batch.id,
      ),
    ).toMatchObject({
      items: [{ state: "needs_language_confirmation" }],
    });
    await expect(
      catalog.heartbeatTranscriptionJob(
        actor,
        unconfirmedJob.job.id,
        unconfirmedJob.lease.attempt,
        120,
        "acquiring",
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(
      await catalog.getTranscriptionBatch(
        actor,
        project.id,
        unconfirmed.batch.id,
      ),
    ).toMatchObject({
      items: [{ state: "needs_language_confirmation" }],
    });

    const confirmedProject = await catalog.createProject(actor, {
      name: "Confirmed language project",
    });
    const seeded = await catalog.createTranscriptionBatch(actor, {
      projectId: confirmedProject.id,
      name: "Seed language decision",
      options: {
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy: "prefer-existing",
        executionLocation: "local",
        priority: "normal",
      },
      items: [
        {
          inputIndex: 0,
          input: "https://youtu.be/dQw4w9WgXcQ",
          status: "ready",
          processingNeed: "transcription",
          youtubeVideoId: "dQw4w9WgXcQ",
          canonicalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
          title: "Decision fixture",
        },
      ],
    });
    const videoId = seeded.items[0]!.catalogVideoId!;
    await catalog.confirmProjectVideoLanguageDecision(
      actor,
      confirmedProject.id,
      videoId,
      {
        idempotencyKey: "confirm-dz-v1",
        expectedDecisionVersion: 0,
        resolvedLanguage: "dz",
        basis: "user_confirmation",
      },
    );
    const staleCreator = await catalog.createTranscriptionBatch(actor, {
      projectId: confirmedProject.id,
      name: "Stale creator metadata",
      options: {
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy: "prefer-existing",
        executionLocation: "local",
        priority: "normal",
      },
      items: [
        {
          inputIndex: 0,
          input: "https://youtu.be/dQw4w9WgXcQ",
          status: "ready",
          processingNeed: "transcription",
          youtubeVideoId: "dQw4w9WgXcQ",
          canonicalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
          title: "Stale Korean creator metadata",
          sourceLanguage: "ko",
        },
      ],
    });
    await catalog.markTranscriptionJobQueueDelivered(
      staleCreator.items[0]!.jobId!,
      "local",
    );
    const confirmedJob = (await catalog.claimTranscriptionJob(
      actor,
      "local",
      120,
      true,
    ))!;
    await catalog.confirmProjectVideoLanguageDecision(
      actor,
      confirmedProject.id,
      videoId,
      {
        idempotencyKey: "confirm-ko-v2",
        expectedDecisionVersion: 1,
        resolvedLanguage: "ko",
        basis: "user_confirmation",
      },
    );
    const confirmedEvidence = await catalog.observeWorkerLanguageEvidence(
      actor,
      confirmedJob.job.id,
      {
        attempt: confirmedJob.lease.attempt,
        evidence: {
          id: randomUUID(),
          projectId: confirmedProject.id,
          videoId,
          source: "caption",
          provider: "fixture",
          reportedLanguage: "dz",
          captionKind: "automatic",
          jobId: confirmedJob.job.id,
          attempt: confirmedJob.lease.attempt,
          createdAt: "2024-01-01T00:00:00.000Z",
        },
      },
    );
    expect(staleCreator.items[0]?.jobId).toBe(confirmedJob.job.id);
    expect(confirmedEvidence.gate).toMatchObject({
      state: "ready",
      status: "confirmed",
      remediationReason: "none",
    });
    expect(
      await catalog.getProjectVideoLanguageGate(
        actor,
        confirmedProject.id,
        videoId,
      ),
    ).toMatchObject({
      state: "ready",
      status: "confirmed",
      decision: { decisionVersion: 2, resolvedLanguage: "ko" },
    });
    expect(
      (
        await catalog.getProjectVideoLanguageGate(
          actor,
          confirmedProject.id,
          videoId,
        )
      ).providerEvidence,
    ).toBeUndefined();
    const unknownCapability = await catalog.observeWorkerLanguageEvidence(
      actor,
      confirmedJob.job.id,
      {
        attempt: confirmedJob.lease.attempt,
        evidence: {
          id: randomUUID(),
          projectId: confirmedProject.id,
          videoId,
          source: "speech_detection",
          provider: "fixture",
          reportedLanguage: "dz",
          jobId: confirmedJob.job.id,
          attempt: confirmedJob.lease.attempt,
          createdAt: "2024-01-01T00:00:01.000Z",
        },
        speechCapability: {
          state: "unknown",
          provider: "fixture",
          operation: "speech_to_text",
          sourceLanguage: "dz",
          reason: "configuration_unknown",
        },
      },
    );
    expect(unknownCapability.gate).toMatchObject({
      state: "needs_transcript",
      remediationReason: "select_supported_provider",
    });
    await expect(
      database.query("SELECT state FROM jobs WHERE id = $1", [
        confirmedJob.job.id,
      ]),
    ).resolves.toMatchObject({ rows: [{ state: "needs_user_action" }] });
    await expect(
      catalog.heartbeatTranscriptionJob(
        actor,
        confirmedJob.job.id,
        confirmedJob.lease.attempt,
        120,
        "transcribing",
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});

async function completedNamedBatch555() {
  const database = await createCatalogTestDatabase();
  const store = new MemoryTranscriptObjectStore();
  const catalog = new SharedProjectCatalog(database, store);
  const actor = authorityActor("completed-named-batch-555");
  await catalog.registerUser(actor, "Fixture owner");
  const project = await catalog.createProject(actor, {
    name: "Completed named batch fixture",
  });
  const preference = await catalog.getProjectSourceCaptions(actor, project.id);
  expect(
    await catalog.updateProjectSourceCaptions(actor, project.id, {
      preferred: false,
      expectedVersion: preference.version,
      idempotencyKey: randomUUID(),
    }),
  ).toMatchObject({ preferred: false });
  const item = {
    inputIndex: 0,
    input: "https://youtu.be/M7lc1UVf-VE",
    status: "ready" as const,
    processingNeed: "transcription" as const,
    youtubeVideoId: "M7lc1UVf-VE",
    canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
    title: "Fixture video",
    sourceLanguage: "en",
  };
  const options = {
    targetLanguage: "en",
    transcriptionProfile: "default",
    sourcePolicy: "prefer-existing" as const,
    executionLocation: "local" as const,
    priority: "normal" as const,
  };
  const created = await catalog.createTranscriptionBatch(actor, {
    projectId: project.id,
    name: "Named web batch",
    options,
    items: [item],
  });
  const first = created.items[0]!;
  expect(first.state).toBe("queued");
  const claimed = await catalog.claimTranscriptionJob(actor, "local", 120);
  expect(claimed?.job.id).toBe(first.jobId);
  const payload = TranscriptionJobPayloadSchema.parse(claimed!.job.payload);
  const lineageId = randomUUID();
  const grant = await catalog.createClaimedTranscriptUpload(
    actor,
    claimed!.job.id,
    claimed!.lease.attempt,
    {
      lineageId,
      version: 1,
      artifactTypes: ["english-normalized", "english-srt"],
    },
  );
  const artifacts: TranscriptManifest["artifacts"] = [];
  for (const type of ["english-normalized", "english-srt"] as const) {
    const target = grant.targets.find((entry) => entry.type === type)!;
    const bytes = new TextEncoder().encode(
      type === "english-srt"
        ? "1\n00:00:00,000 --> 00:00:01,000\nFixture\n"
        : JSON.stringify({ fixture: true }),
    );
    const stored = await catalog.uploadClaimedTranscriptArtifact(
      actor,
      claimed!.job.id,
      grant.uploadId,
      {
        attempt: claimed!.lease.attempt,
        type,
        objectKey: target.objectKey,
        contentType:
          type === "english-srt" ? "application/x-subrip" : "application/json",
        bytes,
        sha256: digest(bytes),
      },
    );
    artifacts.push({
      type,
      objectKey: stored.objectKey,
      objectVersionId: stored.objectVersionId,
      byteSize: stored.byteSize,
      sha256: stored.sha256,
    });
  }
  const transcriptVersionId = randomUUID();
  const manifest: TranscriptManifest = {
    schemaVersion: 1,
    id: transcriptVersionId,
    projectId: project.id,
    catalogVideoId: first.catalogVideoId!,
    videoId: item.youtubeVideoId,
    lineageId,
    version: 1,
    sourceLanguage: "en",
    targetLanguage: "en",
    timingPrecision: "cue",
    provider: "fixture",
    normalizationSchemaVersion: 1,
    jobId: claimed!.job.id,
    createdBy: actor.userId,
    createdAt: new Date().toISOString(),
    ...(payload.languageDecision
      ? { languageDecision: payload.languageDecision }
      : {}),
    artifacts,
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  const manifestTarget = grant.targets.find(
    (candidate) => candidate.type === "manifest",
  )!;
  const stored = await store.put({
    key: manifestTarget.objectKey,
    bytes: manifestBytes,
    contentType: "application/json",
    sha256: digest(manifestBytes),
  });
  const finalized = await catalog.finalizeTranscript(
    actor,
    {
      uploadId: grant.uploadId,
      idempotencyKey: `finalize:${transcriptVersionId}`,
      manifest: {
        type: "manifest",
        objectKey: stored.key,
        objectVersionId: stored.versionId,
        byteSize: manifestBytes.byteLength,
        sha256: stored.sha256,
      },
    },
    { jobId: claimed!.job.id, attempt: claimed!.lease.attempt },
  );
  expect(finalized.transcriptVersionId).toBe(transcriptVersionId);
  expect(
    (await catalog.getTranscriptionBatch(actor, project.id, created.batch.id))
      .items[0],
  ).toMatchObject({
    state: "ready_for_review",
    activeTranscriptVersionId: transcriptVersionId,
  });
  expect(
    (await database.query("SELECT state FROM jobs WHERE id=$1", [first.jobId]))
      .rows,
  ).toEqual([{ state: "complete" }]);
  const active = await catalog.getActiveTranscript(
    actor,
    project.id,
    first.catalogVideoId!,
  );
  expect(active.transcriptVersionId).toBe(transcriptVersionId);
  return {
    database,
    catalog,
    actor,
    project,
    item,
    options,
    created,
    first,
    transcriptVersionId,
  };
}

describe("finished named batch Chrome intake (#555)", () => {
  it("reuses the completed project transcript without a new Chrome job", async () => {
    const {
      database,
      catalog,
      actor,
      project,
      item,
      options,
      created,
      first,
      transcriptVersionId,
    } = await completedNamedBatch555();
    const jobs = async () =>
      (
        await database.query(
          "SELECT id, state, idempotency_key FROM jobs WHERE project_id=$1 AND kind='transcription' ORDER BY id",
          [project.id],
        )
      ).rows;
    const admissions = async () =>
      (
        await database.query(
          "SELECT job_id FROM pilot_transcription_admission_events WHERE project_id=$1 ORDER BY job_id",
          [project.id],
        )
      ).rows;
    const beforeJobs = await jobs();
    const beforeAdmissions = await admissions();
    expect(beforeJobs).toHaveLength(1);
    expect(beforeJobs[0]).toMatchObject({ id: first.jobId, state: "complete" });
    expect(beforeAdmissions).toHaveLength(1);
    const request = {
      projectId: project.id,
      name: "Immediate review",
      options: {
        ...options,
        sourcePolicy: "force-generate" as const,
        priority: "high" as const,
      },
      items: [{ ...item, input: item.canonicalUrl }],
      chromeRequestId: randomUUID(),
      submissionComment: "Fresh Chrome note",
      timecodeMs: 1234,
    };
    const capture = await catalog.createTranscriptionBatch(actor, request);
    expect(
      await jobs(),
      "completed Chrome must not insert another transcription job",
    ).toEqual(beforeJobs);
    expect(await admissions()).toEqual(beforeAdmissions);
    expect(capture.batch.id).not.toBe(created.batch.id);
    expect(capture.batch.sourcePolicy).toBe("force-generate");
    expect(capture.captureReceipt).toEqual({
      sourceId: first.catalogVideoId,
      sourceDisposition: "reused",
    });
    expect(capture.items[0]).toMatchObject({
      catalogVideoId: first.catalogVideoId,
      status: "existing-transcript",
      processingNeed: "reuse-shared",
      state: "ready_for_review",
      activeTranscriptVersionId: transcriptVersionId,
      sourceDisposition: "reused",
    });
    expect(capture.items[0]!.jobId).toBeUndefined();
    expect(capture.items[0]!.idempotencyKey).toBeUndefined();
    expect(
      (
        await catalog.getActiveTranscript(
          actor,
          project.id,
          first.catalogVideoId!,
        )
      ).transcriptVersionId,
    ).toBe(transcriptVersionId);
    const replay = await catalog.createTranscriptionBatch(actor, request);
    expect(replay.batch.id).toBe(capture.batch.id);
    expect(replay.captureReceipt).toEqual(capture.captureReceipt);
    expect(
      (await catalog.getTranscriptionBatch(actor, project.id, created.batch.id))
        .items[0],
    ).toMatchObject({
      state: "ready_for_review",
      activeTranscriptVersionId: transcriptVersionId,
      jobId: first.jobId,
    });
    expect(await jobs()).toEqual(beforeJobs);
    expect(await admissions()).toEqual(beforeAdmissions);
    expect(
      (
        await database.query(
          "SELECT source_id, comment, timecode_ms::text AS timecode_ms FROM chrome_video_submissions WHERE project_id=$1 AND request_id=$2",
          [project.id, request.chromeRequestId],
        )
      ).rows,
    ).toEqual([
      {
        source_id: first.catalogVideoId,
        comment: "Fresh Chrome note",
        timecode_ms: "1234",
      },
    ]);
  });

  it("still queues explicit web force generation after a completed transcript", async () => {
    const {
      database,
      catalog,
      actor,
      project,
      item,
      options,
      first,
      transcriptVersionId,
    } = await completedNamedBatch555();
    const explicit = await catalog.createTranscriptionBatch(actor, {
      projectId: project.id,
      name: "Explicit regeneration",
      options: { ...options, sourcePolicy: "force-generate" },
      items: [item],
    });
    expect(explicit.items[0], "explicit force must queue").toMatchObject({
      catalogVideoId: first.catalogVideoId,
      status: "ready",
      processingNeed: "transcription",
      state: "queued",
    });
    expect(explicit.items[0]!.jobId, "explicit force must queue").toBeTruthy();
    expect(explicit.items[0]!.jobId).not.toBe(first.jobId);
    expect(
      (
        await database.query(
          "SELECT id, state FROM jobs WHERE project_id=$1 AND kind='transcription' ORDER BY id",
          [project.id],
        )
      ).rows,
    ).toEqual(
      expect.arrayContaining([
        { id: first.jobId, state: "complete" },
        { id: explicit.items[0]!.jobId, state: "queued" },
      ]),
    );
    expect(
      (
        await database.query(
          "SELECT id FROM jobs WHERE project_id=$1 AND kind='transcription'",
          [project.id],
        )
      ).rows,
    ).toHaveLength(2);
    expect(
      (
        await catalog.getActiveTranscript(
          actor,
          project.id,
          first.catalogVideoId!,
        )
      ).transcriptVersionId,
    ).toBe(transcriptVersionId);
  });

  it("does not reuse an active transcript from another project", async () => {
    const {
      database,
      catalog,
      actor,
      project,
      item,
      options,
      first,
      transcriptVersionId,
    } = await completedNamedBatch555();
    const other = await catalog.createProject(actor, { name: "Other project" });
    const capture = await catalog.createTranscriptionBatch(actor, {
      projectId: other.id,
      name: "Immediate review",
      options: { ...options, sourcePolicy: "force-generate", priority: "high" },
      items: [item],
      chromeRequestId: randomUUID(),
    });
    expect(
      capture.items[0],
      "foreign transcript must not be reused",
    ).toMatchObject({
      status: "ready",
      state: "queued",
      processingNeed: "transcription",
    });
    expect(capture.items[0]!.catalogVideoId).toBe(first.catalogVideoId);
    expect(capture.items[0]!.activeTranscriptVersionId).toBeUndefined();
    expect(capture.items[0]!.jobId).toBeTruthy();
    expect(capture.items[0]!.jobId).not.toBe(first.jobId);
    expect(
      (
        await database.query("SELECT project_id, state FROM jobs WHERE id=$1", [
          capture.items[0]!.jobId,
        ])
      ).rows,
    ).toEqual([{ project_id: other.id, state: "queued" }]);
    expect(
      (
        await catalog.getActiveTranscript(
          actor,
          project.id,
          first.catalogVideoId!,
        )
      ).transcriptVersionId,
    ).toBe(transcriptVersionId);
  });
});

describe("claimed transcript finalization", () => {
  it("atomically activates the version, completes the claimed job, and readies linked items", async () => {
    const database = await createCatalogTestDatabase();
    const store = new MemoryTranscriptObjectStore();
    const catalog = new SharedProjectCatalog(database, store);
    const actor: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:worker-owner",
    };
    await catalog.registerUser(actor, "Worker owner");
    const project = await catalog.createProject(actor, {
      name: "Worker project",
    });
    const created = await catalog.createTranscriptionBatch(actor, {
      projectId: project.id,
      name: "Worker batch",
      options: {
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy: "prefer-existing",
        executionLocation: "local",
        priority: "normal",
      },
      items: [
        {
          inputIndex: 0,
          input: "https://youtu.be/M7lc1UVf-VE",
          status: "ready",
          processingNeed: "transcription",
          youtubeVideoId: "M7lc1UVf-VE",
          canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
          title: "Fixture video",
          sourceLanguage: "en",
        },
      ],
    });
    const item = created.items[0]!;
    await expect(catalog.listUndispatchedTranscriptionJobs()).resolves.toEqual([
      { jobId: item.jobId, executionLocation: "local" },
    ]);
    await expect(
      catalog.markTranscriptionJobDispatched(item.jobId!),
    ).resolves.toBe(true);
    await expect(
      catalog.markTranscriptionJobDispatched(item.jobId!),
    ).resolves.toBe(false);
    await expect(catalog.listUndispatchedTranscriptionJobs()).resolves.toEqual(
      [],
    );
    await database.query(
      `UPDATE jobs SET payload = payload || jsonb_build_object('queueDispatchedAt', 'invalid')
       WHERE id = $1`,
      [item.jobId],
    );
    await expect(catalog.listUndispatchedTranscriptionJobs()).resolves.toEqual([
      { jobId: item.jobId, executionLocation: "local" },
    ]);
    await expect(
      catalog.markTranscriptionJobDispatched(item.jobId!),
    ).resolves.toBe(true);
    await database.query(
      `UPDATE jobs
       SET payload = payload || jsonb_build_object(
             'queueDispatchedAt', '2000-01-01T00:00:00.000Z'
           )
       WHERE id = $1`,
      [item.jobId],
    );
    await expect(catalog.listUndispatchedTranscriptionJobs()).resolves.toEqual([
      { jobId: item.jobId, executionLocation: "local" },
    ]);
    await catalog.markTranscriptionJobDispatched(item.jobId!);
    await expect(
      catalog.claimTranscriptionJob(actor, "local", 120, true),
    ).resolves.toBeUndefined();
    await expect(
      catalog.markTranscriptionJobQueueDelivered(item.jobId!, "local"),
    ).resolves.toBe(true);
    const claimed = await catalog.claimTranscriptionJob(
      actor,
      "local",
      120,
      true,
    );
    expect(claimed?.job.id).toBe(item.jobId);
    const claimedPayload = TranscriptionJobPayloadSchema.parse(
      claimed!.job.payload,
    );

    const lineageId = randomUUID();
    const [grant, replayedGrant] = await Promise.all([
      catalog.createClaimedTranscriptUpload(
        actor,
        claimed!.job.id,
        claimed!.lease.attempt,
        {
          lineageId,
          version: 1,
          artifactTypes: ["english-normalized", "english-srt"],
        },
      ),
      catalog.createClaimedTranscriptUpload(
        actor,
        claimed!.job.id,
        claimed!.lease.attempt,
        {
          lineageId,
          version: 1,
          artifactTypes: ["english-normalized", "english-srt"],
        },
      ),
    ]);
    expect(replayedGrant.uploadId).toBe(grant.uploadId);
    const storedArtifacts = [];
    for (const type of ["english-normalized", "english-srt"] as const) {
      const target = grant.targets.find(
        (candidate) => candidate.type === type,
      )!;
      const bytes = new TextEncoder().encode(
        type === "english-srt"
          ? "1\n00:00:00,000 --> 00:00:01,000\nFixture\n"
          : JSON.stringify({ fixture: true }),
      );
      const stored = await catalog.uploadClaimedTranscriptArtifact(
        actor,
        claimed!.job.id,
        grant.uploadId,
        {
          attempt: claimed!.lease.attempt,
          type,
          objectKey: target.objectKey,
          contentType:
            type === "english-srt"
              ? "application/x-subrip"
              : "application/json",
          bytes,
          sha256: digest(bytes),
        },
      );
      storedArtifacts.push({
        type,
        objectKey: stored.objectKey,
        objectVersionId: stored.objectVersionId,
        byteSize: stored.byteSize,
        sha256: stored.sha256,
      });
      await expect(
        catalog.uploadClaimedTranscriptArtifact(
          actor,
          claimed!.job.id,
          grant.uploadId,
          {
            attempt: claimed!.lease.attempt,
            type,
            objectKey: target.objectKey,
            contentType:
              type === "english-srt"
                ? "application/x-subrip"
                : "application/json",
            bytes,
            sha256: "0".repeat(64),
          },
        ),
      ).rejects.toMatchObject({ statusCode: 400 });
    }
    const transcriptVersionId = randomUUID();
    const manifest: TranscriptManifest = {
      schemaVersion: 1,
      id: transcriptVersionId,
      projectId: project.id,
      catalogVideoId: item.catalogVideoId!,
      videoId: "M7lc1UVf-VE",
      lineageId,
      version: 1,
      sourceLanguage: "en",
      targetLanguage: "en",
      timingPrecision: "cue",
      provider: "fixture",
      normalizationSchemaVersion: 1,
      jobId: claimed!.job.id,
      createdBy: actor.userId,
      createdAt: new Date().toISOString(),
      ...(claimedPayload.languageDecision
        ? { languageDecision: claimedPayload.languageDecision }
        : {}),
      artifacts: storedArtifacts,
    };
    const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
    const manifestTarget = grant.targets.find(
      (candidate) => candidate.type === "manifest",
    )!;
    const manifestStored = await store.put({
      key: manifestTarget.objectKey,
      bytes: manifestBytes,
      contentType: "application/json",
      sha256: digest(manifestBytes),
    });
    const finalized = await catalog.finalizeTranscript(
      actor,
      {
        uploadId: grant.uploadId,
        idempotencyKey: `finalize:${transcriptVersionId}`,
        manifest: {
          type: "manifest",
          objectKey: manifestStored.key,
          objectVersionId: manifestStored.versionId,
          byteSize: manifestBytes.byteLength,
          sha256: manifestStored.sha256,
        },
      },
      { jobId: claimed!.job.id, attempt: claimed!.lease.attempt },
    );

    expect(finalized.transcriptVersionId).toBe(transcriptVersionId);
    const batch = await catalog.getTranscriptionBatch(
      actor,
      project.id,
      created.batch.id,
    );
    expect(batch.items[0]).toMatchObject({
      state: "ready_for_review",
      activeTranscriptVersionId: transcriptVersionId,
      reviewStatus: "unreviewed",
    });
    expect(
      await catalog.claimTranscriptionJob(actor, "local", 120),
    ).toBeUndefined();
    await expect(
      catalog.heartbeatTranscriptionJob(
        actor,
        claimed!.job.id,
        claimed!.lease.attempt,
        120,
        "uploading",
      ),
    ).rejects.toMatchObject({ statusCode: 403 });

    const readyItem = batch.items[0]!;
    expect(readyItem.version).toBeGreaterThan(item.version);
    const snapshot = async () => ({
      batch: await catalog.getTranscriptionBatch(
        actor,
        project.id,
        created.batch.id,
      ),
      inbox: await catalog.listReviewInbox(actor, project.id),
      job: (
        await database.query("SELECT * FROM jobs WHERE id = $1", [item.jobId])
      ).rows,
      transcript: (
        await database.query(
          "SELECT * FROM transcript_versions WHERE id = $1",
          [transcriptVersionId],
        )
      ).rows,
      link: (
        await database.query(
          "SELECT * FROM project_videos WHERE project_id = $1 AND video_id = $2",
          [project.id, item.catalogVideoId],
        )
      ).rows,
      receipts: (
        await database.query(
          "SELECT * FROM transcription_batch_item_cancel_commands WHERE item_id = $1",
          [item.id],
        )
      ).rows,
      requests: (
        await database.query(
          "SELECT * FROM transcription_job_cancel_requests WHERE job_id = $1",
          [item.jobId],
        )
      ).rows,
    });
    const beforeCancel = await snapshot();
    expect(beforeCancel.inbox.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: readyItem.id })]),
    );
    for (const expectedVersion of [item.version, readyItem.version]) {
      await expect(
        catalog.cancelTranscriptionBatchItem(
          actor,
          project.id,
          created.batch.id,
          item.id,
          {
            idempotencyKey: `ready-cancel-${expectedVersion}`,
            expectedVersion,
          },
        ),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(await snapshot()).toEqual(beforeCancel);
    }

    const mixed = await catalog.createTranscriptionBatch(actor, {
      projectId: project.id,
      name: "Mixed cancellation fixture",
      options: created.batch,
      items: ["M7lc1UVf-VE", "MixedFail01", "MixedWait01"].map(
        (youtubeVideoId, inputIndex) => ({
          inputIndex,
          input: `https://youtu.be/${youtubeVideoId}`,
          status: "ready" as const,
          processingNeed: "transcription" as const,
          youtubeVideoId,
          canonicalUrl: `https://www.youtube.com/watch?v=${youtubeVideoId}`,
          title: youtubeVideoId,
          sourceLanguage: "en",
        }),
      ),
    });
    const mixedClaim = await catalog.claimTranscriptionJob(actor, "local", 120);
    expect(mixedClaim).toBeDefined();
    await catalog.failTranscriptionJob(actor, mixedClaim!.job.id, {
      attempt: mixedClaim!.lease.attempt,
      code: "fixture_failure",
      message: "Keep this failure.",
      retryable: true,
    });
    const mixedBefore = await catalog.getTranscriptionBatch(
      actor,
      project.id,
      mixed.batch.id,
    );
    expect(mixedBefore.progress).toMatchObject({
      readyForReview: 1,
      failed: 1,
      queued: 1,
    });
    const preserved = mixedBefore.items.filter((row) => row.state !== "queued");
    const mixedInbox = await catalog.listReviewInbox(actor, project.id);
    const failedJob = (
      await database.query("SELECT * FROM jobs WHERE id = $1", [
        mixedClaim!.job.id,
      ])
    ).rows;
    const mixedAfter = await catalog.controlTranscriptionBatch(
      actor,
      project.id,
      mixed.batch.id,
      {
        action: "cancel_all",
        expectedVersion: mixedBefore.batch.version,
      },
    );
    expect(
      mixedAfter.progress,
      "bulk cancellation must preserve ready and failed counts",
    ).toMatchObject({
      readyForReview: 1,
      failed: 1,
      canceled: 1,
      queued: 0,
    });
    expect(mixedAfter.items.filter((row) => row.state !== "canceled")).toEqual(
      preserved,
    );
    expect(await catalog.listReviewInbox(actor, project.id)).toEqual(
      mixedInbox,
    );
    expect(
      (
        await database.query("SELECT * FROM jobs WHERE id = $1", [
          mixedClaim!.job.id,
        ])
      ).rows,
    ).toEqual(failedJob);
    await expect(
      catalog.archiveTranscriptionBatch(actor, project.id, mixed.batch.id, {
        idempotencyKey: "archive-mixed",
        expectedVersion: mixedAfter.batch.version,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    const revisionBatch = await catalog.createTranscriptionBatch(actor, {
      projectId: project.id,
      name: "Worker caption revision",
      options: {
        targetLanguage: "en",
        transcriptionProfile: "caption-revision",
        sourcePolicy: "force-generate",
        executionLocation: "local",
        priority: "normal",
      },
      items: [
        {
          inputIndex: 0,
          input: "https://youtu.be/M7lc1UVf-VE",
          status: "ready",
          processingNeed: "transcription",
          youtubeVideoId: "M7lc1UVf-VE",
          canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
          title: "Fixture video",
          sourceLanguage: "en",
        },
      ],
    });
    const revisionClaim = await catalog.claimTranscriptionJob(
      actor,
      "local",
      120,
    );
    expect(revisionClaim?.job.id).toBe(revisionBatch.items[0]?.jobId);
    const revisionGrant = await catalog.createClaimedTranscriptUpload(
      actor,
      revisionClaim!.job.id,
      revisionClaim!.lease.attempt,
      {
        lineageId,
        version: 1,
        artifactTypes: ["english-normalized", "english-srt"],
      },
    );
    expect(revisionGrant.version).toBe(2);
    expect(
      revisionGrant.targets.every((target) =>
        target.objectKey.includes(`/v${revisionGrant.version}/`),
      ),
    ).toBe(true);
  });
});

describe("claimed cloud translation source", () => {
  it("persists consent and reloads only the exact versioned upload bytes", async () => {
    const database = await createCatalogTestDatabase();
    const store = new MemoryTranscriptObjectStore();
    const catalog = new SharedProjectCatalog(database, store);
    const actor: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:translation-owner",
    };
    await catalog.registerUser(actor, "Translation owner");
    const project = await catalog.createProject(actor, {
      name: "Translation project",
    });
    await confirmRightsBasis(catalog, actor, project.id);
    const projectVideo = await catalog.addVideo(actor, project.id, {
      youtubeVideoId: "Romanian001",
      canonicalUrl: "https://www.youtube.com/watch?v=Romanian001",
      title: "Romanian fixture",
      sourceLanguage: "ro",
    });
    await catalog.confirmProjectVideoLanguageDecision(
      actor,
      project.id,
      projectVideo.id,
      {
        idempotencyKey: "confirm-ro-v1",
        expectedDecisionVersion: 0,
        resolvedLanguage: "ro",
        basis: "user_confirmation",
      },
    );
    await allowFixturePaidTranslation(database, catalog, actor, project.id);
    const consent = {
      provider: "amazon-translate" as const,
      disclosureVersion: 1 as const,
      transcriptTextTransferAccepted: true as const,
    };
    const transcriptionExecutionPolicy = {
      schemaVersion: 1 as const,
      execution: "local" as const,
      fallback: "local" as const,
    };
    const created = await catalog.createTranscriptionBatch(actor, {
      projectId: project.id,
      name: "Consented batch",
      acceptedEstimateMicros: 1_000_000,
      options: {
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy: "prefer-existing",
        executionLocation: "local",
        priority: "normal",
        transcriptionExecutionPolicy,
        translationConsent: consent,
      },
      items: [
        {
          inputIndex: 0,
          input: "https://youtu.be/Romanian001",
          status: "ready",
          processingNeed: "transcription",
          youtubeVideoId: "Romanian001",
          canonicalUrl: "https://www.youtube.com/watch?v=Romanian001",
          title: "Romanian fixture",
          sourceLanguage: "ro",
          durationMs: 1_000,
        },
      ],
    });
    expect(created.batch.translationConsent).toEqual(consent);
    expect(created.batch.transcriptionExecutionPolicy).toEqual(
      transcriptionExecutionPolicy,
    );
    const claimed = (await catalog.claimTranscriptionJob(actor, "local", 120))!;
    const claimedPayload = TranscriptionJobPayloadSchema.parse(
      claimed.job.payload,
    );
    expect(claimed.job.payload).toMatchObject({
      translationConsent: consent,
      transcriptionExecutionPolicy,
    });
    const grant = await catalog.createClaimedTranscriptUpload(
      actor,
      claimed.job.id,
      claimed.lease.attempt,
      {
        lineageId: randomUUID(),
        version: 1,
        artifactTypes: [
          "original-normalized",
          "original-srt",
          "english-normalized",
          "english-srt",
        ],
      },
    );
    const source: NormalizedTranscript = {
      track: {
        id: randomUUID(),
        videoId: "Romanian001",
        language: "ro",
        kind: "original",
        source: "generated",
        provider: "fixture",
        timingPrecision: "cue",
        schemaVersion: 1,
        contentSha256: "a".repeat(64),
        version: 1,
      },
      segments: [
        {
          id: randomUUID(),
          trackId: "placeholder",
          ordinal: 0,
          startMs: 0,
          endMs: 1_000,
          text: "Bună ziua",
        },
      ],
      tokens: [],
    };
    source.segments[0]!.trackId = source.track.id;
    const bytes = new TextEncoder().encode(JSON.stringify(source));
    const target = grant.targets.find(
      (candidate) => candidate.type === "original-normalized",
    )!;
    const stored = await store.put({
      key: target.objectKey,
      bytes,
      contentType: "application/json",
      sha256: digest(bytes),
    });
    const descriptor = {
      type: "original-normalized" as const,
      objectKey: stored.key,
      objectVersionId: stored.versionId,
      byteSize: bytes.byteLength,
      sha256: stored.sha256,
    };

    await expect(
      catalog.loadClaimedTranscriptTranslationSource(actor, claimed.job.id, {
        attempt: claimed.lease.attempt,
        consent,
        uploadId: grant.uploadId,
        sourceArtifact: { ...descriptor, sha256: "b".repeat(64) },
        targetLanguage: "en",
      }),
    ).rejects.toMatchObject({ code: "transcript_integrity_failed" });
    await expect(
      catalog.loadClaimedTranscriptTranslationSource(actor, claimed.job.id, {
        attempt: claimed.lease.attempt,
        consent,
        uploadId: grant.uploadId,
        sourceArtifact: descriptor,
        targetLanguage: "en",
      }),
    ).resolves.toEqual(source);

    const translated: NormalizedTranscript = {
      track: {
        ...source.track,
        id: randomUUID(),
        language: "en",
        kind: "english",
        source: "translated",
        provider: "amazon-translate",
        sourceTrackId: source.track.id,
        contentSha256: "d".repeat(64),
      },
      segments: source.segments.map((segment) => ({
        ...segment,
        id: randomUUID(),
        trackId: "placeholder",
        text: "Hello",
      })),
      tokens: [],
    };
    translated.segments[0]!.trackId = translated.track.id;
    const subtitleBytes = new TextEncoder().encode(
      "1\n00:00:00,000 --> 00:00:01,000\nHello\n",
    );
    const published = await catalog.publishClaimedTranscriptTranslation(
      actor,
      claimed.job.id,
      {
        attempt: claimed.lease.attempt,
        consent,
        uploadId: grant.uploadId,
        sourceArtifact: descriptor,
        targetLanguage: "en",
        transcript: translated,
        subtitleBytes,
      },
    );
    expect(published.transcript).toEqual(translated);
    await expect(
      catalog.getClaimedTranscriptTranslationPublication(
        actor,
        claimed.job.id,
        {
          attempt: claimed.lease.attempt,
          uploadId: grant.uploadId,
          sourceArtifact: descriptor,
          targetLanguage: "en",
        },
      ),
    ).resolves.toEqual(published);

    const originalSrtBytes = new TextEncoder().encode(
      "1\n00:00:00,000 --> 00:00:01,000\nBună ziua\n",
    );
    const originalSrtTarget = grant.targets.find(
      (candidate) => candidate.type === "original-srt",
    )!;
    const originalSrtStored = await store.put({
      key: originalSrtTarget.objectKey,
      bytes: originalSrtBytes,
      contentType: "application/x-subrip",
      sha256: digest(originalSrtBytes),
    });
    const originalSrtArtifact = {
      type: "original-srt" as const,
      objectKey: originalSrtStored.key,
      objectVersionId: originalSrtStored.versionId,
      byteSize: originalSrtBytes.byteLength,
      sha256: originalSrtStored.sha256,
    };
    const manifestBase: TranscriptManifest = {
      schemaVersion: 1,
      id: randomUUID(),
      projectId: project.id,
      catalogVideoId: created.items[0]!.catalogVideoId!,
      videoId: "Romanian001",
      lineageId: grant.lineageId,
      version: 1,
      sourceLanguage: "ro",
      targetLanguage: "en",
      timingPrecision: "cue",
      provider: "fixture",
      normalizationSchemaVersion: 1,
      jobId: claimed.job.id,
      createdBy: actor.userId,
      createdAt: new Date().toISOString(),
      ...(claimedPayload.languageDecision
        ? { languageDecision: claimedPayload.languageDecision }
        : {}),
      artifacts: [
        descriptor,
        originalSrtArtifact,
        published.normalizedArtifact,
        published.subtitleArtifact,
      ],
    };
    const putManifest = async (manifest: TranscriptManifest) => {
      const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
      const manifestTarget = grant.targets.find(
        (candidate) => candidate.type === "manifest",
      )!;
      const storedManifest = await store.put({
        key: manifestTarget.objectKey,
        bytes: manifestBytes,
        contentType: "application/json",
        sha256: digest(manifestBytes),
      });
      return {
        type: "manifest" as const,
        objectKey: storedManifest.key,
        objectVersionId: storedManifest.versionId,
        byteSize: manifestBytes.byteLength,
        sha256: storedManifest.sha256,
      };
    };
    const tamperedManifest = {
      ...manifestBase,
      artifacts: manifestBase.artifacts.map((artifact) =>
        artifact.type === "english-normalized"
          ? { ...artifact, sha256: "f".repeat(64) }
          : artifact,
      ),
    } satisfies TranscriptManifest;
    await expect(
      catalog.finalizeTranscript(
        actor,
        {
          uploadId: grant.uploadId,
          idempotencyKey: `finalize:${manifestBase.id}`,
          manifest: await putManifest({
            ...manifestBase,
            sourceLanguage: "ko",
          }),
        },
        { jobId: claimed.job.id, attempt: claimed.lease.attempt },
      ),
    ).rejects.toThrow("confirmed job decision");
    await expect(
      catalog.finalizeTranscript(
        actor,
        {
          uploadId: grant.uploadId,
          idempotencyKey: `finalize:${manifestBase.id}`,
          manifest: await putManifest(tamperedManifest),
        },
        { jobId: claimed.job.id, attempt: claimed.lease.attempt },
      ),
    ).rejects.toThrow("server-produced result");
    await expect(
      catalog.finalizeTranscript(
        actor,
        {
          uploadId: grant.uploadId,
          idempotencyKey: `finalize:${manifestBase.id}`,
          manifest: await putManifest({
            ...manifestBase,
            provider: "forged-provider",
          }),
        },
        { jobId: claimed.job.id, attempt: claimed.lease.attempt },
      ),
    ).rejects.toThrow("manifest metadata");
    await expect(
      catalog.finalizeTranscript(
        actor,
        {
          uploadId: grant.uploadId,
          idempotencyKey: `finalize:${manifestBase.id}`,
          manifest: await putManifest(manifestBase),
        },
        { jobId: claimed.job.id, attempt: claimed.lease.attempt },
      ),
    ).resolves.toMatchObject({ transcriptVersionId: manifestBase.id });
  });
});

const editingSettings = {
  container: "mp4" as const,
  videoCodec: "h264" as const,
  videoRateControl: { mode: "crf" as const, value: 20 },
  maxWidth: 1_920,
  frameRate: "source" as const,
  audioCodec: "aac" as const,
  audioKilobitsPerSecond: 192,
  omitSubtitleFilesForConfirmedEnglish: false,
  embedEnglishSubtitleTrack: false,
};

describe("versioned export preset catalogs", () => {
  it("keeps personal revisions/defaults fixed and replays durable receipts after CAS advances", async () => {
    const database = await createCatalogTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const actor: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:preset-owner",
    };
    await catalog.registerUser(actor, "Preset owner");
    const createInput = {
      idempotencyKey: "personal-create-1",
      name: "Editing Personal",
      description: "My standard export",
      settings: editingSettings,
    };
    const created = await catalog.createPersonalExportPreset(
      actor,
      createInput,
    );
    expect(
      await catalog.createPersonalExportPreset(actor, createInput),
    ).toEqual(created);
    const revised = await catalog.revisePersonalExportPreset(actor, {
      idempotencyKey: "personal-revise-1",
      presetId: created.id,
      expectedEntityVersion: 1,
      name: "Editing Personal",
      description: "A newer immutable revision",
      settings: { ...editingSettings, maxWidth: 1_280 },
    });
    expect(revised).toMatchObject({ currentVersion: 2, entityVersion: 2 });
    expect(
      await catalog.createPersonalExportPreset(actor, createInput),
    ).toEqual(created);
    const fixedDefault = await catalog.setPersonalExportPresetDefault(actor, {
      idempotencyKey: "personal-default-1",
      expectedEntityVersion: 0,
      presetId: created.id,
      presetVersion: 1,
    });
    await catalog.revisePersonalExportPreset(actor, {
      idempotencyKey: "personal-revise-2",
      presetId: created.id,
      expectedEntityVersion: 2,
      name: "Editing Personal",
      description: "Third revision",
      settings: { ...editingSettings, maxWidth: 960 },
    });
    expect(
      await catalog.revisePersonalExportPreset(actor, {
        idempotencyKey: "personal-revise-1",
        presetId: created.id,
        expectedEntityVersion: 1,
        name: "Editing Personal",
        description: "A newer immutable revision",
        settings: { ...editingSettings, maxWidth: 1_280 },
      }),
    ).toEqual(revised);
    expect(
      await catalog.setPersonalExportPresetDefault(actor, {
        idempotencyKey: "personal-default-1",
        expectedEntityVersion: 0,
        presetId: created.id,
        presetVersion: 1,
      }),
    ).toEqual(fixedDefault);
    const discovered = await catalog.listPersonalExportPresets(actor);
    expect(discovered.presets[0]).toMatchObject({
      currentVersion: 3,
      current: { settings: { maxWidth: 960 } },
    });
    expect(discovered.default).toMatchObject({
      presetVersion: 1,
      snapshot: { settings: { maxWidth: 1_920 } },
    });
    await expect(
      catalog.createPersonalExportPreset(actor, {
        ...createInput,
        name: "Different command",
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect(
      Number(
        (
          await database.query<{ count: string }>(
            "SELECT count(*) FROM sync_events",
          )
        ).rows[0]!.count,
      ),
    ).toBe(0);
  });

  it("keeps a queued export's resolved settings stable after its project default advances", async () => {
    const database = await createCatalogTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const owner = fixtureActor("queued-export-settings-owner");
    await catalog.registerUser(owner, "Queued export settings owner");
    const project = await catalog.createProject(owner, {
      name: "Queued export settings project",
    });
    await confirmRightsBasis(catalog, owner, project.id);
    const [clip] = await createBatchClips(catalog, owner, project.id, 1);
    const preset = await catalog.createProjectExportPreset(owner, project.id, {
      idempotencyKey: "queued-export-preset-v1",
      name: "Queued export default",
      description: "Initial default",
      settings: editingSettings,
    });
    await catalog.setProjectExportPresetDefault(owner, project.id, {
      idempotencyKey: "queued-export-default-v1",
      expectedEntityVersion: 0,
      presetId: preset.id,
      presetVersion: 1,
    });
    const selection = { base: "context_default" as const, overrides: {} };
    const previewV1 = await catalog.previewProjectExportSettings(
      owner,
      project.id,
      { sourceLanguageClass: "confirmed_english", selection },
    );
    const command = {
      idempotencyKey: "queued-export-request-v1",
      sourceLanguageClass: "confirmed_english" as const,
      settingsSelection: selection,
      expectedResolutionFingerprint: previewV1.snapshot.resolutionFingerprint!,
      sourceRights: sourceRightsForVideo(clip!.video.youtubeVideoId),
    };
    const queued = await catalog.createClipExport(
      owner,
      project.id,
      clip!.id,
      command,
    );
    const originalSnapshot = queued.resolvedSettingsSnapshot!;
    expect(queued).toMatchObject({ state: "queued" });
    expect(originalSnapshot).toMatchObject({
      context: "logged",
      base: "context_default",
      contextDefault: {
        presetId: preset.id,
        presetVersion: 1,
        settings: editingSettings,
      },
      resolutionFingerprint: previewV1.snapshot.resolutionFingerprint,
    });

    const revised = await catalog.reviseProjectExportPreset(owner, project.id, {
      idempotencyKey: "queued-export-preset-v2",
      presetId: preset.id,
      expectedEntityVersion: 1,
      name: "Queued export default",
      description: "Revised default",
      settings: { ...editingSettings, maxWidth: 1_280 },
    });
    await catalog.setProjectExportPresetDefault(owner, project.id, {
      idempotencyKey: "queued-export-default-v2",
      expectedEntityVersion: 1,
      presetId: preset.id,
      presetVersion: revised.currentVersion,
    });
    const previewV2 = await catalog.previewProjectExportSettings(
      owner,
      project.id,
      { sourceLanguageClass: "confirmed_english", selection },
    );
    expect(previewV2.snapshot).toMatchObject({
      contextDefault: {
        presetId: preset.id,
        presetVersion: 2,
        settings: { maxWidth: 1_280 },
      },
    });
    expect(previewV2.snapshot.resolutionFingerprint).not.toBe(
      originalSnapshot.resolutionFingerprint,
    );

    const replayed = await catalog.createClipExport(
      owner,
      project.id,
      clip!.id,
      { ...command, requestOrigin: "authoring_build" },
    );
    expect(replayed).toEqual(queued);
    expect(replayed.requestOrigin).toBe("selection_action");
    expect(replayed.resolvedSettingsSnapshot).toEqual(originalSnapshot);
    expect(replayed.resolvedSettingsSnapshot!.resolutionFingerprint).toBe(
      originalSnapshot.resolutionFingerprint,
    );
    await expect(
      catalog.createClipExport(owner, project.id, clip!.id, {
        ...command,
        idempotencyKey: "queued-export-wrong-source",
        sourceRights: sourceRightsForVideo("different-youtube-video"),
      }),
    ).rejects.toMatchObject({ statusCode: 422 });
    const persisted = await database.query<{
      request_snapshot: ExportRequest["resolvedSettingsSnapshot"];
      job_snapshot: ExportRequest["resolvedSettingsSnapshot"];
    }>(
      `SELECT er.resolved_settings_snapshot AS request_snapshot,
              j.payload->'resolvedSettingsSnapshot' AS job_snapshot
       FROM export_requests er
       JOIN jobs j ON j.id = er.job_id
       WHERE er.id = $1`,
      [queued.id],
    );
    expect(persisted.rows[0]!.request_snapshot).toEqual(originalSnapshot);
    expect(persisted.rows[0]!.job_snapshot).toEqual(originalSnapshot);
    expect(persisted.rows[0]!.job_snapshot!.resolutionFingerprint).toBe(
      originalSnapshot.resolutionFingerprint,
    );
  });

  it("authorizes project discovery/writes and never exposes another member's personal presets", async () => {
    const database = await createCatalogTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const owner: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:project-preset-owner",
    };
    const viewer: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:project-preset-viewer",
    };
    const outsider: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:project-preset-outsider",
    };
    await catalog.registerUser(owner, "Owner");
    await catalog.registerUser(viewer, "Viewer");
    await catalog.registerUser(outsider, "Outsider");
    const project = await catalog.createProject(owner, {
      name: "Preset project",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      viewer.userId,
      "viewer",
    );
    await catalog.createPersonalExportPreset(owner, {
      idempotencyKey: "owner-personal",
      name: "Owner private",
      description: "Must not leak",
      settings: editingSettings,
    });
    const projectPreset = await catalog.createProjectExportPreset(
      owner,
      project.id,
      {
        idempotencyKey: "project-create",
        name: "Project Editing",
        description: "Shared",
        settings: editingSettings,
      },
    );
    await catalog.setProjectExportPresetDefault(owner, project.id, {
      idempotencyKey: "project-default",
      expectedEntityVersion: 0,
      presetId: projectPreset.id,
      presetVersion: 1,
    });
    const viewerDiscovery = await catalog.listProjectExportPresets(
      viewer,
      project.id,
    );
    expect(viewerDiscovery.projectPresets).toHaveLength(1);
    expect(viewerDiscovery.personalPresets).toEqual([]);
    expect(viewerDiscovery.projectDefault?.snapshot.name).toBe(
      "Project Editing",
    );
    await expect(
      catalog.createProjectExportPreset(viewer, project.id, {
        idempotencyKey: "viewer-write",
        name: "Forbidden",
        description: "",
        settings: editingSettings,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      catalog.listProjectExportPresets(outsider, project.id),
    ).rejects.toMatchObject({ statusCode: 403 });
    const events = await database.query<{
      event_type: string;
      payload: Record<string, unknown>;
    }>(
      `SELECT event_type, payload FROM sync_events
       WHERE project_id = $1 AND event_type LIKE 'export_preset.%'
       ORDER BY sequence`,
      [project.id],
    );
    expect(events.rows.map((row) => row.event_type)).toEqual([
      "export_preset.created",
      "export_preset.default_set",
    ]);
    expect(JSON.stringify(events.rows)).not.toContain("Owner private");
  });
});

describe("registered local export workers", () => {
  it("keeps immutable epochs, bounded owner heartbeats, revocation, and project-authorized availability", async () => {
    const database = await createCatalogTestDatabase();
    let now = new Date("2026-08-20T12:00:00.000Z");
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
      () => now,
    );
    const owner: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:registered-worker-owner",
    };
    const collaborator: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:registered-worker-collaborator",
    };
    const outsider: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:registered-worker-outsider",
    };
    for (const [actor, name] of [
      [owner, "Owner"],
      [collaborator, "Collaborator"],
      [outsider, "Outsider"],
    ] as const) {
      await catalog.registerUser(actor, name);
    }
    const project = await catalog.createProject(owner, {
      name: "Worker project",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      collaborator.userId,
      "viewer",
    );
    const advertisement = currentExportWorkerAdvertisement({
      ffmpegVersion: "8.1.2",
      encoders: ["libx264", "libx265", "prores_ks", "mov_text", "srt"],
      muxers: ["mp4", "matroska", "mov"],
      filters: ["scale", "fps"],
    });
    const workerId = randomUUID();
    const registration = { workerId, epoch: 1, ...advertisement };
    const registered = await catalog.registerExportWorker(owner, registration);
    expect(registered).toMatchObject({ id: workerId, epoch: 1 });
    expect(registered).not.toHaveProperty("ownerUserId");
    expect(await catalog.registerExportWorker(owner, registration)).toEqual(
      registered,
    );
    const unsupportedCapability = {
      ...advertisement.capability,
      profileVersion: advertisement.capability.profileVersion + 1,
    };
    await expect(
      catalog.registerExportWorker(owner, {
        ...registration,
        capability: unsupportedCapability,
        advertisementFingerprint: exportWorkerAdvertisementFingerprint({
          capability: unsupportedCapability,
          installedCapabilities: advertisement.installedCapabilities,
        }),
      }),
    ).rejects.toMatchObject({ statusCode: 422 });
    await expect(
      catalog.registerExportWorker(outsider, registration),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      catalog.registerExportWorker(owner, {
        ...registration,
        installedCapabilities: {
          ...advertisement.installedCapabilities,
          availableRendererIds: ["h264_mp4"],
          unavailableRendererIds: ["hevc_mkv", "prores_mov"],
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422 });
    const changedSummary = {
      ...advertisement.installedCapabilities,
      availableRendererIds: ["h264_mp4"],
      unavailableRendererIds: ["hevc_mkv", "prores_mov"],
    } satisfies typeof advertisement.installedCapabilities;
    const changed = {
      ...registration,
      installedCapabilities: changedSummary,
      advertisementFingerprint: exportWorkerAdvertisementFingerprint({
        capability: advertisement.capability,
        installedCapabilities: changedSummary,
      }),
    };
    await expect(
      catalog.registerExportWorker(owner, changed),
    ).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(
      catalog.heartbeatExportWorker(outsider, { workerId, epoch: 1 }),
    ).rejects.toMatchObject({ statusCode: 403 });
    now = new Date("2026-08-20T12:00:30.000Z");
    const heartbeat = await catalog.heartbeatExportWorker(owner, {
      workerId,
      epoch: 1,
    });
    expect(heartbeat.heartbeatAt).toBe(now.toISOString());
    expect(heartbeat.installedCapabilities).toEqual(
      advertisement.installedCapabilities,
    );
    const availabilityRequest = {
      capability: advertisement.capability,
      rendererId: "h264_mp4" as const,
    };
    expect(
      await catalog.compatibleExportWorkerAvailability(
        collaborator,
        project.id,
        availabilityRequest,
      ),
    ).toEqual({ compatible: true, availableWorkerCount: 1 });
    expect(
      await catalog.compatibleExportWorkerAvailability(
        collaborator,
        project.id,
        {
          ...availabilityRequest,
          capability: {
            ...advertisement.capability,
            profileVersion: advertisement.capability.profileVersion + 1,
          },
        },
      ),
    ).toEqual({ compatible: false, availableWorkerCount: 0 });
    await catalog.registerExportWorker(outsider, {
      ...registration,
      workerId: randomUUID(),
    });
    expect(
      await catalog.compatibleExportWorkerAvailability(
        collaborator,
        project.id,
        availabilityRequest,
      ),
    ).toEqual({ compatible: true, availableWorkerCount: 1 });
    await expect(
      catalog.compatibleExportWorkerAvailability(
        outsider,
        project.id,
        availabilityRequest,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(
      await catalog.compatibleExportWorkerAvailability(
        collaborator,
        project.id,
        {
          ...availabilityRequest,
          rendererId: "hevc_mkv",
        },
      ),
    ).toEqual({ compatible: true, availableWorkerCount: 1 });
    await catalog.revokeExportWorker(owner, { workerId, epoch: 1 });
    expect(
      await catalog.compatibleExportWorkerAvailability(
        collaborator,
        project.id,
        availabilityRequest,
      ),
    ).toEqual({ compatible: false, availableWorkerCount: 0 });
    await expect(
      catalog.registerExportWorker(owner, registration),
    ).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(
      await catalog.registerExportWorker(owner, { ...changed, epoch: 2 }),
    ).toMatchObject({ id: workerId, epoch: 2 });
    await expect(
      catalog.registerExportWorker(outsider, { ...changed, epoch: 3 }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(
      await catalog.compatibleExportWorkerAvailability(
        collaborator,
        project.id,
        {
          ...availabilityRequest,
          rendererId: "hevc_mkv",
        },
      ),
    ).toEqual({ compatible: false, availableWorkerCount: 0 });
    now = new Date("2026-08-20T12:02:00.000Z");
    await expect(
      catalog.heartbeatExportWorker(owner, { workerId, epoch: 2 }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      await catalog.compatibleExportWorkerAvailability(
        collaborator,
        project.id,
        availabilityRequest,
      ),
    ).toEqual({ compatible: false, availableWorkerCount: 0 });
  });
});

describe("logged export delivery", () => {
  it("dispatches Desktop Library exports only to their requesting worker and shares web exports", async () => {
    const database = await createCatalogTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
      () => new Date("2026-08-20T12:00:00.000Z"),
    );
    const owner = fixtureActor("target-worker-owner");
    const collaborator = fixtureActor("target-worker-collaborator");
    await catalog.registerUser(owner, "Requesting owner");
    await catalog.registerUser(collaborator, "Export collaborator");
    const advertisement = currentExportWorkerAdvertisement({
      ffmpegVersion: "8.1.2",
      encoders: ["libx264", "mov_text"],
      muxers: ["mp4"],
      filters: ["scale", "fps"],
    });
    const register = async (actor: typeof owner) => {
      const workerId = randomUUID();
      await catalog.registerExportWorker(actor, {
        workerId,
        epoch: 1,
        ...advertisement,
      });
      return { workerId, workerEpoch: 1 };
    };
    const desktop = await register(owner);
    const otherDesktop = await register(owner);
    const collaboratorDesktop = await register(collaborator);
    const { projectId, clipId, request } = await createLoggedExportFixture(
      catalog,
      owner,
      "bound",
      "h264",
      "confirmed_english",
      { targetWorkerId: desktop.workerId },
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      projectId,
      collaborator.userId,
      "researcher",
    );
    await expect(
      catalog.claimLoggedExportDelivery(collaborator, collaboratorDesktop),
    ).resolves.toEqual({});
    await expect(
      catalog.claimLoggedExportDelivery(owner, otherDesktop),
    ).resolves.toEqual({});
    await expect(
      createLoggedExportFromClip(
        catalog,
        owner,
        projectId,
        clipId,
        "foreign-worker",
        "h264",
        "confirmed_english",
        "clip_library",
        collaboratorDesktop.workerId,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      catalog.claimLoggedExportDelivery(owner, desktop),
    ).resolves.toMatchObject({
      delivery: { request: { id: request.id } },
    });

    const web = await createLoggedExportFixture(
      catalog,
      owner,
      "shared-web",
      "h264",
      "confirmed_english",
      {},
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      web.projectId,
      collaborator.userId,
      "researcher",
    );
    await expect(
      catalog.claimLoggedExportDelivery(collaborator, collaboratorDesktop),
    ).resolves.toMatchObject({
      delivery: { request: { id: web.request.id } },
    });
  });

  it("does not reserve or replay legacy queued work without exact source rights", async () => {
    const database = await createCatalogTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
      () => new Date("2026-08-20T12:00:00.000Z"),
    );
    const owner = fixtureActor("legacy-delivery-owner");
    await catalog.registerUser(owner, "Legacy delivery owner");
    const { request } = await createLoggedExportFixture(
      catalog,
      owner,
      "legacy-no-rights",
    );
    const advertisement = currentExportWorkerAdvertisement({
      ffmpegVersion: "8.1.2",
      encoders: ["libx264", "mov_text"],
      muxers: ["mp4"],
      filters: ["scale", "fps"],
    });
    const worker = { workerId: randomUUID(), epoch: 1, ...advertisement };
    await catalog.registerExportWorker(owner, worker);
    const reserved = await catalog.claimLoggedExportDelivery(owner, {
      workerId: worker.workerId,
      workerEpoch: worker.epoch,
    });
    expect(reserved.delivery?.request.id).toBe(request.id);

    // Simulate the nullable row shape retained for pre-M7-05 history after a
    // reservation was already written. The test database is disposable.
    await database.exec(
      "DROP TRIGGER export_requests_identity_snapshots_immutable ON export_requests",
    );
    await database.query(
      "UPDATE export_requests SET source_rights_snapshot = NULL WHERE id = $1",
      [request.id],
    );
    expect(
      await catalog.claimLoggedExportDelivery(owner, {
        workerId: worker.workerId,
        workerEpoch: worker.epoch,
      }),
    ).toEqual({});
  });

  it("atomically reserves once, accepts idempotently, and does not replay accepted work as a new claim", async () => {
    const database = await createCatalogTestDatabase();
    let now = new Date("2026-08-20T12:00:00.000Z");
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
      () => now,
    );
    const owner = fixtureActor("delivery-owner");
    const collaborator = fixtureActor("delivery-collaborator");
    await catalog.registerUser(owner, "Delivery owner");
    await catalog.registerUser(collaborator, "Delivery collaborator");
    const { projectId, request } = await createLoggedExportFixture(
      catalog,
      owner,
      "single",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      projectId,
      collaborator.userId,
      "researcher",
    );
    const advertisement = currentExportWorkerAdvertisement({
      ffmpegVersion: "8.1.2",
      encoders: ["libx264", "mov_text"],
      muxers: ["mp4"],
      filters: ["scale", "fps"],
    });
    const ownerWorker = { workerId: randomUUID(), epoch: 1, ...advertisement };
    const collaboratorWorker = {
      workerId: randomUUID(),
      epoch: 1,
      ...advertisement,
    };
    await catalog.registerExportWorker(owner, ownerWorker);
    await catalog.registerExportWorker(collaborator, collaboratorWorker);
    await expect(
      catalog.claimLoggedExportDelivery(collaborator, {
        workerId: ownerWorker.workerId,
        workerEpoch: 1,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      catalog.claimLoggedExportDelivery(owner, {
        workerId: ownerWorker.workerId,
        workerEpoch: 2,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    const revokedWorker = {
      workerId: randomUUID(),
      epoch: 1,
      ...advertisement,
    };
    await catalog.registerExportWorker(owner, revokedWorker);
    await catalog.revokeExportWorker(owner, {
      workerId: revokedWorker.workerId,
      epoch: 1,
    });
    await expect(
      catalog.claimLoggedExportDelivery(owner, {
        workerId: revokedWorker.workerId,
        workerEpoch: 1,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });

    const claims = await Promise.all([
      catalog.claimLoggedExportDelivery(owner, {
        workerId: ownerWorker.workerId,
        workerEpoch: 1,
      }),
      catalog.claimLoggedExportDelivery(collaborator, {
        workerId: collaboratorWorker.workerId,
        workerEpoch: 1,
      }),
    ]);
    const winning = claims.find((claim) => claim.delivery)?.delivery!;
    expect(claims.filter((claim) => claim.delivery)).toHaveLength(1);
    expect(winning.request).toEqual(request);
    expect(winning).not.toHaveProperty("ownerUserId");
    expect(JSON.stringify(winning)).not.toMatch(
      /\/private\/|presigned|credential/i,
    );
    const winningActor =
      winning.workerId === ownerWorker.workerId ? owner : collaborator;
    const otherActor = winningActor === owner ? collaborator : owner;
    await expect(
      catalog.acceptLoggedExportDelivery(otherActor, {
        workerId: winning.workerId,
        workerEpoch: winning.workerEpoch,
        deliveryId: winning.deliveryId,
        generation: winning.generation,
        reservationToken: winning.reservationToken,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      catalog.acceptLoggedExportDelivery(winningActor, {
        workerId: winning.workerId,
        workerEpoch: winning.workerEpoch + 1,
        deliveryId: winning.deliveryId,
        generation: winning.generation,
        reservationToken: winning.reservationToken,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    const accepted = await catalog.acceptLoggedExportDelivery(winningActor, {
      workerId: winning.workerId,
      workerEpoch: winning.workerEpoch,
      deliveryId: winning.deliveryId,
      generation: winning.generation,
      reservationToken: winning.reservationToken,
    });
    expect(accepted.status).toBe("accepted");
    expect(
      await catalog.acceptLoggedExportDelivery(winningActor, {
        workerId: winning.workerId,
        workerEpoch: winning.workerEpoch,
        deliveryId: winning.deliveryId,
        generation: winning.generation,
        reservationToken: winning.reservationToken,
      }),
    ).toEqual(accepted);
    now = new Date("2026-08-20T12:00:10.000Z");
    expect(
      await catalog.claimLoggedExportDelivery(winningActor, {
        workerId: winning.workerId,
        workerEpoch: winning.workerEpoch,
      }),
    ).toEqual({});
    expect(
      Number(
        (
          await database.query<{ count: string }>(
            "SELECT count(*)::text AS count FROM logged_export_deliveries",
          )
        ).rows[0]!.count,
      ),
    ).toBe(1);
    await catalog.revokeExportWorker(winningActor, {
      workerId: winning.workerId,
      epoch: winning.workerEpoch,
    });
    await expect(
      catalog.acceptLoggedExportDelivery(winningActor, {
        workerId: winning.workerId,
        workerEpoch: winning.workerEpoch,
        deliveryId: winning.deliveryId,
        generation: winning.generation,
        reservationToken: winning.reservationToken,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("uses one stable delivery ID with a new generation/token after expiry and rejects stale acceptance", async () => {
    const database = await createCatalogTestDatabase();
    let now = new Date("2026-08-20T12:00:00.000Z");
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
      () => now,
    );
    const owner = fixtureActor("redelivery-owner");
    const other = fixtureActor("redelivery-other");
    await catalog.registerUser(owner, "Redelivery owner");
    await catalog.registerUser(other, "Redelivery other");
    const { projectId } = await createLoggedExportFixture(
      catalog,
      owner,
      "redelivery",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      projectId,
      other.userId,
      "researcher",
    );
    const advertisement = currentExportWorkerAdvertisement({
      encoders: ["libx264", "mov_text"],
      muxers: ["mp4"],
      filters: ["scale", "fps"],
    });
    const firstWorker = { workerId: randomUUID(), epoch: 1, ...advertisement };
    const secondWorker = { workerId: randomUUID(), epoch: 1, ...advertisement };
    await catalog.registerExportWorker(owner, firstWorker);
    await catalog.registerExportWorker(other, secondWorker);
    const first = (
      await catalog.claimLoggedExportDelivery(owner, {
        workerId: firstWorker.workerId,
        workerEpoch: 1,
      })
    ).delivery!;
    now = new Date("2026-08-20T12:00:31.000Z");
    const second = (
      await catalog.claimLoggedExportDelivery(other, {
        workerId: secondWorker.workerId,
        workerEpoch: 1,
      })
    ).delivery!;
    expect(second.deliveryId).toBe(first.deliveryId);
    expect(second.generation).toBe(first.generation + 1);
    expect(second.reservationToken).not.toBe(first.reservationToken);
    await expect(
      catalog.acceptLoggedExportDelivery(owner, {
        workerId: first.workerId,
        workerEpoch: first.workerEpoch,
        deliveryId: first.deliveryId,
        generation: first.generation,
        reservationToken: first.reservationToken,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await database.query(
      "DELETE FROM project_members WHERE project_id = $1 AND user_id = $2",
      [projectId, other.userId],
    );
    await expect(
      catalog.acceptLoggedExportDelivery(other, {
        workerId: second.workerId,
        workerEpoch: second.workerEpoch,
        deliveryId: second.deliveryId,
        generation: second.generation,
        reservationToken: second.reservationToken,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      await catalog.claimLoggedExportDelivery(other, {
        workerId: second.workerId,
        workerEpoch: second.workerEpoch,
      }),
    ).toEqual({});
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      projectId,
      other.userId,
      "researcher",
    );
    expect(
      (
        await catalog.acceptLoggedExportDelivery(other, {
          workerId: second.workerId,
          workerEpoch: second.workerEpoch,
          deliveryId: second.deliveryId,
          generation: second.generation,
          reservationToken: second.reservationToken,
        })
      ).status,
    ).toBe("accepted");
    now = new Date("2026-08-20T12:01:01.000Z");
    await expect(
      catalog.claimLoggedExportDelivery(other, {
        workerId: secondWorker.workerId,
        workerEpoch: 1,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("finds a compatible request after more than one hundred older incompatible requests", async () => {
    const database = await createCatalogTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const owner = fixtureActor("fair-claim-owner");
    await catalog.registerUser(owner, "Fair claim owner");
    const fixture = await createLoggedExportFixture(
      catalog,
      owner,
      "incompatible-0",
      "hevc",
    );
    for (let index = 1; index <= 100; index += 1) {
      await createLoggedExportFromClip(
        catalog,
        owner,
        fixture.projectId,
        fixture.clipId,
        `incompatible-${index}`,
        "hevc",
      );
    }
    const advertisement = currentExportWorkerAdvertisement({
      encoders: ["libx264", "mov_text"],
      muxers: ["mp4"],
      filters: ["scale", "fps"],
    });
    const worker = { workerId: randomUUID(), epoch: 1, ...advertisement };
    await catalog.registerExportWorker(owner, worker);
    expect(
      await catalog.claimLoggedExportDelivery(owner, {
        workerId: worker.workerId,
        workerEpoch: 1,
      }),
    ).toEqual({});
    expect(
      (
        await database.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM logged_export_deliveries",
        )
      ).rows[0]!.count,
    ).toBe("0");
    expect(
      (
        await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM jobs
           WHERE kind = 'export' AND state = 'queued'`,
        )
      ).rows[0]!.count,
    ).toBe("101");
    const compatible = await createLoggedExportFromClip(
      catalog,
      owner,
      fixture.projectId,
      fixture.clipId,
      "compatible-last",
      "h264",
    );
    const claim = await catalog.claimLoggedExportDelivery(owner, {
      workerId: worker.workerId,
      workerEpoch: 1,
    });
    expect(claim.delivery?.request.id).toBe(compatible.id);
  });

  it("atomically reconciles one immutable success and replays it without another event or clip version", async () => {
    const fixture = await createAcceptedLoggedExportResultFixture();
    const command = reconcileSuccessCommand(fixture);
    const first = await fixture.catalog.reconcileLoggedExportSuccess(
      fixture.owner,
      command,
    );
    expect(first.result).toEqual(fixture.result);
    expect(first.resultFingerprint).toBe(sha256Fingerprint(fixture.result));
    const forbiddenCloudResultFields =
      /reservation_?token|owner_?user_?id|authorization|\/private\/|ffmpeg_?args|source_?identity/i;
    expect(JSON.stringify(first)).not.toMatch(forbiddenCloudResultFields);
    const persistedResultAndEvent = await fixture.database.query<
      Record<string, unknown>
    >(
      `SELECT result.*, event.payload AS event_payload
       FROM logged_export_success_results result
       JOIN sync_events event
         ON event.entity_id = $1
        AND event.event_type = 'clip_candidate.export_completed'
       WHERE result.export_request_id = $2`,
      [fixture.accepted.request.clipId, fixture.accepted.request.id],
    );
    expect(JSON.stringify(persistedResultAndEvent.rows[0])).not.toMatch(
      forbiddenCloudResultFields,
    );
    const afterFirst = await fixture.database.query<{
      state: string;
      export_status: string;
      version: number;
    }>(
      `SELECT j.state, c.export_status, c.version
       FROM jobs j
       JOIN export_requests er ON er.job_id = j.id
       JOIN clip_candidates c ON c.id = er.clip_id
       WHERE er.id = $1`,
      [fixture.accepted.request.id],
    );
    expect(afterFirst.rows[0]).toMatchObject({
      state: "complete",
      export_status: "complete",
    });
    const completedVersion = Number(afterFirst.rows[0]!.version);
    expect(
      await fixture.catalog.reconcileLoggedExportSuccess(
        fixture.owner,
        command,
      ),
    ).toEqual(first);
    const divergentResult: LoggedExportSuccessResult = {
      ...fixture.result,
      artifacts: fixture.result.artifacts.map((artifact, index) =>
        index === 0 ? { ...artifact, contentSha256: "9".repeat(64) } : artifact,
      ),
    };
    await expect(
      fixture.catalog.reconcileLoggedExportSuccess(fixture.owner, {
        ...command,
        result: divergentResult,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      (
        await fixture.database.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM logged_export_success_results",
        )
      ).rows[0]!.count,
    ).toBe("1");
    expect(
      (
        await fixture.database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM sync_events
           WHERE event_type = 'clip_candidate.export_completed'
             AND entity_id = $1`,
          [fixture.accepted.request.clipId],
        )
      ).rows[0]!.count,
    ).toBe("1");
    expect(
      Number(
        (
          await fixture.database.query<{ version: number }>(
            "SELECT version FROM clip_candidates WHERE id = $1",
            [fixture.accepted.request.clipId],
          )
        ).rows[0]!.version,
      ),
    ).toBe(completedVersion);
    expect(
      await fixture.catalog.getLoggedExportRequest(
        fixture.owner,
        fixture.accepted.request.projectId!,
        fixture.accepted.request.id,
      ),
    ).toMatchObject({
      state: "complete",
      resolvedExportBounds: fixture.result.resolvedExportBounds,
      finalArtifacts: fixture.result.artifacts,
    });
    await expect(
      fixture.database.query(
        `UPDATE logged_export_success_results
         SET result_fingerprint = $1 WHERE id = $2`,
        ["0".repeat(64), first.id],
      ),
    ).rejects.toThrow(/immutable/u);
    await expect(
      fixture.catalog.reconcileLoggedExportFailure(
        fixture.owner,
        reconcileFailureCommand(fixture),
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    const failureResult = loggedExportFailureFixture(fixture.accepted.request);
    await expect(
      fixture.database.query(
        `INSERT INTO logged_export_failure_results
           (id, export_request_id, delivery_id, delivery_generation,
            worker_id, worker_epoch, result_schema_version, result_json,
            result_fingerprint, reconciled_at)
         VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9)`,
        [
          randomUUID(),
          fixture.accepted.request.id,
          fixture.accepted.deliveryId,
          fixture.accepted.generation,
          fixture.accepted.workerId,
          fixture.accepted.workerEpoch,
          JSON.stringify(failureResult),
          sha256Fingerprint(failureResult),
          "2026-08-20T12:00:20.000Z",
        ],
      ),
    ).rejects.toThrow(/mutually exclusive/u);
  });

  it("derives bounded authorized artifact history from immutable M5 success IDs", async () => {
    const clock = { now: new Date("2026-08-20T12:00:00.000Z") };
    const fixture = await createAcceptedLoggedExportResultFixture(clock);
    const first = await fixture.catalog.reconcileLoggedExportSuccess(
      fixture.owner,
      reconcileSuccessCommand(fixture),
    );
    clock.now = new Date("2026-08-20T12:00:01.000Z");
    const secondRequest = await createLoggedExportFromClip(
      fixture.catalog,
      fixture.owner,
      fixture.accepted.request.projectId!,
      fixture.accepted.request.clipId!,
      "selection-action-reexport",
      "h264",
      "confirmed_english",
      "selection_action",
    );
    const reserved = (
      await fixture.catalog.claimLoggedExportDelivery(fixture.owner, {
        workerId: fixture.worker.workerId,
        workerEpoch: fixture.worker.epoch,
      })
    ).delivery!;
    const accepted = await fixture.catalog.acceptLoggedExportDelivery(
      fixture.owner,
      {
        workerId: fixture.worker.workerId,
        workerEpoch: fixture.worker.epoch,
        deliveryId: reserved.deliveryId,
        generation: reserved.generation,
        reservationToken: reserved.reservationToken,
      },
    );
    const second = await fixture.catalog.reconcileLoggedExportSuccess(
      fixture.owner,
      {
        workerId: accepted.workerId,
        workerEpoch: accepted.workerEpoch,
        deliveryId: accepted.deliveryId,
        generation: accepted.generation,
        reservationToken: accepted.reservationToken,
        result: loggedExportSuccessFixture(
          secondRequest,
          clock.now.toISOString(),
        ),
      },
    );

    const firstPage = await fixture.catalog.listArtifactVersionHistory(
      fixture.owner,
      secondRequest.projectId!,
      secondRequest.clipId!,
      { limit: 1 },
    );
    expect(firstPage).toMatchObject({
      nextCursor: second.id,
      versions: [
        {
          artifactVersionId: second.id,
          requestId: secondRequest.id,
          requestOrigin: "selection_action",
          manifest: { schemaVersion: "unknown" },
        },
      ],
    });
    const secondPage = await fixture.catalog.listArtifactVersionHistory(
      fixture.owner,
      secondRequest.projectId!,
      secondRequest.clipId!,
      { limit: 1, cursor: firstPage.nextCursor },
    );
    expect(secondPage).toMatchObject({
      versions: [
        {
          artifactVersionId: first.id,
          requestId: fixture.accepted.request.id,
          requestOrigin: "selection_action",
        },
      ],
    });
    expect(secondPage.nextCursor).toBeUndefined();
    const exactVersion = await fixture.catalog.getArtifactVersion(
      fixture.owner,
      secondRequest.projectId!,
      secondRequest.clipId!,
      second.id,
    );
    expect(exactVersion).toMatchObject({
      artifactVersionId: second.id,
      preset: secondRequest.preset,
      resolvedExportBounds: second.result.resolvedExportBounds,
      renderedMediaProvenance: second.result.renderedMediaProvenance,
      thumbnailProvenance: second.result.thumbnailProvenance,
    });
    const requirements = compatibilityRequirementsForVersion(exactVersion);
    await expect(
      fixture.catalog.resolveArtifactVersionCompatibility(
        fixture.owner,
        secondRequest.projectId!,
        secondRequest.clipId!,
        second.id,
        requirements,
      ),
    ).resolves.toMatchObject({
      state: "candidate",
      version: { artifactVersionId: second.id },
    });
    await expect(
      fixture.catalog.resolveArtifactVersionCompatibility(
        fixture.owner,
        secondRequest.projectId!,
        secondRequest.clipId!,
        second.id,
        {
          ...requirements,
          resolvedBounds: {
            ...requirements.resolvedBounds,
            endMs: requirements.resolvedBounds.endMs + 1,
          },
        },
      ),
    ).resolves.toEqual({
      state: "incompatible",
      artifactVersionId: second.id,
    });
    expect(
      JSON.stringify([...firstPage.versions, ...secondPage.versions]),
    ).not.toMatch(/localPath|filename|reservationToken|notes|tags/u);

    const outsider = fixtureActor("artifact-history-outsider");
    await fixture.catalog.registerUser(outsider, "History outsider");
    await expect(
      fixture.catalog.listArtifactVersionHistory(
        outsider,
        secondRequest.projectId!,
        secondRequest.clipId!,
        { limit: 25 },
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      fixture.catalog.getArtifactVersion(
        outsider,
        secondRequest.projectId!,
        secondRequest.clipId!,
        second.id,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      fixture.catalog.resolveArtifactVersionCompatibility(
        outsider,
        secondRequest.projectId!,
        secondRequest.clipId!,
        second.id,
        requirements,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("creates one explicit re-export request without changing the source version", async () => {
    const clock = { now: new Date("2026-08-20T12:00:00.000Z") };
    const fixture = await createAcceptedLoggedExportResultFixture(clock);
    const completed = await fixture.catalog.reconcileLoggedExportSuccess(
      fixture.owner,
      reconcileSuccessCommand(fixture),
    );
    const projectId = fixture.accepted.request.projectId!;
    const clipId = fixture.accepted.request.clipId!;
    const settingsSelection = {
      base: "application_default" as const,
      overrides: {},
    };
    const preview = await fixture.catalog.previewProjectExportSettings(
      fixture.owner,
      projectId,
      {
        sourceLanguageClass: "confirmed_english",
        selection: settingsSelection,
      },
    );
    const command = {
      idempotencyKey: "explicit-reexport-v1",
      requestOrigin: "clip_library" as const,
      sourceLanguageClass: "confirmed_english" as const,
      settingsSelection,
      expectedResolutionFingerprint: preview.snapshot.resolutionFingerprint!,
      sourceRights: sourceRightsForVideo(
        (
          await fixture.catalog.getClipCandidate(
            fixture.owner,
            projectId,
            clipId,
          )
        ).video.youtubeVideoId,
      ),
    };
    clock.now = new Date("2026-08-20T12:00:01.000Z");
    const [reexported, concurrentReplay] = await Promise.all([
      fixture.catalog.reexportArtifactVersion(
        fixture.owner,
        projectId,
        clipId,
        completed.id,
        command,
      ),
      fixture.catalog.reexportArtifactVersion(
        fixture.owner,
        projectId,
        clipId,
        completed.id,
        command,
      ),
    ]);
    expect(concurrentReplay).toEqual(reexported);
    expect(reexported).toMatchObject({
      clipId,
      requestOrigin: "clip_library",
      state: "queued",
    });
    expect(reexported.id).not.toBe(fixture.accepted.request.id);
    await expect(
      fixture.catalog.reexportArtifactVersion(
        fixture.owner,
        projectId,
        clipId,
        completed.id,
        command,
      ),
    ).resolves.toEqual(reexported);
    await expect(
      fixture.catalog.reexportArtifactVersion(
        fixture.owner,
        projectId,
        clipId,
        completed.id,
        { ...command, requestOrigin: "authoring_build" },
      ),
    ).resolves.toEqual(reexported);
    expect(
      await fixture.catalog.listArtifactVersionHistory(
        fixture.owner,
        projectId,
        clipId,
        { limit: 25 },
      ),
    ).toMatchObject({
      versions: [{ artifactVersionId: completed.id }],
    });
    const stored = await fixture.database.query<{
      count: string;
      reexport_of: string;
    }>(
      `SELECT
         (SELECT count(*)::text FROM logged_export_success_results) AS count,
         payload->>'reexportOfArtifactVersionId' AS reexport_of
       FROM jobs WHERE id = $1`,
      [reexported.jobId],
    );
    expect(stored.rows[0]).toEqual({
      count: "1",
      reexport_of: completed.id,
    });
    const reserved = (
      await fixture.catalog.claimLoggedExportDelivery(fixture.owner, {
        workerId: fixture.worker.workerId,
        workerEpoch: fixture.worker.epoch,
      })
    ).delivery!;
    const accepted = await fixture.catalog.acceptLoggedExportDelivery(
      fixture.owner,
      {
        workerId: fixture.worker.workerId,
        workerEpoch: fixture.worker.epoch,
        deliveryId: reserved.deliveryId,
        generation: reserved.generation,
        reservationToken: reserved.reservationToken,
      },
    );
    const secondVersion = await fixture.catalog.reconcileLoggedExportSuccess(
      fixture.owner,
      {
        workerId: accepted.workerId,
        workerEpoch: accepted.workerEpoch,
        deliveryId: accepted.deliveryId,
        generation: accepted.generation,
        reservationToken: accepted.reservationToken,
        result: loggedExportSuccessFixture(reexported, clock.now.toISOString()),
      },
    );
    expect(
      await fixture.catalog.listArtifactVersionHistory(
        fixture.owner,
        projectId,
        clipId,
        { limit: 25 },
      ),
    ).toMatchObject({
      versions: [
        {
          artifactVersionId: secondVersion.id,
          requestId: reexported.id,
          requestOrigin: "clip_library",
        },
        { artifactVersionId: completed.id },
      ],
    });
    await expect(
      fixture.catalog.reexportArtifactVersion(
        fixture.owner,
        projectId,
        clipId,
        completed.id,
        {
          ...command,
          sourceLanguageClass: "foreign",
          subtitleTracks: {
            original: { trackId: randomUUID(), trackVersion: 1 },
            english: { trackId: randomUUID(), trackVersion: 1 },
          },
        },
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    const outsider = fixtureActor("reexport-outsider");
    await fixture.catalog.registerUser(outsider, "Re-export outsider");
    await expect(
      fixture.catalog.reexportArtifactVersion(
        outsider,
        projectId,
        clipId,
        completed.id,
        { ...command, idempotencyKey: "outsider" },
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("pages a compact authorized catalog of 502 generated compatible clips without changing the legacy cap", async () => {
    const fixture = await createAcceptedLoggedExportResultFixture();
    const projectId = fixture.accepted.request.projectId!;
    const clipId = fixture.accepted.request.clipId!;
    await fixture.database.query(
      `INSERT INTO clip_candidates
       SELECT (jsonb_populate_record(NULL::clip_candidates,
         to_jsonb(c) || jsonb_build_object(
           'id', ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid,
           'idempotency_key', 'compact-' || i,
           'notes', 'generated compact clip ' || i,
           'created_at', '2026-08-21T12:00:00Z'::timestamptz +
             (CASE WHEN i <= 250 THEN 0 ELSE 1 END) * interval '1 millisecond'
         ))).*
       FROM clip_candidates c CROSS JOIN generate_series(1, 501) i
       WHERE c.id = $1`,
      [clipId],
    );
    const { catalog, owner, database } = fixture;
    const original = await catalog.getClipCandidate(owner, projectId, clipId);
    const tagged = await catalog.updateClipCandidate(owner, projectId, clipId, {
      expectedVersion: original.version,
      notes: "oldest unique searchable transcript",
      tags: ["Zulu", "alpha"],
    });
    const legacy = await catalog.listClipCandidates(owner, projectId);
    expect(legacy).toHaveLength(500);
    expect(legacy.map((row) => row.id)).not.toContain(clipId);

    // Exact descending UUID order within two tied timestamp groups. The
    // millisecond-aligned fixture permits all three legacy/rich/compact reads
    // to be measured; exercise sub-millisecond boundaries separately below.
    const expected = Array.from(
      { length: 501 },
      (_, i) => `00000000-0000-4000-8000-${String(501 - i).padStart(12, "0")}`,
    ).concat(clipId);
    const inner = asCloudDatabase(database);
    const statements: string[] = [];
    const compactFetchSizes: number[] = [];
    const observed = new SharedProjectCatalog(
      {
        ...inner,
        async query<Row extends Record<string, unknown>>(
          sql: string,
          values?: readonly unknown[],
        ) {
          statements.push(sql);
          const result = await inner.query<Row>(sql, values);
          if (sql.includes("AS cursor_created_at"))
            compactFetchSizes.push(result.rows.length);
          return result;
        },
      },
      new MemoryTranscriptObjectStore(),
    );
    // Compare serialized response bodies and observed database statements on
    // the identical fixture, not a per-page sample extrapolated to 502 clips.
    const measuredLegacy = await observed.listClipCandidates(owner, projectId);
    const legacyQueries = statements.length;
    const legacyBytes = Buffer.byteLength(JSON.stringify(measuredLegacy));
    expect(measuredLegacy).toEqual(legacy);
    statements.length = 0;
    let richCursor: string | undefined;
    let richPages = 0;
    let richRows = 0;
    let richBytes = 0;
    do {
      const page = await observed.listClipLibrary(owner, projectId, {
        limit: 50,
        completed: "any",
        ...(richCursor ? { cursor: richCursor } : {}),
      });
      richPages++;
      richRows += page.entries.length;
      richBytes += Buffer.byteLength(JSON.stringify(page));
      richCursor = page.nextCursor;
    } while (richCursor && richPages < 20);
    expect(richCursor).toBeFalsy();
    expect(richRows).toBe(502);
    expect(richPages).toBe(11);
    const richQueries = statements.length;
    statements.length = 0;
    const first = await observed.listAuthoringClipCatalog(owner, projectId, {
      limit: 50,
    });
    const firstPageQueries = statements.length;
    let compactQueries = firstPageQueries;
    let compactBytes = Buffer.byteLength(JSON.stringify(first));
    expect(
      statements.filter((sql) => sql.includes("clip_candidate_tags")),
    ).toHaveLength(1);
    expect(
      statements.some((sql) =>
        /clip_language_evidence|clip_comments|export_requests/u.test(sql),
      ),
    ).toBe(false);
    const clips = [...first.clips];
    expect(first.nextCursor).not.toBeNull();
    let cursor = first.nextCursor;
    let pages = 1;
    while (cursor !== null && pages < 20) {
      statements.length = 0;
      const next = await observed.listAuthoringClipCatalog(owner, projectId, {
        limit: 50,
        cursor,
      });
      expect(statements.length).toBe(firstPageQueries + 1);
      compactQueries += statements.length;
      compactBytes += Buffer.byteLength(JSON.stringify(next));
      expect(
        statements.filter((sql) => sql.includes("clip_candidate_tags")),
      ).toHaveLength(1);
      expect(
        statements.some((sql) =>
          /clip_language_evidence|clip_comments|export_requests/u.test(sql),
        ),
      ).toBe(false);
      expect(next.syncCursor).toBe(first.syncCursor);
      expect(next.clips.length).toBeLessThanOrEqual(50);
      expect(next.nextCursor).not.toBe(cursor);
      if (next.nextCursor !== null) expect(next.clips).toHaveLength(50);
      clips.push(...next.clips);
      cursor = next.nextCursor;
      pages++;
    }
    expect(cursor).toBeNull();
    expect(pages).toBe(11);
    expect(compactFetchSizes).toEqual([...Array<number>(10).fill(51), 2]);
    expect(clips.map((clip) => clip.id)).toEqual(expected);
    expect(compactQueries).toBeLessThan(legacyQueries);
    expect(compactQueries).toBeLessThan(richQueries);
    expect(compactBytes).toBeLessThan(richBytes);
    console.info(
      "T1836 generated catalog measurement",
      JSON.stringify({
        legacy: {
          rows: measuredLegacy.length,
          pages: 1,
          bytes: legacyBytes,
          queries: legacyQueries,
        },
        rich: {
          rows: richRows,
          pages: richPages,
          bytes: richBytes,
          queries: richQueries,
        },
        compact: {
          rows: clips.length,
          pages,
          bytes: compactBytes,
          queries: compactQueries,
          firstPageQueries,
        },
      }),
    );
    const { languageEvidence: _evidence, ...compactOldest } = tagged;
    expect(clips.at(-1)).toEqual(compactOldest);
    expect(clips.at(-1)?.tags).toEqual(["alpha", "Zulu"]);
    expect(clips.every((clip) => !("languageEvidence" in clip))).toBe(true);

    // The existing rich route cannot resolve a rounded sub-millisecond
    // cursor. Preserve that route; separately prove that compact paging is
    // complete even when the DB precision exceeds the public JS timestamp.
    await database.query(
      `UPDATE clip_candidates
       SET created_at = '2026-08-21T12:00:00.000001Z'::timestamptz
       WHERE project_id = $1
         AND created_at = '2026-08-21T12:00:00.001Z'::timestamptz`,
      [projectId],
    );
    let precise = await catalog.listAuthoringClipCatalog(owner, projectId, {
      limit: 50,
    });
    const preciseIds = precise.clips.map(({ id }) => id);
    let precisePages = 1;
    while (precise.nextCursor !== null && precisePages < 20) {
      precise = await catalog.listAuthoringClipCatalog(owner, projectId, {
        limit: 50,
        cursor: precise.nextCursor,
      });
      preciseIds.push(...precise.clips.map(({ id }) => id));
      precisePages++;
    }
    expect(precise.nextCursor).toBeNull();
    expect(precisePages).toBe(11);
    expect(preciseIds).toEqual(expected);

    const other = await catalog.createProject(owner, { name: "Other catalog" });
    const foreignTag = randomUUID();
    await database.query(
      `INSERT INTO clip_tags (id, project_id, name, normalized_name)
       VALUES ($1, $2, 'Foreign tag', 'foreign tag')`,
      [foreignTag, other.id],
    );
    // Deliberately inconsistent legacy relationship: the compact projection
    // must never expose a label from a different project.
    await database.query(
      "INSERT INTO clip_candidate_tags (clip_id, tag_id) VALUES ($1, $2)",
      [expected[0], foreignTag],
    );
    expect(
      (await catalog.listAuthoringClipCatalog(owner, projectId, { limit: 1 }))
        .clips[0]?.tags,
    ).toEqual([]);
    const outsider = fixtureActor("compact-outsider");
    await catalog.registerUser(outsider, "Compact outsider");
    await expect(
      catalog.listAuthoringClipCatalog(outsider, projectId, { limit: 1 }),
    ).rejects.toMatchObject({ statusCode: 403 });
    // Alter only the declared project in a real cursor while retaining a
    // valid boundary for the requested project; the independent binding
    // check must reject it even if SQL could resolve that boundary.
    const validBoundary = await catalog.listAuthoringClipCatalog(
      owner,
      projectId,
      { limit: 1 },
    );
    const foreignDeclaration = JSON.parse(
      Buffer.from(validBoundary.nextCursor!, "base64url").toString("utf8"),
    );
    foreignDeclaration.projectId = other.id;
    await expect(
      catalog.listAuthoringClipCatalog(owner, projectId, {
        limit: 1,
        cursor: Buffer.from(JSON.stringify(foreignDeclaration)).toString(
          "base64url",
        ),
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      catalog.listAuthoringClipCatalog(outsider, projectId, {
        limit: 50,
        cursor: first.nextCursor!,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      catalog.listAuthoringClipCatalog(owner, other.id, {
        limit: 50,
        cursor: first.nextCursor!,
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(
      await catalog.listAuthoringClipCatalog(owner, other.id, { limit: 50 }),
    ).toMatchObject({ projectId: other.id, clips: [], nextCursor: null });

    const rich = await catalog.listClipLibrary(owner, projectId, {
      limit: 1,
      completed: "any",
    });
    expect(rich.entries[0]?.clip.languageEvidence).toBeDefined();
    expect(rich.entries[0]?.currentLeaves).toBeDefined();
    await expect(
      catalog.listAuthoringClipCatalog(owner, projectId, {
        limit: 1,
        cursor: rich.nextCursor!,
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    const tampered = JSON.parse(
      Buffer.from(first.nextCursor!, "base64url").toString("utf8"),
    );
    tampered.createdAt = "2000-01-01T00:00:00.000000Z";
    await expect(
      catalog.listAuthoringClipCatalog(owner, projectId, {
        limit: 50,
        cursor: Buffer.from(JSON.stringify(tampered)).toString("base64url"),
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      catalog.listAuthoringClipCatalog(owner, projectId, { limit: 51 }),
    ).rejects.toThrow();

    const member = fixtureActor("compact-member");
    await catalog.registerUser(member, "Compact member");
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      projectId,
      member.userId,
      "researcher",
    );
    const memberPage = await catalog.listAuthoringClipCatalog(
      member,
      projectId,
      { limit: 1 },
    );
    const membership = await catalog.getOwnMembership(member, projectId);
    await catalog.removeMember(
      owner,
      projectId,
      member.userId,
      membership.version,
    );
    await expect(
      catalog.listAuthoringClipCatalog(member, projectId, {
        limit: 1,
        cursor: memberPage.nextCursor!,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });

    const beforeStart = await catalog.listAuthoringClipCatalog(
      owner,
      projectId,
      { limit: 1 },
    );
    await catalog.startLoggedExportExecution(owner, {
      workerId: fixture.accepted.workerId,
      workerEpoch: fixture.accepted.workerEpoch,
      deliveryId: fixture.accepted.deliveryId,
      generation: fixture.accepted.generation,
      reservationToken: fixture.accepted.reservationToken,
    });
    const afterStart = await catalog.listAuthoringClipCatalog(
      owner,
      projectId,
      { limit: 1 },
    );
    expect(BigInt(afterStart.syncCursor)).toBeGreaterThan(
      BigInt(beforeStart.syncCursor),
    );
    await expect(
      catalog.listAuthoringClipCatalog(owner, projectId, {
        limit: 1,
        cursor: beforeStart.nextCursor!,
      }),
    ).rejects.toMatchObject({ statusCode: 400 });

    // Simulate an older allocated sequence committing after a newer one.
    const reserved = await database.query<{ sequence: string }>(
      "SELECT nextval('sync_events_sequence_seq')::text AS sequence",
    );
    await catalog.updateClipCandidate(owner, projectId, clipId, {
      expectedVersion: tagged.version,
      notes: "newer sequence committed",
      tags: ["newer tag"],
    });
    const beforeLateCommit = await catalog.listAuthoringClipCatalog(
      owner,
      projectId,
      { limit: 1 },
    );
    await database.query(
      `WITH changed AS (
         UPDATE clip_candidates SET notes = 'late commit' WHERE id = $1
         RETURNING id, project_id, version
       ) INSERT INTO sync_events (sequence, project_id, event_type, entity_id, server_version, payload)
       SELECT $2, project_id, 'clip_candidate.updated', id, version, '{}'::jsonb FROM changed`,
      [expected[0], reserved.rows[0]!.sequence],
    );
    expect(
      (await catalog.listAuthoringClipCatalog(owner, projectId, { limit: 1 }))
        .syncCursor,
    ).toBe(beforeLateCommit.syncCursor);
    await expect(
      catalog.listAuthoringClipCatalog(owner, projectId, {
        limit: 1,
        cursor: beforeLateCommit.nextCursor!,
      }),
    ).rejects.toMatchObject({ statusCode: 400 });

    const beforeEdit = await catalog.listAuthoringClipCatalog(
      owner,
      projectId,
      { limit: 1 },
    );
    await catalog.updateClipCandidate(owner, projectId, clipId, {
      expectedVersion: tagged.version + 1,
      notes: "edited after first page",
      tags: ["new tag"],
    });
    await expect(
      catalog.listAuthoringClipCatalog(owner, projectId, {
        limit: 1,
        cursor: beforeEdit.nextCursor!,
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("lists an authorized bounded Clip Library with stable cursors and separate history", async () => {
    const fixture = await createAcceptedLoggedExportResultFixture();
    const projectId = fixture.accepted.request.projectId!;
    const clipId = fixture.accepted.request.clipId!;
    const clip = await fixture.catalog.getClipCandidate(
      fixture.owner,
      projectId,
      clipId,
    );
    await fixture.catalog.updateClipCandidate(
      fixture.owner,
      projectId,
      clipId,
      {
        expectedVersion: clip.version,
        notes: "Needle quotation for the library at Cafe\u0301",
        tags: ["Featured Quote"],
      },
    );
    const searched = await fixture.catalog.listClipLibrary(
      fixture.owner,
      projectId,
      { limit: 25, query: "needle quotation", completed: "no" },
    );
    expect(searched.entries).toHaveLength(1);
    expect(searched.entries[0]).toMatchObject({
      clip: { id: clipId, tags: ["Featured Quote"] },
      currentLeaves: [
        {
          requestId: fixture.accepted.request.id,
          requestOrigin: "selection_action",
        },
      ],
      completedVersionCount: 0,
      recentArtifactVersions: [],
    });
    expect(
      (
        await fixture.catalog.listClipLibrary(fixture.owner, projectId, {
          limit: 25,
          query: "Café",
          completed: "any",
        })
      ).entries.map((entry) => entry.clip.id),
    ).toEqual([clipId]);
    expect(
      (
        await fixture.catalog.listClipLibrary(fixture.owner, projectId, {
          limit: 25,
          tag: "featured quote",
          completed: "any",
        })
      ).entries.map((entry) => entry.clip.id),
    ).toEqual([clipId]);

    const success = await fixture.catalog.reconcileLoggedExportSuccess(
      fixture.owner,
      reconcileSuccessCommand(fixture),
    );
    const completed = await fixture.catalog.listClipLibrary(
      fixture.owner,
      projectId,
      { limit: 25, completed: "yes" },
    );
    expect(completed.entries[0]).toMatchObject({
      completedVersionCount: 1,
      recentArtifactVersions: [
        {
          artifactVersionId: success.id,
          requestId: fixture.accepted.request.id,
        },
      ],
    });
    expect(JSON.stringify(completed)).not.toMatch(
      /localPath|filename|absolutePath|reservationToken/u,
    );
    const beforeConcurrentUpdate = completed.entries[0]!.clip;
    const [coherentRead, afterConcurrentUpdate] = await Promise.all([
      fixture.catalog.listClipLibrary(fixture.owner, projectId, {
        limit: 25,
        completed: "yes",
      }),
      fixture.catalog.updateClipCandidate(fixture.owner, projectId, clipId, {
        expectedVersion: beforeConcurrentUpdate.version,
        notes: "Concurrent updated note",
        tags: ["Concurrent Tag"],
      }),
    ]);
    const coherentClip = coherentRead.entries[0]!.clip;
    if (coherentClip.version === beforeConcurrentUpdate.version) {
      expect(coherentClip).toMatchObject({
        notes: beforeConcurrentUpdate.notes,
        tags: beforeConcurrentUpdate.tags,
      });
      expect(coherentRead.syncCursor).toBe(completed.syncCursor);
    } else {
      expect(coherentClip).toMatchObject({
        version: afterConcurrentUpdate.version,
        notes: afterConcurrentUpdate.notes,
        tags: afterConcurrentUpdate.tags,
      });
      expect(BigInt(coherentRead.syncCursor)).toBeGreaterThan(
        BigInt(completed.syncCursor),
      );
    }

    await createBatchClips(fixture.catalog, fixture.owner, projectId, 2);
    const firstPage = await fixture.catalog.listClipLibrary(
      fixture.owner,
      projectId,
      { limit: 2, completed: "any" },
    );
    expect(firstPage.entries).toHaveLength(2);
    expect(firstPage.nextCursor).toBeDefined();
    const secondPage = await fixture.catalog.listClipLibrary(
      fixture.owner,
      projectId,
      { limit: 2, cursor: firstPage.nextCursor, completed: "any" },
    );
    expect(secondPage.entries).toHaveLength(1);
    expect(
      secondPage.entries.some((entry) =>
        firstPage.entries.some(
          (firstEntry) => firstEntry.clip.id === entry.clip.id,
        ),
      ),
    ).toBe(false);
    await expect(
      fixture.catalog.listClipLibrary(fixture.owner, projectId, {
        limit: 2,
        cursor: firstPage.nextCursor,
        query: "different-filter",
        completed: "any",
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    const exactPage = await fixture.catalog.listClipLibrary(
      fixture.owner,
      projectId,
      { limit: 1, clipId, completed: "any" },
    );
    expect(exactPage.entries.map((entry) => entry.clip.id)).toEqual([clipId]);
    expect(exactPage.entries[0]?.currentLeaves).toMatchObject([
      { requestId: fixture.accepted.request.id, state: "complete" },
    ]);
    expect(exactPage.nextCursor).toBeUndefined();
    const missingPage = await fixture.catalog.listClipLibrary(
      fixture.owner,
      projectId,
      { limit: 1, clipId: randomUUID(), completed: "any" },
    );
    expect(missingPage.entries).toEqual([]);
    await expect(
      fixture.catalog.listClipLibrary(fixture.owner, projectId, {
        limit: 2,
        cursor: firstPage.nextCursor,
        clipId,
        completed: "any",
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    const outsider = fixtureActor("clip-library-outsider");
    await fixture.catalog.registerUser(outsider, "Clip Library outsider");
    await expect(
      fixture.catalog.listClipLibrary(outsider, projectId, {
        clipId,
        limit: 25,
        completed: "any",
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("reads a parseable legacy success with unknown origin and manifest schema", async () => {
    const fixture = await createAcceptedLoggedExportResultFixture();
    await fixture.catalog.reconcileLoggedExportSuccess(
      fixture.owner,
      reconcileSuccessCommand(fixture),
    );
    const legacyJobId = randomUUID();
    const legacyRequestId = randomUUID();
    const legacyDeliveryId = randomUUID();
    const legacySuccessId = randomUUID();
    const completedAt = "2026-08-20T12:00:01.000Z";
    await fixture.database.query(
      `INSERT INTO jobs
         (id, project_id, kind, state, idempotency_key, attempt, payload,
          created_at, updated_at)
       SELECT $1, project_id, kind, 'complete', $2, attempt, payload, $3, $3
       FROM jobs WHERE id = $4`,
      [
        legacyJobId,
        `legacy-history:${legacyRequestId}`,
        completedAt,
        fixture.accepted.request.jobId,
      ],
    );
    await fixture.database.query(
      `INSERT INTO export_requests
         (id, job_id, clip_id, project_id, mode, video_snapshot,
          selection_snapshot, source_language_class, subtitle_tracks_snapshot,
          preset_snapshot, resolved_settings_snapshot, requested_by,
          retry_of_request_id, retry_ordinal, retry_idempotency_key,
          batch_item_id, request_origin, created_at, updated_at)
       SELECT $1, $2, clip_id, project_id, mode, video_snapshot,
              selection_snapshot, source_language_class,
              subtitle_tracks_snapshot, preset_snapshot,
              resolved_settings_snapshot, requested_by,
              NULL, 0, NULL, NULL, NULL, $3, $3
       FROM export_requests WHERE id = $4`,
      [legacyRequestId, legacyJobId, completedAt, fixture.accepted.request.id],
    );
    await fixture.database.query(
      `INSERT INTO logged_export_deliveries
         (id, export_request_id, generation, reservation_token, worker_id,
          worker_epoch, reserved_at, reservation_expires_at, accepted_at,
          created_at, updated_at)
       VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $6, $6, $6)`,
      [
        legacyDeliveryId,
        legacyRequestId,
        randomUUID(),
        fixture.worker.workerId,
        fixture.worker.epoch,
        completedAt,
        "2026-08-20T12:00:31.000Z",
      ],
    );
    const legacyRequest: ExportRequest = {
      ...fixture.accepted.request,
      id: legacyRequestId,
      jobId: legacyJobId,
      requestOrigin: undefined,
      createdAt: completedAt,
      updatedAt: completedAt,
    };
    const legacyResult = loggedExportSuccessFixture(legacyRequest, completedAt);
    await fixture.database.query(
      `INSERT INTO logged_export_success_results
         (id, export_request_id, delivery_id, delivery_generation, worker_id,
          worker_epoch, result_schema_version, result_json,
          result_fingerprint, reconciled_at)
       VALUES ($1, $2, $3, 1, $4, $5, 1, $6, $7, $8)`,
      [
        legacySuccessId,
        legacyRequestId,
        legacyDeliveryId,
        fixture.worker.workerId,
        fixture.worker.epoch,
        JSON.stringify(legacyResult),
        sha256Fingerprint(legacyResult),
        completedAt,
      ],
    );

    const history = await fixture.catalog.listArtifactVersionHistory(
      fixture.owner,
      fixture.accepted.request.projectId!,
      fixture.accepted.request.clipId!,
      { limit: 25 },
    );
    expect(history.versions[0]).toMatchObject({
      artifactVersionId: legacySuccessId,
      requestId: legacyRequestId,
      requestOrigin: null,
      manifest: { schemaVersion: "unknown" },
    });
    expect(JSON.stringify(history.versions[0])).not.toMatch(
      /localPath|filename|reservationToken|workerId|workerEpoch/u,
    );
  });

  it("atomically reconciles one sanitized immutable failure and replays it without another event or version", async () => {
    const fixture = await createAcceptedLoggedExportResultFixture();
    const unsafeResult: LoggedExportFailureResult = {
      ...loggedExportFailureFixture(fixture.accepted.request),
      error: {
        code: "Renderer Failed!",
        message: `failed /private/source.mp4 C:\\Users\\name\\source.mov \\\\server\\share\\source.mov file:///private/source.mov token=${fixture.accepted.reservationToken} Bearer private.jwt-token https://private.invalid/source`,
      },
    };
    const command = {
      ...reconcileFailureCommand(fixture),
      result: unsafeResult,
    };
    const first = await fixture.catalog.reconcileLoggedExportFailure(
      fixture.owner,
      command,
    );
    expect(first.result.error).toEqual({
      code: "renderer_failed",
      message:
        "failed <path> <path> <path> <path> token=<redacted> Bearer <redacted> <url>",
    });
    expect(first.resultFingerprint).toBe(sha256Fingerprint(first.result));
    const forbidden =
      /reservation_?token|owner_?user_?id|authorization|\/private\/|private\.invalid|source_?identity|C:\\Users|\\\\server|file:\/\/|private\.jwt/i;
    expect(JSON.stringify(first)).not.toMatch(forbidden);
    const persisted = await fixture.database.query<Record<string, unknown>>(
      `SELECT result.*, event.payload AS event_payload
       FROM logged_export_failure_results result
       JOIN sync_events event
         ON event.entity_id = $1
        AND event.event_type = 'clip_candidate.export_failed'
       WHERE result.export_request_id = $2`,
      [fixture.accepted.request.clipId, fixture.accepted.request.id],
    );
    expect(JSON.stringify(persisted.rows[0])).not.toMatch(forbidden);
    const afterFirst = await fixture.database.query<{
      state: string;
      export_status: string;
      version: number;
    }>(
      `SELECT j.state, c.export_status, c.version
       FROM jobs j
       JOIN export_requests er ON er.job_id = j.id
       JOIN clip_candidates c ON c.id = er.clip_id
       WHERE er.id = $1`,
      [fixture.accepted.request.id],
    );
    expect(afterFirst.rows[0]).toMatchObject({
      state: "failed",
      export_status: "failed",
    });
    const failedVersion = Number(afterFirst.rows[0]!.version);
    expect(
      await fixture.catalog.reconcileLoggedExportFailure(
        fixture.owner,
        command,
      ),
    ).toEqual(first);
    await expect(
      fixture.catalog.reconcileLoggedExportFailure(fixture.owner, {
        ...command,
        result: {
          ...unsafeResult,
          error: { code: "different_failure", message: "Different failure." },
        },
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      (
        await fixture.database.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM logged_export_failure_results",
        )
      ).rows[0]!.count,
    ).toBe("1");
    expect(
      (
        await fixture.database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM sync_events
           WHERE event_type = 'clip_candidate.export_failed'
             AND entity_id = $1`,
          [fixture.accepted.request.clipId],
        )
      ).rows[0]!.count,
    ).toBe("1");
    expect(
      Number(
        (
          await fixture.database.query<{ version: number }>(
            "SELECT version FROM clip_candidates WHERE id = $1",
            [fixture.accepted.request.clipId],
          )
        ).rows[0]!.version,
      ),
    ).toBe(failedVersion);
    const notificationFeed = await fixture.catalog.listNotificationFeed(
      fixture.owner,
      { limit: 25 },
    );
    expect(notificationFeed.events).toEqual([
      expect.objectContaining({
        kind: "logged_export_terminal",
        status: "action_needed",
        navigation: {
          kind: "logged_export",
          projectId: fixture.accepted.request.projectId,
          clipId: fixture.accepted.request.clipId,
          requestId: fixture.accepted.request.id,
        },
      }),
    ]);
    expect(JSON.stringify(notificationFeed)).not.toMatch(forbidden);
    await expect(
      fixture.catalog.reconcileLoggedExportSuccess(
        fixture.owner,
        reconcileSuccessCommand(fixture),
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      fixture.database.query(
        `INSERT INTO logged_export_success_results
           (id, export_request_id, delivery_id, delivery_generation,
            worker_id, worker_epoch, result_schema_version, result_json,
            result_fingerprint, reconciled_at)
         VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9)`,
        [
          randomUUID(),
          fixture.accepted.request.id,
          fixture.accepted.deliveryId,
          fixture.accepted.generation,
          fixture.accepted.workerId,
          fixture.accepted.workerEpoch,
          JSON.stringify(fixture.result),
          sha256Fingerprint(fixture.result),
          "2026-08-20T12:00:20.000Z",
        ],
      ),
    ).rejects.toThrow(/mutually exclusive/u);
    await expect(
      fixture.database.query(
        `UPDATE logged_export_failure_results
         SET result_fingerprint = $1 WHERE id = $2`,
        ["0".repeat(64), first.id],
      ),
    ).rejects.toThrow(/immutable/u);
  });

  it("permits the original owner to close pinned failures after expiry", async () => {
    const expiredClock = { now: new Date("2026-08-20T12:00:00.000Z") };
    const expired = await createAcceptedLoggedExportResultFixture(expiredClock);
    expiredClock.now = new Date("2026-08-20T12:01:01.000Z");
    expect(
      (
        await expired.catalog.reconcileLoggedExportFailure(
          expired.owner,
          reconcileFailureCommand(expired),
        )
      ).result.requestId,
    ).toBe(expired.accepted.request.id);
  });

  it("permits the original owner to close pinned failures after revocation", async () => {
    const revoked = await createAcceptedLoggedExportResultFixture();
    await revoked.catalog.revokeExportWorker(revoked.owner, {
      workerId: revoked.worker.workerId,
      epoch: revoked.worker.epoch,
    });
    const revokedCommand = reconcileFailureCommand(revoked);
    const revokedResult = await revoked.catalog.reconcileLoggedExportFailure(
      revoked.owner,
      revokedCommand,
    );
    expect(
      await revoked.catalog.reconcileLoggedExportFailure(
        revoked.owner,
        revokedCommand,
      ),
    ).toEqual(revokedResult);
  });

  it("permits the original owner to close pinned failures after a newer registration epoch", async () => {
    const advanced = await createAcceptedLoggedExportResultFixture();
    await advanced.catalog.registerExportWorker(advanced.owner, {
      ...advanced.worker,
      epoch: advanced.worker.epoch + 1,
    });
    expect(
      (
        await advanced.catalog.reconcileLoggedExportFailure(
          advanced.owner,
          reconcileFailureCommand(advanced),
        )
      ).workerEpoch,
    ).toBe(advanced.accepted.workerEpoch);
  });

  it("rejects forged pinned failure credentials and membership loss without mutation", async () => {
    const fixture = await createAcceptedLoggedExportResultFixture();
    const command = reconcileFailureCommand(fixture);
    for (const mutation of [
      { workerEpoch: command.workerEpoch + 1 },
      { generation: command.generation + 1 },
      { reservationToken: randomUUID() },
      { workerId: randomUUID() },
    ]) {
      await expect(
        fixture.catalog.reconcileLoggedExportFailure(fixture.owner, {
          ...command,
          ...mutation,
        }),
      ).rejects.toMatchObject({ statusCode: expect.any(Number) });
    }
    for (const resultMutation of [
      { requestId: randomUUID() },
      { jobId: randomUUID() },
      { projectId: randomUUID() },
      { clipId: randomUUID() },
    ]) {
      await expect(
        fixture.catalog.reconcileLoggedExportFailure(fixture.owner, {
          ...command,
          result: { ...command.result, ...resultMutation },
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
    }
    const other = fixtureActor("failure-other");
    await fixture.catalog.registerUser(other, "Failure other");
    await fixture.database.query(
      `INSERT INTO project_members (project_id, user_id, role, created_at)
       VALUES ($1, $2, 'researcher', $3)`,
      [
        fixture.accepted.request.projectId,
        other.userId,
        new Date().toISOString(),
      ],
    );
    await expect(
      fixture.catalog.reconcileLoggedExportFailure(other, command),
    ).rejects.toMatchObject({ statusCode: 403 });
    await fixture.database.query(
      "DELETE FROM project_members WHERE project_id = $1 AND user_id = $2",
      [fixture.accepted.request.projectId, fixture.owner.userId],
    );
    await expect(
      fixture.catalog.reconcileLoggedExportFailure(fixture.owner, command),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      (
        await fixture.database.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM logged_export_failure_results",
        )
      ).rows[0]!.count,
    ).toBe("0");
    expect(
      (
        await fixture.database.query<{ state: string }>(
          "SELECT state FROM jobs WHERE id = $1",
          [fixture.accepted.request.jobId],
        )
      ).rows[0]!.state,
    ).toBe("queued");
  });

  it("rejects shaped but request-inconsistent result provenance without any partial authoritative mutation", async () => {
    const fixture = await createAcceptedLoggedExportResultFixture();
    const differentRequestId = randomUUID();
    const differentPackageIdentity = `clip-${differentRequestId}`;
    const mutations: LoggedExportSuccessResult[] = [
      {
        ...fixture.result,
        requestId: differentRequestId,
        artifacts: fixture.result.artifacts.map((artifact) => ({
          ...artifact,
          packageIdentity: differentPackageIdentity,
        })),
      },
      {
        ...fixture.result,
        renderedMediaProvenance: {
          ...fixture.result.renderedMediaProvenance,
          settingsSha256: "f".repeat(64),
        },
      },
      {
        ...fixture.result,
        renderedMediaProvenance: {
          ...fixture.result.renderedMediaProvenance,
          observedProperties: {
            ...fixture.result.renderedMediaProvenance.observedProperties!,
            video: {
              ...fixture.result.renderedMediaProvenance.observedProperties!
                .video,
              codec: "hevc",
            },
          },
        },
      },
      {
        ...fixture.result,
        resolvedExportBounds: {
          ...fixture.result.resolvedExportBounds,
          startMs: fixture.result.resolvedExportBounds.startMs + 1,
        },
      },
      {
        ...fixture.result,
        englishSubtitleProvenance: {
          ...fixture.result.englishSubtitleProvenance!,
          trackId: randomUUID(),
        },
      },
    ];
    for (const result of mutations) {
      await expect(
        fixture.catalog.reconcileLoggedExportSuccess(fixture.owner, {
          ...reconcileSuccessCommand(fixture),
          result,
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
    }
    expect(
      (
        await fixture.database.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM logged_export_success_results",
        )
      ).rows[0]!.count,
    ).toBe("0");
    expect(
      (
        await fixture.database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM sync_events
           WHERE event_type = 'clip_candidate.export_completed'`,
        )
      ).rows[0]!.count,
    ).toBe("0");
    expect(
      (
        await fixture.database.query<{ state: string }>(
          "SELECT state FROM jobs WHERE id = $1",
          [fixture.accepted.request.jobId],
        )
      ).rows[0]!.state,
    ).toBe("queued");
    expect(
      (
        await fixture.database.query<{ export_status: string }>(
          "SELECT export_status FROM clip_candidates WHERE id = $1",
          [fixture.accepted.request.clipId],
        )
      ).rows[0]!.export_status,
    ).toBe("queued");
  });

  it("binds bilingual sidecar identities, versions, and English language to the immutable snapshots", async () => {
    const fixture = await createAcceptedLoggedExportResultFixture(
      undefined,
      "foreign",
    );
    const command = reconcileSuccessCommand(fixture);
    const englishIndex = fixture.result.subtitleSidecars!.findIndex(
      (sidecar) => sidecar.role === "english",
    );
    const inconsistentResults: LoggedExportSuccessResult[] = [
      {
        ...fixture.result,
        subtitleSidecars: fixture.result.subtitleSidecars!.map(
          (sidecar, index) =>
            index === englishIndex && !("emptyReason" in sidecar)
              ? { ...sidecar, trackId: randomUUID() }
              : sidecar,
        ),
      },
      {
        ...fixture.result,
        subtitleSidecars: fixture.result.subtitleSidecars!.map(
          (sidecar, index) =>
            index === englishIndex && !("emptyReason" in sidecar)
              ? { ...sidecar, trackVersion: sidecar.trackVersion + 1 }
              : sidecar,
        ),
      },
      {
        ...fixture.result,
        subtitleSidecars: fixture.result.subtitleSidecars!.map(
          (sidecar, index) =>
            index === englishIndex && !("emptyReason" in sidecar)
              ? { ...sidecar, language: "fr" }
              : sidecar,
        ),
      },
    ];
    for (const result of inconsistentResults) {
      await expect(
        fixture.catalog.reconcileLoggedExportSuccess(fixture.owner, {
          ...command,
          result,
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
    }
    expect(
      (
        await fixture.database.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM logged_export_success_results",
        )
      ).rows[0]!.count,
    ).toBe("0");
    expect(
      (
        await fixture.database.query<{ state: string; export_status: string }>(
          `SELECT j.state, c.export_status
           FROM jobs j
           JOIN export_requests er ON er.job_id = j.id
           JOIN clip_candidates c ON c.id = er.clip_id
           WHERE er.id = $1`,
          [fixture.accepted.request.id],
        )
      ).rows[0],
    ).toMatchObject({ state: "queued", export_status: "queued" });
    expect(
      (
        await fixture.database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM sync_events
           WHERE event_type = 'clip_candidate.export_completed'`,
        )
      ).rows[0]!.count,
    ).toBe("0");
    expect(
      (
        await fixture.catalog.reconcileLoggedExportSuccess(
          fixture.owner,
          command,
        )
      ).result,
    ).toEqual(fixture.result);
  });

  it("requires the current owner epoch, live registration, and project membership at reconciliation", async () => {
    const clock = { now: new Date("2026-08-20T12:00:00.000Z") };
    const fixture = await createAcceptedLoggedExportResultFixture(clock);
    const command = reconcileSuccessCommand(fixture);
    await expect(
      fixture.catalog.reconcileLoggedExportSuccess(fixture.owner, {
        ...command,
        workerEpoch: command.workerEpoch + 1,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    const differentWorker = {
      ...fixture.worker,
      workerId: randomUUID(),
    };
    await fixture.catalog.registerExportWorker(fixture.owner, differentWorker);
    await expect(
      fixture.catalog.reconcileLoggedExportSuccess(fixture.owner, {
        ...command,
        workerId: differentWorker.workerId,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    const nonOwner = fixtureActor("result-non-owner");
    await fixture.catalog.registerUser(nonOwner, "Result non-owner");
    await fixture.database.query(
      `INSERT INTO project_members (project_id, user_id, role, created_at)
       VALUES ($1, $2, 'researcher', $3)`,
      [
        fixture.accepted.request.projectId,
        nonOwner.userId,
        clock.now.toISOString(),
      ],
    );
    await expect(
      fixture.catalog.reconcileLoggedExportSuccess(nonOwner, command),
    ).rejects.toMatchObject({ statusCode: 403 });
    await fixture.database.query(
      "DELETE FROM project_members WHERE project_id = $1 AND user_id = $2",
      [fixture.accepted.request.projectId, fixture.owner.userId],
    );
    await expect(
      fixture.catalog.reconcileLoggedExportSuccess(fixture.owner, command),
    ).rejects.toMatchObject({ statusCode: 409 });
    await fixture.database.query(
      `INSERT INTO project_members (project_id, user_id, role, created_at)
       VALUES ($1, $2, 'owner', $3)`,
      [
        fixture.accepted.request.projectId,
        fixture.owner.userId,
        clock.now.toISOString(),
      ],
    );
    clock.now = new Date("2026-08-20T12:01:01.000Z");
    await expect(
      fixture.catalog.reconcileLoggedExportSuccess(fixture.owner, command),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      (
        await fixture.database.query<{ state: string }>(
          "SELECT state FROM jobs WHERE id = $1",
          [fixture.accepted.request.jobId],
        )
      ).rows[0]!.state,
    ).toBe("queued");
    expect(
      (
        await fixture.database.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM logged_export_success_results",
        )
      ).rows[0]!.count,
    ).toBe("0");
    await fixture.catalog.registerExportWorker(fixture.owner, fixture.worker);
    expect(
      (
        await fixture.catalog.reconcileLoggedExportSuccess(
          fixture.owner,
          command,
        )
      ).result.requestId,
    ).toBe(fixture.accepted.request.id);
  });

  it.each(["the project is deleted", "the person is removed"] as const)(
    "tells only the worker holding an accepted export that its access ended when %s (#1020)",
    async (how) => {
      const fixture = await createAcceptedLoggedExportResultFixture();
      const { catalog, owner, accepted } = fixture;
      const { projectId } = accepted.request;
      const held = {
        workerId: accepted.workerId,
        workerEpoch: accepted.workerEpoch,
        deliveryId: accepted.deliveryId,
        generation: accepted.generation,
        reservationToken: accepted.reservationToken,
      };
      const started = await catalog.startLoggedExportExecution(owner, held);
      if (started.status !== "started") throw new Error("Expected a start.");
      const { executionId, attempt, leaseToken } = started.execution;

      if (how === "the project is deleted")
        await catalog.changeProjectState(owner, projectId!, "delete", {
          expectedVersion: (await catalog.getProject(owner, projectId!))
            .version,
          idempotencyKey: randomUUID(),
        });
      else
        await fixture.database.query(
          "DELETE FROM project_members WHERE project_id = $1 AND user_id = $2",
          [projectId, owner.userId],
        );

      const identity = {
        schemaVersion: 1 as const,
        requestId: accepted.request.id,
        jobId: accepted.request.jobId,
        projectId: projectId!,
        clipId: accepted.request.clipId!,
      };
      const cleanup = {
        lifecycle: "deleted" as const,
        deletedAt: "2026-08-20T12:00:00.000Z",
      };
      const calls = (as: typeof owner, token = held.reservationToken) => {
        const command = { ...held, reservationToken: token };
        return [
          catalog.startLoggedExportExecution(as, command),
          catalog.heartbeatLoggedExportExecution(as, {
            ...command,
            executionId,
            attempt,
            leaseToken,
          }),
          catalog.reconcileLoggedExportSuccess(as, {
            ...command,
            result: fixture.result,
          }),
          catalog.reconcileLoggedExportFailure(as, {
            ...command,
            result: {
              ...identity,
              attempt: 1,
              error: { code: "renderer_failed", message: "Renderer failed." },
              sourceCleanup: cleanup,
            },
          }),
          catalog.reconcileLoggedExportCanceled(as, {
            ...command,
            executionId,
            leaseToken,
            result: {
              ...identity,
              reason: "execution_lease_lost",
              attempt: 1,
              executionId,
              executionAttempt: 1,
              sourceCleanup: cleanup,
            },
          }),
        ];
      };
      const codes = async (attempts: Array<Promise<unknown>>) =>
        (await Promise.allSettled(attempts)).map((outcome) =>
          outcome.status === "rejected"
            ? (outcome.reason as { code?: string }).code
            : "accepted",
        );
      const stranger = fixtureActor("export-access-stranger");
      await catalog.registerUser(stranger, "Stranger");

      expect(await codes(calls(owner))).toEqual(
        Array(5).fill(LoggedExportAccessEndedCode),
      );
      // A wrong token or another person learns nothing about the project.
      for (const other of [
        await codes(calls(owner, randomUUID())),
        await codes(calls(stranger)),
      ])
        expect(other).not.toContain(LoggedExportAccessEndedCode);
    },
  );

  it("rejects a revoked pinned worker without changing the accepted export", async () => {
    const fixture = await createAcceptedLoggedExportResultFixture();
    await fixture.catalog.revokeExportWorker(fixture.owner, {
      workerId: fixture.worker.workerId,
      epoch: fixture.worker.epoch,
    });
    await expect(
      fixture.catalog.reconcileLoggedExportSuccess(
        fixture.owner,
        reconcileSuccessCommand(fixture),
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      (
        await fixture.database.query<{ state: string }>(
          "SELECT state FROM jobs WHERE id = $1",
          [fixture.accepted.request.jobId],
        )
      ).rows[0]!.state,
    ).toBe("queued");
    expect(
      (
        await fixture.database.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM logged_export_success_results",
        )
      ).rows[0]!.count,
    ).toBe("0");
  });

  it("creates one immutable retry lineage, replays concurrently, and advances only through the newest failed child", async () => {
    const fixture = await createAcceptedLoggedExportResultFixture();
    await fixture.catalog.reconcileLoggedExportFailure(
      fixture.owner,
      reconcileFailureCommand(fixture),
    );
    const parentId = fixture.accepted.request.id;
    const projectId = fixture.accepted.request.projectId!;
    const clipId = fixture.accepted.request.clipId!;
    const before = await fixture.database.query<Record<string, unknown>>(
      `SELECT er.*, j.state AS job_state, j.payload AS job_payload,
              failure.result_json AS failure_result,
              delivery.reservation_token, delivery.worker_id,
              delivery.worker_epoch, delivery.accepted_at
       FROM export_requests er
       JOIN jobs j ON j.id = er.job_id
       JOIN logged_export_failure_results failure
         ON failure.export_request_id = er.id
       JOIN logged_export_deliveries delivery
         ON delivery.id = failure.delivery_id
       WHERE er.id = $1`,
      [parentId],
    );
    const versionBefore = Number(
      (
        await fixture.database.query<{ version: number }>(
          "SELECT version FROM clip_candidates WHERE id = $1",
          [clipId],
        )
      ).rows[0]!.version,
    );
    const command = { idempotencyKey: "retry-terminal-failure-1" };
    const concurrent = await Promise.all([
      fixture.catalog.retryLoggedExport(
        fixture.owner,
        projectId,
        parentId,
        command,
      ),
      fixture.catalog.retryLoggedExport(
        fixture.owner,
        projectId,
        parentId,
        command,
      ),
    ]);
    expect(concurrent[1]).toEqual(concurrent[0]);
    expect(await countOrphanExportJobs(fixture.database, projectId)).toBe(0);
    const child = concurrent[0]!.request;
    expect(child).toMatchObject({
      state: "queued",
      retryOfRequestId: parentId,
      retryOrdinal: 1,
      requestOrigin: fixture.accepted.request.requestOrigin,
      projectId,
      clipId,
    });
    expect(child.id).not.toBe(parentId);
    expect(child.jobId).not.toBe(fixture.accepted.request.jobId);
    expect(retrySnapshot(child)).toEqual(
      retrySnapshot(fixture.accepted.request),
    );
    expect(
      await fixture.catalog.retryLoggedExport(
        fixture.owner,
        projectId,
        parentId,
        command,
      ),
    ).toEqual(concurrent[0]);
    await expect(
      fixture.catalog.retryLoggedExport(fixture.owner, projectId, parentId, {
        idempotencyKey: "branching-retry-forbidden",
      }),
    ).rejects.toMatchObject({ statusCode: 409 });

    const after = await fixture.database.query<Record<string, unknown>>(
      `SELECT er.*, j.state AS job_state, j.payload AS job_payload,
              failure.result_json AS failure_result,
              delivery.reservation_token, delivery.worker_id,
              delivery.worker_epoch, delivery.accepted_at
       FROM export_requests er
       JOIN jobs j ON j.id = er.job_id
       JOIN logged_export_failure_results failure
         ON failure.export_request_id = er.id
       JOIN logged_export_deliveries delivery
         ON delivery.id = failure.delivery_id
       WHERE er.id = $1`,
      [parentId],
    );
    expect(after.rows[0]).toEqual(before.rows[0]);
    expect(
      (
        await fixture.database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM export_requests
           WHERE retry_of_request_id = $1`,
          [parentId],
        )
      ).rows[0]!.count,
    ).toBe("1");
    expect(
      (
        await fixture.database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM sync_events
           WHERE entity_id = $1
             AND event_type = 'clip_candidate.export_retried'`,
          [clipId],
        )
      ).rows[0]!.count,
    ).toBe("1");
    expect(
      Number(
        (
          await fixture.database.query<{ version: number }>(
            "SELECT version FROM clip_candidates WHERE id = $1",
            [clipId],
          )
        ).rows[0]!.version,
      ),
    ).toBe(versionBefore + 1);
    const event = (
      await fixture.database.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM sync_events
         WHERE entity_id = $1
           AND event_type = 'clip_candidate.export_retried'`,
        [clipId],
      )
    ).rows[0]!.payload;
    expect(event).toEqual({
      clipId,
      parentExportRequestId: parentId,
      exportRequestId: child.id,
      jobId: child.jobId,
      retryOrdinal: 1,
    });
    expect(JSON.stringify(event)).not.toMatch(
      /reservation|worker|failure|error|token|path|url/i,
    );
    expect(
      (
        await fixture.database.query<{ snapshots_match: boolean }>(
          `SELECT child.project_id = parent.project_id
                    AND child.clip_id = parent.clip_id
                    AND child.mode = parent.mode
                    AND child.video_snapshot = parent.video_snapshot
                    AND child.selection_snapshot = parent.selection_snapshot
                    AND child.source_language_class = parent.source_language_class
                    AND child.subtitle_tracks_snapshot IS NOT DISTINCT FROM parent.subtitle_tracks_snapshot
                    AND child.preset_snapshot = parent.preset_snapshot
                    AND child.resolved_settings_snapshot = parent.resolved_settings_snapshot
                    AS snapshots_match
           FROM export_requests child
           JOIN export_requests parent ON parent.id = child.retry_of_request_id
           WHERE child.id = $1`,
          [child.id],
        )
      ).rows[0]!.snapshots_match,
    ).toBe(true);
    expect(
      (
        await fixture.database.query<{ count: string }>(
          `SELECT count(*)::text AS count
           FROM logged_export_failure_results
           WHERE export_request_id = $1`,
          [parentId],
        )
      ).rows[0]!.count,
    ).toBe("1");

    const reservedChild = (
      await fixture.catalog.claimLoggedExportDelivery(fixture.owner, {
        workerId: fixture.worker.workerId,
        workerEpoch: fixture.worker.epoch,
      })
    ).delivery!;
    expect(reservedChild.request).toEqual(child);
    expect(JSON.stringify(reservedChild)).not.toContain(
      fixture.accepted.reservationToken,
    );
    const acceptedChild = await fixture.catalog.acceptLoggedExportDelivery(
      fixture.owner,
      {
        workerId: reservedChild.workerId,
        workerEpoch: reservedChild.workerEpoch,
        deliveryId: reservedChild.deliveryId,
        generation: reservedChild.generation,
        reservationToken: reservedChild.reservationToken,
      },
    );
    await fixture.catalog.reconcileLoggedExportFailure(fixture.owner, {
      workerId: acceptedChild.workerId,
      workerEpoch: acceptedChild.workerEpoch,
      deliveryId: acceptedChild.deliveryId,
      generation: acceptedChild.generation,
      reservationToken: acceptedChild.reservationToken,
      result: loggedExportFailureFixture(acceptedChild.request),
    });
    const grandchild = (
      await fixture.catalog.retryLoggedExport(
        fixture.owner,
        projectId,
        child.id,
        { idempotencyKey: "retry-terminal-failure-2" },
      )
    ).request;
    expect(grandchild).toMatchObject({
      retryOfRequestId: child.id,
      retryOrdinal: 2,
      state: "queued",
    });
    expect(retrySnapshot(grandchild)).toEqual(retrySnapshot(child));
    const childPayload = (
      await fixture.database.query<{ payload: Record<string, unknown> }>(
        "SELECT payload FROM jobs WHERE id = $1",
        [child.jobId],
      )
    ).rows[0]!.payload;
    expect(childPayload).toMatchObject({
      exportRequestId: child.id,
      retryOfRequestId: parentId,
      retryOrdinal: 1,
    });
    expect(childPayload).not.toHaveProperty("projectId");
    expect(JSON.stringify(childPayload)).not.toContain(
      reconcileFailureCommand(fixture).result.error.message,
    );
    expect(JSON.stringify(childPayload)).not.toContain(
      fixture.accepted.reservationToken,
    );
    expect(await countOrphanExportJobs(fixture.database, projectId)).toBe(0);
  });

  it("serializes divergent concurrent retries without leaving an orphan export job", async () => {
    const fixture = await createAcceptedLoggedExportResultFixture();
    await fixture.catalog.reconcileLoggedExportFailure(
      fixture.owner,
      reconcileFailureCommand(fixture),
    );
    const parentId = fixture.accepted.request.id;
    const projectId = fixture.accepted.request.projectId!;

    const results = await Promise.allSettled([
      fixture.catalog.retryLoggedExport(fixture.owner, projectId, parentId, {
        idempotencyKey: "divergent-concurrent-a",
      }),
      fixture.catalog.retryLoggedExport(fixture.owner, projectId, parentId, {
        idempotencyKey: "divergent-concurrent-b",
      }),
    ]);
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(
      1,
    );
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toMatchObject({ statusCode: 409 });
    expect(
      (
        await fixture.database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM export_requests
           WHERE retry_of_request_id = $1`,
          [parentId],
        )
      ).rows[0]!.count,
    ).toBe("1");
    expect(await countOrphanExportJobs(fixture.database, projectId)).toBe(0);
  });

  it("authorizes retry writers and rejects ineligible or inconsistent parents without mutation", async () => {
    const terminal = await createAcceptedLoggedExportResultFixture();
    await terminal.catalog.reconcileLoggedExportFailure(
      terminal.owner,
      reconcileFailureCommand(terminal),
    );
    const projectId = terminal.accepted.request.projectId!;
    const viewer = fixtureActor("retry-viewer");
    const outsider = fixtureActor("retry-outsider");
    await terminal.catalog.registerUser(viewer, "Retry viewer");
    await terminal.catalog.registerUser(outsider, "Retry outsider");
    await inviteAndAcceptFixtureMember(
      terminal.catalog,
      terminal.owner,
      projectId,
      viewer.userId,
      "viewer",
    );
    for (const actor of [viewer, outsider]) {
      await expect(
        terminal.catalog.retryLoggedExport(
          actor,
          projectId,
          terminal.accepted.request.id,
          { idempotencyKey: `forbidden-${actor.userId}` },
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
    }
    await terminal.database.query(
      "DELETE FROM project_members WHERE project_id = $1 AND user_id = $2",
      [projectId, terminal.owner.userId],
    );
    await expect(
      terminal.catalog.retryLoggedExport(
        terminal.owner,
        projectId,
        terminal.accepted.request.id,
        { idempotencyKey: "lost-membership" },
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(
      (
        await terminal.database.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM export_requests WHERE retry_of_request_id IS NOT NULL",
        )
      ).rows[0]!.count,
    ).toBe("0");
    await terminal.database.query(
      `INSERT INTO project_members
         (project_id, user_id, role, version, created_at, updated_at)
       VALUES ($1, $2, 'owner', 1, now(), now())`,
      [projectId, terminal.owner.userId],
    );
    for (const state of [
      "queued",
      "claimed",
      "processing",
      "needs_user_action",
      "complete",
      "canceled",
    ]) {
      await terminal.database.query(
        "UPDATE jobs SET state = $1 WHERE id = $2",
        [state, terminal.accepted.request.jobId],
      );
      await expect(
        terminal.catalog.retryLoggedExport(
          terminal.owner,
          projectId,
          terminal.accepted.request.id,
          { idempotencyKey: `ineligible-job-${state}` },
        ),
      ).rejects.toMatchObject({ statusCode: 409 });
    }
    await terminal.database.query(
      "UPDATE jobs SET state = 'failed' WHERE id = $1",
      [terminal.accepted.request.jobId],
    );
    for (const state of ["not_requested", "queued", "processing", "complete"]) {
      await terminal.database.query(
        "UPDATE clip_candidates SET export_status = $1 WHERE id = $2",
        [state, terminal.accepted.request.clipId],
      );
      await expect(
        terminal.catalog.retryLoggedExport(
          terminal.owner,
          projectId,
          terminal.accepted.request.id,
          { idempotencyKey: `ineligible-clip-${state}` },
        ),
      ).rejects.toMatchObject({ statusCode: 409 });
    }
    expect(await countOrphanExportJobs(terminal.database, projectId)).toBe(0);

    const inconsistent = await createAcceptedLoggedExportResultFixture();
    await inconsistent.catalog.reconcileLoggedExportFailure(
      inconsistent.owner,
      reconcileFailureCommand(inconsistent),
    );
    await inconsistent.database.query(
      `UPDATE jobs SET payload = payload || '{"unexpected":"mutation"}'::jsonb
       WHERE id = $1`,
      [inconsistent.accepted.request.jobId],
    );
    await expect(
      inconsistent.catalog.retryLoggedExport(
        inconsistent.owner,
        inconsistent.accepted.request.projectId!,
        inconsistent.accepted.request.id,
        { idempotencyKey: "inconsistent-parent" },
      ),
    ).rejects.toMatchObject({ statusCode: 409 });

    const queued = await createAcceptedLoggedExportResultFixture();
    await expect(
      queued.catalog.retryLoggedExport(
        queued.owner,
        queued.accepted.request.projectId!,
        queued.accepted.request.id,
        { idempotencyKey: "queued-parent" },
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    const successful = await createAcceptedLoggedExportResultFixture();
    await successful.catalog.reconcileLoggedExportSuccess(
      successful.owner,
      reconcileSuccessCommand(successful),
    );
    await expect(
      successful.catalog.retryLoggedExport(
        successful.owner,
        successful.accepted.request.projectId!,
        successful.accepted.request.id,
        { idempotencyKey: "successful-parent" },
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    const missingFailure = await createAcceptedLoggedExportResultFixture();
    await missingFailure.database.query(
      "UPDATE jobs SET state = 'canceled' WHERE id = $1",
      [missingFailure.accepted.request.jobId],
    );
    await missingFailure.database.query(
      "UPDATE clip_candidates SET export_status = 'failed' WHERE id = $1",
      [missingFailure.accepted.request.clipId],
    );
    await expect(
      missingFailure.catalog.retryLoggedExport(
        missingFailure.owner,
        missingFailure.accepted.request.projectId!,
        missingFailure.accepted.request.id,
        { idempotencyKey: "canceled-parent" },
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
  }, 60_000);

  it("cancels queued unaccepted work atomically and excludes it from delivery", async () => {
    const database = await createCatalogTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
      () => new Date("2026-08-21T16:00:00.000Z"),
    );
    const owner = fixtureActor("queued-cancel-owner");
    await catalog.registerUser(owner, "Queued cancel owner");
    const fixture = await createLoggedExportFixture(
      catalog,
      owner,
      "queued-cancel",
    );
    const advertisement = currentExportWorkerAdvertisement({
      ffmpegVersion: "8.1.2",
      encoders: ["libx264", "mov_text"],
      muxers: ["mp4"],
      filters: ["scale", "fps"],
    });
    const worker = { workerId: randomUUID(), epoch: 1, ...advertisement };
    await catalog.registerExportWorker(owner, worker);
    const reserved = (
      await catalog.claimLoggedExportDelivery(owner, {
        workerId: worker.workerId,
        workerEpoch: worker.epoch,
      })
    ).delivery!;
    const viewer = fixtureActor("queued-cancel-viewer");
    const outsider = fixtureActor("queued-cancel-outsider");
    await catalog.registerUser(viewer, "Queued cancel viewer");
    await catalog.registerUser(outsider, "Queued cancel outsider");
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      fixture.projectId,
      viewer.userId,
      "viewer",
    );
    for (const actor of [viewer, outsider]) {
      await expect(
        catalog.cancelLoggedExport(
          actor,
          fixture.projectId,
          fixture.request.id,
          { idempotencyKey: `forbidden-${actor.userId}` },
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
    }
    const canceled = await catalog.cancelLoggedExport(
      owner,
      fixture.projectId,
      fixture.request.id,
      { idempotencyKey: "cancel-queued-1" },
    );
    expect(canceled).toMatchObject({
      outcome: "canceled",
      request: { state: "canceled" },
    });
    expect(
      await catalog.cancelLoggedExport(
        owner,
        fixture.projectId,
        fixture.request.id,
        { idempotencyKey: "cancel-queued-1" },
      ),
    ).toEqual(canceled);
    const row = await database.query<Record<string, unknown>>(
      "SELECT * FROM logged_export_canceled_results WHERE export_request_id = $1",
      [fixture.request.id],
    );
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0]!.delivery_id).toBeNull();
    await expect(
      catalog.acceptLoggedExportDelivery(owner, {
        workerId: worker.workerId,
        workerEpoch: worker.epoch,
        deliveryId: reserved.deliveryId,
        generation: reserved.generation,
        reservationToken: reserved.reservationToken,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(JSON.stringify(row.rows[0])).not.toMatch(
      /reservation_token|lease_token|owner_user_id|source_identity|path|url/i,
    );
  });

  it("starts one exact execution, observes cancel intent, and reconciles cancellation exclusively", async () => {
    const clock = { now: new Date("2026-08-21T17:00:00.000Z") };
    const fixture = await createAcceptedLoggedExportResultFixture(clock);
    const credential = {
      workerId: fixture.accepted.workerId,
      workerEpoch: fixture.accepted.workerEpoch,
      deliveryId: fixture.accepted.deliveryId,
      generation: fixture.accepted.generation,
      reservationToken: fixture.accepted.reservationToken,
    };
    const started = await fixture.catalog.startLoggedExportExecution(
      fixture.owner,
      credential,
    );
    expect(started).toMatchObject({
      status: "started",
      execution: { attempt: 1, requestId: fixture.accepted.request.id },
    });
    if (started.status !== "started") throw new Error("execution not started");
    expect(
      await fixture.catalog.startLoggedExportExecution(
        fixture.owner,
        credential,
      ),
    ).toMatchObject({
      status: "started",
      execution: {
        executionId: started.execution.executionId,
        leaseToken: started.execution.leaseToken,
      },
    });
    const cancel = await fixture.catalog.cancelLoggedExport(
      fixture.owner,
      fixture.accepted.request.projectId!,
      fixture.accepted.request.id,
      { idempotencyKey: "cancel-executing-1" },
    );
    expect(cancel.outcome).toBe("cancel_requested");
    expect(
      await fixture.catalog.startLoggedExportExecution(
        fixture.owner,
        credential,
      ),
    ).toMatchObject({
      status: "started",
      execution: {
        executionId: started.execution.executionId,
        cancelRequestedAt: cancel.cancelRequestedAt,
      },
    });
    await expect(
      fixture.catalog.heartbeatLoggedExportExecution(fixture.owner, {
        ...credential,
        executionId: started.execution.executionId,
        attempt: started.execution.attempt,
        leaseToken: randomUUID(),
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    const heartbeat = await fixture.catalog.heartbeatLoggedExportExecution(
      fixture.owner,
      {
        ...credential,
        executionId: started.execution.executionId,
        attempt: started.execution.attempt,
        leaseToken: started.execution.leaseToken,
        progress: {
          schemaVersion: 1,
          executionId: started.execution.executionId,
          requestId: fixture.accepted.request.id,
          attempt: started.execution.attempt,
          sequence: 1,
          stage: "rendering",
          basisPoints: 3_500,
          updatedAt: clock.now.toISOString(),
        },
      },
    );
    expect(heartbeat.execution.cancelRequestedAt).toBe(
      cancel.cancelRequestedAt,
    );
    expect(heartbeat.progress).toMatchObject({
      sequence: 1,
      stage: "rendering",
      basisPoints: 3_500,
    });
    expect(
      await fixture.catalog.getLoggedExportProgress(
        fixture.owner,
        fixture.accepted.request.projectId!,
        fixture.accepted.request.id,
      ),
    ).toMatchObject({
      requestId: fixture.accepted.request.id,
      jobId: fixture.accepted.request.jobId,
      state: "processing",
      progress: { executionId: started.execution.executionId, sequence: 1 },
    });
    expect(
      await fixture.catalog.startLoggedExportExecution(
        fixture.owner,
        credential,
      ),
    ).toMatchObject({
      status: "started",
      progress: { executionId: started.execution.executionId, sequence: 1 },
    });
    await expect(
      fixture.catalog.heartbeatLoggedExportExecution(fixture.owner, {
        ...credential,
        executionId: started.execution.executionId,
        attempt: started.execution.attempt,
        leaseToken: started.execution.leaseToken,
        progress: {
          ...heartbeat.progress!,
          sequence: 2,
          stage: "acquiring_source",
          basisPoints: 3_600,
        },
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    const outsider = fixtureActor("progress-outsider");
    await fixture.catalog.registerUser(outsider, "Progress outsider");
    await expect(
      fixture.catalog.getLoggedExportProgress(
        outsider,
        fixture.accepted.request.projectId!,
        fixture.accepted.request.id,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    const result = {
      schemaVersion: 1 as const,
      requestId: fixture.accepted.request.id,
      jobId: fixture.accepted.request.jobId,
      projectId: fixture.accepted.request.projectId!,
      clipId: fixture.accepted.request.clipId!,
      reason: "user_requested" as const,
      attempt: 0,
      sourceCleanup: { lifecycle: "not_started" as const },
      executionId: started.execution.executionId,
      executionAttempt: started.execution.attempt,
    };
    const reconciled = await fixture.catalog.reconcileLoggedExportCanceled(
      fixture.owner,
      {
        ...credential,
        executionId: started.execution.executionId,
        leaseToken: started.execution.leaseToken,
        result,
      },
    );
    expect(reconciled.result).toEqual(result);
    expect(
      await fixture.catalog.reconcileLoggedExportCanceled(fixture.owner, {
        ...credential,
        executionId: started.execution.executionId,
        leaseToken: started.execution.leaseToken,
        result,
      }),
    ).toEqual(reconciled);
    await expect(
      fixture.catalog.reconcileLoggedExportCanceled(fixture.owner, {
        ...credential,
        executionId: started.execution.executionId,
        leaseToken: started.execution.leaseToken,
        result: { ...result, reason: "execution_lease_lost" },
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      fixture.catalog.reconcileLoggedExportSuccess(
        fixture.owner,
        reconcileSuccessCommand(fixture),
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      fixture.catalog.reconcileLoggedExportFailure(
        fixture.owner,
        reconcileFailureCommand(fixture),
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    await fixture.catalog.registerExportWorker(fixture.owner, {
      ...fixture.worker,
      epoch: fixture.worker.epoch + 1,
    });
    await expect(
      fixture.catalog.startLoggedExportExecution(fixture.owner, credential),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("closes accepted but never-started work with attempt-zero evidence", async () => {
    const fixture = await createAcceptedLoggedExportResultFixture();
    const credential = {
      workerId: fixture.accepted.workerId,
      workerEpoch: fixture.accepted.workerEpoch,
      deliveryId: fixture.accepted.deliveryId,
      generation: fixture.accepted.generation,
      reservationToken: fixture.accepted.reservationToken,
    };
    const cancel = await fixture.catalog.cancelLoggedExport(
      fixture.owner,
      fixture.accepted.request.projectId!,
      fixture.accepted.request.id,
      { idempotencyKey: "cancel-accepted-not-started" },
    );
    expect(cancel.outcome).toBe("cancel_requested");
    await expect(
      fixture.catalog.startLoggedExportExecution(fixture.owner, credential),
    ).resolves.toEqual({
      status: "cancel_requested",
      cancelRequestedAt: cancel.cancelRequestedAt,
    });
    const result = {
      schemaVersion: 1 as const,
      requestId: fixture.accepted.request.id,
      jobId: fixture.accepted.request.jobId,
      projectId: fixture.accepted.request.projectId!,
      clipId: fixture.accepted.request.clipId!,
      reason: "user_requested" as const,
      attempt: 0,
      sourceCleanup: { lifecycle: "not_started" as const },
    };
    await expect(
      fixture.catalog.reconcileLoggedExportCanceled(fixture.owner, {
        ...credential,
        result,
      }),
    ).resolves.toMatchObject({ result });
    expect(
      (
        await fixture.database.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM logged_export_executions WHERE export_request_id = $1",
          [fixture.accepted.request.id],
        )
      ).rows[0]!.count,
    ).toBe("0");

    const { catalog, owner, accepted, worker } = fixture;
    const { projectId, clipId } = result;
    const restart = (
      key: string,
      origin: "clip_library" | "selection_action" = "clip_library",
      confirmedCanceledRequestId = accepted.request.id,
    ) =>
      createLoggedExportFromClip(
        catalog,
        owner,
        projectId,
        clipId,
        key,
        "h264",
        "confirmed_english",
        origin,
        undefined,
        origin === "clip_library" ? confirmedCanceledRequestId : undefined,
      );
    const attempts = await Promise.allSettled([
      restart("fresh-a"),
      restart("fresh-b"),
    ]);
    const winners = attempts.flatMap((attempt) =>
      attempt.status === "fulfilled" ? [attempt.value] : [],
    );
    expect(winners).toHaveLength(1);
    expect(
      attempts.find((attempt) => attempt.status === "rejected"),
    ).toMatchObject({
      reason: { statusCode: 409 },
    });
    const [replacement] = winners;
    expect(replacement!.id).not.toBe(accepted.request.id);
    expect(replacement!.retryOfRequestId).toBeUndefined();
    await expect(
      restart("other-entry-point", "selection_action"),
    ).rejects.toMatchObject({ statusCode: 409 });

    await expect(
      catalog.reconcileLoggedExportCanceled(owner, { ...credential, result }),
    ).resolves.toMatchObject({ result });
    await expect(
      catalog.reconcileLoggedExportSuccess(
        owner,
        reconcileSuccessCommand(fixture),
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      catalog.reconcileLoggedExportFailure(
        owner,
        reconcileFailureCommand(fixture),
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    const library = () =>
      catalog.listClipLibrary(owner, projectId, {
        limit: 1,
        clipId,
        completed: "any",
      });
    expect((await library()).entries[0]).toMatchObject({
      clip: { exportStatus: "queued" },
      currentLeaves: [{ requestId: replacement!.id, state: "queued" }],
    });

    const delivery = (
      await catalog.claimLoggedExportDelivery(owner, {
        workerId: worker.workerId,
        workerEpoch: worker.epoch,
      })
    ).delivery!;
    const replacementCredential = {
      workerId: worker.workerId,
      workerEpoch: worker.epoch,
      deliveryId: delivery.deliveryId,
      generation: delivery.generation,
      reservationToken: delivery.reservationToken,
    };
    await catalog.acceptLoggedExportDelivery(owner, replacementCredential);
    const completed = await catalog.reconcileLoggedExportSuccess(owner, {
      ...replacementCredential,
      result: loggedExportSuccessFixture(replacement!, replacement!.createdAt),
    });
    expect((await library()).entries[0]).toMatchObject({
      clip: { exportStatus: "complete" },
      currentLeaves: [{ requestId: replacement!.id, state: "complete" }],
    });
    await expect(
      catalog.getLoggedExportRequest(owner, projectId, accepted.request.id),
    ).resolves.toMatchObject({ state: "canceled" });

    const settingsSelection = {
      base: "application_default" as const,
      overrides: {},
    };
    const preview = await catalog.previewProjectExportSettings(
      owner,
      projectId,
      {
        sourceLanguageClass: "confirmed_english",
        selection: settingsSelection,
      },
    );
    const reexport = await catalog.reexportArtifactVersion(
      owner,
      projectId,
      clipId,
      completed.id,
      {
        idempotencyKey: "reexport-completed",
        requestOrigin: "clip_library",
        sourceLanguageClass: "confirmed_english",
        sourceRights: accepted.request.sourceRights!,
        settingsSelection,
        expectedResolutionFingerprint: preview.snapshot.resolutionFingerprint!,
      },
    );
    await catalog.cancelLoggedExport(owner, projectId, reexport.id, {
      idempotencyKey: "cancel-reexport",
    });
    // Both cancellations happened at the same fixture time. The later clip
    // version identifies the current one even when request timestamps tie.
    expect((await library()).entries[0]).toMatchObject({
      clip: { exportStatus: "canceled" },
      currentLeaves: [
        { requestId: reexport.id, state: "canceled" },
        { requestId: replacement!.id, state: "complete" },
      ],
    });
    await expect(restart("stale-confirmation")).rejects.toThrow(
      "Refresh the current export",
    );
    await expect(
      restart("fresh-confirmation", "clip_library", reexport.id),
    ).resolves.toMatchObject({ state: "queued" });
  });

  it("expires stale execution ownership without allowing another attempt", async () => {
    const clock = { now: new Date("2026-08-21T18:00:00.000Z") };
    const fixture = await createAcceptedLoggedExportResultFixture(clock);
    const credential = {
      workerId: fixture.accepted.workerId,
      workerEpoch: fixture.accepted.workerEpoch,
      deliveryId: fixture.accepted.deliveryId,
      generation: fixture.accepted.generation,
      reservationToken: fixture.accepted.reservationToken,
    };
    const started = await fixture.catalog.startLoggedExportExecution(
      fixture.owner,
      credential,
    );
    if (started.status !== "started") throw new Error("execution not started");
    clock.now = new Date("2026-08-21T18:00:31.000Z");
    await expect(
      fixture.catalog.heartbeatLoggedExportExecution(fixture.owner, {
        ...credential,
        executionId: started.execution.executionId,
        attempt: started.execution.attempt,
        leaseToken: started.execution.leaseToken,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    const result = {
      schemaVersion: 1 as const,
      requestId: fixture.accepted.request.id,
      jobId: fixture.accepted.request.jobId,
      projectId: fixture.accepted.request.projectId!,
      clipId: fixture.accepted.request.clipId!,
      reason: "execution_lease_lost" as const,
      attempt: 0,
      sourceCleanup: { lifecycle: "not_started" as const },
      executionId: started.execution.executionId,
      executionAttempt: started.execution.attempt,
    };
    await expect(
      fixture.catalog.reconcileLoggedExportCanceled(fixture.owner, {
        ...credential,
        executionId: started.execution.executionId,
        leaseToken: started.execution.leaseToken,
        result,
      }),
    ).resolves.toMatchObject({ result });
    const executions = await fixture.database.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM logged_export_executions WHERE export_request_id = $1",
      [fixture.accepted.request.id],
    );
    expect(executions.rows[0]!.count).toBe("1");
  });
});

describe("Clip Library export creation", () => {
  it("delivers a hosted Library named preset unchanged to Desktop after waiting", async () => {
    const database = await createCatalogTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
      () => new Date("2026-08-22T12:00:00.000Z"),
    );
    const owner = fixtureActor("hosted-library-delivery");
    await catalog.registerUser(owner, "Hosted Library owner");
    const project = await catalog.createProject(owner, {
      name: "Hosted Library",
    });
    await confirmRightsBasis(catalog, owner, project.id);
    const [clip] = await createBatchClips(catalog, owner, project.id, 1);
    const preset = await catalog.createProjectExportPreset(owner, project.id, {
      idempotencyKey: "hosted-library-preset",
      name: "Hosted editing",
      description: "Fixture preset",
      settings: editingSettings,
    });
    const selection = {
      base: "context_default" as const,
      selectedPreset: {
        scope: "project" as const,
        presetId: preset.id,
        presetVersion: preset.currentVersion,
      },
      overrides: {},
    };
    const preview = await catalog.previewProjectExportSettings(
      owner,
      project.id,
      {
        sourceLanguageClass: "confirmed_english",
        selection,
      },
    );
    const rights = sourceRightsForVideo(clip!.video.youtubeVideoId);
    const queued = await catalog.createClipExport(owner, project.id, clip!.id, {
      idempotencyKey: "hosted-library-request",
      requestOrigin: "clip_library",
      sourceLanguageClass: "confirmed_english",
      settingsSelection: selection,
      expectedResolutionFingerprint: preview.snapshot.resolutionFingerprint!,
      sourceRights: rights,
    });
    expect(queued.state).toBe("queued");
    const waiting = await catalog.listClipLibrary(owner, project.id, {
      clipId: clip!.id,
      limit: 1,
      completed: "any",
    });
    expect(waiting.entries[0]?.currentLeaves).toMatchObject([
      { requestId: queued.id, state: "queued" },
    ]);
    const worker = {
      workerId: randomUUID(),
      epoch: 1,
      ...currentExportWorkerAdvertisement({
        ffmpegVersion: "8.1.2",
        encoders: ["libx264", "mov_text"],
        muxers: ["mp4"],
        filters: ["scale", "fps"],
      }),
    };
    await catalog.registerExportWorker(owner, worker);
    const claimed = await catalog.claimLoggedExportDelivery(owner, {
      workerId: worker.workerId,
      workerEpoch: worker.epoch,
    });
    expect(claimed.delivery?.request).toMatchObject({
      id: queued.id,
      clipId: clip!.id,
      requestOrigin: "clip_library",
      selection: queued.selection,
      preset: queued.preset,
      sourceRights: rights,
      resolvedSettingsSnapshot: queued.resolvedSettingsSnapshot,
    });
  });

  it("adopts an exact lost-response replay but rejects a second independent request", async () => {
    const database = await createCatalogTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
      () => new Date("2026-08-22T12:00:00.000Z"),
    );
    const owner = fixtureActor("clip-library-export-owner");
    await catalog.registerUser(owner, "Clip Library export owner");
    const project = await catalog.createProject(owner, {
      name: "Clip Library export project",
    });
    await confirmRightsBasis(catalog, owner, project.id);
    const [clip] = await createBatchClips(catalog, owner, project.id, 1);
    const create = () =>
      createLoggedExportFromClip(
        catalog,
        owner,
        project.id,
        clip!.id,
        "clip-library-lost-response",
        "h264",
        "confirmed_english",
        "clip_library",
      );
    const [first, concurrentReplay] = await Promise.all([create(), create()]);
    expect(concurrentReplay).toEqual(first);

    expect(await create()).toEqual(first);
    await expect(
      createLoggedExportFromClip(
        catalog,
        owner,
        project.id,
        clip!.id,
        "clip-library-second-request",
        "h264",
        "confirmed_english",
        "clip_library",
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      (
        await database.query<{ count: string }>(
          "SELECT COUNT(*)::text AS count FROM export_requests WHERE clip_id = $1",
          [clip!.id],
        )
      ).rows[0]!.count,
    ).toBe("1");
  });
});

describe("logged export batches", () => {
  it("creates and replays one atomic sanitized batch with isolated derived status", async () => {
    const database = await createCatalogTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
      () => new Date("2026-08-22T12:00:00.000Z"),
    );
    const owner = fixtureActor("batch-owner");
    await catalog.registerUser(owner, "Batch owner");
    const project = await catalog.createProject(owner, {
      name: "Batch project",
    });
    await confirmRightsBasis(catalog, owner, project.id);
    const clips = await createBatchClips(catalog, owner, project.id, 3);
    const command = await createBatchCommand(catalog, owner, project.id, clips);
    const [batch, concurrentReplay] = await Promise.all([
      catalog.createLoggedExportBatch(owner, project.id, command),
      catalog.createLoggedExportBatch(owner, project.id, command),
    ]);
    expect(concurrentReplay).toEqual(batch);
    expect(batch).toMatchObject({
      projectId: project.id,
      summary: {
        total: 3,
        queued: 3,
        complete: 0,
        failed: 0,
        canceled: 0,
        status: "active",
      },
    });
    expect(batch.items.map((item) => item.ordinal)).toEqual([0, 1, 2]);
    expect(new Set(batch.items.map((item) => item.id)).size).toBe(3);
    const membership = await database.query<{
      id: string;
      batch_item_id: string;
    }>("SELECT id, batch_item_id FROM export_requests ORDER BY id");
    expect(
      membership.rows.every((request) => Boolean(request.batch_item_id)),
    ).toBe(true);
    const rightsSnapshots = await database.query<{
      source_rights_snapshot: { youtubeVideoId: string };
      job_source_rights: { youtubeVideoId: string };
    }>(
      `SELECT request.source_rights_snapshot,
              job.payload->'sourceRights' AS job_source_rights
       FROM export_requests request
       JOIN jobs job ON job.id = request.job_id
       ORDER BY request.id`,
    );
    expect(
      rightsSnapshots.rows.map(
        (row) => row.source_rights_snapshot.youtubeVideoId,
      ),
    ).toEqual(
      expect.arrayContaining(clips.map((clip) => clip.video.youtubeVideoId)),
    );
    expect(rightsSnapshots.rows.map((row) => row.job_source_rights)).toEqual(
      rightsSnapshots.rows.map((row) => row.source_rights_snapshot),
    );
    expect(
      await catalog.createLoggedExportBatch(owner, project.id, command),
    ).toEqual(batch);
    expect(
      await catalog.createLoggedExportBatch(owner, project.id, {
        ...command,
        items: command.items.map((item) => ({
          ...item,
          export: { ...item.export, requestOrigin: "authoring_build" },
        })),
      }),
    ).toEqual(batch);
    expect(
      (
        await database.query<{ request_origin: string }>(
          "SELECT request_origin FROM export_requests ORDER BY id",
        )
      ).rows.every(
        ({ request_origin }) => request_origin === "selection_action",
      ),
    ).toBe(true);
    await expect(
      catalog.createClipExport(owner, project.id, clips[0]!.id, {
        ...command.items[0]!.export,
        idempotencyKey: "second-export-for-batch-clip",
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      catalog.createLoggedExportBatch(owner, project.id, {
        ...command,
        items: [...command.items].reverse(),
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await catalog.listLoggedExportBatches(owner, project.id)).toEqual({
      batches: [batch],
    });
    const outsider = fixtureActor("batch-outsider");
    await catalog.registerUser(outsider, "Batch outsider");
    await expect(
      catalog.getLoggedExportBatch(outsider, project.id, batch.id),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(JSON.stringify(batch)).not.toMatch(
      /reservation|leaseToken|workerId|sourceIdentity|artifactLocator|path|url|createdBy/i,
    );

    for (const [index, state] of ["complete", "failed", "canceled"].entries()) {
      await database.query("UPDATE jobs SET state = $1 WHERE id = $2", [
        state,
        batch.items[index]!.currentRequest.jobId,
      ]);
    }
    const mixed = await catalog.getLoggedExportBatch(
      owner,
      project.id,
      batch.id,
    );
    expect(mixed.summary).toMatchObject({
      complete: 1,
      failed: 1,
      canceled: 1,
      status: "mixed_terminal",
    });
    expect(mixed.items.map((item) => item.currentRequest.id)).toEqual(
      batch.items.map((item) => item.currentRequest.id),
    );
  });

  it("rolls back invalid siblings and keeps retry lineage on its batch item", async () => {
    const database = await createCatalogTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
      () => new Date("2026-08-22T13:00:00.000Z"),
    );
    const owner = fixtureActor("batch-retry-owner");
    await catalog.registerUser(owner, "Batch retry owner");
    const project = await catalog.createProject(owner, {
      name: "Batch retry project",
    });
    await confirmRightsBasis(catalog, owner, project.id);
    const clips = await createBatchClips(catalog, owner, project.id, 2);
    const command = await createBatchCommand(catalog, owner, project.id, clips);
    await expect(
      catalog.createLoggedExportBatch(owner, project.id, {
        ...command,
        idempotencyKey: "invalid-batch",
        items: [
          command.items[0]!,
          { ...command.items[1]!, clipId: randomUUID() },
        ],
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(
      (
        await database.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM logged_export_batches",
        )
      ).rows[0]!.count,
    ).toBe("0");
    expect(await countOrphanExportJobs(database, project.id)).toBe(0);
    const batch = await catalog.createLoggedExportBatch(
      owner,
      project.id,
      command,
    );

    const advertisement = currentExportWorkerAdvertisement({
      ffmpegVersion: "8.1.2",
      encoders: ["libx264", "mov_text"],
      muxers: ["mp4"],
      filters: ["scale", "fps"],
    });
    const worker = { workerId: randomUUID(), epoch: 1, ...advertisement };
    await catalog.registerExportWorker(owner, worker);
    const reserved = (
      await catalog.claimLoggedExportDelivery(owner, {
        workerId: worker.workerId,
        workerEpoch: worker.epoch,
      })
    ).delivery!;
    expect(reserved.sourceGroup).toEqual({
      batchId: batch.id,
      batchItemId: reserved.request.batchItemId,
    });
    const accepted = await catalog.acceptLoggedExportDelivery(owner, {
      workerId: worker.workerId,
      workerEpoch: worker.epoch,
      deliveryId: reserved.deliveryId,
      generation: reserved.generation,
      reservationToken: reserved.reservationToken,
    });
    await catalog.reconcileLoggedExportFailure(owner, {
      workerId: accepted.workerId,
      workerEpoch: accepted.workerEpoch,
      deliveryId: accepted.deliveryId,
      generation: accepted.generation,
      reservationToken: accepted.reservationToken,
      result: loggedExportFailureFixture(accepted.request),
    });
    const failedClip = await catalog.getClipCandidate(
      owner,
      project.id,
      accepted.request.clipId!,
    );
    expect(failedClip.exportStatus).toBe("failed");
    await expect(
      catalog.reviseClipRange(owner, project.id, failedClip.id, {
        expectedVersion: failedClip.version,
        selection: {
          selectionType: "player_time_range",
          sourceStartMs: 500,
          sourceEndMs: 2_500,
          exportStartMs: 100,
          exportEndMs: 3_000,
          origin: "manual_player",
          speechStatus: "speech",
        },
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("failed batch export"),
    });
    expect(
      await catalog.getClipCandidate(owner, project.id, failedClip.id),
    ).toEqual(failedClip);
    const retried = await catalog.retryLoggedExport(
      owner,
      project.id,
      accepted.request.id,
      { idempotencyKey: "batch-item-retry" },
    );
    const failedItem = batch.items.find(
      (item) => item.currentRequest.id === accepted.request.id,
    )!;
    expect(retried.request).toMatchObject({
      batchItemId: failedItem.id,
      retryOfRequestId: accepted.request.id,
      retryOrdinal: 1,
      sourceRights: accepted.request.sourceRights,
    });
    const afterRetry = await catalog.getLoggedExportBatch(
      owner,
      project.id,
      batch.id,
    );
    expect(
      afterRetry.items.find((item) => item.id === failedItem.id)!
        .currentRequest,
    ).toMatchObject({ id: retried.request.id, state: "queued" });
    expect(afterRetry.summary).toMatchObject({ queued: 2, status: "active" });
  });

  it("batches and retries attested no-speech requests without changing selection evidence", async () => {
    const database = await createCatalogTestDatabase();
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
      () => new Date("2026-08-24T12:00:00.000Z"),
    );
    const owner = fixtureActor("batch-no-speech-owner");
    const user = await catalog.registerUser(
      owner,
      "Batch No Speech Owner",
      "batch_no_speech_owner",
    );
    const project = await catalog.createProject(owner, {
      name: "No-speech batch project",
    });
    await confirmRightsBasis(catalog, owner, project.id);
    const noSpeechAttestation = {
      schemaVersion: 1 as const,
      actor: {
        id: user.id,
        handle: user.handle,
        displayName: user.displayName,
      },
      attestedAt: "2026-08-24T12:00:00.000Z",
    };
    const clips = await Promise.all(
      [0, 1].map((index) =>
        catalog.createClipCandidate(owner, project.id, {
          idempotencyKey: `batch-no-speech-clip-${index}`,
          video: {
            youtubeVideoId: `BatchNoSpeech${index}`,
            canonicalUrl: `https://www.youtube.com/watch?v=BatchNoSpeech${index}`,
            title: `Batch no-speech ${index}`,
            sourceLanguage: "en",
          },
          selection: {
            selectionType: "player_time_range",
            sourceStartMs: 1_000 + index * 2_000,
            sourceEndMs: 2_000 + index * 2_000,
            exportStartMs: 500 + index * 2_000,
            exportEndMs: 2_500 + index * 2_000,
            origin: "manual_player",
            speechStatus: "no_speech",
            noSpeechAttestation,
          },
          notes: `Silent batch range ${index}.`,
          tags: [],
        }),
      ),
    );
    const settingsSelection = {
      base: "application_default" as const,
      overrides: {},
    };
    const preview = await catalog.previewProjectExportSettings(
      owner,
      project.id,
      {
        sourceLanguageClass: "confirmed_english",
        selection: settingsSelection,
      },
    );
    const items = clips.map((clip, index) => ({
      clipId: clip.id,
      export: {
        idempotencyKey: `batch-no-speech-export-${index}`,
        sourceLanguageClass: "confirmed_english" as const,
        noSpeechAttestation,
        settingsSelection,
        expectedResolutionFingerprint: preview.snapshot.resolutionFingerprint!,
        sourceRights: sourceRightsForVideo(clip.video.youtubeVideoId),
      },
    }));
    await expect(
      catalog.createLoggedExportBatch(owner, project.id, {
        idempotencyKey: "invalid-no-speech-batch",
        items: [
          {
            ...items[0]!,
            export: {
              ...items[0]!.export,
              noSpeechAttestation: undefined,
            },
          },
          items[1]!,
        ],
      }),
    ).rejects.toMatchObject({ code: "invalid_language_evidence" });
    expect(
      (
        await database.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM logged_export_batches",
        )
      ).rows[0]!.count,
    ).toBe("0");
    expect(await countOrphanExportJobs(database, project.id)).toBe(0);

    const batch = await catalog.createLoggedExportBatch(owner, project.id, {
      idempotencyKey: "valid-no-speech-batch",
      items,
    });
    expect(batch.summary).toMatchObject({ total: 2, queued: 2 });
    const persisted = await database.query<{
      selection_snapshot: unknown;
      payload_attestation: unknown;
    }>(
      `SELECT request.selection_snapshot,
              job.payload->'noSpeechAttestation' AS payload_attestation
       FROM export_requests request
       JOIN jobs job ON job.id = request.job_id
       ORDER BY request.created_at, request.id`,
    );
    expect(persisted.rows).toHaveLength(2);
    const persistedAttestations = persisted.rows.map((row) => {
      const selection =
        typeof row.selection_snapshot === "string"
          ? (JSON.parse(row.selection_snapshot) as {
              noSpeechAttestation?: unknown;
            })
          : (row.selection_snapshot as {
              noSpeechAttestation?: unknown;
            });
      const payloadAttestation =
        typeof row.payload_attestation === "string"
          ? JSON.parse(row.payload_attestation)
          : row.payload_attestation;
      return {
        selectionAttestation: selection.noSpeechAttestation,
        payloadAttestation,
      };
    });
    expect(persistedAttestations).toEqual(
      Array.from({ length: 2 }, () => ({
        selectionAttestation: noSpeechAttestation,
        payloadAttestation: noSpeechAttestation,
      })),
    );

    const advertisement = currentExportWorkerAdvertisement({
      ffmpegVersion: "8.1.2",
      encoders: ["libx264", "mov_text"],
      muxers: ["mp4"],
      filters: ["scale", "fps"],
    });
    const worker = { workerId: randomUUID(), epoch: 1, ...advertisement };
    await catalog.registerExportWorker(owner, worker);
    const reserved = (
      await catalog.claimLoggedExportDelivery(owner, {
        workerId: worker.workerId,
        workerEpoch: worker.epoch,
      })
    ).delivery!;
    const accepted = await catalog.acceptLoggedExportDelivery(owner, {
      workerId: worker.workerId,
      workerEpoch: worker.epoch,
      deliveryId: reserved.deliveryId,
      generation: reserved.generation,
      reservationToken: reserved.reservationToken,
    });
    expect(accepted.request).toMatchObject({
      selection: clips.find((clip) => clip.id === accepted.request.clipId)!
        .selection,
      noSpeechAttestation,
    });
    await catalog.reconcileLoggedExportFailure(owner, {
      workerId: accepted.workerId,
      workerEpoch: accepted.workerEpoch,
      deliveryId: accepted.deliveryId,
      generation: accepted.generation,
      reservationToken: accepted.reservationToken,
      result: loggedExportFailureFixture(accepted.request),
    });
    const retried = await catalog.retryLoggedExport(
      owner,
      project.id,
      accepted.request.id,
      { idempotencyKey: "retry-no-speech-batch-item" },
    );
    expect(retried.request).toMatchObject({
      retryOfRequestId: accepted.request.id,
      retryOrdinal: 1,
      selection: accepted.request.selection,
      noSpeechAttestation,
      sourceRights: accepted.request.sourceRights,
    });
    expect(retrySnapshot(retried.request)).toEqual(
      retrySnapshot(accepted.request),
    );
  });
});

describe("who confirmed a retried export's source (#1189)", () => {
  it("is whoever made the first request, not who retried it", async () => {
    const clock = { now: new Date("2026-08-20T12:00:00.000Z") };
    const f = await createAcceptedLoggedExportResultFixture(clock);
    const projectId = f.accepted.request.projectId!;
    const editor = fixtureActor("retry-editor");
    await f.catalog.registerUser(editor, "Retry editor");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      projectId,
      editor.userId,
      "editor",
    );
    let accepted = f.accepted;
    const command = () => ({
      workerId: accepted.workerId,
      workerEpoch: accepted.workerEpoch,
      deliveryId: accepted.deliveryId,
      generation: accepted.generation,
      reservationToken: accepted.reservationToken,
    });
    // Two retries, so the whole chain is followed and not only one parent.
    for (const idempotencyKey of ["first-retry", "second-retry"]) {
      await f.catalog.reconcileLoggedExportFailure(f.owner, {
        ...command(),
        result: loggedExportFailureFixture(accepted.request),
      });
      clock.now = new Date(clock.now.getTime() + 1_000);
      await f.catalog.retryLoggedExport(
        editor,
        projectId,
        accepted.request.id,
        { idempotencyKey },
      );
      const reserved = (
        await f.catalog.claimLoggedExportDelivery(f.owner, {
          workerId: f.worker.workerId,
          workerEpoch: f.worker.epoch,
        })
      ).delivery!;
      accepted = await f.catalog.acceptLoggedExportDelivery(f.owner, {
        workerId: f.worker.workerId,
        workerEpoch: f.worker.epoch,
        deliveryId: reserved.deliveryId,
        generation: reserved.generation,
        reservationToken: reserved.reservationToken,
      });
    }
    await f.catalog.reconcileLoggedExportSuccess(f.owner, {
      ...command(),
      result: loggedExportSuccessFixture(
        accepted.request,
        clock.now.toISOString(),
      ),
    });
    const { rows } = await f.database.query(
      `SELECT made.confirmed_by, made.confirmed_at = er.created_at AS then
       FROM clip_footage_confirmations made
       JOIN export_requests er
         ON er.clip_id = made.clip_id AND er.retry_of_request_id IS NULL`,
    );
    expect(rows).toEqual([{ confirmed_by: f.owner.userId, then: true }]);
  });
});

function fixtureActor(name: string): AuthenticatedActor {
  return { userId: randomUUID(), externalSubject: `fixture:${name}` };
}

async function createBatchClips(
  catalog: SharedProjectCatalog,
  actor: AuthenticatedActor,
  projectId: string,
  count: number,
) {
  return Promise.all(
    Array.from({ length: count }, async (_, index) => {
      const trackId = randomUUID();
      return catalog.createClipCandidate(actor, projectId, {
        idempotencyKey: `batch-clip-${index}`,
        video: {
          youtubeVideoId: "M7lc1UVf-VE",
          canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
          title: `Batch fixture ${index}`,
        },
        selection: {
          trackId,
          transcriptVersion: 1,
          firstSegmentId: randomUUID(),
          lastSegmentId: randomUUID(),
          firstTokenId: randomUUID(),
          lastTokenId: randomUUID(),
          transcriptStartMs: 300 + index * 100,
          transcriptEndMs: 2_900 + index * 100,
          exportStartMs: index * 100,
          exportEndMs: 3_400 + index * 100,
          text: `Batch fixture selection ${index}`,
          timingPrecision: "word",
        },
        languageEvidence: {
          schemaVersion: 2,
          native: {
            role: "native",
            language: "en",
            text: `Batch fixture selection ${index}`,
            trackId,
            trackVersion: 1,
            timingPrecision: "word",
          },
          english: {
            role: "english",
            language: "en",
            text: `Batch fixture selection ${index}`,
            trackId,
            trackVersion: 1,
            timingPrecision: "word",
          },
        },
        notes: "",
        tags: [],
      });
    }),
  );
}

function clipCandidateFixtureInput(
  idempotencyKey: string,
  firstComment?: { body: string; sourceTimeMs?: number },
) {
  const trackId = randomUUID();
  return {
    idempotencyKey,
    video: {
      youtubeVideoId: `clip-${idempotencyKey}`.slice(0, 64),
      canonicalUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(
        `clip-${idempotencyKey}`,
      )}`,
      title: `Clip ${idempotencyKey}`,
    },
    selection: {
      trackId,
      transcriptVersion: 1,
      firstSegmentId: randomUUID(),
      lastSegmentId: randomUUID(),
      firstTokenId: randomUUID(),
      lastTokenId: randomUUID(),
      transcriptStartMs: 1_000,
      transcriptEndMs: 3_000,
      exportStartMs: 500,
      exportEndMs: 3_500,
      text: `Selection ${idempotencyKey}`,
      timingPrecision: "word" as const,
    },
    languageEvidence: {
      schemaVersion: 2 as const,
      native: {
        role: "native" as const,
        language: "en",
        text: `Selection ${idempotencyKey}`,
        trackId,
        trackVersion: 1,
        timingPrecision: "word" as const,
      },
      english: {
        role: "english" as const,
        language: "en",
        text: `Selection ${idempotencyKey}`,
        trackId,
        trackVersion: 1,
        timingPrecision: "word" as const,
      },
    },
    notes: "Immutable clip description",
    tags: ["Context"],
    ...(firstComment ? { firstComment } : {}),
  };
}

async function createBatchCommand(
  catalog: SharedProjectCatalog,
  actor: AuthenticatedActor,
  projectId: string,
  clips: Pick<
    Awaited<ReturnType<typeof createBatchClips>>[number],
    "id" | "video"
  >[],
) {
  const selection = {
    base: "application_default" as const,
    overrides: {},
  };
  const preview = await catalog.previewProjectExportSettings(actor, projectId, {
    sourceLanguageClass: "confirmed_english",
    selection,
  });
  return {
    idempotencyKey: "batch-create-1",
    items: clips.map((clip, index) => ({
      clipId: clip.id,
      export: {
        idempotencyKey: `batch-item-${index}`,
        sourceLanguageClass: "confirmed_english" as const,
        settingsSelection: selection,
        expectedResolutionFingerprint: preview.snapshot.resolutionFingerprint!,
        sourceRights: sourceRightsForVideo(clip.video.youtubeVideoId),
      },
    })),
  };
}

async function createLoggedExportFixture(
  catalog: SharedProjectCatalog,
  actor: AuthenticatedActor,
  idempotencyKey: string,
  family: "h264" | "hevc" = "h264",
  sourceLanguageClass: "confirmed_english" | "foreign" = "confirmed_english",
  library?: { targetWorkerId?: string },
) {
  const project = await catalog.createProject(actor, {
    name: `Delivery ${idempotencyKey}`,
  });
  await confirmRightsBasis(catalog, actor, project.id);
  const trackId = randomUUID();
  const clip = await catalog.createClipCandidate(actor, project.id, {
    idempotencyKey: `clip:${idempotencyKey}`,
    video: {
      youtubeVideoId: "M7lc1UVf-VE",
      canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
      title: "Delivery fixture",
    },
    selection: {
      trackId,
      transcriptVersion: 1,
      firstSegmentId: randomUUID(),
      lastSegmentId: randomUUID(),
      firstTokenId: randomUUID(),
      lastTokenId: randomUUID(),
      transcriptStartMs: 300,
      transcriptEndMs: 2_900,
      exportStartMs: 0,
      exportEndMs: 3_400,
      text: "Delivery fixture selection",
      timingPrecision: "word",
    },
    languageEvidence: {
      schemaVersion: 2,
      native: {
        role: "native",
        language: "en",
        text: "Delivery fixture selection",
        trackId,
        trackVersion: 1,
        timingPrecision: "word",
      },
      english: {
        role: "english",
        language: "en",
        text: "Delivery fixture selection",
        trackId,
        trackVersion: 1,
        timingPrecision: "word",
      },
    },
    notes: "",
    tags: [],
  });
  const request = await createLoggedExportFromClip(
    catalog,
    actor,
    project.id,
    clip.id,
    idempotencyKey,
    family,
    sourceLanguageClass,
    library ? "clip_library" : undefined,
    library?.targetWorkerId,
  );
  return { projectId: project.id, clipId: clip.id, request };
}

async function createLoggedExportFromClip(
  catalog: SharedProjectCatalog,
  actor: AuthenticatedActor,
  projectId: string,
  clipId: string,
  idempotencyKey: string,
  family: "h264" | "hevc",
  sourceLanguageClass: "confirmed_english" | "foreign" = "confirmed_english",
  requestOrigin:
    | "selection_action"
    | "clip_library"
    | "authoring_build" = "selection_action",
  targetWorkerId?: string,
  confirmedCanceledRequestId?: string,
) {
  const overrides =
    family === "hevc"
      ? {
          container: "mkv" as const,
          videoCodec: "hevc" as const,
          audioCodec: "aac" as const,
        }
      : {};
  const selection = { base: "application_default" as const, overrides };
  const preview = await catalog.previewProjectExportSettings(actor, projectId, {
    sourceLanguageClass,
    selection,
  });
  const subtitleTracks =
    sourceLanguageClass === "foreign"
      ? {
          original: { trackId: randomUUID(), trackVersion: 3 },
          english: { trackId: randomUUID(), trackVersion: 4 },
        }
      : undefined;
  const clip = await catalog.getClipCandidate(actor, projectId, clipId);
  return catalog.createClipExport(actor, projectId, clipId, {
    idempotencyKey,
    requestOrigin,
    targetWorkerId,
    ...(confirmedCanceledRequestId === undefined
      ? {}
      : { confirmedCanceledRequestId }),
    sourceLanguageClass,
    ...(subtitleTracks ? { subtitleTracks } : {}),
    sourceRights: sourceRightsForVideo(clip.video.youtubeVideoId),
    settingsSelection: selection,
    expectedResolutionFingerprint: preview.snapshot.resolutionFingerprint!,
  });
}

async function createAcceptedLoggedExportResultFixture(
  clock: { now: Date } = { now: new Date("2026-08-20T12:00:00.000Z") },
  sourceLanguageClass: "confirmed_english" | "foreign" = "confirmed_english",
) {
  const database = await createCatalogTestDatabase();
  const catalog = new SharedProjectCatalog(
    database,
    new MemoryTranscriptObjectStore(),
    () => clock.now,
  );
  const owner = fixtureActor("result-owner");
  await catalog.registerUser(owner, "Result owner");
  const { request } = await createLoggedExportFixture(
    catalog,
    owner,
    randomUUID(),
    "h264",
    sourceLanguageClass,
  );
  const advertisement = currentExportWorkerAdvertisement({
    ffmpegVersion: "8.1.2",
    encoders: ["libx264", "mov_text"],
    muxers: ["mp4"],
    filters: ["scale", "fps"],
  });
  const worker = { workerId: randomUUID(), epoch: 1, ...advertisement };
  await catalog.registerExportWorker(owner, worker);
  const reserved = (
    await catalog.claimLoggedExportDelivery(owner, {
      workerId: worker.workerId,
      workerEpoch: worker.epoch,
    })
  ).delivery!;
  const accepted = await catalog.acceptLoggedExportDelivery(owner, {
    workerId: worker.workerId,
    workerEpoch: worker.epoch,
    deliveryId: reserved.deliveryId,
    generation: reserved.generation,
    reservationToken: reserved.reservationToken,
  });
  return {
    database,
    catalog,
    owner,
    worker,
    accepted,
    result: loggedExportSuccessFixture(request, clock.now.toISOString()),
  };
}

function reconcileSuccessCommand(
  fixture: Awaited<ReturnType<typeof createAcceptedLoggedExportResultFixture>>,
) {
  return {
    workerId: fixture.accepted.workerId,
    workerEpoch: fixture.accepted.workerEpoch,
    deliveryId: fixture.accepted.deliveryId,
    generation: fixture.accepted.generation,
    reservationToken: fixture.accepted.reservationToken,
    result: fixture.result,
  };
}

function reconcileFailureCommand(
  fixture: Awaited<ReturnType<typeof createAcceptedLoggedExportResultFixture>>,
) {
  return {
    workerId: fixture.accepted.workerId,
    workerEpoch: fixture.accepted.workerEpoch,
    deliveryId: fixture.accepted.deliveryId,
    generation: fixture.accepted.generation,
    reservationToken: fixture.accepted.reservationToken,
    result: loggedExportFailureFixture(fixture.accepted.request),
  };
}

function loggedExportFailureFixture(
  request: ExportRequest,
): LoggedExportFailureResult {
  return {
    schemaVersion: 1,
    requestId: request.id,
    jobId: request.jobId,
    projectId: request.projectId!,
    clipId: request.clipId!,
    error: {
      code: "export_source_provider_unconfigured",
      message: "Configure an authorized source provider before retrying.",
    },
    attempt: 0,
    sourceCleanup: { lifecycle: "not_started" },
  };
}

function retrySnapshot(request: ExportRequest) {
  return {
    projectId: request.projectId,
    clipId: request.clipId,
    video: request.video,
    selection: request.selection,
    sourceLanguageClass: request.sourceLanguageClass,
    sourceRights: request.sourceRights,
    subtitleTracks: request.subtitleTracks,
    preset: request.preset,
    resolvedSettingsSnapshot: request.resolvedSettingsSnapshot,
  };
}

async function countOrphanExportJobs(
  database: PGlite,
  projectId: string,
): Promise<number> {
  const result = await database.query<{ count: string }>(
    `SELECT count(*)::text AS count
     FROM jobs job
     LEFT JOIN export_requests request ON request.job_id = job.id
     WHERE job.project_id = $1 AND job.kind = 'export' AND request.id IS NULL`,
    [projectId],
  );
  return Number(result.rows[0]!.count);
}

function loggedExportSuccessFixture(
  request: ExportRequest,
  validatedAt: string,
): LoggedExportSuccessResult {
  const transcriptSelection =
    request.selection.selectionType === "player_time_range"
      ? request.selection.transcriptAttachment
      : request.selection;
  if (!transcriptSelection) {
    throw new Error("This success fixture requires transcript evidence.");
  }
  const packageIdentity = `clip-${request.id}`;
  const sourceAttempt = 1;
  const artifact = (
    role:
      | "clip_metadata_json"
      | "english_srt"
      | "manifest_json"
      | "original_srt"
      | "thumbnail_jpg"
      | "video_mp4",
    digit: string,
  ) => ({
    role,
    packageIdentity,
    byteSize: 128,
    contentSha256: digit.repeat(64),
    sourceAttempt,
    validatedAt,
  });
  return {
    schemaVersion: 1,
    requestId: request.id,
    jobId: request.jobId,
    projectId: request.projectId!,
    clipId: request.clipId!,
    sourceLanguageClass: request.sourceLanguageClass,
    resolvedExportBounds: {
      startMs: request.selection.exportStartMs,
      endMs: request.selection.exportEndMs,
      sourceAttempt,
      resolvedAt: validatedAt,
    },
    renderedMediaProvenance: {
      durationMs:
        request.selection.exportEndMs - request.selection.exportStartMs,
      containerFormat: "mp4",
      videoCodec: "h264",
      audioCodec: "aac",
      ffprobeVersion: "8.1.2",
      ffmpegVersion: "8.1.2",
      verificationSchemaVersion: 1,
      settingsSha256: sha256Fingerprint(
        request.resolvedSettingsSnapshot!.settings,
      ),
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
        durationMs:
          request.selection.exportEndMs - request.selection.exportStartMs,
        ffprobeVersion: "8.1.2",
      },
      sourceAttempt,
      validatedAt,
    },
    thumbnailProvenance: {
      extractionTimeMs: Math.floor(
        (request.selection.exportEndMs - request.selection.exportStartMs) / 2,
      ),
      width: 640,
      height: 360,
      sourceAttempt,
      validatedAt,
    },
    ...(request.sourceLanguageClass === "confirmed_english"
      ? {
          englishSubtitleProvenance: {
            trackId:
              request.subtitleTracks?.english.trackId ??
              transcriptSelection.trackId,
            trackVersion:
              request.subtitleTracks?.english.trackVersion ??
              transcriptSelection.transcriptVersion,
            cueCount: 1,
            byteSize: 64,
            contentSha256: "e".repeat(64),
            startMs: 0,
            endMs: transcriptSelection.transcriptEndMs,
            sourceAttempt,
            validatedAt,
          },
          artifacts: [
            artifact("clip_metadata_json", "1"),
            artifact("english_srt", "2"),
            artifact("manifest_json", "3"),
            artifact("thumbnail_jpg", "4"),
            artifact("video_mp4", "5"),
          ],
        }
      : {
          subtitleSidecars: [
            {
              role: "english" as const,
              language: "en",
              trackId: request.subtitleTracks!.english.trackId,
              trackVersion: request.subtitleTracks!.english.trackVersion,
              cueCount: 1,
              byteSize: 64,
              contentSha256: "e".repeat(64),
              startMs: 0,
              endMs: transcriptSelection.transcriptEndMs,
              sourceAttempt,
              validatedAt,
            },
            {
              role: "original" as const,
              language: "es",
              trackId: request.subtitleTracks!.original.trackId,
              trackVersion: request.subtitleTracks!.original.trackVersion,
              cueCount: 1,
              byteSize: 64,
              contentSha256: "d".repeat(64),
              startMs: 0,
              endMs: transcriptSelection.transcriptEndMs,
              sourceAttempt,
              validatedAt,
            },
          ],
          artifacts: [
            artifact("clip_metadata_json", "1"),
            artifact("english_srt", "2"),
            artifact("manifest_json", "3"),
            artifact("original_srt", "4"),
            artifact("thumbnail_jpg", "5"),
            artifact("video_mp4", "6"),
          ],
        }),
  };
}

function loggedNoSpeechExportSuccessFixture(
  request: ExportRequest,
  validatedAt: string,
): LoggedExportSuccessResult {
  if (!request.noSpeechAttestation) {
    throw new Error("This success fixture requires no-speech attestation.");
  }
  const packageIdentity = `clip-${request.id}`;
  const sourceAttempt = 1;
  const artifact = (
    role:
      | "clip_metadata_json"
      | "english_srt"
      | "manifest_json"
      | "original_srt"
      | "thumbnail_jpg"
      | "video_mp4",
    digit: string,
  ) => ({
    role,
    packageIdentity,
    byteSize: 128,
    contentSha256: digit.repeat(64),
    sourceAttempt,
    validatedAt,
  });
  const sidecar = (role: "english" | "original") => ({
    role,
    language:
      role === "english"
        ? "en"
        : request.video.sourceLanguage && request.video.sourceLanguage !== "en"
          ? request.video.sourceLanguage
          : "und",
    emptyReason: "attested_no_speech" as const,
    noSpeechAttestation: request.noSpeechAttestation!,
    cueCount: 0 as const,
    byteSize: 1,
    contentSha256: digest(new TextEncoder().encode("\n")),
    startMs: 0 as const,
    endMs: 0 as const,
    sourceAttempt,
    validatedAt,
  });
  const includesOriginal = request.sourceLanguageClass !== "confirmed_english";
  return {
    schemaVersion: 1,
    requestId: request.id,
    jobId: request.jobId,
    projectId: request.projectId!,
    clipId: request.clipId!,
    sourceLanguageClass: request.sourceLanguageClass,
    noSpeechAttestation: request.noSpeechAttestation,
    resolvedExportBounds: {
      startMs: request.selection.exportStartMs,
      endMs: request.selection.exportEndMs,
      sourceAttempt,
      resolvedAt: validatedAt,
    },
    renderedMediaProvenance: {
      durationMs:
        request.selection.exportEndMs - request.selection.exportStartMs,
      containerFormat: "mp4",
      videoCodec: "h264",
      audioCodec: "aac",
      ffprobeVersion: "8.1.2",
      ffmpegVersion: "8.1.2",
      verificationSchemaVersion: 1,
      settingsSha256: sha256Fingerprint(
        request.resolvedSettingsSnapshot!.settings,
      ),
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
        durationMs:
          request.selection.exportEndMs - request.selection.exportStartMs,
        ffprobeVersion: "8.1.2",
      },
      sourceAttempt,
      validatedAt,
    },
    thumbnailProvenance: {
      extractionTimeMs: Math.floor(
        (request.selection.exportEndMs - request.selection.exportStartMs) / 2,
      ),
      width: 640,
      height: 360,
      sourceAttempt,
      validatedAt,
    },
    subtitleSidecars: [
      sidecar("english"),
      ...(includesOriginal ? [sidecar("original")] : []),
    ],
    artifacts: [
      artifact("clip_metadata_json", "1"),
      artifact("english_srt", "2"),
      artifact("manifest_json", "3"),
      ...(includesOriginal ? [artifact("original_srt", "4")] : []),
      artifact("thumbnail_jpg", "5"),
      artifact("video_mp4", "6"),
    ],
  };
}

function compatibilityRequirementsForVersion(
  summary: ArtifactVersionSummary,
): ArtifactCompatibilityRequirements {
  if (summary.selection.selectionType === "player_time_range") {
    throw new Error("This compatibility fixture requires transcript evidence.");
  }
  const { text: _text, ...selection } = summary.selection;
  return {
    clipId: summary.clipId,
    selection,
    resolvedBounds: {
      startMs: summary.resolvedExportBounds.startMs,
      endMs: summary.resolvedExportBounds.endMs,
    },
    sourceLanguageClass: summary.sourceLanguageClass,
    ...(summary.subtitleTracks
      ? { subtitleTracks: summary.subtitleTracks }
      : {}),
    subtitlePolicy: summary.subtitleOmissionProvenance
      ? {
          requiredSidecars: [],
          omittedReason: summary.subtitleOmissionProvenance.policy,
        }
      : summary.sourceLanguageClass === "confirmed_english"
        ? { requiredSidecars: ["english"] }
        : { requiredSidecars: ["original", "english"] },
    requiredArtifactRoles: summary.artifacts.map((artifact) => artifact.role),
    acceptedManifestSchemas: [1, 2],
    settings: {
      mode: "exact_fingerprint",
      resolutionFingerprint:
        summary.resolvedSettingsSnapshot.resolutionFingerprint!,
    },
  };
}

describe("local video transcript excerpt authority", () => {
  async function fixture(
    segments = [
      { startMs: 17_000, endMs: 18_000, text: "Outside before" },
      { startMs: 18_000, endMs: 19_000, text: "First  cue." },
      { startMs: 20_000, endMs: 21_000, text: "Second cue!" },
      { startMs: 21_000, endMs: 22_000, text: "Outside after" },
    ],
  ) {
    const { database, catalog } = await authorityCatalog();
    const actor = authorityActor("local-excerpt");
    await catalog.registerUser(actor, "Local excerpt researcher");
    const project = await catalog.createProject(actor, {
      name: "Local excerpts",
      kind: "personal",
    });
    const original = {
      sha256: digest(new Uint8Array([1, 2, 3])),
      byteSize: 3,
    };
    const source = await catalog.library.publishLocalVisual(
      actor,
      project.id,
      CreateSourceRequestSchema.parse({
        kind: "local_video",
        bibliography: { title: { value: "Fixture", state: "automatic" } },
        details: {
          localFile: { ...original, format: "mp4" },
          durationMs: 30_000,
          width: 640,
          height: 360,
        },
      }),
      new Uint8Array([1]),
      new Uint8Array([2]),
    );
    expect(source.addedBy).toBe(actor.userId);
    expect(
      (
        await database.query(
          "SELECT added_by,create_actor_id FROM library_sources WHERE project_id=$1 AND id=$2",
          [project.id, source.id],
        )
      ).rows,
    ).toEqual([{ added_by: actor.userId, create_actor_id: actor.userId }]);
    const publish = () =>
      catalog.library.publishLocalVideoTranscript(
        actor,
        project.id,
        source.id,
        {
          original,
          language: "en",
          model: "fixture",
          timingPrecision: "cue",
          segments,
        },
      );
    await publish();
    const content = {
      title: "Keep this title",
      startMs: 17_000,
      endMs: 22_000,
      text: "Unrelated client text",
      transcriptSelection: {
        startMs: 18_000,
        endMs: 21_000,
        timingPrecision: "cue" as const,
      },
    };
    const input = {
      kind: "clip" as const,
      sourceId: source.id,
      idempotencyKey: randomUUID(),
      notes: "Keep this note",
      topics: ["Evidence"],
      content,
    };
    const create = (request: unknown) =>
      catalog.library.createItem(
        actor,
        project.id,
        CreateItemRequestSchema.parse(request),
      );
    const get = (id: string) => catalog.library.getItem(actor, project.id, id);
    const update = (id: string, request: unknown) =>
      catalog.library.updateItem(
        actor,
        project.id,
        id,
        UpdateItemRequestSchema.parse(request),
      );
    const snapshot = async () => ({
      items: (
        await database.query(
          "SELECT * FROM library_items WHERE project_id=$1 ORDER BY id",
          [project.id],
        )
      ).rows,
      topics: (
        await database.query(
          "SELECT * FROM library_item_topics WHERE project_id=$1 ORDER BY item_id, tag_id",
          [project.id],
        )
      ).rows,
      tags: (
        await database.query(
          "SELECT * FROM clip_tags WHERE project_id=$1 ORDER BY id",
          [project.id],
        )
      ).rows,
    });
    // Only tests deliberately constructing inconsistent persisted evidence bypass
    // the publication API (which otherwise refuses a mismatched original).
    const replaceOriginal = (identity: typeof original) =>
      database.query(
        "UPDATE library_local_video_transcripts SET transcript=jsonb_set(transcript,'{original}',$3::jsonb) WHERE project_id=$1 AND source_id=$2",
        [project.id, source.id, JSON.stringify(identity)],
      );
    const removeTranscript = () =>
      database.query(
        "DELETE FROM library_local_video_transcripts WHERE project_id=$1 AND source_id=$2",
        [project.id, source.id],
      );
    return {
      input,
      create,
      get,
      update,
      snapshot,
      original,
      replaceOriginal,
      removeTranscript,
      publish,
    };
  }

  async function rejectedWrites(
    f: Awaited<ReturnType<typeof fixture>>,
    content: unknown,
    message: string,
    saved: Awaited<ReturnType<typeof f.create>>,
  ) {
    const before = await f.snapshot();
    await expect(f.create({ ...f.input, content })).rejects.toThrow(message);
    expect(await f.snapshot()).toEqual(before);
    await expect(
      f.update(saved.id, {
        expectedVersion: saved.version,
        content,
        notes: "Must not persist",
        topics: ["Must not persist"],
      }),
    ).rejects.toThrow(message);
    expect(await f.get(saved.id)).toEqual(saved);
    expect(await f.snapshot()).toEqual(before);
  }

  function manualRequest(f: Awaited<ReturnType<typeof fixture>>) {
    return {
      ...f.input,
      idempotencyKey: randomUUID(),
      content: { startMs: 1000, endMs: 2000, title: "Manual control" },
    };
  }

  it("replaces spoofed text on create and preserves the original retry fingerprint", async () => {
    const { input, create, get } = await fixture();
    const saved = await create(input);
    expect(saved).toMatchObject({
      kind: "clip",
      content: { ...input.content, text: "First  cue. Second cue!" },
      notes: input.notes,
      topics: input.topics,
    });
    expect(await get(saved.id)).toEqual(saved);
    expect(await create(input)).toEqual(saved);
    await expect(
      create({
        ...input,
        content: { ...input.content, text: "Different retry" },
      }),
    ).rejects.toBeInstanceOf(CatalogConflictError);
    // Even the canonical text is a different request for this retry key.
    await expect(
      create({
        ...input,
        content: { ...input.content, text: "First  cue. Second cue!" },
      }),
    ).rejects.toBeInstanceOf(CatalogConflictError);
  });

  it("independently replaces partial or spoofed text on a versioned PATCH", async () => {
    const { input, create, get, update } = await fixture();
    // Start with honest text, so a broken create path cannot mask a PATCH bug.
    const saved = await create({
      ...input,
      content: { ...input.content, text: "First  cue. Second cue!" },
    });
    const editedContent = {
      ...input.content,
      text: "cue",
      transcriptSelection: {
        startMs: 18_000,
        endMs: 19_000,
        timingPrecision: "cue" as const,
      },
    };
    const edited = await update(saved.id, {
      expectedVersion: saved.version,
      content: editedContent,
    });
    expect(edited).toMatchObject({
      kind: "clip",
      content: { ...editedContent, text: "First  cue." },
      version: saved.version + 1,
      notes: input.notes,
      topics: input.topics,
    });
    expect(await get(saved.id)).toEqual(edited);
  });

  it("rejects missing text, nonexact cue bounds, out-of-clip selections and out-of-duration clips without changing rows", async () => {
    const f = await fixture();
    const saved = await f.create(manualRequest(f));
    const { content } = f.input;
    const selection = content.transcriptSelection;
    for (const invalid of [
      { ...content, text: undefined },
      { ...content, startMs: 18_001 },
      { ...content, endMs: 20_999 },
    ]) {
      await rejectedWrites(
        f,
        invalid,
        "Keep the transcript selection within the local video clip.",
        saved,
      );
    }
    for (const invalidSelection of [
      { ...selection, startMs: 18_001 },
      { ...selection, endMs: 20_999 },
      { ...selection, startMs: 19_000, endMs: 20_000 },
    ]) {
      await rejectedWrites(
        f,
        { ...content, transcriptSelection: invalidSelection },
        "The selection does not match the saved video transcript.",
        saved,
      );
    }
    await rejectedWrites(
      f,
      { ...content, endMs: 30_001 },
      "Keep the clip within the original video duration.",
      saved,
    );
    // A rejected create must not reserve its retry key or insert any item.
    const accepted = await f.create(f.input);
    expect(accepted.content).toEqual({
      ...content,
      text: "First  cue. Second cue!",
    });
    expect(await f.create(f.input)).toEqual(accepted);
    expect((await f.snapshot()).items).toHaveLength(2);
  });

  it("requires a stored transcript with both original identity fields matching", async () => {
    const f = await fixture();
    const saved = await f.create(manualRequest(f));
    const message = "The selection does not match the saved video transcript.";
    await f.removeTranscript();
    await rejectedWrites(f, f.input.content, message, saved);
    await f.publish();
    for (const different of [
      { ...f.original, sha256: digest(new Uint8Array([4, 5, 6])) },
      { ...f.original, byteSize: f.original.byteSize + 1 },
    ]) {
      await f.replaceOriginal(different);
      await rejectedWrites(f, f.input.content, message, saved);
    }
    await f.replaceOriginal(f.original);
    const accepted = await f.create(f.input);
    expect(accepted.content).toEqual({
      ...f.input.content,
      text: "First  cue. Second cue!",
    });
  });

  it("uses complete contained overlapping cues in stored order and requires both endpoints among them", async () => {
    const f = await fixture([
      { startMs: 16_000, endMs: 18_000, text: "Touch before" },
      { startMs: 17_000, endMs: 20_000, text: "Cross before" },
      { startMs: 18_000, endMs: 19_000, text: "First" },
      { startMs: 18_000, endMs: 19_500, text: "Same start" },
      { startMs: 19_000, endMs: 21_000, text: "Last" },
      { startMs: 20_000, endMs: 22_000, text: "Cross after" },
      { startMs: 21_000, endMs: 23_000, text: "Touch after" },
    ]);
    const saved = await f.create(manualRequest(f));
    const { content } = f.input;
    const selection = content.transcriptSelection;
    // Each range has one endpoint supplied only by a crossing, excluded cue.
    for (const invalidSelection of [
      { ...selection, startMs: 17_000, endMs: 19_000 },
      { ...selection, endMs: 20_000 },
    ]) {
      await rejectedWrites(
        f,
        { ...content, transcriptSelection: invalidSelection },
        "The selection does not match the saved video transcript.",
        saved,
      );
    }
    const canonical = { ...content, text: "First Same start Last" };
    const accepted = await f.create(f.input);
    expect(accepted.content).toEqual(canonical);
    const edited = await f.update(saved.id, {
      expectedVersion: saved.version,
      content,
    });
    expect(edited.content).toEqual(canonical);
    expect(await f.get(edited.id)).toEqual(edited);
  });

  it("accepts the exact excerpt length cap but rejects separator overflow atomically", async () => {
    const first = "a".repeat(49_999);
    const second = "b".repeat(50_000);
    const f = await fixture([
      { startMs: 18_000, endMs: 19_000, text: first },
      { startMs: 19_000, endMs: 20_000, text: second },
      { startMs: 20_000, endMs: 21_000, text: "c" },
    ]);
    const saved = await f.create(manualRequest(f));
    await rejectedWrites(
      f,
      f.input.content,
      "The saved transcript excerpt is empty or too long.",
      saved,
    );
    const withinCap = {
      ...f.input.content,
      transcriptSelection: {
        ...f.input.content.transcriptSelection,
        endMs: 20_000,
      },
    };
    const canonical = { ...withinCap, text: first + " " + second };
    expect(canonical.text).toHaveLength(100_000);
    const accepted = await f.create({ ...f.input, content: withinCap });
    expect(accepted.content).toEqual(canonical);
    expect(await f.get(accepted.id)).toEqual(accepted);
    const edited = await f.update(saved.id, {
      expectedVersion: saved.version,
      content: withinCap,
    });
    expect(edited.content).toEqual(canonical);
  });

  it("preserves canonical content across metadata edits and refuses stale content updates", async () => {
    const f = await fixture();
    const saved = await f.create(f.input);
    const edited = await f.update(saved.id, {
      expectedVersion: saved.version,
      notes: "Changed note",
      topics: ["Changed topic"],
    });
    expect(edited).toMatchObject({
      content: saved.content,
      version: saved.version + 1,
      notes: "Changed note",
      topics: ["Changed topic"],
    });
    const before = await f.snapshot();
    await expect(
      f.update(saved.id, {
        expectedVersion: saved.version,
        content: {
          ...f.input.content,
          transcriptSelection: {
            ...f.input.content.transcriptSelection,
            endMs: 19_000,
          },
        },
        notes: "Stale note",
        topics: ["Stale topic"],
      }),
    ).rejects.toThrow("Reload the updated item before saving edits.");
    expect(await f.get(saved.id)).toEqual(edited);
    expect(await f.snapshot()).toEqual(before);
    expect(await f.create(f.input)).toEqual(edited);
    await expect(
      f.create({
        ...f.input,
        content: { ...f.input.content, text: "Changed retry" },
      }),
    ).rejects.toBeInstanceOf(CatalogConflictError);
    expect(await f.snapshot()).toEqual(before);
  });

  it("preserves ordinary matched selections and manual trims", async () => {
    const { input, create, get, update } = await fixture();
    const normalContent = {
      ...input.content,
      text: "Second cue!",
      transcriptSelection: {
        startMs: 20_000,
        endMs: 21_000,
        timingPrecision: "cue" as const,
      },
    };
    const normal = await create({ ...input, content: normalContent });
    expect(normal.content).toEqual(normalContent);
    const manualContent = { startMs: 1000, endMs: 2000, title: "Manual" };
    const manual = await create({
      kind: "clip",
      sourceId: input.sourceId,
      content: manualContent,
    });
    expect(manual.content).toEqual(manualContent);
    const manualEdit = { ...manualContent, text: "Manual description" };
    const updated = await update(manual.id, {
      expectedVersion: manual.version,
      content: manualEdit,
    });
    expect(updated.content).toEqual(manualEdit);
    expect(await get(manual.id)).toEqual(updated);
  });
});

function racingCatalog(
  database: PGlite,
  store: TranscriptObjectStore,
  hooks: {
    /** Runs once before the next write transaction opens. */
    beforeWriteTransaction?: (() => Promise<void>) | undefined;
    /** Runs once after the next query whose text contains the fragment. */
    afterQuery?: { sqlFragment: string; run: () => Promise<void> } | undefined;
  },
  now?: () => Date,
) {
  const inner = asCloudDatabase(database);
  const racing: CloudDatabase = {
    ...inner,
    query: (async (sql: string, values?: readonly unknown[]) => {
      const result = await inner.query(sql, values);
      const pending = hooks.afterQuery;
      if (pending && sql.includes(pending.sqlFragment)) {
        hooks.afterQuery = undefined;
        await pending.run();
      }
      return result;
    }) as CloudDatabase["query"],
    transaction: async (action, options) => {
      const pending = hooks.beforeWriteTransaction;
      if (pending && !options?.repeatableRead) {
        hooks.beforeWriteTransaction = undefined;
        await pending();
      }
      return inner.transaction(action, options);
    },
  };
  return new SharedProjectCatalog(racing, store, now);
}

describe("revision-aware export", () => {
  async function publishedSourceFixture(
    options: {
      cue?: boolean;
      englishOriginal?: boolean;
      generatedEnglish?: boolean;
      untimedSecondSegment?: boolean;
    } = {},
  ) {
    const precision = options.generatedEnglish
      ? ("cue" as const)
      : options.untimedSecondSegment
        ? ("estimated" as const)
        : options.cue
          ? ("cue" as const)
          : ("word" as const);
    const database = await createCatalogTestDatabase();
    const store = new MemoryTranscriptObjectStore();
    const catalog = new SharedProjectCatalog(database, store);
    const owner = fixtureActor("published-owner");
    await catalog.registerUser(owner, "Published owner", "published_owner");
    if (!options.englishOriginal) {
      await catalog.updateSessionProfile(owner, { preferredLanguage: "fr" });
    }
    const project = await catalog.createProject(owner, {
      name: "Published source fixture",
    });
    await confirmRightsBasis(catalog, owner, project.id);
    const youtubeVideoId = "RangeRevise01";
    const video = await catalog.addVideo(
      owner,
      project.id,
      {
        youtubeVideoId,
        canonicalUrl: `https://www.youtube.com/watch?v=${youtubeVideoId}`,
        title: "Published source",
        durationMs: 60_000,
        sourceLanguage: options.englishOriginal ? "en" : "es",
      },
      { automaticLocalProcessing: false },
    );
    const lines = {
      es: ["Hola amigos", "Esto es una prueba", "Adios por ahora"],
      en: ["Hello friends", "This is a test", "Goodbye for now"],
      fr: ["Bonjour les amis", "Ceci est un test", "Au revoir pour l'instant"],
    };
    const track = (
      language: "es" | "en" | "fr",
      overrides: Partial<NormalizedTranscript["track"]> = {},
    ): NormalizedTranscript => {
      const trackId = randomUUID();
      const segments = lines[language].map((text, ordinal) => ({
        id: randomUUID(),
        trackId,
        ordinal,
        startMs: ordinal * 2_000,
        endMs: ordinal * 2_000 + 2_000,
        text,
      }));
      const tokens = options.cue
        ? []
        : segments.flatMap((segment) => {
            const words = segment.text.split(" ");
            const step = Math.floor(2_000 / words.length);
            return words.map((word, ordinal) => ({
              id: randomUUID(),
              segmentId: segment.id,
              ordinal,
              text: word,
              ...(options.untimedSecondSegment && segment.ordinal === 1
                ? { alignmentStatus: "unaligned" as const }
                : {
                    startMs: segment.startMs + ordinal * step,
                    endMs:
                      ordinal === words.length - 1
                        ? segment.endMs
                        : segment.startMs + (ordinal + 1) * step,
                  }),
            }));
          });
      return {
        track: {
          id: trackId,
          videoId: youtubeVideoId,
          language,
          kind: language === "es" ? "original" : "english",
          source: language === "es" ? "generated" : "translated",
          provider: "fixture",
          timingPrecision: precision,
          schemaVersion: 1,
          contentSha256: createHash("sha256").update(trackId).digest("hex"),
          version: 1,
          ...overrides,
        },
        segments,
        tokens,
      };
    };
    const englishTrack = options.englishOriginal
      ? options.generatedEnglish
        ? await normalizeGeneratedTranscript({
            videoId: youtubeVideoId,
            language: "en",
            provider: "fixture",
            model: "fixture",
            segments: lines.en.map((text, ordinal) => ({
              text,
              startMs: ordinal * 2000,
              endMs: (ordinal + 1) * 2000,
            })),
          })
        : track("en", { kind: "english", source: "generated" })
      : undefined;
    const original = englishTrack ?? track("es");
    const english =
      englishTrack ?? track("en", { sourceTrackId: original.track.id });
    const french = track("fr", {
      kind: "translation",
      sourceTrackId: original.track.id,
    });
    const put = async (key: string, value: unknown) => {
      const bytes = new TextEncoder().encode(JSON.stringify(value));
      const stored = await store.put({
        key,
        bytes,
        contentType: "application/json",
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
      return {
        objectKey: stored.key,
        objectVersionId: stored.versionId,
        byteSize: bytes.byteLength,
        sha256: stored.sha256,
      };
    };
    const prefix = `projects/${project.id}/videos/${video.id}/fixture`;
    const originalArtifact = {
      type: "original-normalized" as const,
      ...(await put(`${prefix}/original.json`, original)),
    };
    const englishArtifact = {
      type: "english-normalized" as const,
      ...(await put(`${prefix}/english.json`, english)),
    };
    const transcriptVersionId = randomUUID();
    const manifest: TranscriptManifest = {
      schemaVersion: 1,
      id: transcriptVersionId,
      projectId: project.id,
      catalogVideoId: video.id,
      videoId: youtubeVideoId,
      lineageId: randomUUID(),
      version: 1,
      sourceLanguage: options.englishOriginal ? "en" : "es",
      targetLanguage: "en",
      timingPrecision: precision,
      provider: "fixture",
      normalizationSchemaVersion: 1,
      jobId: randomUUID(),
      createdBy: owner.userId,
      createdAt: new Date().toISOString(),
      artifacts: options.englishOriginal
        ? [englishArtifact]
        : [originalArtifact, englishArtifact],
    };
    const manifestArtifact = await put(`${prefix}/manifest.json`, manifest);
    await database.query(
      `INSERT INTO transcript_versions
         (id, project_id, video_id, lineage_id, version, schema_version,
          source_language, target_language, timing_precision,
          manifest_object_key, manifest_object_version_id, manifest_sha256,
          finalized_at)
       VALUES ($1, $2, $3, $4, 1, 1, $9, 'en', $8, $5, $6, $7, now())`,
      [
        transcriptVersionId,
        project.id,
        video.id,
        manifest.lineageId,
        manifestArtifact.objectKey,
        manifestArtifact.objectVersionId,
        manifestArtifact.sha256,
        precision,
        options.englishOriginal ? "en" : "es",
      ],
    );
    for (const [type, artifact] of [
      ["manifest", manifestArtifact],
      ...(options.englishOriginal
        ? []
        : ([["original-normalized", originalArtifact]] as const)),
      ["english-normalized", englishArtifact],
    ] as const) {
      await database.query(
        `INSERT INTO transcript_artifacts
           (transcript_version_id, artifact_type, object_key,
            object_version_id, byte_size, sha256)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          transcriptVersionId,
          type,
          artifact.objectKey,
          artifact.objectVersionId,
          artifact.byteSize,
          artifact.sha256,
        ],
      );
    }
    await database.query(
      `UPDATE project_videos SET active_transcript_version_id = $1
       WHERE project_id = $2 AND video_id = $3`,
      [transcriptVersionId, project.id, video.id],
    );
    if (!options.englishOriginal) {
      await catalog.publishDerivedTranslation(owner, project.id, {
        identity: {
          projectId: project.id,
          catalogVideoId: video.id,
          baseTranscriptVersionId: transcriptVersionId,
          originalTrackId: original.track.id,
          originalContentSha256: original.track.contentSha256,
          targetLanguage: "fr",
          provider: "fixture",
          normalizationSchemaVersion: 1,
        },
        idempotencyKey: "published-source-fr",
        transcript: french,
      });
    }

    const tracks = { original, english, french };
    /** A range over whole segments of `display`, with its exact evidence. */
    const rangeOver = (
      display: NormalizedTranscript,
      firstIndex: number,
      lastIndex: number,
      withPreferred = true,
    ) => {
      const boundary = (segmentIndex: number, last: boolean) => {
        const segment = display.segments[segmentIndex]!;
        const tokens = display.tokens.filter(
          (token) =>
            token.segmentId === segment.id && !options.generatedEnglish,
        );
        return {
          segmentId: segment.id,
          ...(tokens.length
            ? { tokenId: (last ? tokens.at(-1)! : tokens[0]!).id }
            : {}),
        };
      };
      const selection = deriveTranscriptSelection({
        transcript: display,
        anchor: boundary(firstIndex, false),
        focus: boundary(lastIndex, true),
        paddingAfterMs: 300,
        sourceDurationMs: 60_000,
      });
      const languageEvidence = buildClipLanguageEvidence({
        original,
        english,
        ...(withPreferred && !options.englishOriginal
          ? { preferred: french }
          : {}),
        startMs: selection.transcriptStartMs,
        endMs: selection.transcriptEndMs,
      });
      return { selection, languageEvidence };
    };
    const first = options.englishOriginal
      ? rangeOver(english, 0, 0, false)
      : rangeOver(french, 0, 0);
    const clip = await catalog.createClipCandidate(owner, project.id, {
      idempotencyKey: "published-source-clip",
      video: {
        youtubeVideoId,
        canonicalUrl: `https://www.youtube.com/watch?v=${youtubeVideoId}`,
        title: "Published source",
      },
      ...first,
      notes: "",
      tags: [],
    });
    return {
      database,
      store,
      catalog,
      owner,
      project,
      video,
      clip,
      tracks,
      rangeOver,
      first,
    };
  }

  it.each([
    "batch",
    "library",
    "legacy",
    "ambiguous",
    "repeat",
    "failed-b",
    "active",
  ] as const)(
    "corrects a completed %s export without rewriting its history",
    async (kind) => {
      const {
        database,
        catalog,
        owner,
        project,
        clip,
        tracks,
        rangeOver,
        first: originalRange,
      } = await publishedSourceFixture({ englishOriginal: true });
      const fresh = (
        key: string,
        origin:
          | "clip_library"
          | "selection_action"
          | "authoring_build" = "clip_library",
      ) =>
        createLoggedExportFromClip(
          catalog,
          owner,
          project.id,
          clip.id,
          key,
          "h264",
          "confirmed_english",
          origin,
        );
      const siblings =
        kind === "batch" || kind === "failed-b"
          ? await createBatchClips(catalog, owner, project.id, 1)
          : [];
      const batchCommand = await createBatchCommand(
        catalog,
        owner,
        project.id,
        [clip, ...siblings],
      );
      const batch =
        kind === "batch" || kind === "failed-b"
          ? await catalog.createLoggedExportBatch(
              owner,
              project.id,
              batchCommand,
            )
          : undefined;
      const a = batch
        ? await catalog.getLoggedExportRequest(
            owner,
            project.id,
            batch.items[0]!.currentRequest.id,
          )
        : await fresh("completed-a");
      const worker = {
        workerId: randomUUID(),
        epoch: 1,
        ...currentExportWorkerAdvertisement({
          ffmpegVersion: "8.1.2",
          encoders: ["libx264", "mov_text"],
          muxers: ["mp4"],
          filters: ["scale", "fps"],
        }),
      };
      await catalog.registerExportWorker(owner, worker);
      const accept = async (requests: ExportRequest[]) => {
        const reserved = (
          await catalog.claimLoggedExportDelivery(owner, {
            workerId: worker.workerId,
            workerEpoch: worker.epoch,
          })
        ).delivery!;
        const request = requests.find(
          (candidate) => candidate.id === reserved.request.id,
        );
        expect(request).toBeDefined();
        const accepted = await catalog.acceptLoggedExportDelivery(owner, {
          workerId: worker.workerId,
          workerEpoch: worker.epoch,
          deliveryId: reserved.deliveryId,
          generation: reserved.generation,
          reservationToken: reserved.reservationToken,
        });
        return { accepted, request: request! };
      };
      const complete = async (requests: ExportRequest[]) => {
        const { accepted, request } = await accept(requests);
        return catalog.reconcileLoggedExportSuccess(owner, {
          workerId: accepted.workerId,
          workerEpoch: accepted.workerEpoch,
          deliveryId: accepted.deliveryId,
          generation: accepted.generation,
          reservationToken: accepted.reservationToken,
          result: loggedExportSuccessFixture(
            request!,
            new Date().toISOString(),
          ),
        });
      };
      const pending = batch
        ? await Promise.all(
            batch.items.map((item) =>
              catalog.getLoggedExportRequest(
                owner,
                project.id,
                item.currentRequest.id,
              ),
            ),
          )
        : [a];
      const first = await complete(pending);
      const completedA =
        first.result.requestId === a.id ? first : await complete([a]);
      if (batch && first.result.requestId === a.id) {
        await complete(pending.filter((request) => request.id !== a.id));
      }
      const completedRequestA = await catalog.getLoggedExportRequest(
        owner,
        project.id,
        a.id,
      );
      const current = () =>
        catalog.getClipCandidate(owner, project.id, clip.id);
      const before = await current();
      expect(before.exportStatus).toBe("complete");
      const artifactA = await catalog.getArtifactVersion(
        owner,
        project.id,
        clip.id,
        completedA.id,
      );
      const tables = [
        "export_requests",
        "jobs",
        "logged_export_deliveries",
        "logged_export_success_results",
        "logged_export_batches",
        "logged_export_batch_items",
      ];
      const snapshot = async () =>
        Promise.all(
          tables.map(
            async (table) =>
              (await database.query(`SELECT * FROM ${table} ORDER BY id`)).rows,
          ),
        );
      if (kind === "legacy" || kind === "ambiguous") {
        // Simulate a pre-event request with historical normalized JSON.
        await database.exec("SET session_replication_role = replica");
        try {
          await database.query(
            `UPDATE export_requests SET selection_snapshot = (selection_snapshot - 'selectionType') || '{"endTiming":null}'::jsonb WHERE id = $1`,
            [a.id],
          );
          await database.query(
            "DELETE FROM sync_events WHERE entity_id = $1 AND payload->>'exportRequestId' = $2 AND event_type = 'clip_candidate.export_queued'",
            [clip.id, a.id],
          );
        } finally {
          await database.exec("SET session_replication_role = origin");
        }
      }
      if (kind === "active") {
        const pendingA = await fresh("other-active-a", "selection_action");
        // Legacy independent requests could coexist; one terminal result can
        // leave a misleading denormalized complete status.
        await database.query(
          "UPDATE clip_candidates SET export_status = 'complete' WHERE id = $1",
          [clip.id],
        );
        const misleading = await current();
        const prior = await retryState(database);
        await expect(
          catalog.reviseClipRange(owner, project.id, clip.id, {
            expectedVersion: misleading.version,
            ...rangeOver(tracks.english, 1, 1, false),
          }),
        ).rejects.toMatchObject({
          statusCode: 409,
          message: expect.stringContaining("export in progress"),
        });
        expect(await retryState(database)).toEqual(prior);
        await database.query(
          "UPDATE clip_candidates SET export_status = 'queued' WHERE id = $1",
          [clip.id],
        );
        await complete([pendingA]);
      }
      const beforeSave = await current();
      const historyA = await snapshot();
      const revised = await catalog.reviseClipRange(
        owner,
        project.id,
        clip.id,
        {
          expectedVersion: beforeSave.version,
          ...rangeOver(tracks.english, 1, 1, false),
        },
      );
      expect(revised).toMatchObject({
        version: beforeSave.version + 1,
        rangeRevision: before.rangeRevision! + 1,
        exportStatus: "not_requested",
      });
      expect(revised.selection).not.toEqual(a.selection);
      expect(await snapshot()).toEqual(historyA);
      const settingsSelection = {
        base: "application_default" as const,
        overrides: {},
      };
      const preview = await catalog.previewProjectExportSettings(
        owner,
        project.id,
        {
          sourceLanguageClass: "confirmed_english",
          selection: settingsSelection,
        },
      );
      await expect(
        catalog.reexportArtifactVersion(
          owner,
          project.id,
          clip.id,
          completedA.id,
          {
            idempotencyKey: "old-artifact",
            requestOrigin: "clip_library",
            sourceLanguageClass: "confirmed_english",
            settingsSelection,
            expectedResolutionFingerprint:
              preview.snapshot.resolutionFingerprint!,
            sourceRights: sourceRightsForVideo(clip.video.youtubeVideoId),
          },
        ),
      ).rejects.toMatchObject({ statusCode: 409 });
      if (kind === "repeat" || kind === "ambiguous") {
        const repeated = await catalog.reviseClipRange(
          owner,
          project.id,
          clip.id,
          {
            expectedVersion: revised.version,
            ...originalRange,
          },
        );
        expect(repeated.selection).toEqual(a.selection);
        const beforeRefusal = await retryState(database);
        await expect(
          catalog.reexportArtifactVersion(
            owner,
            project.id,
            clip.id,
            completedA.id,
            {
              idempotencyKey: "same-selection-old-artifact",
              requestOrigin: "clip_library",
              sourceLanguageClass: "confirmed_english",
              settingsSelection,
              expectedResolutionFingerprint:
                preview.snapshot.resolutionFingerprint!,
              sourceRights: sourceRightsForVideo(clip.video.youtubeVideoId),
            },
          ),
        ).rejects.toMatchObject({ statusCode: 409 });
        if (kind === "ambiguous") {
          await expect(fresh("ambiguous-fresh")).rejects.toMatchObject({
            statusCode: 409,
          });
          expect(await retryState(database)).toEqual(beforeRefusal);
          expect((await fresh("completed-a")).id).toBe(a.id);
          return;
        }
        expect(await retryState(database)).toEqual(beforeRefusal);
      }
      if (kind === "legacy") {
        // Previously saved rows could retain complete from historical A.
        await database.query(
          "UPDATE clip_candidates SET export_status = 'complete' WHERE id = $1",
          [clip.id],
        );
      }
      const newSibling = await catalog.createClipCandidate(
        owner,
        project.id,
        clipCandidateFixtureInput("new-batch-sibling"),
      );
      const reBatch = await createBatchCommand(catalog, owner, project.id, [
        await current(),
        newSibling,
      ]);
      const beforeBatch = await retryState(database);
      await expect(
        catalog.createLoggedExportBatch(owner, project.id, {
          ...reBatch,
          idempotencyKey: "new-batch",
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(await retryState(database)).toEqual(beforeBatch);
      if (kind === "active") {
        // Fixture-only corrupt legacy denormalization: an old job remains
        // active while the corrected clip advertises not_requested.
        await database.query("UPDATE jobs SET state = 'queued' WHERE id = $1", [
          a.jobId,
        ]);
        const prior = await retryState(database);
        await expect(fresh("old-active")).rejects.toMatchObject({
          statusCode: 409,
        });
        expect(await retryState(database)).toEqual(prior);
        await database.query(
          "UPDATE jobs SET state = 'complete' WHERE id = $1",
          [a.jobId],
        );
      }
      if (kind === "library") {
        const event = (
          await database.query<{
            sequence: number;
            server_version: number;
            payload: Record<string, unknown>;
          }>(
            "SELECT sequence, server_version, payload FROM sync_events WHERE entity_id = $1 AND event_type = 'clip_candidate.export_queued' AND payload->>'exportRequestId' = $2",
            [clip.id, a.id],
          )
        ).rows[0]!;
        await database.query(
          "UPDATE sync_events SET payload = $1 WHERE sequence = $2",
          [
            JSON.stringify({ ...event.payload, jobId: randomUUID() }),
            event.sequence,
          ],
        );
        const prior = await retryState(database);
        await expect(fresh("contradictory-proof")).rejects.toMatchObject({
          statusCode: 409,
        });
        expect(await retryState(database)).toEqual(prior);
        await database.query(
          "UPDATE sync_events SET payload = $1 WHERE sequence = $2",
          [JSON.stringify(event.payload), event.sequence],
        );
        // A request cannot have been enqueued at the first version of its range.
        await database.query(
          "UPDATE sync_events SET server_version = 1 WHERE sequence = $1",
          [event.sequence],
        );
        const invalidWindow = await retryState(database);
        await expect(fresh("invalid-window")).rejects.toMatchObject({
          statusCode: 409,
        });
        expect(await retryState(database)).toEqual(invalidWindow);
        await database.query(
          "UPDATE sync_events SET server_version = $1 WHERE sequence = $2",
          [event.server_version, event.sequence],
        );
      }
      const expectedSelection = (await current()).selection;
      const race = await Promise.allSettled(
        kind === "repeat"
          ? [fresh("completed-b"), fresh("distinct-b", "authoring_build")]
          : [fresh("completed-b"), fresh("completed-b")],
      );
      const successes = race.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      );
      const b = successes[0]!;
      expect(b).toBeDefined();
      expect(new Set(successes.map((request) => request.id)).size).toBe(1);
      expect(successes).toHaveLength(kind === "repeat" ? 1 : 2);
      expect(
        race
          .filter((result) => result.status === "rejected")
          .map((result) => result.reason.statusCode),
      ).toEqual(kind === "repeat" ? [409] : []);
      const winningKey =
        race[0]!.status === "fulfilled" ? "completed-b" : "distinct-b";
      expect(b.id).not.toBe(a.id);
      expect(b.selection).toEqual(expectedSelection);
      expect(b.batchItemId).toBeUndefined();
      expect(await fresh(winningKey)).toEqual(b);
      for (const origin of [
        "clip_library",
        "selection_action",
        "authoring_build",
      ] as const) {
        await expect(fresh("duplicate-b", origin)).rejects.toMatchObject({
          statusCode: 409,
        });
      }
      if (!batch) expect(await fresh("completed-a")).toEqual(completedRequestA);
      if (kind === "failed-b") {
        const { accepted } = await accept([b]);
        await catalog.reconcileLoggedExportFailure(owner, {
          workerId: accepted.workerId,
          workerEpoch: accepted.workerEpoch,
          deliveryId: accepted.deliveryId,
          generation: accepted.generation,
          reservationToken: accepted.reservationToken,
          result: loggedExportFailureFixture(b),
        });
        const failed = await current();
        expect(failed.exportStatus).toBe("failed");
        const saved = await catalog.reviseClipRange(
          owner,
          project.id,
          clip.id,
          {
            expectedVersion: failed.version,
            ...rangeOver(tracks.english, 2, 2, false),
          },
        );
        expect(saved.exportStatus).toBe("not_requested");
      } else {
        await complete([b]);
        expect((await current()).exportStatus).toBe("complete");
        const completedHistory = await snapshot();
        for (const origin of [
          "clip_library",
          "selection_action",
          "authoring_build",
        ] as const) {
          await expect(
            fresh("duplicate-completed-b", origin),
          ).rejects.toMatchObject({
            statusCode: 409,
          });
        }
        expect(await snapshot()).toEqual(completedHistory);
      }
      expect(
        await catalog.getArtifactVersion(
          owner,
          project.id,
          clip.id,
          completedA.id,
        ),
      ).toEqual(artifactA);
      const after = await snapshot();
      for (const [i, rows] of historyA.entries()) {
        expect(after[i]).toEqual(expect.arrayContaining(rows));
      }
      expect(after[0]).toHaveLength(historyA[0]!.length + 1);
      expect(await countOrphanExportJobs(database, project.id)).toBe(0);
      if (batch) {
        const old = await catalog.getLoggedExportBatch(
          owner,
          project.id,
          batch.id,
        );
        expect(old.items[0]!.currentRequest.id).toBe(a.id);
        expect(old.summary.complete).toBe(2);
        expect(
          await catalog.createLoggedExportBatch(
            owner,
            project.id,
            batchCommand,
          ),
        ).toEqual(old);
      }
    },
  );

  it("failed export range correction preserves A and only permits a fresh Library export and retry of B", async () => {
    const {
      database,
      catalog,
      owner,
      project,
      clip,
      tracks,
      rangeOver,
      first: originalRange,
    } = await publishedSourceFixture({ englishOriginal: true });
    const a = await createLoggedExportFromClip(
      catalog,
      owner,
      project.id,
      clip.id,
      "range-a",
      "h264",
    );
    const worker = {
      workerId: randomUUID(),
      epoch: 1,
      ...currentExportWorkerAdvertisement({
        ffmpegVersion: "8.1.2",
        encoders: ["libx264", "mov_text"],
        muxers: ["mp4"],
        filters: ["scale", "fps"],
      }),
    };
    await catalog.registerExportWorker(owner, worker);
    const accept = async (request: ExportRequest) => {
      const reserved = (
        await catalog.claimLoggedExportDelivery(owner, {
          workerId: worker.workerId,
          workerEpoch: worker.epoch,
        })
      ).delivery!;
      expect(reserved.request.id).toBe(request.id);
      return catalog.acceptLoggedExportDelivery(owner, {
        workerId: worker.workerId,
        workerEpoch: worker.epoch,
        deliveryId: reserved.deliveryId,
        generation: reserved.generation,
        reservationToken: reserved.reservationToken,
      });
    };
    const acceptedA = await accept(a);
    const failureA = {
      workerId: acceptedA.workerId,
      workerEpoch: acceptedA.workerEpoch,
      deliveryId: acceptedA.deliveryId,
      generation: acceptedA.generation,
      reservationToken: acceptedA.reservationToken,
      result: loggedExportFailureFixture(a),
    };
    const failedA = await catalog.reconcileLoggedExportFailure(owner, failureA);
    const current = () => catalog.getClipCandidate(owner, project.id, clip.id);
    const rows = async (sql: string, params: string[] = []) =>
      (await database.query(sql, params)).rows;
    const exports = async () => ({
      requests: await rows("SELECT * FROM export_requests ORDER BY id"),
      jobs: await rows("SELECT * FROM jobs WHERE kind = 'export' ORDER BY id"),
      deliveries: await rows(
        "SELECT * FROM logged_export_deliveries ORDER BY id",
      ),
      failures: await rows(
        "SELECT * FROM logged_export_failure_results ORDER BY id",
      ),
      successes: await rows(
        "SELECT * FROM logged_export_success_results ORDER BY id",
      ),
    });
    const evidenceA = await exports();
    expect(evidenceA.requests).toHaveLength(1);
    expect(evidenceA.jobs).toHaveLength(1);
    expect(evidenceA.deliveries).toHaveLength(1);
    expect(evidenceA.failures).toHaveLength(1);
    expect(evidenceA.successes).toHaveLength(0);
    const before = await current();
    expect(before.exportStatus).toBe("failed");
    expect(before.selection).toEqual(a.selection);
    const bRange = rangeOver(tracks.english, 1, 1, false);
    const revised = await catalog.reviseClipRange(owner, project.id, clip.id, {
      expectedVersion: before.version,
      ...bRange,
    });
    expect(revised).toMatchObject({
      id: clip.id,
      video: before.video,
      version: before.version + 1,
      rangeRevision: before.rangeRevision! + 1,
      exportStatus: "not_requested",
      selection: bRange.selection,
    });
    expect(revised.selection).not.toEqual(a.selection);
    expect(await current()).toEqual(revised);
    const history = await catalog.listClipRangeRevisions(
      owner,
      project.id,
      clip.id,
    );
    expect(history.currentClipVersion).toBe(revised.version);
    expect(history.revisions.map((r) => [r.rangeRevision, r.current])).toEqual([
      [before.rangeRevision, false],
      [revised.rangeRevision, true],
    ]);
    expect(history.revisions[0]).toMatchObject({
      selection: a.selection,
      languageEvidence: before.languageEvidence,
      lastClipVersion: before.version,
    });
    expect(history.revisions[1]).toMatchObject({
      selection: revised.selection,
      firstClipVersion: revised.version,
    });
    expect(
      await rows(
        "SELECT range_revision FROM clip_range_revisions WHERE clip_id = $1",
        [clip.id],
      ),
    ).toEqual([{ range_revision: before.rangeRevision }]);
    expect(await exports()).toEqual(evidenceA);

    const state = async () => ({
      ...(await exports()),
      clip: await current(),
      revisions: await rows(
        "SELECT * FROM clip_range_revisions WHERE clip_id = $1 ORDER BY range_revision",
        [clip.id],
      ),
      events: await rows(
        "SELECT * FROM sync_events WHERE entity_id = $1 ORDER BY sequence",
        [clip.id],
      ),
    });
    const staleRetry = async () => {
      const prior = await state();
      await expect(
        catalog.retryLoggedExport(owner, project.id, a.id, {
          idempotencyKey: "stale-a-retry",
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(await state()).toEqual(prior);
      expect(await countOrphanExportJobs(database, project.id)).toBe(0);
    };
    await staleRetry();
    const savedState = await state();
    await expect(
      catalog.reconcileLoggedExportFailure(owner, failureA),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await state()).toEqual(savedState);

    const b = await createLoggedExportFromClip(
      catalog,
      owner,
      project.id,
      clip.id,
      "range-b",
      "h264",
      "confirmed_english",
      "clip_library",
    );
    expect(b.selection).toEqual(revised.selection);
    expect(b.selection).not.toEqual(a.selection);
    expect(
      await rows("SELECT payload FROM jobs WHERE id = $1", [b.jobId]),
    ).toEqual([
      { payload: expect.objectContaining({ selection: revised.selection }) },
    ]);
    const acceptedB = await accept(b);
    await catalog.reconcileLoggedExportFailure(owner, {
      workerId: acceptedB.workerId,
      workerEpoch: acceptedB.workerEpoch,
      deliveryId: acceptedB.deliveryId,
      generation: acceptedB.generation,
      reservationToken: acceptedB.reservationToken,
      result: loggedExportFailureFixture(b),
    });
    expect((await current()).exportStatus).toBe("failed");
    expect(
      await rows(
        "SELECT id FROM export_requests WHERE retry_of_request_id = $1",
        [a.id],
      ),
    ).toEqual([]);
    await staleRetry();
    const failedBState = await state();
    expect(await catalog.reconcileLoggedExportFailure(owner, failureA)).toEqual(
      failedA,
    );
    expect(await state()).toEqual(failedBState);

    const child = (
      await catalog.retryLoggedExport(owner, project.id, b.id, {
        idempotencyKey: "stale-a-retry",
      })
    ).request;
    expect(child.retryOfRequestId).toBe(b.id);
    expect(child.selection).toEqual(b.selection);
    const acceptedChild = await accept(child);
    const result = loggedExportSuccessFixture(child, new Date().toISOString());
    const success = await catalog.reconcileLoggedExportSuccess(owner, {
      workerId: acceptedChild.workerId,
      workerEpoch: acceptedChild.workerEpoch,
      deliveryId: acceptedChild.deliveryId,
      generation: acceptedChild.generation,
      reservationToken: acceptedChild.reservationToken,
      result,
    });
    expect(success.result).toMatchObject({
      requestId: child.id,
      resolvedExportBounds: {
        startMs: revised.selection.exportStartMs,
        endMs: revised.selection.exportEndMs,
      },
    });
    expect(await current()).toMatchObject({
      selection: revised.selection,
      rangeRevision: revised.rangeRevision,
      exportStatus: "complete",
    });
    const final = await exports();
    for (const original of evidenceA.requests)
      expect(final.requests).toContainEqual(original);
    for (const original of evidenceA.jobs)
      expect(final.jobs).toContainEqual(original);
    for (const original of evidenceA.deliveries)
      expect(final.deliveries).toContainEqual(original);
    for (const original of evidenceA.failures)
      expect(final.failures).toContainEqual(original);
    expect(final.requests).toHaveLength(3);
    expect(final.jobs).toHaveLength(3);
    expect(final.failures).toHaveLength(2);
    expect(final.successes).toHaveLength(1);
    expect(await countOrphanExportJobs(database, project.id)).toBe(0);

    // Returning to A's exact selection does not return to A's revision.
    const completed = await current();
    const repeated = await catalog.reviseClipRange(owner, project.id, clip.id, {
      expectedVersion: completed.version,
      ...originalRange,
    });
    expect(repeated.selection).toEqual(a.selection);
    const repeatedExport = await createLoggedExportFromClip(
      catalog,
      owner,
      project.id,
      clip.id,
      "range-a-again",
      "h264",
      "confirmed_english",
      "clip_library",
    );
    const acceptedAgain = await accept(repeatedExport);
    await catalog.reconcileLoggedExportFailure(owner, {
      workerId: acceptedAgain.workerId,
      workerEpoch: acceptedAgain.workerEpoch,
      deliveryId: acceptedAgain.deliveryId,
      generation: acceptedAgain.generation,
      reservationToken: acceptedAgain.reservationToken,
      result: loggedExportFailureFixture(repeatedExport),
    });
    const priorRepeated = await state();
    await expect(
      catalog.retryLoggedExport(owner, project.id, a.id, {
        idempotencyKey: "old-a-again",
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await state()).toEqual(priorRepeated);
    const repeatedRetry = await catalog.retryLoggedExport(
      owner,
      project.id,
      repeatedExport.id,
      { idempotencyKey: "current-a-again" },
    );
    expect(repeatedRetry.request.retryOfRequestId).toBe(repeatedExport.id);
    expect(await countOrphanExportJobs(database, project.id)).toBe(0);
  });

  async function retryState(database: PGlite) {
    const tables = [
      "export_requests",
      "jobs",
      "logged_export_deliveries",
      "logged_export_failure_results",
      "logged_export_success_results",
      "clip_candidates",
      "clip_range_revisions",
      "sync_events",
    ];
    return Promise.all(
      tables.map(
        async (table) =>
          (
            await database.query(
              `SELECT * FROM ${table} ORDER BY ${table === "sync_events" ? "sequence" : table === "clip_range_revisions" ? "clip_id, range_revision" : "id"}`,
            )
          ).rows,
      ),
    );
  }

  const correctedRange = {
    selectionType: "player_time_range" as const,
    sourceStartMs: 500,
    sourceEndMs: 2500,
    exportStartMs: 100,
    exportEndMs: 3000,
    origin: "manual_player" as const,
    speechStatus: "speech" as const,
  };

  it("replays an admitted historical retry after correction without crediting its old range", async () => {
    const fixture = await createAcceptedLoggedExportResultFixture();
    const { database, catalog, owner, worker, accepted } = fixture;
    const parent = accepted.request;
    const projectId = parent.projectId!;
    const clipId = parent.clipId!;
    await catalog.reconcileLoggedExportFailure(
      owner,
      reconcileFailureCommand(fixture),
    );
    const command = { idempotencyKey: "historical-retry" };
    const retry = (id = parent.id, input = command) =>
      catalog.retryLoggedExport(owner, projectId, id, input);
    const child = (await retry()).request;
    const reserved = (
      await catalog.claimLoggedExportDelivery(owner, {
        workerId: worker.workerId,
        workerEpoch: worker.epoch,
      })
    ).delivery!;
    expect(reserved.request.id).toBe(child.id);
    const delivery = await catalog.acceptLoggedExportDelivery(owner, {
      workerId: worker.workerId,
      workerEpoch: worker.epoch,
      deliveryId: reserved.deliveryId,
      generation: reserved.generation,
      reservationToken: reserved.reservationToken,
    });
    await catalog.reconcileLoggedExportFailure(owner, {
      workerId: delivery.workerId,
      workerEpoch: delivery.workerEpoch,
      deliveryId: delivery.deliveryId,
      generation: delivery.generation,
      reservationToken: delivery.reservationToken,
      result: loggedExportFailureFixture(child),
    });
    const terminalReplay = await retry();
    expect(terminalReplay.request).toMatchObject({
      id: child.id,
      state: "failed",
      selection: parent.selection,
    });
    const before = await catalog.getClipCandidate(owner, projectId, clipId);
    const corrected = await catalog.reviseClipRange(owner, projectId, clipId, {
      expectedVersion: before.version,
      selection: correctedRange,
    });
    expect(corrected).toMatchObject({
      exportStatus: "not_requested",
      version: before.version + 1,
      selection: correctedRange,
    });
    const snapshot = await retryState(database);
    await expect(retry()).resolves.toEqual(terminalReplay);
    await expect(
      retry(parent.id, { idempotencyKey: "branch-old-parent" }),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("already has a retry child"),
    });
    await expect(retry(child.id)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining(
        "already belongs to another export request",
      ),
    });
    await expect(
      retry(child.id, { idempotencyKey: "fresh-stale-child" }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await retryState(database)).toEqual(snapshot);
    expect(await catalog.getClipCandidate(owner, projectId, clipId)).toEqual(
      corrected,
    );
    expect(await countOrphanExportJobs(database, projectId)).toBe(0);
  });

  it("normalizes only a legacy retry parent job selection and preserves strict payload integrity", async () => {
    const fixture = await createAcceptedLoggedExportResultFixture();
    const { database, catalog, owner, accepted } = fixture;
    const parent = accepted.request;
    const projectId = parent.projectId!;
    await catalog.reconcileLoggedExportFailure(
      owner,
      reconcileFailureCommand(fixture),
    );
    // Fixture-only simulation of pre-0037 immutable request and job bytes.
    await database.exec("SET session_replication_role = replica");
    try {
      await database.query(
        `UPDATE export_requests SET selection_snapshot = (selection_snapshot - 'selectionType') || '{"endTiming":null}'::jsonb WHERE id = $1`,
        [parent.id],
      );
      await database.query(
        `UPDATE jobs SET payload = jsonb_set(payload, '{selection}', ((payload->'selection') - 'selectionType') || '{"endTiming":null}'::jsonb) WHERE id = $1`,
        [parent.jobId],
      );
    } finally {
      await database.exec("SET session_replication_role = origin");
    }
    const legacy = (
      await database.query<{ payload: Record<string, unknown> }>(
        "SELECT payload FROM jobs WHERE id = $1",
        [parent.jobId],
      )
    ).rows[0]!.payload;
    expect(legacy.selection).not.toHaveProperty("selectionType");
    expect(legacy.selection).toHaveProperty("endTiming", null);
    const command = { idempotencyKey: "legacy-retry" };
    const retry = () =>
      catalog.retryLoggedExport(owner, projectId, parent.id, command);
    for (const payload of [
      { ...legacy, unexpected: null },
      { ...legacy, clipId: randomUUID() },
      {
        ...legacy,
        selection: {
          ...(legacy.selection as object),
          exportEndMs: parent.selection.exportEndMs + 1,
        },
      },
      { ...legacy, selection: null },
    ]) {
      await database.query("UPDATE jobs SET payload = $1 WHERE id = $2", [
        JSON.stringify(payload),
        parent.jobId,
      ]);
      const tampered = await retryState(database);
      await expect(retry()).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringContaining("job payload does not match"),
      });
      expect(await retryState(database)).toEqual(tampered);
    }
    await database.query("UPDATE jobs SET payload = $1 WHERE id = $2", [
      JSON.stringify(legacy),
      parent.jobId,
    ]);
    const before = await retryState(database);
    const response = retry();
    await expect(response).resolves.toMatchObject({
      request: { retryOfRequestId: parent.id },
    });
    const child = (await response).request;
    expect(retrySnapshot(child)).toEqual(retrySnapshot(parent));
    expect(await retry()).toMatchObject({ request: child });
    const snapshots = (
      await database.query<{
        selection_snapshot: unknown;
        payload: Record<string, unknown>;
      }>(
        `SELECT er.selection_snapshot, j.payload FROM export_requests er JOIN jobs j ON j.id = er.job_id WHERE er.id = $1`,
        [child.id],
      )
    ).rows[0]!;
    expect(snapshots.selection_snapshot).toEqual(legacy.selection);
    expect(snapshots.payload.selection).toEqual(parent.selection);
    const after = await retryState(database);
    for (const index of [0, 1, 2, 3, 4]) {
      for (const row of before[index]!)
        expect(after[index]).toContainEqual(row);
    }
    expect(await countOrphanExportJobs(database, projectId)).toBe(0);
    // Integrity checks also precede exact command replay.
    await database.query("UPDATE jobs SET payload = $1 WHERE id = $2", [
      JSON.stringify({ ...legacy, unexpected: true }),
      parent.jobId,
    ]);
    const tampered = await retryState(database);
    await expect(retry()).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("job payload does not match"),
    });
    expect(await retryState(database)).toEqual(tampered);
  });

  it.each(["save", "retry"] as const)(
    "serializes a %s winner before the competing write transaction",
    async (winner) => {
      const fixture = await createAcceptedLoggedExportResultFixture();
      const { database, catalog, owner, accepted } = fixture;
      const parent = accepted.request;
      const projectId = parent.projectId!;
      const clipId = parent.clipId!;
      await catalog.reconcileLoggedExportFailure(
        owner,
        reconcileFailureCommand(fixture),
      );
      const before = await catalog.getClipCandidate(owner, projectId, clipId);
      const save = (
        target: SharedProjectCatalog,
        expectedVersion = before.version,
      ) =>
        target.reviseClipRange(owner, projectId, clipId, {
          expectedVersion,
          selection: correctedRange,
        });
      const retry = (target: SharedProjectCatalog) =>
        target.retryLoggedExport(owner, projectId, parent.id, {
          idempotencyKey: "retry-save-race",
        });
      const hooks: Parameters<typeof racingCatalog>[2] = {};
      const racing = racingCatalog(
        database,
        new MemoryTranscriptObjectStore(),
        hooks,
      );
      let winningState: Awaited<ReturnType<typeof retryState>> | undefined;
      hooks.beforeWriteTransaction = async () => {
        if (winner === "save") await save(catalog);
        else await retry(catalog);
        winningState = await retryState(database);
      };
      await expect(
        winner === "save" ? retry(racing) : save(racing),
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(hooks.beforeWriteTransaction).toBeUndefined();
      expect(winningState).toBeDefined();
      expect(await retryState(database)).toEqual(winningState);
      const after = await catalog.getClipCandidate(owner, projectId, clipId);
      expect(after.version).toBe(before.version + 1);
      if (winner === "save") {
        expect(after).toMatchObject({
          selection: correctedRange,
          exportStatus: "not_requested",
          rangeRevision: before.rangeRevision! + 1,
        });
        expect(
          (
            await database.query(
              "SELECT id FROM export_requests WHERE retry_of_request_id = $1",
              [parent.id],
            )
          ).rows,
        ).toEqual([]);
      } else {
        expect(after).toMatchObject({
          selection: before.selection,
          exportStatus: "queued",
          rangeRevision: before.rangeRevision,
        });
        expect(
          (
            await database.query(
              "SELECT selection_snapshot FROM export_requests WHERE retry_of_request_id = $1",
              [parent.id],
            )
          ).rows,
        ).toEqual([{ selection_snapshot: parent.selection }]);
        await expect(save(catalog, after.version)).rejects.toMatchObject({
          statusCode: 409,
          message: expect.stringContaining("export in progress"),
        });
        expect(await retryState(database)).toEqual(winningState);
      }
      expect(await countOrphanExportJobs(database, projectId)).toBe(0);
    },
  );

  it("builds a new export from the range under the clip lock, not an earlier read", async () => {
    const {
      database,
      store,
      catalog,
      owner,
      project,
      clip,
      tracks,
      rangeOver,
    } = await publishedSourceFixture();
    const hooks: Parameters<typeof racingCatalog>[2] = {};
    const racing = racingCatalog(database, store, hooks);
    let revised: ClipCandidate | undefined;
    hooks.beforeWriteTransaction = async () => {
      revised = await catalog.reviseClipRange(owner, project.id, clip.id, {
        expectedVersion: clip.version,
        ...rangeOver(tracks.french, 1, 2),
      });
    };
    const exported = await racing.createClipExport(owner, project.id, clip.id, {
      idempotencyKey: "export-while-revising",
      sourceLanguageClass: "foreign",
      subtitleTracks: {
        original: { trackId: tracks.original.track.id, trackVersion: 1 },
        english: { trackId: tracks.english.track.id, trackVersion: 1 },
      },
      sourceRights: sourceRightsForVideo(clip.video.youtubeVideoId),
      preset: {
        presetVersion: 1,
        name: "MP4",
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
    });
    expect(revised).toBeDefined();
    expect(exported.selection).toEqual(revised!.selection);
    expect(exported.selection).not.toEqual(clip.selection);
    const queuedJob = await database.query<{ payload: { selection: unknown } }>(
      `SELECT j.payload FROM export_requests er JOIN jobs j ON j.id = er.job_id
       WHERE er.id = $1`,
      [exported.id],
    );
    expect(queuedJob.rows[0]!.payload.selection).toEqual(revised!.selection);
  });

  it("does not re-export an earlier version under a range saved after the guard", async () => {
    const clock = { now: new Date("2026-08-20T12:00:00.000Z") };
    const fixture = await createAcceptedLoggedExportResultFixture(clock);
    const projectId = fixture.accepted.request.projectId!;
    const clipId = fixture.accepted.request.clipId!;
    const completed = await fixture.catalog.reconcileLoggedExportSuccess(
      fixture.owner,
      reconcileSuccessCommand(fixture),
    );
    const before = await fixture.catalog.getClipCandidate(
      fixture.owner,
      projectId,
      clipId,
    );
    const settingsSelection = {
      base: "application_default" as const,
      overrides: {},
    };
    const preview = await fixture.catalog.previewProjectExportSettings(
      fixture.owner,
      projectId,
      {
        sourceLanguageClass: "confirmed_english",
        selection: settingsSelection,
      },
    );
    const hooks: Parameters<typeof racingCatalog>[2] = {};
    const racing = racingCatalog(
      fixture.database,
      new MemoryTranscriptObjectStore(),
      hooks,
      () => clock.now,
    );
    hooks.beforeWriteTransaction = async () => {
      await fixture.catalog.reviseClipRange(fixture.owner, projectId, clipId, {
        expectedVersion: before.version,
        selection: {
          selectionType: "player_time_range" as const,
          sourceStartMs: 500,
          sourceEndMs: 2_500,
          exportStartMs: 100,
          exportEndMs: 3_000,
          origin: "manual_player" as const,
          speechStatus: "speech" as const,
        },
      });
    };
    await expect(
      racing.reexportArtifactVersion(
        fixture.owner,
        projectId,
        clipId,
        completed.id,
        {
          idempotencyKey: "reexport-racing-revision",
          requestOrigin: "clip_library",
          sourceLanguageClass: "confirmed_english",
          settingsSelection,
          expectedResolutionFingerprint:
            preview.snapshot.resolutionFingerprint!,
          sourceRights: sourceRightsForVideo(before.video.youtubeVideoId),
        },
      ),
    ).rejects.toBeInstanceOf(CatalogConflictError);
    expect(hooks.beforeWriteTransaction).toBeUndefined();
    const requests = await fixture.database.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM export_requests WHERE clip_id = $1",
      [clipId],
    );
    expect(requests.rows[0]!.n).toBe("1");
    const stored = await fixture.database.query<{ export_status: string }>(
      "SELECT export_status FROM clip_candidates WHERE id = $1",
      [clipId],
    );
    expect(stored.rows[0]!.export_status).toBe("not_requested");
  });

  it("adopts an export queued after the initial key lookup missed", async () => {
    const {
      database,
      store,
      catalog,
      owner,
      project,
      clip,
      tracks,
      rangeOver,
    } = await publishedSourceFixture({ englishOriginal: true });
    const unexportable = await catalog.reviseClipRange(
      owner,
      project.id,
      clip.id,
      {
        expectedVersion: clip.version,
        selection: {
          selectionType: "player_time_range",
          sourceStartMs: 500,
          sourceEndMs: 2_500,
          exportStartMs: 100,
          exportEndMs: 3_000,
          origin: "manual_player",
          speechStatus: "speech",
        },
      },
    );
    const settingsSelection = {
      base: "application_default" as const,
      overrides: {},
    };
    const sourceLanguageClass = "confirmed_english" as const;
    const preview = await catalog.previewProjectExportSettings(
      owner,
      project.id,
      {
        sourceLanguageClass,
        selection: settingsSelection,
      },
    );
    const command = {
      idempotencyKey: "raced-range-export",
      sourceLanguageClass,
      settingsSelection,
      expectedResolutionFingerprint: preview.snapshot.resolutionFingerprint!,
      sourceRights: sourceRightsForVideo(clip.video.youtubeVideoId),
    };
    let persisted: ExportRequest | undefined;
    const revised = rangeOver(tracks.english, 1, 1, false);
    const racing = racingCatalog(database, store, {
      afterQuery: {
        sqlFragment: "WHERE j.idempotency_key = $1 AND er.project_id = $2",
        run: async () => {
          await catalog.reviseClipRange(owner, project.id, clip.id, {
            expectedVersion: unexportable.version,
            ...revised,
          });
          persisted = await catalog.createClipExport(
            owner,
            project.id,
            clip.id,
            command,
          );
        },
      },
    });

    const replay = racing.createClipExport(owner, project.id, clip.id, command);
    await expect(replay).resolves.toBeDefined();
    const replayed = await replay;
    expect(persisted).toBeDefined();
    expect(replayed).toEqual(persisted);
    expect(replayed.selection).toEqual(revised.selection);
  });

  it("replays a completed export's request after the clip's range changed", async () => {
    const clock = { now: new Date("2026-08-20T12:00:00.000Z") };
    const fixture = await createAcceptedLoggedExportResultFixture(clock);
    const projectId = fixture.accepted.request.projectId!;
    const clipId = fixture.accepted.request.clipId!;
    await fixture.catalog.reconcileLoggedExportSuccess(
      fixture.owner,
      reconcileSuccessCommand(fixture),
    );
    const before = await fixture.catalog.getClipCandidate(
      fixture.owner,
      projectId,
      clipId,
    );
    const stored = await fixture.database.query<{ idempotency_key: string }>(
      `SELECT j.idempotency_key FROM export_requests er
       JOIN jobs j ON j.id = er.job_id WHERE er.id = $1`,
      [fixture.accepted.request.id],
    );
    const idempotencyKey = stored.rows[0]!.idempotency_key.replace(
      `clip-export:${clipId}:`,
      "",
    );
    const settingsSelection = {
      base: "application_default" as const,
      overrides: {},
    };
    const preview = await fixture.catalog.previewProjectExportSettings(
      fixture.owner,
      projectId,
      {
        sourceLanguageClass: "confirmed_english",
        selection: settingsSelection,
      },
    );
    const command = {
      idempotencyKey,
      sourceLanguageClass: "confirmed_english" as const,
      settingsSelection,
      expectedResolutionFingerprint: preview.snapshot.resolutionFingerprint!,
      sourceRights: sourceRightsForVideo(before.video.youtubeVideoId),
    };
    // The clip moves to a speech range with no attached transcript, which is
    // not exportable.
    await fixture.catalog.reviseClipRange(fixture.owner, projectId, clipId, {
      expectedVersion: before.version,
      selection: {
        selectionType: "player_time_range",
        sourceStartMs: 500,
        sourceEndMs: 2_500,
        exportStartMs: 100,
        exportEndMs: 3_000,
        origin: "manual_player",
        speechStatus: "speech",
      },
    });
    await expect(
      fixture.catalog.createClipExport(
        fixture.owner,
        projectId,
        clipId,
        command,
      ),
    ).resolves.toMatchObject({
      id: fixture.accepted.request.id,
      selection: before.selection,
    });
    // A divergent replay is still a conflict, and a new key still has to
    // export the current range.
    await expect(
      fixture.catalog.createClipExport(fixture.owner, projectId, clipId, {
        ...command,
        expectedResolutionFingerprint: "0".repeat(64),
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      fixture.catalog.createClipExport(fixture.owner, projectId, clipId, {
        ...command,
        idempotencyKey: "a-new-key",
      }),
    ).rejects.toMatchObject({ statusCode: 422 });
    const requests = await fixture.database.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM export_requests WHERE clip_id = $1",
      [clipId],
    );
    expect(requests.rows[0]!.n).toBe("1");
  });

  it("compares a pre-0037 export's selection after normalizing both sides", async () => {
    const clock = { now: new Date("2026-08-20T12:00:00.000Z") };
    const fixture = await createAcceptedLoggedExportResultFixture(clock);
    const projectId = fixture.accepted.request.projectId!;
    const clipId = fixture.accepted.request.clipId!;
    const completed = await fixture.catalog.reconcileLoggedExportSuccess(
      fixture.owner,
      reconcileSuccessCommand(fixture),
    );
    // History from before 0037: no selectionType, nulls where a field was
    // unset, keys in no particular order.
    await fixture.database.exec("SET session_replication_role = replica");
    await fixture.database.query(
      `UPDATE export_requests
       SET selection_snapshot =
         (SELECT jsonb_object_agg(key, value ORDER BY key DESC)
            FROM jsonb_each(selection_snapshot) WHERE key <> 'selectionType')
         || '{"endTiming": null}'::jsonb
       WHERE id = $1`,
      [fixture.accepted.request.id],
    );
    await fixture.database.exec("SET session_replication_role = origin");
    const before = await fixture.catalog.getClipCandidate(
      fixture.owner,
      projectId,
      clipId,
    );
    const settingsSelection = {
      base: "application_default" as const,
      overrides: {},
    };
    const preview = await fixture.catalog.previewProjectExportSettings(
      fixture.owner,
      projectId,
      {
        sourceLanguageClass: "confirmed_english",
        selection: settingsSelection,
      },
    );
    const reexport = (key: string) =>
      fixture.catalog.reexportArtifactVersion(
        fixture.owner,
        projectId,
        clipId,
        completed.id,
        {
          idempotencyKey: key,
          requestOrigin: "clip_library",
          sourceLanguageClass: "confirmed_english",
          settingsSelection,
          expectedResolutionFingerprint:
            preview.snapshot.resolutionFingerprint!,
          sourceRights: sourceRightsForVideo(before.video.youtubeVideoId),
        },
      );
    // Unchanged range: the old artifact still re-exports.
    await expect(reexport("legacy-reexport")).resolves.toMatchObject({
      clipId,
    });
  });

  it("answers 409 for a pre-0037 export after the range was saved", async () => {
    const clock = { now: new Date("2026-08-20T12:00:00.000Z") };
    const fixture = await createAcceptedLoggedExportResultFixture(clock);
    const projectId = fixture.accepted.request.projectId!;
    const clipId = fixture.accepted.request.clipId!;
    const completed = await fixture.catalog.reconcileLoggedExportSuccess(
      fixture.owner,
      reconcileSuccessCommand(fixture),
    );
    await fixture.database.exec("SET session_replication_role = replica");
    await fixture.database.query(
      `UPDATE export_requests
       SET selection_snapshot = selection_snapshot - 'selectionType'
       WHERE id = $1`,
      [fixture.accepted.request.id],
    );
    await fixture.database.exec("SET session_replication_role = origin");
    const before = await fixture.catalog.getClipCandidate(
      fixture.owner,
      projectId,
      clipId,
    );
    await fixture.catalog.reviseClipRange(fixture.owner, projectId, clipId, {
      expectedVersion: before.version,
      selection: {
        selectionType: "player_time_range",
        sourceStartMs: 500,
        sourceEndMs: 2_500,
        exportStartMs: 100,
        exportEndMs: 3_000,
        origin: "manual_player",
        speechStatus: "speech",
      },
    });
    const settingsSelection = {
      base: "application_default" as const,
      overrides: {},
    };
    const preview = await fixture.catalog.previewProjectExportSettings(
      fixture.owner,
      projectId,
      {
        sourceLanguageClass: "confirmed_english",
        selection: settingsSelection,
      },
    );
    await expect(
      fixture.catalog.reexportArtifactVersion(
        fixture.owner,
        projectId,
        clipId,
        completed.id,
        {
          idempotencyKey: "legacy-reexport-after-save",
          requestOrigin: "clip_library",
          sourceLanguageClass: "confirmed_english",
          settingsSelection,
          expectedResolutionFingerprint:
            preview.snapshot.resolutionFingerprint!,
          sourceRights: sourceRightsForVideo(before.video.youtubeVideoId),
        },
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe("clip range revisions", () => {
  async function revisionFixture(name: string) {
    const clock = { now: new Date("2026-12-01T12:00:00.000Z") };
    const { database, store, catalog } = await authorityCatalog(
      () => clock.now,
    );
    const owner = authorityActor(`${name}-owner`);
    const handle = `${name.replaceAll("-", "_")}_owner`;
    await catalog.registerUser(owner, "Revision Owner", handle);
    const project = await catalog.createProject(owner, {
      name: `Revision ${name}`,
    });
    const base = clipCandidateFixtureInput(name);
    const playerSelection = (
      sourceStartMs: number,
      sourceEndMs: number,
      exportPad = 250,
    ) => ({
      selectionType: "player_time_range" as const,
      sourceStartMs,
      sourceEndMs,
      exportStartMs: sourceStartMs - exportPad,
      exportEndMs: sourceEndMs + exportPad,
      origin: "manual_player" as const,
      speechStatus: "speech" as const,
    });
    const clip = await catalog.createClipCandidate(owner, project.id, {
      idempotencyKey: base.idempotencyKey,
      video: base.video,
      selection: playerSelection(10_000, 12_000),
      notes: "Revision fixture notes",
      tags: ["Revisions"],
    });
    return {
      database,
      store,
      catalog,
      clock,
      handle,
      owner,
      project,
      clip,
      playerSelection,
    };
  }

  async function clipRows(database: PGlite, clipId: string) {
    return (
      await database.query<{
        version: number;
        range_revision: number;
        range_revision_first_version: number;
        export_start_ms: number;
        export_end_ms: number;
      }>(
        `SELECT version, range_revision, range_revision_first_version,
                export_start_ms, export_end_ms
         FROM clip_candidates WHERE id = $1`,
        [clipId],
      )
    ).rows[0];
  }

  it("saves a disjoint range once, keeps the clip identity and archives the earlier revision", async () => {
    const f = await revisionFixture("revise-disjoint");
    f.clock.now = new Date("2026-12-01T13:00:00.000Z");
    const revised = await f.catalog.reviseClipRange(
      f.owner,
      f.project.id,
      f.clip.id,
      {
        expectedVersion: f.clip.version,
        selection: f.playerSelection(40_000, 43_000),
      },
    );
    expect(revised).toMatchObject({
      id: f.clip.id,
      catalogVideoId: f.clip.catalogVideoId,
      video: f.clip.video,
      notes: f.clip.notes,
      tags: f.clip.tags,
      version: f.clip.version + 1,
      rangeRevision: 2,
      selection: f.playerSelection(40_000, 43_000),
    });
    expect(
      await f.catalog.getClipCandidate(f.owner, f.project.id, f.clip.id),
    ).toEqual(revised);
    expect(await clipRows(f.database, f.clip.id)).toMatchObject({
      version: f.clip.version + 1,
      range_revision: 2,
      range_revision_first_version: f.clip.version + 1,
      export_start_ms: 39_750,
      export_end_ms: 43_250,
    });
    const history = await f.catalog.listClipRangeRevisions(
      f.owner,
      f.project.id,
      f.clip.id,
    );
    expect(history.currentClipVersion).toBe(revised.version);
    expect(history.revisions.map((r) => [r.rangeRevision, r.current])).toEqual([
      [1, false],
      [2, true],
    ]);
    expect(history.revisions[0]).toMatchObject({
      clipId: f.clip.id,
      firstClipVersion: 1,
      lastClipVersion: f.clip.version,
      selection: f.clip.selection,
      languageEvidence: f.clip.languageEvidence,
      createdBy: f.owner.userId,
      supersededBy: f.owner.userId,
    });
    expect(history.revisions[1]).toMatchObject({
      firstClipVersion: revised.version,
      selection: revised.selection,
    });
    expect(history.revisions[1]).not.toHaveProperty("lastClipVersion");
  });

  it("saves an overlapping range and keeps non-range edits inside one revision window", async () => {
    const f = await revisionFixture("revise-overlap");
    const edited = await f.catalog.updateClipCandidate(
      f.owner,
      f.project.id,
      f.clip.id,
      { expectedVersion: f.clip.version, notes: "Edited", tags: ["Revisions"] },
    );
    const revised = await f.catalog.reviseClipRange(
      f.owner,
      f.project.id,
      f.clip.id,
      {
        expectedVersion: edited.version,
        selection: f.playerSelection(11_000, 14_000),
      },
    );
    const second = await f.catalog.reviseClipRange(
      f.owner,
      f.project.id,
      f.clip.id,
      {
        expectedVersion: revised.version,
        selection: f.playerSelection(9_000, 11_500),
      },
    );
    expect(second).toMatchObject({
      version: f.clip.version + 3,
      rangeRevision: 3,
      notes: "Edited",
    });
    const history = await f.catalog.listClipRangeRevisions(
      f.owner,
      f.project.id,
      f.clip.id,
    );
    expect(
      history.revisions.map((r) => [
        r.rangeRevision,
        r.firstClipVersion,
        r.lastClipVersion,
      ]),
    ).toEqual([
      [1, 1, edited.version],
      [2, revised.version, revised.version],
      [3, second.version, undefined],
    ]);
    expect(history.revisions[0]!.selection).toEqual(f.clip.selection);
    expect(history.revisions[1]!.selection).toEqual(revised.selection);
  });

  it("leaves the clip unchanged for a stale version, an invalid range or a source overrun", async () => {
    const f = await revisionFixture("revise-refused");
    const before = await f.catalog.getClipCandidate(
      f.owner,
      f.project.id,
      f.clip.id,
    );
    await f.database.query(
      "UPDATE videos SET duration_ms = 20000 WHERE id = $1",
      [f.clip.catalogVideoId],
    );
    const attempts = [
      {
        input: {
          expectedVersion: f.clip.version + 1,
          selection: f.playerSelection(40_000, 41_000),
        },
      },
      {
        input: {
          expectedVersion: f.clip.version,
          selection: f.playerSelection(19_000, 21_000),
        },
      },
      {
        input: {
          expectedVersion: f.clip.version,
          selection: {
            ...f.playerSelection(40_000, 41_000),
            sourceEndMs: 39_000,
          },
        },
      },
    ];
    for (const attempt of attempts) {
      await expect(
        f.catalog.reviseClipRange(
          f.owner,
          f.project.id,
          f.clip.id,
          attempt.input as never,
        ),
      ).rejects.toThrow();
    }
    await expect(
      f.catalog.reviseClipRange(f.owner, f.project.id, f.clip.id, {
        expectedVersion: f.clip.version + 1,
        selection: f.playerSelection(5_000, 6_000),
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      await f.catalog.getClipCandidate(f.owner, f.project.id, f.clip.id),
    ).toEqual(before);
    expect(await clipRows(f.database, f.clip.id)).toMatchObject({
      version: f.clip.version,
      range_revision: 1,
    });
    expect(
      (
        await f.database.query(
          "SELECT 1 FROM clip_range_revisions WHERE clip_id = $1",
          [f.clip.id],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await f.database.query(
          "SELECT 1 FROM sync_events WHERE entity_id = $1 AND event_type = 'clip_candidate.range_revised'",
          [f.clip.id],
        )
      ).rows,
    ).toEqual([]);
  });

  it("refuses transcript evidence until it is validated against the published transcript", async () => {
    const f = await revisionFixture("revise-transcript");
    const transcript = clipCandidateFixtureInput("revise-transcript-evidence");
    await expect(
      f.catalog.reviseClipRange(f.owner, f.project.id, f.clip.id, {
        expectedVersion: f.clip.version,
        selection: transcript.selection,
        languageEvidence: transcript.languageEvidence,
      }),
    ).rejects.toMatchObject({ code: "invalid_language_evidence" });
    expect(await clipRows(f.database, f.clip.id)).toMatchObject({
      version: f.clip.version,
      range_revision: 1,
    });
  });

  it("requires a current no-speech attestation and a description for evidence-free ranges", async () => {
    const f = await revisionFixture("revise-no-speech");
    const attestation = (handle: string) => ({
      schemaVersion: 1 as const,
      actor: {
        id: f.owner.userId,
        handle,
        displayName: "Revision Owner",
      },
      attestedAt: f.clock.now.toISOString(),
    });
    const silent = (handle: string) => ({
      ...f.playerSelection(30_000, 31_000),
      speechStatus: "no_speech" as const,
      noSpeechAttestation: attestation(handle),
    });
    await expect(
      f.catalog.reviseClipRange(f.owner, f.project.id, f.clip.id, {
        expectedVersion: f.clip.version,
        selection: silent("someone_else"),
      }),
    ).rejects.toMatchObject({ code: "invalid_language_evidence" });
    const revised = await f.catalog.reviseClipRange(
      f.owner,
      f.project.id,
      f.clip.id,
      {
        expectedVersion: f.clip.version,
        selection: silent(f.handle),
      },
    );
    expect(revised.languageEvidence).toEqual({
      schemaVersion: 3,
      state: "unavailable",
      reason: "no_speech",
    });
    expect(revised.rangeRevision).toBe(2);
  });

  it("refuses viewers, removed members and strangers without changing the clip", async () => {
    const f = await revisionFixture("revise-authority");
    const viewer = authorityActor("revise-authority-viewer");
    const stranger = authorityActor("revise-authority-stranger");
    await f.catalog.registerUser(viewer, "Viewer");
    await f.catalog.registerUser(stranger, "Stranger");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      viewer.userId,
      "viewer",
    );
    const request = {
      expectedVersion: f.clip.version,
      selection: f.playerSelection(40_000, 41_000),
    };
    await expect(
      f.catalog.reviseClipRange(viewer, f.project.id, f.clip.id, request),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await expect(
      f.catalog.reviseClipRange(stranger, f.project.id, f.clip.id, request),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await expect(
      f.catalog.listClipRangeRevisions(stranger, f.project.id, f.clip.id),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    expect(
      (await f.catalog.listClipRangeRevisions(viewer, f.project.id, f.clip.id))
        .revisions,
    ).toHaveLength(1);
    expect(await clipRows(f.database, f.clip.id)).toMatchObject({
      version: f.clip.version,
      range_revision: 1,
    });
  });

  it("rechecks write access at the save transaction boundary", async () => {
    const f = await revisionFixture("revise-race");
    const editor = authorityActor("revise-race-editor");
    await f.catalog.registerUser(editor, "Racing Editor");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      editor.userId,
      "editor",
    );
    const inner = asCloudDatabase(f.database);
    let beforeTransaction: (() => Promise<void>) | undefined;
    const wrapped: CloudDatabase = {
      ...inner,
      async transaction(action, options) {
        const pending = beforeTransaction;
        beforeTransaction = undefined;
        if (pending) await pending();
        return inner.transaction(action, options);
      },
    };
    const racing = new SharedProjectCatalog(wrapped, f.store);
    beforeTransaction = async () => {
      const membership = await f.database.query<{ version: number }>(
        "SELECT version FROM project_members WHERE project_id = $1 AND user_id = $2",
        [f.project.id, editor.userId],
      );
      await f.catalog.removeMember(
        f.owner,
        f.project.id,
        editor.userId,
        membership.rows[0]!.version,
      );
    };
    await expect(
      racing.reviseClipRange(editor, f.project.id, f.clip.id, {
        expectedVersion: f.clip.version,
        selection: f.playerSelection(40_000, 41_000),
      }),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    expect(await clipRows(f.database, f.clip.id)).toMatchObject({
      version: f.clip.version,
      range_revision: 1,
    });
  });

  it("keeps archived revisions immutable and serves a consistent history snapshot", async () => {
    const f = await revisionFixture("revise-immutable");
    const revised = await f.catalog.reviseClipRange(
      f.owner,
      f.project.id,
      f.clip.id,
      {
        expectedVersion: f.clip.version,
        selection: f.playerSelection(40_000, 41_000),
      },
    );
    await expect(
      f.database.query(
        "UPDATE clip_range_revisions SET english_text = 'changed' WHERE clip_id = $1",
        [f.clip.id],
      ),
    ).rejects.toThrow(/immutable/);
    const history = await f.catalog.listClipRangeRevisions(
      f.owner,
      f.project.id,
      f.clip.id,
    );
    expect(history.revisions[0]!.selection).toEqual(f.clip.selection);
    expect(history.currentClipVersion).toBe(revised.version);
  });

  it("concurrent saves at one version commit exactly one revision", async () => {
    const f = await revisionFixture("revise-concurrent");
    const results = await Promise.allSettled(
      [40_000, 50_000].map((start) =>
        f.catalog.reviseClipRange(f.owner, f.project.id, f.clip.id, {
          expectedVersion: f.clip.version,
          selection: f.playerSelection(start, start + 1_000),
        }),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await clipRows(f.database, f.clip.id)).toMatchObject({
      version: f.clip.version + 1,
      range_revision: 2,
    });
    expect(
      (
        await f.database.query(
          "SELECT 1 FROM clip_range_revisions WHERE clip_id = $1",
          [f.clip.id],
        )
      ).rows,
    ).toHaveLength(1);
  });

  it("refuses a range save while an export is queued or running", async () => {
    const f = await revisionFixture("revise-export-state");
    const request = {
      expectedVersion: f.clip.version,
      selection: f.playerSelection(40_000, 41_000),
    };
    for (const status of ["queued", "processing"]) {
      await f.database.query(
        "UPDATE clip_candidates SET export_status = $2 WHERE id = $1",
        [f.clip.id, status],
      );
      await expect(
        f.catalog.reviseClipRange(f.owner, f.project.id, f.clip.id, request),
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(await clipRows(f.database, f.clip.id)).toMatchObject({
        version: f.clip.version,
        range_revision: 1,
      });
    }
    await f.database.query(
      "UPDATE clip_candidates SET export_status = 'canceled' WHERE id = $1",
      [f.clip.id],
    );
    await expect(
      f.catalog.reviseClipRange(f.owner, f.project.id, f.clip.id, request),
    ).resolves.toMatchObject({ rangeRevision: 2 });
  });

  it("does not count a deleted comment as the description a silent range needs", async () => {
    const f = await revisionFixture("revise-deleted-comment");
    const base = clipCandidateFixtureInput("revise-deleted-comment-clip");
    const bare = await f.catalog.createClipCandidate(f.owner, f.project.id, {
      idempotencyKey: base.idempotencyKey,
      video: base.video,
      selection: f.playerSelection(10_000, 12_000),
      notes: "",
      tags: [],
    });
    const comment = await f.catalog.createClipComment(
      f.owner,
      f.project.id,
      bare.id,
      { idempotencyKey: "revise-comment", body: "Only comment" },
    );
    await f.catalog.deleteOwnClipComment(
      f.owner,
      f.project.id,
      bare.id,
      comment.id,
      {
        idempotencyKey: "revise-comment-delete",
        expectedVersion: comment.version,
      },
    );
    const current = await f.catalog.getClipCandidate(
      f.owner,
      f.project.id,
      bare.id,
    );
    const silent = {
      ...f.playerSelection(30_000, 31_000),
      speechStatus: "no_speech" as const,
      noSpeechAttestation: {
        schemaVersion: 1 as const,
        actor: {
          id: f.owner.userId,
          handle: f.handle,
          displayName: "Revision Owner",
        },
        attestedAt: f.clock.now.toISOString(),
      },
    };
    await expect(
      f.catalog.reviseClipRange(f.owner, f.project.id, bare.id, {
        expectedVersion: current.version,
        selection: silent,
      }),
    ).rejects.toMatchObject({ code: "invalid_language_evidence" });
    expect(await clipRows(f.database, bare.id)).toMatchObject({
      range_revision: 1,
    });
    await f.catalog.createClipComment(f.owner, f.project.id, bare.id, {
      idempotencyKey: "revise-comment-2",
      body: "Live context",
    });
    const after = await f.catalog.getClipCandidate(
      f.owner,
      f.project.id,
      bare.id,
    );
    await expect(
      f.catalog.reviseClipRange(f.owner, f.project.id, bare.id, {
        expectedVersion: after.version,
        selection: silent,
      }),
    ).resolves.toMatchObject({ rangeRevision: 2 });
  });

  it("keeps a script pin's transcript evidence and range after the clip is revised", async () => {
    const f = await revisionFixture("revise-pin");
    const transcript = clipCandidateFixtureInput("revise-pin-transcript");
    const logged = await f.catalog.createClipCandidate(
      f.owner,
      f.project.id,
      transcript,
    );
    const pin = {
      idempotencyKey: "revise-pin-snapshot",
      clips: [
        {
          clipId: logged.id,
          expectedClipVersion: logged.version,
          promotedComments: [],
        },
      ],
    };
    const snapshot = await f.catalog.createAuthoringBuildSnapshot(
      f.owner,
      f.project.id,
      pin,
    );
    const revised = await f.catalog.reviseClipRange(
      f.owner,
      f.project.id,
      logged.id,
      {
        expectedVersion: logged.version,
        selection: f.playerSelection(60_000, 62_000),
      },
    );
    expect(revised.languageEvidence).toMatchObject({ schemaVersion: 3 });
    expect(
      await f.catalog.createAuthoringBuildSnapshot(f.owner, f.project.id, pin),
    ).toEqual(snapshot);
    const history = await f.catalog.listClipRangeRevisions(
      f.owner,
      f.project.id,
      logged.id,
    );
    const pinned = history.revisions.find(
      (r) =>
        r.firstClipVersion <= logged.version &&
        (r.lastClipVersion ?? Infinity) >= logged.version,
    );
    expect(pinned).toMatchObject({
      rangeRevision: 1,
      selection: logged.selection,
      languageEvidence: logged.languageEvidence,
      englishText: logged.englishText,
    });
    expect(history.currentClipVersion).toBe(revised.version);
    expect(revised.version).toBeGreaterThan(logged.version);
  });

  async function checkInterleavedRangeRead(
    mode: "open" | "list",
    writerDb: CloudDatabase,
    readerDb: CloudDatabase,
  ) {
    const store = new MemoryTranscriptObjectStore();
    const writer = new SharedProjectCatalog(writerDb, store);
    const owner = authorityActor("interleave-" + mode + "-owner");
    const editor = authorityActor("interleave-" + mode + "-editor");
    await writer.registerUser(owner, "Snapshot Owner");
    await writer.registerUser(editor, "Snapshot Editor");
    const project = await writer.createProject(owner, {
      name: "Snapshot " + mode,
    });
    await inviteAndAcceptFixtureMember(
      writer,
      owner,
      project.id,
      editor.userId,
      "editor",
    );
    const original = await writer.createClipCandidate(
      owner,
      project.id,
      clipCandidateFixtureInput("snapshot-" + mode),
    );
    expect(original.languageEvidence.schemaVersion).toBe(2);
    const nextSelection = {
      selectionType: "player_time_range" as const,
      sourceStartMs: 60_000,
      sourceEndMs: 62_000,
      exportStartMs: 59_750,
      exportEndMs: 62_250,
      origin: "manual_player" as const,
      speechStatus: "speech" as const,
    };
    let hit = 0;
    let revised:
      Awaited<ReturnType<SharedProjectCatalog["reviseClipRange"]>> | undefined;
    const observed: CloudDatabase = {
      transaction: (action, options) => readerDb.transaction(action, options),
      execute: (sql) => readerDb.execute(sql),
      close: () => readerDb.close(),
      async query<Row extends CloudQueryRow>(
        sql: string,
        values?: readonly unknown[],
      ) {
        const result = await readerDb.query<Row>(sql, values);
        if (
          sql.startsWith("SELECT c.* FROM clip_candidates c") &&
          values?.[0] === project.id &&
          result.rows.some((row) => row.id === original.id)
        ) {
          hit += 1;
          expect(hit).toBe(1);
          // Real old row has been fetched; the catalog cannot yet fetch tags or evidence.
          revised = await writer.reviseClipRange(
            editor,
            project.id,
            original.id,
            {
              expectedVersion: original.version,
              selection: nextSelection,
            },
          );
          expect(revised.version).toBe(original.version + 1);
          expect(revised.rangeRevision).toBe(2);
          expect(revised.languageEvidence?.schemaVersion).toBe(3);
          expect(revised.selection).toMatchObject(nextSelection);
          // Save returns only after its write transaction committed and fresh read completed.
        }
        return result;
      },
    };
    const reader = new SharedProjectCatalog(observed, store);
    const actual =
      mode === "open"
        ? await reader.getClipCandidate(owner, project.id, original.id)
        : (await reader.listClipCandidates(owner, project.id)).find(
            (clip) => clip.id === original.id,
          );
    expect(hit).toBe(1);
    expect(revised).toBeDefined();
    expect(actual).toBeDefined();
    expect(actual?.selection).toEqual(original.selection);
    expect(actual?.languageEvidence).toEqual(original.languageEvidence);
    expect(actual?.version).toBe(original.version);
    expect(actual?.rangeRevision).toBe(original.rangeRevision);
    expect(
      await writer.getClipCandidate(owner, project.id, original.id),
    ).toEqual(revised);
  }

  // Deterministic CI model: use real migrated PGlite for writes, but a separate
  // populated clone for the reader's repeatable-read transaction. Never await
  // a writer while holding a transaction on the SAME PGlite instance.
  function snapshotModel(live: PGlite): CloudDatabase {
    const latest = asCloudDatabase(live);
    let active: CloudDatabase | undefined;
    return {
      query: (sql, values) => (active ?? latest).query(sql, values),
      execute: (sql) => (active ?? latest).execute(sql),
      close: async () => {}, // live is owned by the file's existing afterEach
      async transaction(action, options) {
        if (active) throw new Error("Nested test reader transaction");
        if (!options?.repeatableRead || !options.readOnly) {
          // Model read-committed queries as independent live statements.
          // Holding a real live PGlite transaction here would deadlock the
          // deliberately interleaved writer during the isolation mutation.
          return action();
        }
        const copy = await PGlite.create({
          loadDataDir: await live.dumpDataDir("none"),
        });
        try {
          active = asCloudDatabase(copy);
          return await active.transaction(action, options);
        } finally {
          active = undefined;
          await copy.close();
        }
      },
    };
  }

  it.each(["open", "list"] as const)(
    "keeps the range and evidence together across an interleaved save (snapshot model: %s)",
    async (mode) => {
      const live = await createCatalogTestDatabase();
      await checkInterleavedRangeRead(
        mode,
        asCloudDatabase(live),
        snapshotModel(live),
      );
    },
    60_000,
  );

  const rangePgUrl = process.env.VERA388_TEST_PG_URL;
  const rangePgEnabled =
    Boolean(rangePgUrl) &&
    process.env.VERA388_TEST_PG_ALLOW_SCHEMA_CREATE === "1";

  it.skipIf(!rangePgEnabled)(
    "keeps the range and evidence together across an interleaved save (real PostgreSQL)",
    async () => {
      const url = new URL(rangePgUrl!);
      if (
        !["postgres:", "postgresql:"].includes(url.protocol) ||
        url.search !== "" ||
        !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
        !decodeURIComponent(url.pathname.slice(1)).startsWith("vera388_test_")
      )
        throw new Error(
          "A disposable local vera388_test_ database is required",
        );
      const config = {
        connectionString: url.toString(),
        max: 2,
        statement_timeout: 8_000,
        lock_timeout: 3_000,
      };
      const writerDb = createPostgresCloudDatabase(config);
      const readerDb = createPostgresCloudDatabase(config);
      try {
        const existing = await writerDb.query(
          "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
        );
        if (existing.rows.length)
          throw new Error("A brand-new empty test database is required");
        await runCloudMigrations(writerDb);
        for (const mode of ["open", "list"] as const) {
          await checkInterleavedRangeRead(mode, writerDb, readerDb);
        }
      } finally {
        await Promise.all([readerDb.close(), writerDb.close()]);
      }
    },
    60_000,
  );

  it("runs every query behind a clip's range and evidence read inside one read-only repeatable-read transaction", async () => {
    // PGlite runs one transaction at a time, so a second editor cannot commit
    // between two reads of an open transaction here. The regression this can
    // catch is structural: a row, tag or evidence query issued outside the
    // snapshot (before it opens or after it closes), or in a second one.
    const f = await revisionFixture("revise-one-snapshot");
    const inner = asCloudDatabase(f.database);
    const transactions: unknown[] = [];
    const outside: string[] = [];
    let open = 0;
    const wrapped: CloudDatabase = {
      ...inner,
      async query(sql, values) {
        if (open === 0) outside.push(sql.slice(0, 60));
        return inner.query(sql, values);
      },
      async transaction(action, options) {
        transactions.push(options);
        open += 1;
        try {
          return await inner.transaction(action, options);
        } finally {
          open -= 1;
        }
      },
    };
    const reader = new SharedProjectCatalog(wrapped, f.store);
    const calls = [
      () => reader.getClipCandidate(f.owner, f.project.id, f.clip.id),
      () => reader.listClipCandidates(f.owner, f.project.id),
      () => reader.exportClipCandidatesCsv(f.owner, f.project.id),
      () =>
        reader.listAuthoringClipCatalog(f.owner, f.project.id, { limit: 50 }),
      () =>
        reader.listClipLibrary(f.owner, f.project.id, {
          limit: 10,
          completed: "any",
        }),
      () => reader.listClipRangeRevisions(f.owner, f.project.id, f.clip.id),
    ];
    for (const call of calls) {
      transactions.length = 0;
      outside.length = 0;
      await call();
      expect(transactions).toEqual([{ repeatableRead: true, readOnly: true }]);
      expect(outside).toEqual([]);
    }
  });
});

describe("clip range revision transcript evidence", () => {
  async function evidenceFixture(name: string, source: "en" | "es" = "en") {
    const clock = { now: new Date("2026-12-01T12:00:00.000Z") };
    const { database, store, catalog } = await authorityCatalog(
      () => clock.now,
    );
    const owner = authorityActor(`${name}-owner`);
    await catalog.registerUser(
      owner,
      "Evidence Owner",
      `${name.replaceAll("-", "_")}_owner`,
    );
    const project = await catalog.createProject(owner, { name });
    const base = clipCandidateFixtureInput(name);
    const clip = await catalog.createClipCandidate(owner, project.id, {
      idempotencyKey: base.idempotencyKey,
      video: base.video,
      selection: {
        selectionType: "player_time_range",
        sourceStartMs: 1_000,
        sourceEndMs: 2_000,
        exportStartMs: 1_000,
        exportEndMs: 2_000,
        origin: "manual_player",
        speechStatus: "speech",
      },
      notes: "Evidence fixture notes",
      tags: [],
    });
    const track = (
      language: string,
      kind: "original" | "english" | "translation",
      words: string[][],
      sourceTrackId?: string,
    ) => {
      const id = randomUUID();
      const segments = words.map((cue, index) => ({
        id: randomUUID(),
        ordinal: index,
        startMs: 10_000 + index * 3_000,
        endMs: 12_000 + index * 3_000,
        text: cue.join(" "),
      }));
      return normalizeTranscriptFixture({
        track: {
          id,
          videoId: base.video.youtubeVideoId,
          language,
          kind,
          source: "fixture",
          provider: "fixture",
          ...(sourceTrackId ? { sourceTrackId } : {}),
          timingPrecision: "word",
          schemaVersion: 1,
          contentSha256: "a".repeat(64),
          version: 1,
        },
        segments,
        tokens: segments.flatMap((segment, index) =>
          words[index]!.map((text, ordinal) => ({
            id: randomUUID(),
            segmentId: segment.id,
            ordinal,
            text,
            startMs: segment.startMs + ordinal * 600,
            endMs: segment.startMs + ordinal * 600 + 600,
          })),
        ),
      });
    };
    const english = track("en", "english", [
      ["do", "not", "publish"],
      ["this", "is", "fine"],
    ]);
    const spanish =
      source === "es"
        ? track("es", "original", [
            ["no", "publicar"],
            ["esto", "vale"],
          ])
        : undefined;
    const linkedEnglish = spanish
      ? track(
          "en",
          "english",
          [
            ["do", "not", "publish"],
            ["this", "is", "fine"],
          ],
          spanish.track.id,
        )
      : english;
    const transcriptVersionId = randomUUID();
    const put = async (type: string, value: unknown) => {
      const bytes = new TextEncoder().encode(JSON.stringify(value));
      const stored = await store.put({
        key: `fixtures/${transcriptVersionId}/${type}.json`,
        bytes,
        contentType: "application/json",
        sha256: digest(bytes),
      });
      return {
        type,
        objectKey: stored.key,
        objectVersionId: stored.versionId,
        byteSize: bytes.byteLength,
        sha256: stored.sha256,
      };
    };
    const artifacts = [
      ...(spanish ? [await put("original-normalized", spanish)] : []),
      await put("english-normalized", linkedEnglish),
    ];
    const manifest = await put("manifest", {
      schemaVersion: 1,
      id: transcriptVersionId,
      projectId: project.id,
      catalogVideoId: clip.catalogVideoId,
      videoId: base.video.youtubeVideoId,
      lineageId: randomUUID(),
      version: 1,
      sourceLanguage: source,
      targetLanguage: "en",
      timingPrecision: "word",
      provider: "fixture",
      normalizationSchemaVersion: 1,
      jobId: randomUUID(),
      createdBy: owner.userId,
      createdAt: clock.now.toISOString(),
      artifacts,
    });
    await database.query(
      `INSERT INTO transcript_versions
         (id, project_id, video_id, lineage_id, version, schema_version,
          source_language, target_language, timing_precision,
          manifest_object_key, manifest_object_version_id, manifest_sha256,
          finalized_at)
       VALUES ($1, $2, $3, $4, 1, 1, $5, 'en', 'word', $6, $7, $8, now())`,
      [
        transcriptVersionId,
        project.id,
        clip.catalogVideoId,
        randomUUID(),
        source,
        manifest.objectKey,
        manifest.objectVersionId,
        manifest.sha256,
      ],
    );
    for (const artifact of [manifest, ...artifacts]) {
      await database.query(
        `INSERT INTO transcript_artifacts
           (transcript_version_id, artifact_type, object_key,
            object_version_id, byte_size, sha256)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          transcriptVersionId,
          artifact.type,
          artifact.objectKey,
          artifact.objectVersionId,
          artifact.byteSize,
          artifact.sha256,
        ],
      );
    }
    const publish = () =>
      database.query(
        `UPDATE project_videos SET active_transcript_version_id = $1
         WHERE project_id = $2 AND video_id = $3`,
        [transcriptVersionId, project.id, clip.catalogVideoId],
      );
    /** The exact request a correct client builds for a token or cue range. */
    const request = (
      firstWord: number,
      lastWord: number,
      cue = 0,
      options: {
        cues?: boolean;
        display?: NormalizedTranscript;
        preferred?: NormalizedTranscript;
      } = {},
    ) => {
      const display = options.display ?? linkedEnglish;
      const segment = display.segments[cue]!;
      const tokens = display.tokens.filter(
        (token) => token.segmentId === segment.id,
      );
      const boundary = (word: number) => ({
        segmentId: segment.id,
        ...(options.cues ? {} : { tokenId: tokens[word]!.id }),
      });
      const selection = deriveTranscriptSelection({
        transcript: display,
        anchor: boundary(firstWord),
        focus: boundary(lastWord),
        paddingBeforeMs: 250,
        paddingAfterMs: 250,
      });
      const languageEvidence = buildClipLanguageEvidence({
        original: spanish ?? english,
        english: linkedEnglish,
        ...(options.preferred ? { preferred: options.preferred } : {}),
        startMs: selection.transcriptStartMs,
        endMs: selection.transcriptEndMs,
      });
      return { selection, languageEvidence };
    };
    const row = async () =>
      (
        await database.query<{ version: number; range_revision: number }>(
          "SELECT version, range_revision FROM clip_candidates WHERE id = $1",
          [clip.id],
        )
      ).rows[0]!;
    return {
      database,
      catalog,
      owner,
      project,
      clip,
      english: linkedEnglish,
      spanish,
      transcriptVersionId,
      track,
      publish,
      request,
      row,
      revise: (
        input: Omit<ReviseClipRangeRequest, "expectedVersion"> & {
          expectedVersion?: number;
        },
        as: AuthenticatedActor = owner,
      ) =>
        catalog.reviseClipRange(as, project.id, clip.id, {
          expectedVersion: clip.version,
          ...input,
        }),
    };
  }

  it("rejects transcript evidence when no transcript is published", async () => {
    const f = await evidenceFixture("evidence-unpublished");
    // Selection built from a bundle that is stored but never made active.
    await expect(f.revise(f.request(0, 2))).rejects.toMatchObject({
      code: "invalid_language_evidence",
    });
    expect(await f.row()).toMatchObject({ version: 1, range_revision: 1 });
  });

  it("saves an exact token selection and stores server-derived evidence", async () => {
    const f = await evidenceFixture("evidence-token");
    await f.publish();
    const input = f.request(1, 2);
    const revised = await f.revise(input);
    expect(revised).toMatchObject({
      id: f.clip.id,
      rangeRevision: 2,
      version: f.clip.version + 1,
      selection: { ...input.selection, text: "not publish" },
      languageEvidence: input.languageEvidence,
      // The quote is the words picked; the evidence keeps the whole caption.
      englishText: "not publish",
    });
    expect(
      await f.catalog.getClipCandidate(f.owner, f.project.id, f.clip.id),
    ).toEqual(revised);
    const history = await f.catalog.listClipRangeRevisions(
      f.owner,
      f.project.id,
      f.clip.id,
    );
    expect(history.revisions[0]!.selection).toEqual(f.clip.selection);
  });

  it("saves an exact cue selection and an exact player range with an attachment", async () => {
    const f = await evidenceFixture("evidence-cue");
    await f.publish();
    const cue = f.request(0, 0, 1, { cues: true });
    const saved = await f.revise(cue);
    expect(saved.selection).toMatchObject({ timingPrecision: "cue" });
    const attached = f.request(0, 2, 0);
    const player = {
      selectionType: "player_time_range" as const,
      sourceStartMs: 10_000,
      sourceEndMs: 12_000,
      exportStartMs: attached.selection.exportStartMs,
      exportEndMs: attached.selection.exportEndMs,
      origin: "manual_player" as const,
      speechStatus: "speech" as const,
      transcriptAttachment: attached.selection,
    };
    const again = await f.catalog.reviseClipRange(
      f.owner,
      f.project.id,
      f.clip.id,
      {
        expectedVersion: saved.version,
        selection: player,
        languageEvidence: attached.languageEvidence,
      },
    );
    expect(again).toMatchObject({ rangeRevision: 3, selection: player });
  });

  it.each([
    ["token text that is not the interval", (s: any) => ({ ...s, text: "do" })],
    [
      "start 1 ms outside the derived interval",
      (s: any) => ({ ...s, transcriptStartMs: s.transcriptStartMs - 1 }),
    ],
    [
      "end 1 ms outside the derived interval",
      (s: any) => ({ ...s, transcriptEndMs: s.transcriptEndMs + 1 }),
    ],
    [
      "a track that is not the display track",
      (s: any) => ({ ...s, trackId: randomUUID() }),
    ],
    [
      "invented segment IDs",
      (s: any) => ({ ...s, firstSegmentId: randomUUID() }),
    ],
    ["the wrong track version", (s: any) => ({ ...s, transcriptVersion: 2 })],
    [
      "word precision on a cue range",
      (s: any) => ({ ...s, timingPrecision: "cue" }),
    ],
  ])("refuses %s", async (_label, mutate) => {
    const f = await evidenceFixture(`evidence-bad-${randomUUID().slice(0, 8)}`);
    await f.publish();
    const input = f.request(1, 2);
    await expect(
      f.revise({ ...input, selection: mutate(input.selection) }),
    ).rejects.toMatchObject({ code: "invalid_language_evidence" });
    expect(await f.row()).toMatchObject({ version: 1, range_revision: 1 });
  });

  it("refuses role text derived from a different interval and evidence without a selection", async () => {
    const f = await evidenceFixture("evidence-role-text");
    await f.publish();
    const input = f.request(1, 2);
    const wrong = f.request(0, 0, 1).languageEvidence;
    await expect(
      f.revise({ ...input, languageEvidence: wrong }),
    ).rejects.toMatchObject({ code: "invalid_language_evidence" });
    expect(await f.row()).toMatchObject({ version: 1, range_revision: 1 });
  });

  it("assigns roles from the bundle on a foreign source and rejects substitutions", async () => {
    const f = await evidenceFixture("evidence-spanish", "es");
    await f.publish();
    const input = f.request(0, 1);
    const evidence = input.languageEvidence;
    expect(evidence.native.language).toBe("es");
    await expect(
      f.revise({
        ...input,
        languageEvidence: {
          ...evidence,
          native: { ...evidence.english, role: "native" },
        },
      }),
    ).rejects.toMatchObject({ code: "invalid_language_evidence" });
    await expect(
      f.revise({
        ...input,
        languageEvidence: {
          ...evidence,
          english: { ...evidence.english, trackVersion: 2 },
        },
      }),
    ).rejects.toMatchObject({ code: "invalid_language_evidence" });
    expect(await f.row()).toMatchObject({ version: 1, range_revision: 1 });
    const saved = await f.revise(input);
    expect(saved.languageEvidence).toEqual(evidence);
    expect(saved.originalText).toBe("no publicar");
  });
  it("refuses a clip logged with unpublished transcript evidence when the same track IDs are replayed", async () => {
    const f = await evidenceFixture("evidence-no-fallback");
    const logged = clipCandidateFixtureInput("evidence-logged-local");
    const clip = await f.catalog.createClipCandidate(f.owner, f.project.id, {
      ...logged,
    });
    await expect(
      f.catalog.reviseClipRange(f.owner, f.project.id, clip.id, {
        expectedVersion: clip.version,
        selection: logged.selection,
        languageEvidence: logged.languageEvidence,
      }),
    ).rejects.toMatchObject({ code: "invalid_language_evidence" });
    expect(
      (
        await f.database.query<{ range_revision: number }>(
          "SELECT range_revision FROM clip_candidates WHERE id = $1",
          [clip.id],
        )
      ).rows[0]!.range_revision,
    ).toBe(1);
  });

  it("saves a clipped player attachment exactly as the desktop client derives it", async () => {
    const f = await evidenceFixture("evidence-clipped");
    await f.publish();
    const marks = {
      sourceStartMs: 10_700,
      sourceEndMs: 11_500,
      exportStartMs: 10_500,
      exportEndMs: 11_700,
    };
    const attachment = derivePlayerRangeTranscriptAttachment({
      transcript: f.english,
      ...marks,
    })!;
    expect(attachment.transcriptStartMs).toBeGreaterThan(10_000);
    const selection = {
      selectionType: "player_time_range" as const,
      ...marks,
      origin: "manual_player" as const,
      speechStatus: "speech" as const,
      transcriptAttachment: attachment,
    };
    const languageEvidence = buildClipLanguageEvidence({
      original: f.english,
      english: f.english,
      startMs: attachment.transcriptStartMs,
      endMs: attachment.transcriptEndMs,
    });
    await expect(
      f.revise({ selection, languageEvidence }),
    ).resolves.toMatchObject({ rangeRevision: 2, selection });
    const row = await f.row();
    await expect(
      f.catalog.reviseClipRange(f.owner, f.project.id, f.clip.id, {
        expectedVersion: row.version,
        selection: {
          ...selection,
          transcriptAttachment: {
            ...attachment,
            transcriptEndMs: attachment.transcriptEndMs - 1,
            exportEndMs: attachment.exportEndMs,
          },
        },
        languageEvidence,
      }),
    ).rejects.toMatchObject({ code: "invalid_language_evidence" });
  });

  it("logs and revises either published track independently of the user's preference", async () => {
    const f = await evidenceFixture("evidence-editor-pref", "es");
    const editor = authorityActor("evidence-editor-pref-editor");
    await f.catalog.registerUser(editor, "Spanish Editor", "spanish_editor");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      editor.userId,
      "researcher",
    );
    await f.catalog.updateSessionProfile(editor, { preferredLanguage: "es" });
    // Pick corresponding timed words on each track.
    const spanishView = f.request(0, 1, 0, { display: f.spanish! });
    const englishView = f.request(0, 1);
    expect(englishView.selection.transcriptStartMs).toBe(
      spanishView.selection.transcriptStartMs,
    );
    expect(englishView.selection.transcriptEndMs).toBe(
      spanishView.selection.transcriptEndMs,
    );
    const log = (key: string, view: typeof englishView, actor = editor) =>
      f.catalog.createHostedClipCandidate(actor, f.project.id, {
        transcriptVersionId: f.transcriptVersionId,
        clip: {
          idempotencyKey: key,
          video: f.clip.video,
          ...view,
          notes: "",
          tags: [],
        },
      });
    await expect(log("unpublished-english", englishView)).rejects.toThrow(
      "Published clip evidence changed",
    );
    await f.publish();
    const loggedEnglish = await log("published-english", englishView);
    const loggedOriginal = await log("published-original", spanishView);
    const loggedByEnglishOwner = await log(
      "published-original-owner",
      spanishView,
      f.owner,
    );
    expect(loggedEnglish.selection).toEqual(englishView.selection);
    expect(loggedOriginal.selection).toEqual(spanishView.selection);
    expect(loggedEnglish.languageEvidence).toEqual(
      englishView.languageEvidence,
    );
    expect(loggedOriginal.languageEvidence).toEqual(
      loggedEnglish.languageEvidence,
    );
    expect(loggedByEnglishOwner.languageEvidence).toEqual(
      loggedEnglish.languageEvidence,
    );
    expect(loggedEnglish.englishText).toBe(
      englishView.languageEvidence.english.text,
    );
    expect(loggedOriginal.englishText).toBe(loggedEnglish.englishText);
    expect(loggedOriginal.originalText).toBe(loggedEnglish.originalText);
    expect(loggedEnglish.selection).toMatchObject({ text: "do not" });
    const stale = (selection: typeof englishView.selection) =>
      log("stale-selection", { ...englishView, selection });
    await expect(
      stale({
        ...englishView.selection,
        transcriptVersion: englishView.selection.transcriptVersion + 1,
      }),
    ).rejects.toThrow("Published clip evidence changed");
    await expect(
      stale({
        ...englishView.selection,
        trackId: randomUUID(),
      }),
    ).rejects.toThrow("Published clip evidence changed");
    const revisedRange = f.request(0, 1, 1, { display: f.spanish! });
    const revised = await f.catalog.reviseClipRange(
      editor,
      f.project.id,
      loggedEnglish.id,
      {
        expectedVersion: loggedEnglish.version,
        ...revisedRange,
      },
    );
    expect(revised).toMatchObject({
      rangeRevision: 2,
      selection: revisedRange.selection,
      languageEvidence: revisedRange.languageEvidence,
      englishText: revisedRange.languageEvidence.english.text,
      originalText: revisedRange.languageEvidence.native.text,
    });
    const englishRevision = f.request(0, 1, 1);
    await expect(
      f.catalog.reviseClipRange(editor, f.project.id, loggedEnglish.id, {
        expectedVersion: revised.version,
        ...englishRevision,
      }),
    ).resolves.toMatchObject({
      rangeRevision: 3,
      selection: englishRevision.selection,
      languageEvidence: revisedRange.languageEvidence,
      englishText: revised.englishText,
      originalText: revised.originalText,
    });
    // The English-preferring owner can revise from the published original too.
    await expect(f.revise(spanishView)).resolves.toMatchObject({
      rangeRevision: 2,
      selection: { trackId: f.spanish!.track.id },
    });
  });

  it("refuses an online translation until the rights basis is confirmed, never a local one", async () => {
    const f = await evidenceFixture("rights-translation", "es");
    await f.publish();
    await f.database.query(
      `INSERT INTO language_service_providers
         (id, service, adapter_contract_version, display_name,
          configuration_revision, capability_revision, supported_languages,
          input_modes, disclosure, pricing, state, version, created_at, updated_at)
       VALUES ('online-fixture', 'translation', 1, 'Online fixture', 'v1', 'v1',
               '[]', '[]', '{}', '{}', 'enabled', 1, now(), now())`,
    );
    const french = f.track(
      "fr",
      "translation",
      [
        ["ne", "pas", "publier"],
        ["ceci", "va", "bien"],
      ],
      f.spanish!.track.id,
    );
    const work = (provider: string) => ({
      identity: {
        projectId: f.project.id,
        catalogVideoId: f.clip.catalogVideoId,
        baseTranscriptVersionId: f.transcriptVersionId,
        originalTrackId: f.spanish!.track.id,
        originalContentSha256: f.spanish!.track.contentSha256,
        targetLanguage: "fr",
        provider,
        normalizationSchemaVersion: 1 as const,
      },
      idempotencyKey: `rights-translation:${provider}`,
    });
    const online = work("online-fixture");
    for (const refused of [
      () => f.catalog.requestDerivedTranslation(f.owner, f.project.id, online),
      () =>
        f.catalog.publishDerivedTranslation(f.owner, f.project.id, {
          ...online,
          transcript: french,
        }),
    ]) {
      const before = await everyRow(f.database);
      await expect(refused()).rejects.toMatchObject({
        statusCode: 409,
        code: "rights_basis_required",
      });
      expect(await everyRow(f.database)).toEqual(before);
    }
    await expect(
      f.catalog.requestDerivedTranslation(
        f.owner,
        f.project.id,
        work("local-fixture"),
      ),
    ).resolves.toMatchObject({ state: "queued" });

    await confirmRightsBasis(f.catalog, f.owner, f.project.id);
    await expect(
      f.catalog.requestDerivedTranslation(f.owner, f.project.id, online),
    ).resolves.toMatchObject({ state: "queued" });
  });

  it("requires the active derived translation for a French-preferring editor", async () => {
    const f = await evidenceFixture("evidence-french", "es");
    const editor = authorityActor("evidence-french-editor");
    await f.catalog.registerUser(editor, "French Editor", "french_editor");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      editor.userId,
      "researcher",
    );
    await f.catalog.updateSessionProfile(editor, { preferredLanguage: "fr" });
    await f.publish();
    const french = f.track(
      "fr",
      "translation",
      [
        ["ne", "pas", "publier"],
        ["ceci", "va", "bien"],
      ],
      f.spanish!.track.id,
    );
    const asFrench = (display = french) =>
      f.request(0, 1, 0, { display, preferred: display });
    // No active translation yet: nothing to display, so the save is refused.
    await expect(f.revise(asFrench(), editor)).rejects.toMatchObject({
      code: "invalid_language_evidence",
    });
    await f.catalog.publishDerivedTranslation(f.owner, f.project.id, {
      identity: {
        projectId: f.project.id,
        catalogVideoId: f.clip.catalogVideoId,
        baseTranscriptVersionId: f.transcriptVersionId,
        originalTrackId: f.spanish!.track.id,
        originalContentSha256: f.spanish!.track.contentSha256,
        targetLanguage: "fr",
        provider: "fixture",
        normalizationSchemaVersion: 1,
      },
      idempotencyKey: "evidence-french-translation",
      transcript: french,
    });
    const input = asFrench();
    expect(input.languageEvidence.preferred).toMatchObject({
      role: "preferred",
      language: "fr",
      sourceTrackId: f.spanish!.track.id,
    });
    // Evidence that leaves out or rewrites the preferred role is refused.
    await expect(
      f.revise(
        {
          ...input,
          languageEvidence: {
            ...input.languageEvidence,
            preferred: undefined,
          },
        },
        editor,
      ),
    ).rejects.toMatchObject({ code: "invalid_language_evidence" });
    await expect(
      f.revise(
        {
          ...input,
          languageEvidence: {
            ...input.languageEvidence,
            preferred: {
              ...input.languageEvidence.preferred!,
              text: "autre texte",
            },
          },
        },
        editor,
      ),
    ).rejects.toMatchObject({ code: "invalid_language_evidence" });
    // A self-consistent but foreign native track (preferred linked to it) is
    // refused because it is not the bundle's native track.
    const foreignNative = randomUUID();
    const evidence = input.languageEvidence;
    await expect(
      f.revise(
        {
          ...input,
          languageEvidence: {
            ...evidence,
            native: { ...evidence.native, trackId: foreignNative },
            english: { ...evidence.english, sourceTrackId: foreignNative },
            preferred: {
              ...evidence.preferred!,
              sourceTrackId: foreignNative,
            },
          },
        },
        editor,
      ),
    ).rejects.toMatchObject({ code: "invalid_language_evidence" });
    expect(await f.row()).toMatchObject({ version: 1, range_revision: 1 });
    const saved = await f.revise(input, editor);
    expect(saved.languageEvidence).toEqual(input.languageEvidence);
    expect(saved.selection).toMatchObject({ trackId: french.track.id });
  });
});

describe("project rights basis", () => {
  const cloudPolicy = {
    schemaVersion: 1 as const,
    execution: "cloud" as const,
    providerId: "online-fixture",
    fallback: "local" as const,
  };
  const consent = {
    provider: "amazon-translate",
    disclosureVersion: 1,
    transcriptTextTransferAccepted: true as const,
  };

  async function rightsFixture(name: string) {
    const { database, catalog } = await authorityCatalog();
    const owner = authorityActor(`${name}-owner`);
    const administrator = authorityActor(`${name}-administrator`);
    const researcher = authorityActor(`${name}-researcher`);
    const outsider = authorityActor(`${name}-outsider`);
    for (const [index, actor] of [
      owner,
      administrator,
      researcher,
      outsider,
    ].entries())
      await catalog.registerUser(actor, `Person ${index}`, `person_${index}`);
    const project = await catalog.createProject(owner, { name });
    for (const [actor, role] of [
      [administrator, "administrator"],
      [researcher, "researcher"],
    ] as const)
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        actor.userId,
        role,
      );
    const refuse = async (action: () => Promise<unknown>) => {
      const before = await everyRow(database);
      await expect(action()).rejects.toMatchObject({
        statusCode: 409,
        code: "rights_basis_required",
        message:
          "A Producer must confirm this project's rights basis before paid online work or media export.",
      });
      expect(await everyRow(database)).toEqual(before);
    };
    /** Work saved before the migration belongs to an unconfirmed project. */
    const forgetConfirmation = () =>
      database.query(
        "UPDATE projects SET rights_basis_version = 0 WHERE id = $1",
        [project.id],
      );
    await allowFixturePaidTranslation(database, catalog, owner, project.id);
    await catalog.updateProjectPaidService(owner, project.id, "translation", {
      policy: "everyone_except_viewers",
      expectedVersion: 1,
    });
    await database.query(
      `INSERT INTO language_service_providers
         (id, service, display_name, adapter_contract_version, configuration_revision,
          capability_revision, disclosure, pricing, supported_languages, input_modes, state)
       VALUES ('online-fixture', 'transcription', 'Online fixture', 1,
               'v1', 'v1', $1, $2, '[]', '["direct_upload"]', 'enabled')`,
      [
        JSON.stringify({
          version: 1,
          title: "Fixture",
          summary: "Synthetic audio only.",
          dataCategories: ["audio_media"],
          publishedAt: "2026-08-26T12:00:00.000Z",
        }),
        JSON.stringify({
          currency: "USD",
          unit: "audio_seconds",
          amountMicros: 1,
          quantity: 1,
          effectiveAt: "2026-08-26T12:00:00.000Z",
        }),
      ],
    );
    await catalog.updateProjectPaidService(owner, project.id, "transcription", {
      policy: "everyone_except_viewers",
      expectedVersion: 0,
    });
    const batch = (
      youtubeVideoId: string,
      options: {
        transcriptionExecutionPolicy?: typeof cloudPolicy;
        translationConsent?: typeof consent;
        executionLocation?: "local" | "hosted";
      } = {},
      sourceLanguage: string | null = "en",
    ) =>
      catalog.createTranscriptionBatch(researcher, {
        projectId: project.id,
        name: youtubeVideoId,
        acceptedEstimateMicros: 1_000_000,
        options: {
          targetLanguage: "en",
          transcriptionProfile: "default",
          sourcePolicy: "force-generate",
          executionLocation: "local",
          priority: "normal",
          ...options,
          ...(options.transcriptionExecutionPolicy && {
            transcriptionConsent: {
              service: "transcription",
              providerId: cloudPolicy.providerId,
              disclosureVersion: 1,
              consentAccepted: true,
            },
          }),
        },
        items: [
          {
            inputIndex: 0,
            input: `https://youtu.be/${youtubeVideoId}`,
            status: "ready",
            processingNeed: "transcription",
            youtubeVideoId,
            canonicalUrl: `https://www.youtube.com/watch?v=${youtubeVideoId}`,
            title: youtubeVideoId,
            durationMs: 60_000,
            ...(sourceLanguage ? { sourceLanguage } : {}),
          },
        ],
      });
    return {
      administrator,
      batch,
      catalog,
      database,
      forgetConfirmation,
      outsider,
      owner,
      project,
      refuse,
      researcher,
    };
  }

  it("refuses every new export until a Producer confirms, and stamps the basis after", async () => {
    const f = await rightsFixture("rights-export");
    // Reading, logging and commenting work without a basis.
    const clips = await createBatchClips(
      f.catalog,
      f.researcher,
      f.project.id,
      4,
    );
    await f.catalog.createClipComment(
      f.researcher,
      f.project.id,
      clips[0]!.id,
      {
        idempotencyKey: "comment-while-unconfirmed",
        body: "Still works.",
      },
    );
    expect(
      await f.catalog.listClipCandidates(f.researcher, f.project.id),
    ).toHaveLength(4);

    const single = (
      index: number,
      origin?: "clip_library" | "authoring_build",
    ) =>
      createLoggedExportFromClip(
        f.catalog,
        f.researcher,
        f.project.id,
        clips[index]!.id,
        `rights-export-${index}`,
        "h264",
        "confirmed_english",
        origin,
      );
    const command = await createBatchCommand(
      f.catalog,
      f.researcher,
      f.project.id,
      clips.slice(2),
    );
    const exportBatch = () =>
      f.catalog.createLoggedExportBatch(f.researcher, f.project.id, command);
    await f.refuse(() => single(0));
    await f.refuse(() => single(0, "clip_library"));
    await f.refuse(() => single(1, "authoring_build"));
    await f.refuse(exportBatch);

    await confirmRightsBasis(f.catalog, f.owner, f.project.id);
    const rightsBasis = { version: 1, basis: "fair_use" };
    expect(await single(0)).toMatchObject({ rightsBasis });
    expect(await single(1, "authoring_build")).toMatchObject({
      requestOrigin: "authoring_build",
      rightsBasis,
    });
    const created = await exportBatch();
    for (const { currentRequest } of created.items)
      expect(
        await f.catalog.getLoggedExportRequest(
          f.researcher,
          f.project.id,
          currentRequest.id,
        ),
      ).toMatchObject({ rightsBasis });
    expect(
      await f.catalog.getProjectRightsBasis(f.researcher, f.project.id),
    ).toMatchObject({ version: 1, exportsCovered: 4 });
  });

  it("keeps an earlier export and its retry on the basis it was requested under", async () => {
    const fixture = await createAcceptedLoggedExportResultFixture();
    const { catalog, database, owner } = fixture;
    const parent = fixture.accepted.request;
    const projectId = parent.projectId!;
    await catalog.reconcileLoggedExportFailure(
      owner,
      reconcileFailureCommand(fixture),
    );
    const change = {
      basis: "licensed_or_public_domain" as const,
      expectedVersion: 1,
      idempotencyKey: "change-basis",
    };
    await expect(
      catalog.updateProjectRightsBasis(owner, projectId, {
        ...change,
        expectedExportsCovered: 0,
      }),
    ).rejects.toMatchObject({ code: "rights_basis_export_count_changed" });
    const command = { ...change, expectedExportsCovered: 1 };
    const receipt = await catalog.updateProjectRightsBasis(
      owner,
      projectId,
      command,
    );
    expect(receipt).toMatchObject({
      version: 2,
      exportsCovered: 0,
      previousExportsCovered: 1,
    });
    const [clip] = await createBatchClips(catalog, owner, projectId, 1);
    const later = await createLoggedExportFromClip(
      catalog,
      owner,
      projectId,
      clip!.id,
      "after-change",
      "h264",
    );
    const { request: retried } = await catalog.retryLoggedExport(
      owner,
      projectId,
      parent.id,
      { idempotencyKey: "retry-after-change" },
    );
    const original = { version: 1, basis: "fair_use" };
    expect(retried.rightsBasis).toEqual(original);
    expect(
      (await catalog.getLoggedExportRequest(owner, projectId, parent.id))
        .rightsBasis,
    ).toEqual(original);
    expect(later.rightsBasis).toEqual({
      version: 2,
      basis: "licensed_or_public_domain",
    });
    // The retry belongs to version 1, so only the later export is covered.
    expect(await catalog.getProjectRightsBasis(owner, projectId)).toMatchObject(
      { version: 2, exportsCovered: 1 },
    );
    expect(
      await catalog.updateProjectRightsBasis(owner, projectId, command),
    ).toEqual(receipt);

    const before = await everyRow(database);
    for (const statement of [
      "UPDATE export_requests SET rights_basis_version = 2",
      "UPDATE project_rights_bases SET basis = 'permission_on_file'",
      "DELETE FROM project_rights_bases",
    ])
      await expect(database.query(statement)).rejects.toThrow(
        /immutable|append-only/u,
      );
    expect(await everyRow(database)).toEqual(before);
  });

  it("retries an export made before the migration without inventing a basis", async () => {
    const fixture = await createAcceptedLoggedExportResultFixture();
    const { catalog, database, owner } = fixture;
    const parent = fixture.accepted.request;
    const projectId = parent.projectId!;
    await catalog.reconcileLoggedExportFailure(
      owner,
      reconcileFailureCommand(fixture),
    );
    await database.exec(`
      ALTER TABLE export_requests DISABLE TRIGGER export_requests_identity_snapshots_immutable;
      UPDATE export_requests SET rights_basis_version = NULL;
      ALTER TABLE export_requests ENABLE TRIGGER export_requests_identity_snapshots_immutable;
      UPDATE projects SET rights_basis_version = 0;`);
    const { request } = await catalog.retryLoggedExport(
      owner,
      projectId,
      parent.id,
      { idempotencyKey: "retry-older-export" },
    );
    expect(request.retryOfRequestId).toBe(parent.id);
    expect(request).not.toHaveProperty("rightsBasis");
  });

  it("refuses every paid send and restart, and never free local work", async () => {
    const f = await rightsFixture("rights-paid");
    await expect(f.batch("LocalFree01")).resolves.toMatchObject({
      items: [{ state: "queued" }],
    });
    await f.refuse(() =>
      f.batch("PaidSpeech1", { transcriptionExecutionPolicy: cloudPolicy }),
    );
    await f.refuse(() =>
      f.batch("PaidTransl1", { translationConsent: consent }, "ro"),
    );

    await confirmRightsBasis(f.catalog, f.owner, f.project.id);
    const paid = await f.batch("PaidSpeech1", {
      transcriptionExecutionPolicy: cloudPolicy,
    });
    const translated = await f.batch(
      "PaidTransl1",
      { translationConsent: consent },
      "ro",
    );
    const asking = await f.batch(
      "PaidAsking1",
      { transcriptionExecutionPolicy: cloudPolicy },
      null,
    );
    const hosted = await f.batch("HostedWork1", {
      executionLocation: "hosted",
    });
    await f.forgetConfirmation();

    // Paused paid work does not resume; pausing itself is always allowed.
    const paused = await f.catalog.controlTranscriptionBatch(
      f.researcher,
      f.project.id,
      translated.batch.id,
      { action: "pause_pending", expectedVersion: translated.batch.version },
    );
    await f.refuse(() =>
      f.catalog.controlTranscriptionBatch(
        f.researcher,
        f.project.id,
        translated.batch.id,
        { action: "resume", expectedVersion: paused.batch.version },
      ),
    );

    const fail = async (batch: typeof paid) => {
      await f.database.query("UPDATE jobs SET state = 'failed' WHERE id = $1", [
        batch.items[0]!.jobId,
      ]);
      await f.database.query(
        `UPDATE transcription_batch_items
         SET state = 'failed', error_code = 'fixture', error_message = 'Failed.',
             error_retryable = true WHERE batch_id = $1`,
        [batch.batch.id],
      );
    };
    await fail(paid);
    const retryItem = () =>
      f.catalog.retryTranscriptionBatchItem(
        f.researcher,
        f.project.id,
        paid.batch.id,
        paid.items[0]!.id,
        {
          expectedVersion: paid.items[0]!.version,
          idempotencyKey: "retry-paid-item",
        },
      );
    await f.refuse(retryItem);
    await f.refuse(() =>
      f.catalog.controlTranscriptionBatch(
        f.researcher,
        f.project.id,
        paid.batch.id,
        { action: "retry_failed", expectedVersion: paid.batch.version },
      ),
    );

    expect(asking.items[0]!.state).toBe("needs_language_confirmation");
    await f.refuse(() =>
      f.catalog.confirmProjectVideoLanguageDecision(
        f.researcher,
        f.project.id,
        asking.items[0]!.catalogVideoId!,
        {
          resolvedLanguage: "en",
          basis: "user_confirmation",
          expectedDecisionVersion: 0,
          idempotencyKey: "confirm-and-send",
          batchItemId: asking.items[0]!.id,
          expectedBatchItemVersion: asking.items[0]!.version,
        },
      ),
    );

    // Hosted work spends only after a Producer approves it.
    await f.refuse(() =>
      f.catalog.updateHostedTranscriptionApproval(
        f.owner,
        f.project.id,
        hosted.batch.id,
        {
          action: "approve",
          expectedVersion: 1,
          idempotencyKey: "approve-hosted",
        },
      ),
    );

    // A local batch restarts, and stopping paid work is never refused.
    const local = await f.batch("LocalFree02");
    await fail(local);
    await expect(
      f.catalog.controlTranscriptionBatch(
        f.researcher,
        f.project.id,
        local.batch.id,
        { action: "retry_failed", expectedVersion: local.batch.version },
      ),
    ).resolves.toMatchObject({ items: [{ state: "queued" }] });
    await f.catalog.controlTranscriptionBatch(
      f.researcher,
      f.project.id,
      translated.batch.id,
      { action: "cancel_all", expectedVersion: paused.batch.version },
    );
  });

  it("lets one of two Producers win, replays exactly, and refuses everyone else", async () => {
    const f = await rightsFixture("rights-command");
    const read = () =>
      f.catalog.getProjectRightsBasis(f.researcher, f.project.id);
    expect(await read()).toEqual({
      projectId: f.project.id,
      version: 0,
      state: "not_confirmed",
      exportsCovered: 0,
    });
    const unchanged = async (
      action: () => Promise<unknown>,
      expected: object,
    ) => {
      const before = await everyRow(f.database);
      await expect(action()).rejects.toMatchObject(expected);
      expect(await everyRow(f.database)).toEqual(before);
    };
    const set = (
      actor: AuthenticatedActor,
      basis: "fair_use" | "licensed_or_public_domain" | "permission_on_file",
      expectedVersion: number,
      idempotencyKey: string,
    ) =>
      f.catalog.updateProjectRightsBasis(actor, f.project.id, {
        basis,
        expectedVersion,
        idempotencyKey,
      });
    for (const actor of [f.researcher, f.outsider])
      await unchanged(() => set(actor, "fair_use", 0, "not-a-producer"), {
        statusCode: 403,
        code: "project_access_denied",
      });
    await unchanged(
      () => f.catalog.getProjectRightsBasis(f.outsider, f.project.id),
      { statusCode: 403 },
    );
    await f.database.query(
      "UPDATE project_members SET role = 'viewer' WHERE user_id = $1",
      [f.researcher.userId],
    );
    await unchanged(() => set(f.researcher, "fair_use", 0, "viewer"), {
      statusCode: 403,
    });

    expect(await set(f.owner, "fair_use", 0, "first")).toMatchObject({
      version: 1,
      state: "confirmed",
      basis: "fair_use",
      confirmedBy: { userId: f.owner.userId, handle: "person_0" },
    });
    const second = await set(
      f.administrator,
      "permission_on_file",
      1,
      "second",
    );
    expect(second).toMatchObject({
      version: 2,
      basis: "permission_on_file",
      confirmedBy: { userId: f.administrator.userId },
    });
    await unchanged(
      () => set(f.owner, "licensed_or_public_domain", 1, "stale"),
      { statusCode: 409, code: "conflict" },
    );
    // The first answer is replayed even though the basis changed since.
    const beforeReplay = await everyRow(f.database);
    expect(await set(f.owner, "fair_use", 0, "first")).toMatchObject({
      version: 1,
      basis: "fair_use",
    });
    expect(await everyRow(f.database)).toEqual(beforeReplay);
    await unchanged(() => set(f.owner, "permission_on_file", 0, "first"), {
      statusCode: 409,
      code: "idempotency_conflict",
    });
    // Choosing the current basis again adds no version.
    expect(await set(f.owner, "permission_on_file", 2, "same")).toEqual(second);
    expect(second).toEqual({ ...(await read()), previousExportsCovered: 0 });
    expect(
      (
        await f.database.query(
          "SELECT version, basis FROM project_rights_bases ORDER BY version",
        )
      ).rows,
    ).toEqual([
      { version: 1, basis: "fair_use" },
      { version: 2, basis: "permission_on_file" },
    ]);
  });
});

describe("#980 project release", () => {
  it("keeps marks separate from project versions and suppresses stale video metadata and receipts", async () => {
    let now = new Date("2026-12-01T12:00:00Z");
    const { catalog, database } = await authorityCatalog(() => now);
    const owner = authorityActor("release-owner");
    const producer = authorityActor("release-producer");
    const reader = authorityActor("release-reader");
    for (const [actor, name] of [
      [owner, "Owner"],
      [producer, "Producer"],
      [reader, "Reader"],
    ] as const)
      await catalog.registerUser(actor, name);
    const project = await catalog.createProject(owner, {
      name: "Release fixture",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      producer.userId,
      "administrator",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      reader.userId,
      "viewer",
    );
    const before = await catalog.getProjectSummary(owner, project.id);
    const video = {
      videoId: "M7lc1UVf-VE",
      title: "Synthetic release title",
      publishedAt: "2026-11-01T00:00:00.000Z",
      metadataFetchedAt: now.toISOString(),
    };
    const mark = {
      command: "mark",
      expectedRevision: 0,
      idempotencyKey: "mark",
      videoId: video.videoId,
    } as const;
    expect(before).toMatchObject({
      releaseRevision: 0,
      ownerDisplayName: "Owner",
    });
    await expect(
      catalog.changeProjectRelease(reader, project.id, mark, video),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      catalog.changeProjectRelease(producer, project.id, mark),
    ).rejects.toMatchObject({ statusCode: 409 });
    const receipt = await catalog.changeProjectRelease(
      producer,
      project.id,
      mark,
      video,
    );
    expect(
      await catalog.changeProjectRelease(producer, project.id, mark),
    ).toEqual(receipt);
    const released = await catalog.getProjectSummary(reader, project.id);
    expect(released).toMatchObject({
      version: before.version,
      updatedAt: before.updatedAt,
      releaseRevision: 1,
      release: {
        markId: receipt.markId,
        markedBy: producer.userId,
        markedAt: now.toISOString(),
        video,
      },
    });
    const rename = await catalog.renameProject(owner, project.id, {
      name: "Renamed",
      expectedVersion: before.version,
      idempotencyKey: "rename-after-release",
    });
    expect(rename).not.toHaveProperty("release");
    const records = await database.query(
      "SELECT result_json FROM project_governance_commands WHERE project_id=$1",
      [project.id],
    );
    expect(JSON.stringify(records.rows)).not.toContain(video.title);
    expect(JSON.stringify(records.rows)).not.toContain(video.videoId);
    expect(JSON.stringify(records.rows)).not.toContain(video.publishedAt);
    now = new Date("2026-12-31T11:59:59.999Z");
    expect((await catalog.listProjects(reader))[0]?.release?.video).toEqual(
      video,
    );
    now = new Date("2026-12-31T12:00:00Z");
    expect((await catalog.listProjects(reader))[0]?.release).not.toHaveProperty(
      "video",
    );
    expect(
      (await catalog.getProjectSummary(reader, project.id)).release?.markedAt,
    ).toBe(released.release?.markedAt);
    const undo = {
      command: "undo",
      expectedRevision: 1,
      idempotencyKey: "undo",
    } as const;
    await catalog.changeProjectRelease(producer, project.id, undo);
    expect(await catalog.getProjectSummary(reader, project.id)).toMatchObject({
      releaseRevision: 2,
    });
    const putBack = {
      command: "put-back",
      expectedRevision: 2,
      idempotencyKey: "put-back",
      undoKey: "undo",
    } as const;
    await expect(
      catalog.changeProjectRelease(owner, project.id, putBack),
    ).rejects.toMatchObject({ statusCode: 409 });
    await catalog.changeProjectRelease(producer, project.id, putBack);
    expect(
      (await catalog.getProjectSummary(reader, project.id)).release,
    ).toMatchObject({
      markedAt: released.release?.markedAt,
      markId: receipt.markId,
      revision: 3,
    });
    await expect(
      catalog.changeProjectRelease(producer, project.id, {
        ...undo,
        idempotencyKey: "stale",
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });
});

it("configured Administrator moderates and exports without changing membership or worker authority", async () => {
  const { database, catalog, store } = await authorityCatalog();
  const owner = authorityActor("elevated-export-owner");
  const admin = authorityActor("elevated-export-admin");
  const viewer = authorityActor("elevated-export-viewer");
  for (const [actor, name] of [
    [owner, "Owner"],
    [admin, "Administrator"],
    [viewer, "Viewer"],
  ] as const)
    await catalog.registerUser(actor, name);
  const hosted = new SharedProjectCatalog(
    database,
    store,
    undefined,
    undefined,
    undefined,
    undefined,
    { ownerSubject: admin.externalSubject },
  );
  for (const member of [false, true]) {
    const project = await catalog.createProject(owner, {
      name: member ? "Viewer visit" : "Nonmember visit",
    });
    if (member)
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        admin.userId,
        "viewer",
      );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      viewer.userId,
      "viewer",
    );
    await confirmRightsBasis(hosted, admin, project.id);
    const clips = await createBatchClips(hosted, admin, project.id, 2);
    const clip = clips[0]!;
    const comment = await catalog.createClipComment(
      owner,
      project.id,
      clip.id,
      { idempotencyKey: "owner-comment", body: "Synthetic comment" },
    );
    const command = { idempotencyKey: "moderate", expectedVersion: 1 };
    await expect(
      hosted.deleteOwnClipComment(
        admin,
        project.id,
        clip.id,
        comment.id,
        command,
      ),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await expect(
      hosted.moderateClipComment(
        viewer,
        project.id,
        clip.id,
        comment.id,
        command,
      ),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await expect(
      catalog.moderateClipComment(
        admin,
        project.id,
        clip.id,
        comment.id,
        command,
      ),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await expect(
      hosted.moderateClipComment(
        admin,
        project.id,
        clip.id,
        comment.id,
        command,
      ),
    ).resolves.toMatchObject({
      deletionKind: "moderation",
      deletedBy: { id: admin.userId },
    });
    await hosted.createClipComment(admin, project.id, clip.id, {
      idempotencyKey: "administrator-comment",
      body: "Synthetic administrative comment",
    });
    expect(
      (
        await database.query(
          "SELECT user_id FROM clip_follows WHERE project_id=$1 AND clip_id=$2 AND user_id=$3",
          [project.id, clip.id, admin.userId],
        )
      ).rows,
    ).toEqual(member ? [{ user_id: admin.userId }] : []);
    const source = await hosted.library.createSource(
      admin,
      project.id,
      CreateSourceRequestSchema.parse({
        kind: "web_page",
        bibliography: {
          url: {
            value: "https://example.org/administrator-fixture",
            state: "confirmed",
          },
        },
      }),
    );
    const sourceComment = await hosted.library.addSourceDiscussionComment(
      owner,
      project.id,
      source.id,
      { id: randomUUID(), body: "Synthetic discussion" },
    );
    expect(
      await hosted.library.sourceDiscussionCounts(admin, project.id, [
        source.id,
      ]),
    ).toEqual({
      [source.id]: { total: 1, unread: member ? 1 : 0 },
    });
    expect(
      await hosted.library.sourceDiscussion(admin, project.id, source.id, 0),
    ).toMatchObject({
      canReply: true,
      comments: [{ id: sourceComment.id, unread: member }],
    });
    if (member) {
      await expect(
        hosted.library.readSourceDiscussionComments(
          admin,
          project.id,
          source.id,
          [sourceComment.id],
        ),
      ).resolves.toEqual({
        [source.id]: { total: 1, unread: 0 },
      });
    } else {
      await expect(
        hosted.library.readSourceDiscussionComments(
          admin,
          project.id,
          source.id,
          [sourceComment.id],
        ),
      ).rejects.toMatchObject({ code: "project_access_denied" });
    }
    const batchCommand = await createBatchCommand(
      hosted,
      admin,
      project.id,
      clips,
    );
    await expect(
      hosted.createLoggedExportBatch(viewer, project.id, batchCommand),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    const batch = await hosted.createLoggedExportBatch(
      admin,
      project.id,
      batchCommand,
    );
    expect(batch.summary).toMatchObject({ total: 2, queued: 2 });
    await expect(
      hosted.retryLoggedExport(
        admin,
        project.id,
        batch.items[0]!.currentRequest.id,
        { idempotencyKey: "not-failed" },
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(
      (
        await database.query(
          "SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2",
          [project.id, admin.userId],
        )
      ).rows,
    ).toEqual(member ? [{ role: "viewer" }] : []);
    const transcription = await catalog.createTranscriptionBatch(owner, {
      projectId: project.id,
      name: "Hosted approval fixture",
      options: {
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy: "prefer-existing",
        executionLocation: "hosted",
        priority: "normal",
      },
      items: [
        {
          inputIndex: 0,
          input: "https://youtu.be/M7lc1UVf-VE",
          status: "ready",
          processingNeed: "transcription",
          youtubeVideoId: "M7lc1UVf-VE",
          canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
          title: "Synthetic",
          sourceLanguage: "en",
        },
      ],
    });
    const approve = {
      action: "approve" as const,
      expectedVersion: 1,
      idempotencyKey: "approve",
    };
    await expect(
      hosted.updateHostedTranscriptionApproval(
        viewer,
        project.id,
        transcription.batch.id,
        approve,
      ),
    ).rejects.toMatchObject({ code: "project_access_denied" });
    await expect(
      hosted.updateHostedTranscriptionApproval(
        admin,
        project.id,
        transcription.batch.id,
        approve,
      ),
    ).resolves.toMatchObject({
      approval: {
        state: "approved",
        decidedBy: { userId: admin.userId, displayName: "Administrator" },
      },
    });
    expect(
      (
        await hosted.getTranscriptionBatch(
          admin,
          project.id,
          transcription.batch.id,
        )
      ).batch.hostedApproval,
    ).toMatchObject({
      state: "approved",
      decidedBy: { userId: admin.userId, displayName: "Administrator" },
    });
  }
});

it("configured Administrator retries an exact terminal failed delivery without becoming a worker member", async () => {
  const f = await createAcceptedLoggedExportResultFixture();
  const admin = authorityActor("elevated-retry-admin");
  await f.catalog.registerUser(admin, "Administrator");
  const hosted = new SharedProjectCatalog(
    f.database,
    new MemoryTranscriptObjectStore(),
    undefined,
    undefined,
    undefined,
    undefined,
    { ownerSubject: admin.externalSubject },
  );
  const projectId = f.accepted.request.projectId!;
  await f.catalog.reconcileLoggedExportFailure(
    f.owner,
    reconcileFailureCommand(f),
  );
  const command = { idempotencyKey: "elevated-retry" };
  await expect(
    f.catalog.retryLoggedExport(
      admin,
      projectId,
      f.accepted.request.id,
      command,
    ),
  ).rejects.toMatchObject({ code: "project_access_denied" });
  const retried = await hosted.retryLoggedExport(
    admin,
    projectId,
    f.accepted.request.id,
    command,
  );
  expect(retried.request).toMatchObject({
    retryOfRequestId: f.accepted.request.id,
    retryOrdinal: 1,
    sourceRights: f.accepted.request.sourceRights,
  });
  expect(
    await hosted.retryLoggedExport(
      admin,
      projectId,
      f.accepted.request.id,
      command,
    ),
  ).toEqual(retried);
  expect(
    (
      await f.database.query(
        "SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2",
        [projectId, admin.userId],
      )
    ).rows,
  ).toEqual([]);
});
