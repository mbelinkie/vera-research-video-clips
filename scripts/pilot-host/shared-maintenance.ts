// TL#1256. The legacy pilot paths cannot establish a shared promotion proof.
// Keep coordination distinct from the operating-system/DB adapters: a failed
// step never opens admissions in a finally block.
import { createHash } from "node:crypto";
import type {
  JournalCheckpoint,
  VerifiedJournal,
} from "./authority-journal.ts";
import { planDenialReplay } from "./authority-journal.ts";

const sha = /^[a-f0-9]{64}$/u;
const commit = /^[a-f0-9]{40}$/u;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
export const sharedSchemas = ["public", "stt_authoring"] as const;
export const fencedRoles = [
  "vera_catalog_runtime",
  "vera_authoring_runtime",
  "vera_authority_journal_broker",
] as const;
export const sharedMaintenanceRefusal = () =>
  new Error(
    "Shared catalog maintenance proof missing or incomplete; keep both services fenced",
  );

export type Fence = {
  deployment: string;
  database: string;
  epoch: number;
  operation: string;
};
export type ServiceDrain = {
  fence: Fence;
  service: "research" | "authoring";
  stopped: true;
  inFlight: 0;
  pendingMaterializations: 0;
};
export type DatabaseDrain = {
  fence: Fence;
  roles: readonly {
    name: string;
    canLogin: false;
    canConnect: false;
    backends: 0;
  }[];
  preparedTransactions: 0;
};
export type SharedDrain = {
  fence: Fence;
  services: readonly ServiceDrain[];
  database: DatabaseDrain;
};
export type SharedManifest = {
  fence: Fence;
  schemas: readonly string[];
  roleAclDigest: string;
  schemaDigest: string;
  dataDigest: string;
  assetDigest: string;
  releases: { research: string; authoring: string };
  journal: JournalCheckpoint;
};
export type RecoveryProof = {
  fence: Fence;
  manifestDigest: string;
  latest: JournalCheckpoint;
  replayedOperations: readonly string[];
  generationFloor: number;
  freshCeiling: number;
  roleAclDigest: string;
  schemaDigest: string;
  assetDigest: string;
  releases: SharedManifest["releases"];
};

function sameFence(a: Fence, b: Fence) {
  return (
    a.deployment === b.deployment &&
    a.database === b.database &&
    a.epoch === b.epoch &&
    a.operation === b.operation
  );
}
function validFence(fence: Fence) {
  return (
    uuid.test(fence.deployment) &&
    uuid.test(fence.operation) &&
    /^[a-z][a-z0-9_]{0,62}$/u.test(fence.database) &&
    Number.isSafeInteger(fence.epoch) &&
    fence.epoch > 0
  );
}
function exact(actual: readonly string[], expected: readonly string[]) {
  return (
    actual.length === expected.length &&
    new Set(actual).size === expected.length &&
    expected.every((v) => actual.includes(v))
  );
}
function validCheckpoint(cp: JournalCheckpoint) {
  return (
    uuid.test(cp.deployment) &&
    Number.isSafeInteger(cp.sequence) &&
    cp.sequence > 0 &&
    sha.test(cp.head) &&
    Number.isSafeInteger(cp.ceiling) &&
    cp.ceiling > 0 &&
    cp.ceiling <= 2147483647
  );
}
function sameCheckpoint(a: JournalCheckpoint, b: JournalCheckpoint) {
  return (
    a.deployment === b.deployment &&
    a.sequence === b.sequence &&
    a.head === b.head &&
    a.ceiling === b.ceiling
  );
}

export function assertSharedDrain(fence: Fence, drain: SharedDrain) {
  if (
    !validFence(fence) ||
    !sameFence(fence, drain.fence) ||
    !exact(
      drain.services.map((s) => s.service),
      ["research", "authoring"],
    ) ||
    !drain.services.every(
      (s) =>
        sameFence(s.fence, fence) &&
        s.stopped === true &&
        s.inFlight === 0 &&
        s.pendingMaterializations === 0,
    ) ||
    !sameFence(drain.database.fence, fence) ||
    drain.database.preparedTransactions !== 0 ||
    !exact(
      drain.database.roles.map((r) => r.name),
      fencedRoles,
    ) ||
    !drain.database.roles.every(
      (r) => r.canLogin === false && r.canConnect === false && r.backends === 0,
    )
  )
    throw sharedMaintenanceRefusal();
}

