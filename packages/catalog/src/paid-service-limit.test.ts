import { randomUUID } from "node:crypto";
import { SharedProjectCatalog } from "./index.ts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { confirmRightsBasis } from "../../../tests/fixtures/rights-basis.ts";
import {
  deterministicProviderOperationId,
  LanguageServiceControlPlane,
} from "./language-services.ts";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it } from "vitest";
import {
  asCloudDatabase,
  runCloudMigrations,
  type CloudDatabase,
} from "@research-video/db-cloud";
import {
  BatchOptionsSchema,
  type CloudProviderDescriptor,
  type BatchPreflightItem,
  UpdatePaidServiceLimitSchema,
} from "@research-video/contracts";
import {
  computeSpending,
  estimateBatchPaidWork,
  projectBatchBudget,
  durationSeconds,
  estimateMicros,
  fitsEstimate,
  monthBounds,
  readSpending,
  updateMonthlyLimit,
  projectSpending,
  MonthlyLimitReachedError,
} from "./paid-service-limit.ts";

const price = {
  currency: "USD",
  unit: "audio_seconds",
  amountMicros: 150000,
  quantity: 10,
  effectiveAt: "2026-11-01T00:00:00.000Z",
};
const databases = new Set<PGlite>();
afterEach(async () => {
  await Promise.all([...databases].map((db) => db.close()));
  databases.clear();
});

