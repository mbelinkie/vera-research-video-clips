import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { LocalFileLocations } from "@research-video/db-local";
import { z } from "zod";
import { backfillLocalVideoDimensions } from "./local-video-dimensions-backfill.ts";

const options = {
  "project-id": { type: "string" },
  "locator-db": { type: "string" },
  "cloud-origin": { type: "string" },
  ffmpeg: { type: "string" },
  ffprobe: { type: "string" },
  apply: { type: "boolean" },
} as const;

function absolutePath(value: string | undefined): string {
  if (!value || !isAbsolute(value) || value.includes("\0"))
    throw new Error("Invalid absolute path.");
  return value;
}

export function parseBackfillArguments(argv: string[], env: NodeJS.ProcessEnv) {
  const { values, tokens } = parseArgs({
    args: argv,
    options,
    strict: true,
    allowPositionals: false,
    tokens: true,
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option" || seen.has(token.name))
      throw new Error("Duplicate or unexpected argument.");
    seen.add(token.name);
  }
  const projectId = z.uuid().parse(values["project-id"]).toLowerCase();
  const locatorDb = absolutePath(values["locator-db"]);
  const tools = {
    ffmpeg: absolutePath(values.ffmpeg),
    ffprobe: absolutePath(values.ffprobe),
  };
  const origin = new URL(values["cloud-origin"] ?? "");
  if (
    (origin.protocol !== "https:" &&
      !(
        origin.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)
      )) ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  )
    throw new Error("Invalid cloud origin.");
  const authorization = env.RESEARCH_AUTHORIZATION;
  if (!authorization || !/^Bearer [A-Za-z0-9._~+/-]+=*$/u.test(authorization))
    throw new Error("Missing or invalid bearer.");
  return {
    projectId,
    locatorDb,
    cloudOrigin: origin.origin,
    tools,
    authorization,
    apply: values.apply === true,
  };
}

const statuses = [
  "skipped",
  "unchanged",
  "would_update",
  "updated",
  "relink_required",
  "conflict",
  "failed",
] as const;

export async function runBackfillCli(
  argv: string[],
  ports: {
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    fetch?: typeof fetch;
    openDatabase?: (filename: string) => DatabaseSync;
    checkExecutable?: (filename: string) => Promise<void>;
    stdout?: (message: string) => void;
    stderr?: (message: string) => void;
  } = {},
): Promise<number> {
  const stdout = ports.stdout ?? console.log;
  const stderr = ports.stderr ?? console.error;
  let config: ReturnType<typeof parseBackfillArguments>;
  try {
    config = parseBackfillArguments(argv, ports.env ?? process.env);
  } catch {
    stderr(
      "Invalid configuration. Require --project-id, --locator-db, --cloud-origin, --ffmpeg, --ffprobe and RESEARCH_AUTHORIZATION; optionally --apply.",
    );
    return 2;
  }
  const signal = ports.signal ?? new AbortController().signal;
  let database: DatabaseSync | undefined;
  try {
    signal.throwIfAborted();
    const check =
      ports.checkExecutable ?? ((path) => access(path, constants.X_OK));
    await check(config.tools.ffmpeg);
    await check(config.tools.ffprobe);
    signal.throwIfAborted();
    database = (
      ports.openDatabase ??
      ((path) => new DatabaseSync(path, { readOnly: true }))
    )(config.locatorDb);
    // Verify the existing locator schema even for projects with no videos.
    // Do not run migrations, change pragmas or create a missing database.
    database
      .prepare(
        "SELECT user_id, project_id, source_id, root, root_device, root_inode, filename, revision FROM local_file_locations LIMIT 0",
      )
      .all();
    const outcomes = await backfillLocalVideoDimensions(
      {
        projectId: config.projectId,
        authorization: config.authorization,
        apply: config.apply,
        signal,
      },
      {
        cloudOrigin: config.cloudOrigin,
        tools: config.tools,
        locations: new LocalFileLocations(database),
        ...(ports.fetch ? { fetch: ports.fetch } : {}),
      },
    );
    // Close before reporting success. A close failure is an operational error.
    const opened = database;
    database = undefined;
    opened.close();
    const counts = Object.fromEntries(
      statuses.map((status) => [
        status,
        outcomes.filter((row) => row.status === status).length,
      ]),
    );
    stdout(
      JSON.stringify({
        mode: config.apply ? "apply" : "dry-run",
        counts,
        outcomes,
      }),
    );
    return counts.relink_required || counts.conflict || counts.failed ? 1 : 0;
  } catch {
    stderr(
      "Backfill did not complete. It may have partially applied changes; check configuration/access and rerun safely.",
    );
    return 1;
  } finally {
    if (database) {
      try {
        database.close();
      } catch {
        stderr("Could not close the locator database.");
      }
    }
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  void runBackfillCli(process.argv.slice(2), { signal: abort.signal })
    .then((code) => {
      process.exitCode = code;
    })
    .finally(() => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    });
}
