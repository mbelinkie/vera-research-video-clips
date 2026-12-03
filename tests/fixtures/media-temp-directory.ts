import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function createMediaTempDirectory(
  prefix: string,
  tempRoot = tmpdir(),
): Promise<string> {
  // macOS can report a temp root under /var, which is an alias for /private/var.
  return mkdtemp(join(await realpath(tempRoot), prefix));
}
