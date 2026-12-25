// Decides whether main needs a test run now. The "Start" workflow for main
// passes the event name, main's head commit and the workflow's recent runs on
// main (`gh run list --json`), and starts a run when the answer is "start".
// Both VERA repositories keep the same copy of this file.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const MAX_AGE_MS = 3 * 60 * 60 * 1000;

export function decide({ event, head, runs, now }) {
  // Pull request runs are never a result for main, and a cancelled run is no
  // result at all.
  const counted = runs
    .filter(
      (run) =>
        !run.event.startsWith("pull_request") && run.conclusion !== "cancelled",
    )
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const answer = (start, reason) => ({ start, reason });

  if (counted.some((run) => run.headSha === head))
    return answer(false, "main's head already has a run");

  // Started by hand, or by a red run that is just finishing: that run still
  // counts as running here, so this comes before the check for one.
  if (event === "workflow_dispatch")
    return answer(true, "asked for, and main's head has no run");

  const last = counted.find((run) => run.status === "completed");
  if (last && last.conclusion !== "success")
    return answer(true, `main is red (last result: ${last.conclusion})`);

  if (counted.some((run) => run.status !== "completed"))
    return answer(false, "a run is already waiting or running");

  if (event === "schedule") return answer(true, "main has moved");

  if (counted.length === 0) return answer(true, "main has no run yet");
  // The time the run was created, so re-running an old one does not reset it.
  const age = now - Date.parse(counted[0].createdAt);
  // Written so that an unreadable date starts a run instead of never testing.
  if (!(age <= MAX_AGE_MS))
    return answer(true, "the newest run started more than 3 hours ago");
  return answer(false, "main is green and was tested in the last 3 hours");
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [event, head] = process.argv.slice(2);
  if (!event || !head) throw new Error("Usage: main-run-due.mjs <event> <sha>");
  const runs = JSON.parse(readFileSync(0, "utf8"));
  const { start, reason } = decide({ event, head, runs, now: Date.now() });
  console.log(`${start ? "start" : "skip"}: ${reason}`);
}
