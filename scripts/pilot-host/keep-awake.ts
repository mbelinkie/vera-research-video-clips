import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
const run = promisify(execFile);

export async function powerSource(): Promise<"ac" | "battery" | "unknown"> {
  try {
    const { stdout } = await run("/usr/bin/pmset", ["-g", "batt"], {
      timeout: 2000,
    });
    return stdout.includes("'AC Power'")
      ? "ac"
      : stdout.includes("'Battery Power'")
        ? "battery"
        : "unknown";
  } catch {
    return "unknown";
  }
}

/** Own only the child we spawned. -s is AC-only even between power polls;
 * -w additionally ties its lifetime to the exact tunnel process. */
export class KeepAwake {
  private child: ChildProcess | undefined;
  private stopped = false;
  constructor(
    private readonly pid: number | undefined,
    private readonly start: (pid: number) => ChildProcess = (pid) =>
      spawn("/usr/bin/caffeinate", ["-s", "-w", String(pid)], {
        stdio: "ignore",
      }),
  ) {}
  get active() {
    return (
      this.child !== undefined &&
      this.child.pid !== undefined &&
      !this.child.killed
    );
  }
  reconcile(wanted: boolean) {
    if (!wanted || this.stopped) {
      this.release();
      return;
    }
    if (this.child || !Number.isSafeInteger(this.pid) || this.pid! <= 0) return;
    try {
      const child = this.start(this.pid!);
      this.child = child;
      const clear = () => {
        if (this.child === child) this.child = undefined;
      };
      child.once("error", clear);
      child.once("exit", clear);
    } catch {
      /* retry on the next sample */
    }
  }
  private release() {
    const child = this.child;
    if (child && !child.killed) child.kill("SIGTERM");
    // Do not spawn a replacement until the prior owned process exits.
  }
  stop() {
    this.stopped = true;
    this.release();
  }
}
