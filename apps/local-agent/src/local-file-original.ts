import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import {
  sameLocalFile,
  type LocalFileIdentity,
} from "@research-video/contracts";
import type { FileLocation } from "@research-video/db-local";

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
  const { root, filename, rootDevice, rootInode } = location;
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
      String(stats.dev) !== rootDevice ||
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
    await check();
    return { file: opened, byteSize: Number(before.size), check };
  } catch {
    await file?.close();
    throw new OriginalUnavailable();
  }
}

export async function hashOriginal(
  original: Awaited<ReturnType<typeof openOriginal>>,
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
    if (!bytesRead) throw new OriginalUnavailable();
    hash.update(block.subarray(0, bytesRead));
    offset += bytesRead;
  }
  await original.check();
  return { sha256: hash.digest("hex"), byteSize: offset };
}

export async function resolveOriginal(
  location: FileLocation | undefined,
  expected: LocalFileIdentity,
  signal?: AbortSignal,
) {
  if (!location) throw new OriginalUnavailable();
  const original = await openOriginal(location);
  try {
    if (
      original.byteSize !== expected.byteSize ||
      !sameLocalFile(await hashOriginal(original, signal), expected)
    )
      throw new OriginalUnavailable();
    return original;
  } catch (error) {
    await original.file.close();
    throw error;
  }
}
