import { createHash, randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
  appendFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runSharedBackup, type HostSettings } from "./operations.ts";
import {
  runSharedMaintenanceDrain,
  type SharedMaintenanceOptions,
  type SharedTerminalDrain,
} from "./shared-maintenance-coordinator.ts";
import { backupSharedPilot } from "../pilot-data.ts";
import {
  createKeyFile,
  encryptFile,
  readKeyFile,
  decryptFile,
} from "./backup-crypto.ts";
import {
  SharedAdmissionGate,
  type AdmissionFence,
} from "./shared-admission-fence.ts";
import {
  AuthorityJournal,
  type MaintenanceStage,
} from "./authority-journal.ts";
import type { CanonicalAuthority } from "./shared-canonical-baseline.ts";

vi.mock("./shared-maintenance-coordinator.ts", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("./shared-maintenance-coordinator.ts")
  >()),
  runSharedMaintenanceDrain: vi.fn(),
}));
vi.mock("../pilot-data.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pilot-data.ts")>()),
  backupSharedPilot: vi.fn(),
}));
vi.mock("./backup-crypto.ts", { spy: true });

const digest = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
const authority: CanonicalAuthority = {
  projects: [],
  users: [],
  members: [],
  tombstones: [],
};
const checkpoint = {
  deployment: randomUUID(),
  sequence: 1,
  head: "a".repeat(64),
  ceiling: 20,
};
const refuse = async (): Promise<never> => {
  throw new Error("unexpected fake call");
};

