/**
 * When logged clips have their words timed (#1180). Timing one clip takes this
 * computer minutes and about 1 GB of memory, so it waits for the night: every
 * clip saved by 4 am, one video at a time. A night that was missed or cut short
 * is caught up only while the computer is otherwise idle.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { availableParallelism, loadavg } from "node:os";
import { promisify } from "node:util";

const START_HOUR = 4;
const NIGHT_HOURS = 5;
/** Share of memory that must be free, and the most work already running per
 * processor core. */
const NIGHT = { freeMemory: 25, load: 0.75 };
const CATCH_UP = { freeMemory: 40, load: 0.25 };

/** The latest 4 am, local time. */
export function lastTimingStart(now: Date): Date {
  const start = new Date(now);
  start.setHours(START_HOUR, 0, 0, 0);
  if (start > now) start.setDate(start.getDate() - 1);
  return start;
}

/** Answers before each video, so timing pauses by itself when the computer gets
 * busy. Only clips saved by the last 4 am are due, day or night: one logged
 * this afternoon waits for tonight. */
export function createClipTimingSchedule(
  computer: {
    now?: () => Date;
    freeMemoryPercent?: () => Promise<number>;
    loadPerCore?: () => number;
  } = {},
): () => Promise<Date | undefined> {
  const {
    now = () => new Date(),
    freeMemoryPercent = readFreeMemoryPercent,
    loadPerCore = () => loadavg()[0]! / availableParallelism(),
  } = computer;
  return async () => {
    const at = now();
    const start = lastTimingStart(at);
    const night = at.getTime() - start.getTime() < NIGHT_HOURS * 3_600_000;
    const limit = night ? NIGHT : CATCH_UP;
    if (loadPerCore() > limit.load) return undefined;
    return (await freeMemoryPercent()) >= limit.freeMemory ? start : undefined;
  };
}

/** Node's own free-memory figure leaves out what macOS can reclaim at once. An
 * unreadable figure counts as none free. */
async function readFreeMemoryPercent(): Promise<number> {
  try {
    if (process.platform === "darwin") {
      const { stdout } = await promisify(execFile)(
        "/usr/bin/memory_pressure",
        ["-Q"],
        { timeout: 10_000 },
      );
      return Number(/free percentage:\s*(\d+)%/u.exec(stdout)?.[1] ?? 0);
    }
    const info = await readFile("/proc/meminfo", "utf8");
    const kilobytes = (name: string) =>
      Number(new RegExp(`^${name}:\\s+(\\d+)`, "mu").exec(info)?.[1] ?? 0);
    return (100 * kilobytes("MemAvailable")) / (kilobytes("MemTotal") || 1);
  } catch {
    return 0;
  }
}
