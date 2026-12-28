/** Pure, local Producer Controls workflow. Provider ports must enforce the same
 * identity, deployment, authority and compare-before-write checks at mutation
 * time; a roster read is not an authorization token. No provider I/O here. */
import { z } from "zod";
import { MemberEmailSchema } from "../../packages/contracts/src/index.ts";

export const inviteRoles = ["editor", "researcher", "viewer"] as const;
export type InviteRole = (typeof inviteRoles)[number];
export const inviteOrder = ["account", "membership"] as const;
export const removeOrder = ["membership", "account"] as const;
export type Layer = (typeof inviteOrder)[number];
export type Goal = "invite" | "remove";
export type Presence = "present" | "absent" | "unknown";
const opaque = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\x00-\x20\x7f]+$/);
const targetSchema = z.strictObject({
  deployment: opaque,
  projectId: z.uuid(),
  email: MemberEmailSchema,
  role: z.enum(inviteRoles),
  canStartProjects: z.literal(true).optional(),
  operationId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9_-]+$/),
});
export type SubjectTarget = Readonly<z.infer<typeof targetSchema>>;
export function parsePeopleTarget(input: unknown): SubjectTarget {
  const parsed = targetSchema.safeParse(input);
  if (!parsed.success) throw new Error("invalid-target");
  return parsed.data;
}
export function storedInviteRole(role: InviteRole): InviteRole {
  return role;
}
export function hasMismatch(state: Readonly<Record<Layer, Presence>>): boolean {
  return (
    inviteOrder.some((layer) => state[layer] === "unknown") ||
    new Set(inviteOrder.map((layer) => state[layer])).size !== 1
  );
}

const roleSchema = z.enum([
  "owner",
  "administrator",
  "editor",
  "researcher",
  "viewer",
]);
const known = z.strictObject({
  state: z.enum(["present", "absent"]),
  // Exact version/fingerprint of the scoped layer, not a timestamp or email.
  revision: opaque,
  identity: opaque.nullable(),
  subject: opaque.nullable(),
  role: roleSchema.nullable(),
  // Disabled-but-existing accounts and fenced local subjects retain identity.
  // For absent layers, false means the required session/fence confirmation
  // is still pending. The adapter must distinguish this from an unknown read.
  removalConfirmed: z.boolean(),
  // An independently verified operation receipt, if supported, can recover a
  // lost response. A matching email alone is never a receipt.
  operationProof: opaque.nullable(),
});
const layerSchema = z.union([
  known,
  z.strictObject({ state: z.literal("unknown") }),
]);
export type LayerObservation = z.infer<typeof layerSchema>;
export type KnownLayer = z.infer<typeof known>;
const observationSchema = z.strictObject({
  deployment: opaque,
  projectId: z.uuid(),
  email: MemberEmailSchema,
  authority: z.enum(["eligible", "protected", "conflict", "unknown"]),
  otherMemberships: z.number().int().nonnegative(),
  layers: z.strictObject({
    account: layerSchema,
    membership: layerSchema,
  }),
});
export type PeopleObservation = z.infer<typeof observationSchema>;

type Reason =
  | "unverified"
  | "conflict"
  | "protected"
  | "journal"
  | "busy"
  | "invalid-target";
type Mode = Goal | "undo";
export type WorkflowResult =
  | { ok: true; record: PeopleRecord }
  | { ok: false; reason: Reason; layer?: Layer; record?: PeopleRecord };
type Step = {
  before: KnownLayer;
  desired: "present" | "absent";
  /** A verified partial removal (e.g. disabled, sign-out not confirmed). */
  intermediate: KnownLayer | null;
  confirmed: KnownLayer | null;
};
export type PeopleRecord = {
  version: 2;
  target: SubjectTarget;
  goal: Goal;
  baseline: Record<Layer, KnownLayer>;
  steps: Partial<Record<Layer, Step>>;
  undo: Partial<Record<Layer, Step>>;
  status: "pending" | "complete" | "undoing" | "undone";
};