async function fixture(
  scenario: "success" | "baseline-mismatch" | "artifact-corrupt",
) {
  vi.resetAllMocks();
  // Spy mocks restored to their original implementation by default.
  const actualCrypto =
    await vi.importActual<typeof import("./backup-crypto.ts")>(
      "./backup-crypto.ts",
    );
  vi.mocked(createKeyFile).mockImplementation(actualCrypto.createKeyFile);
  vi.mocked(readKeyFile).mockImplementation(actualCrypto.readKeyFile);
  vi.mocked(decryptFile).mockImplementation(actualCrypto.decryptFile);
  const root = await mkdtemp(join(tmpdir(), "shared-backup-operation-"));
  const home = join(root, "home"),
    destination = join(root, "destination"),
    objectRoot = join(root, "objects"),
    retainedPicturesRoot = join(root, "pictures"),
    keyFile = join(root, "key");
  try {
    for (const path of [home, destination, objectRoot, retainedPicturesRoot])
      await mkdir(path, { mode: 0o700 });
    await createKeyFile(keyFile);
    const fence: AdmissionFence = {
      format: 1,
      mode: "closed",
      deployment: checkpoint.deployment,
      epoch: 2,
      operation: randomUUID(),
      database: {
        systemIdentifier: "123",
        databaseOid: "456",
        databaseName: "synthetic",
      },
    };
    const drain: SharedTerminalDrain = {
      fence,
      processes: [],
      terminal: [],
      database: {
        deployment: fence.deployment,
        epoch: fence.epoch,
        operation: fence.operation,
        database: fence.database,
        roles: [],
        preparedTransactions: 0,
      },
    };
    const settings: HostSettings = {
      home,
      destination,
      objectRoot,
      keyFile,
      pgUrl: "synthetic",
      operatorPort: 1,
      publicPort: 2,
      metricsPort: 3,
    };
    const maintenance: SharedMaintenanceOptions = {
      home,
      gate: new SharedAdmissionGate(home),
      identity: fence,
      operation: fence.operation,
      jobs: {
        inspect: refuse,
        stopExact: refuse,
        assertStopped: refuse,
        isGone: refuse,
      },
      operatorLogin: "operator",
      connectOperator: refuse,
    };
    const journal = new AuthorityJournal({
      deployment: fence.deployment,
      primary: join(root, "primary"),
      independent: join(root, "independent"),
    });
    vi.spyOn(journal, "readMaintenanceStage").mockResolvedValue(undefined);
    const stageEvents: string[] = [];
    const manifest = {
      format: "VERA_SHARED_BACKUP_V1",
      authorityDigest: digest(JSON.stringify(authority)),
    };
    const manifestDigest = digest(JSON.stringify(manifest));
    const target = join(
      destination,
      "vera-shared-" + fence.operation + ".verabk",
    );
    vi.mocked(backupSharedPilot).mockImplementation(async (input) => {
      stageEvents.push("snapshot");
      expect(input.fence).toEqual(fence);
      expect(input.checkpoint).toEqual(checkpoint);
      await mkdir(input.destination, { mode: 0o700 });
      await writeFile(
        join(input.destination, "manifest.json"),
        JSON.stringify(manifest),
        { mode: 0o600 },
      );
      // This unit exercises the held-drain publication orchestration, not
      // the PG/asset capture adapter (covered by the separate real PG test).
      return { manifestDigest, manifest } as Awaited<
        ReturnType<typeof backupSharedPilot>
      >;
    });
    const recordStage = vi.fn(
      async (
        _journal: AuthorityJournal,
        stage: Omit<MaintenanceStage, "fence" | "format">,
      ) => {
        expect(stage.checkpoint).toEqual(checkpoint);
        expect(stage.manifestDigest).toBe(manifestDigest);
        if (stage.stage === "started")
          await expect(readFile(target)).rejects.toThrow();
        if (stage.stage === "verified")
          expect((await readFile(target)).subarray(0, 8).toString()).toBe(
            "VERABK01",
          );
        stageEvents.push(stage.stage);
      },
    );
    vi.mocked(runSharedMaintenanceDrain).mockImplementation(
      async (_options, work) => {
        stageEvents.push("held-drain");
        return work(drain, {
          reconcileOriginal: async () => ({
            ...checkpoint,
            pending: new Map(),
            records: [],
            committed: [],
          }),
          captureBaseline: async (_journal, _connect, actual) => {
            expect(actual).toBe(manifestDigest);
            stageEvents.push("baseline");
            return {
              format: 1,
              checkpoint,
              fence,
              manifestDigest,
              authority:
                scenario === "baseline-mismatch"
                  ? { ...authority, projects: [randomUUID()] }
                  : authority,
              mac: "b".repeat(64),
            };
          },
          verifyOriginalReceipts: async (
            _journal,
            _connect,
            actual,
            historical,
          ) => {
            expect(actual).toEqual(checkpoint);
            expect(historical?.manifestDigest).toBe(manifestDigest);
            stageEvents.push("original-verified");
            return {
              ...checkpoint,
              pending: new Map(),
              records: [],
              committed: [],
            };
          },
          recordStage,
        });
      },
    );
    vi.mocked(encryptFile).mockImplementation(
      async (source, output, key, chunkSize) => {
        expect(stageEvents.at(-1)).toBe("started");
        stageEvents.push("publish");
        await actualCrypto.encryptFile(source, output, key, chunkSize);
        if (scenario === "artifact-corrupt")
          await appendFile(output, Buffer.from("tampered"));
      },
    );
    const promise = runSharedBackup({
      settings,
      maintenance,
      journal,
      operatorUrl: "synthetic",
      connectMaintenance: refuse,
      retainedPicturesRoot,
      releases: { research: "c".repeat(40), authoring: "d".repeat(40) },
    });
    if (scenario === "success") {
      const result = await promise;
      expect(result.manifestDigest).toBe(manifestDigest);
      expect(result.encryptedDigest).toBe(digest(await readFile(target)));
      expect(stageEvents).toEqual([
        "held-drain",
        "snapshot",
        "baseline",
        "original-verified",
        "prepared",
        "started",
        "publish",
        "verified",
      ]);
    } else {
      await expect(promise).rejects.toThrow();
      expect(stageEvents).not.toContain("verified");
      if (scenario === "baseline-mismatch") {
        expect(stageEvents).toEqual(["held-drain", "snapshot", "baseline"]);
        await expect(readFile(target)).rejects.toThrow();
      } else {
        expect(stageEvents).toEqual([
          "held-drain",
          "snapshot",
          "baseline",
          "original-verified",
          "prepared",
          "started",
          "publish",
        ]);
        expect(await readFile(target)).toBeInstanceOf(Buffer);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
it("publishes and rereads an authenticated payload before recording verified", () =>
  fixture("success"));
it("refuses an independently signed authority baseline that differs from the captured snapshot", () =>
  fixture("baseline-mismatch"));
it("leaves a corrupt published artifact in started state, never verified or reopened", () =>
  fixture("artifact-corrupt"));
