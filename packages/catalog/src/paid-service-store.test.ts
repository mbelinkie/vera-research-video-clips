import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it } from "vitest";
import { asCloudDatabase, runCloudMigrations } from "@research-video/db-cloud";
import type {
  CloudProviderDescriptor,
  ProjectRole,
} from "@research-video/contracts";
import { LanguageServiceControlPlane } from "./language-services.ts";
import { PaidServiceStore } from "./paid-service-store.ts";

const databases = new Set<PGlite>();
const now = "2026-12-01T12:00:00.000Z";
const later = "2026-12-02T12:00:00.000Z";
afterEach(async () => {
  await Promise.all([...databases].map((db) => db.close()));
  databases.clear();
});

async function fixture() {
  const embedded = new PGlite();
  databases.add(embedded);
  const db = asCloudDatabase(embedded);
  await runCloudMigrations(db);
  const accounts = {
    owner: randomUUID(),
    administrator: randomUUID(),
    editor: randomUUID(),
    researcher: randomUUID(),
    viewer: randomUUID(),
    outsider: randomUUID(),
  };
  for (const [role, id] of Object.entries(accounts)) {
    await db.query(
      "INSERT INTO users (id,external_subject,handle,normalized_handle,display_name) VALUES ($1,$2,$3,$3,$3)",
      [id, `fixture:${role}`, role],
    );
  }
  const project = randomUUID(),
    other = randomUUID();
  for (const id of [project, other]) {
    await db.query(
      "INSERT INTO projects (id,name,created_by,kind,visibility) VALUES ($1,'Policy fixture',$2,'shared','invitation_only')",
      [id, accounts.owner],
    );
    await db.query(
      "INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'owner')",
      [id, accounts.owner],
    );
  }
  // Migration 0027 removed persisted editor memberships. The editor
  // account stays a nonmember; the compatibility role is exercised below
  // through the trusted internal read projection, not a fabricated DB row.
  for (const role of ["administrator", "researcher", "viewer"] as const) {
    await db.query(
      "INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,$3)",
      [project, accounts[role], role],
    );
  }
  // Administrator elsewhere must not imply authority in this project.
  await db.query(
    "INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'administrator')",
    [other, accounts.outsider],
  );
  const store = new PaidServiceStore(db);
  const rows = async () =>
    (
      await db.query<{
        project_id: string;
        service: string;
        policy: string;
        version: number;
        updated_by: string;
        updated_at: Date;
      }>(
        "SELECT project_id,service,policy,version,updated_by,updated_at FROM project_paid_service_policies ORDER BY project_id,service",
      )
    ).rows.map((row) => ({
      ...row,
      updated_at: new Date(String(row.updated_at)).toISOString(),
    }));
  return { db, store, project, other, accounts, rows };
}

function descriptor(
  id: string,
  service: "transcription" | "translation",
): CloudProviderDescriptor {
  return {
    id,
    service,
    displayName: id,
    adapterContractVersion: 1,
    configurationRevision: "fixture-config",
    capabilityRevision: "fixture-capability",
    supportedLanguages: [
      {
        language: "en",
        roles: ["source", "target"],
        supportsAutoDetection: false,
      },
    ],
    inputModes:
      service === "transcription" ? ["object_uri"] : ["text_segments"],
    disclosure: {
      version: 1,
      title: "Fixture disclosure",
      summary: "Synthetic data only",
      dataCategories:
        service === "transcription" ? ["audio_media"] : ["transcript_text"],
      publishedAt: now,
    },
    pricing: {
      currency: "USD",
      unit: service === "transcription" ? "audio_seconds" : "characters",
      amountMicros: 1,
      quantity: 1,
      effectiveAt: now,
    },
    state: "enabled",
  };
}

