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

it("keeps serving after a client leaves, and holds the lease until its handler is done", async () => {
  await fixture(async ({ app, lifetime, gate, closeFence }) => {
    const entered = deferred();
    const work = deferred();
    const transportClosed = deferred();
    app.get("/held", async (_request: FastifyRequest, reply: FastifyReply) => {
      reply.raw.once("close", transportClosed.resolve);
      entered.resolve();
      await work.promise;
      return { ok: true };
    });
    app.get("/next", async () => ({ ok: true }));
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = request(url + "/held");
    client.on("error", () => {});
    client.end();
    await entered.promise;
    client.destroy();
    await transportClosed.promise;
    // Everyone else is still served while that abandoned work runs on.
    expect((await fetch(url + "/next")).status).toBe(200);
    const closed = await closeFence();
    const drained = lifetime.drain(() => lifetime.waitForIdle());
    await expect(gate.assertDrained(closed)).rejects.toThrow();
    work.resolve();
    await drained;
    await gate.assertDrained(closed);
  });
});

it("treats a server error as finished work", async () => {
  await fixture(async ({ app, lifetime, gate, closeFence }) => {
    app.get("/fail", async () => {
      throw new Error("synthetic");
    });
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    expect((await fetch(url + "/fail")).status).toBe(500);
    expect((await fetch(url + "/fail")).status).toBe(500);
    const closed = await closeFence();
    await lifetime.drain(() => app.close());
    await gate.assertDrained(closed);
  });
});

it("never runs a handler whose client left during sign-in checks", async () => {
  await fixture(async ({ app, lifetime, gate, closeFence }) => {
    const checking = deferred();
    const checked = deferred();
    const gone = deferred();
    let runs = 0;
    app.addHook(
      "onRequest",
      async (_request: FastifyRequest, reply: FastifyReply) => {
        reply.raw.once("close", gone.resolve);
        checking.resolve();
        await checked.promise;
      },
    );
    app.get("/late", async () => {
      runs++;
      return {};
    });
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = request(url + "/late");
    client.on("error", () => {});
    client.end();
    await checking.promise;
    client.destroy();
    await gone.promise;
    checked.resolve();
    const closed = await closeFence();
    await lifetime.drain(() => app.close());
    expect(runs).toBe(0);
    await gate.assertDrained(closed);
  });
});
