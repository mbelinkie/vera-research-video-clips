// TL#1256: the exact typed journal/DB boundary. Only the trusted broker
// consumes DB receipts; runtime results are never accepted as proof.
import type { ExactAuthorityAction } from "../../packages/catalog/src/authority-writer.ts";
export type { ExactAuthorityAction } from "../../packages/catalog/src/authority-writer.ts";
type Role = "owner" | "administrator" | "editor" | "researcher" | "viewer";
export type ExactAuthorityIntent = {
  kind: "exact-actions";
  epoch: number;
  actions: ExactAuthorityAction[];
};
export type ReceiptKey = {
  op: string;
  deployment: string;
  sequence: number;
  hash: string;
  epoch: number;
  actions: ExactAuthorityAction[];
};
export type AuthorityReceiptProof = Omit<ReceiptKey, "actions"> & {
  writerXid: string;
  receipts: {
    index: number;
    action: ExactAuthorityAction;
    generation: number | null;
  }[];
};

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const sha = /^[0-9a-f]{64}$/u;
const roles: readonly string[] = [
  "owner",
  "administrator",
  "editor",
  "researcher",
  "viewer",
];
const record = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const keys = (x: object, wanted: string[]) =>
  Object.keys(x).sort().join(",") === wanted.sort().join(",");
const integer = (
  x: unknown,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): x is number =>
  typeof x === "number" && Number.isSafeInteger(x) && x >= min && x <= max;
const id = (x: unknown): x is string => typeof x === "string" && uuid.test(x);
const role = (x: unknown): x is Role =>
  typeof x === "string" && roles.includes(x);

export function validExactAction(a: unknown): a is ExactAuthorityAction {
  if (!record(a) || !id(a.user)) return false;
  if (a.kind === "member-remove" || a.kind === "member-role") {
    const base = ["kind", "project", "user", "generation", "priorRole"];
    return (
      id(a.project) &&
      integer(a.generation, 1, 2147483647) &&
      role(a.priorRole) &&
      (a.kind === "member-remove"
        ? keys(a, base)
        : keys(a, [...base, "nextRole"]) &&
          role(a.nextRole) &&
          a.nextRole !== a.priorRole)
    );
  }
  return (
    (a.kind === "user-disable" || a.kind === "user-delete") &&
    keys(a, ["kind", "user", "generation", "priorDisabled"]) &&
    integer(a.generation, 0) &&
    typeof a.priorDisabled === "boolean"
  );
}

/** The project these actions close, if any. Ownership is otherwise only ever
 * transferred, so the owner's removal is how the journal records a closure. */
export function closedProject(
  actions: readonly ExactAuthorityAction[],
): string | undefined {
  const owner = actions.find(
    (a) => a.kind === "member-remove" && a.priorRole === "owner",
  );
  return owner && "project" in owner ? owner.project : undefined;
}

export function validExactIntent(
  value: unknown,
): value is ExactAuthorityIntent {
  if (
    !record(value) ||
    !keys(value, ["kind", "epoch", "actions"]) ||
    value.kind !== "exact-actions" ||
    !integer(value.epoch, 1) ||
    !Array.isArray(value.actions) ||
    value.actions.length < 1 ||
    value.actions.length > 10000 ||
    !value.actions.every(validExactAction)
  )
    return false;
  const actions: ExactAuthorityAction[] = value.actions;
  const seen = new Set<string>();
  for (const a of actions) {
    const identity =
      "project" in a ? `member:${a.project}:${a.user}` : `user:${a.user}`;
    if (seen.has(identity)) return false;
    seen.add(identity);
  }
  // Removing the owner closes the project for good (#286), so such a set holds
  // nothing but removals from that one project.
  const closing = closedProject(actions);
  if (
    closing !== undefined &&
    !actions.every((a) => a.kind === "member-remove" && a.project === closing)
  )
    return false;
  // Exactly one reciprocal owner change in the same project.
  return actions.every(
    (a) =>
      a.kind !== "member-role" ||
      (a.priorRole !== "owner" && a.nextRole !== "owner") ||
      actions.filter(
        (b) =>
          b.kind === "member-role" &&
          b.project === a.project &&
          ((a.priorRole === "owner" && b.nextRole === "owner") ||
            (a.nextRole === "owner" && b.priorRole === "owner")),
      ).length === 1,
  );
}

function sameAction(a: ExactAuthorityAction, b: ExactAuthorityAction) {
  // JSONB may reorder keys; compare exact validated fields, not key ordering.
  const left = Object.entries(a).sort(([a], [b]) => a.localeCompare(b));
  const right = Object.entries(b).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(left) === JSON.stringify(right);
}

