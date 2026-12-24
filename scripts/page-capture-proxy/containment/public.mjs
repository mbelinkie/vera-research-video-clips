// node public.mjs PROBE OUTDIR TSX_LOADER STOP_AFTER_MS URL...   Public pages only.
// STOP_AFTER_MS kills the proxy that long after it first answers the page with
// a tunnel; 0 leaves it running. Exits 1 if any page proves nothing.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { engineSockets, startFront } from "./support.mjs";
const [probe, out, loader, stopText, ...urls] = process.argv.slice(2);
const stopAfter = Number(stopText);
mkdirSync(out, { recursive: true });
for (const url of urls) {
  const log = `${out}/public-relay.jsonl`;
  rmSync(log, { force: true });
  const { front, relay } = await startFront(loader, log);
  const answered = () =>
    existsSync(log)
      ? readFileSync(log, "utf8").split("\n").filter(Boolean).map(JSON.parse)
      : [];
  const child = spawn(probe, [String(relay), url, "12"], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  let text = "";
  child.stdout.on("data", (data) => (text += data));
  const direct = new Set();
  let proxied = 0,
    before = 0,
    after = 0,
    stopTimer,
    stop = null;
  const observe = () => {
    const sockets = engineSockets(text);
    if (!sockets) return null;
    if (stop) after += 1;
    else before += 1;
    const own = sockets.filter((row) => row.includes(`->127.0.0.1:${relay}`));
    proxied += own.length;
    for (const row of sockets)
      if (!own.includes(row)) direct.add(`${stop ? "after-stop " : ""}${row}`);
    return own.length;
  };
  const poll = setInterval(() => {
    observe();
    if (
      stopAfter &&
      !stopTimer &&
      answered().some((e) => / 200 /u.test(e.answer))
    )
      stopTimer = setTimeout(() => {
        // The stop only counts while the engine holds connections to the proxy
        // and has not yet reported the navigation as over.
        const openConnections = observe();
        const navigationOver = /^live /mu.test(text);
        front.kill("SIGKILL");
        stop = { openConnections, navigationOver };
      }, stopAfter);
  }, 250);
  await new Promise((resolve) => child.once("exit", resolve));
  clearInterval(poll);
  clearTimeout(stopTimer);
  front.kill("SIGKILL");
  const answers = {};
  for (const { line, answer } of answered()) {
    const key = `${/:(\d+) /u.exec(line)?.[1]} ${answer.split(" ")[1]}`;
    answers[key] = (answers[key] ?? 0) + 1;
  }
  const finished = /^nav finished/mu.test(text);
  const problems = [
    before === 0 && "the engine's sockets were never inspected",
    proxied === 0 && "no connection to the proxy was seen",
    !stopAfter && !finished && "the page did not load",
    stopAfter && !stop && "the proxy was never stopped",
    stop && !stop.openConnections && "no connection was open at the stop",
    stop && stop.navigationOver && "the load was already over at the stop",
    stop && after === 0 && "sockets were not inspected after the stop",
  ].filter(Boolean);
  if (problems.length) process.exitCode = 1;
  console.log(
    JSON.stringify({
      url,
      result: direct.size
        ? "direct connections seen"
        : problems.length
          ? "inconclusive"
          : "no direct connections seen",
      problems,
      stopAfter,
      stop,
      answers,
      observations: { before, after },
      socketsToProxySeen: proxied,
      direct: [...direct],
      probe: text
        .split("\n")
        .filter((line) => /^(live|nav|page)/u.test(line))
        .map((line) => line.slice(0, 330)),
    }),
  );
}
