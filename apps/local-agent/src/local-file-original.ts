import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import {
  sameLocalFile,
  type LocalFileIdentity,
} from "@research-video/contracts";
import type { FileLocation } from "@research-video/db-local";

const maxVerifiedOriginals = 256;
const verifiedOriginals = new Map<string, LocalFileIdentity>();
const activeVerifications = new Map<
  string,
  { identity: Promise<LocalFileIdentity>; signal: AbortSignal | undefined }
>();

export class OriginalUnavailable extends Error {
  readonly statusCode = 409;
  readonly code = "local_file_relink_required";
  constructor(
    message = "The original is missing or has changed. Relink the matching file on this Mac.",
  ) {
    super(message);
  }
}

export async function pickedLocation(path: string): Promise<FileLocation> {
  if (!isAbsolute(path) || path.includes("\0"))
    throw new OriginalUnavailable(
      "Choose a regular media file in the Mac picker.",
    );
  try {
    const root = await realpath(dirname(path));
    const stats = await lstat(root, { bigint: true });
    if (!stats.isDirectory()) throw new OriginalUnavailable();
    return {
      root,
      rootDevice: String(stats.dev),
      rootInode: String(stats.ino),
      filename: basename(path),
    };
  } catch {
    throw new OriginalUnavailable("The selected directory is unavailable.");
  }
}

function sameStat(a: BigIntStats, b: BigIntStats) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.ctimeNs === b.ctimeNs &&
    a.mtimeNs === b.mtimeNs &&
    b.isFile() &&
    b.nlink === 1n
  );
}

export async function openOriginal(location: FileLocation) {
  const { root, filename, rootInode } = location;
  if (
    !isAbsolute(root) ||
    !filename ||
    filename !== basename(filename) ||
    filename === "." ||
    filename === ".." ||
    filename.includes("\0")
  )
    throw new OriginalUnavailable();
  const path = join(root, filename);
  const checkRoot = async () => {
    const stats = await lstat(root, { bigint: true });
    if (
      !stats.isDirectory() ||
      String(stats.ino) !== rootInode ||
      (await realpath(root)) !== root
    )
      throw new OriginalUnavailable();
  };
  let file: FileHandle | undefined;
  try {
    await checkRoot();
    const before = await lstat(path, { bigint: true });
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      before.size <= 0n ||
      before.size > BigInt(Number.MAX_SAFE_INTEGER)
    )
      throw new OriginalUnavailable();
    const opened = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    file = opened;
    const check = async () => {
      try {
        await checkRoot();
        if (
          !sameStat(before, await opened.stat({ bigint: true })) ||
          !sameStat(before, await lstat(path, { bigint: true }))
        )
          throw new OriginalUnavailable();
      } catch {
        throw new OriginalUnavailable();
      }
    };
    // Cheap per-chunk guard: the open descriptor still has the verified
    // size, mtime/ctime and inode, so none of the bytes read were rewritten.
    const checkContent = async () => {
      try {
        if (!sameStat(before, await opened.stat({ bigint: true })))
          throw new OriginalUnavailable();
      } catch {
        throw new OriginalUnavailable();
      }
    };
    await check();
    const statKey = [
      before.dev,
      before.ino,
      before.size,
      before.mtimeNs,
      before.ctimeNs,
    ].join(":");
    return {
      file: opened,
      byteSize: Number(before.size),
      statKey,
      check,
      checkContent,
    };
  } catch {
    await file?.close();
    throw new OriginalUnavailable();
  }
}

type OpenOriginal = Awaited<ReturnType<typeof openOriginal>>;

// Streams a verified original without copying it. Each chunk is released only
// after the descriptor is shown unchanged, so an in-place rewrite aborts the
// response instead of mixing old and new bytes. The next availability check
// re-hashes the changed file and reports that a relink is required.
export async function* streamVerified(
  stream: AsyncIterable<string | Buffer>,
  original: Pick<OpenOriginal, "checkContent">,
) {
  for await (const chunk of stream) {
    await original.checkContent();
    yield chunk;
  }
}

async function readOriginalIdentity(
  original: OpenOriginal,
  signal?: AbortSignal,
): Promise<LocalFileIdentity> {
  const hash = createHash("sha256");
  const block = Buffer.allocUnsafe(1024 * 1024);
  let offset = 0;
  while (offset < original.byteSize) {
    signal?.throwIfAborted();
    const { bytesRead } = await original.file.read(
      block,
      0,
      Math.min(block.length, original.byteSize - offset),
      offset,
    );
    // Let the in-flight read settle before observing cancellation or closing.
    signal?.throwIfAborted();
    if (!bytesRead) throw new OriginalUnavailable();
    hash.update(block.subarray(0, bytesRead));
    offset += bytesRead;
  }
  signal?.throwIfAborted();
  await original.check();
  signal?.throwIfAborted();
  return { sha256: hash.digest("hex"), byteSize: offset };
}

async function waitForVerification(
  identity: Promise<LocalFileIdentity>,
  signal?: AbortSignal,
) {
  if (!signal) return identity;
  signal.throwIfAborted();
  let onAbort!: () => void;
  const disconnected = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([identity, disconnected]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function hashOriginal(
  original: OpenOriginal,
  signal?: AbortSignal,
) {
  const { statKey } = original;
  while (true) {
    signal?.throwIfAborted();
    const verified = verifiedOriginals.get(statKey);
    if (verified) {
      await original.check();
      signal?.throwIfAborted();
      return verified;
    }
    const active = activeVerifications.get(statKey);
    if (!active) break;
    try {
      const identity = await waitForVerification(active.identity, signal);
      signal?.throwIfAborted();
      await original.check();
      signal?.throwIfAborted();
      return identity;
    } catch (error) {
      signal?.throwIfAborted();
      // A disconnected request can hand verification off to a waiting request.
      if (!active.signal?.aborted || error !== active.signal.reason)
        throw error;
    }
  }

  const identity = readOriginalIdentity(original, signal);
  activeVerifications.set(statKey, { identity, signal });
  try {
    const verified = await identity;
    signal?.throwIfAborted();
    verifiedOriginals.set(statKey, verified);
    if (verifiedOriginals.size > maxVerifiedOriginals) {
      const oldest = verifiedOriginals.keys().next();
      if (!oldest.done) verifiedOriginals.delete(oldest.value);
    }
    return verified;
  } finally {
    activeVerifications.delete(statKey);
  }
}

export async function resolveOriginal(
  location: FileLocation | undefined,
  expected: LocalFileIdentity,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (!location) throw new OriginalUnavailable();
  const original = await openOriginal(location);
  try {
    signal?.throwIfAborted();
    if (original.byteSize !== expected.byteSize)
      throw new OriginalUnavailable();
    const actual = await hashOriginal(original, signal);
    signal?.throwIfAborted();
    if (!sameLocalFile(actual, expected)) throw new OriginalUnavailable();
    return original;
  } catch (error) {
    await original.file.close();
    signal?.throwIfAborted();
    throw error;
  }
}