export function assertExactReceipt(
  proof: unknown,
  expected: ReceiptKey,
  ceiling: number,
): asserts proof is AuthorityReceiptProof {
  const fail = () =>
    new Error("Exact committed authority receipt missing or invalid");
  if (
    !validExactIntent({
      kind: "exact-actions",
      epoch: expected.epoch,
      actions: expected.actions,
    }) ||
    !id(expected.op) ||
    !id(expected.deployment) ||
    !integer(expected.sequence, 1) ||
    !sha.test(expected.hash) ||
    !integer(ceiling, 1, 2147483647) ||
    !record(proof) ||
    !keys(proof, [
      "op",
      "deployment",
      "sequence",
      "hash",
      "epoch",
      "writerXid",
      "receipts",
    ]) ||
    proof.op !== expected.op ||
    proof.deployment !== expected.deployment ||
    proof.sequence !== expected.sequence ||
    proof.hash !== expected.hash ||
    proof.epoch !== expected.epoch ||
    typeof proof.writerXid !== "string" ||
    !/^[1-9][0-9]{0,19}$/u.test(proof.writerXid) ||
    !Array.isArray(proof.receipts) ||
    proof.receipts.length !== expected.actions.length
  )
    throw fail();
  for (const [index, a] of expected.actions.entries()) {
    const r: unknown = proof.receipts[index];
    if (
      !record(r) ||
      !keys(r, ["index", "action", "generation"]) ||
      r.index !== index ||
      !validExactAction(r.action) ||
      !sameAction(a, r.action) ||
      (a.kind === "user-delete"
        ? r.generation !== null
        : !integer(
            r.generation,
            a.generation + 1,
            "project" in a ? ceiling : Number.MAX_SAFE_INTEGER,
          ))
    )
      throw fail();
  }
}

// Unlike a caller's "rolled back" assertion, this is an authenticated
// maintenance-only record of a fenced original database's unused permit.
export type AuthorityAbortProof = ReceiptKey & {
  database: {
    systemIdentifier: string;
    databaseOid: string;
    databaseName: string;
  };
  fenceOperation: string;
  fenceEpoch: number;
  state: "aborted";
  writerXid: null;
  receiptCount: 0;
  beforeStateVerified: true;
};

export function assertExactAbortProof(
  proof: unknown,
  expected: ReceiptKey,
): asserts proof is AuthorityAbortProof {
  const fail = () =>
    new Error("Exact original authority abort proof missing or invalid");
  if (
    !record(proof) ||
    !keys(proof, [
      "op",
      "deployment",
      "sequence",
      "hash",
      "epoch",
      "actions",
      "database",
      "fenceOperation",
      "fenceEpoch",
      "state",
      "writerXid",
      "receiptCount",
      "beforeStateVerified",
    ]) ||
    !id(expected.op) ||
    !id(expected.deployment) ||
    !integer(expected.sequence, 1) ||
    !sha.test(expected.hash) ||
    !validExactIntent({
      kind: "exact-actions",
      epoch: expected.epoch,
      actions: expected.actions,
    }) ||
    proof.op !== expected.op ||
    proof.deployment !== expected.deployment ||
    proof.sequence !== expected.sequence ||
    proof.hash !== expected.hash ||
    proof.epoch !== expected.epoch ||
    !validExactIntent({
      kind: "exact-actions",
      epoch: proof.epoch,
      actions: proof.actions,
    }) ||
    !Array.isArray(proof.actions) ||
    proof.actions.length !== expected.actions.length ||
    !proof.actions.every(
      (a, index) =>
        validExactAction(a) && sameAction(a, expected.actions[index]!),
    ) ||
    !id(proof.fenceOperation) ||
    !integer(proof.fenceEpoch, 2) ||
    proof.fenceEpoch !== expected.epoch + 1 ||
    !record(proof.database) ||
    !keys(proof.database, [
      "systemIdentifier",
      "databaseOid",
      "databaseName",
    ]) ||
    typeof proof.database.systemIdentifier !== "string" ||
    !/^[1-9][0-9]{0,19}$/u.test(proof.database.systemIdentifier) ||
    BigInt(proof.database.systemIdentifier) > 18446744073709551615n ||
    typeof proof.database.databaseOid !== "string" ||
    !/^[1-9][0-9]{0,9}$/u.test(proof.database.databaseOid) ||
    BigInt(proof.database.databaseOid) > 4294967295n ||
    typeof proof.database.databaseName !== "string" ||
    !/^[a-z][a-z0-9_]{0,62}$/u.test(proof.database.databaseName) ||
    proof.state !== "aborted" ||
    proof.writerXid !== null ||
    proof.receiptCount !== 0 ||
    proof.beforeStateVerified !== true
  )
    throw fail();
}
