import { randomBytes, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  AuthorityBroker,
  type AuthorityPermitDatabase,
} from "./authority-broker.ts";
import {
  AuthorityJournal,
  initializeAuthorityJournal,
  planDenialReplay,
} from "./authority-journal.ts";
import {
  type AuthorityReceiptProof,
  type ExactAuthorityAction,
  type ReceiptKey,
} from "./authority-receipts.ts";
import {
  SharedAdmissionGate,
  type AdmissionIdentity,
} from "./shared-admission-fence.ts";

const separateDevice = () => {
  try {
    return statSync(tmpdir()).dev !== statSync("/dev/shm").dev;
  } catch {
    return false;
  }
};
const makeActions = (): ExactAuthorityAction[] => {
  const project = randomUUID();
  return [
    {
      kind: "member-role",
      project,
      user: randomUUID(),
      generation: 3,
      priorRole: "owner",
      nextRole: "administrator",
    },
    {
      kind: "member-role",
      project,
      user: randomUUID(),
      generation: 4,
      priorRole: "administrator",
      nextRole: "owner",
    },
  ];
};
async function fixture(
  action: (f: {
    broker: AuthorityBroker;
    identity: AdmissionIdentity;
    gate: SharedAdmissionGate;
    journal: AuthorityJournal;
    snapshot: Awaited<ReturnType<typeof initializeAuthorityJournal>>;
    root: string;
    state: {
      key?: ReceiptKey;
      proof?: unknown;
      revokes: number;
      registrationFailure: boolean;
    };
  }) => Promise<void>,
) {
  const root = await mkdtemp(
    join(await realpath(tmpdir()), "authority-broker-"),
  );
  const primary = await mkdtemp(
    join(await realpath(tmpdir()), "authority-primary-"),
  );
  const independent = await mkdtemp("/dev/shm/authority-independent-");
  try {
    const identity: AdmissionIdentity = {
      deployment: randomUUID(),
      epoch: 1,
      database: {
        systemIdentifier: "123456789",
        databaseOid: "12345",
        databaseName: "synthetic",
      },
    };
    const gate = new SharedAdmissionGate(root);
    const closed = await gate.initializeClosed(identity, randomUUID());
    await gate.openVerified(closed, async () => "a".repeat(64));
    const paths = { deployment: identity.deployment, primary, independent };
    const snapshot = await initializeAuthorityJournal(
      paths,
      randomBytes(32),
      100,
    );
    const journal = new AuthorityJournal(paths);
    const state: {
      key?: ReceiptKey;
      proof?: unknown;
      revokes: number;
      registrationFailure: boolean;
    } = { revokes: 0, registrationFailure: false };
    const database: AuthorityPermitDatabase = {
      async register(key) {
        const anchored = await journal.verify();
        expect(anchored.head).toBe(key.hash);
        expect(anchored.sequence).toBe(key.sequence);
        expect(anchored.pending.get(key.op)).toEqual({
          kind: "exact-actions",
          epoch: key.epoch,
          actions: key.actions,
        });
        state.key = structuredClone(key);
        if (state.registrationFailure)
          throw new Error("registration outcome unknown");
      },
      async readCommitted() {
        return state.proof ?? null;
      },
      async revoke() {
        state.revokes++;
        return true;
      },
    };
    await action({
      broker: new AuthorityBroker(identity, gate, journal, database),
      identity,
      gate,
      journal,
      snapshot,
      root,
      state,
    });
  } finally {
    for (const path of [root, primary, independent])
      await rm(path, { recursive: true, force: true });
  }
}
function proof(key: ReceiptKey): AuthorityReceiptProof {
  const { actions, ...anchor } = key;
  return {
    ...anchor,
    writerXid: "1001",
    receipts: actions.map((action, index) => ({
      index,
      action,
      generation: 10 + index,
    })),
  };
}
it.skipIf(!separateDevice())(
  "anchors exact transfer before registration and requires the full independently read committed receipt",
  async () => {
    await fixture(
      async ({ broker, gate, identity, journal, state, snapshot }) => {
        const actions = makeActions();
        await expect(broker.begin(actions.slice(0, 1))).rejects.toThrow();
        const op = await broker.begin(actions);
        expect(state.key?.op).toBe(op);
        await expect(
          gate.admit(identity, "research", "http"),
        ).rejects.toThrow();
        await expect(
          gate.admit(identity, "authoring", "socket"),
        ).rejects.toThrow();
        await expect(broker.begin(actions)).rejects.toThrow();
        await expect(broker.complete(randomUUID())).rejects.toThrow();
        const pending = await journal.verify();
        expect(() => planDenialReplay(snapshot, pending)).toThrow();
        state.proof = proof(state.key!);
        await broker.complete(op);
        const result = await journal.verify();
        expect(result.pending.size).toBe(0);
        expect(result.records.at(-1)?.action).toEqual({
          kind: "receipt-committed",
          op,
          proof: state.proof,
        });
        expect(
          planDenialReplay(snapshot, result).denies.map((r) => r.op),
        ).toEqual([op]);
        const lease = await gate.admit(identity, "research", "http");
        await lease.release();
      },
    );
  },
);
it.skipIf(!separateDevice())(
  "closes both services and retains intent when proof is partial, mismatched, absent, or registration is uncertain",
  async () => {
    for (const failure of [
      "partial",
      "wrong-anchor",
      "old-stamp",
      "absent",
      "register",
      "writer-failed",
    ]) {
      await fixture(
        async ({ broker, identity, gate, journal, state, root, snapshot }) => {
          state.registrationFailure = failure === "register";
          if (state.registrationFailure)
            await expect(broker.begin(makeActions())).rejects.toThrow();
          else {
            const op = await broker.begin(makeActions());
            const p = proof(state.key!);
            if (failure === "partial") p.receipts.pop();
            if (failure === "wrong-anchor") p.hash = "b".repeat(64);
            if (failure === "old-stamp") p.receipts[0]!.generation = 3;
            state.proof = failure === "absent" ? null : p;
            if (failure === "writer-failed")
              await expect(broker.writerFailed(op)).rejects.toThrow();
            else await expect(broker.complete(op)).rejects.toThrow();
          }
          const latest = await journal.verify();
          expect(latest.pending.size).toBe(1);
          expect(state.revokes).toBe(1);
          expect(() => planDenialReplay(snapshot, latest)).toThrow();
          expect(
            JSON.parse(await readFile(join(root, "fence.json"), "utf8")),
          ).toMatchObject({ mode: "closed", epoch: 2 });
          await expect(
            gate.admit(identity, "research", "worker"),
          ).rejects.toThrow();
          await expect(
            gate.admit({ ...identity, epoch: 2 }, "authoring", "http"),
          ).rejects.toThrow();
        },
      );
    }
  },
);
