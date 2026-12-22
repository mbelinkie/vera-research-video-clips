import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runSharedHistoricalStage, type HostSettings } from "./operations.ts";
import {
  runSharedMaintenanceDrain,
  type SharedMaintenanceOptions,
  type SharedTerminalDrain,
} from "./shared-maintenance-coordinator.ts";
import {
  withVerifiedHistoricalArchive,
  type HistoricalSharedManifest,
} from "./shared-historical-archive.ts";
import {
  restoreSharedPilotCandidate,
  verifySharedPilotCandidate,
} from "../pilot-data.ts";
import { createKeyFile } from "./backup-crypto.ts";
import {
  SharedAdmissionGate,
  type AdmissionFence,
} from "./shared-admission-fence.ts";
import {
  AuthorityJournal,
  type MaintenanceStage,
  type JournalCheckpoint,
  type AuthenticatedBaseline,
} from "./authority-journal.ts";
import type { ReconciliationInput } from "./authority-reconciliation.ts";

vi.mock("./shared-maintenance-coordinator.ts", async (original) => ({
  ...(await original<typeof import("./shared-maintenance-coordinator.ts")>()),
  runSharedMaintenanceDrain: vi.fn(),
}));
vi.mock("./shared-historical-archive.ts", async (original) => ({
  ...(await original<typeof import("./shared-historical-archive.ts")>()),
  withVerifiedHistoricalArchive: vi.fn(),
}));
vi.mock("../pilot-data.ts", async (original) => ({
  ...(await original<typeof import("../pilot-data.ts")>()),
  restoreSharedPilotCandidate: vi.fn(),
  verifySharedPilotCandidate: vi.fn(),
}));

