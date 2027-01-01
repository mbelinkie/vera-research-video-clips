import { mkdtemp, rm, stat, writeFile, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  peopleBinding,
  migrateLegacyPeopleJournal,
  localQueueProvider,
  localPeopleTransport,
  ProviderPeoplePort,
  requestPeopleCatalog,
  type PeopleTransport,
} from "../../scripts/producer-controls/people-providers.ts";
import {
  FilePeopleJournal,
  MemoryPeopleJournal,
  type PeopleStore,
} from "../../scripts/producer-controls/people-journal.ts";
import { describe, expect, it, vi } from "vitest";
import {
  hasMismatch,
  PeoplePortRefusal,
  inviteOrder,
  parsePeopleTarget,
  reconcileRoster,
  removeOrder,
  runPeopleSteps,
  storedInviteRole,
  type Goal,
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
    identity: layer === "account" ? "username" : "user-id",
    subject: "issuer#sub",
    role: layer === "membership" && present ? "viewer" : null,
    removalConfirmed: !present,
    operationProof: null,
  };
}
function fixture(bits = [false, false]) {
  const observation: PeopleObservation = {
    deployment: target.deployment,
    projectId: target.projectId,
    email: target.email,
    authority: "eligible",
    otherMemberships: 0,
    layers: {
      account: layerState("account", !!bits[0]),
      membership: layerState("membership", !!bits[1]),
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
    ).toEqual(["editor", "researcher", "viewer"]);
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
  // Independent oracle: do not derive the expected sequence from the
  // production order constants, which would make an order mutation invisible.
  it("uses the required independent invite and removal order", async () => {
    const invited = fixture([false, false]);
    expect(await invited.run()).toMatchObject({ ok: true });
    expect(invited.mutations()).toEqual([
      "invite:account",
      "invite:membership",
    ]);
    const removed = fixture([true, true]);
    expect(await removed.run("remove")).toMatchObject({ ok: true });
    expect(removed.mutations()).toEqual([
      "remove:membership",
      "remove:account",
    ]);
  });

  const states = Array.from({ length: 4 }, (_, i) => [!!(i & 2), !!(i & 1)]);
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
          account: bits[0] ? "present" : "absent",
          membership: bits[1] ? "present" : "absent",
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
      if (layer === "account")
        f.observation.layers.membership = {
          ...layerState("membership", true),
          revision: "external",
        };
    };
    expect(await f.run()).toMatchObject({
      ok: false,
      reason: "conflict",
      layer: "membership",
    });
    expect(f.mutations()).toEqual(["invite:account"]);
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
    const f = fixture([true, true]);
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
      const f = fixture([true, true]);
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
  it("removes across projects but refuses a mismatched immutable subject", async () => {
    const other = fixture([true, true]);
    other.observation.otherMemberships = 1;
    expect(await other.run("remove")).toMatchObject({ ok: true });
    const f = fixture([true, true]);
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
    expect(f.mutations()).toEqual(["invite:account", "invite:membership"]);
  });
  it("records partial account revocation and retries only its outstanding confirmation", async () => {
    const f = fixture([true, true]);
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
    expect(f.mutations()).toEqual(["invite:account"]);
  });
  it("refuses an undo that would globally disable an account with a pre-existing membership", async () => {
    const f = fixture([false, true]);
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
    expect(f.mutations()).toEqual(["invite:account"]);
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
      record: { steps: { account: { confirmed: null } } },
    });
    expect(f.mutations()).toEqual(["invite:account"]);
    expect(
      await f.run("invite", "run", { ...target, role: "editor" }),
    ).toMatchObject({ ok: false, reason: "conflict" });
    expect(await f.run()).toMatchObject({ ok: true });
    expect(f.mutations()).toEqual(["invite:account", "invite:membership"]);
  });
  it("does not undo pre-existing accounts", async () => {
    const f = fixture([true, false]);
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
      "invite:account",
      "invite:membership",
      "undo:account",
    ]);
  });
  it("rejects undo after membership/version drift or other membership", async () => {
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
    expect(f.mutations()).toEqual(["invite:account", "invite:membership"]);
  });
  it("refuses further steps if authority changes during a provider write", async () => {
    const f = fixture();
    f.options.afterApply = () => {
      f.observation.authority = "protected";
    };
    expect(await f.run()).toMatchObject({ ok: false, reason: "protected" });
    expect(f.mutations()).toEqual(["invite:account"]);
  });
  it("rejects malformed journal rather than replacing it", async () => {
    const f = fixture();
    expect(await f.run()).toMatchObject({ ok: true });
    f.corrupt({ ...f.saved!, version: 99 } as unknown as PeopleRecord);
    expect(await f.run()).toMatchObject({ ok: false, reason: "journal" });
    expect(f.mutations()).toEqual(["invite:account", "invite:membership"]);
  });
});
describe("roster reconciliation", () => {
  const reconcile = (...args: Parameters<typeof reconcileRoster>) =>
    reconcileRoster(...args).rows;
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
    expect(reconcileRoster({ complete: false, rows: [] }, list())).toEqual({
      rows: [],
      complete: { account: false, membership: true },
    });
  });
  it("joins normalized email and stable subject; displays pending password and role/version", () => {
    expect(
      reconcile(list({ ...account, pendingPassword: true }), list(member)),
    ).toEqual([
      {
        email: target.email,
        subject: account.subject,
        layers: {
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
        list({ ...account, enabled: false }),
        list({ ...member, subject: "different#sub", role: "owner" }),
      ),
    ).toMatchObject([
      {
        email: target.email,
        layers: { account: "absent", membership: "absent" },
        accountStatus: "disabled",
        mismatch: false,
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
        list(account, { ...account, identity: "other", subject: "other#sub" }),
        list(member),
      )[0],
    ).toMatchObject({
      layers: { account: "unknown", membership: "unknown" },
      conflict: true,
    });
    expect(
      reconcile(
        list(account, { ...account, email: "else@example.test" }),
        list(member),
      ).find((r) => r.email === target.email),
    ).toMatchObject({
      layers: { account: "unknown", membership: "unknown" },
      conflict: true,
    });
    expect(
      reconcile({ complete: false, rows: [account] }, list(member))[0],
    ).toMatchObject({
      layers: { account: "unknown" },
      mismatch: true,
    });
    expect(
      reconcile(list(account, { ...account, email: "bad" }), list(member))[0],
    ).toMatchObject({
      layers: { account: "unknown" },
      mismatch: true,
    });
  });
});

describe("private People adapters", () => {
  it("reads bounded JSON from the local catalog and classifies failed replies", async () => {
    let status = 200;
    let body = JSON.stringify([{ name: "Synthetic project" }]);
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(body);
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw Error("No port");
      const call = () =>
        requestPeopleCatalog(address.port, "a".repeat(64), {
          action: "projects",
        });
      await expect(call()).resolves.toEqual([{ name: "Synthetic project" }]);
      status = 409;
      await expect(call()).rejects.toMatchObject({ reason: "conflict" });
      status = 403;
      await expect(call()).rejects.toMatchObject({ reason: "protected" });
      status = 200;
      body = "not JSON";
      await expect(call()).rejects.toMatchObject({ reason: "unverified" });
      body = JSON.stringify("x".repeat(2 * 1024 * 1024));
      await expect(call()).rejects.toMatchObject({ reason: "unverified" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  const issuer = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Pilot";
  const producerSub = "00000000-0000-4000-8000-000000000002";
  const guestSub = "00000000-0000-4000-8000-000000000003";
  const secondProject = "00000000-0000-4000-8000-0000000000aa";
  const projectId = target.projectId;
  const producerSubject = "cognito:" + issuer + "#" + producerSub;
  const guestSubject = "cognito:" + issuer + "#" + guestSub;
  const guestId = "00000000-0000-4000-8000-000000000004";
  const cfAccount = "a".repeat(32);
  const app = "00000000-0000-4000-8000-000000000005";
  const policyId = "00000000-0000-4000-8000-000000000006";
  const awsAccount = "123456789012";
  const env = {
    COGNITO_ISSUER: issuer,
    BROWSER_PUBLIC_ORIGIN: "https://pilot.example.test",
    PILOT_PUBLIC_AUTH_MODE: "vera",
    PILOT_PEOPLE_SOLE_WRITER: "yes",
    PILOT_PEOPLE_PRODUCER_SUBJECT: producerSubject,
    PILOT_PEOPLE_AWS_ACCOUNT: awsAccount,
  };
  it("queue transport uses only the bound loopback endpoint and private token, with strict response parsing", async () => {
    const root = await mkdtemp(join(tmpdir(), "vera-queue-transport-"));
    const tokenFile = join(root, "token");
    const token = "q".repeat(43);
    await writeFile(tokenFile, token, { mode: 0o600 });
    const calls: { path: string | undefined; token: unknown; body: unknown }[] =
      [];
    let response: unknown = { jobs: [], truncated: false };
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      calls.push({
        path: req.url,
        token: req.headers["x-vera-people-token"],
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(response));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("No fixture port");
      const config = {
        ...env,
        PILOT_INVITED_TRANSCRIPTION_ENABLED: "true",
        PILOT_PEOPLE_TOKEN_FILE: tokenFile,
        OPERATOR_PORT: String(address.port),
      };
      const provider = await localQueueProvider(config);
      await expect(provider.list()).resolves.toEqual(response);
      const command = {
        jobId: guestId,
        expectedAttempt: 1,
        expectedGeneration: 1,
        idempotencyKey: "fixture",
      };
      response = { outcome: "canceling" };
      await expect(provider.cancel(command)).resolves.toEqual(response);
      expect(calls).toEqual([
        {
          path: "/__operator/transcription-queue",
          token,
          body: {
            action: "list",
            issuer,
            publicOrigin: env.BROWSER_PUBLIC_ORIGIN,
            protocol: 2,
            producerSubject,
          },
        },
        {
          path: "/__operator/transcription-queue",
          token,
          body: {
            action: "cancel",
            ...command,
            issuer,
            publicOrigin: env.BROWSER_PUBLIC_ORIGIN,
            protocol: 2,
            producerSubject,
          },
        },
      ]);
      response = { jobs: [], truncated: false, privateToken: "not allowed" };
      await expect(provider.list()).rejects.toThrow();
      await expect(
        localQueueProvider({
          ...config,
          PILOT_INVITED_TRANSCRIPTION_ENABLED: "false",
        }),
      ).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });
  it("constructs the real People client without a CF credential and refuses a legacy operator without fallback", async () => {
    const root = await mkdtemp(join(tmpdir(), "vera-people-transport-"));
    const tokenFile = join(root, "token");
    const token = "p".repeat(43);
    await writeFile(tokenFile, token, { mode: 0o600 });
    const calls: unknown[] = [];
    let legacy = false;
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      calls.push({
        path: req.url,
        token: req.headers["x-vera-people-token"],
        body,
      });
      // The previous strict server required audience, and rejected additional fields.
      res.writeHead(
        legacy && (!body.audience || body.protocol !== undefined) ? 400 : 200,
        { "content-type": "application/json" },
      );
      res.end(JSON.stringify([]));
    });
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("No public provider calls allowed"));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("No fixture port");
      const config = {
        ...env,
        PILOT_PEOPLE_TOKEN_FILE: tokenFile,
        PILOT_PEOPLE_AWS_CLI: join(root, "unused-cli"),
        PILOT_PEOPLE_AWS_PROFILE: "fixture",
        OPERATOR_PORT: String(address.port),
        PILOT_INVITED_TRANSCRIPTION_ENABLED: "true",
      };
      const transport = await localPeopleTransport(
        config,
        peopleBinding(config),
      );
      expect(Object.keys(transport).sort()).toEqual(["aws", "catalog"]);
      await expect(transport.catalog({ action: "projects" })).resolves.toEqual(
        [],
      );
      expect(calls).toEqual([
        {
          path: "/__operator/people",
          token,
          body: {
            action: "projects",
            protocol: 2,
            issuer,
            publicOrigin: env.BROWSER_PUBLIC_ORIGIN,
            producerSubject,
          },
        },
      ]);
      legacy = true;
      await expect(
        transport.catalog({ action: "projects" }),
      ).rejects.toMatchObject({ reason: "unverified" });
      const queue = await localQueueProvider(config);
      await expect(queue.list()).rejects.toMatchObject({
        reason: "unverified",
      });
      expect(calls).toHaveLength(3);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });
  const producerEmail = "producer@example.test";
  const guestEmail = target.email;
  const account = (email: string, sub: string, username: string) => ({
    Username: username,
    Enabled: true,
    UserStatus: "CONFIRMED",
    UserLastModifiedDate: "2026-12-09T00:00:00Z",
    Attributes: [
      { Name: "sub", Value: sub },
      { Name: "email", Value: email },
    ],
  });
  function adapterFixture(journal: PeopleStore = new MemoryPeopleJournal()) {
    const binding = peopleBinding(env);
    const calls: string[] = [];
    const writes: string[] = [];
    const producer = account(producerEmail, producerSub, "producer");
    let guest: ReturnType<typeof account> | undefined;
    let version = 0,
      generation = 0,
      disabled = false,
      canStartProjects = false,
      role: string | null = null;
    const options = {
      badAccount: false,
      badPool: false,
      repeatToken: false,
      failSignout: false,
      failGrant: false,
      otherMemberships: 0,
      // #944: "lost" answers nothing after finishing, "partial" stops after
      // the person is shut out, with rows still to clear.
      removal: "whole" as "whole" | "lost" | "partial" | "refused",
      pending: false,
      projectName: "Pilot",
      externalError: false,
    };
    // "Theirs 2" is private (#1114).
    const inventory = (name: string, memberRole: string) => ({
      projectId,
      name,
      kind: name === "Theirs 2" ? "personal" : "shared",
      state: "active",
      role: memberRole,
      version: 1,
    });
    const state = () => ({
      subject: guestSubject,
      userId: generation || version ? guestId : null,
      generation,
      disabled,
      role,
      version: role ? version : null,
      otherMemberships: options.otherMemberships,
      protected: false,
      pending: options.pending,
      canStartProjects,
      removalInventory: [
        ...(role ? [inventory("Pilot", role)] : []),
        ...Array.from({ length: options.otherMemberships }, (_, i) =>
          inventory("Theirs " + (i + 1), disabled ? "administrator" : "owner"),
        ),
      ],
      revision: `${generation || version ? guestId : "absent"}:${generation}:${role ? version : 0}:${version}:${Number(canStartProjects)}:${options.otherMemberships}:${options.projectName}`,
    });
    const transport: PeopleTransport = {
      async aws(service, action, input) {
        calls.push(action);
        if (options.externalError)
          throw new Error("secret-token guest@example.test");
        if (service === "sts")
          return {
            Account: options.badAccount ? "000000000000" : awsAccount,
            Arn: "arn:aws:iam::" + awsAccount + ":user/operator",
          };
        expect(input.UserPoolId).toBe("us-east-1_Pilot");
        if (action === "describe-user-pool")
          return {
            UserPool: {
              Id: "us-east-1_Pilot",
              Arn:
                "arn:aws:cognito-idp:us-east-1:" +
                awsAccount +
                ":userpool/" +
                (options.badPool ? "wrong" : "us-east-1_Pilot"),
              AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
            },
          };
        if (action === "list-users") {
          if (options.repeatToken)
            return { Users: [], PaginationToken: "loop" };
          if (!input.PaginationToken)
            return { Users: [producer], PaginationToken: "next" };
          expect(input.PaginationToken).toBe("next");
          return { Users: guest ? [guest] : [] };
        }
        if (action === "admin-get-user") {
          expect(input.Username).toBe(guest?.Username);
          return { ...guest, UserAttributes: guest?.Attributes };
        }
        if (action === "admin-create-user") {
          writes.push("create");
          expect(input).toMatchObject({
            Username: guestEmail,
            ForceAliasCreation: false,
            UserAttributes: [{ Name: "email", Value: guestEmail }],
            DesiredDeliveryMediums: ["EMAIL"],
          });
          guest = {
            ...account(guestEmail, guestSub, "immutable-guest"),
            UserStatus: "FORCE_CHANGE_PASSWORD",
          };
          return { User: guest };
        }
        if (action === "admin-disable-user" || action === "admin-enable-user") {
          expect(input.Username).toBe("immutable-guest");
          writes.push(action === "admin-disable-user" ? "disable" : "enable");
          guest = {
            ...guest!,
            Enabled: action === "admin-enable-user",
            UserLastModifiedDate: "revision-" + writes.length,
          };
          return {};
        }
        if (action === "admin-user-global-sign-out") {
          expect(input.Username).toBe("immutable-guest");
          writes.push("signout");
          if (options.failSignout) throw new Error("private-token");
          return {};
        }
        throw new Error("unexpected call");
      },
      async catalog(input) {
        calls.push("catalog:" + input.action);
        if (input.action === "projects")
          return [{ id: projectId, name: "Pilot" }];
        expect([projectId, secondProject]).toContain(input.projectId);
        if (input.action === "roster")
          return [
            {
              subject: producerSubject,
              identity: "owner",
              role: "owner",
              version: 1,
            },
            ...(role
              ? [{ subject: guestSubject, identity: guestId, role, version }]
              : []),
          ];
        expect(input.subject).toBe(guestSubject);
        if (input.action === "inspect") return state();
        // As in the catalog: once shut out, there is nothing left to confirm.
        if (
          !(input.action === "remove" && disabled) &&
          input.expectedRevision !== state().revision
        )
          throw new PeoplePortRefusal("conflict");
        if (input.action === "grant") {
          if (options.failGrant) throw new Error("private-token");
          writes.push("grant");
          role = "viewer";
          version++;
          generation++;
          disabled = false;
          if (typeof input.canStartProjects === "boolean")
            canStartProjects = input.canStartProjects;
        } else if (input.action === "permission") {
          writes.push("permission");
          expect(typeof input.canStartProjects).toBe("boolean");
          canStartProjects = input.canStartProjects === true;
        } else if (input.action === "remove") {
          if (options.removal === "refused") throw new Error("paused");
          writes.push(input.wholeAccount ? "remove" : "undo-remove");
          role = null;
          generation++;
          disabled = true;
          canStartProjects = false;
          if (options.removal === "partial") throw new Error("private-token");
          options.otherMemberships = 0;
          if (options.removal === "lost") throw new Error("private-token");
        } else throw new Error("unexpected catalog action");
        return state();
      },
    };
    const t = {
      ...target,
      deployment: binding.deployment,
      operationId: "00000000-0000-4000-8000-000000000007",
    };
    const port = (goal: Goal, through = projectId, revision?: string) =>
      new ProviderPeoplePort(
        binding,
        transport,
        journal,
        goal,
        goal === "remove"
          ? { through, revision: revision ?? state().revision }
          : undefined,
      );
    return {
      state,
      setMembership: (member: boolean) => {
        role = member ? "viewer" : null;
        version++;
      },
      resetPassword: () => {
        guest = {
          ...guest!,
          UserStatus: "RESET_REQUIRED",
          UserLastModifiedDate: "reset by the person",
        };
      },
      binding,
      journal,
      calls,
      writes,
      options,
      port,
      t,
      setGuest: () => {
        guest = {
          ...account(guestEmail, guestSub, "immutable-guest"),
          Enabled: false,
        };
      },
    };
  }
  it("journals invitation permission, preserves it on retry, and compares the roster revision before changing it", async () => {
    const f = adapterFixture();
    const invite = { ...f.t, canStartProjects: true as const };
    f.options.failGrant = true;
    expect(
      (await runPeopleSteps(f.port("invite"), f.journal, invite, "invite")).ok,
    ).toBe(false);
    expect(
      (await f.journal.load(invite.operationId))?.target.canStartProjects,
    ).toBe(true);
    f.options.failGrant = false;
    expect(
      (await runPeopleSteps(f.port("invite"), f.journal, f.t, "invite")).ok,
    ).toBe(false);
    expect(
      (await runPeopleSteps(f.port("invite"), f.journal, invite, "invite")).ok,
    ).toBe(true);
    const p = f.port("invite");
    const roster = await p.list(invite.projectId);
    const guest = roster.rows.find((r) => r.email === invite.email)!;
    expect(guest.canStartProjects).toBe(true);
    expect(guest.permissionRevision).toBeTruthy();
    const owner = roster.rows.find((r) => r.email === producerEmail)!;
    expect(owner.canStartProjects).toBe(true);
    expect(owner.permissionRevision).toBeUndefined();
    await p.permission(
      invite.projectId,
      invite.email,
      guest.subject!,
      guest.permissionRevision!,
      false,
    );
    const updated = (await p.list(invite.projectId)).rows.find(
      (r) => r.email === invite.email,
    )!;
    expect(updated.canStartProjects).toBe(false);
    expect(updated.permissionRevision).not.toBe(guest.permissionRevision);
    await expect(
      p.permission(
        invite.projectId,
        invite.email,
        guest.subject!,
        guest.permissionRevision!,
        true,
      ),
    ).rejects.toThrow("conflict");
    await expect(
      p.permission(
        invite.projectId,
        producerEmail,
        owner.subject!,
        updated.permissionRevision!,
        false,
      ),
    ).rejects.toThrow("protected");
    expect(f.writes.filter((w) => w === "permission")).toEqual(["permission"]);
  });
  it("binds exact providers, paginates, and revokes in order without Access", async () => {
    const f = adapterFixture();
    const invited = await runPeopleSteps(
      f.port("invite"),
      f.journal,
      f.t,
      "invite",
    );
    expect(invited.ok).toBe(true);
    expect(f.writes).toEqual(["create", "grant"]);
    const listed = await f.port("invite").list(projectId);
    expect(listed.rows.find((r) => r.email === guestEmail)).toMatchObject({
      accountStatus: "pending-password",
      membershipRole: "viewer",
      mismatch: false,
    });
    const removal = {
      ...f.t,
      operationId: "00000000-0000-4000-8000-000000000008",
    };
    expect(
      (await runPeopleSteps(f.port("remove"), f.journal, removal, "remove")).ok,
    ).toBe(true);
    expect(f.writes).toEqual([
      "create",
      "grant",
      "remove",
      "disable",
      "signout",
    ]);
    const reinvite = {
      ...f.t,
      operationId: "00000000-0000-4000-8000-000000000009",
    };
    expect(
      (await runPeopleSteps(f.port("invite"), f.journal, reinvite, "invite"))
        .ok,
    ).toBe(true);
    expect(f.writes.slice(-2)).toEqual(["enable", "grant"]);
  });
  it.each(["badAccount", "badPool", "repeatToken", "externalError"] as const)(
    "refuses %s as unknown rather than missing",
    async (flag) => {
      const f = adapterFixture();
      f.options[flag] = true;
      const result = await runPeopleSteps(
        f.port("invite"),
        f.journal,
        f.t,
        "invite",
      );
      expect(result).toMatchObject({ ok: false, reason: "unverified" });
      expect(f.writes).toEqual([]);
      expect(JSON.stringify(result)).not.toContain("secret-token");
      const roster = await f.port("invite").list(projectId);
      expect(Object.values(roster.complete)).toContain(false);
    },
  );
  it("protects disabled untracked accounts", async () => {
    const f = adapterFixture();
    f.setGuest();
    expect(
      await runPeopleSteps(f.port("invite"), f.journal, f.t, "invite"),
    ).toMatchObject({ ok: false, reason: "protected" });
    expect(f.writes).toEqual([]);
  });
  const removing = (n = 8) => ({
    ...target,
    deployment: peopleBinding(env).deployment,
    operationId: `00000000-0000-4000-8000-00000000000${n}`,
  });
  const invited = async () => {
    const f = adapterFixture();
    expect(
      (await runPeopleSteps(f.port("invite"), f.journal, f.t, "invite")).ok,
    ).toBe(true);
    f.options.otherMemberships = 2;
    f.writes.length = 0;
    return f;
  };
  it("lists what a removal takes over, and takes nothing when that list has changed", async () => {
    const f = await invited();
    const shown = (await f.port("invite").list(projectId)).rows.find(
      (r) => r.email === guestEmail,
    )!;
    expect(shown.removal).toEqual({
      revision: f.state().revision,
      takeOver: [
        { name: "Theirs 1", private: false },
        { name: "Theirs 2", private: true },
      ],
      leave: [{ name: "Pilot", private: false }],
    });
    // They start one more project while the Administrator is reading.
    f.options.otherMemberships = 3;
    const t = removing();
    const run = (revision: string) =>
      runPeopleSteps(
        f.port("remove", projectId, revision),
        f.journal,
        t,
        "remove",
      );
    expect(await run(shown.removal!.revision)).toMatchObject({
      ok: false,
      reason: "conflict",
      layer: "membership",
    });
    expect(f.writes).toEqual([]);
    expect(await run("")).toMatchObject({ ok: false, reason: "conflict" });
    expect(f.writes).toEqual([]);
    // Retry, with the new list confirmed.
    expect((await run(f.state().revision)).ok).toBe(true);
    expect(f.writes).toEqual(["remove", "disable", "signout"]);
  });
  it("says when a pending invitation is what stops a removal (#1114)", async () => {
    const f = await invited();
    const shown = async () =>
      (await f.port("invite").list(projectId)).rows.find(
        (r) => r.email === guestEmail,
      )!;
    expect(await shown()).not.toHaveProperty("pendingInvitation");
    f.options.pending = true;
    expect(await shown()).toMatchObject({ pendingInvitation: true });
    expect(await shown()).not.toHaveProperty("removal");
  });
  it.each(["lost", "partial"] as const)(
    "Retry finishes a removal whose answer was %s, through another project",
    async (removal) => {
      const f = await invited();
      f.options.removal = removal;
      const t = removing();
      const first = await runPeopleSteps(
        f.port("remove"),
        f.journal,
        t,
        "remove",
      );
      if (removal === "partial") {
        expect(first).toMatchObject({
          ok: false,
          layer: "membership",
          record: {
            status: "pending",
            steps: {
              membership: {
                intermediate: { state: "absent", removalConfirmed: false },
                confirmed: null,
              },
            },
          },
        });
        expect(f.writes).toEqual(["remove"]);
        // They are already the Administrator's, not projects to leave (#1114).
        const shown = (await f.port("invite").list(projectId)).rows.find(
          (r) => r.email === guestEmail,
        )!;
        expect(shown.removal).toMatchObject({
          takeOver: [],
          takenOver: [
            { name: "Theirs 1", private: false },
            { name: "Theirs 2", private: true },
          ],
          leave: [],
        });
        // Shut out of VERA, they can still change their own sign-in account.
        f.resetPassword();
        f.options.removal = "whole";
        expect(
          (
            await runPeopleSteps(
              f.port("remove", secondProject, "from another project"),
              f.journal,
              t,
              "remove",
            )
          ).ok,
        ).toBe(true);
        expect(f.writes).toEqual(["remove", "remove", "disable", "signout"]);
      } else {
        // The lost answer is recognised in the same run.
        expect(first.ok).toBe(true);
        expect(f.writes).toEqual(["remove", "disable", "signout"]);
      }
      expect(f.state()).toMatchObject({ disabled: true, otherMemberships: 0 });
      expect((await f.journal.load(t.operationId))?.status).toBe("complete");
    },
  );
  it("undoes an invitation after a rename, a permission change, or from an older journal", async () => {
    for (const change of ["rename", "given", "taken", "older"] as const) {
      const f = adapterFixture();
      const t =
        change === "taken" ? { ...f.t, canStartProjects: true as const } : f.t;
      const run = (mode: "run" | "undo") =>
        runPeopleSteps(f.port("invite"), f.journal, t, "invite", mode);
      expect((await run("run")).ok).toBe(true);
      if (change === "rename") f.options.projectName = "Renamed";
      else if (change !== "older") {
        const row = (await f.port("invite").list(projectId)).rows.find(
          (r) => r.email === guestEmail,
        )!;
        await f
          .port("invite")
          .permission(
            projectId,
            guestEmail,
            row.subject!,
            row.permissionRevision!,
            change === "given",
          );
      }
      // The format journals already on the pilot Mac hold: four numbers.
      const record = (await f.journal.load(t.operationId))!;
      expect(record.steps.membership!.confirmed!.revision).toBe(
        `${guestId}:1:1:1`,
      );
      expect((await run("undo")).ok, change).toBe(true);
    }
  });
  it("Retry goes on when a membership came back before anything was taken away", async () => {
    const f = await invited();
    f.options.removal = "refused";
    const t = removing();
    const run = () => runPeopleSteps(f.port("remove"), f.journal, t, "remove");
    expect((await run()).ok).toBe(false);
    // Someone else takes their only memberships away, and it fails again.
    f.setMembership(false);
    f.options.otherMemberships = 0;
    expect((await run()).ok).toBe(false);
    f.setMembership(true);
    f.options.removal = "whole";
    expect((await run()).ok).toBe(true);
    expect(f.writes).toEqual(["remove", "disable", "signout"]);
  });
  it("undoing an invitation still refuses an account with other projects", async () => {
    const f = await invited();
    expect(
      await runPeopleSteps(f.port("invite"), f.journal, f.t, "invite", "undo"),
    ).toMatchObject({ ok: false, reason: "protected" });
    f.options.otherMemberships = 0;
    await runPeopleSteps(f.port("invite"), f.journal, f.t, "invite", "undo");
    expect(f.writes[0]).toBe("undo-remove");
  });
  it("records failed sign-out as partial and retries only remaining work", async () => {
    const f = adapterFixture();
    expect(
      (await runPeopleSteps(f.port("invite"), f.journal, f.t, "invite")).ok,
    ).toBe(true);
    const t = { ...f.t, operationId: "00000000-0000-4000-8000-000000000008" };
    f.options.failSignout = true;
    expect(
      await runPeopleSteps(f.port("remove"), f.journal, t, "remove"),
    ).toMatchObject({
      ok: false,
      layer: "account",
      record: {
        steps: {
          account: {
            intermediate: { state: "absent", removalConfirmed: false },
          },
        },
      },
    });
    f.options.failSignout = false;
    expect(
      (await runPeopleSteps(f.port("remove"), f.journal, t, "remove")).ok,
    ).toBe(true);
    expect(f.writes).toEqual([
      "create",
      "grant",
      "remove",
      "disable",
      "signout",
      "signout",
    ]);
  });
  it("undo fences a confirmed new account even when its grant failed", async () => {
    const f = adapterFixture();
    f.options.failGrant = true;
    expect(
      await runPeopleSteps(f.port("invite"), f.journal, f.t, "invite"),
    ).toMatchObject({ ok: false, layer: "membership" });
    expect(
      (await runPeopleSteps(f.port("invite"), f.journal, f.t, "invite", "undo"))
        .ok,
    ).toBe(true);
    expect(f.writes).toEqual(["create", "undo-remove", "disable", "signout"]);
  });
  it("retries and undoes a half-finished invite without replaying account creation", async () => {
    for (const mode of ["retry", "undo"] as const) {
      const f = adapterFixture();
      f.options.failGrant = true;
      expect(
        await runPeopleSteps(f.port("invite"), f.journal, f.t, "invite"),
      ).toMatchObject({ ok: false, layer: "membership" });
      f.options.failGrant = false;
      expect(
        await runPeopleSteps(
          f.port("invite"),
          f.journal,
          f.t,
          "invite",
          mode === "undo" ? "undo" : undefined,
        ),
      ).toMatchObject({ ok: true });
      expect(f.writes.filter((w) => w === "create")).toHaveLength(1);
    }
  });
  it("requires the explicit VERA mode and binds deployment independently of obsolete Access settings", () => {
    expect(() =>
      peopleBinding({ ...env, PILOT_PUBLIC_AUTH_MODE: "" }),
    ).toThrow();
    expect(peopleBinding({ ...env, CF_ACCESS_AUD: "obsolete" })).toEqual(
      peopleBinding(env),
    );
    expect(
      peopleBinding({ ...env, PILOT_PEOPLE_AWS_ACCOUNT: "000000000000" })
        .deployment,
    ).not.toBe(peopleBinding(env).deployment);
    expect(
      peopleBinding({ ...env, PILOT_PEOPLE_PRODUCER_SUBJECT: guestSubject })
        .deployment,
    ).not.toBe(peopleBinding(env).deployment);
  });
  it("migrates completed v1 receipts only after exact binding proof, preserving the original and re-invite authority", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vera-people-migration-"));
    try {
      const file = new FilePeopleJournal(dir);
      const f = adapterFixture(file);
      expect(
        (await runPeopleSteps(f.port("invite"), file, f.t, "invite")).ok,
      ).toBe(true);
      const removal = { ...f.t, operationId: "fixture-removal" };
      expect(
        (await runPeopleSteps(f.port("remove"), file, removal, "remove")).ok,
      ).toBe(true);
      const path = join(dir, "journal.json");
      const current = JSON.parse(await readFile(path, "utf8"));
      const oldEnv = {
        ...env,
        CF_ACCESS_AUD: "b".repeat(64),
        PILOT_PEOPLE_CF_ACCOUNT: cfAccount,
        PILOT_PEOPLE_CF_APP: app,
        PILOT_PEOPLE_CF_POLICY: policyId,
      };
      const oldDeployment = createHash("sha256")
        .update(
          JSON.stringify([
            issuer,
            env.BROWSER_PUBLIC_ORIGIN,
            oldEnv.CF_ACCESS_AUD,
            producerSubject,
            awsAccount,
            cfAccount,
            app,
            policyId,
          ]),
        )
        .digest("hex");
      const legacy = {
        version: 1,
        records: current.records.map((record: PeopleRecord) => {
          const access = (present: boolean, revision: string) => ({
            state: present ? "present" : "absent",
            revision,
            identity: present ? guestEmail : null,
            subject: null,
            role: null,
            removalConfirmed: !present,
            operationProof: null,
          });
          const before = access(record.goal === "remove", "legacy-edge-before");
          const confirmed = access(
            record.goal === "invite",
            "legacy-edge-after",
          );
          return {
            ...record,
            version: 1,
            target: { ...record.target, deployment: oldDeployment },
            baseline: { ...record.baseline, access: before },
            steps: {
              ...record.steps,
              access: {
                before,
                desired: confirmed.state,
                intermediate: null,
                confirmed,
              },
            },
          };
        }),
        confirmations: Object.fromEntries(
          Object.entries(current.confirmations).map(([key, value]) => [
            key.replace(f.binding.deployment, oldDeployment),
            value,
          ]),
        ),
      };
      const original = JSON.stringify(legacy);
      await writeFile(path, original);
      const next = new FilePeopleJournal(dir);
      await expect(next.records()).rejects.toThrow("legacy-people-journal");
      const before = f.writes.slice();
      expect(
        await runPeopleSteps(
          f.port("invite"),
          next,
          { ...f.t, operationId: "new-op" },
          "invite",
        ),
      ).toMatchObject({ ok: false, reason: "journal" });
      expect(f.writes).toEqual(before);
      await expect(
        migrateLegacyPeopleJournal(
          next,
          { ...oldEnv, CF_ACCESS_AUD: "c".repeat(64) },
          env,
        ),
      ).rejects.toThrow();
      expect(await readFile(path, "utf8")).toBe(original);
      const pending = JSON.stringify({
        ...legacy,
        records: legacy.records.map((record: object, i: number) =>
          i === 0 ? { ...record, status: "pending" } : record,
        ),
      });
      await writeFile(path, pending);
      await expect(
        migrateLegacyPeopleJournal(next, oldEnv, env),
      ).rejects.toThrow();
      expect(await readFile(path, "utf8")).toBe(pending);
      await writeFile(path, original);
      const archivePath = join(dir, "journal.v1.json");
      await writeFile(archivePath, "different archive", { mode: 0o600 });
      await expect(
        migrateLegacyPeopleJournal(next, oldEnv, env),
      ).rejects.toThrow();
      expect(await readFile(path, "utf8")).toBe(original);
      expect(await readFile(archivePath, "utf8")).toBe("different archive");
      await rm(archivePath);
      await migrateLegacyPeopleJournal(next, oldEnv, env);
      expect(await readFile(join(dir, "journal.v1.json"), "utf8")).toBe(
        original,
      );
      expect((await stat(join(dir, "journal.v1.json"))).mode & 0o777).toBe(
        0o600,
      );
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual(current);
      expect(
        await runPeopleSteps(
          f.port("invite"),
          next,
          { ...f.t, operationId: "reinvite" },
          "invite",
        ),
      ).toMatchObject({ ok: true });
      expect(f.writes.slice(-2)).toEqual(["enable", "grant"]);
      await rm(path);
      await expect(next.records()).rejects.toThrow("journal");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("refuses a fresh cross-project operation ID while a durable operation is unresolved", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vera-people-pending-"));
    try {
      const file = new FilePeopleJournal(dir);
      const f = adapterFixture(file);
      f.options.failGrant = true;
      expect(
        await runPeopleSteps(f.port("invite"), file, f.t, "invite"),
      ).toMatchObject({ ok: false, layer: "membership" });
      const next = new FilePeopleJournal(dir);
      const original = await next.load(f.t.operationId);
      expect(original?.status).toBe("pending");
      await expect(
        next.exclusive(() =>
          next.save({
            ...original!,
            target: {
              ...original!.target,
              operationId: "new-project-op",
              projectId: "00000000-0000-4000-8000-000000000099",
            },
          }),
        ),
      ).rejects.toThrow("journal");
      expect(await next.records()).toEqual([original]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("keeps records private, durable, restartable and exclusive", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vera-people-test-"));
    try {
      const f = adapterFixture();
      const file = new FilePeopleJournal(dir);
      const result = await runPeopleSteps(
        f.port("invite"),
        file,
        f.t,
        "invite",
      );
      expect(result.ok).toBe(true);
      const next = new FilePeopleJournal(dir);
      expect((await next.load(f.t.operationId))?.status).toBe("complete");
      expect((await stat(join(dir, "journal.json"))).mode & 0o777).toBe(0o600);
      await file.exclusive(async () => {
        await expect(next.exclusive(async () => {})).rejects.toThrow();
      });
      await writeFile(join(dir, "journal.json"), "{broken");
      await expect(next.records()).rejects.toThrow("journal");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
