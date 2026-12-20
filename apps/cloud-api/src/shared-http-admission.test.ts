import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyRequest, type FastifyReply } from "fastify";
import { expect, it } from "vitest";
import { SharedAdmissionGate } from "../../../scripts/pilot-host/shared-admission-fence.ts";
import { SharedProcessAdmission } from "../../../scripts/pilot-host/shared-process-admission.ts";
import { installSharedHttpAdmission } from "./shared-http-admission.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(
  run: (input: {
    app: ReturnType<typeof Fastify>;
    lifetime: SharedProcessAdmission;
    gate: SharedAdmissionGate;
    closeFence: () => ReturnType<SharedAdmissionGate["close"]>;
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "rs-http-fence-"));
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
  const initial = await gate.initializeClosed(identity, randomUUID());
  await gate.openVerified(initial, () => Promise.resolve("a".repeat(64)));
  const lifetime = await SharedProcessAdmission.start(
    gate,
    identity,
    "research",
  );
  const app = Fastify();
  installSharedHttpAdmission(app, lifetime);
  try {
    await run({
      app,
      lifetime,
      gate,
      closeFence: () => gate.close(identity, randomUUID()),
    });
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
}

it("admits before authentication and holds the lease after an early response until the handler finishes", async () => {
  await fixture(async ({ app, lifetime, gate, closeFence }) => {
    const sent = deferred();
    const work = deferred();
    let handlerRuns = 0;
    let authRuns = 0;
    app.addHook("onRequest", async () => {
      authRuns++;
    });
    app.get("/early", async (_request: FastifyRequest, reply: FastifyReply) => {
      handlerRuns++;
      reply.send({ accepted: true });
      await work.promise;
      sent.resolve();
    });
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(url + "/early");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ accepted: true });
    const closed = await closeFence();
    try {
      const denied = await fetch(url + "/early");
      expect(denied.status).toBe(503);
      expect(authRuns).toBe(1);
      expect(handlerRuns).toBe(1);
      // A successful response alone is not proof; the in-flight handler
      // is deliberately held after sending it.
      await expect(gate.assertDrained(closed)).rejects.toThrow();
      expect(await readdir(join(gate.root, "leases"))).toHaveLength(2);
    } finally {
      work.resolve();
      await sent.promise;
    }
    // Wait for the lease release to complete before stopping resources.
    await expect
      .poll(async () => {
        return (await readdir(join(gate.root, "leases"))).length;
      })
      .toBe(1);
    await lifetime.drain(() => app.close());
    await gate.assertDrained(closed);
  });
});

it("does not release the startup or request lease after client disconnect during work", async () => {
  await fixture(async ({ app, lifetime, gate, closeFence }) => {
    const entered = deferred();
    const work = deferred();
    const finished = deferred();
    const transportClosed = deferred();
    app.get("/held", async (_request: FastifyRequest, reply: FastifyReply) => {
      reply.raw.once("close", transportClosed.resolve);
      entered.resolve();
      await work.promise;
      finished.resolve();
      return { ok: true };
    });
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = request(url + "/held");
    client.on("error", () => {});
    client.end();
    await entered.promise;
    client.destroy();
    await transportClosed.promise;
    const closed = await closeFence();
    try {
      await expect(gate.assertDrained(closed)).rejects.toThrow();
    } finally {
      work.resolve();
      await finished.promise;
    }
    await expect(lifetime.drain(() => app.close())).rejects.toThrow();
    expect(await readdir(join(gate.root, "leases"))).toHaveLength(2);
    await expect(
      gate.openVerified(closed, () => Promise.resolve("b".repeat(64))),
    ).rejects.toThrow();
  });
});
