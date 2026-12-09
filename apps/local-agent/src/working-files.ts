import {
  lstatSync,
  opendirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  type Dir,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

const MaximumEntries = 200_000;
const MaximumOpenDirectories = 64;

export class WorkingFilesUnavailableError extends Error {
  readonly code = "working_files_unavailable";
  readonly statusCode = 503;

  constructor() {
    super("Working-files storage is unavailable.");
  }
}

/** Captured once from the actual runtime cache directory, after startup mkdir. */
export type WorkingFilesRoot = Readonly<{
  canonicalPath: string;
  identity: string;
  parentIdentity: string;
}>;

function directoryIdentity(stats: {
  dev: number | bigint;
  ino: number | bigint;
}): string {
  return `${stats.dev}:${stats.ino}`;
}

export function captureWorkingFilesRoot(path: string): WorkingFilesRoot {
  try {
    if (!isAbsolute(path)) throw new WorkingFilesUnavailableError();
    const before = lstatSync(path);
    if (!before.isDirectory() || before.isSymbolicLink())
      throw new WorkingFilesUnavailableError();
    const canonicalPath = realpathSync(path);
    const after = lstatSync(canonicalPath);
    if (
      !after.isDirectory() ||
      directoryIdentity(before) !== directoryIdentity(after)
    )
      throw new WorkingFilesUnavailableError();
    const parent = lstatSync(dirname(canonicalPath));
    if (!parent.isDirectory() || parent.isSymbolicLink())
      throw new WorkingFilesUnavailableError();
    return Object.freeze({
      canonicalPath,
      identity: directoryIdentity(after),
      parentIdentity: directoryIdentity(parent),
    });
  } catch {
    throw new WorkingFilesUnavailableError();
  }
}

/** Missing leaf is empty; an alias, replaced root or inaccessible parent is not. */
export function checkedWorkingFilesRoot(
  root: WorkingFilesRoot,
): string | undefined {
  try {
    const path = root.canonicalPath;
    const parent = lstatSync(dirname(path));
    if (
      !parent.isDirectory() ||
      parent.isSymbolicLink() ||
      directoryIdentity(parent) !== root.parentIdentity ||
      realpathSync(dirname(path)) !== dirname(path)
    )
      throw new WorkingFilesUnavailableError();
    let stat;
    try {
      stat = lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      directoryIdentity(stat) !== root.identity ||
      realpathSync(path) !== path
    )
      throw new WorkingFilesUnavailableError();
    return path;
  } catch {
    throw new WorkingFilesUnavailableError();
  }
}

/** Read-only, bounded streaming traversal. Never opens a symlink entry.
 * Node path APIs cannot guarantee atomicity against external concurrent renames.
 * Recheck directory identity/canonical path before opening or reading children.
 */
export function measureWorkingFiles(
  root: WorkingFilesRoot,
  maxEntries = MaximumEntries,
): {
  bytes: number;
  bytesIsLowerBound: boolean;
} {
  if (
    !Number.isSafeInteger(maxEntries) ||
    maxEntries < 0 ||
    maxEntries > MaximumEntries
  )
    throw new WorkingFilesUnavailableError();
  const stack: { dir: Dir; path: string; identity: string }[] = [];
  let bytes = 0;
  let entries = 0;
  let bytesIsLowerBound = false;
  const assertDirectory = (path: string, identity: string) => {
    const stat = lstatSync(path);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      directoryIdentity(stat) !== identity ||
      realpathSync(path) !== path
    )
      throw new WorkingFilesUnavailableError();
  };
  const push = (path: string, identity: string) => {
    assertDirectory(path, identity);
    stack.push({ dir: opendirSync(path), path, identity });
    assertDirectory(path, identity);
  };
  try {
    const path = checkedWorkingFilesRoot(root);
    if (path === undefined) return { bytes: 0, bytesIsLowerBound: false };
    push(path, root.identity);
    while (stack.length) {
      const frame = stack[stack.length - 1]!;
      const entry = frame.dir.readSync();
      if (!entry) {
        frame.dir.closeSync();
        stack.pop();
        continue;
      }
      if (entries === maxEntries) {
        bytesIsLowerBound = true;
        break;
      }
      entries++;
      assertDirectory(frame.path, frame.identity);
      const child = join(frame.path, entry.name);
      const stat = lstatSync(child);
      if (stat.isSymbolicLink()) continue;
      if (stat.isFile()) {
        if (
          !Number.isSafeInteger(stat.size) ||
          stat.size < 0 ||
          stat.size > Number.MAX_SAFE_INTEGER - bytes
        ) {
          bytesIsLowerBound = true;
          break;
        }
        bytes += stat.size;
      } else if (stat.isDirectory()) {
        if (stack.length === MaximumOpenDirectories) {
          bytesIsLowerBound = true;
          continue;
        }
        push(child, directoryIdentity(stat));
      }
    }
    // Do not report a stale result if the owned root changed during measurement.
    if (checkedWorkingFilesRoot(root) !== path)
      throw new WorkingFilesUnavailableError();
    return { bytes, bytesIsLowerBound };
  } catch {
    throw new WorkingFilesUnavailableError();
  } finally {
    for (const frame of stack.reverse()) {
      try {
        frame.dir.closeSync();
      } catch {
        /* continue closing remaining handles */
      }
    }
  }
}

/** Invalidate authority before unlinking any bytes. The root itself is retained.
 * Synchronous traversal excludes other local-agent operations; external filesystem
 * renames cannot be made atomic with Node path APIs. Fail closed on observed changes.
 */
export function clearWorkingFiles(
  root: WorkingFilesRoot,
  invalidate: () => void,
): void {
  const stack: { dir: Dir; path: string; identity: string }[] = [];
  try {
    const path = checkedWorkingFilesRoot(root);
    invalidate();
    if (path === undefined) return;
    const check = (directory: string, identity: string) => {
      if (checkedWorkingFilesRoot(root) !== path)
        throw new WorkingFilesUnavailableError();
      const stat = lstatSync(directory);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        directoryIdentity(stat) !== identity ||
        realpathSync(directory) !== directory
      )
        throw new WorkingFilesUnavailableError();
    };
    const push = (directory: string, identity: string) => {
      if (stack.length === MaximumOpenDirectories)
        throw new WorkingFilesUnavailableError();
      check(directory, identity);
      stack.push({ dir: opendirSync(directory), path: directory, identity });
      check(directory, identity);
    };
    push(path, root.identity);
    while (stack.length) {
      const frame = stack[stack.length - 1]!;
      check(frame.path, frame.identity);
      const entry = frame.dir.readSync();
      if (!entry) {
        frame.dir.closeSync();
        stack.pop();
        check(frame.path, frame.identity);
        if (frame.path !== path) rmdirSync(frame.path);
        continue;
      }
      const child = join(frame.path, entry.name);
      const stat = lstatSync(child);
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        push(child, directoryIdentity(stat));
      } else {
        check(frame.path, frame.identity);
        unlinkSync(child);
      }
    }
    const measured = measureWorkingFiles(root, 0);
    if (measured.bytesIsLowerBound || checkedWorkingFilesRoot(root) !== path)
      throw new WorkingFilesUnavailableError();
  } catch {
    throw new WorkingFilesUnavailableError();
  } finally {
    for (const frame of stack.reverse()) {
      try {
        frame.dir.closeSync();
      } catch {
        /* close remaining handles */
      }
    }
  }
}
