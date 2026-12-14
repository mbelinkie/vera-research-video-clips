import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "pg";
import { pilotBackupGateIsActive } from "../../packages/db-cloud/src/maintenance.ts";

// Scope the advisory lock to this PostgreSQL database. The API already has
// its own in-flight counter. A separate LaunchAgent cannot share that counter.
const workerWrites = 270_050_001;

export async function drainPilotWorker(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '30s'");
    await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [
      workerWrites,
    ]);
  } finally {
    await client.query("ROLLBACK").finally(() => client.release());
  }
}

// Backup creates the filesystem barrier before draining existing writers.
// Recheck it *after* locking to cover a backup starting between poll and lock.
// Downloads, recognition and alignment run outside these short sections.
export async function withPilotWorkerWrite<T>(
  pool: Pool,
  objectRoot: string,
  write: () => Promise<T>,
): Promise<T> {
  for (;;) {
    while (await pilotBackupGateIsActive(objectRoot)) await delay(500);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock_shared($1::bigint)", [
        workerWrites,
      ]);
      if (!(await pilotBackupGateIsActive(objectRoot))) return await write();
    } finally {
      // This transaction only owns the lock. Catalog mutations own their
      // actual transactions and may have committed before this point.
      await client.query("ROLLBACK").finally(() => client.release());
    }
  }
}
