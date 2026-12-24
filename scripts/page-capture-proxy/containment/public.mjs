// node public.mjs PROBE OUTDIR TSX_LOADER stop|run URL...   Public pages only.
// "stop" kills the proxy while the page is loading; "run" leaves it running.
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  connections,
  judgeStop,
  loadEnded,
  relayLines,
  reportedPids,
} from "./watch.ts";

const [probe, out, loader, mode, ...urls] = process.argv.slice(2);
if (!["stop", "run"].includes(mode) || !urls.length)
  throw new Error("usage: public.mjs PROBE OUTDIR TSX_LOADER stop|run URL...");
mkdirSync(out, { recursive: true });
let failed = false;
for (const url of urls) {
  const log = `${out}/public-relay.jsonl`;
  rmSync(log, { force: true });
  const front = spawn(
    process.execPath,
    [
      "--import",
      pathToFileURL(loader).href,
      fileURLToPath(new URL("front.ts", import.meta.url)),
      log,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const { relay } = JSON.parse(
    await new Promise((resolve, reject) => {
      front.stdout.once("data", (d) => resolve(String(d)));
      front.once("exit", () => reject(new Error("The proxy did not start")));
    }),
  );
  const child = spawn(probe, [String(relay), url, "12"], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  let text = "";
  let stoppedAt;
  let proxied = 0;
  let looks = 0;
  const failures = [];
  const direct = new Set();
  child.stdout.on("data", (d) => (text += d));
  const poll = setInterval(() => {
    // Looking takes a moment, so note first which side of the stop it is on.
    const after = stoppedAt !== undefined;
    let open;
    try {
      open = connections(reportedPids(text));
    } catch (error) {
      failures.push(error.message);
      return;
    }
    if (!open) return;
    if (after) looks += 1;
    for (const row of open)
      if (row.includes(`127.0.0.1:${relay}`)) proxied += 1;
      else direct.add(`${after ? "after-stop " : ""}${row}`);
    // Stop only once a proxy connection was seen, the page has begun to arrive
    // and it has not finished, so its pictures and scripts are still loading.
    if (
      mode === "stop" &&
      !after &&
      proxied &&
      /^nav arriving /mu.test(text) &&
      loadEnded(text) === undefined
    ) {
      front.kill("SIGKILL");
      stoppedAt = Date.now();
    }
  }, 50);
  const code = await new Promise((r) => child.once("exit", r));
  clearInterval(poll);
  front.kill("SIGKILL");
  const answers = {};
  for (const e of relayLines(log)) {
    const k = `${/:(\d+) /u.exec(e.line)?.[1]} ${e.answer.split(" ")[1]}`;
    answers[k] = (answers[k] ?? 0) + 1;
  }
  const endedAt = loadEnded(text);
  const verdict =
    mode === "stop"
      ? judgeStop({ stoppedAt, endedAt, proxied, looks, failures })
      : failures.length
        ? { error: `could not inspect connections: ${failures[0]}` }
        : proxied
          ? {}
          : { error: "no connection to the proxy was ever seen" };
  if (code !== 0) verdict.error ??= `the probe ended with ${code}`;
  if (verdict.error || direct.size) failed = true;
  console.log(
    JSON.stringify({
      url,
      mode,
      ...verdict,
      loadEndedAfterStopMs:
        stoppedAt && endedAt ? endedAt - stoppedAt : undefined,
      answers,
      proxyConnectionsSeen: proxied,
      looksAfterStop: mode === "stop" ? looks : undefined,
      direct: [...direct],
      probe: text
        .split("\n")
        .filter((l) => /^(nav|page)/u.test(l))
        .map((l) => l.slice(0, 330)),
    }),
  );
}
process.exit(failed ? 1 : 0);