/** Exclusive across operations (including after restart). An implementation
 * must durably persist an immutable copy atomically before resolving save;
 * malformed/unreadable records must throw, never appear as no record.
 * save must refuse a new operation if a different unresolved operation
 * covers the same deployment/person (across projects). Never allow a fresh
 * operation ID to bypass pending intent or ambiguous ownership. */
export interface PeopleJournal {
  exclusive<T>(run: () => Promise<T>): Promise<T>;
  load(operationId: string): Promise<PeopleRecord | null>;
  save(record: PeopleRecord): Promise<void>;
}
export interface PeoplePort {
  observe(target: SubjectTarget): Promise<PeopleObservation>;
  /** Atomically revalidate expected scoped observation before applying. Return
   * exact resulting layer, including stable identity/version, only if confirmed
   * by the provider. A known partial removal may return absent with
   * removalConfirmed=false; retry must perform only outstanding confirmation.
   * A lost response must throw. Adapters must not manufacture
   * operationProof from merely observing a matching result. */
  apply(
    layer: Layer,
    target: SubjectTarget,
    desired: "present" | "absent",
    expected: PeopleObservation,
    mode: Mode,
  ): Promise<KnownLayer>;
}
/** Classified safe provider refusal. Never expose raw transport exceptions. */
export class PeoplePortRefusal extends Error {
  constructor(readonly reason: "protected" | "conflict" | "unverified") {
    super(reason);
  }
}
class Refusal extends Error {
  constructor(
    readonly reason: Reason,
    readonly layer?: Layer,
  ) {
    super(reason);
  }
}
function fail(reason: Reason, layer?: Layer): never {
  throw new Refusal(reason, layer);
}
function same(a: KnownLayer, b: KnownLayer): boolean {
  return (
    a.state === b.state &&
    a.revision === b.revision &&
    a.identity === b.identity &&
    a.subject === b.subject &&
    a.role === b.role &&
    a.removalConfirmed === b.removalConfirmed
  );
}
function settled(v: KnownLayer, desired: "present" | "absent"): boolean {
  return v.state === desired && (desired === "present" || v.removalConfirmed);
}
function sameTarget(a: SubjectTarget, b: SubjectTarget): boolean {
  return (
    a.deployment === b.deployment &&
    a.projectId === b.projectId &&
    a.email === b.email &&
    a.role === b.role &&
    a.canStartProjects === b.canStartProjects &&
    a.operationId === b.operationId
  );
}
function validateObservation(
  input: unknown,
  target: SubjectTarget,
  mode: Mode,
): PeopleObservation & { layers: Record<Layer, KnownLayer> } {
  const parsed = observationSchema.safeParse(input);
  if (!parsed.success) return fail("unverified");
  const o = parsed.data;
  if (
    o.deployment !== target.deployment ||
    o.projectId !== target.projectId ||
    o.email !== target.email
  )
    return fail("conflict");
  if (o.authority !== "eligible")
    return fail(o.authority === "unknown" ? "unverified" : o.authority);
  // Only undoing an invitation is limited to one project and a plain role.
  if (mode === "undo" && o.otherMemberships !== 0) return fail("protected");
  for (const layer of inviteOrder) {
    const v = o.layers[layer];
    if (v.state === "unknown") return fail("unverified", layer);
    if (v.state === "present" && (v.removalConfirmed || !v.identity))
      return fail("conflict", layer);
    if ((v.identity === null) !== (v.subject === null))
      return fail("conflict", layer);
    if (layer === "account" && v.role !== null) return fail("conflict", layer);
    if (layer === "membership") {
      if (
        mode !== "remove" &&
        (v.role === "owner" || v.role === "administrator")
      )
        return fail("protected", layer);
      if (v.state === "present" && v.role === null)
        return fail("conflict", layer);
      if (v.state === "absent" && v.role !== null)
        return fail("conflict", layer);
      if (
        mode === "invite" &&
        v.state === "present" &&
        v.role !== storedInviteRole(target.role)
      )
        return fail("conflict", layer);
    }
  }
  const layers = o.layers as Record<Layer, KnownLayer>;
  if (
    layers.membership.subject !== null &&
    layers.membership.subject !== layers.account.subject
  )
    return fail("conflict", "membership");
  return { ...o, layers };
}
const stepSchema = z.strictObject({
  before: known,
  desired: z.enum(["present", "absent"]),
  intermediate: known.nullable(),
  confirmed: known.nullable(),
});
const stepsSchema = z.strictObject({
  account: stepSchema.optional(),
  membership: stepSchema.optional(),
});
const recordSchema = z.strictObject({
  version: z.literal(2),
  target: targetSchema,
  goal: z.enum(["invite", "remove"]),
  baseline: z.strictObject({
    account: known,
    membership: known,
  }),
  steps: stepsSchema,
  undo: stepsSchema,
  status: z.enum(["pending", "complete", "undoing", "undone"]),
});
// The old shape is accepted only by the explicit, offline journal migration.
const legacyRecordSchema = recordSchema.extend({
  version: z.literal(1),
  baseline: recordSchema.shape.baseline.extend({ access: known }),
  steps: stepsSchema.extend({ access: stepSchema.optional() }),
  undo: stepsSchema.extend({ access: stepSchema.optional() }),
});
type LegacyLayer = Layer | "access";
type ValidationRecord = Omit<
  PeopleRecord,
  "version" | "baseline" | "steps" | "undo"
