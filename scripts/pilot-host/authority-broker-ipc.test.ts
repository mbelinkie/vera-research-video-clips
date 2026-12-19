import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  AuthorityWire,
  localAuthorityBrokerClient,
} from "../../packages/catalog/src/authority-broker-client.ts";
import type {
  CatalogAuthorityBroker,
  ExactAuthorityAction,
} from "../../packages/catalog/src/authority-writer.ts";
import { listenAuthorityBroker } from "./authority-broker-ipc.ts";

const op = randomUUID();
const actions: ExactAuthorityAction[] = [
  {
    kind: "member-remove",
    project: randomUUID(),
    user: randomUUID(),
    generation: 3,
    priorRole: "editor",
  },
];

async function fixture(
  run: (path: string, events: string[]) => Promise<void>,
  deadline = 500,
) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "v1256-"));
  const path = join(dir, "broker.sock");
  const events: string[] = [];
  const broker: CatalogAuthorityBroker = {
    async begin(value) {
      expect(value).toEqual(actions);
      events.push("begin");
      return op;
    },
    async complete(value) {
      expect(value).toBe(op);
      events.push("complete");
    },
    async writerFailed(value) {
      expect(value).toBe(op);
      events.push("failed");
      throw new Error("closed");
    },
  };
  const host = await listenAuthorityBroker(path, 1, broker, deadline);
  try {
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await run(path, events);
  } finally {
    await host.close();
    await rm(dir, { recursive: true, force: true });
  }
}

it("returns only a selector and binds completion to its original socket", async () => {
  await fixture(async (path, events) => {
    const client = localAuthorityBrokerClient(path);
    expect(await client.begin(actions)).toBe(op);
    const impostor = new AuthorityWire(createConnection(path));
    await expect(impostor.exchange({ kind: "complete", op })).rejects.toThrow();
    impostor.destroy();
    expect(events).toEqual(["begin"]);
    await client.complete(op);
    await expect(client.complete(op)).rejects.toThrow();
    expect(events).toEqual(["begin", "complete"]);
  });
});

it("reconciles a disconnected or timed-out writer without acknowledging it", async () => {
  for (const disconnect of [true, false]) {
    await fixture(async (path, events) => {
      const wire = new AuthorityWire(createConnection(path));
      expect(await wire.exchange({ kind: "begin", actions })).toEqual({
        kind: "prepared",
        op,
      });
      if (disconnect) wire.destroy();
      await expect.poll(() => events).toEqual(["begin", "failed"]);
      wire.destroy();
    });
  }
});

it("refuses an invalid frame before begin", async () => {
  await fixture(async (path, events) => {
    const wire = new AuthorityWire(createConnection(path));
    await expect(
      wire.exchange({ kind: "begin", actions: [], sql: "ignored" }),
    ).rejects.toThrow();
    expect(events).toEqual([]);
    wire.destroy();
  });
});

it("never overwrites a preexisting socket path", async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "v1256-"));
  try {
    const path = join(dir, "broker.sock");
    await writeFile(path, "existing");
    const broker: CatalogAuthorityBroker = {
      async begin() {
        throw new Error("must not run");
      },
      async complete() {
        throw new Error("must not run");
      },
      async writerFailed() {
        throw new Error("must not run");
      },
    };
    await expect(listenAuthorityBroker(path, 1, broker)).rejects.toThrow();
    expect((await stat(path)).isFile()).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
