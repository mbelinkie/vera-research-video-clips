import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import type {
  AuthenticatedActor,
  ProjectStateCommand,
  ProjectSummary,
} from "@research-video/contracts";
import {
  createPostgresCloudDatabase,
  runCloudMigrations,
  type CloudDatabase,
} from "@research-video/db-cloud";
import { currentExportWorkerAdvertisement } from "@research-video/export-settings";
import {
  LocalStagedUploadUrlIssuer,
  LocalTranscriptObjectStore,
} from "@research-video/storage";
import { createCloudApi } from "../../apps/cloud-api/src/app.ts";
import { inviteAndAcceptFixtureMember } from "../../tests/fixtures/project-membership.ts";
import { confirmRightsBasis } from "../../tests/fixtures/rights-basis.ts";
import {
  hasPostgres,
  startDisposablePostgres,
  type DisposablePostgres,
} from "./disposable-postgres.ts";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const refused = { statusCode: 409, code: "project_archived" };
/** The database's own refusal, before the API gives it the same words. */
const guarded = { code: "VP409" };

// #286, on a real server: only it has row locks, waits and deadlocks.
describe.skipIf(!hasPostgres)("a project's states on real PostgreSQL", () => {
  let postgres: DisposablePostgres, database: CloudDatabase, admin: Pool;
  let catalog: SharedProjectCatalog, root: string;
  let store: LocalTranscriptObjectStore, issuer: LocalStagedUploadUrlIssuer;
  let app: ReturnType<typeof createCloudApi>;
  let owner: AuthenticatedActor,
    producer: AuthenticatedActor,
    editor: AuthenticatedActor,
    viewer: AuthenticatedActor;

  const person = async (name: string) => {
    const actor = {
      userId: randomUUID(),
      externalSubject: `cognito:${name}-${randomUUID()}`,
    };
    await catalog.registerUser(actor, name);
    return actor;
  };
  const create = async (name: string, everyone = true) => {
    const project = await catalog.createProject(owner, { name });
    if (everyone)
      for (const [who, role] of [
        [producer, "administrator"],
        [editor, "editor"],
        [viewer, "viewer"],
      ] as const)
        await inviteAndAcceptFixtureMember(
          catalog,
          owner,
          project.id,
          who.userId,
          role,
        );
    return project.id;
  };
  const change = async (
    who: AuthenticatedActor,
    id: string,
    command: ProjectStateCommand,
    override: { expectedVersion?: number; idempotencyKey?: string } = {},
  ): Promise<ProjectSummary> => {
    const { rows } = await admin.query<{ version: number }>(
      "SELECT version FROM projects WHERE id=$1",
      [id],
    );
    return catalog.changeProjectState(who, id, command, {
      expectedVersion: rows[0]!.version,
      idempotencyKey: randomUUID(),
      ...override,
    });
  };
  const video = (id: string, title = "Fixture") => ({
    youtubeVideoId: id,
    canonicalUrl: `https://www.youtube.com/watch?v=${id}`,
    title,
  });
  const clip = async (project: string, notes = "", media = "M7lc1UVf-VE") => {
    const trackId = randomUUID(),
      text = "Synthetic selection";
    const evidence = {
      language: "en",
      text,
      trackId,
      trackVersion: 1,
      timingPrecision: "word" as const,
    };
    return catalog.createClipCandidate(owner, project, {
      idempotencyKey: randomUUID(),
      video: video(media),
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
        text,
        timingPrecision: "word",
      },
      languageEvidence: {
        schemaVersion: 2,
        native: { ...evidence, role: "native" },
        english: { ...evidence, role: "english" },
      },
      notes,
      tags: [],
    });
  };
  const exportBatch = async (project: string) => {
    await confirmRightsBasis(catalog, owner, project);
    const clips = [await clip(project), await clip(project)];
    const selection = { base: "application_default" as const, overrides: {} };
    const preview = await catalog.previewProjectExportSettings(owner, project, {
      sourceLanguageClass: "confirmed_english",
      selection,
    });
    const batch = await catalog.createLoggedExportBatch(owner, project, {
      idempotencyKey: randomUUID(),
      items: clips.map((c) => ({
        clipId: c.id,
        export: {
          idempotencyKey: randomUUID(),
          sourceLanguageClass: "confirmed_english" as const,
          settingsSelection: selection,
          expectedResolutionFingerprint:
            preview.snapshot.resolutionFingerprint!,
          sourceRights: {
            schemaVersion: 1 as const,
            source: "youtube" as const,
            youtubeVideoId: c.video.youtubeVideoId,
            confirmation: "authorized_to_process" as const,
            disclosureVersion: 1 as const,
          },
        },
      })),
    });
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
    const claim = async () =>
      (
        await catalog.claimLoggedExportDelivery(owner, {
          workerId: worker.workerId,
          workerEpoch: worker.epoch,
        })
      ).delivery;
    const accept = (d: NonNullable<Awaited<ReturnType<typeof claim>>>) =>
      catalog.acceptLoggedExportDelivery(owner, {
        workerId: worker.workerId,
        workerEpoch: worker.epoch,
        deliveryId: d.deliveryId,
        generation: d.generation,
        reservationToken: d.reservationToken,
      });
    const report = (d: Awaited<ReturnType<typeof accept>>) =>
      catalog.reconcileLoggedExportFailure(owner, {
        workerId: d.workerId,
        workerEpoch: d.workerEpoch,
        deliveryId: d.deliveryId,
        generation: d.generation,
        reservationToken: d.reservationToken,
        result: {
          schemaVersion: 1,
          requestId: d.request.id,
          jobId: d.request.jobId,
          projectId: project,
          clipId: d.request.clipId!,
          error: {
            code: "export_source_provider_unconfigured",
            message: "Synthetic failure",
          },
          attempt: 0,
          sourceCleanup: { lifecycle: "not_started" },
        },
      });
    return { batch, claim, accept, report };
  };
  const transcribe = async (project: string, media: string) =>
    (
      await catalog.createTranscriptionBatch(owner, {
        projectId: project,
        name: "Synthetic batch",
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
            input: `https://youtu.be/${media}`,
            status: "ready",
            processingNeed: "transcription",
            ...video(media),
            sourceLanguage: "en",
          },
        ],
      })
    ).items[0]!;
  const tablesOf = async () =>
    (
      await admin.query<{ name: string; column: string }>(
        `SELECT c.relname AS name,a.attname AS column FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid
         WHERE c.relnamespace='public'::regnamespace AND c.relkind='r' AND a.attname='project_id' ORDER BY 1`,
      )
    ).rows.map((r) => r.name);
  /** Every stored row of one project, by table. */
  const rowsOf = async (project: string) => {
    const contents: Record<string, string[]> = {};
    for (const name of await tablesOf())
      contents[name] = (
        await admin.query<{ row: string }>(
          `SELECT t::text AS row FROM ${name} t WHERE project_id=$1 ORDER BY 1`,
          [project],
        )
      ).rows.map((r) => r.row);
    return contents;
  };
  const waiting = async (text: string) => {
    await expect
      .poll(
        async () =>
          (
            await admin.query(
              "SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE $1",
              [`%${text}%`],
            )
          ).rows.length,
        { interval: 10, timeout: 5000 },
      )
      .toBeGreaterThan(0);
  };
  const connection = async (work: (db: PoolClient) => Promise<void>) => {
    const db = await admin.connect();
    try {
      await work(db);
    } finally {
      await db.query("ROLLBACK").catch(() => undefined);
      db.release();
    }
  };

  beforeAll(async () => {
    postgres = await startDisposablePostgres();
    const url = postgres.url("operator", "postgres");
    admin = new Pool({ connectionString: url, max: 6 });
    database = createPostgresCloudDatabase({ connectionString: url, max: 6 });
    await runCloudMigrations(database);
    root = await mkdtemp(join(tmpdir(), "vera286-objects-"));
    store = new LocalTranscriptObjectStore(root);
    issuer = new LocalStagedUploadUrlIssuer(
      "http://127.0.0.1:43111/",
      "project-state-test-secret-at-least-32-bytes",
    );
    catalog = new SharedProjectCatalog(database, store, undefined, issuer);
    owner = await person("Owner");
    producer = await person("Producer");
    editor = await person("Editor");
    viewer = await person("Viewer");
    const people = new Map(
      [owner, producer, editor, viewer].map((p) => [p.userId, p]),
    );
    app = createCloudApi({
      catalog,
      authenticate: (request) =>
        Promise.resolve(people.get(String(request.headers["x-person"]))!),
      localArtifacts: { store, issuer, objectRoot: root },
    });
  });
  afterAll(async () => {
    await app?.close();
    await database?.close();
    await admin?.end();
    postgres?.stop();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("guards every table that hangs off a project, or names why not", async () => {
    const exempt: Record<string, string> = {
      account_registration_requests:
        "a request for an account; its project is only a later invitation",
      account_registration_mail: "email about an account request",
      account_registration_password_links:
        "a new account's password link, not a project's",
      project_members: "access",
      project_invitations: "access",
      project_enrollment_invitations:
        "access; an invitation grants nothing unless the project is active",
      project_enrollment_email_provisions: "access, for one such invitation",
      project_enrollment_mail: "email about access",
      revoked_project_member_versions: "access",
      project_governance_audit_events: "the record of the change itself",
      project_governance_commands: "the receipt of the change itself",
      project_releases:
        "catalog release metadata can expire while archived; separate closed-project guard",
      library_member_seen: "what a person has seen",
      project_member_shell_state:
        "what a person has seen and their own last mode",
      source_discussion_reads: "what a person has seen",
      clip_comment_notices: "what a person has seen",
      project_video_activity_receipts: "what a person has seen",
      workflow_notification_events: "what a person has seen",
      cloud_provider_operations: "money already spent must be recorded",
      cloud_provider_operation_attempts: "money already spent",
      cloud_provider_usage: "money already spent",
      personal_export_preset_defaults: "a person's, not a project's",
      transcript_translation_artifacts: "written only with its guarded parent",
    };
    const { rows } = await admin.query<{ name: string; guarded: boolean }>(
      `WITH RECURSIVE fk AS (SELECT DISTINCT conrelid c,confrelid p FROM pg_constraint WHERE contype='f'),
       hanging(c) AS (SELECT c FROM fk WHERE p='projects'::regclass UNION SELECT fk.c FROM fk JOIN hanging h ON fk.p=h.c)
       SELECT c::regclass::text AS name,
         EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid=c AND t.tgname='a05_project_active') AS guarded
       FROM hanging ORDER BY 1`,
    );
    expect(rows.length).toBeGreaterThan(90);
    expect(rows.filter((r) => !r.guarded).map((r) => r.name)).toEqual(
      Object.keys(exempt).sort(),
    );
    expect(rows.map((r) => r.name)).toEqual(
      expect.arrayContaining(await tablesOf()),
    );
  });

  it("guards source and moment topic writes while archived or closed", async () => {
    const id = await create("Topic project", false);
    const source = randomUUID();
    const moment = randomUUID();
    const tag = randomUUID();
    const extraTag = randomUUID();
    await admin.query(
      "INSERT INTO library_sources(project_id,id,kind) VALUES($1,$2,'youtube')",
      [id, source],
    );
    await admin.query(
      "INSERT INTO youtube_source_moments(id,project_id,source_id,timecode_ms,note,created_by,created_at) VALUES($1,$2,$3,1000,'Moment',$4,now())",
      [moment, id, source, owner.userId],
    );
    for (const [tagId, name] of [
      [tag, "first"],
      [extraTag, "second"],
    ])
      await admin.query(
        "INSERT INTO clip_tags(id,project_id,name,normalized_name,created_at) VALUES($1,$2,$3,$3,now())",
        [tagId, id, name],
      );
    const tables = [
      ["library_source_topics", "source_id", source],
      ["youtube_source_moment_topics", "moment_id", moment],
    ] as const;
    for (const [table, column, parent] of tables)
      await admin.query(
        `INSERT INTO ${table}(project_id,${column},tag_id,used_at) VALUES($1,$2,$3,now())`,
        [id, parent, tag],
      );
    const before = await rowsOf(id);
    const refuseWrites = async () => {
      for (const [table, column, parent] of tables) {
        const commands = [
          [
            `INSERT INTO ${table}(project_id,${column},tag_id,used_at) VALUES($1,$2,$3,now())`,
            [id, parent, extraTag],
          ],
          [
            `UPDATE ${table} SET used_at=used_at + interval '1 second' WHERE project_id=$1 AND ${column}=$2 AND tag_id=$3`,
            [id, parent, tag],
          ],
          [
            `DELETE FROM ${table} WHERE project_id=$1 AND ${column}=$2 AND tag_id=$3`,
            [id, parent, tag],
          ],
        ] as const;
        for (const [sql, args] of commands)
          await expect(admin.query(sql, [...args]), sql).rejects.toMatchObject(
            guarded,
          );
        expect((await rowsOf(id))[table]).toEqual(before[table]);
      }
    };
    await change(owner, id, "archive");
    await refuseWrites();
    await change(owner, id, "restore");
    for (const [table, column, parent] of tables) {
      const inserted = await admin.query(
        `INSERT INTO ${table}(project_id,${column},tag_id,used_at) VALUES($1,$2,$3,now())`,
        [id, parent, extraTag],
      );
      expect(inserted.rowCount).toBe(1);
      const deleted = await admin.query(
        `DELETE FROM ${table} WHERE project_id=$1 AND ${column}=$2 AND tag_id=$3`,
        [id, parent, extraTag],
      );
      expect(deleted.rowCount).toBe(1);
    }
    await change(owner, id, "delete");
    await refuseWrites();
  });

  it("lets any Producer archive and restore, and nobody else", async () => {
    const id = await create("Archive me");
    for (const who of [editor, viewer, await person("Stranger")])
      await expect(change(who, id, "archive")).rejects.toMatchObject({
        statusCode: 403,
      });
    const list = async (who: AuthenticatedActor, state?: "archived") =>
      (await catalog.listProjects(who, false, state)).filter(
        (p) => p.id === id,
      );
    expect(await list(viewer)).toHaveLength(1);
    const key = { expectedVersion: 0, idempotencyKey: "archive-once" };
    key.expectedVersion = (await list(owner))[0]!.version;
    const archived = await change(producer, id, "archive", key);
    expect(archived).toMatchObject({
      state: "archived",
      version: key.expectedVersion + 1,
    });
    // Off the main list for everyone, on the other one, and still readable.
    for (const who of [owner, producer, editor, viewer]) {
      expect(await list(who)).toEqual([]);
      expect(await list(who, "archived")).toMatchObject([
        { state: "archived" },
      ]);
      expect((await catalog.getProject(who, id)).name).toBe("Archive me");
      await catalog.listClipCandidates(who, id);
    }
    const members = await admin.query<{ version: number }>(
      "SELECT version FROM project_members WHERE project_id=$1 ORDER BY user_id",
      [id],
    );
    // Someone else restores. The number that sessions and agents hold stays.
    await expect(change(editor, id, "restore")).rejects.toMatchObject({
      statusCode: 403,
    });
    const restored = await change(owner, id, "restore");
    expect(restored.state).toBeUndefined();
    expect(
      (
        await admin.query(
          "SELECT version FROM project_members WHERE project_id=$1 ORDER BY user_id",
          [id],
        )
      ).rows,
    ).toEqual(members.rows);
    // A lost reply gets its first answer, even now that it is out of date.
    expect(await change(producer, id, "archive", key)).toEqual(archived);
    expect(await list(owner)).toHaveLength(1);
    await expect(change(owner, id, "restore")).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(
      (await catalog.listGovernanceEvents(owner, id))
        .map((e) => e.eventType)
        .filter((e) => /archived|restored/u.test(e))
        .toSorted(),
    ).toEqual(["project_archived", "project_restored"]);
  });

  it("refuses a request sent by hand from anyone who may not make it, and says what a member's page may show", async () => {
    const id = await create("By hand");
    const state = async (
      who: AuthenticatedActor,
      command: string,
      body: object = {},
    ) => {
      const { rows } = await admin.query<{ version: number }>(
        "SELECT version FROM projects WHERE id=$1",
        [id],
      );
      return app.inject({
        method: "POST",
        url: `/api/projects/${id}/state/${command}`,
        headers: { "x-person": who.userId },
        payload: {
          expectedVersion: rows[0]!.version,
          idempotencyKey: randomUUID(),
          ...body,
        },
      });
    };
    const own = async (who: AuthenticatedActor) =>
      app.inject({
        method: "GET",
        url: `/api/projects/${id}/my-membership`,
        headers: { "x-person": who.userId },
      });
    const { version } = await catalog.getProject(owner, id);
    for (const [who, role] of [
      [owner, "owner"],
      [producer, "administrator"],
      [editor, "editor"],
      [viewer, "viewer"],
    ] as const)
      expect((await own(who)).json()).toMatchObject({
        membership: { projectId: id, userId: who.userId, role },
        project: { id, name: "By hand", version, state: "active" },
      });
    // Active: nobody below Producer archives, and nobody but the owner deletes.
    for (const who of [editor, viewer])
      for (const command of ["archive", "delete"])
        expect((await state(who, command)).statusCode, command).toBe(403);
    expect((await state(producer, "delete")).statusCode).toBe(403);
    expect((await own(owner)).json()).toMatchObject({
      project: { version, state: "active" },
    });
    // Archived: the same, for bringing it back too.
    expect((await state(producer, "archive")).statusCode).toBe(200);
    for (const who of [editor, viewer]) {
      for (const command of ["restore", "delete"])
        expect((await state(who, command)).statusCode, command).toBe(403);
      expect((await own(who)).json()).toMatchObject({
        project: { name: "By hand", version: version + 1, state: "archived" },
      });
    }
    expect((await state(producer, "delete")).statusCode).toBe(403);
    // An old page's version changes nothing.
    expect(
      (await state(owner, "delete", { expectedVersion: version })).statusCode,
    ).toBe(409);
    expect((await state(producer, "restore")).statusCode).toBe(200);
    expect((await state(owner, "delete")).statusCode).toBe(200);
    for (const who of [owner, producer, editor, viewer]) {
      const answer = await own(who);
      expect(answer.statusCode).toBe(403);
      expect(answer.body).not.toContain("By hand");
    }
  });

  it("refuses every kind of change while archived, through the API and under it", async () => {
    const id = await create("Read only");
    const kept = await clip(id, "Before");
    const call = async (
      method: "POST" | "PATCH" | "PUT" | "GET",
      path: string,
      payload?: object,
      who = owner,
    ) =>
      app.inject({
        method,
        url: `/api/projects/${id}${path}`,
        headers: { "x-person": who.userId },
        ...(payload && { payload }),
      });
    const { version } = await catalog.getProject(owner, id);
    const body = { expectedVersion: version, idempotencyKey: randomUUID() };
    expect((await call("POST", "/state/archive", body)).json()).toMatchObject({
      state: "archived",
    });
    const before = await rowsOf(id);
    // The database refuses this one: this route checks the role by itself.
    const captions = await call("GET", "/settings/source-captions");
    expect(captions.statusCode).toBe(200);
    const outsider = await admin.query<{ handle: string }>(
      "SELECT handle FROM users WHERE id=$1",
      [(await person("Uninvited")).userId],
    );
    // Read first: a pause inside the list would leave earlier refusals unheard.
    const editorVersion = (await catalog.getOwnMembership(editor, id)).version;
    const attempts = [
      catalog.renameProject(owner, id, {
        name: "Never",
        expectedVersion: version + 1,
        idempotencyKey: randomUUID(),
      }),
      clip(id),
      catalog.updateClipCandidate(owner, id, kept.id, {
        expectedVersion: kept.version,
        notes: "Never",
        tags: [],
      }),
      transcribe(id, "ArchivedVid"),
      catalog.createProjectInvitation(owner, id, {
        handle: outsider.rows[0]!.handle,
        role: "viewer",
        idempotencyKey: randomUUID(),
        expiresInDays: 7,
      }),
      catalog.changeMemberRole(
        owner,
        id,
        editor.userId,
        "viewer",
        editorVersion,
      ),
      catalog.updateProjectGovernance(owner, id, {
        action: {
          type: "set_visibility",
          visibility: "open_to_join",
          confirmOpenToJoin: true,
        },
        expectedVersion: version + 1,
        idempotencyKey: randomUUID(),
      }),
      catalog.requirePaidServiceAllowed(owner, id, "narration"),
    ];
    for (const [i, attempt] of (await Promise.allSettled(attempts)).entries()) {
      expect(attempt.status, String(i)).toBe("rejected");
      expect((attempt as PromiseRejectedResult).reason, String(i)).toSatisfy(
        (e: { code: string }) =>
          e.code === refused.code || e.code === guarded.code,
      );
    }
    const direct = await call("PATCH", "/settings/source-captions", {
      preferred: !(captions.json() as { preferred: boolean }).preferred,
      expectedVersion: (captions.json() as { version: number }).version,
      idempotencyKey: randomUUID(),
    });
    expect(direct.statusCode, direct.body).toBe(409);
    expect(direct.json()).toMatchObject({
      error: { code: "project_archived", retryable: false },
    });
    for (const sql of [
      "UPDATE clip_candidates SET notes='Never' WHERE project_id=$1",
      "DELETE FROM clip_candidates WHERE project_id=$1",
      "UPDATE clip_language_evidence SET clip_id=clip_id WHERE clip_id IN (SELECT id FROM clip_candidates WHERE project_id=$1)",
      "UPDATE projects SET local_processing_state='paused' WHERE id=$1",
      "INSERT INTO project_rights_bases (project_id, version, basis, confirmed_by, confirmed_at) SELECT id, 1, 'fair_use', created_by, now() FROM projects WHERE id=$1",
    ])
      await expect(admin.query(sql, [id]), sql).rejects.toMatchObject(guarded);
    // What a person has seen is theirs, not a change to the project.
    await catalog.library.markLibrarySeen(owner, id);
    await catalog.recordOwnObservedShellMode(owner, id, {
      mode: "research",
      revision: "4",
      admissionEpoch: (await catalog.getOwnMembership(owner, id))
        .admissionEpoch,
    });
    expect(await catalog.getOwnProjectShellState(owner, id)).toMatchObject({
      lastMode: "research",
      researchSeenRevision: "4",
    });
    const after = await rowsOf(id);
    delete before.library_member_seen;
    delete after.library_member_seen;
    delete before.project_member_shell_state;
    delete after.project_member_shell_state;
    expect(after).toEqual(before);
    await change(producer, id, "restore");
    await clip(id, "After");
  });

  it("still lets people out of an archived project, and ownership on", async () => {
    const id = await create("People");
    const waitingFor = await person("Waiting");
    const invited = async (who: AuthenticatedActor) => {
      const { rows } = await admin.query<{ handle: string }>(
        "SELECT handle FROM users WHERE id=$1",
        [who.userId],
      );
      return catalog.createProjectInvitation(owner, id, {
        handle: rows[0]!.handle,
        role: "viewer",
        idempotencyKey: randomUUID(),
        expiresInDays: 7,
      });
    };
    const invitation = await invited(waitingFor);
    const withdrawn = await invited(await person("Withdrawn"));
    await change(owner, id, "archive");
    const decide = (decision: "accept" | "reject") =>
      catalog.decideProjectInvitation(waitingFor, invitation.id, {
        decision,
        expectedVersion: invitation.version,
        idempotencyKey: randomUUID(),
      });
    await expect(decide("accept")).rejects.toMatchObject(refused);
    await decide("reject");
    await catalog.revokeProjectInvitation(owner, id, withdrawn.id, {
      expectedVersion: withdrawn.version,
      idempotencyKey: randomUUID(),
    });
    const version = async (who: AuthenticatedActor) =>
      (await catalog.getOwnMembership(who, id)).version;
    await catalog.removeMember(owner, id, editor.userId, await version(editor));
    await expect(catalog.getProject(editor, id)).rejects.toMatchObject({
      statusCode: 403,
    });
    await catalog.transferOwnership(
      owner,
      id,
      producer.userId,
      await version(owner),
      await version(producer),
    );
    // The new owner, and only they, may delete it straight from the archive.
    await expect(change(owner, id, "delete")).rejects.toMatchObject({
      statusCode: 403,
    });
    expect((await change(producer, id, "delete")).state).toBe("closed");
  });

  it("offers an archived open project to nobody", async () => {
    const id = await create("Open door");
    const guest = await person("Guest");
    await catalog.updateProjectGovernance(owner, id, {
      action: {
        type: "set_visibility",
        visibility: "open_to_join",
        confirmOpenToJoin: true,
      },
      expectedVersion: (await catalog.getProject(owner, id)).version,
      idempotencyKey: randomUUID(),
    });
    const offered = async () =>
      (await catalog.discoverOpenProjects(guest)).some((p) => p.id === id);
    const join_ = () =>
      catalog.joinOpenProject(guest, id, { idempotencyKey: randomUUID() });
    expect(await offered()).toBe(true);
    await change(owner, id, "archive");
    expect(await offered()).toBe(false);
    await expect(join_()).rejects.toMatchObject({ statusCode: 404 });
    await change(owner, id, "delete");
    expect(await offered()).toBe(false);
    await expect(join_()).rejects.toMatchObject({ statusCode: 404 });
  });

  it("keeps one project's archive away from every other project", async () => {
    const archived = await create("Archived neighbour", false);
    const active = await create("Active neighbour", false);
    // Both use the same video. Its title changes for the active one.
    await clip(archived, "", "SharedVid01");
    await clip(active, "", "SharedVid01");
    // A cancelled, running job whose lease lapses would be swept by the next claim.
    const doomed = await transcribe(archived, "SweptVideo1");
    const claimed = await catalog.claimTranscriptionJob(owner, "local", 120);
    expect(claimed?.job.id).toBe(doomed.jobId);
    const batch = await admin.query<{ id: string; version: number }>(
      "SELECT batch_id AS id,version FROM transcription_batch_items WHERE id=$1",
      [doomed.id],
    );
    await catalog.cancelTranscriptionBatchItem(
      owner,
      archived,
      batch.rows[0]!.id,
      doomed.id,
      {
        expectedVersion: batch.rows[0]!.version,
        idempotencyKey: randomUUID(),
      },
    );
    await admin.query(
      "UPDATE worker_leases SET expires_at=now()-interval '1 minute' WHERE job_id=$1",
      [doomed.jobId],
    );
    const parked = await transcribe(archived, "ParkedVide1");
    await change(owner, archived, "archive");

    await admin.query(
      "UPDATE videos SET title='New title' WHERE youtube_video_id='SharedVid01'",
    );
    await clip(active, "Added beside an archived neighbour", "SharedVid01");
    const wanted = await transcribe(active, "WantedVide1");
    expect(
      (await catalog.listUndispatchedTranscriptionJobs()).map((j) => j.jobId),
    ).toEqual([wanted.jobId]);
    expect(await catalog.markTranscriptionJobDispatched(parked.jobId!)).toBe(
      false,
    );
    expect(
      await catalog.markTranscriptionJobQueueDelivered(parked.jobId!, "local"),
    ).toBe(false);
    // The older, archived job is passed over, and so is the sweep.
    expect(
      (await catalog.claimTranscriptionJob(owner, "local", 120))?.job.id,
    ).toBe(wanted.jobId);
    expect(
      await catalog.claimTranscriptionJob(owner, "local", 120),
    ).toBeUndefined();
    expect(await catalog.claimWordTimingJob(owner, 120)).toBeUndefined();
    // Restored, the waiting job is handed out as if nothing had happened.
    await change(owner, archived, "restore");
    expect(
      (await catalog.claimTranscriptionJob(owner, "local", 120))?.job.id,
    ).toBe(parked.jobId);
  });

  it("refuses a lease and an upload link while archived, and a download only once deleted", async () => {
    const id = await create("Handed out", false);
    const sibling = await create("Shares the file", false);
    const item = await transcribe(id, "LeasedVide1");
    const claimed = (await catalog.claimTranscriptionJob(owner, "local", 120))!;
    expect(claimed.job.id).toBe(item.jobId);
    const { attempt } = claimed.lease;
    const beat = () =>
      catalog.heartbeatTranscriptionJob(
        owner,
        item.jobId!,
        attempt,
        120,
        "transcribing",
      );
    const fail = () =>
      catalog.failTranscriptionJob(owner, item.jobId!, {
        attempt,
        code: "synthetic",
        message: "Synthetic",
        retryable: false,
      });
    await beat();
    const grant = await catalog.createClaimedTranscriptUpload(
      owner,
      item.jobId!,
      attempt,
      {
        lineageId: randomUUID(),
        version: 1,
        artifactTypes: ["english-normalized"],
      },
    );
    const target = grant.targets[0]!;
    const upload = new URL(target.uploadUrl!).pathname;
    const put = async (url = upload) =>
      app.inject({
        method: "PUT",
        url,
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from("bytes"),
      });
    const first = await put();
    expect(first.statusCode).toBe(200);
    const link = async (projectId: string) =>
      new URL(
        await issuer.issueGetUrl({
          objectKey: target.objectKey,
          objectVersionId: String(first.headers["x-amz-version-id"]),
          projectId,
          expiresInSeconds: 900,
        }),
      ).pathname;
    const [own, shared] = [await link(id), await link(sibling)];
    const get = async (url: string) =>
      (await app.inject({ method: "GET", url })).statusCode;
    expect(await get(own)).toBe(200);

    await change(owner, id, "archive");
    await expect(beat()).rejects.toMatchObject(refused);
    await expect(fail()).rejects.toMatchObject(refused);
    expect((await put()).statusCode).toBe(409);
    expect(await get(own)).toBe(200);
    await change(owner, id, "restore");
    await beat();
    expect((await put()).statusCode).toBe(200);

    const before = await rowsOf(id);
    await change(owner, id, "delete");
    await expect(beat()).rejects.toMatchObject(refused);
    await expect(fail()).rejects.toMatchObject(refused);
    await expect(
      catalog.createClaimedTranscriptUpload(owner, item.jobId!, attempt, {
        lineageId: randomUUID(),
        version: 1,
        artifactTypes: ["english-normalized"],
      }),
    ).rejects.toMatchObject({ statusCode: expect.any(Number) });
    expect((await put()).statusCode).toBe(403);
    expect(await get(own)).toBe(403);
    // The stored file is untouched, and the project that shares it still reads it.
    expect(await get(shared)).toBe(200);
    // Not even the lease row was rewritten.
    const after = await rowsOf(id);
    expect(after.jobs).toEqual(before.jobs);
    expect(
      (
        await admin.query("SELECT 1 FROM worker_leases WHERE job_id=$1", [
          item.jobId,
        ])
      ).rows,
    ).toHaveLength(1);
    expect(
      await catalog.claimTranscriptionJob(owner, "local", 120),
    ).toBeUndefined();
  });

  it("finishes an export a computer had accepted, hands out no other, and starts none", async () => {
    const id = await create("Exports", false);
    const { claim, accept, report } = await exportBatch(id);
    const accepted = await accept((await claim())!);
    const reserved = (await claim())!;
    await change(owner, id, "archive");
    expect(await claim()).toBeUndefined();
    await expect(accept(reserved)).rejects.toMatchObject(guarded);
    await report(accepted);
    expect(
      (await catalog.getClipCandidate(owner, id, accepted.request.clipId!))
        .exportStatus,
    ).toBe("failed");
    await change(owner, id, "restore");
    await accept(reserved);
  });

  it("deletes a project with an export batch by closing it, erasing nothing", async () => {
    const id = await create("Delete me");
    const other = await create("Unrelated", false);
    await clip(other, "Still here", "SharedVid02");
    await clip(id, "", "SharedVid02");
    const { claim, accept, report } = await exportBatch(id);
    const accepted = await accept((await claim())!);
    const people = [owner, producer, editor, viewer];
    const pending = await person("Pending");
    const { rows: handle } = await admin.query<{ handle: string }>(
      "SELECT handle FROM users WHERE id=$1",
      [pending.userId],
    );
    const invitation = await catalog.createProjectInvitation(owner, id, {
      handle: handle[0]!.handle,
      role: "editor",
      idempotencyKey: randomUUID(),
      expiresInDays: 7,
    });
    // A row delete is impossible, which is why this is a closure.
    await expect(
      admin.query("DELETE FROM projects WHERE id=$1", [id]),
    ).rejects.toMatchObject({ code: expect.stringMatching(/^(23|P0)/u) });
    for (const who of [producer, editor, viewer])
      await expect(change(who, id, "delete")).rejects.toMatchObject({
        statusCode: 403,
      });

    const before = await rowsOf(id);
    const request = {
      expectedVersion: (await catalog.getProject(owner, id)).version,
      idempotencyKey: "delete-once",
    };
    const deleted = await change(owner, id, "delete", request);
    expect(deleted).toMatchObject({ state: "closed", memberCount: 4 });
    // The reply was lost: only the same person with the same key is told again.
    expect(await change(owner, id, "delete", request)).toEqual(deleted);
    await expect(
      change(owner, id, "delete", { ...request, idempotencyKey: "other" }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(change(producer, id, "delete", request)).rejects.toMatchObject(
      { statusCode: 403 },
    );

    const after = await rowsOf(id);
    const access = [
      "project_members",
      "project_invitations",
      "revoked_project_member_versions",
      "project_governance_audit_events",
      "project_governance_commands",
    ];
    expect(before.logged_export_batches).toHaveLength(1);
    for (const table of Object.keys(before))
      if (!access.includes(table))
        expect(after[table], table).toEqual(before[table]);
    expect(after.project_members).toEqual([]);
    expect(after.revoked_project_member_versions).toHaveLength(4);
    for (const table of access.slice(1))
      expect(after[table]!.length, table).toBeGreaterThanOrEqual(
        before[table]!.length,
      );

    for (const who of people) {
      await expect(catalog.getProject(who, id)).rejects.toMatchObject({
        statusCode: 403,
      });
      for (const state of ["active", "archived"] as const)
        expect(
          (await catalog.listProjects(who, false, state)).map((p) => p.id),
        ).not.toContain(id);
    }
    for (const command of ["archive", "restore"] as const)
      await expect(change(owner, id, command)).rejects.toMatchObject({
        statusCode: 403,
      });
    await expect(report(accepted)).rejects.toThrow();
    expect(await claim()).toBeUndefined();
    await expect(
      catalog.decideProjectInvitation(pending, invitation.id, {
        decision: "accept",
        expectedVersion: invitation.version,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    // Nor can anything be put back underneath the product.
    for (const [sql, values] of [
      ["UPDATE projects SET state='active' WHERE id=$1", [id]],
      ["UPDATE projects SET name='Back' WHERE id=$1", [id]],
      [
        "INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'owner')",
        [id, owner.userId],
      ],
      ["UPDATE clip_candidates SET notes='x' WHERE project_id=$1", [id]],
    ] as const)
      await expect(admin.query(sql, [...values]), sql).rejects.toMatchObject(
        guarded,
      );
    // The other project that uses the same video is untouched and still works.
    await clip(other, "And more", "SharedVid02");
    expect(await catalog.listClipCandidates(owner, other)).toHaveLength(2);
  });

  it("refuses to commit a closed project that still has someone in it", async () => {
    const id = await create("Half closed", false);
    await connection(async (db) => {
      await db.query("BEGIN");
      await db.query("UPDATE projects SET state='closed' WHERE id=$1", [id]);
      await expect(db.query("COMMIT")).rejects.toThrow("still has members");
    });
    expect((await catalog.getProject(owner, id)).id).toBe(id);
  });

  it("lets one of two Producers win when they archive and restore at once", async () => {
    const id = await create("Two Producers");
    for (let round = 0; round < 6; round += 1) {
      const { rows } = await admin.query<{ state: string; version: number }>(
        "SELECT state,version FROM projects WHERE id=$1",
        [id],
      );
      const { state, version } = rows[0]!;
      const commands =
        round % 3 === 2
          ? (["archive", "restore"] as const)
          : ([
              state === "active" ? "archive" : "restore",
              state === "active" ? "archive" : "restore",
            ] as const);
      const results = await Promise.allSettled(
        [owner, producer].map((who, i) =>
          change(who, id, commands[i]!, { expectedVersion: version }),
        ),
      );
      expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      expect(results.find((x) => x.status === "rejected")).toMatchObject({
        reason: { statusCode: 409 },
      });
      expect(
        (
          await admin.query<{ version: number }>(
            "SELECT version FROM projects WHERE id=$1",
            [id],
          )
        ).rows[0]!.version,
      ).toBe(version + 1);
    }
  });

  it.each(["archive", "delete"] as const)(
    "fails a write whose next statement comes after the %s, whole",
    async (command) => {
      const id = await create("Mid-write " + randomUUID(), false);
      const mine = await clip(id, "Before");
      await connection(async (db) => {
        await db.query("BEGIN");
        await db.query("UPDATE clip_candidates SET notes='First' WHERE id=$1", [
          mine.id,
        ]);
        await change(owner, id, command);
        await expect(
          db.query("UPDATE clip_candidates SET notes='Second' WHERE id=$1", [
            mine.id,
          ]),
        ).rejects.toMatchObject(guarded);
        await db.query("ROLLBACK");
      });
      expect(
        (
          await admin.query("SELECT notes FROM clip_candidates WHERE id=$1", [
            mine.id,
          ])
        ).rows,
      ).toEqual([{ notes: "Before" }]);
    },
  );

  it.each(["archive", "delete"] as const)(
    "waits for an edit that holds its member, then the %s wins the next one",
    async (command) => {
      const id = await create("Held member " + randomUUID(), false);
      const mine = await clip(id, "Before");
      let done: Promise<ProjectSummary> | undefined;
      await connection(async (db) => {
        await db.query("BEGIN");
        await db.query(
          "SELECT 1 FROM project_members WHERE project_id=$1 AND user_id=$2 FOR SHARE",
          [id, owner.userId],
        );
        done = change(owner, id, command);
        await waiting("FROM project_members");
        // Longer than one wait, so the command has given way at least once. The
        // edit's own foreign key needs the project row the command had locked.
        await new Promise((resolve) => setTimeout(resolve, 700));
        await db.query("UPDATE clip_candidates SET notes='Kept' WHERE id=$1", [
          mine.id,
        ]);
        await db.query(
          "INSERT INTO sync_events(project_id,event_type,entity_id,server_version,payload) VALUES($1,'synthetic',$2,1,'{}')",
          [id, mine.id],
        );
        await db.query("COMMIT");
      });
      expect((await done!).state).toBe(
        command === "archive" ? "archived" : "closed",
      );
      expect(
        (
          await admin.query("SELECT notes FROM clip_candidates WHERE id=$1", [
            mine.id,
          ])
        ).rows,
      ).toEqual([{ notes: "Kept" }]);
      await expect(clip(id)).rejects.toMatchObject({
        statusCode: command === "archive" ? 409 : 403,
      });
    },
  );

  it("gives up without a change when the project stays busy", async () => {
    const id = await create("Busy", false);
    const before = await catalog.getProject(owner, id);
    await connection(async (db) => {
      await db.query("BEGIN");
      await db.query(
        "SELECT 1 FROM project_members WHERE project_id=$1 FOR SHARE",
        [id],
      );
      await expect(change(owner, id, "delete")).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringContaining("Nothing changed"),
      });
    });
    expect(await catalog.getProject(owner, id)).toEqual(before);
  });

  // The page asks again after an unclear answer. Until the first request has ended,
  // nobody can say that nothing happened (#286).
  it("does not call a repeated request a conflict while the first is still running", async () => {
    const id = await create("Asked twice");
    const key = { idempotencyKey: randomUUID(), expectedVersion: 0 };
    key.expectedVersion = (
      await admin.query<{ version: number }>(
        "SELECT version FROM projects WHERE id=$1",
        [id],
      )
    ).rows[0]!.version;
    // The first request holds the project, as while it waits for its permit.
    const first = await admin.connect();
    try {
      await first.query("BEGIN");
      await first.query("SELECT 1 FROM projects WHERE id=$1 FOR UPDATE", [id]);
      await expect(change(owner, id, "delete", key)).rejects.toMatchObject({
        statusCode: 409,
        code: "project_busy",
      });
    } finally {
      await first.query("ROLLBACK");
      first.release();
    }
    const done = await change(owner, id, "delete", key);
    expect(done.state).toBe("closed");
    expect(await change(owner, id, "delete", key)).toEqual(done);
  });

  it("closes once against a join, a removal and a rename at the same moment", async () => {
    const id = await create("Crowded");
    const guest = await person("Late guest");
    const { rows } = await admin.query<{ handle: string }>(
      "SELECT handle FROM users WHERE id=$1",
      [guest.userId],
    );
    const invitation = await catalog.createProjectInvitation(owner, id, {
      handle: rows[0]!.handle,
      role: "viewer",
      idempotencyKey: randomUUID(),
      expiresInDays: 7,
    });
    const leaving = (await catalog.getOwnMembership(viewer, id)).version;
    let deleted: ProjectSummary | undefined;
    const others = Promise.allSettled([
      catalog.decideProjectInvitation(guest, invitation.id, {
        decision: "accept",
        expectedVersion: invitation.version,
        idempotencyKey: randomUUID(),
      }),
      catalog.removeMember(owner, id, viewer.userId, leaving),
      catalog.renameProject(producer, id, {
        name: "Renamed",
        expectedVersion: (await catalog.getProject(owner, id)).version,
        idempotencyKey: randomUUID(),
      }),
    ]);
    // A stale version is an honest answer here; ask again as a person would.
    for (let i = 0; !deleted && i < 10; i += 1)
      deleted = await change(owner, id, "delete").catch((e: unknown) => {
        expect(e).toMatchObject({ statusCode: 409 });
        return undefined;
      });
    await others;
    expect(deleted?.state).toBe("closed");
    expect(
      (
        await admin.query(
          `SELECT state,(SELECT count(*)::int FROM project_members WHERE project_id=p.id) AS members,
             (SELECT count(*)::int FROM project_invitations WHERE project_id=p.id AND state='pending') AS pending
           FROM projects p WHERE id=$1`,
          [id],
        )
      ).rows,
    ).toEqual([{ state: "closed", members: 0, pending: 0 }]);
    await expect(catalog.getProject(guest, id)).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it("records every member's removal in one permit, the owner included", async () => {
    const id = await create("Journaled");
    const begun: unknown[] = [];
    const journaled = new SharedProjectCatalog(
      database,
      store,
      undefined,
      issuer,
      undefined,
      {
        begin: (actions) => {
          begun.push(actions);
          return Promise.resolve(randomUUID());
        },
        complete: () => Promise.resolve(),
        writerFailed: () => Promise.resolve(),
      },
    );
    const { rows } = await admin.query<{
      user: string;
      generation: number;
      priorRole: string;
    }>(
      `SELECT user_id::text AS "user",version AS generation,role AS "priorRole" FROM project_members WHERE project_id=$1 ORDER BY 1`,
      [id],
    );
    const { version } = await catalog.getProject(owner, id);
    // Archiving takes nobody's access away, so it asks the journal for nothing.
    await journaled.changeProjectState(owner, id, "archive", {
      expectedVersion: version,
      idempotencyKey: randomUUID(),
    });
    expect(begun).toEqual([]);
    await journaled.changeProjectState(owner, id, "delete", {
      expectedVersion: version + 1,
      idempotencyKey: randomUUID(),
    });
    expect(begun).toEqual([
      rows.map((m) => ({ kind: "member-remove", project: id, ...m })),
    ]);
  });

  it("306 gives a name to one of several simultaneous creates or renames by its creator", async () => {
    const [ann, ben] = [await person("ann"), await person("ben")];
    const other = await catalog.createProject(ann, { name: "Other" });
    await inviteAndAcceptFixtureMember(
      catalog,
      ann,
      other.id,
      ben.userId,
      "administrator",
    );
    for (let round = 0; round < 5; round++) {
      const name = `Race ${round}`;
      const { version } = await catalog.getProjectSummary(ann, other.id);
      const results = await Promise.allSettled([
        ...[name, name.toUpperCase(), ` ${name} `].map((spelling) =>
          catalog.createProject(ann, { name: spelling }),
        ),
        // Another Producer renames a project that Ann created.
        catalog.renameProject(ben, other.id, {
          name,
          expectedVersion: version,
          idempotencyKey: randomUUID(),
        }),
      ]);
      const lost = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason as unknown] : [],
      );
      expect(lost).toHaveLength(3);
      for (const reason of lost)
        expect(reason).toMatchObject({
          statusCode: 409,
          code: "project_name_taken",
        });
      const { rows } = await admin.query<{ projects: number; owners: number }>(
        `SELECT count(DISTINCT p.id)::int AS projects, count(m.user_id)::int AS owners
         FROM projects p LEFT JOIN project_members m ON m.project_id=p.id AND m.role='owner'
         WHERE p.created_by=$1 AND lower(p.name)=lower($2)`,
        [ann.userId, name],
      );
      expect(rows[0]).toEqual({ projects: 1, owners: 1 });
    }
    // Someone else's names never get in the way.
    await expect(
      catalog.createProject(ben, { name: "Race 0" }),
    ).resolves.toMatchObject({ name: "Race 0" });
  });
});
