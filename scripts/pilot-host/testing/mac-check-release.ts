import { execFile } from "node:child_process";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { within } from "./mac-check-safety.ts";

const run = promisify(execFile);
export async function requireRehearsalResearch(root: string) {
  const path = join(root, "scripts/pilot-host/launchd.ts");
  if (
    (await realpath(path).catch(() => undefined)) !== path ||
    !(await lstat(path)).isFile() ||
    !/^export const macCheckLaunchctlProtocol = 2;$/mu.test(
      await readFile(path, "utf8"),
    )
  )
    throw new Error(
      "Mac check refused: Research release lacks rehearsal launchctl protocol 2",
    );
}

export async function verifyReleaseLinks(root: string) {
  if ((await realpath(root)) !== root)
    throw new Error("Mac check refused: release path resolves outside scratch");
  for (const entry of await readdir(root, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isDirectory() && !entry.isFile() && !entry.isSymbolicLink())
      throw new Error(
        `Mac check refused: special file in release at ${join(entry.parentPath, entry.name)}`,
      );
    if (entry.isSymbolicLink()) {
      const path = join(entry.parentPath, entry.name);
      const declared = resolve(entry.parentPath, await readlink(path));
      const target = await realpath(path).catch(() => undefined);
      if (!within(root, declared) || !target || !within(root, target))
        throw new Error(
          `Mac check refused: link escapes release or is unresolved at ${path}`,
        );
    }
  }
}

export async function copyCheckRelease(source: string, folder: string) {
  // Preserve links for inspection and copy file contents independently of the source.
  const copy =
    process.platform === "darwin" ? ["-cRP"] : ["-a", "--reflink=auto"];
  // The Node services need neither Git metadata nor a developer's Python environment.
  const entries = (await readdir(source))
    .filter((name) => name !== ".git" && name !== ".venv")
    .map((name) => join(source, name));
  await mkdir(folder, { mode: 0o700 });
  if (entries.length) await run("/bin/cp", [...copy, ...entries, folder]);
  await verifyReleaseLinks(folder);
}

export async function writeReleaseReceipt(path: string, text: string) {
  // The copy may contain a previous receipt. Unlink the entry itself and then
  // require exclusive creation, so neither a link nor a hard link is written through.
  await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  await writeFile(path, text, { flag: "wx", mode: 0o600 });
}
