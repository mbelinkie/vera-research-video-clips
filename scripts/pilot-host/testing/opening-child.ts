// Tests only (#1256): one opening or one recovery in a process of its own, to be
// stopped at a given step. See opening-fixture.ts.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { text } from "node:stream/consumers";
import { recoverShared } from "../shared-host.ts";
import { activateShared } from "../shared-opening.ts";
import { hostFor, type OpeningConfig } from "./opening-host.ts";
import { stopAt } from "./stop-at.ts";

const config = JSON.parse(
  await readFile(process.argv[2]!, "utf8"),
) as OpeningConfig;
const host = hostFor(config);
// Everything is loaded. Wait to be told what to do and where to stop.
const [what, at, trace] = JSON.parse(await text(process.stdin)) as [
  "open" | "recover",
  number,
  string,
];
stopAt(at, trace);
if (what === "open")
  await activateShared(host, {
    database: config.database,
    pictures: config.pictures,
    staged: config.staged,
    journalKey: randomBytes(32),
    rehearse: () => Promise.resolve(config.approved),
  });
else await recoverShared(host);
process.exit(0);