> & {
  baseline: Record<Layer, KnownLayer> & Partial<Record<"access", KnownLayer>>;
  steps: Partial<Record<LegacyLayer, Step>>;
  undo: Partial<Record<LegacyLayer, Step>>;
};
/** Validate persisted data before resuming, including invariants that a JSON
 * schema alone cannot check. Never overwrite an invalid record. */
// If this invite created/re-enabled an account but never established a
// membership, undo still needs to durably fence the account in the catalog.
// This is not removal of a pre-existing entitlement.
function needsUndoFence(r: ValidationRecord, layer: LegacyLayer): boolean {
  return (
    layer === "membership" &&
    r.goal === "invite" &&
    r.baseline.membership.state === "absent" &&
    !r.steps.membership?.confirmed &&
    !!r.steps.account?.confirmed &&
    r.steps.account.before.state === "absent" &&
    !r.baseline.membership.removalConfirmed
  );
}
export function validateRecord(
  value: unknown,
  target: SubjectTarget,
  goal: Goal,
): PeopleRecord {
  const parsed = recordSchema.safeParse(value);
  if (!parsed.success) return fail("journal");
  const r = parsed.data as PeopleRecord;
  if (!sameTarget(r.target, target) || r.goal !== goal) return fail("conflict");
  validateRecordInvariants(r, inviteOrder, removeOrder);
  return r;
}
function validateRecordInvariants(
  r: ValidationRecord,
  forwardOrder: readonly LegacyLayer[],
  reverseOrder: readonly LegacyLayer[],
) {
  const goal = r.goal;
  for (const layer of forwardOrder) {
    const baseline = r.baseline[layer];
    if (!baseline) return fail("journal");
    const s = r.steps[layer];
    const u = r.undo[layer];
    if (
      s &&
      (!same(s.before, baseline) ||
        s.desired !== (goal === "invite" ? "present" : "absent") ||
        settled(s.before, s.desired) ||
        (s.intermediate &&
          (s.desired !== "absent" ||
            s.intermediate.state !== "absent" ||
            s.intermediate.removalConfirmed)) ||
        (s.confirmed && !settled(s.confirmed, s.desired)))
    )
      return fail("journal");
    if (
      u &&
      ((!needsUndoFence(r, layer) &&
        (!s?.confirmed ||
          s.before.state !== "absent" ||
          !same(u.before, s.confirmed))) ||
        (needsUndoFence(r, layer) && !same(u.before, baseline)) ||
        goal !== "invite" ||
        u.desired !== "absent" ||
        (u.intermediate &&
          (u.intermediate.state !== "absent" ||
            u.intermediate.removalConfirmed)) ||
        (u.confirmed && !settled(u.confirmed, "absent")))
    )
      return fail("journal");
    for (const step of [s, u]) {
      if (!step) continue;
      try {
        if (step.intermediate)
          checkTransition(step.before, step.intermediate, step.desired, layer);
        if (step.confirmed)
          checkTransition(
            step.intermediate ?? step.before,
            step.confirmed,
            step.desired,
            layer,
          );
      } catch {
        return fail("journal");
      }
    }
  }
  const desired = goal === "invite" ? "present" : "absent";
  let incomplete = false;
  for (const layer of goal === "invite" ? forwardOrder : reverseOrder) {
    const step = r.steps[layer];
    if (incomplete && step) return fail("journal");
    if (!settled(r.baseline[layer]!, desired) && !step?.confirmed)
      incomplete = true;
  }
  if (r.status === "complete" && incomplete) return fail("journal");
  incomplete = false;
  for (const layer of reverseOrder) {
    const forward = r.steps[layer];
    if (
      !needsUndoFence(r, layer) &&
      (!forward?.confirmed || forward.before.state !== "absent")
    )
      continue;
    const step = r.undo[layer];
    if (incomplete && step) return fail("journal");
    if (!step?.confirmed) incomplete = true;
  }
  if (r.status === "undone" && incomplete) return fail("journal");
  if (r.status === "pending" || r.status === "complete") {
    if (Object.keys(r.undo).length) return fail("journal");
  } else if (goal !== "invite") return fail("journal");
  if (
    r.status === "complete" &&
    forwardOrder.some((l) => r.steps[l] && !r.steps[l]?.confirmed)
  )
    return fail("journal");
}
// Legacy pending/undoing operations require an operator to reconcile the exact
// account and catalog state while paused. Never infer ownership from email or
// silently drop a pending Access intent. Resolved records retain the original
// account/membership identities and revisions, not synthetic proof.
export function migrateLegacyRecord(
  value: unknown,
  oldDeployment: string,
  newDeployment: string,
): PeopleRecord {
  const legacy = legacyRecordSchema.parse(value);
  if (
    legacy.target.deployment !== oldDeployment ||
    (legacy.status !== "complete" && legacy.status !== "undone")
  )
    return fail("journal");
  validateRecordInvariants(
    legacy as ValidationRecord,
    ["access", "account", "membership"],
    ["membership", "account", "access"],
  );
  const { access: _baseline, ...baseline } = legacy.baseline;
  const { access: _step, ...steps } = legacy.steps;
  const { access: _undo, ...undo } = legacy.undo;
  const target = { ...legacy.target, deployment: newDeployment };
  return validateRecord(
    { ...legacy, version: 2, target, baseline, steps, undo },
    target,
    legacy.goal,
  );
}
function expectedLayer(record: PeopleRecord, layer: Layer): KnownLayer {
  return (
    record.undo[layer]?.confirmed ??
    record.steps[layer]?.confirmed ??
    record.baseline[layer]
  );
}
// A pending write is reconciled only with an exact operation-bound provider
// proof. Otherwise a changed state could be an external grant/revocation.
function checkTransition(
  before: KnownLayer,
  after: KnownLayer,
  desired: "present" | "absent",
  layer: LegacyLayer,
) {
  if (
    after.state !== desired ||
    before.revision === after.revision ||
    same(before, after) ||
    (before.identity !== null &&
      layer !== "access" &&
      before.identity !== after.identity) ||
    (before.subject !== null && before.subject !== after.subject)
  )
    return fail("conflict", layer === "access" ? undefined : layer);
}

