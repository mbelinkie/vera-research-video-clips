import { randomBytes, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AuthorityJournal,
  initializeAuthorityJournal,
  planDenialReplay,
} from "./authority-journal.ts";
import {
  assertRecoveryProof,
  assertSharedDrain,
  assertSharedManifest,
  digestSharedManifest,
  fencedRoles,
  type Fence,
  type SharedDrain,
  type SharedManifest,
} from "./shared-maintenance.ts";

const hex = "a".repeat(64);
const revision = "b".repeat(40);
const fence: Fence = {
  deployment: randomUUID(),
  database: "synthetic",
  epoch: 1,
  operation: randomUUID(),
};
function drainFor(f: Fence): SharedDrain {
  return {
    fence: f,
    services: (["research", "authoring"] as const).map((service) => ({
      fence: f,
      service,
      stopped: true,
      inFlight: 0,
      pendingMaterializations: 0,
    })),
    database: {
      fence: f,
      preparedTransactions: 0,
      roles: fencedRoles.map((name) => ({
        name,
        canLogin: false,
        canConnect: false,
        backends: 0,
      })),
    },
  };
}
function separateDevice() {
  try {
    return statSync(tmpdir()).dev !== statSync("/dev/shm").dev;
  } catch {
    return false;
  }
}

describe("shared maintenance proof", () => {
  it("requires both service receipts and every database role at the same fence", () => {
    const drain = drainFor(fence);
    expect(() => assertSharedDrain(fence, drain)).not.toThrow();
    expect(() =>
      assertSharedDrain(fence, {
        ...drain,
        services: drain.services.slice(0, 1),
      }),
    ).toThrow();
    expect(() =>
      assertSharedDrain(fence, {
        ...drain,
        database: {
          ...drain.database,
          roles: drain.database.roles.slice(0, 2),
        },
      }),
    ).toThrow();
    expect(() => assertSharedDrain({ ...fence, epoch: 2 }, drain)).toThrow();
  });

  it.skipIf(!separateDevice())(
    "requires a complete anchored journal and exact recovery proof",
    async () => {
      const primary = await mkdtemp(
        join(await realpath(tmpdir()), "authority-test-"),
      );
      const independent = await mkdtemp("/dev/shm/authority-test-");
      const paths = { primary, independent, deployment: fence.deployment };
      try {
        const journal = new AuthorityJournal(paths);
        await expect(journal.verify()).rejects.toThrow();
        const snapshot = await initializeAuthorityJournal(
          paths,
          randomBytes(32),
          100,
        );
        const manifest: SharedManifest = {
          fence,
          schemas: ["public", "stt_authoring"],
          roleAclDigest: hex,
          schemaDigest: hex,
          dataDigest: hex,
          assetDigest: hex,
          releases: { research: revision, authoring: revision },
          journal: snapshot,
        };
        const initial = await journal.verify();
        expect(() =>
          assertSharedManifest(manifest, drainFor(fence), initial),
        ).not.toThrow();
        expect(() =>
          assertSharedManifest(
            { ...manifest, schemas: ["public"] },
            drainFor(fence),
            initial,
          ),
        ).toThrow();
        const op = randomUUID();
        const intent = await journal.append({
          kind: "intent",
          op,
          denial: {
            kind: "remove",
            project: randomUUID(),
            user: randomUUID(),
            generation: 7,
            priorRole: "editor",
          },
        });
        await expect(journal.append({ kind: "aborted", op })).rejects.toThrow();
        const pending = await journal.verify();
        expect(() => planDenialReplay(snapshot, pending)).toThrow();
        await journal.append({
          kind: "committed",
          op,
          resultingGenerations: [8],
        });
        await journal.append({ kind: "reserve", ceiling: 200 });
        const latest = await journal.verify();
        expect(
          planDenialReplay(snapshot, latest).denies.map((r) => r.op),
        ).toEqual([op]);
        expect(() => planDenialReplay(intent, latest)).toThrow();
        const next = { ...fence, epoch: 2, operation: randomUUID() };
        const manifestDigest = digestSharedManifest(manifest);
        const proof = {
          fence: next,
          manifestDigest,
          latest,
          replayedOperations: [op],
          generationFloor: 100,
          freshCeiling: 200,
          roleAclDigest: hex,
          schemaDigest: hex,
          assetDigest: hex,
          releases: manifest.releases,
        };
        const input = {
          fence: next,
          drain: drainFor(next),
          manifest,
          manifestDigest,
          latest,
          proof,
          priorReservedCeiling: 100,
        };
        expect(() => assertRecoveryProof(input)).not.toThrow();
        expect(() =>
          assertRecoveryProof({
            ...input,
            proof: { ...proof, replayedOperations: [] },
          }),
        ).toThrow();
        expect(() =>
          assertRecoveryProof({
            ...input,
            proof: { ...proof, assetDigest: "c".repeat(64) },
          }),
        ).toThrow();
        expect(() =>
          assertRecoveryProof({
            ...input,
            proof: { ...proof, generationFloor: 150 },
            priorReservedCeiling: 150,
          }),
        ).toThrow();
        const anchor = join(independent, "anchor.json");
        const anchorBytes = await readFile(anchor);
        await rm(anchor);
        await expect(journal.verify()).rejects.toThrow();
        await writeFile(anchor, anchorBytes, { mode: 0o600 });
        await mkdir(join(primary, "writer.lock"), { mode: 0o700 });
        await expect(journal.verify()).rejects.toThrow();
        await rm(join(primary, "writer.lock"), { recursive: true });
        const mirror = join(independent, "journal.ndjson");
        const mirrorBytes = await readFile(mirror);
        await writeFile(mirror, mirrorBytes.subarray(0, -1));
        await expect(journal.verify()).rejects.toThrow();
      } finally {
        await rm(primary, { recursive: true, force: true });
        await rm(independent, { recursive: true, force: true });
      }
    },
  );
});
