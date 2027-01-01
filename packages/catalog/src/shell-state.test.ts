import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { runCloudMigrations } from "@research-video/db-cloud";
import { expect, test } from "vitest";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { SharedProjectCatalog } from "./index.ts";

test("306 names reserve only the creator namespace, including archived projects and delegated renames", async () => {
  const database = await createMigratedCloudTestDatabase();
  try {
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const person = async (name: string) => {
      const actor = {
        userId: randomUUID(),
        externalSubject: "fixture:" + randomUUID(),
      };
      await catalog.registerUser(actor, name);
      return actor;
    };
    const a = await person("A");
    const b = await person("B");
    const harbor = await catalog.createProject(a, { name: "Harbor" });
    await expect(
      catalog.createProject(a, { name: " harbor " }),
    ).rejects.toMatchObject({ code: "project_name_taken" });
    const other = await catalog.createProject(b, { name: "Harbor" });
    await inviteAndAcceptFixtureMember(
      catalog,
      b,
      other.id,
      a.userId,
      "viewer",
    );
    const invited = await catalog.createProject(b, { name: "Only invited" });
    await inviteAndAcceptFixtureMember(
      catalog,
      b,
      invited.id,
      a.userId,
      "viewer",
    );
    expect(await catalog.listOwnProjectNames(a)).toEqual(["Harbor"]);
    await expect(
      catalog.createProject(a, { name: "Only invited", kind: "personal" }),
    ).resolves.toMatchObject({ name: "Only invited" });
    const another = await catalog.createProject(a, { name: "Another" });
    await inviteAndAcceptFixtureMember(
      catalog,
      a,
      another.id,
      b.userId,
      "administrator",
    );
    const current = await catalog.getProjectSummary(a, another.id);
    await expect(
      catalog.renameProject(b, another.id, {
        name: "HARBOR",
        expectedVersion: current.version,
        idempotencyKey: "306-collision",
      }),
    ).rejects.toMatchObject({ code: "project_name_taken" });
    expect(await catalog.getProjectSummary(a, another.id)).toMatchObject({
      name: "Another",
      version: current.version,
    });
    await catalog.changeProjectState(a, harbor.id, "archive", {
      expectedVersion: harbor.version,
      idempotencyKey: "archive",
    });
    await expect(
      catalog.createProject(a, { name: "HARBOR" }),
    ).rejects.toMatchObject({ code: "project_name_taken" });
    await catalog.changeProjectState(a, harbor.id, "delete", {
      expectedVersion: (await catalog.getProjectSummary(a, harbor.id)).version,
      idempotencyKey: "delete",
    });
    await expect(
      catalog.getOwnProjectShellState(a, harbor.id),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      catalog.createProject(a, { name: "Harbor" }),
    ).resolves.toMatchObject({ name: "Harbor" });
  } finally {
    await database.close();
  }
});