export async function runPeopleSteps(
  port: PeoplePort,
  journal: PeopleJournal,
  input: unknown,
  goal: Goal,
  mode: "run" | "undo" = "run",
): Promise<WorkflowResult> {
  let target: SubjectTarget;
  try {
    target = parsePeopleTarget(input);
  } catch {
    return { ok: false, reason: "invalid-target" };
  }
  if (
    (goal !== "invite" && goal !== "remove") ||
    (goal !== "invite" && target.canStartProjects !== undefined) ||
    (mode !== "run" && mode !== "undo") ||
    (mode === "undo" && goal !== "invite")
  )
    return { ok: false, reason: "invalid-target" };
  let record: PeopleRecord | undefined;
  let durable: PeopleRecord | undefined;
  const action: Mode = mode === "undo" ? "undo" : goal;
  const observe = async () =>
    validateObservation(await port.observe(target), target, action);
  const save = async () => {
    if (!record) return fail("journal");
    try {
      await journal.save(structuredClone(record));
      durable = structuredClone(record);
    } catch {
      return fail("journal");
    }
  };
  try {
    return await journal.exclusive(async () => {
      let saved: PeopleRecord | null;
      try {
        saved = await journal.load(target.operationId);
      } catch {
        return fail("journal");
      }
      if (saved !== null) {
        record = validateRecord(saved, target, goal);
        durable = structuredClone(record);
      }
      if (!record) {
        if (mode === "undo") return fail("conflict");
        const initial = await observe();
        record = {
          version: 2,
          target,
          goal,
          baseline: initial.layers,
          steps: {},
          undo: {},
          status: "pending",
        };
        await save();
      }
      const r = record;
      if (mode === "run" && (r.status === "undoing" || r.status === "undone"))
        return fail("conflict");
      // Taking access away twice is harmless, so a removal carries on from what
      // it finds: a lost response is progress, and a still-present layer of the
      // same person is read afresh. The catalog compares the confirmed list
      // itself before anything is taken away (#944).
      const catchUp = async (layer: Layer, actual: KnownLayer) => {
        const step = r.steps[layer];
        const seen = step?.confirmed ?? step?.intermediate ?? r.baseline[layer];
        if (same(actual, seen)) return;
        const gone = step !== undefined && actual.state === "absent";
        if (
          (seen.subject !== actual.subject ||
            seen.identity !== actual.identity) &&
          !(gone && seen.subject === null)
        )
          return fail("conflict", layer);
        if (gone && settled(actual, "absent")) step.confirmed = actual;
        else if (step?.confirmed) return fail("conflict", layer);
        else if (gone) step.intermediate = actual;
        // Taken away by this removal, and then given back by someone else.
        else if (step?.intermediate && layer !== "membership")
          return fail("conflict", layer);
        else {
          // Nobody can join again once shut out, so a membership that is back
          // was never removed here: somebody else had only taken one away.
          r.baseline[layer] = actual;
          if (step) {
            step.before = actual;
            step.intermediate = null;
          }
        }
        await save();
      };
      // Reconcile every pending forward write before undo, and refuse an
      // externally changed layer rather than treating it as operation-owned.
      const reconcile = async (o: Awaited<ReturnType<typeof observe>>) => {
        for (const layer of inviteOrder) {
          const actual = o.layers[layer];
          if (goal === "remove") {
            await catchUp(layer, actual);
            continue;
          }
          const pending = r.undo[layer] ?? r.steps[layer];
          if (pending && !pending.confirmed) {
            const expected = pending.intermediate ?? pending.before;
            if (same(actual, expected)) continue;
            if (actual.operationProof !== target.operationId)
              return fail("conflict", layer);
            checkTransition(expected, actual, pending.desired, layer);
            if (settled(actual, pending.desired)) pending.confirmed = actual;
            else pending.intermediate = actual;
            await save();
          } else if (!same(actual, expectedLayer(r, layer)))
            return fail("conflict", layer);
        }
      };
      await reconcile(await observe());
      if (mode === "undo") {
        if (
          r.steps.account?.confirmed &&
          r.baseline.membership.state === "present"
        )
          return fail("protected", "account");
        r.status = "undoing";
        await save();
      }
      const order = action === "invite" ? inviteOrder : removeOrder;
      const desired = action === "invite" ? "present" : "absent";
      for (const layer of order) {
        const current = await observe();
        await reconcile(current);
        const forward = r.steps[layer];
        // Never undo pre-existing entitlements or an unconfirmed attempt.
        if (
          mode === "undo" &&
          !needsUndoFence(r, layer) &&
          (!forward?.confirmed || forward.before.state !== "absent")
        )
          continue;
        const steps = mode === "undo" ? r.undo : r.steps;
        const before = current.layers[layer];
        if (settled(before, desired)) continue;
        if (!steps[layer]) {
          steps[layer] = {
            before,
            desired,
            intermediate: null,
            confirmed: null,
          };
          await save(); // intent precedes any provider side effect
        }
        const step = steps[layer]!;
        let receipt: KnownLayer;
        try {
          receipt = await port.apply(layer, target, desired, current, action);
        } catch (error) {
          if (
            error instanceof PeoplePortRefusal &&
            error.reason !== "unverified"
          )
            return fail(error.reason, layer);
          // No blind retries. Reobserve, and advance only with durable proof.
          const after = await observe();
          await reconcile(after);
          if (!step.confirmed) return fail("unverified", layer);
          continue;
        }
        const checked = known.safeParse(receipt);
        if (!checked.success) return fail("unverified", layer);
        const after = await observe();
        const actual = after.layers[layer];
        checkTransition(
          step.intermediate ?? step.before,
          actual,
          desired,
          layer,
        );
        if (!same(checked.data, actual)) return fail("conflict", layer);
        // Persist receipt only after fresh readback. The rest of the layers
        // must still match their baseline/confirmed versions before advancing.
        if (settled(actual, desired)) step.confirmed = actual;
        else step.intermediate = actual;
        await save();
        await reconcile(after);
        if (!step.confirmed) return fail("unverified", layer);
      }
      const final = await observe();
      await reconcile(final);
      for (const layer of inviteOrder) {
        const wanted = mode === "undo" ? r.baseline[layer].state : desired;
        if (
          mode === "undo"
            ? final.layers[layer].state !== wanted ||
              (!!r.undo[layer] && !settled(final.layers[layer], "absent"))
            : !settled(final.layers[layer], wanted)
        )
          return fail("unverified", layer);
      }
      r.status = mode === "undo" ? "undone" : "complete";
      await save();
      return { ok: true, record: structuredClone(r) };
    });
  } catch (error) {
    const reason = error instanceof Refusal ? error.reason : "unverified";
    return {
      ok: false,
      reason,
      ...(error instanceof Refusal && error.layer
        ? { layer: error.layer }
        : {}),
      ...(durable ? { record: durable } : {}),
    };
  }
}

