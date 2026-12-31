// The Research child records a receipt only after its shared drain succeeds
// and Node exits normally. A forced kill skips the exit callback.
import { writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const drainDelayMs = 3_000;

export function drainProbe(root: string) {
  let receipt: string | undefined;
  return {
    async delay() {
      const request = await readFile(join(root, "slow-drain"), "utf8").catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        },
      );
      if (!request?.startsWith(process.pid + "\n")) return;
      receipt = request;
      await sleep(drainDelayMs);
    },
    complete() {
      const completed = receipt;
      if (!completed) return;
      process.once("exit", (code) => {
        if (code === 0)
          writeFileSync(join(root, "drain-finished"), completed, {
            flag: "wx",
            mode: 0o600,
          });
      });
    },
  };
}
