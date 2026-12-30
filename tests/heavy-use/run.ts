// After a signed-in web build, run with node --import tsx tests/heavy-use/run.ts.
import { execFileSync, fork } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { cpus, totalmem, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium, type BrowserServer } from "@playwright/test";
import {
  startDisposablePostgres,
  type DisposablePostgres,
} from "../../scripts/pilot-host/disposable-postgres.ts";
import { injectProbes, openTabs, operations, useTab } from "./browser.ts";
import { postgresSampler } from "./postgres.ts";
import {
  findings,
  minutesFrom,
  requestTable,
  summary,
  type Memory,
  type Report,
} from "./report.ts";
import type { Ready } from "./services.ts";
import { WORD_COUNT } from "../perf/fixtures/large-project.ts";

function startService(
  mode: string,
  scratch: string,
  url: string | undefined,
  worker?: Ready["worker"],
) {
  const child = fork(
    fileURLToPath(new URL("./services.ts", import.meta.url)),
    [mode, scratch, JSON.stringify(worker ?? null)],
    {
      execArgv: ["--import", "tsx"],
      env: { ...process.env, HEAVY_USE_DISPOSABLE_URL: url },
    },
  );
  const exited = new Promise<number | null>((done) => {
    child.once("exit", (code) => done(code));
    child.once("error", () => done(null));
  });
  return {
    pid: child.pid!,
    start: () => child.send("start", () => {}),
    ready: () =>
      Promise.race([
        new Promise<unknown>((done) => child.once("message", done)),
        exited.then((code) => {
          throw new Error(`${mode} exited before startup (code ${code})`);
        }),
        setTimeout(180_000, undefined, { ref: false }).then(() => {
          throw new Error(`${mode} startup timed out`);
        }),
      ]),
    async stop() {
      if (child.connected) child.send("stop", () => {});
      const code = await Promise.race([
        exited,
        setTimeout(55_000, "timeout", { ref: false }),
      ]);
      if (code === "timeout") {
        child.kill("SIGKILL");
        await exited;
      }
      if (code !== 0) throw new Error(`${mode} exited with ${code}`);
    },
  };
}

function memory(
  api: number,
  worker: number | undefined,
  browser: number,
): Memory {
  const processes = execFileSync("ps", ["-e", "-o", "pid=,ppid=,rss="], {
    encoding: "utf8",
  })
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/u).map(Number));
  const rss = (pid: number, tree = false): number => {
    const row = processes.find((process) => process[0] === pid);
    if (!row?.[2]) throw new Error(`No RSS for process ${pid}`);
    return (
      row[2] +
      (tree
        ? processes
            .filter((process) => process[1] === pid && process[2])
            .reduce((sum, process) => sum + rss(process[0]!, true), 0)
        : 0)
    );
  };
  return {
    api: rss(api),
    worker: worker === undefined ? null : rss(worker),
    browser: rss(browser, true),
  };
}

const minutes = minutesFrom(process.env.HEAVY_USE_MINUTES);
const probes = process.env.HEAVY_USE_PROBES === "1";
const embedded = process.env.HEAVY_USE_EMBEDDED === "1";
if (process.env.GITHUB_ACTIONS && (embedded || probes))
  throw new Error(
    "GitHub evidence requires native PostgreSQL and excludes diagnostic probes.",
  );

const scratch = await mkdtemp(join(tmpdir(), "research-heavy-use-"));
const output = "out/heavy-use";
await mkdir(output, { recursive: true });
const report: Report = {
  database: embedded ? "embedded" : "postgres",
  loadMinutes: minutes,
  requests: [],
  pages: [],
  browserErrors: [],
  pool: [],
  eventLoop: null,
  postgres: [],
  worker: [],
  published: 0,
  memory: null,
  harnessErrors: [],
};
const problem = (error: unknown) => {
  report.harnessErrors.push(
    error instanceof Error ? error.message : String(error),
  );
  console.error(error);
};
const collect = async <T>(file: string): Promise<T> =>
  JSON.parse(await readFile(join(scratch, file), "utf8")) as T;
let cluster: DisposablePostgres | undefined;
let observer: ReturnType<typeof postgresSampler> | undefined;
let api: ReturnType<typeof startService> | undefined;
let worker: ReturnType<typeof startService> | undefined;
let browserServer: BrowserServer | undefined;
let sampling: Promise<void> | undefined;
let start: number | undefined;
let end: number | undefined;
const stopSampling = new AbortController();