describe("monthly project spending", () => {
  it("uses exact fit, holds and the 80 percent boundary", () => {
    expect(computeSpending(1000000, 799999, 0).warning).toBe(false);
    const spending = computeSpending(1000000, 650000, 150000);
    expect(spending.warning).toBe(true);
    expect(fitsEstimate(spending, 200000)).toBe(true);
    expect(fitsEstimate(spending, 200001)).toBe(false);
    expect(fitsEstimate(spending, null)).toBe(false);
    expect(fitsEstimate(spending, 1, true)).toBe(false);
    expect(fitsEstimate(computeSpending(null, 1000000, 0), null)).toBe(true);
    expect(fitsEstimate(computeSpending(0, 0, 0), 1)).toBe(false);
    expect(fitsEstimate(computeSpending(0, 0, 0), 0)).toBe(true);
    expect(computeSpending(0, 1, 0).remainingMicros).toBe(-1);
    expect(() => computeSpending(0, Number.MAX_SAFE_INTEGER, 1)).toThrow();
  });

  it("rounds duration and rejects unknown or incompatible prices", () => {
    expect(durationSeconds(10001)).toBe(11);
    expect(durationSeconds(undefined)).toBe(0);
    expect(estimateMicros(price, 11, "transcription")).toBe(165000);
    expect(estimateMicros(price, 0, "transcription")).toBeNull();
    expect(
      estimateMicros({ ...price, currency: "EUR" }, 11, "transcription"),
    ).toBeNull();
    expect(
      estimateMicros({ ...price, unit: "compound" }, 11, "transcription"),
    ).toBeNull();
    expect(estimateMicros(price, 11, "translation")).toBeNull();
    expect(
      estimateMicros({ ...price, amountMicros: 0 }, 11, "transcription"),
    ).toBe(0);
    expect(
      estimateMicros({ ...price, unit: "characters" }, 0, "translation"),
    ).toBe(0);
    expect(
      estimateMicros(
        { ...price, quantity: 3, amountMicros: 1 },
        1,
        "transcription",
      ),
    ).toBe(1);
    expect(
      estimateMicros(price, Number.MAX_SAFE_INTEGER, "transcription"),
    ).toBeNull();
  });

  it("uses UTC month bounds and does not leak spending to other roles", () => {
    expect(monthBounds(new Date("2026-12-01T00:00:00Z"))).toEqual([
      "2026-12-01T00:00:00.000Z",
      "2027-01-01T00:00:00.000Z",
    ]);
    const spending = computeSpending(100, 70, 10);
    for (const role of ["owner", "administrator"] as const)
      expect(projectSpending(spending, role)).toEqual({
        limitMicros: 100,
        spending,
      });
    for (const role of ["editor", "researcher", "viewer"] as const)
      expect(projectSpending(spending, role)).toEqual({ limitMicros: 100 });
    expect(
      new MonthlyLimitReachedError("monthly_limit_reached", 50).details,
    ).toEqual({
      freeRoute: "local",
      estimateMicros: 50,
      fits: false,
    });
    expect(
      new MonthlyLimitReachedError("paid_estimate_unavailable", null, -10)
        .details.remainingMicros,
    ).toBe(-10);
  });

  it("prices only new work at the exact chosen provider, including translation", () => {
    const provider = (
      id: string,
      service: "transcription" | "translation",
      amountMicros: number,
    ) =>
      ({
        id,
        service,
        pricing: {
          ...price,
          unit: service === "translation" ? "characters" : "audio_seconds",
          amountMicros,
          quantity: 1,
        },
      }) as CloudProviderDescriptor;
    const providers = [
      provider("recommended", "transcription", 99),
      provider("chosen", "transcription", 2),
      provider("translate", "translation", 3),
    ];
    const options = BatchOptionsSchema.parse({
      transcriptionExecutionPolicy: {
        schemaVersion: 1,
        execution: "cloud",
        providerId: "chosen",
      },
      translationConsent: {
        provider: "translate",
        disclosureVersion: 1,
        transcriptTextTransferAccepted: true,
      },
    });
    const ready: BatchPreflightItem = {
      inputIndex: 0,
      input: "fixture",
      status: "ready",
      processingNeed: "transcription",
      durationMs: 1001,
      sourceLanguage: "fr",
    };
    const duplicate: BatchPreflightItem = {
      ...ready,
      inputIndex: 1,
      status: "duplicate",
      processingNeed: "none",
    };
    const reuse: BatchPreflightItem = {
      ...ready,
      inputIndex: 2,
      status: "existing-transcript",
      processingNeed: "reuse-shared",
    };
    expect(
      estimateBatchPaidWork([ready, duplicate, reuse], options, providers),
    ).toEqual({ estimateMicros: 82 });
    expect(
      estimateBatchPaidWork(
        [{ ...ready, sourceLanguage: "en-US" }],
        options,
        providers,
      ),
    ).toEqual({ estimateMicros: 82 });
    expect(
      estimateBatchPaidWork(
        [ready, { ...ready, inputIndex: 1, sourceLanguage: "en-US" }],
        BatchOptionsSchema.parse({
          translationConsent: options.translationConsent,
        }),
        providers,
      ),
    ).toEqual({ estimateMicros: 156 });
    expect(
      estimateBatchPaidWork([reuse, duplicate], options, providers),
    ).toBeNull();
    expect(
      estimateBatchPaidWork([{ ...ready, durationMs: 0 }], options, providers),
    ).toEqual({ estimateMicros: null });
    // 1,001 ms fits 100 remaining micros: 2*2 transcription + 3*ceil(25.025)
    // translation, not the inflated 154 from rounding duration first.
    expect(
      fitsEstimate(
        computeSpending(200, 100, 0),
        estimateBatchPaidWork([ready], options, providers)!.estimateMicros,
      ),
    ).toBe(true);
    const snapshot = {
      ...computeSpending(200, 100, 0),
      version: 1,
      uncertainOutstanding: false,
    };
    const estimate = { estimateMicros: 154 };
    expect(projectBatchBudget(snapshot, "researcher", estimate, false)).toEqual(
      {
        limitMicros: 200,
        paidEstimate: { currency: "USD", estimateMicros: 154, fits: false },
      },
    );
    expect(() =>
      projectBatchBudget(snapshot, "researcher", estimate, true),
    ).toThrow(MonthlyLimitReachedError);
    expect(() =>
      projectBatchBudget(
        { ...snapshot, uncertainOutstanding: true },
        "owner",
        { estimateMicros: 1 },
        true,
      ),
    ).toThrow(
      expect.objectContaining({
        code: "paid_estimate_unavailable",
        details: { freeRoute: "local", estimateMicros: 1, fits: false },
      }),
    );
    expect(
      estimateBatchPaidWork(
        [ready],
        BatchOptionsSchema.parse({
          translationConsent: options.translationConsent,
        }),
        providers,
      ),
    ).toEqual({ estimateMicros: 78 });
  });

  it("validates strict safe limit updates", () => {
    for (const limitMicros of [null, 0, 1, Number.MAX_SAFE_INTEGER])
      expect(
        UpdatePaidServiceLimitSchema.safeParse({
          limitMicros,
          expectedVersion: 0,
        }).success,
      ).toBe(true);
    for (const limitMicros of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1"])
      expect(
        UpdatePaidServiceLimitSchema.safeParse({
          limitMicros,
          expectedVersion: 0,
        }).success,
      ).toBe(false);
    expect(
      UpdatePaidServiceLimitSchema.safeParse({
        limitMicros: null,
        expectedVersion: 0,
        currency: "USD",
      }).success,
    ).toBe(false);
  });

  it("reads month usage and outstanding holds in one project snapshot, preserving history and CAS", async () => {
    const embedded = new PGlite();
    databases.add(embedded);
    const db = asCloudDatabase(embedded);
    await runCloudMigrations(db);
    const user = randomUUID(),
      project = randomUUID(),
      other = randomUUID();
    await db.query(
      "INSERT INTO users (id, external_subject, handle, normalized_handle, display_name) VALUES ($1,'fixture:budget','budget','budget','Budget')",
      [user],
    );
    for (const id of [project, other]) {
      await db.query(
        "INSERT INTO projects (id, name, created_by, kind, visibility) VALUES ($1,'Budget',$2,'shared','invitation_only')",
        [id, user],
      );
      await db.query(
        "INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'owner')",
        [id, user],
      );
    }
    await db.query(
      "INSERT INTO language_service_providers (id,service,display_name,adapter_contract_version,configuration_revision,capability_revision,disclosure,pricing) VALUES ('fixture-budget','transcription','Fixture',1,'v1','v1','{}','{}')",
    );
    const nov = "2026-11-30T23:59:00.000Z",
      dec = "2026-12-01T00:00:00.000Z";
    const operation = async (
      projectId: string | null,
      hold: number | null,
      terminal: boolean,
    ) => {
      const id = randomUUID();
      await db.query(
        "INSERT INTO cloud_provider_operations (id,provider_id,service,account_id,project_id,policy_snapshot,configuration_revision,capability_revision,input_mode,state,hold_micros,terminal_at,created_at) VALUES ($1,'fixture-budget','transcription',$2,$3,'{}','v1','v1','object_uri',$4,$5,$6,$7)",
        [
          id,
          user,
          projectId,
          terminal ? "succeeded" : "running",
          hold,
          terminal ? nov : null,
          nov,
        ],
      );
      return id;
    };
    const usage = async (
      id: string,
      cost: number,
      recorded: string,
      currency = "USD",
    ) => {
      await db.query(
        "INSERT INTO cloud_provider_usage (id,provider_id,service,account_id,operation_id,pricing_snapshot,quantity,estimated_cost_micros,recorded_at) VALUES ($1,'fixture-budget','transcription',$2,$3,$4,1,$5,$6)",
        [randomUUID(), user, id, JSON.stringify({ currency }), cost, recorded],
      );
    };
    await usage(await operation(project, 999, true), 90, nov);
    await usage(
      await operation(project, 999, true),
      999,
      "2027-01-01T00:00:00.000Z",
    );
    await usage(await operation(other, 999, true), 999, dec);
    await usage(await operation(null, null, true), 999, dec);
    const open = await operation(project, 15, false);
    expect(await readSpending(db, project, new Date(dec))).toMatchObject({
      limitMicros: null,
      version: 0,
      spentMicros: 0,
      heldMicros: 15,
      uncertainOutstanding: false,
    });
    expect(await readSpending(db, project, new Date(nov))).toMatchObject({
      spentMicros: 90,
      heldMicros: 15,
    });
    expect(
      await updateMonthlyLimit(
        db,
        project,
        user,
        { limitMicros: 20, expectedVersion: 0 },
        dec,
      ),
    ).toMatchObject({ limitMicros: 20, version: 1 });
    await expect(
      updateMonthlyLimit(
        db,
        project,
        user,
        { limitMicros: 0, expectedVersion: 0 },
        dec,
      ),
    ).rejects.toThrow();
    await db.transaction(async () => {
      await db.query(
        "UPDATE cloud_provider_operations SET state='succeeded', terminal_at=$2 WHERE id=$1",
        [open, dec],
      );
      await usage(open, 10, dec);
    });
    expect(await readSpending(db, project, new Date(dec))).toMatchObject({
      spentMicros: 10,
      heldMicros: 0,
      remainingMicros: 10,
    });
    const settled = await readSpending(db, project, new Date(dec));
    expect(settled.byService).toEqual({
      transcription: { spentMicros: 10, heldMicros: 0 },
      translation: { spentMicros: 0, heldMicros: 0 },
      narration: { spentMicros: 0, heldMicros: 0 },
    });
    expect(projectSpending(settled, "researcher")).toEqual({ limitMicros: 20 });
    expect(projectSpending(settled, "owner")).not.toHaveProperty(
      "spending.uncertainOutstanding",
    );
    expect(projectSpending(settled, "owner")).not.toHaveProperty(
      "spending.version",
    );
    await operation(project, null, false);
    await usage(await operation(project, null, true), 99, dec, "EUR");
    expect(await readSpending(db, project, new Date(dec))).toMatchObject({
      spentMicros: 10,
      heldMicros: 0,
      uncertainOutstanding: true,
    });
    expect(
      fitsEstimate(await readSpending(db, project, new Date(dec)), 1),
    ).toBe(false);
    expect(
      await updateMonthlyLimit(
        db,
        project,
        user,
        { limitMicros: null, expectedVersion: 1 },
        dec,
      ),
    ).toMatchObject({ limitMicros: null, version: 2 });
    await expect(
      updateMonthlyLimit(
        db,
        project,
        user,
        { limitMicros: 0, expectedVersion: 1 },
        dec,
      ),
    ).rejects.toThrow();
    expect(
      String(
        (await db.query("SELECT count(*) AS n FROM cloud_provider_usage"))
          .rows[0]?.n,
      ),
    ).toBe("6");

    // Multiple current-month records and services; all active states reserve
    // money irrespective of creation month, and terminal states release holds.
    await db.query(
      "INSERT INTO language_service_providers (id,service,display_name,adapter_contract_version,configuration_revision,capability_revision,disclosure,pricing) VALUES ('fixture-translate','translation','Fixture',1,'v1','v1','{}','{}')",
    );
    const translation = async (
      projectId: string,
      hold: number,
      state: "staging" | "submitted" | "running" | "succeeded",
    ) => {
      const id = randomUUID();
      await db.query(
        "INSERT INTO cloud_provider_operations (id,provider_id,service,account_id,project_id,policy_snapshot,configuration_revision,capability_revision,input_mode,state,hold_micros,terminal_at,created_at) VALUES ($1,'fixture-translate','translation',$2,$3,'{}','v1','v1','text_segments',$4,$5,$6,$7)",
        [
          id,
          user,
          projectId,
          state,
          hold,
          state === "succeeded" ? dec : null,
          nov,
        ],
      );
      return id;
    };
    const translatedUsage = async (id: string, cost: number) => {
      await db.query(
        "INSERT INTO cloud_provider_usage (id,provider_id,service,account_id,operation_id,pricing_snapshot,quantity,estimated_cost_micros,recorded_at) VALUES ($1,'fixture-translate','translation',$2,$3,$4,1,$5,$6)",
        [
          randomUUID(),
          user,
          id,
          JSON.stringify({ currency: "USD" }),
          cost,
          dec,
        ],
      );
    };
    await usage(await operation(project, 71, true), 30, dec);
    await usage(await operation(project, 72, true), 40, dec);
    await translatedUsage(await translation(project, 90, "succeeded"), 12);
    await translatedUsage(await translation(project, 91, "succeeded"), 13);
    const staging = await translation(project, 5, "staging");
    const submitted = await translation(project, 7, "submitted");
    await translation(project, 11, "running");
    await translation(other, 101, "running");
    await translatedUsage(await translation(other, 102, "succeeded"), 103);
    const otherHold = await operation(other, 19, false);
    const otherBefore = await readSpending(db, other, new Date(dec));
    expect(otherBefore).toMatchObject({
      spentMicros: 1102,
      heldMicros: 120,
      uncertainOutstanding: false,
      byService: {
        transcription: { spentMicros: 999, heldMicros: 19 },
        translation: { spentMicros: 103, heldMicros: 101 },
        narration: { spentMicros: 0, heldMicros: 0 },
      },
    });
    expect(await readSpending(db, project, new Date(dec))).toMatchObject({
      spentMicros: 105,
      heldMicros: 23,
      uncertainOutstanding: true,
      byService: {
        transcription: { spentMicros: 80, heldMicros: 0 },
        translation: { spentMicros: 25, heldMicros: 23 },
        narration: { spentMicros: 0, heldMicros: 0 },
      },
    });
    await db.query(
      "UPDATE cloud_provider_operations SET state='failed',terminal_at=$2 WHERE id=$1",
      [staging, dec],
    );
    expect(await readSpending(db, project, new Date(dec))).toMatchObject({
      spentMicros: 105,
      heldMicros: 18,
    });
    await db.query(
      "UPDATE cloud_provider_operations SET state='canceled',terminal_at=$2 WHERE id=$1",
      [submitted, dec],
    );
    const projectAfter = await readSpending(db, project, new Date(dec));
    expect(projectAfter).toMatchObject({
      spentMicros: 105,
      heldMicros: 11,
      byService: { translation: { spentMicros: 25, heldMicros: 11 } },
    });
    expect(await readSpending(db, other, new Date(dec))).toEqual(otherBefore);
    await db.query(
      "UPDATE cloud_provider_operations SET state='canceled',terminal_at=$2 WHERE id=$1",
      [otherHold, dec],
    );
    expect(await readSpending(db, other, new Date(dec))).toMatchObject({
      spentMicros: 1102,
      heldMicros: 101,
    });
    expect(await readSpending(db, project, new Date(dec))).toEqual(
      projectAfter,
    );
  });
});

describe.skipIf(!process.env.CLOUD_DATABASE_TEST_URL)(
  "monthly spend on independent PostgreSQL connections",
  () => {
    it("keeps both concurrent spend records for one project and month", async () => {
      const { Pool } = await import("pg");
      const { createPostgresCloudDatabase } =
        await import("@research-video/db-cloud");
      const connectionString = process.env.CLOUD_DATABASE_TEST_URL!;
      if (
        !["localhost", "127.0.0.1", "[::1]"].includes(
          new URL(connectionString).hostname,
        )
      )
        throw new Error("Use a disposable local PostgreSQL test database.");
      const schema = `monthly_spend_${randomUUID().replaceAll("-", "")}`;
      const admin = new Pool({ connectionString });
      await admin.query(`CREATE SCHEMA ${schema}`);
      const config = {
        connectionString,
        options: `-c search_path=${schema},public`,
      };
      const first = createPostgresCloudDatabase(config);
      const second = createPostgresCloudDatabase({
        ...config,
        application_name: schema,
      });
      try {
        await runCloudMigrations(first);
        const user = randomUUID(),
          project = randomUUID();
        await first.query(
          "INSERT INTO users (id, external_subject, handle, normalized_handle, display_name) VALUES ($1,'fixture:spend','spend','spend','Spend')",
          [user],
        );
        await first.query(
          "INSERT INTO projects (id, name, created_by, kind, visibility) VALUES ($1,'Spend',$2,'shared','invitation_only')",
          [project, user],
        );
        await first.query(
          "INSERT INTO language_service_providers (id,service,display_name,adapter_contract_version,configuration_revision,capability_revision,disclosure,pricing) VALUES ('fixture-spend','transcription','Fixture',1,'v1','v1','{}','{}')",
        );
        const operations = [randomUUID(), randomUUID()];
        for (const id of operations)
          await first.query(
            "INSERT INTO cloud_provider_operations (id,provider_id,service,account_id,project_id,policy_snapshot,configuration_revision,capability_revision,input_mode,state,hold_micros,terminal_at) VALUES ($1,'fixture-spend','transcription',$2,$3,'{}','v1','v1','object_uri','succeeded',NULL,now())",
            [id, user, project],
          );
        const now = new Date();
        const record = (db: typeof first, operation: string, cost: number) =>
          db.query(
            "INSERT INTO cloud_provider_usage (id,provider_id,service,account_id,operation_id,pricing_snapshot,quantity,estimated_cost_micros,recorded_at) VALUES ($1,'fixture-spend','transcription',$2,$3,'{\"currency\":\"USD\"}',1,$4,$5)",
            [randomUUID(), user, operation, cost, now.toISOString()],
          );
        await Promise.all([
          record(first, operations[0]!, 150_000),
          record(second, operations[1]!, 70_000),
        ]);
        expect(await readSpending(first, project, now)).toMatchObject({
          spentMicros: 220_000,
          heldMicros: 0,
          byService: { transcription: { spentMicros: 220_000 } },
        });
        expect(await readSpending(second, project, now)).toMatchObject({
          spentMicros: 220_000,
        });
      } finally {
        await first.close();
        await second.close();
        await admin.query(`DROP SCHEMA ${schema} CASCADE`);
        await admin.end();
      }
    });

    it("settles a canceled transcription once, whoever reports it first (#1023)", async () => {
      await withTwoServers(async ({ db, servers, at, jobFor }) => {
        for (let round = 0; round < 10; round++) {
          at("2026-12-10T12:00:00.000Z");
          const { jobId, operation, usage } = await jobFor("transcription");
          await servers[0]!.beginProviderOperation(operation);
          await db.query("UPDATE jobs SET state='canceled' WHERE id=$1", [
            jobId,
          ]);
          at("2026-12-10T12:06:00.000Z");
          await Promise.all([
            servers[0]!.settleAbandonedOperations(),
            servers[1]!.finishProviderOperation({
              operationId: jobId,
              attempt: 1,
              state: "canceled",
              cleanup: "completed",
              billed: true,
              quantity: 100,
            }),
            servers[1]!.settleAbandonedOperations(),
          ]);
          expect(await usage()).toEqual([100]);
        }
        const { rows } = await db.query<{ state: string }>(
          "SELECT DISTINCT state FROM cloud_provider_operations",
        );
        expect(rows).toEqual([{ state: "canceled" }]);
      });
    }, 60_000);

    it("leaves a call alone that showed it is alive while being settled (#1021)", async () => {
      await withTwoServers(async ({ db, servers, at, jobFor }) => {
        at("2026-12-10T12:00:00.000Z");
        const { operation, usage } = await jobFor("translation");
        await servers[1]!.beginProviderOperation(operation);
        at("2026-12-10T12:06:00.000Z");
        let settling: Promise<void> | undefined;
        await db.transaction(async () => {
          await db.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [
            operation.projectId,
          ]);
          settling = servers[1]!.settleAbandonedOperations();
          // It has chosen the operation once it waits for the project.
          await expect
            .poll(async () =>
              Number(
                (
                  await db.query(
                    "SELECT count(*) AS waiting FROM pg_locks WHERE NOT granted",
                  )
                ).rows[0]!.waiting,
              ),
            )
            .toBeGreaterThan(0);
          await db.query(
            "UPDATE cloud_provider_operations SET call_expires_at='2026-12-10T12:11:00Z'",
          );
        });
        await settling;
        expect(await usage()).toEqual([]);
        await expect(
          servers[0]!.isProviderCallRunning(operation.operationId),
        ).resolves.toBe(true);
      });
    }, 60_000);

    it("gives a translation to one of two servers and settles it once", async () => {
      await withTwoServers(async ({ db, servers, at, jobFor }) => {
        // Ten rounds: one round can pass by luck of timing.
        for (let round = 0; round < 10; round++) {
          at("2026-12-10T12:00:00.000Z");
          const { operation, usage } = await jobFor("translation");
          const turns = await Promise.all(
            servers.map((server, index) =>
              server.beginProviderOperation({
                ...operation,
                attempt: index + 1,
              }),
            ),
          );
          expect(turns.sort()).toEqual(["in_progress", "started"]);
          // The server making the call stops: no attempt may make another, and
          // the cost counts once, whoever notices first.
          at("2026-12-10T12:06:00.000Z");
          const after = await Promise.allSettled([
            servers[0]!.settleAbandonedOperations(),
            servers[1]!.beginProviderOperation({ ...operation, attempt: 3 }),
            servers[1]!.settleAbandonedOperations(),
          ]);
          expect(after.map(({ status }) => status)).toEqual([
            "fulfilled",
            "rejected",
            "fulfilled",
          ]);
          expect(await usage()).toEqual([operation.estimatedQuantity]);
        }
        expect(
          (await db.query("SELECT 1 FROM cloud_provider_operations")).rows,
        ).toHaveLength(10);
      });
    }, 60_000);
  },
);