test("306 personal state is independent, monotone and reset on new admission", async () => {
  const database = await createMigratedCloudTestDatabase();
  try {
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const a = {
      userId: randomUUID(),
      externalSubject: "fixture:" + randomUUID(),
    };
    const b = {
      userId: randomUUID(),
      externalSubject: "fixture:" + randomUUID(),
    };
    await catalog.registerUser(a, "Alice");
    await catalog.registerUser(b, "Bob");
    const p = await catalog.createProject(a, { name: "P" });
    const q = await catalog.createProject(a, { name: "Q" });
    await inviteAndAcceptFixtureMember(catalog, a, p.id, b.userId, "viewer");
    const initial = {
      lastMode: null,
      researchSeenRevision: null,
      authoringSeenRevision: null,
    };
    expect(await catalog.getOwnProjectShellState(a, p.id)).toEqual(initial);
    const aEpoch = (await catalog.getOwnMembership(a, p.id)).admissionEpoch;
    const bEpoch = (await catalog.getOwnMembership(b, p.id)).admissionEpoch;
    const observe = (
      actor: typeof a,
      mode: "research" | "authoring",
      revision: string | null,
      admissionEpoch: number,
    ) =>
      catalog.recordOwnObservedShellMode(actor, p.id, {
        mode,
        revision,
        admissionEpoch,
      });
    const summaryBefore = await catalog.getProjectSummary(a, p.id);
    await observe(a, "research", "9007199254740993", aEpoch);
    await observe(a, "research", "5", aEpoch);
    await observe(a, "research", null, aEpoch);
    await observe(b, "authoring", "12", bEpoch);
    expect(await catalog.getOwnProjectShellState(a, p.id)).toEqual({
      lastMode: "research",
      researchSeenRevision: "9007199254740993",
      authoringSeenRevision: null,
    });
    expect(await catalog.getOwnProjectShellState(b, p.id)).toEqual({
      lastMode: "authoring",
      researchSeenRevision: null,
      authoringSeenRevision: "12",
    });
    expect(await catalog.getOwnProjectShellState(a, q.id)).toEqual(initial);
    expect(await catalog.getProjectSummary(a, p.id)).toEqual(summaryBefore);
    await expect(
      catalog.getOwnProjectShellState(b, q.id),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      catalog.recordOwnObservedShellMode(b, q.id, {
        mode: "research",
        revision: "9",
        admissionEpoch: bEpoch,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      catalog.getOwnProjectShellState(
        { ...a, externalSubject: b.externalSubject },
        p.id,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    await catalog.changeProjectState(a, p.id, "archive", {
      expectedVersion: summaryBefore.version,
      idempotencyKey: "archive",
    });
    await observe(a, "authoring", "20", aEpoch);
    expect(await catalog.getOwnProjectShellState(a, p.id)).toEqual({
      lastMode: "authoring",
      researchSeenRevision: "9007199254740993",
      authoringSeenRevision: "20",
    });
    const archived = await catalog.getProjectSummary(a, p.id);
    await catalog.changeProjectState(a, p.id, "restore", {
      expectedVersion: archived.version,
      idempotencyKey: "restore",
    });
    await catalog.removeMember(
      a,
      p.id,
      b.userId,
      (await catalog.getOwnMembership(b, p.id)).version,
    );
    await expect(
      catalog.getOwnProjectShellState(b, p.id),
    ).rejects.toMatchObject({ statusCode: 403 });
    await inviteAndAcceptFixtureMember(catalog, a, p.id, b.userId, "viewer");
    expect(await catalog.getOwnProjectShellState(b, p.id)).toEqual(initial);
    await expect(observe(b, "research", "100", bEpoch)).rejects.toMatchObject({
      statusCode: 403,
    });
    await observe(
      b,
      "research",
      "2",
      (await catalog.getOwnMembership(b, p.id)).admissionEpoch,
    );
    expect(await catalog.getOwnProjectShellState(b, p.id)).toEqual({
      lastMode: "research",
      researchSeenRevision: "2",
      authoringSeenRevision: null,
    });
  } finally {
    await database.close();
  }
});

test("306 durable downtime dismissal is by account and revision", async () => {
  const database = await createMigratedCloudTestDatabase();
  try {
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const a = {
      userId: randomUUID(),
      externalSubject: "fixture:" + randomUUID(),
    };
    const b = {
      userId: randomUUID(),
      externalSubject: "fixture:" + randomUUID(),
    };
    await catalog.registerUser(a, "Alice");
    await catalog.registerUser(b, "Bob");
    const old = randomUUID();
    const replacement = randomUUID();
    expect(await catalog.hasOwnDowntimeDismissal(a, old)).toBe(false);
    await catalog.dismissOwnDowntimeNotice(a, old);
    await catalog.dismissOwnDowntimeNotice(a, old);
    expect(await catalog.hasOwnDowntimeDismissal(a, old)).toBe(true);
    expect(await catalog.hasOwnDowntimeDismissal(b, old)).toBe(false);
    expect(await catalog.hasOwnDowntimeDismissal(a, replacement)).toBe(false);
    await catalog.dismissOwnDowntimeNotice(a, replacement);
    await catalog.dismissOwnDowntimeNotice(a, old);
    expect(
      await new SharedProjectCatalog(
        database,
        new MemoryTranscriptObjectStore(),
      ).hasOwnDowntimeDismissal(a, replacement),
    ).toBe(true);
    await expect(
      catalog.dismissOwnDowntimeNotice(
        { ...a, externalSubject: b.externalSubject },
        replacement,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
  } finally {
    await database.close();
  }
});

test("306 forward migration preserves legacy duplicate rows and rename replay", async () => {
  const database = new PGlite();
  const directory = await mkdtemp(join(tmpdir(), "vera306-before-"));
  try {
    const migrations = new URL("../../db-cloud/migrations/", import.meta.url);
    for (const file of await readdir(migrations)) {
      if (/^\d+_.+\.sql$/.test(file) && file < "0117")
        await copyFile(new URL(file, migrations), join(directory, file));
    }
    await runCloudMigrations(database, directory);
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:" + randomUUID(),
    };
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    await catalog.registerUser(actor, "Legacy owner");
    const ids = [randomUUID(), randomUUID()];
    for (const [index, id] of ids.entries()) {
      await database.query(
        "INSERT INTO projects(id,name,created_by,kind,visibility,state) VALUES($1,$2,$3,'shared','invitation_only',$4)",
        [
          id,
          index ? "Harbor" : "harbor",
          actor.userId,
          index ? "archived" : "active",
        ],
      );
      await database.query(
        "INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'owner')",
        [id, actor.userId],
      );
    }
    const snapshot = async () =>
      (
        await database.query(
          "SELECT id,name,version,state FROM projects ORDER BY id",
        )
      ).rows;
    const before = await snapshot();
    expect(await runCloudMigrations(database)).toEqual([
      "0117_project_shell_state",
      "0118_discord_account_identities",
      "0118_project_rights_basis",
      "0119_role_change_member_version",
      "0119_translation_estimate_acceptance",
      "0121_project_creation_permission",
      "0122_pdf_preparation",
      "0123_pdf_typed_quote",
      "0124_export_target_worker",
      "0125_capture_topics",
      "0126_source_keyword_text_hits",
      "0127_account_registration_requests",
      "0128_youtube_comments",
      "0129_provider_reservation_pricing",
      "0130_registration_mail_attempts",
      "0131_registration_approval_revision",
      "0135_library_import_attribution",
      "0136_extension_page_notes",
      "0137_clip_footage_confirmations",
    ]);
    expect(await snapshot()).toEqual(before);
    expect(await runCloudMigrations(database)).toEqual([]);
    expect(await catalog.listOwnProjectNames(actor)).toEqual(
      expect.arrayContaining(["Harbor", "harbor"]),
    );
    await expect(
      catalog.createProject(actor, { name: "HARBOR" }),
    ).rejects.toMatchObject({ code: "project_name_taken" });
    const unchanged = {
      name: "harbor",
      expectedVersion: 1,
      idempotencyKey: "legacy-no-op",
    };
    const receipt = await catalog.renameProject(actor, ids[0]!, unchanged);
    expect(receipt.version).toBe(1);
    const caseOnly = {
      name: "HARBOR",
      expectedVersion: 1,
      idempotencyKey: "legacy-case-only",
    };
    expect(await catalog.renameProject(actor, ids[0]!, caseOnly)).toMatchObject(
      { name: "HARBOR", version: 2 },
    );
    await expect(
      catalog.renameProject(actor, ids[0]!, unchanged),
    ).resolves.toEqual(receipt);
    await expect(
      catalog.createProject(actor, { name: "harbor" }),
    ).rejects.toMatchObject({ code: "project_name_taken" });
  } finally {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
