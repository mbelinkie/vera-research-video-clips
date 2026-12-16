import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  captureWorkingFilesRoot,
  checkedWorkingFilesRoot,
  clearWorkingFiles,
  measureWorkingFiles,
  WorkingFilesUnavailableError,
  type WorkingFilesRoot,
} from "./working-files.ts";

describe("working-files root authority", () => {
  let temp: string;
  let path: string;
  let root: WorkingFilesRoot;

  beforeEach(() => {
    temp = mkdtempSync(join(realpathSync(tmpdir()), "working-files-"));
    path = join(temp, "cache");
    mkdirSync(path);
    root = captureWorkingFilesRoot(path);
  });

  afterEach(() => {
    rmSync(temp, { recursive: true, force: true });
  });

  it("captures a valid, immutable root and checks its canonical path", () => {
    expect(Object.isFrozen(root)).toBe(true);
    expect(root.canonicalPath).toBe(path);
    expect(checkedWorkingFilesRoot(root)).toBe(path);
  });

  it("rejects missing, relative and regular-file paths at capture", () => {
    const file = join(temp, "file");
    writeFileSync(file, "not a directory");
    for (const invalid of [join(temp, "missing"), "relative/cache", file]) {
      expect(() => captureWorkingFilesRoot(invalid)).toThrow(
        WorkingFilesUnavailableError,
      );
    }
  });

  it("treats an absent previously captured leaf as empty, but rejects a file replacement", () => {
    renameSync(path, join(temp, "old-cache"));
    expect(checkedWorkingFilesRoot(root)).toBeUndefined();
    const invalidate = vi.fn();
    clearWorkingFiles(root, invalidate);
    expect(invalidate).toHaveBeenCalledOnce();
    writeFileSync(path, "replacement");
    expect(() => checkedWorkingFilesRoot(root)).toThrow(
      WorkingFilesUnavailableError,
    );
    expect(() => clearWorkingFiles(root, invalidate)).toThrow(
      WorkingFilesUnavailableError,
    );
    expect(invalidate).toHaveBeenCalledOnce();
    expect(readFileSync(path, "utf8")).toBe("replacement");
  });

  it("rejects a root redirected to a different parent even if its inode survives", () => {
    const outside = join(temp, "outside");
    mkdirSync(outside);
    const moved = join(outside, "cache");
    renameSync(path, moved);
    writeFileSync(join(moved, "keep"), "safe");
    const redirected = { ...root, canonicalPath: moved };
    expect(() => checkedWorkingFilesRoot(redirected)).toThrow(
      WorkingFilesUnavailableError,
    );
    const invalidate = vi.fn();
    expect(() => clearWorkingFiles(redirected, invalidate)).toThrow(
      WorkingFilesUnavailableError,
    );
    expect(invalidate).not.toHaveBeenCalled();
    expect(readFileSync(join(moved, "keep"), "utf8")).toBe("safe");
  });

  it("rechecks authority after invalidation before removing anything", () => {
    const outside = join(temp, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep"), "outside");
    writeFileSync(join(path, "copy"), "inside");
    const old = join(temp, "old-cache");
    const invalidate = vi.fn(() => {
      renameSync(path, old);
      symlinkSync(outside, path);
    });
    expect(() => clearWorkingFiles(root, invalidate)).toThrow(
      WorkingFilesUnavailableError,
    );
    expect(invalidate).toHaveBeenCalledOnce();
    expect(readdirSync(outside)).toEqual(["keep"]);
    expect(readFileSync(join(outside, "keep"), "utf8")).toBe("outside");
    expect(readFileSync(join(old, "copy"), "utf8")).toBe("inside");
  });

  it("allows a cleared root to be reused with its original authority", () => {
    writeFileSync(join(path, "first"), "old");
    const invalidate = vi.fn(() => {
      expect(readFileSync(join(path, "first"), "utf8")).toBe("old");
    });
    clearWorkingFiles(root, invalidate);
    expect(invalidate).toHaveBeenCalledOnce();
    expect(checkedWorkingFilesRoot(root)).toBe(path);
    writeFileSync(join(path, "next"), "new bytes");
    expect(measureWorkingFiles(root)).toEqual({
      bytes: 9,
      bytesIsLowerBound: false,
    });
    clearWorkingFiles(root, () => {});
    expect(readdirSync(path)).toEqual([]);
  });
});
