import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  SharedAdmissionGate,
  type AdmissionIdentity,
  type AdmissionLease,
} from "./shared-admission-fence.ts";
import { SharedProcessAdmission } from "./shared-process-admission.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(
  run: (
    gate: SharedAdmissionGate,
    identity: AdmissionIdentity,
  ) => Promise<void>,
) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "research-admit-"));
  const gate = new SharedAdmissionGate(root);
  const identity = {
    deployment: randomUUID(),
    epoch: 1,
    database: {
      systemIdentifier: "12345",
      databaseOid: "17890",
      databaseName: "synthetic",
    },
  };
  try {
    const initial = await gate.initializeClosed(identity, randomUUID());
    await gate.openVerified(initial, () => Promise.resolve("a".repeat(64)));
    await run(gate, identity);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it("holds startup and accepted worker work across CLOSED until resource shutdown", async () => {
  await fixture(async (gate, identity) => {
    const lifetime = await SharedProcessAdmission.start(
      gate,
      identity,
      "research",
    );
    const entered = deferred<void>();
    const done = deferred<string>();
    const job = lifetime.run("worker", async () => {
      entered.resolve();
      return done.promise;
    });
    await entered.promise;
    const closed = await gate.close(identity, randomUUID());
    const drain = lifetime.drain(async () => {
      await job;
    });
    await expect(gate.assertDrained(closed)).rejects.toThrow();
    await expect(lifetime.enter("http")).rejects.toThrow();
    done.resolve("complete");
    await expect(job).resolves.toBe("complete");
    await drain;
    await gate.assertDrained(closed);
  });
});

it("drain waits for pending acquisition and never starts work after local stop", async () => {
  await fixture(async (gate, identity) => {
    const acquired = deferred<AdmissionLease>();
    const lifetime = await SharedProcessAdmission.start(
      {
        admit: (id, service, boundary) =>
          boundary === "startup"
            ? gate.admit(id, service, boundary)
            : acquired.promise,
      },
      identity,
      "research",
    );
    const lease = await gate.admit(identity, "research", "worker");
    let ran = false;
    const work = lifetime.run("worker", () => {
      ran = true;
      return Promise.resolve();
    });
    const rejected = expect(work).rejects.toThrow();
    const closed = await gate.close(identity, randomUUID());
    const drain = lifetime.drain(() => Promise.resolve());
    await expect(gate.assertDrained(closed)).rejects.toThrow();
    acquired.resolve(lease);
    await rejected;
    await drain;
    expect(ran).toBe(false);
    await gate.assertDrained(closed);
  });
});

it("keeps serving after failed work, and drains once all of it has settled", async () => {
  await fixture(async (gate, identity) => {
    const lifetime = await SharedProcessAdmission.start(
      gate,
      identity,
      "research",
    );
    await expect(
      lifetime.run("materializer", () =>
        Promise.reject(new Error("database was busy")),
      ),
    ).rejects.toThrow("database was busy");
    expect(await lifetime.run("worker", () => Promise.resolve("next"))).toBe(
      "next",
    );
    // Work that has not settled still blocks, however long ago it began.
    const entered = deferred<void>();
    const held = deferred<string>();
    const work = lifetime.run("worker", () => {
      entered.resolve();
      return held.promise;
    });
    // Closing the gate refuses work that has not been admitted yet.
    await entered.promise;
    const closed = await gate.close(identity, randomUUID());
    const drained = lifetime.drain(() => lifetime.waitForIdle());
    await expect(gate.assertDrained(closed)).rejects.toThrow();
    held.resolve("done");
    await work;
    await drained;
    await gate.assertDrained(closed);
  });
});

it("retains startup after failed resource shutdown", async () => {
  await fixture(async (gate, identity) => {
    const lifetime = await SharedProcessAdmission.start(
      gate,
      identity,
      "broker",
    );
    const closed = await gate.close(identity, randomUUID());
    await expect(
      lifetime.drain(() => Promise.reject(new Error("pool failed"))),
    ).rejects.toThrow("pool failed");
    await expect(gate.assertDrained(closed)).rejects.toThrow();
  });
});

it("goes on claiming work after one job lost its lease or failed", async () => {
  await fixture(async (gate, identity) => {
    const { sharedClaimRunner } =
      await import("../../apps/worker/src/shared-worker-admission.ts");
    const lifetime = await SharedProcessAdmission.start(
      gate,
      identity,
      "research",
    );
    const outcomes = [
      () => Promise.resolve("lease-lost" as const),
      () => Promise.reject(new Error("job failed")),
      () => Promise.resolve("idle" as const),
    ];
    const runner = sharedClaimRunner<"lease-lost" | "idle">(
      { runOnce: () => outcomes.shift()!() },
      lifetime,
    );
    expect(await runner.runOnce()).toBe("lease-lost");
    await expect(runner.runOnce()).rejects.toThrow("job failed");
    expect(await runner.runOnce()).toBe("idle");
    const closed = await gate.close(identity, randomUUID());
    await lifetime.drain(() => Promise.resolve());
    await gate.assertDrained(closed);
  });
});

it("waits for terminal response work before closing the database pool", async () => {
  await fixture(async (gate, identity) => {
    const lifetime = await SharedProcessAdmission.start(
      gate,
      identity,
      "research",
    );
    const admitted = await lifetime.enter("http");
    const closed = await gate.close(identity, randomUUID());
    const waiting = deferred<void>();
    let poolClosed = false;
    const drain = lifetime.drain(async () => {
      waiting.resolve();
      await lifetime.waitForIdle();
      poolClosed = true;
    });
    await waiting.promise;
    expect(poolClosed).toBe(false);
    await expect(gate.assertDrained(closed)).rejects.toThrow();
    await admitted.complete();
    await drain;
    expect(poolClosed).toBe(true);
    await gate.assertDrained(closed);
  });
});

it("a failed idle deadline does not release startup or accepted work", async () => {
  await fixture(async (gate, identity) => {
    const lifetime = await SharedProcessAdmission.start(
      gate,
      identity,
      "research",
    );
    const admitted = await lifetime.enter("materializer");
    const closed = await gate.close(identity, randomUUID());
    await expect(
      lifetime.drain(() => lifetime.waitForIdle(0)),
    ).rejects.toThrow();
    await admitted.complete();
    await expect(gate.assertDrained(closed)).rejects.toThrow();
  });
});