/** Roster reconciliation uses provider email only for Access/account matching;
 * memberships join by immutable subject, never by cached email. A failed or
 * incomplete list is unknown for every otherwise missing row. */
export type RosterList<T> = { complete: boolean; rows: readonly T[] };
export type AccountRow = {
  email: string;
  identity: string;
  subject: string;
  enabled: boolean;
  pendingPassword?: boolean | undefined;
};
export type MembershipRow = {
  subject: string;
  identity: string;
  role: z.infer<typeof roleSchema>;
  version: number;
};
type RemovalProject = { name: string; private: boolean };
export type RosterRow = {
  email: string | null;
  subject: string | null;
  layers: Record<Layer, Presence>;
  conflict: boolean;
  mismatch: boolean;
  protected: boolean;
  accountStatus:
    "enabled" | "disabled" | "pending-password" | "absent" | "unknown";
  membershipRole: MembershipRow["role"] | null;
  membershipVersion: number | null;
  canStartProjects?: boolean;
  permissionRevision?: string | undefined;
  /** What removing this account would do, as of `revision` (#944). */
  removal?: {
    revision: string;
    takeOver: RemovalProject[];
    /** Already the Administrator's, from a removal that stopped part way. */
    takenOver?: RemovalProject[];
    leave: RemovalProject[];
  };
  /** Why there is no `removal`: an invitation they haven't answered (#1114). */
  pendingInvitation?: true;
};
const emailIdentitySchema = z.strictObject({
  email: MemberEmailSchema,
  identity: opaque,
});
const accountRowSchema = emailIdentitySchema.extend({
  subject: opaque,
  enabled: z.boolean(),
  pendingPassword: z.boolean().optional(),
});
const membershipRowSchema = z.strictObject({
  subject: opaque,
  identity: opaque,
  role: roleSchema,
  version: z.number().int().positive(),
});
function safeRows<T>(list: RosterList<T>, schema: z.ZodType<T>): RosterList<T> {
  const rows: T[] = [];
  let complete = list.complete;
  for (const raw of list.rows) {
    const result = schema.safeParse(raw);
    if (result.success) rows.push(result.data);
    else complete = false;
  }
  return { complete, rows };
}
export function reconcileRoster(
  accounts: RosterList<AccountRow>,
  memberships: RosterList<MembershipRow>,
): { rows: RosterRow[]; complete: Record<Layer, boolean> } {
  const c = safeRows(accounts, accountRowSchema);
  const m = safeRows(memberships, membershipRowSchema);
  const emails = new Set(c.rows.map((r) => r.email));
  const rows: RosterRow[] = [];
  const presence = (complete: boolean, count: number): Presence =>
    !complete || count > 1 ? "unknown" : count === 1 ? "present" : "absent";
  for (const email of [...emails].sort()) {
    const cc = c.rows.filter((r) => r.email === email);
    const account = cc.length === 1 ? cc[0]! : null;
    const duplicate =
      !!account &&
      c.rows.some(
        (r) =>
          r !== account &&
          (r.subject === account.subject || r.identity === account.identity),
      );
    const mm =
      account && !duplicate
        ? m.rows.filter((r) => r.subject === account.subject)
        : [];
    const memberDuplicate = mm.some((row) =>
      m.rows.some((r) => r !== row && r.identity === row.identity),
    );
    const conflict =
      cc.length > 1 || duplicate || mm.length > 1 || memberDuplicate;
    const layers: Record<Layer, Presence> = {
      account: duplicate ? "unknown" : presence(c.complete, cc.length),
      membership:
        !c.complete || cc.length > 1 || duplicate || memberDuplicate
          ? "unknown"
          : presence(m.complete, mm.length),
    };
    if (layers.account === "present" && account && !account.enabled)
      layers.account = "absent";
    rows.push({
      email,
      subject: duplicate ? null : (account?.subject ?? null),
      layers,
      conflict,
      mismatch: conflict || hasMismatch(layers),
      protected: mm.some(
        (r) => r.role === "owner" || r.role === "administrator",
      ),
      accountStatus:
        layers.account === "unknown"
          ? "unknown"
          : account
            ? !account.enabled
              ? "disabled"
              : account.pendingPassword
                ? "pending-password"
                : "enabled"
            : "absent",
      membershipRole: layers.membership === "present" ? mm[0]!.role : null,
      membershipVersion:
        layers.membership === "present" ? mm[0]!.version : null,
    });
  }
  for (const subject of new Set(m.rows.map((r) => r.subject))) {
    if (rows.some((r) => r.subject === subject)) continue;
    const mm = m.rows.filter((r) => r.subject === subject);
    const layers: Record<Layer, Presence> = {
      account: "unknown",
      membership: mm.some((row) =>
        m.rows.some((r) => r !== row && r.identity === row.identity),
      )
        ? "unknown"
        : presence(m.complete, mm.length),
    };
    rows.push({
      email: null,
      subject,
      layers,
      conflict: true,
      mismatch: true,
      protected: mm.some(
        (r) => r.role === "owner" || r.role === "administrator",
      ),
      accountStatus: "unknown",
      membershipRole: layers.membership === "present" ? mm[0]!.role : null,
      membershipVersion:
        layers.membership === "present" ? mm[0]!.version : null,
    });
  }
  return {
    rows,
    complete: {
      account: c.complete,
      membership: m.complete,
    },
  };
}