try {
  cluster = embedded ? undefined : await startDisposablePostgres();
  const url = cluster?.url("operator", "postgres");
  api = startService("api", scratch, url);
  const fixture = (await api.ready()) as Ready;
  browserServer = await chromium.launchServer({
    args: [
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
    ],
  });
  const browser = await chromium.connect(browserServer.wsEndpoint());
  const tabs = await openTabs(browser, fixture);
  if (url) {
    observer = postgresSampler(url);
    await observer.connect();
    worker = startService("worker", scratch, url, fixture.worker);
    await worker.ready();
    const sample = observer.sample;
    sampling = (async () => {
      while (!stopSampling.signal.aborted) {
        report.postgres.push(await sample());
        await setTimeout(1_000);
      }
    })().catch(problem);
  }
  const browserPid = browserServer.process().pid!;
  const startMemory = memory(api.pid, worker?.pid, browserPid);
  start = Date.now();
  const deadline = performance.now() + minutes * 60_000;
  api.start();
  worker?.start();
  console.log(
    `Running ${tabs.length} signed-in tabs and word timing for ${minutes} min (${report.database}).`,
  );
  await Promise.all([
    ...tabs.map((tab) => useTab(tab, fixture, report, deadline)),
    ...(probes ? [injectProbes(browser, fixture.origin, report)] : []),
  ]);
  end = Date.now();
  report.memory = {
    start: startMemory,
    end: memory(api.pid, worker?.pid, browserPid),
  };
  const successful = report.pages.filter((page) => !page.probe && !page.error);
  if (
    !successful.some(
      ({ operation }) =>
        operation === "open source" ||
        operation === "search Library" ||
        operation === "log clip",
    )
  )
    problem(new Error("Browser tabs did no real Research work"));
  if (probes) {
    for (const { actor } of tabs) {
      for (const operation of operations) {
        if (
          !successful.some(
            (page) => page.actor === actor && page.operation === operation,
          )
        )
          problem(new Error(`${actor} did not complete ${operation}`));
      }
    }
  }
} catch (error) {
  problem(error);
} finally {
  stopSampling.abort();
  await sampling;
  const cleanups = await Promise.allSettled([
    browserServer?.close(),
    worker?.stop(),
    api?.stop(),
    observer?.close(),
  ]);
  for (const cleanup of cleanups)
    if (cleanup.status === "rejected") problem(cleanup.reason);
  try {
    cluster?.stop();
  } catch (error) {
    problem(error);
  }
  if (api) {
    try {
      Object.assign(
        report,
        await collect<Pick<Report, "requests" | "pool" | "eventLoop">>(
          "api.json",
        ),
      );
      Object.assign(
        report,
        await collect<Pick<Report, "worker" | "published">>("worker.json"),
      );
    } catch (error) {
      problem(error);
    }
  }
  await rm(scratch, { recursive: true, force: true });
  if (
    !report.worker.some(({ tokens }) => tokens === WORD_COUNT) ||
    (probes && report.published === 0)
  )
    problem(new Error("Word timing did no full-sized alignment work"));
  const measured = findings(report.requests, report.pages);
  if (
    probes &&
    (!measured.serverErrors.some(
      (request) => request.reason?.code === "heavy_use_probe",
    ) ||
      !measured.slowRequests.some(
        (request) => request.route === "/__heavy-use/slow",
      ) ||
      !measured.problemPages.some(
        (page) => page.probe === "failure" && page.error,
      ) ||
      !measured.problemPages.some(
        (page) => page.probe === "slow" && page.ms > 5_000,
      ))
  )
    problem(
      new Error(
        "The injected 500 or slow request is missing from the evidence",
      ),
    );
  const markdown = summary(report);
  await Promise.all([
    writeFile(join(output, "summary.md"), markdown),
    writeFile(
      join(output, "report.json"),
      JSON.stringify(
        {
          ...report,
          loadStart: start,
          loadEnd: end,
          platform: {
            node: process.version,
            cores: cpus().length,
            model: cpus()[0]?.model,
            memoryBytes: totalmem(),
          },
          routes: requestTable(report.requests),
          ...measured,
        },
        null,
        2,
      ),
    ),
  ]);
  console.log(markdown);
  if (report.harnessErrors.length > 0) process.exitCode = 1;
}
