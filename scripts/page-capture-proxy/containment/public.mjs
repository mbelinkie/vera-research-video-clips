// node public.mjs PROBE OUTDIR TSX_LOADER [killAtMs] URL...   Public pages only.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [probe, out, loader, kill, ...urls] = process.argv.slice(2);
for (const url of urls) {
  const log = `${out}/public-relay.jsonl`;
  rmSync(log, { force: true });
  const front = spawn(
    process.execPath,
    [
      "--import",
      pathToFileURL(loader).href,
      new URL("front.ts", import.meta.url).pathname,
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
  let text = "",
    stopped = false,
    proxied = 0;
  child.stdout.on("data", (d) => (text += d));
  const direct = new Set();
  const poll = setInterval(() => {
    const pids = /pids (-?\d+) (-?\d+) (-?\d+)/u
      .exec(text)
      ?.slice(1)
      .filter((p) => Number(p) > 0);
    if (pids)
      try {
        for (const row of execFileSync(
          "lsof",
          ["-nP", "-a", "-i", "-p", pids.join(",")],
          { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
        )
          .split("\n")
          .slice(1)
          .filter(Boolean))
          if (row.includes(`->127.0.0.1:${relay}`)) proxied += 1;
          else
            direct.add(
              `${stopped ? "after-kill " : ""}${row.split(/\s+/u).slice(7).join(" ")}`,
            );
      } catch {
        /* no sockets */
      }
  }, 250);
  if (Number(kill))
    setTimeout(() => {
      front.kill("SIGKILL");
      stopped = true;
    }, Number(kill));
  await new Promise((r) => child.once("exit", r));
  clearInterval(poll);
  front.kill("SIGKILL");
  const answers = {};
  if (existsSync(log))
    for (const line of readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)) {
      const e = JSON.parse(line);
      const k = `${/:(\d+) /u.exec(e.line)?.[1]} ${e.answer.split(" ")[1]}`;
      answers[k] = (answers[k] ?? 0) + 1;
    }
  console.log(
    JSON.stringify({
      url,
      killAt: Number(kill),
      answers,
      socketsToProxySeen: proxied,
      direct: [...direct],
      probe: text
        .split("\n")
        .filter((l) => /^(nav|page)/u.test(l))
        .map((l) => l.slice(0, 330)),
    }),
  );
}
