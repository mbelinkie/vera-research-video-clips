import { describe, expect, it } from "vitest";
import {
  hasMismatch,
  PeoplePortRefusal,
  inviteOrder,
  parsePeopleTarget,
  reconcileRoster,
  removeOrder,
  runPeopleSteps,
  storedInviteRole,
  type KnownLayer,
  type Layer,
  type PeopleJournal,
  type PeopleObservation,
  type PeoplePort,
  type PeopleRecord,
  type SubjectTarget,
} from "../../scripts/producer-controls/people.ts";

const target: SubjectTarget = {
  deployment: "fixture-deployment",
  projectId: "00000000-0000-4000-8000-000000000001",
  email: "guest@example.test",
  role: "viewer",
  operationId: "fixture-op",
};
function layerState(
  layer: Layer,
  present: boolean,
  revision = "1",
): KnownLayer {
  return {
    state: present ? "present" : "absent",
    revision,
    identity:
      layer === "access"
        ? present
          ? "access-entry"
          : null
        : layer === "account"
          ? "username"
          : "user-id",
    subject: layer === "access" ? null : "issuer#sub",
    role: layer === "membership" && present ? "viewer" : null,
    removalConfirmed: !present,
    operationProof: null,
  };
}
function fixture(bits = [false, false, false]) {
  const observation: PeopleObservation = {
    deployment: target.deployment,
    projectId: target.projectId,
    email: target.email,
    authority: "eligible",
    otherMemberships: 0,
    layers: {
      access: layerState("access", !!bits[0]),
      account: layerState("account", !!bits[1]),
      membership: layerState("membership", !!bits[2]),
    },
  };
  let saved: PeopleRecord | null = null;
  let saves = 0;
  let locked = false;
  const calls: string[] = [];
  const options: {
    failure?: Layer | undefined;
    loseResponse?: Layer | undefined;
    noProof?: boolean;
    failSave?: number;
    afterApply?: (layer: Layer) => void;
    partialRemoval?: Layer | undefined;
    refusal?: Layer | undefined;
  } = {};
  const journal: PeopleJournal = {
    async exclusive(run) {
      if (locked) throw new Error("busy");
      locked = true;
      try {
        return await run();
      } finally {
        locked = false;
      }
    },
    async load() {
      return structuredClone(saved);
    },
    async save(record) {
      saves++;
      if (options.failSave === saves)
        throw new Error("private journal failure");
      saved = structuredClone(record);
      calls.push("save");
    },
  };
  const port: PeoplePort = {
    async observe() {
      return structuredClone(observation);
    },
    async apply(layer, input, desired, expected, mode) {
      expect(locked).toBe(true);
      expect(input).toEqual(target);
      expect(expected).toEqual(observation);
      const step = (mode === "undo" ? saved?.undo : saved?.steps)?.[layer];
      expect(step).toMatchObject({
        before: step?.intermediate ? step.before : observation.layers[layer],
        desired,
        confirmed: null,
      });
      calls.push(mode + ":" + layer);
      if (options.refusal === layer) throw new PeoplePortRefusal("protected");
      if (options.failure === layer) throw new Error("secret provider error");
      const prior = observation.layers[layer];
      if (prior.state === "unknown") throw new Error("unknown");
      const next = layerState(
        layer,
        desired === "present",
        prior.revision + "x",
      );
      if (options.partialRemoval === layer && desired === "absent")
        next.removalConfirmed = false;
      next.operationProof = options.noProof ? null : target.operationId;
      observation.layers[layer] = next;
      options.afterApply?.(layer);
      if (options.loseResponse === layer) throw new Error("lost");
      return structuredClone(next);
    },
  };
  return {
    observation,
    calls,
    options,
    journal,
    port,
    get saved() {
      return saved;
    },
    corrupt(record: PeopleRecord) {
      saved = record;
    },
    run(
      goal: "invite" | "remove" = "invite",
      mode: "run" | "undo" = "run",
      input: unknown = target,
    ) {
      return runPeopleSteps(port, journal, input, goal, mode);
    },
    mutations() {
      return calls.filter((call) => call !== "save");
    },
  };
}
describe("target validation", () => {
  it("uses normalized member email and current stored roles", () => {
    expect(
      parsePeopleTarget({ ...target, email: " GUEST@EXAMPLE.TEST " }),
    ).toEqual(target);
    expect(
      ["editor", "researcher", "viewer"].map((role) =>
        storedInviteRole(role as SubjectTarget["role"]),
      ),
    ).toEqual(["researcher", "researcher", "viewer"]);
  });
  it.each([
    { role: "owner" },
    { role: "administrator" },
    { projectId: "default" },
    { email: "not-email" },
    { operationId: "../journal" },
    { deployment: "" },
    { extra: true },
  ])("rejects malformed or privileged target %j before I/O", async (patch) => {
    const f = fixture();
    expect(await f.run("invite", "run", { ...target, ...patch })).toEqual({
      ok: false,
      reason: "invalid-target",
    });
    expect(f.calls).toEqual([]);
  });
});
describe("ordered people workflow", () => {
  const states = Array.from({ length: 8 }, (_, i) => [
    !!(i & 4),
    !!(i & 2),
    !!(i & 1),
  ]);
  it.each(states.map((bits) => [bits] as const))(
    "invites and removes from each known baseline %j",
    async (bits) => {
      const invited = fixture(bits);
      expect(await invited.run()).toMatchObject({
        ok: true,
        record: { status: "complete" },
      });
      expect(invited.mutations()).toEqual(
        inviteOrder.filter((_, i) => !bits[i]).map((l) => "invite:" + l),
      );
      expect(await invited.run()).toMatchObject({ ok: true });
      expect(invited.mutations()).toEqual(
        inviteOrder.filter((_, i) => !bits[i]).map((l) => "invite:" + l),
      );
      const removed = fixture(bits);
      expect(await removed.run("remove")).toMatchObject({ ok: true });
      expect(removed.mutations()).toEqual(
        removeOrder
          .filter((l) => bits[inviteOrder.indexOf(l)])
          .map((l) => "remove:" + l),
      );
      expect(await removed.run("remove")).toMatchObject({ ok: true });
      expect(removed.mutations()).toEqual(
        removeOrder
          .filter((l) => bits[inviteOrder.indexOf(l)])
          .map((l) => "remove:" + l),
      );
      expect(
        hasMismatch({
          access: bits[0] ? "present" : "absent",
          account: bits[1] ? "present" : "absent",
          membership: bits[2] ? "present" : "absent",
        }),
      ).toBe(new Set(bits).size > 1);
    },
  );
  it("binds a never-before-seen account and project member to the new immutable subject", async () => {
    const f = fixture();
    f.observation.layers.account = {
      ...layerState("account", false),
      identity: null,
      subject: null,
    };
    f.observation.layers.membership = {
      ...layerState("membership", false),
      identity: null,
      subject: null,
    };
    expect(await f.run()).toMatchObject({
      ok: true,
      record: {
        steps: {
          account: {
            confirmed: { identity: "username", subject: "issuer#sub" },
          },
          membership: {
            confirmed: { identity: "user-id", subject: "issuer#sub" },
          },
        },
      },
    });
    expect(await f.run("invite", "undo")).toMatchObject({ ok: true });
    expect(f.mutations()).toEqual([
      ...inviteOrder.map((l) => "invite:" + l),
      ...removeOrder.map((l) => "undo:" + l),
    ]);
  });
  it("stops before subsequent mutations when another layer changes during a write", async () => {
    const f = fixture();
    f.options.afterApply = (layer) => {
      if (layer === "access")
        f.observation.layers.account = {
          ...layerState("account", true),
          revision: "external",
        };
    };
    expect(await f.run()).toMatchObject({
      ok: false,
      reason: "conflict",
      layer: "account",
    });
    expect(f.mutations()).toEqual(["invite:access"]);
  });
  it.each(inviteOrder)(
    "stops invite on failed %s and retries only pending work",
    async (layer) => {
      const f = fixture();
      f.options.failure = layer;
      const i = inviteOrder.indexOf(layer);
      expect(await f.run()).toMatchObject({
        ok: false,
        reason: "unverified",
        layer,
      });
      expect(f.mutations()).toEqual(
        inviteOrder.slice(0, i + 1).map((l) => "invite:" + l),
      );
      f.options.failure = undefined;
      expect(await f.run()).toMatchObject({ ok: true });
      expect(f.mutations()).toEqual(
        [...inviteOrder.slice(0, i + 1), ...inviteOrder.slice(i)].map(
          (l) => "invite:" + l,
        ),
      );
    },
  );
  it.each(removeOrder)("stops removal on failed %s", async (layer) => {
    const f = fixture([true, true, true]);
    f.options.failure = layer;
    expect(await f.run("remove")).toMatchObject({
      ok: false,
      reason: "unverified",
      layer,
    });
    expect(f.mutations()).toEqual(
      removeOrder
        .slice(0, removeOrder.indexOf(layer) + 1)
        .map((l) => "remove:" + l),
    );
    f.options.failure = undefined;
    expect(await f.run("remove")).toMatchObject({ ok: true });
  });
  it("fences even an absent membership and confirms remote sign-out for disabled accounts", async () => {
    const f = fixture();
    f.observation.layers.membership = {
      ...layerState("membership", false),
      removalConfirmed: false,
    };
    f.observation.layers.account = {
      ...layerState("account", false),
      removalConfirmed: false,
    };
    expect(await f.run("remove")).toMatchObject({ ok: true });
    expect(f.mutations()).toEqual(["remove:membership", "remove:account"]);
  });
  it.each(inviteOrder)(
    "preflights unknown %s before any mutation",
    async (layer) => {
      const f = fixture();
      f.observation.layers[layer] = { state: "unknown" };
      expect(await f.run()).toMatchObject({
        ok: false,
        reason: "unverified",
        layer,
      });
      expect(f.calls).toEqual([]);
    },
  );
  it.each(["protected", "conflict", "unknown"] as const)(
    "refuses %s authority",
    async (authority) => {
      const f = fixture();
      f.observation.authority = authority;
      expect(await f.run()).toMatchObject({
        ok: false,
        reason: authority === "unknown" ? "unverified" : authority,
      });
      expect(f.calls).toEqual([]);
    },
  );
  it.each(["owner", "administrator", "researcher"] as const)(
    "refuses role conflict %s",
    async (role) => {
      const f = fixture([false, true, true]);
      f.observation.layers.membership = {
        ...layerState("membership", true),
        role,
      };
      expect(await f.run()).toMatchObject({
        ok: false,
        reason: role === "researcher" ? "conflict" : "protected",
      });
      expect(f.calls).toEqual([]);
    },
  );
  it("refuses cross-project global removal and mismatched immutable subject", async () => {
    const f = fixture([true, true, true]);
    f.observation.otherMemberships = 1;
    expect(await f.run("remove")).toMatchObject({
      ok: false,
      reason: "protected",
    });
    f.observation.otherMemberships = 0;
    f.observation.layers.membership = {
      ...layerState("membership", true),
      subject: "other#sub",
    };
    expect(await f.run()).toMatchObject({
      ok: false,
      reason: "conflict",
      layer: "membership",
    });
    expect(f.calls).toEqual([]);
  });
  it("checks deployment and project binding", async () => {
    const f = fixture();
    f.observation.deployment = "wrong";
    expect(await f.run()).toMatchObject({ ok: false, reason: "conflict" });
    f.observation.deployment = target.deployment;
    f.observation.projectId = "00000000-0000-4000-8000-000000000002";
    expect(await f.run()).toMatchObject({ ok: false, reason: "conflict" });
    expect(f.calls).toEqual([]);
  });
});
describe("journal, crash and undo", () => {
  it("recovers a lost response only when exact operation proof is observed", async () => {
    const f = fixture();
    f.options.loseResponse = "account";
    expect(await f.run()).toMatchObject({ ok: true });
    expect(f.mutations()).toEqual([
      "invite:access",
      "invite:account",
      "invite:membership",
    ]);
  });
  it("records partial account revocation and retries only its outstanding confirmation", async () => {
    const f = fixture([true, true, true]);
    f.options.partialRemoval = "account";
    expect(await f.run("remove")).toMatchObject({
      ok: false,
      reason: "unverified",
      layer: "account",
      record: {
        steps: {
          account: {
            intermediate: { state: "absent", removalConfirmed: false },
            confirmed: null,
          },
        },
      },
    });
    expect(f.mutations()).toEqual(["remove:membership", "remove:account"]);
    f.options.partialRemoval = undefined;
    expect(await f.run("remove")).toMatchObject({ ok: true });
    expect(f.mutations()).toEqual([
      "remove:membership",
      "remove:account",
      "remove:account",
      "remove:access",
    ]);
  });
  it("does not treat a classified protected write as a lost response", async () => {
    const f = fixture();
    f.options.refusal = "account";
    expect(await f.run()).toMatchObject({
      ok: false,
      reason: "protected",
      layer: "account",
    });
    expect(f.mutations()).toEqual(["invite:access", "invite:account"]);
  });
  it("refuses an undo that would globally disable an account with a pre-existing membership", async () => {
    const f = fixture([true, false, true]);
    expect(await f.run()).toMatchObject({ ok: true });
    expect(await f.run("invite", "undo")).toMatchObject({
      ok: false,
      reason: "protected",
      layer: "account",
    });
    expect(f.mutations()).toEqual(["invite:account"]);
  });
  it("does not replay or undo an unowned externally changed layer", async () => {
    const f = fixture();
    f.options.loseResponse = "account";
    f.options.noProof = true;
    expect(await f.run()).toMatchObject({
      ok: false,
      reason: "conflict",
      layer: "account",
    });
    expect(await f.run()).toMatchObject({ ok: false, reason: "conflict" });
    expect(await f.run("invite", "undo")).toMatchObject({
      ok: false,
      reason: "conflict",
    });
    expect(f.mutations()).toEqual(["invite:access", "invite:account"]);
  });
  it("does not write without durable baseline and per-step intent", async () => {
    for (const failSave of [1, 2]) {
      const f = fixture();
      f.options.failSave = failSave;
      expect(await f.run()).toMatchObject({ ok: false, reason: "journal" });
      expect(f.mutations()).toEqual([]);
    }
  });
  it("recovers from crash between mutation and receipt save; rejects changed target", async () => {
    const f = fixture();
    f.options.failSave = 3;
    expect(await f.run()).toMatchObject({
      ok: false,
      reason: "journal",
      record: { steps: { access: { confirmed: null } } },
    });
    expect(f.mutations()).toEqual(["invite:access"]);
    expect(
      await f.run("invite", "run", { ...target, role: "editor" }),
    ).toMatchObject({ ok: false, reason: "conflict" });
    expect(await f.run()).toMatchObject({ ok: true });
    expect(f.mutations()).toEqual([
      "invite:access",
      "invite:account",
      "invite:membership",
    ]);
  });
  it("does not undo pre-existing Access or accounts", async () => {
    const f = fixture([true, true, false]);
    expect(await f.run()).toMatchObject({ ok: true });
    expect(await f.run("invite", "undo")).toMatchObject({
      ok: true,
      record: { status: "undone" },
    });
    expect(f.mutations()).toEqual(["invite:membership", "undo:membership"]);
    expect(await f.run("invite", "undo")).toMatchObject({ ok: true });
    expect(f.mutations()).toEqual(["invite:membership", "undo:membership"]);
    expect(await f.run()).toMatchObject({ ok: false, reason: "conflict" });
  });
  it("undoes only confirmed invite-created layers in reverse order, including partial invite", async () => {
    const f = fixture();
    f.options.failure = "membership";
    expect(await f.run()).toMatchObject({ ok: false });
    f.options.failure = undefined;
    expect(await f.run("invite", "undo")).toMatchObject({ ok: true });
    expect(f.mutations()).toEqual([
      "invite:access",
      "invite:account",
      "invite:membership",
      "undo:account",
      "undo:access",
    ]);
  });
  it("rejects undo after membership/version drift or new unrelated access", async () => {
    const f = fixture();
    expect(await f.run()).toMatchObject({ ok: true });
    f.observation.otherMemberships = 1;
    expect(await f.run("invite", "undo")).toMatchObject({
      ok: false,
      reason: "protected",
    });
    f.observation.otherMemberships = 0;
    f.observation.layers.membership = {
      ...layerState("membership", true),
      revision: "new-version",
    };
    expect(await f.run("invite", "undo")).toMatchObject({
      ok: false,
      reason: "conflict",
      layer: "membership",
    });
    expect(f.mutations()).toEqual([
      "invite:access",
      "invite:account",
      "invite:membership",
    ]);
  });
  it("refuses further steps if authority changes during a provider write", async () => {
    const f = fixture();
    f.options.afterApply = () => {
      f.observation.authority = "protected";
    };
    expect(await f.run()).toMatchObject({ ok: false, reason: "protected" });
    expect(f.mutations()).toEqual(["invite:access"]);
  });
  it("rejects malformed journal rather than replacing it", async () => {
    const f = fixture();
    expect(await f.run()).toMatchObject({ ok: true });
    f.corrupt({ ...f.saved!, version: 99 } as unknown as PeopleRecord);
    expect(await f.run()).toMatchObject({ ok: false, reason: "journal" });
    expect(f.mutations()).toEqual([
      "invite:access",
      "invite:account",
      "invite:membership",
    ]);
  });
});
describe("roster reconciliation", () => {
  const reconcile = (...args: Parameters<typeof reconcileRoster>) =>
    reconcileRoster(...args).rows;
  const access = { email: "GUEST@EXAMPLE.TEST", identity: "entry" };
  const account = {
    email: target.email,
    identity: "username",
    subject: "issuer#sub",
    enabled: true,
  };
  const member = {
    subject: account.subject,
    identity: "user-id",
    role: "viewer" as const,
    version: 2,
  };
  const list = <T>(...rows: T[]) => ({ complete: true, rows });
  it("distinguishes empty known rosters from unavailable empty lists", () => {
    expect(
      reconcileRoster(list(), { complete: false, rows: [] }, list()),
    ).toEqual({
      rows: [],
      complete: { access: true, account: false, membership: true },
    });
  });
  it("joins normalized email and stable subject; displays pending password and role/version", () => {
    expect(
      reconcile(
        list(access),
        list({ ...account, pendingPassword: true }),
        list(member),
      ),
    ).toEqual([
      {
        email: target.email,
        subject: account.subject,
        layers: {
          access: "present",
          account: "present",
          membership: "present",
        },
        conflict: false,
        mismatch: false,
        protected: false,
        accountStatus: "pending-password",
        membershipRole: "viewer",
        membershipVersion: 2,
      },
    ]);
  });
  it("reports disabled accounts and orphans, never joins membership by display email", () => {
    expect(
      reconcile(
        list(access),
        list({ ...account, enabled: false }),
        list({ ...member, subject: "different#sub", role: "owner" }),
      ),
    ).toMatchObject([
      {
        email: target.email,
        layers: { access: "present", account: "absent", membership: "absent" },
        accountStatus: "disabled",
        mismatch: true,
      },
      {
        email: null,
        subject: "different#sub",
        protected: true,
        conflict: true,
      },
    ]);
  });
  it("marks duplicate emails, immutable subject duplicates and incomplete lists unknown", () => {
    expect(
      reconcile(
        list(access),
        list(account, { ...account, identity: "other", subject: "other#sub" }),
        list(member),
      )[0],
    ).toMatchObject({
      layers: { account: "unknown", membership: "unknown" },
      conflict: true,
    });
    expect(
      reconcile(
        list(access),
        list(account, { ...account, email: "else@example.test" }),
        list(member),
      ).find((r) => r.email === target.email),
    ).toMatchObject({
      layers: { account: "unknown", membership: "unknown" },
      conflict: true,
    });
    expect(
      reconcile({ complete: false, rows: [] }, list(account), list(member))[0],
    ).toMatchObject({
      layers: { access: "unknown" },
      mismatch: true,
    });
    expect(
      reconcile(
        list({ ...access, email: "bad" }),
        list(account),
        list(member),
      )[0],
    ).toMatchObject({
      layers: { access: "unknown" },
      mismatch: true,
    });
  });
});