describe("PaidServiceStore", () => {
  it("projects defaults, enabled recommended provider and role decisions without materializing rows", async () => {
    const { db, store, project, rows } = await fixture();
    const defaults = [
      {
        service: "transcription",
        policy: "approval_required",
        version: 0,
        provider: null,
        forYou: "not_set_up",
      },
      {
        service: "translation",
        policy: "approval_required",
        version: 0,
        provider: null,
        forYou: "not_set_up",
      },
      {
        service: "narration",
        policy: "producers_and_editors",
        version: 0,
        provider: null,
        forYou: "allowed",
      },
    ];
    expect(await store.readProject(project, "owner")).toEqual({
      canEdit: true,
      services: defaults,
    });
    const preferred = descriptor("z-preferred", "transcription");
    const alternate = descriptor("a-alternate", "transcription");
    const disabled = descriptor("a-disabled", "translation");
    const control = new LanguageServiceControlPlane(db);
    await control.synchronizeDeployedProviders([
      preferred,
      alternate,
      disabled,
    ]);
    await db.query(
      "UPDATE language_service_providers SET state='enabled' WHERE id IN ($1,$2)",
      [preferred.id, alternate.id],
    );
    await db.query(
      "UPDATE language_service_providers SET recommended=true WHERE id=$1",
      [preferred.id],
    );
    await db.query(
      "UPDATE language_service_providers SET state='disabled' WHERE id=$1",
      [disabled.id],
    );
    for (const [role, canEdit, transcription, translation, narration] of [
      ["owner", true, "approval_required", "not_set_up", "allowed"],
      ["administrator", true, "approval_required", "not_set_up", "allowed"],
      ["editor", false, "approval_required", "not_set_up", "allowed"],
      [
        "researcher",
        false,
        "approval_required",
        "not_set_up",
        "approval_required",
      ],
      [
        "viewer",
        false,
        "not_for_viewers",
        "not_for_viewers",
        "not_for_viewers",
      ],
    ] as const) {
      expect(await store.readProject(project, role)).toEqual({
        canEdit,
        services: [
          { ...defaults[0], provider: preferred, forYou: transcription },
          { ...defaults[1], forYou: translation },
          { ...defaults[2], forYou: narration },
        ],
      });
    }
    await db.query(
      "UPDATE language_service_providers SET state='disabled' WHERE id=$1",
      [preferred.id],
    );
    expect((await store.readProject(project, "owner")).services[0]).toEqual({
      ...defaults[0],
      provider: alternate,
      forYou: "approval_required",
    });
    expect(await rows()).toEqual([]);
  });

  it("persists first save and CAS with exact audit fields, isolates project and service, refuses stale/exhausted and unauthorized writes", async () => {
    const { db, store, project, other, accounts, rows } = await fixture();
    const save = (
      projectId: string,
      accountId: string,
      service: "narration" | "translation",
      policy: "off" | "producers" | "everyone_except_viewers",
      expectedVersion: number,
      at = now,
    ) =>
      store.update(
        projectId,
        accountId,
        service,
        { policy, expectedVersion },
        at,
      );
    const conflict = { statusCode: 409, code: "conflict" };
    await expect(
      save(project, accounts.owner, "narration", "off", 1),
    ).rejects.toMatchObject(conflict);
    expect(await rows()).toEqual([]);
    expect(await save(project, accounts.owner, "narration", "off", 0)).toEqual({
      service: "narration",
      policy: "off",
      version: 1,
      provider: null,
      forYou: "off",
    });
    await save(other, accounts.owner, "narration", "producers", 0);
    await save(project, accounts.owner, "translation", "producers", 0);
    const first = await rows();
    expect(first).toHaveLength(3);
    expect(first).toContainEqual({
      project_id: project,
      service: "narration",
      policy: "off",
      version: 1,
      updated_by: accounts.owner,
      updated_at: now,
    });
    await expect(
      save(project, accounts.owner, "narration", "producers", 0, later),
    ).rejects.toMatchObject(conflict);
    expect(await rows()).toEqual(first);
    expect(
      await save(
        project,
        accounts.administrator,
        "narration",
        "everyone_except_viewers",
        1,
        later,
      ),
    ).toEqual({
      service: "narration",
      policy: "everyone_except_viewers",
      version: 2,
      provider: null,
      forYou: "allowed",
    });
    const second = await rows();
    expect(second).toEqual(
      first.map((row) =>
        row.project_id === project && row.service === "narration"
          ? {
              ...row,
              policy: "everyone_except_viewers",
              version: 2,
              updated_by: accounts.administrator,
              updated_at: later,
            }
          : row,
      ),
    );
    for (const [role, expected] of [
      ["owner", "allowed"],
      ["administrator", "allowed"],
      ["editor", "allowed"],
      ["researcher", "allowed"],
      ["viewer", "not_for_viewers"],
    ] as [ProjectRole, string][]) {
      const summary = await store.readProject(project, role);
      expect(summary.services[2]).toMatchObject({
        policy: "everyone_except_viewers",
        version: 2,
        forYou: expected,
      });
      expect(summary.services[0]).toMatchObject({
        policy: "approval_required",
        version: 0,
      });
      expect(summary.services[1]).toMatchObject({
        policy: "producers",
        version: 1,
      });
    }
    expect((await store.readProject(other, "owner")).services).toEqual([
      {
        service: "transcription",
        policy: "approval_required",
        version: 0,
        provider: null,
        forYou: "not_set_up",
      },
      {
        service: "translation",
        policy: "approval_required",
        version: 0,
        provider: null,
        forYou: "not_set_up",
      },
      {
        service: "narration",
        policy: "producers",
        version: 1,
        provider: null,
        forYou: "allowed",
      },
    ]);
    await expect(
      save(project, accounts.owner, "narration", "off", 1),
    ).rejects.toMatchObject(conflict);
    for (const account of [
      accounts.editor,
      accounts.researcher,
      accounts.viewer,
      accounts.outsider,
      randomUUID(),
    ]) {
      await expect(
        save(project, account, "narration", "off", 2),
      ).rejects.toMatchObject({
        statusCode: 403,
        code: "project_access_denied",
      });
      await expect(
        store.update(
          project,
          account,
          "transcription",
          { policy: "off", expectedVersion: 0 },
          later,
        ),
      ).rejects.toMatchObject({
        statusCode: 403,
        code: "project_access_denied",
      });
    }
    await expect(
      save(other, accounts.administrator, "narration", "off", 1),
    ).rejects.toMatchObject({ statusCode: 403, code: "project_access_denied" });
    expect(await rows()).toEqual(second);
    await db.query(
      "UPDATE project_paid_service_policies SET version=2147483647 WHERE project_id=$1 AND service='narration'",
      [project],
    );
    const exhausted = await rows();
    await expect(
      save(project, accounts.owner, "narration", "off", 2147483647),
    ).rejects.toMatchObject(conflict);
    expect(await rows()).toEqual(exhausted);
    expect(
      (await store.readProject(project, "owner")).services[2],
    ).toMatchObject({ policy: "everyone_except_viewers", version: 2147483647 });
  });
});