/** Two servers on separate connections to one new PostgreSQL schema. */
async function withTwoServers(
  run: (h: {
    db: CloudDatabase;
    servers: LanguageServiceControlPlane[];
    at: (time: string) => void;
    jobFor: (service: "translation" | "transcription") => Promise<{
      jobId: string;
      operation: Parameters<
        LanguageServiceControlPlane["beginProviderOperation"]
      >[0];
      usage: () => Promise<number[]>;
    }>;
  }) => Promise<void>,
) {
  const { Pool } = await import("pg");
  const { createPostgresCloudDatabase } =
    await import("@research-video/db-cloud");
  const connectionString = process.env.CLOUD_DATABASE_TEST_URL!;
  if (
    !["localhost", "127.0.0.1", "[::1]"].includes(
      new URL(connectionString).hostname,
    )
  )
    throw new Error("Use a disposable local PostgreSQL test database.");
  const schema = `paid_calls_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connect = () =>
    createPostgresCloudDatabase({
      connectionString,
      options: `-c search_path=${schema},public`,
    });
  const connections = [connect(), connect()];
  const db = connections[0]!;
  let clock = new Date();
  const servers = connections.map(
    (connection) => new LanguageServiceControlPlane(connection, () => clock),
  );
  try {
    await runCloudMigrations(db);
    const user = randomUUID();
    const projectId = randomUUID();
    await db.query(
      "INSERT INTO users (id, external_subject, handle, normalized_handle, display_name) VALUES ($1,'fixture:calls','calls','calls','Calls')",
      [user],
    );
    await db.query(
      "INSERT INTO projects (id, name, created_by) VALUES ($1,'Calls',$2)",
      [projectId, user],
    );
    await db.query(
      "INSERT INTO project_members (project_id, user_id, role) VALUES ($1,$2,'owner')",
      [projectId, user],
    );
    await confirmRightsBasis(
      new SharedProjectCatalog(db, new MemoryTranscriptObjectStore()),
      { userId: user, externalSubject: "fixture:calls" },
      projectId,
    );
    for (const service of ["translation", "transcription"] as const) {
      await db.query(
        `INSERT INTO language_service_providers
           (id,service,display_name,adapter_contract_version,configuration_revision,
            capability_revision,disclosure,pricing,state)
         VALUES ($1,$2,'Fixture',1,'v1','v1','{"version":1}',$3,'enabled')`,
        [
          `fixture-${service}`,
          service,
          JSON.stringify({
            ...price,
            unit: service === "translation" ? "characters" : "audio_seconds",
          }),
        ],
      );
      await db.query(
        "INSERT INTO project_paid_service_policies (project_id,service,policy,version) VALUES ($1,$2,'producers',1)",
        [projectId, service],
      );
    }
    await run({
      db,
      servers,
      at: (time) => {
        clock = new Date(time);
      },
      jobFor: async (service) => {
        const [jobId, batchId, grantId] = [
          randomUUID(),
          randomUUID(),
          randomUUID(),
        ];
        const providerId = `fixture-${service}`;
        const estimatedQuantity = 100;
        await db.query(
          `INSERT INTO cloud_provider_launch_grants
             (id,account_id,provider_id,service,project_id,project_disclosure_version,
              grant_reference_sha256,project_consent_accepted_at,issued_at,expires_at,
              accepted_estimate_micros)
           VALUES ($1,$2,$3,$4,$5,1,$6,'2026-12-01T00:00:00Z','2026-12-01T00:00:00Z',
                   '2027-01-01T00:00:00Z',$7)`,
          [
            grantId,
            user,
            providerId,
            service,
            projectId,
            "a".repeat(64),
            service === "translation"
              ? estimateMicros(
                  { ...price, unit: "characters" },
                  estimatedQuantity,
                  service,
                )
              : null,
          ],
        );
        await db.query(
          `INSERT INTO transcription_batches
             (id,project_id,name,execution_location,created_by,${service}_grant_id)
           VALUES ($1,$2,'Calls','local',$3,$4)`,
          [batchId, projectId, user, grantId],
        );
        await db.query(
          `INSERT INTO jobs (id,project_id,kind,state,idempotency_key,attempt,payload,updated_at)
           VALUES ($1,$2,'transcription','processing',$3,1,$4,$5)`,
          [
            jobId,
            projectId,
            `calls:${jobId}`,
            JSON.stringify({ batchId }),
            clock.toISOString(),
          ],
        );
        const operationId =
          service === "transcription"
            ? jobId
            : deterministicProviderOperationId(jobId, service, providerId);
        return {
          jobId,
          operation: {
            operationId,
            jobId,
            projectId,
            providerId,
            service,
            grantId,
            attempt: 1,
            policySnapshot: {},
            inputMode:
              service === "translation" ? "text_segments" : "direct_upload",
            estimatedQuantity,
            quantityMeasured: true,
          },
          usage: async () =>
            (
              await db.query(
                "SELECT quantity FROM cloud_provider_usage WHERE operation_id=$1",
                [operationId],
              )
            ).rows.map((row) => Number(row.quantity)),
        };
      },
    });
  } finally {
    await Promise.all(connections.map((connection) => connection.close()));
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
}