export function assertSharedManifest(
  manifest: SharedManifest,
  drain: SharedDrain,
  latest: VerifiedJournal,
) {
  assertSharedDrain(manifest.fence, drain);
  if (
    !exact(manifest.schemas, sharedSchemas) ||
    ![
      manifest.roleAclDigest,
      manifest.schemaDigest,
      manifest.dataDigest,
      manifest.assetDigest,
    ].every((v) => sha.test(v)) ||
    !commit.test(manifest.releases.research) ||
    !commit.test(manifest.releases.authoring) ||
    !validCheckpoint(manifest.journal) ||
    manifest.journal.deployment !== manifest.fence.deployment ||
    !sameCheckpoint(manifest.journal, latest) ||
    latest.pending.size
  )
    throw sharedMaintenanceRefusal();
}

export function digestSharedManifest(manifest: SharedManifest): string {
  return createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
}

/** Pure guard; actual promotion must re-read the independent journal, receipts,
 * staged database ACLs, releases and asset digests while holding the exclusive
 * maintenance fence. This function does not itself authorize host/DB OPEN. */
export function assertRecoveryProof(input: {
  fence: Fence;
  drain: SharedDrain;
  manifest: SharedManifest;
  manifestDigest: string;
  latest: VerifiedJournal;
  proof: RecoveryProof;
  priorReservedCeiling: number;
}) {
  const {
    fence,
    drain,
    manifest,
    manifestDigest,
    latest,
    proof,
    priorReservedCeiling,
  } = input;
  assertSharedDrain(fence, drain);
  const last = latest.records.at(-1)?.action;
  const previousCeiling = latest.records
    .slice(0, -1)
    .reduce((n, r) => (r.action.kind === "reserve" ? r.action.ceiling : n), 0);
  if (
    last?.kind !== "reserve" ||
    previousCeiling !== priorReservedCeiling ||
    manifestDigest !== digestSharedManifest(manifest) ||
    !validFence(manifest.fence) ||
    manifest.fence.database !== fence.database ||
    manifest.fence.epoch > fence.epoch ||
    manifest.fence.deployment !== fence.deployment ||
    !sameFence(proof.fence, fence) ||
    !sha.test(manifestDigest) ||
    proof.manifestDigest !== manifestDigest ||
    !validCheckpoint(proof.latest) ||
    !sameCheckpoint(proof.latest, latest) ||
    !exact(manifest.schemas, sharedSchemas) ||
    !sha.test(manifest.dataDigest) ||
    !validCheckpoint(manifest.journal) ||
    manifest.journal.deployment !== fence.deployment ||
    !sha.test(proof.roleAclDigest) ||
    proof.roleAclDigest !== manifest.roleAclDigest ||
    !sha.test(proof.schemaDigest) ||
    proof.schemaDigest !== manifest.schemaDigest ||
    !sha.test(proof.assetDigest) ||
    proof.assetDigest !== manifest.assetDigest ||
    !commit.test(proof.releases.research) ||
    !commit.test(proof.releases.authoring) ||
    proof.releases.research !== manifest.releases.research ||
    proof.releases.authoring !== manifest.releases.authoring ||
    !Number.isSafeInteger(priorReservedCeiling) ||
    priorReservedCeiling < manifest.journal.ceiling ||
    proof.generationFloor !== priorReservedCeiling ||
    proof.freshCeiling !== latest.ceiling ||
    proof.freshCeiling <= proof.generationFloor
  )
    throw sharedMaintenanceRefusal();
  const replay = planDenialReplay(manifest.journal, latest);
  // F3 has not supplied permanent-closure replay; ownership transfer needs
  // independent replacement-owner authority. No generic promotion fallback.
  if (
    replay.denies.some(
      (r) =>
        r.denial.kind === "closure" ||
        r.denial.kind === "transfer" ||
        r.denial.kind === "exact-actions",
    ) ||
    !exact(
      proof.replayedOperations,
      replay.denies.map((r) => r.op),
    )
  )
    throw sharedMaintenanceRefusal();
}
