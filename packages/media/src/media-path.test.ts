import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  link,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertSafeDirectory, assertRegularMediaFile } from "./video.ts";

describe("owned media path checks", () => {
  let parent: string;
  let root: string;
  let outside: string;
  let file: string;

  beforeAll(async () => {
    parent = await mkdtemp(
      join(await realpath(tmpdir()), "research-media-path-"),
    );
    root = join(parent, "owned");
    outside = join(parent, "outside");
    await mkdir(root);
    await mkdir(outside);
    await mkdir(join(root, "nested"));
    await mkdir(join(outside, "nested"));
    file = join(root, "nested", "video.mp4");
    await writeFile(file, "synthetic");
    await writeFile(join(outside, "video.mp4"), "outside");
    await writeFile(join(root, "empty.mp4"), "");
    await writeFile(join(root, "linked-original.mp4"), "hardlink");
    await link(join(root, "linked-original.mp4"), join(root, "hardlink.mp4"));
    await symlink(file, join(root, "file-link.mp4"));
    await symlink(outside, join(root, "directory-link"));
  });
  afterAll(async () => {
    if (parent) await rm(parent, { recursive: true, force: true });
  });

  it("admits real directories and nonempty single-link files inside the root", async () => {
    await expect(assertSafeDirectory(root, root)).resolves.toBeUndefined();
    await expect(
      assertSafeDirectory(join(root, "nested") + sep, root),
    ).resolves.toBeUndefined();
    await expect(assertRegularMediaFile(file, root)).resolves.toBe(9);
  });

  it("rejects directory symlinks, including trailing separators and nested paths", async () => {
    const alias = join(root, "directory-link");
    for (const path of [alias, alias + sep, join(alias, "nested")]) {
      await expect(assertSafeDirectory(path, root)).rejects.toThrow();
    }
    await expect(
      assertRegularMediaFile(join(alias, "video.mp4"), root),
    ).rejects.toThrow();
  });

  it("rejects files as directories and missing directories", async () => {
    await expect(assertSafeDirectory(file, root)).rejects.toThrow();
    await expect(
      assertSafeDirectory(join(root, "missing"), root),
    ).rejects.toThrow();
  });

  it("rejects a symlink, directory, empty file, hardlink and missing file", async () => {
    for (const name of [
      "file-link.mp4",
      "nested",
      "empty.mp4",
      "hardlink.mp4",
      "missing.mp4",
    ]) {
      await expect(
        assertRegularMediaFile(join(root, name), root),
      ).rejects.toThrow();
    }
  });

  it("rejects real existing paths outside an explicitly allowed root, including traversal", async () => {
    const siblingWithSharedPrefix = root + "-other";
    await mkdir(siblingWithSharedPrefix);
    await writeFile(join(siblingWithSharedPrefix, "video.mp4"), "outside");
    for (const directory of [
      outside,
      siblingWithSharedPrefix,
      root + sep + ".." + sep + "outside",
    ]) {
      await expect(assertSafeDirectory(directory, root)).rejects.toThrow(
        /outside|path/i,
      );
      await expect(
        assertRegularMediaFile(directory + sep + "video.mp4", root),
      ).rejects.toThrow(/outside|path/i);
    }
  });

  it("rejects traversal through a directory symlink even without an explicit root", async () => {
    await expect(
      assertSafeDirectory(join(root, "directory-link") + sep + ".."),
    ).rejects.toThrow();
    await expect(
      assertSafeDirectory(join(root, "directory-link") + sep),
    ).rejects.toThrow();
  });
});
