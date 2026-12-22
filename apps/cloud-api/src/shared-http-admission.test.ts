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

const leases = async (gate: SharedAdmissionGate) =>
  (await readdir(join(gate.root, "leases"))).length;

it("holds a disconnected request until its handler finishes, then drains and reopens", async () => {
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
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = request(url + "/held");
    client.on("error", () => {});
    client.end();
    await entered.promise;
    client.destroy();
    await transportClosed.promise;
    const closed = await closeFence();
    // The client is gone but the handler may still be writing.
    await expect(gate.assertDrained(closed)).rejects.toThrow();
    expect(await leases(gate)).toBe(2);
    work.resolve();
    await expect.poll(() => leases(gate)).toBe(1);
    await lifetime.drain(() => app.close());
    await gate.assertDrained(closed);
    await gate.openVerified(closed, () => Promise.resolve("b".repeat(64)));
  });
});

it("refuses the drain while a disconnected handler never finishes", async () => {
  await fixture(async ({ app, lifetime, gate, closeFence }) => {
    const entered = deferred();
    const work = deferred();
    app.post("/stuck", async () => {
      entered.resolve();
      await work.promise;
      return { ok: true };
    });
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = request(url + "/stuck", { method: "POST" });
    client.on("error", () => {});
    client.end();
    await entered.promise;
    client.destroy();
    const closed = await closeFence();
    try {
      await expect(
        lifetime.drain(() => lifetime.waitForIdle(50)),
      ).rejects.toThrow();
      expect(await leases(gate)).toBe(2);
      await expect(
        gate.openVerified(closed, () => Promise.resolve("b".repeat(64))),
      ).rejects.toThrow();
    } finally {
      work.resolve();
    }
  });
});

it.each(["/audio", "/refused"])(
  "keeps serving after a read of %s is cancelled before its handler starts",
  async (path) => {
    await fixture(async ({ app, lifetime, gate, closeFence }) => {
      const authenticating = deferred();
      const authenticated = deferred();
      const transportClosed = deferred();
      app.addHook(
        "onRequest",
        async (request: FastifyRequest, reply: FastifyReply) => {
          if (request.url === "/ok") return;
          reply.raw.once("close", transportClosed.resolve);
          authenticating.resolve();
          await authenticated.promise;
          if (request.url === "/refused") throw new Error("synthetic refusal");
        },
      );
      for (const route of ["/audio", "/refused", "/ok"])
        app.get(route, async () => ({ ok: true }));
      const url = await app.listen({ host: "127.0.0.1", port: 0 });
      const client = request(url + path);
      client.on("error", () => {});
      client.end();
      await authenticating.promise;
      client.destroy();
      await transportClosed.promise;
      // Authentication may still be working, so the lease is still held.
      expect(await leases(gate)).toBe(2);
      authenticated.resolve();
      await expect.poll(() => leases(gate)).toBe(1);
      const next = await fetch(url + "/ok");
      expect(next.status).toBe(200);
      await next.text();
      const closed = await closeFence();
      await lifetime.drain(() => app.close());
      await gate.assertDrained(closed);
    });
  },
);

it("keeps serving after an upload is cancelled halfway through its body", async () => {
  await fixture(async ({ app, lifetime, gate, closeFence }) => {
    let handlerRuns = 0;
    const admitted = deferred();
    app.addHook("onRequest", async () => admitted.resolve());
    app.post("/upload", async () => {
      handlerRuns++;
      return { ok: true };
    });
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = request(url + "/upload", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": 100 },
    });
    client.on("error", () => {});
    client.write('{"half":');
    await admitted.promise;
    client.destroy();
    await expect.poll(() => leases(gate)).toBe(1);
    expect(handlerRuns).toBe(0);
    const next = await fetch(url + "/upload", { method: "POST" });
    expect(next.status).toBe(200);
    await next.text();
    const closed = await closeFence();
    await lifetime.drain(() => app.close());
    await gate.assertDrained(closed);
  });
});

it.each([
  ["half-sent", 100],
  ["fully sent", 12],
])(
  "releases a %s upload cancelled while sign-in is still being checked",
  async (_name, length) => {
    await fixture(async ({ app, lifetime, gate, closeFence }) => {
      const authenticating = deferred();
      const authenticated = deferred();
      const transportClosed = deferred();
      let handlerRuns = 0;
      app.addHook(
        "onRequest",
        async (_request: FastifyRequest, reply: FastifyReply) => {
          reply.raw.once("close", transportClosed.resolve);
          authenticating.resolve();
          await authenticated.promise;
        },
      );
      app.post("/upload", async () => {
        handlerRuns++;
        return { ok: true };
      });
      const url = await app.listen({ host: "127.0.0.1", port: 0 });
      const client = request(url + "/upload", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": length,
        },
      });
      client.on("error", () => {});
      client.write('{"half":123}');
      await authenticating.promise;
      client.destroy();
      await transportClosed.promise;
      expect(await leases(gate)).toBe(2);
      authenticated.resolve();
      await expect.poll(() => leases(gate)).toBe(1);
      expect(handlerRuns).toBe(0);
      const next = await fetch(url + "/upload", { method: "POST" });
      expect(next.status).toBe(200);
      await next.text();
      const closed = await closeFence();
      await lifetime.drain(() => app.close());
      await gate.assertDrained(closed);
    });
  },
);

it("releases a finished request that answered 500, keeps serving, then drains", async () => {
  await fixture(async ({ app, lifetime, gate, closeFence }) => {
    app.get("/broken", async () => {
      throw new Error("synthetic failure");
    });
    app.get("/ok", async () => ({ ok: true }));
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    for (const [path, status] of [
      ["/broken", 500],
      ["/ok", 200],
    ] as const) {
      const response = await fetch(url + path);
      expect(response.status).toBe(status);
      await response.text();
      await expect.poll(() => leases(gate)).toBe(1);
    }
    const closed = await closeFence();
    await lifetime.drain(() => app.close());
    await gate.assertDrained(closed);
    await gate.openVerified(closed, () => Promise.resolve("b".repeat(64)));
  });
});
