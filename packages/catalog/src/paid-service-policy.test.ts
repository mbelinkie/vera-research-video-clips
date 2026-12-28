import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { confirmRightsBasis } from "../../../tests/fixtures/rights-basis.ts";
import type { CloudDatabase } from "@research-video/db-cloud";
import {
  AccountPaidServicesSchema,
  ApiErrorSchema,
  LanguageServiceKindSchema,
  PaidServiceDenialSchema,
  PaidServicePolicySchema,
  ProjectPaidServicesSchema,
  UpdatePaidServicePolicySchema,
  type PaidServiceDecision,
  type ProjectRole,
} from "@research-video/contracts";
import {
  decidePaidUse,
  DEFAULT_PAID_SERVICE_POLICIES,
  PaidServiceNotAllowedError,
} from "./paid-service-policy.ts";

describe("paid service policy", () => {
  const decisions: [ProjectRole | null | undefined, PaidServiceDecision[]][] = [
    ["owner", ["off", "approval_required", "allowed", "allowed", "allowed"]],
    [
      "administrator",
      ["off", "approval_required", "allowed", "allowed", "allowed"],
    ],
    [
      "editor",
      ["off", "approval_required", "approval_required", "allowed", "allowed"],
    ],
    [
      "researcher",
      [
        "off",
        "approval_required",
        "approval_required",
        "approval_required",
        "allowed",
      ],
    ],
    ["viewer", Array<PaidServiceDecision>(5).fill("not_for_viewers")],
    [null, Array<PaidServiceDecision>(5).fill("not_for_viewers")],
    [undefined, Array<PaidServiceDecision>(5).fill("not_for_viewers")],
  ];
  it.each(decisions)(
    "decides every policy for %s with and without provider",
    (role, expected) => {
      expect(
        PaidServicePolicySchema.options.map((policy) =>
          decidePaidUse(role, policy, true),
        ),
      ).toEqual(expected);
      expect(
        PaidServicePolicySchema.options.map((policy) =>
          decidePaidUse(role, policy, false),
        ),
      ).toEqual(
        Array(5).fill(
          !role || role === "viewer" ? "not_for_viewers" : "not_set_up",
        ),
      );
    },
  );
  it("keeps independent defaults and does not expand cloud providers", () => {
    expect(DEFAULT_PAID_SERVICE_POLICIES).toEqual({
      transcription: "approval_required",
      translation: "approval_required",
      narration: "producers_and_editors",
    });
    expect(LanguageServiceKindSchema.safeParse("narration").success).toBe(
      false,
    );
  });
  it("exposes only a stable denial code and known decision", () => {
    for (const decision of PaidServiceDenialSchema.options) {
      const error = new PaidServiceNotAllowedError(decision);
      expect(error).toMatchObject({
        statusCode: 403,
        code: "paid_service_not_allowed",
        decision,
      });
      expect(
        ApiErrorSchema.safeParse({
          error: {
            code: error.code,
            message: error.message,
            retryable: false,
            decision,
          },
        }).success,
      ).toBe(true);
    }
    expect(PaidServiceDenialSchema.safeParse("allowed").success).toBe(false);
  });
  it("validates strict bounded updates", () => {
    for (const expectedVersion of [0, 1, 2147483647])
      expect(
        UpdatePaidServicePolicySchema.safeParse({
          policy: "off",
          expectedVersion,
        }).success,
      ).toBe(true);
    for (const expectedVersion of [-1, 0.5, 2147483648, "1"])
      expect(
        UpdatePaidServicePolicySchema.safeParse({
          policy: "off",
          expectedVersion,
        }).success,
      ).toBe(false);
    expect(
      UpdatePaidServicePolicySchema.safeParse({
        policy: "everyone",
        expectedVersion: 0,
      }).success,
    ).toBe(false);
    expect(
      UpdatePaidServicePolicySchema.safeParse({
        policy: "off",
        expectedVersion: 0,
        service: "translation",
      }).success,
    ).toBe(false);
  });
  it("requires each service once and disallows extra fields in read models", () => {
    const services = Object.entries(DEFAULT_PAID_SERVICE_POLICIES).map(
      ([service, policy]) => ({
        service,
        policy,
        version: 0,
        provider: null,
        forYou: "approval_required",
      }),
    );
    expect(
      ProjectPaidServicesSchema.safeParse({ services, canEdit: true }).success,
    ).toBe(true);
    expect(
      ProjectPaidServicesSchema.safeParse({
        services: [services[0], services[0], services[2]],
        canEdit: true,
      }).success,
    ).toBe(false);
    expect(
      ProjectPaidServicesSchema.safeParse({
        services,
        canEdit: true,
        spending: {},
      }).success,
    ).toBe(false);
    const project = {
      projectId: "12345678-1234-4234-8234-123456789abc",
      name: "Fixture",
      role: "viewer",
      services: services.map(({ service }) => ({
        service,
        forYou: "not_for_viewers",
      })),
    };
    expect(AccountPaidServicesSchema.safeParse([project]).success).toBe(true);
    expect(
      AccountPaidServicesSchema.safeParse([{ ...project, services }]).success,
    ).toBe(false);
    expect(
      AccountPaidServicesSchema.safeParse([
        {
          ...project,
          services: [
            project.services[0],
            project.services[0],
            project.services[2],
          ],
        },
      ]).success,
    ).toBe(false);
  });
});

