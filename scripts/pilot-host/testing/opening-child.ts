// Tests only (#1256): one opening or one recovery in a process of its own, to be
// stopped at a given step. See opening-fixture.ts.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { recoverShared } from "../shared-host.ts";
import { activateShared } from "../shared-opening.ts";
import { hostFor, type OpeningConfig } from "./opening-fixture.ts";
import { stopAt } from "./stop-at.ts";

const [file, what, at, trace] = process.argv.slice(2);
const config = JSON.parse(await readFile(file!, "utf8")) as OpeningConfig;
const host = hostFor(config);
stopAt(Number(at), trace!);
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
