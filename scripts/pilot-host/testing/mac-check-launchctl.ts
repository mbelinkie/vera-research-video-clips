// Executed from the rehearsal checkout, independently of the active release.
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { checkEnvironment, scopedLaunchctl } from "./mac-check-safety.ts";

const run = promisify(execFile);
const scratch = checkEnvironment();
if (!scratch) throw new Error("Mac check launchctl requires its own scratch");
const fake = fileURLToPath(new URL("./fake-launchd.mjs", import.meta.url));
const launch = scopedLaunchctl(scratch, process.getuid!(), (args) =>
  process.platform === "darwin"
    ? run("/bin/launchctl", args)
    : run(process.execPath, [fake, scratch.root + "/launchd", ...args]),
);
try {
  const { stdout } = await launch(process.argv.slice(2));
  process.stdout.write(stdout);
} catch (error) {
  const failure = error as Error & { code?: number; stderr?: string };
  process.stderr.write(failure.stderr || failure.message + "\n");
  process.exitCode = typeof failure.code === "number" ? failure.code : 1;
}
