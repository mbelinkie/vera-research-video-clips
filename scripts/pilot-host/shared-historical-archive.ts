// TL#1256: authenticate the historical artifact against the independent
// journal before unpacking it or allowing any staged database mutation.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import type { backupSharedPilot } from "../pilot-data.ts";
import type { AdmissionFence } from "./shared-admission-fence.ts";
import type {
  AuthenticatedBaseline,
  AuthorityJournal,
  MaintenanceStage,
} from "./authority-journal.ts";
import { decryptFile } from "./backup-crypto.ts";
import { ensurePrivateDir } from "./files.ts";
import {
  sharedMaintenanceRefusal as refuse,
  sharedSchemas,
} from "./shared-maintenance.ts";

const tar = promisify(execFile);
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const digest = (value: unknown) => sha(Buffer.from(JSON.stringify(value)));
const hex = /^[a-f0-9]{64}$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const commit = /^[a-f0-9]{40}$/u;

export type HistoricalSharedManifest = Awaited<
  ReturnType<typeof backupSharedPilot>
>["manifest"];

async function regularFile<T>(
  path: string,
  work: (handle: Awaited<ReturnType<typeof open>>, size: number) => Promise<T>,
) {
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o077) !== 0)
      throw refuse();
    return await work(handle, info.size);
  } finally {
    await handle.close();
  }
}

export async function hashFile(path: string, expectedSize?: number) {
  return regularFile(path, async (handle, size) => {
    if (expectedSize !== undefined && size !== expectedSize) throw refuse();
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false }))
      hash.update(chunk as Buffer);
    return hash.digest("hex");
  });
}

async function jsonFile(path: string) {
  return regularFile(path, async (handle) => handle.readFile());
}

async function exactDirectory(path: string, entries: string[]) {
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (info.mode & 0o077) !== 0 ||
    !isDeepStrictEqual((await readdir(path)).sort(), [...entries].sort())
  )
    throw refuse();
}

export async function verifySharedArchiveFiles(
  root: string,
  manifest: HistoricalSharedManifest,
) {
  const assetsDir = await lstat(join(root, "assets"));
  if (
    !assetsDir.isDirectory() ||
    assetsDir.isSymbolicLink() ||
    (assetsDir.mode & 0o077) !== 0
  )
    throw refuse();
  if (
    (await hashFile(join(root, "catalog.dump"))) !== manifest.sqlDumpSha256 ||
    // Besides these it may hold pictures that only an unsaved edit names.
    !manifest.inventory.pictures.every((pin) =>
      manifest.assets.pictures.some(({ file: _file, ...kept }) =>
        isDeepStrictEqual(kept, pin),
      ),
    )
  )
    throw refuse();
  const files = new Set<string>();
  const objects = new Map<
    string,
    HistoricalSharedManifest["assets"]["objects"][number]
  >();
  const add = async (file: string, expected: string, size: number) => {
    if (
      !Number.isSafeInteger(size) ||
      size < 0 ||
      !hex.test(expected) ||
      files.has(file)
    )
      throw refuse();
    files.add(file);
    if ((await hashFile(join(root, file), size)) !== expected) throw refuse();
  };
  for (const obj of manifest.assets.objects) {
    const id = obj.key + "\u0000" + obj.versionId;
    if (
      typeof obj.key !== "string" ||
      !obj.key ||
      obj.key.includes("\u0000") ||
      !uuid.test(obj.versionId) ||
      !obj.contentType ||
      obj.file !== "assets/" + sha(Buffer.from(id)) + ".blob" ||
      objects.has(id)
    )
      throw refuse();
    await add(obj.file, obj.sha256, obj.byteSize);
    objects.set(id, obj);
  }
  const referencedKeys = new Set<string>();
  const required = new Set<string>();
  for (const ref of manifest.assets.references) {
    const id = ref.object_key + "\u0000" + ref.object_version_id;
    const obj = objects.get(id);
    if (
      !obj ||
      obj.sha256 !== ref.sha256 ||
      obj.byteSize !== Number(ref.byte_size) ||
      (ref.mime_type !== undefined && ref.mime_type !== obj.contentType)
    )
      throw refuse();
    required.add(id);
    referencedKeys.add(ref.object_key);
  }
  for (const head of manifest.assets.visibleHeads) {
    if (!referencedKeys.delete(head.key)) throw refuse();
    if (head.versionId !== null) {
      const id = head.key + "\u0000" + head.versionId;
      if (!objects.has(id)) throw refuse();
      required.add(id);
    }
  }
  if (referencedKeys.size || required.size !== objects.size) throw refuse();
  for (const pin of manifest.assets.pictures) {
    if (
      !uuid.test(pin.project) ||
      !uuid.test(pin.revision) ||
      pin.byteCount < 1 ||
      pin.byteCount > 20 * 1024 * 1024 ||
      pin.file !==
        "assets/quote-" +
          sha(Buffer.from([pin.project, pin.revision, pin.sha256].join("/"))) +
          ".blob"
    )
      throw refuse();
    await add(pin.file, pin.sha256, pin.byteCount);
  }
  await exactDirectory(
    join(root, "assets"),
    [...files].map((file) => file.slice("assets/".length)),
  );
}

/**
 * Historical source must be a verified backup stage of the exact original
 * physical database, not merely an encrypted file with a valid password.
 * The original live authority comparison remains mandatory in the caller's
 * held-drain scope. Plaintext is invocation-private and never retained.
 */
