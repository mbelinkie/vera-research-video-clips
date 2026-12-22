// TL#1256: private host-side broker socket. The runtime receives only a
// selector, never DB credentials or receipts. Socket loss cannot erase an
// anchored intent. The host process owns shutdown and the private directory.
import { chmod, lstat, realpath } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  authorityFrame,
  authorityWireDeadlineMs,
  authorityWireMaxBytes,
  authorityWireRefusal,
} from "../../packages/catalog/src/authority-broker-client.ts";
import type { CatalogAuthorityBroker } from "../../packages/catalog/src/authority-writer.ts";
import { validExactIntent } from "./authority-receipts.ts";
import type { AuthorityBroker } from "./authority-broker.ts";
import type {
  AdmissionIdentity,
  SharedAdmissionGate,
} from "./shared-admission-fence.ts";
import { SharedProcessAdmission } from "./shared-process-admission.ts";

export async function listenAuthorityBroker(
  path: string,
  epoch: number,
  broker: CatalogAuthorityBroker,
  deadlineMs = authorityWireDeadlineMs,
): Promise<{ close(graceful?: boolean): Promise<void> }> {
  const dir = dirname(path);
  if (
    !isAbsolute(path) ||
    resolve(path) !== path ||
    (await realpath(dir)) !== dir
  )
    throw authorityWireRefusal();
  const stat = await lstat(dir);
  if (
    !stat.isDirectory() ||
    (stat.mode & 0o777) !== 0o700 ||
    stat.uid !== process.getuid?.()
  )
    throw authorityWireRefusal();
  // Never remove a pre-existing path or another owner's stale socket.
  try {
    await lstat(path);
    throw authorityWireRefusal();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  let draining = false;
  const active = new Set<Socket>();
  const outstanding = new Set<Promise<void>>();
  const server = createServer((socket) => {
    active.add(socket);
    let buffer = Buffer.alloc(0);
    let op: string | undefined;
    let busy = false;
    let ended = false;
    let terminal = false;
    const track = (task: Promise<void>) => {
      outstanding.add(task);
      void task.finally(() => outstanding.delete(task)).catch(() => {});
    };
    const reconcile = async () => {
      if (!op || terminal) return;
      terminal = true;
      try {
        await broker.writerFailed(op);
      } catch {
        /* retain broker failure/fence */
      }
    };
    const terminate = () => {
      ended = true;
      socket.destroy();
      if (!busy) track(reconcile());
    };
    const deadline = setTimeout(terminate, deadlineMs);
    deadline.unref();
    socket.on("error", terminate);
    socket.on("close", () => {
      clearTimeout(deadline);
      active.delete(socket);
      terminate();
    });
    socket.on("data", (chunk) => {
      if (
        ended ||
        busy ||
        terminal ||
        !Buffer.isBuffer(chunk) ||
        buffer.length + chunk.length > authorityWireMaxBytes
      )
        return terminate();
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf(10);
      if (end < 0) return;
      if (end !== buffer.length - 1) return terminate();
      let request: Record<string, unknown>;
      try {
        request = JSON.parse(buffer.toString("utf8", 0, end));
        if (!request || typeof request !== "object") return terminate();
      } catch {
        return terminate();
      }
      buffer = Buffer.alloc(0);
      busy = true;
      track(
        (async () => {
          try {
            if (
              !op &&
              !draining &&
              request.kind === "begin" &&
              Object.keys(request).sort().join(",") === "actions,kind"
            ) {
              const intent = {
                kind: "exact-actions",
                epoch,
                actions: request.actions,
              };
              if (!validExactIntent(intent)) throw authorityWireRefusal();
              op = await broker.begin(intent.actions);
              if (!ended)
                socket.write(authorityFrame({ kind: "prepared", op }));
            } else if (
              op &&
              request.op === op &&
              Object.keys(request).sort().join(",") === "kind,op"
            ) {
              if (request.kind === "complete") {
                // complete independently verifies actual committed DB receipts.
                await broker.complete(op);
                terminal = true;
                if (!ended) socket.end(authorityFrame({ kind: "done", op }));
              } else if (request.kind === "failed") {
                await reconcile();
                socket.destroy(); // refusal, never positive acknowledgment
              } else throw authorityWireRefusal();
            } else throw authorityWireRefusal();
          } catch {
            terminate();
          } finally {
            busy = false;
            if (ended) await reconcile();
          }
        })(),
      );
    });
  });
  server.maxConnections = 64;
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(path, () => {
      server.removeListener("error", fail);
      ok();
    });
  });
  try {
    await chmod(path, 0o600);
  } catch (error) {
    for (const socket of active) socket.destroy();
    server.close();
    throw error;
  }
  return {
    async close(graceful = false) {
      draining = true;
      const closed = new Promise<void>((ok, fail) =>
        server.close((error) => (error ? fail(error) : ok())),
      );
      if (!graceful) for (const socket of active) socket.destroy();
      // Accepted selectors may finish while CLOSED; existing idle sockets
      // cannot begin a new operation and have the same bounded deadline.
      await closed;
      // Closing a socket during begin still waits for its returned selector
      // and closes the operation; no success receipt from disconnect.
      while (outstanding.size) await Promise.allSettled([...outstanding]);
    },
  };
}

/** Trusted shared-mode entrypoint. No startup lease is released on an
 * ambiguous bind failure or failed broker shutdown. The broker's own
 * operation admission remains the unique cross-service denial barrier. */
export async function listenSharedAuthorityBroker(
  path: string,
  identity: AdmissionIdentity,
  gate: SharedAdmissionGate,
  broker: AuthorityBroker,
  closeDatabase: () => Promise<void>,
  deadlineMs = authorityWireDeadlineMs,
): Promise<{ close(): Promise<void> }> {
  const lifetime = await SharedProcessAdmission.start(gate, identity, "broker");
  const listener = await listenAuthorityBroker(
    path,
    identity.epoch,
    broker,
    deadlineMs,
  );
  return {
    close: () =>
      lifetime.drain(async () => {
        await listener.close(true);
        await closeDatabase();
        broker.assertDrained();
      }),
  };
}
