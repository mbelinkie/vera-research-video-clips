// TL#1256: the catalog sends only canonical, locked before-values to a
// separately hosted authority broker. It never receives broker credentials
// or treats its own transaction result as an authoritative journal receipt.
import type { CloudDatabase } from "@research-video/db-cloud";

type Role = "owner" | "administrator" | "editor" | "researcher" | "viewer";
type Member = {
  project: string;
  user: string;
  generation: number;
  priorRole: Role;
};
export type ExactAuthorityAction =
  | (Member & { kind: "member-remove" })
  | (Member & { kind: "member-role"; nextRole: Role })
  | {
      kind: "user-disable" | "user-delete";
      user: string;
      generation: number;
      priorDisabled: boolean;
    };

export interface CatalogAuthorityBroker {
  begin(actions: ExactAuthorityAction[]): Promise<string>;
  complete(op: string): Promise<void>;
  writerFailed(op: string): Promise<void>;
}
export type PrepareAuthorityDeny = (
  actions: ExactAuthorityAction[],
) => Promise<void>;

/** The callback acquires canonical catalog locks before calling prepare and
 * must do so before allocator/tombstone DML. It may prepare one complete set.
 * Completion runs only after the database transaction returns from COMMIT,
 * not from inside its callback. A failed/uncertain commit is never success;
 * the broker must close admissions and retain the pending intent.
 */
export async function withAuthorityWriter<Result>(
  database: CloudDatabase,
  broker: CatalogAuthorityBroker | undefined,
  action: (prepare: PrepareAuthorityDeny) => Promise<Result>,
): Promise<Result> {
  if (!broker) return database.transaction(() => action(async () => undefined));
  let op: string | undefined;
  let prepared = false;
  let result: Result;
  try {
    result = await database.transaction(async () => {
      const { rows } = await database.query<{ isolation: string }>(
        "SELECT pg_catalog.current_setting('transaction_isolation') AS isolation",
      );
      if (rows.length !== 1 || rows[0]?.isolation !== "read committed")
        throw new Error("Shared authority writer requires READ COMMITTED");
      return action(async (actions) => {
        if (prepared)
          throw new Error("Only one complete authority permit is allowed");
        prepared = true;
        const selector = await broker.begin(actions);
        if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(selector))
          throw new Error("Invalid shared authority selector");
        op = selector;
        await database.query(
          "SELECT pg_catalog.set_config('vera.authority_op',$1,true)",
          [op],
        );
      });
    });
  } catch (error) {
    if (op) {
      try {
        await broker.writerFailed(op);
      } catch {
        // Never turn a failure to reconcile into an acknowledgment.
        // The broker's durable marker/pending intent must stay closed.
      }
    }
    throw error;
  }
  if (op) await broker.complete(op);
  return result;
}