type ArchiveInput = {
  destination: string;
  stagingRoot: string;
  key: Buffer;
  journal: AuthorityJournal;
  sourceOperation: string;
  originalFence: AdmissionFence;
};
type HistoricalSource = {
  root: string;
  manifest: HistoricalSharedManifest;
  manifestDigest: string;
  signed: AuthenticatedBaseline;
};
type PublicationSource = HistoricalSource & {
  stage: MaintenanceStage;
  evidenceDigest: string;
  encryptedDigest: string;
};

export function withVerifiedHistoricalArchive<T>(
  input: ArchiveInput,
  work: (source: HistoricalSource) => Promise<T>,
): Promise<T> {
  return withArchive(input, false, work);
}

/** Recovery of the backup publication itself, never a historical restore.
 * A started record anchors the exact plaintext; authenticate the existing
 * ciphertext and complete the receipt only if all original bytes agree. */
export function withReverifiedBackupPublication<T>(
  input: ArchiveInput,
  work: (source: PublicationSource) => Promise<T>,
): Promise<T> {
  return withArchive(input, true, work);
}

/** Unpack one decrypted archive and require that it agrees with itself. Whether
 * it is the right backup is the caller's question. */
export async function unpackSharedArchive(
  archive: string,
  staging: string,
  expectedManifest?: string,
) {
  const extract = join(staging, "extract");
  await mkdir(extract, { mode: 0o700 });
  await tar("/usr/bin/tar", ["-C", extract, "-xf", archive], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  await exactDirectory(extract, ["backup"]);
  const root = join(extract, "backup");
  await exactDirectory(root, [
    "assets",
    "baseline.json",
    "catalog.dump",
    "manifest.json",
  ]);
  const raw = await jsonFile(join(root, "manifest.json"));
  const manifestDigest = sha(raw);
  if (expectedManifest !== undefined && manifestDigest !== expectedManifest)
    throw refuse();
  const manifest = JSON.parse(raw.toString("utf8")) as HistoricalSharedManifest;
  if (
    manifest.format !== "VERA_SHARED_BACKUP_V1" ||
    !isDeepStrictEqual(manifest.schemas, sharedSchemas) ||
    !commit.test(manifest.releases.research) ||
    !commit.test(manifest.releases.authoring) ||
    !hex.test(manifest.authorityDigest) ||
    !hex.test(manifest.sqlDumpSha256) ||
    digest(manifest.inventory.roleAcl) !== manifest.roleAclDigest ||
    digest(manifest.inventory.schema) !== manifest.schemaDigest ||
    digest(manifest.inventory.data) !== manifest.dataDigest ||
    digest(manifest.assets) !== manifest.assetDigest
  )
    throw refuse();
  const signed = JSON.parse(
    (await jsonFile(join(root, "baseline.json"))).toString("utf8"),
  ) as AuthenticatedBaseline;
  return { root, manifest, manifestDigest, signed };
}

async function withArchive<T>(
  input: ArchiveInput,
  sameOperation: boolean,
  work: (source: PublicationSource) => Promise<T>,
): Promise<T> {
  const { journal, sourceOperation, originalFence } = input;
  if (
    !uuid.test(sourceOperation) ||
    originalFence.mode !== "closed" ||
    !isAbsolute(input.destination) ||
    !isAbsolute(input.stagingRoot)
  )
    throw refuse();
  const stage = await journal.readMaintenanceStage(sourceOperation);
  if (
    !stage ||
    stage.kind !== "backup" ||
    (stage.stage !== "verified" &&
      !(sameOperation && stage.stage === "started")) ||
    (sameOperation && !isDeepStrictEqual(stage.fence, originalFence)) ||
    stage.fence.deployment !== originalFence.deployment ||
    stage.fence.epoch > originalFence.epoch ||
    // Each update or restore moves to a new database of the same deployment;
    // its earlier backups stay usable. The caller proves the current one.
    stage.fence.database.systemIdentifier !==
      originalFence.database.systemIdentifier
  )
    throw refuse();
  await ensurePrivateDir(input.stagingRoot);
  const staging = await mkdtemp(join(input.stagingRoot, "historical-"));
  try {
    const encrypted = join(
      input.destination,
      "vera-shared-" + sourceOperation + ".verabk",
    );
    const archive = join(staging, "archive.tar");
    const encryptedDigest = await hashFile(encrypted);
    await decryptFile(encrypted, input.key, archive);
    const plaintextDigest = await hashFile(archive);
    const manifestDigest = stage.manifestDigest;
    const evidenceDigest = digest({
      manifestDigest,
      plaintextDigest,
      encryptedDigest,
    });
    if (
      (stage.stage === "started" ? plaintextDigest : evidenceDigest) !==
        stage.evidenceDigest ||
      (await hashFile(encrypted)) !== encryptedDigest
    )
      throw refuse();
    // Only the exact bytes already authenticated and anchored by a verified
    // backup stage reach tar. An arbitrary encrypted tar is not trusted.
    const { root, manifest, signed } = await unpackSharedArchive(
      archive,
      staging,
      manifestDigest,
    );
    if (
      !isDeepStrictEqual(manifest.fence, stage.fence) ||
      !isDeepStrictEqual(manifest.checkpoint, stage.checkpoint)
    )
      throw refuse();
    const latest = await journal.verify();
    const baseline = await journal.verifyBaseline(
      signed,
      manifestDigest,
      latest,
    );
    if (
      !isDeepStrictEqual(baseline.fence, manifest.fence) ||
      !isDeepStrictEqual(baseline.checkpoint, manifest.checkpoint) ||
      digest(baseline.authority) !== manifest.authorityDigest
    )
      throw refuse();
    await verifySharedArchiveFiles(root, manifest);
    return await work({
      root,
      manifest,
      manifestDigest,
      signed,
      stage,
      evidenceDigest,
      encryptedDigest,
    });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
