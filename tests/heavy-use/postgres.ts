import { Client } from "pg";
import type { PgSample } from "./report.ts";

export function postgresSampler(connectionString: string) {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 5_000,
    query_timeout: 5_000,
    application_name: "research-heavy-use-observer",
  });
  // An unexpected socket failure also rejects the next sample.
  client.on("error", (error) => console.error(error));
  return {
    connect: () => client.connect(),
    close: () => client.end(),
    async sample(): Promise<PgSample> {
      const { rows: queries } = await client.query<
        PgSample["queries"][number]
      >(`
        SELECT pid, extract(epoch FROM clock_timestamp() - query_start)::float8 * 1000 AS ms,
               query, state, wait_event_type, wait_event
        FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active'
        ORDER BY query_start LIMIT 10
      `);
      // pg_locks exposes waitstart but no acquisition time. For granted locks
      // the transaction's age is an upper bound, reported as such.
      const { rows: locks } = await client.query<PgSample["locks"][number]>(`
        SELECT a.pid, extract(epoch FROM clock_timestamp() -
                 CASE WHEN l.granted THEN a.xact_start ELSE l.waitstart END)::float8 * 1000 AS ms,
               l.locktype, l.mode, l.granted, l.relation::regclass::text AS relation,
               CASE WHEN l.granted THEN ARRAY[]::integer[] ELSE pg_blocking_pids(a.pid) END AS blockers,
               a.query
        FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()
          AND CASE WHEN l.granted THEN a.xact_start ELSE l.waitstart END IS NOT NULL
        ORDER BY l.granted, ms DESC LIMIT 20
      `);
      return { at: Date.now(), queries, locks };
    },
  };
}