describe.skipIf(!process.env.CLOUD_DATABASE_TEST_URL)(
  "paid-service CAS on independent PostgreSQL connections",
  () => {
    it("serializes first and later saves without touching other services", async () => {
      const { randomUUID } = await import("node:crypto");
      const { Pool } = await import("pg");
      const { createPostgresCloudDatabase, runCloudMigrations } =
        await import("@research-video/db-cloud");
      const { MemoryTranscriptObjectStore } =
        await import("@research-video/storage");
      const { SharedProjectCatalog } = await import("./index.ts");
      const connectionString = process.env.CLOUD_DATABASE_TEST_URL!;
      const url = new URL(connectionString);
      if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
        throw new Error("Use a disposable local PostgreSQL test database.");
      const schema = `paid_policy_${randomUUID().replaceAll("-", "")}`;
      const adminPool = new Pool({ connectionString });
      await adminPool.query(`CREATE SCHEMA ${schema}`);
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
        const owner = { userId: randomUUID(), externalSubject: "policy:owner" };
        const administrator = {
          userId: randomUUID(),
          externalSubject: "policy:admin",
        };
        const a = new SharedProjectCatalog(
          first,
          new MemoryTranscriptObjectStore(),
        );
        const b = new SharedProjectCatalog(
          second,
          new MemoryTranscriptObjectStore(),
        );
        await a.registerUser(owner, "Owner");
        await a.registerUser(administrator, "Administrator");
        const project = await a.createProject(owner, { name: "CAS fixture" });
        await confirmRightsBasis(a, owner, project.id);
        await first.query(
          "INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'administrator')",
          [project.id, administrator.userId],
        );
        for (const version of [0, 1]) {
          const outcomes = await Promise.allSettled([
            a.updateProjectPaidService(owner, project.id, "transcription", {
              policy: "off",
              expectedVersion: version,
            }),
            b.updateProjectPaidService(
              administrator,
              project.id,
              "transcription",
              { policy: "producers", expectedVersion: version },
            ),
          ]);
          const successes = outcomes.filter(
            (outcome) => outcome.status === "fulfilled",
          );
          const failures = outcomes.filter(
            (outcome) => outcome.status === "rejected",
          );
          expect(successes).toHaveLength(1);
          expect(failures).toHaveLength(1);
          expect(failures[0]!.reason).toMatchObject({ statusCode: 409 });
          const persisted = await a.getProjectPaidServices(owner, project.id);
          expect(
            persisted.services.find(
              (entry) => entry.service === "transcription",
            ),
          ).toMatchObject({
            policy: successes[0]!.value.policy,
            version: version + 1,
          });
          expect(
            persisted.services.find((entry) => entry.service === "translation")
              ?.version,
          ).toBe(0);
        }
        await Promise.all([
          a.updateProjectPaidService(owner, project.id, "translation", {
            policy: "producers",
            expectedVersion: 0,
          }),
          b.updateProjectPaidService(administrator, project.id, "narration", {
            policy: "off",
            expectedVersion: 0,
          }),
        ]);
        const persisted = await a.getProjectPaidServices(owner, project.id);
        expect(
          persisted.services.map(({ service, version }) => ({
            service,
            version,
          })),
        ).toEqual([
          { service: "transcription", version: 2 },
          { service: "translation", version: 1 },
          { service: "narration", version: 1 },
        ]);

        // Use a real catalog save and start, not a provider request. Hold the
        // save immediately before commit, then observe the second connection
        // waiting on the transaction lock before releasing the save.
        const {
          deterministicProviderOperationId,
          insertBatchProviderAuthority,
          LanguageServiceControlPlane,
        } = await import("./language-services.ts");
        const control = new LanguageServiceControlPlane(second);
        await control.synchronizeDeployedProviders([
          {
            id: "fixture-policy-translate",
            service: "translation",
            displayName: "Fixture translation",
            adapterContractVersion: 1,
            configurationRevision: "fixture-v1",
            capabilityRevision: "fixture-v1",
            supportedLanguages: [
              {
                language: "en",
                roles: ["source", "target"],
                supportsAutoDetection: false,
              },
            ],
            inputModes: ["text_segments"],
            disclosure: {
              version: 1,
              title: "Fixture",
              summary: "Synthetic text only.",
              dataCategories: ["transcript_text"],
              publishedAt: "2026-08-26T12:00:00.000Z",
            },
            pricing: {
              currency: "USD",
              unit: "characters",
              amountMicros: 1,
              quantity: 1,
              effectiveAt: "2026-08-26T12:00:00.000Z",
            },
            state: "enabled",
          },
        ]);
        await first.query(
          "UPDATE language_service_providers SET state='enabled' WHERE id='fixture-policy-translate'",
        );
        const providerId = "fixture-policy-translate";
        const estimatedQuantity = 150_000;
        const grantId = await insertBatchProviderAuthority(
          first,
          owner,
          project.id,
          {
            providerId,
            service: "translation",
            disclosureVersion: 1,
            consentAccepted: true,
          },
          new Date(),
          2 * estimatedQuantity,
        );
        const batchId = randomUUID();
        await first.query(
          `INSERT INTO transcription_batches
             (id,project_id,name,execution_location,created_by,translation_grant_id)
           VALUES ($1,$2,'CAS fixture','local',$3,$4)`,
          [batchId, project.id, owner.userId, grantId],
        );
        const [jobId, losingJobId] = [randomUUID(), randomUUID()];
        for (const id of [jobId, losingJobId]) {
          await first.query(
            `INSERT INTO jobs (id,project_id,kind,state,idempotency_key,attempt,payload)
             VALUES ($1,$2,'transcription','processing',$3,1,$4)`,
            [id, project.id, `policy:${id}`, JSON.stringify({ batchId })],
          );
        }
        const operationId = deterministicProviderOperationId(
          jobId,
          "translation",
          providerId,
        );
        const operation = {
          operationId,
          jobId,
          projectId: project.id,
          providerId,
          grantId,
          service: "translation" as const,
          attempt: 1,
          policySnapshot: {
            schemaVersion: 1,
            execution: "cloud",
            providerId,
            fallback: "local",
          },
          inputMode: "text_segments" as const,
          estimatedQuantity,
        };
        await control.checkProviderOperation(operation);
        let markWritten!: () => void;
        let releaseWrite!: () => void;
        const written = new Promise<void>((resolve) => {
          markWritten = resolve;
        });
        const released = new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
        const paused: CloudDatabase = {
          query: first.query.bind(first),
          execute: first.execute.bind(first),
          close: first.close.bind(first),
          transaction: (action, options) =>
            first.transaction(async () => {
              const result = await action();
              markWritten();
              await released;
              return result;
            }, options),
        };
        const writing = new SharedProjectCatalog(
          paused,
          new MemoryTranscriptObjectStore(),
        ).updateProjectPaidService(owner, project.id, "translation", {
          policy: "off",
          expectedVersion: 1,
        });
        let starting: Promise<unknown> | undefined;
        try {
          await Promise.race([
            written,
            writing.then(() => {
              throw new Error("Policy save committed before barrier");
            }),
          ]);
          starting = control.beginProviderOperation(operation).then(
            () => ({ state: "started" }),
            (error: unknown) => error,
          );
          let waiting = false;
          for (let i = 0; i < 100; i++) {
            const result = await adminPool.query(
              "SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'",
              [schema],
            );
            if (result.rowCount) {
              waiting = true;
              break;
            }
            await sleep(25);
          }
          expect(waiting).toBe(true);
        } finally {
          releaseWrite();
          await writing;
          if (starting) await starting;
        }
        expect(await starting).toMatchObject({
          code: "paid_service_not_allowed",
          decision: "off",
        });
        expect(
          (
            await first.query(
              "SELECT id FROM cloud_provider_operations WHERE id=$1",
              [operationId],
            )
          ).rows,
        ).toEqual([]);

        const { readSpending, updateMonthlyLimit } =
          await import("./paid-service-limit.ts");
        await a.updateProjectPaidService(owner, project.id, "translation", {
          policy: "producers",
          expectedVersion: 2,
        });
        const now = new Date();
        await updateMonthlyLimit(
          first,
          project.id,
          owner.userId,
          { limitMicros: 200_000, expectedVersion: 0 },
          now.toISOString(),
        );
        let markReserved!: () => void;
        let releaseReservation!: () => void;
        const reserved = new Promise<void>((resolve) => {
          markReserved = resolve;
        });
        const reservationReleased = new Promise<void>((resolve) => {
          releaseReservation = resolve;
        });
        const pausedStart: CloudDatabase = {
          query: first.query.bind(first),
          execute: first.execute.bind(first),
          close: first.close.bind(first),
          transaction: (action, options) =>
            first.transaction(async () => {
              const result = await action();
              markReserved();
              await reservationReleased;
              return result;
            }, options),
        };
        const winner = new LanguageServiceControlPlane(pausedStart);
        const losingId = deterministicProviderOperationId(
          losingJobId,
          "translation",
          providerId,
        );
        const winningStart = winner.beginProviderOperation(operation).then(
          () => ({ state: "started" }),
          (error: unknown) => error,
        );
        let losingStart: Promise<unknown> | undefined;
        try {
          await Promise.race([
            reserved,
            winningStart.then((result) => {
              throw new Error(
                "Reservation exited before barrier: " + String(result),
              );
            }),
          ]);
          losingStart = control
            .beginProviderOperation({
              ...operation,
              jobId: losingJobId,
              operationId: losingId,
            })
            .then(
              () => ({ state: "started" }),
              (error: unknown) => error,
            );
          let waiting = false;
          for (let i = 0; i < 100; i++) {
            const result = await adminPool.query(
              "SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'",
              [schema],
            );
            if (result.rowCount) {
              waiting = true;
              break;
            }
            await sleep(25);
          }
          expect(waiting).toBe(true);
        } finally {
          releaseReservation();
          await winningStart;
          if (losingStart) await losingStart;
        }
        expect(await winningStart).toEqual({ state: "started" });
        expect(await losingStart).toMatchObject({
          code: "monthly_limit_reached",
        });
        expect(
          (
            await first.query(
              "SELECT id FROM cloud_provider_operations WHERE project_id=$1",
              [project.id],
            )
          ).rows,
        ).toEqual([{ id: operationId }]);
        expect(
          (
            await first.query(
              "SELECT operation_id FROM cloud_provider_operation_attempts",
            )
          ).rows,
        ).toEqual([{ operation_id: operationId }]);
        expect(await readSpending(first, project.id, now)).toMatchObject({
          heldMicros: 150_000,
          spentMicros: 0,
        });
        await control.finishProviderOperation({
          operationId,
          attempt: 1,
          state: "succeeded",
          cleanup: "completed",
          quantity: 100_000,
        });
        expect(await readSpending(first, project.id, now)).toMatchObject({
          heldMicros: 0,
          spentMicros: 100_000,
        });
        await control.finishProviderOperation({
          operationId,
          attempt: 1,
          state: "succeeded",
          cleanup: "completed",
          quantity: 100_000,
        });
        expect(await readSpending(first, project.id, now)).toMatchObject({
          heldMicros: 0,
          spentMicros: 100_000,
        });
      } finally {
        await Promise.all([first.close(), second.close()]);
        await adminPool.query(`DROP SCHEMA ${schema} CASCADE`);
        await adminPool.end();
      }
    }, 60_000);
  },
);