it.each(["restore", "update", "rollback"] as const)(
  "%s requires original proof before writing and only reverifies started/verified stages",
  async (kind) => {
    vi.resetAllMocks();
    const root = await mkdtemp(join(tmpdir(), "historical-operation-"));
    try {
      const home = join(root, "home"),
        destination = join(root, "destination"),
        objectRoot = join(root, "objects"),
        retainedPicturesRoot = join(root, "pictures"),
        keyFile = join(root, "key");
      for (const path of [home, destination, objectRoot, retainedPicturesRoot])
        await mkdir(path, { mode: 0o700 });
      await createKeyFile(keyFile);
      const deployment = randomUUID();
      const fence: AdmissionFence = {
        format: 1,
        mode: "closed",
        deployment,
        epoch: 3,
        operation: randomUUID(),
        database: {
          systemIdentifier: "123",
          databaseOid: "456",
          databaseName: "synthetic",
        },
      };
      // An update copies the backup it took inside its own fence; a restore
      // or rollback must name another operation's.
      const sourceFence: AdmissionFence =
        kind === "update"
          ? fence
          : { ...fence, epoch: 2, operation: randomUUID() };
      const checkpoint = {
        deployment,
        sequence: 2,
        head: "a".repeat(64),
        ceiling: 100,
      };
      const manifestDigest = "b".repeat(64);
      const approved = {
        roleAclDigest: "c".repeat(64),
        schemaDigest: "d".repeat(64),
      };
      const manifest = {
        fence: sourceFence,
        checkpoint,
        ...approved,
      } as HistoricalSharedManifest;
      const signed = {
        format: 1 as const,
        fence: sourceFence,
        checkpoint,
        manifestDigest,
        authority: { projects: [], users: [], members: [], tombstones: [] },
        mac: "e".repeat(64),
      };
      const latest = {
        ...checkpoint,
        pending: new Map(),
        committed: [],
        records: [],
      };
      const drain: SharedTerminalDrain = {
        fence,
        processes: [],
        terminal: [],
        database: {
          deployment,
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
      const refuse = async (): Promise<never> => {
        throw new Error("unexpected fake call");
      };
      const maintenance: SharedMaintenanceOptions = {
        home,
        gate: new SharedAdmissionGate(home),
        identity: { ...fence, epoch: 2 },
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
        primary: join(root, "primary"),
        independent: join(root, "independent"),
        deployment,
      });
      let recorded: MaintenanceStage | undefined;
      vi.spyOn(journal, "readMaintenanceStage").mockImplementation(
        async (op, stageKind) => {
          expect(op).toBe(fence.operation);
          expect(stageKind).toBe(kind);
          return recorded;
        },
      );
      const verifyOriginalReceipts = vi.fn(
        async (
          _journal: AuthorityJournal,
          _connect: ReconciliationInput["connectMaintenance"],
          snapshot: JournalCheckpoint,
          historical?: {
            signed: AuthenticatedBaseline;
            manifestDigest: string;
          },
        ) => {
          expect(snapshot).toEqual(checkpoint);
          expect(historical).toEqual({ signed, manifestDigest });
          return latest;
        },
      );
      const recordStage = vi.fn(
        async (
          _journal: AuthorityJournal,
          stage: Omit<MaintenanceStage, "format" | "fence">,
        ) => {
          recorded = { ...stage, fence, format: 1 };
        },
      );
      vi.mocked(runSharedMaintenanceDrain).mockImplementation(
        async (_options, work) =>
          work(drain, {
            reconcileOriginal: async () => latest,
            verifyOriginalReceipts,
            captureBaseline: refuse,
            recordStage,
          }),
      );
      vi.mocked(withVerifiedHistoricalArchive).mockImplementation(
        async (_input, work) =>
          work({
            root: join(root, "extracted"),
            manifest,
            manifestDigest,
            signed,
          }),
      );
      vi.mocked(restoreSharedPilotCandidate).mockResolvedValue(undefined);
      vi.mocked(verifySharedPilotCandidate).mockResolvedValue("f".repeat(64));
      const input = {
        kind,
        settings,
        maintenance,
        journal,
        connectMaintenance: refuse,
        sourceOperation: sourceFence.operation,
        candidateDatabase: {
          systemIdentifier: "123",
          databaseOid: "789",
          databaseName: "vera50_test_candidate",
        },
        candidateOperatorUrl: "synthetic",
        retainedPicturesRoot,
        approved,
      };
      await expect(
        runSharedHistoricalStage({
          ...input,
          sourceOperation: kind === "update" ? randomUUID() : fence.operation,
        }),
      ).rejects.toThrow();
      expect(verifyOriginalReceipts).not.toHaveBeenCalled();
      // The backup names another database than the one running, and nothing
      // records how the running one was opened: refuse before comparing.
      if (kind !== "update") {
        const { database } = sourceFence;
        manifest.fence = {
          ...sourceFence,
          database: { ...database, databaseOid: "457" },
        };
        await expect(runSharedHistoricalStage(input)).rejects.toThrow();
        expect(verifyOriginalReceipts).not.toHaveBeenCalled();
        manifest.fence = sourceFence;
      }
      verifyOriginalReceipts.mockRejectedValueOnce(
        new Error("original receipt mismatch"),
      );
      await expect(runSharedHistoricalStage(input)).rejects.toThrow(
        "original receipt mismatch",
      );
      expect(restoreSharedPilotCandidate).not.toHaveBeenCalled();
      expect(recordStage).not.toHaveBeenCalled();
      vi.mocked(verifySharedPilotCandidate).mockRejectedValueOnce(
        new Error("uncertain restore"),
      );
      await expect(runSharedHistoricalStage(input)).rejects.toThrow(
        "uncertain restore",
      );
      expect(recorded?.stage).toBe("started");
      expect(restoreSharedPilotCandidate).toHaveBeenCalledTimes(1);
      const recovered = await runSharedHistoricalStage(input);
      expect(recovered.closed).toBe(true);
      expect(recorded?.stage).toBe("verified");
      expect(restoreSharedPilotCandidate).toHaveBeenCalledTimes(1);
      expect(await runSharedHistoricalStage(input)).toEqual(recovered);
      expect(restoreSharedPilotCandidate).toHaveBeenCalledTimes(1);
      vi.mocked(verifySharedPilotCandidate).mockResolvedValueOnce(
        "0".repeat(64),
      );
      await expect(runSharedHistoricalStage(input)).rejects.toThrow();
      expect(restoreSharedPilotCandidate).toHaveBeenCalledTimes(1);
      expect(recordStage.mock.calls.map(([, stage]) => stage.stage)).toEqual([
        "prepared",
        "started",
        "verified",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
