import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  SharedAdmissionGate,
  type AdmissionIdentity,
} from "./shared-admission-fence.ts";

it("closes admission atomically across services and refuses incomplete or uncertain promotion", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "shared-fence-"));
  try {
    const research = new SharedAdmissionGate(root);
    const authoring = new SharedAdmissionGate(root);
    const identity: AdmissionIdentity = {
      deployment: randomUUID(),
      database: {
        systemIdentifier: "76543212345",
        databaseOid: "17890",
        databaseName: "synthetic",
      },
      epoch: 1,
    };
    await expect(
      authoring.admit(identity, "authoring", "startup"),
    ).rejects.toThrow();
    const initial = await research.initializeClosed(identity, randomUUID());
    await expect(
      authoring.admit(identity, "authoring", "startup"),
    ).rejects.toThrow();
    await expect(
      research.openVerified(initial, () =>
        Promise.reject(new Error("failed candidate")),
      ),
    ).rejects.toThrow("failed candidate");
    await expect(
      research.admit(identity, "research", "http"),
    ).rejects.toThrow();
    await research.openVerified(initial, () => Promise.resolve("a".repeat(64)));
    const broker = await research.admit(identity, "broker", "broker");
    await expect(
      authoring.admit(identity, "authoring", "http"),
    ).rejects.toThrow();
    await expect(
      research.admit(identity, "research", "worker"),
    ).rejects.toThrow();
    await expect(
      new SharedAdmissionGate(root).admit(identity, "broker", "broker"),
    ).rejects.toThrow();
    await broker.release();
    const [worker, socket] = await Promise.all([
      research.admit(identity, "research", "worker"),
      authoring.admit(identity, "authoring", "socket"),
    ]);
    await expect(
      authoring.admit(
        {
          ...identity,
          database: { ...identity.database, databaseOid: "17891" },
        },
        "authoring",
        "http",
      ),
    ).rejects.toThrow();
    const operation = randomUUID();
    const closed = await research.close(identity, operation);
    expect(closed.epoch).toBe(2);
    expect(await research.close(identity, operation)).toEqual(closed);
    await expect(
      research.admit(identity, "research", "worker"),
    ).rejects.toThrow();
    await expect(
      authoring.admit({ ...identity, epoch: 2 }, "authoring", "agent"),
    ).rejects.toThrow();
    await expect(research.assertDrained(closed)).rejects.toThrow();
    await worker.release();
    await expect(research.assertDrained(closed)).rejects.toThrow();
    await socket.release();
    await research.assertDrained(closed);
    await expect(
      research.openVerified(closed, () => Promise.resolve("invalid")),
    ).rejects.toThrow();
    await research.openVerified(closed, () => Promise.resolve("b".repeat(64)));
    await expect(
      authoring.admit(identity, "authoring", "socket"),
    ).rejects.toThrow();
    const lease = await authoring.admit(
      { ...identity, epoch: 2 },
      "authoring",
      "http",
    );
    await lease.release();
    const statePath = join(root, "fence.json");
    const bytes = await readFile(statePath);
    await writeFile(statePath, "invalid JSON", { mode: 0o600 });
    await expect(
      authoring.admit({ ...identity, epoch: 2 }, "authoring", "http"),
    ).rejects.toThrow();
    await writeFile(statePath, bytes, { mode: 0o600 });
    await mkdir(join(root, "gate.lock"), { mode: 0o700 });
    await expect(
      research.admit({ ...identity, epoch: 2 }, "research", "http"),
    ).rejects.toThrow();
    await rm(join(root, "gate.lock"), { recursive: true });
    const next = await research.close({ ...identity, epoch: 2 }, randomUUID());
    await writeFile(join(root, "leases", "orphan"), "uncertain", {
      mode: 0o600,
    });
    await expect(research.assertDrained(next)).rejects.toThrow();
    await expect(
      research.openVerified(next, () => Promise.resolve("c".repeat(64))),
    ).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

it("gives web requests and background work a slot without forcing the disk, and clears one torn by a power cut", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "shared-fence-"));
  const handle = await open(root);
  const proto = Object.getPrototypeOf(handle) as { sync(): Promise<void> };
  await handle.close();
  const sync = vi.spyOn(proto, "sync");
  try {
    const gate = new SharedAdmissionGate(root);
    const identity: AdmissionIdentity = {
      deployment: randomUUID(),
      database: {
        systemIdentifier: "76543212345",
        databaseOid: "17890",
        databaseName: "synthetic",
      },
      epoch: 1,
    };
    const initial = await gate.initializeClosed(identity, randomUUID());
    await gate.openVerified(initial, () => Promise.resolve("a".repeat(64)));
    sync.mockClear();
    for (const work of ["http", "materializer", "worker"] as const) {
      const short = await gate.admit(identity, "research", work);
      await short.release();
    }
    expect(sync).not.toHaveBeenCalled();
    const startup = await gate.admit(identity, "research", "startup");
    expect(sync).toHaveBeenCalled();
    await startup.release();

    // Written today: damaged, so closing refuses. Older than this start of the
    // Mac: its request died in the power cut.
    const torn = join(root, "leases", randomUUID() + ".json");
    await writeFile(torn, "", { mode: 0o600 });
    await expect(gate.close(identity, randomUUID())).rejects.toThrow();
    await rm(join(root, "gate.lock"), { recursive: true, force: true });
    await utimes(torn, new Date(1000), new Date(1000));
    const closed = await gate.close(identity, randomUUID());
    await gate.retireDeadLeases(closed, [], () => Promise.resolve(true));
    await gate.assertDrained(closed);
  } finally {
    sync.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);
