import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  AuthorityJournal,
  initializeAuthorityJournal,
  type MaintenanceStage,
} from "./authority-journal.ts";
import { encryptFile } from "./backup-crypto.ts";
import {
  withReverifiedBackupPublication,
  withVerifiedHistoricalArchive,
} from "./shared-historical-archive.ts";
import type { AdmissionFence } from "./shared-admission-fence.ts";

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const digest = (value: unknown) => sha(Buffer.from(JSON.stringify(value)));
function separateDevice() {
  try {
    return statSync(tmpdir()).dev !== statSync("/dev/shm").dev;
  } catch {
    return false;
  }
}

it
  .skipIf(!separateDevice())
  .each([
    "success",
    "wrong-original",
    "started-only",
    "unanchored-ciphertext",
    "wrong-baseline",
    "corrupt-asset",
  ] as const)("historical encrypted archive: %s", async (scenario) => {
  const primary = await mkdtemp(join(await realpath(tmpdir()), "historical-"));
  const independent = await mkdtemp("/dev/shm/historical-");
  try {
    const deployment = randomUUID();
    const paths = { primary, independent, deployment };
    const journal = new AuthorityJournal(paths);
    const checkpoint = await initializeAuthorityJournal(
      paths,
      randomBytes(32),
      100,
    );
    const fence: AdmissionFence = {
      format: 1,
      mode: "closed",
      deployment,
      epoch: 2,
      operation: randomUUID(),
      database: {
        systemIdentifier: "123",
        databaseOid: "456",
        databaseName: "synthetic",
      },
    };
    const authority = { projects: [], users: [], members: [], tombstones: [] };
    const destination = join(primary, "destination");
    const stagingRoot = join(primary, "staging");
    const source = join(primary, "source");
    const backup = join(source, "backup");
    for (const dir of [
      destination,
      stagingRoot,
      source,
      backup,
      join(backup, "assets"),
    ])
      await mkdir(dir, { mode: 0o700 });
    const bytes = Buffer.from("original synthetic retained picture");
    const pin = {
      project: randomUUID(),
      revision: randomUUID(),
      sha256: sha(bytes),
      byteCount: bytes.length,
    };
    const file =
      "assets/quote-" +
      sha(Buffer.from([pin.project, pin.revision, pin.sha256].join("/"))) +
      ".blob";
    await writeFile(
      join(backup, file),
      scenario === "corrupt-asset" ? Buffer.alloc(bytes.length) : bytes,
      { mode: 0o600 },
    );
    const dump = Buffer.from("synthetic dump fixture, no database mutation");
    await writeFile(join(backup, "catalog.dump"), dump, { mode: 0o600 });
    const inventory = { roleAcl: {}, schema: {}, data: {}, pictures: [pin] };
    const assets = {
      references: [],
      objects: [],
      visibleHeads: [],
      pictures: [{ ...pin, file }],
    };
    const manifest = {
      format: "VERA_SHARED_BACKUP_V1",
      fence,
      schemas: ["public", "stt_authoring"],
      releases: { research: "a".repeat(40), authoring: "b".repeat(40) },
      checkpoint,
      authorityDigest: digest(authority),
      sqlDumpSha256: sha(dump),
      roleAclDigest: digest(inventory.roleAcl),
      schemaDigest: digest(inventory.schema),
      dataDigest: digest(inventory.data),
      assetDigest: digest(assets),
      inventory,
      assets,
    };
    const manifestDigest = digest(manifest);
    const signed = await journal.sealBaseline({
      format: 1,
      fence:
        scenario === "wrong-baseline"
          ? { ...fence, operation: randomUUID() }
          : fence,
      checkpoint,
      manifestDigest,
      authority,
    });
    await writeFile(join(backup, "manifest.json"), JSON.stringify(manifest), {
      mode: 0o600,
    });
    await writeFile(join(backup, "baseline.json"), JSON.stringify(signed), {
      mode: 0o600,
    });
    const archive = join(source, "archive.tar");
    execFileSync("/usr/bin/tar", ["-C", source, "-cf", archive, "backup"]);
    const key = randomBytes(32);
    const encrypted = join(
      destination,
      "vera-shared-" + fence.operation + ".verabk",
    );
    await encryptFile(archive, encrypted, key);
    const plaintextDigest = sha(await readFile(archive));
    const encryptedDigest = sha(await readFile(encrypted));
    const stage: MaintenanceStage = {
      format: 1,
      fence,
      checkpoint,
      manifestDigest,
      kind: "backup",
      stage: "prepared",
      evidenceDigest: plaintextDigest,
    };
    await journal.advanceMaintenanceStage(stage);
    await journal.advanceMaintenanceStage({ ...stage, stage: "started" });
    if (scenario !== "started-only")
      await journal.advanceMaintenanceStage({
        ...stage,
        stage: "verified",
        evidenceDigest: digest({
          manifestDigest,
          plaintextDigest,
          encryptedDigest,
        }),
      });
    if (scenario === "unanchored-ciphertext") {
      // Same key and identical authenticated plaintext do not make another
      // ciphertext the independently verified publication.
      await rm(encrypted);
      await encryptFile(archive, encrypted, key);
    }
    let calls = 0;
    const result = withVerifiedHistoricalArchive(
      {
        destination,
        stagingRoot,
        key,
        journal,
        sourceOperation: fence.operation,
        originalFence: {
          ...fence,
          operation: randomUUID(),
          epoch: 3,
          database:
            scenario === "wrong-original"
              ? { ...fence.database, systemIdentifier: "999" }
              : fence.database,
        },
      },
      async (verified) => {
        calls++;
        expect(verified.manifestDigest).toBe(manifestDigest);
        expect(await readFile(join(verified.root, file))).toEqual(bytes);
        return "verified";
      },
    );
    if (scenario === "success") {
      await expect(result).resolves.toBe("verified");
      expect(calls).toBe(1);
    } else {
      await expect(result).rejects.toThrow();
      expect(calls).toBe(0);
    }
    if (scenario === "started-only") {
      const recovered = await withReverifiedBackupPublication(
        {
          destination,
          stagingRoot,
          key,
          journal,
          sourceOperation: fence.operation,
          originalFence: fence,
        },
        async (source) => {
          expect(source.stage.stage).toBe("started");
          expect(source.evidenceDigest).toBe(
            digest({ manifestDigest, plaintextDigest, encryptedDigest }),
          );
          return source.manifestDigest;
        },
      );
      expect(recovered).toBe(manifestDigest);
      await expect(
        withReverifiedBackupPublication(
          {
            destination,
            stagingRoot,
            key,
            journal,
            sourceOperation: fence.operation,
            originalFence: { ...fence, operation: randomUUID() },
          },
          async () => "wrong operation",
        ),
      ).rejects.toThrow();
    }
    expect(await readdir(stagingRoot)).toEqual([]);
  } finally {
    await rm(primary, { recursive: true, force: true });
    await rm(independent, { recursive: true, force: true });
  }
});
