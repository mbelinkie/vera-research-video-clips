export const SLOW_MS = 5_000;
export const ACTION_TIMEOUT_MS = 45_000;
export const PEOPLE = 2;
export const TABS_PER_PERSON = 3;
export const ALIGN_MS = 15_000;

export function minutesFrom(value = "60") {
  const minutes = Number(value);
  if (!/^\d+$/u.test(value) || minutes < 1 || minutes > 60)
    throw new Error("HEAVY_USE_MINUTES must be an integer from 1 to 60.");
  return minutes;
}

export type PoolSample = { inUse: number; waiting: number; total: number };
export type RequestSample = {
  at: number;
  method: string;
  route: string;
  status: number | null;
  ms: number;
  poolStart?: PoolSample | undefined;
  poolEnd?: PoolSample | undefined;
  reason?: { type?: string; code?: string; stack?: string } | undefined;
  aborted?: boolean;
};
export type PageSample = {
  at: number;
  actor: string;
  operation: string;
  url: string;
  ms: number;
  error?: string;
  probe?: "failure" | "slow";
};
export type WorkerSample = {
  started: number;
  finished: number;
  result: string;
  tokens: number;
};
export type PgSample = {
  at: number;
  queries: Array<{ pid: number; ms: number; query: string }>;
  locks: Array<{
    pid: number;
    ms: number;
    mode: string;
    locktype: string;
    granted: boolean;
    relation: string | null;
    blockers: number[];
  }>;
};

export function distribution(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (p: number) => sorted[Math.ceil(p * sorted.length) - 1] ?? null;
  return { count: sorted.length, p50: at(0.5), p95: at(0.95), worst: at(1) };
}

export function requestTable(requests: RequestSample[]) {
  const groups = new Map<string, RequestSample[]>();
  for (const request of requests) {
    const key = `${request.method} ${request.route}`;
    const group = groups.get(key) ?? [];
    group.push(request);
    groups.set(key, group);
  }
  return [...groups.entries()]
    .map(([route, samples]) => ({
      route,
      status: Object.fromEntries(
        Array.from(new Set(samples.map((sample) => sample.status))).map(
          (status) => [
            status ?? "aborted",
            samples.filter((sample) => sample.status === status).length,
          ],
        ),
      ),
      ...distribution(samples.map(({ ms }) => ms)),
    }))
    .sort((a, b) => b.worst! - a.worst!);
}

export function findings(requests: RequestSample[], pages: PageSample[]) {
  return {
    serverErrors: requests.filter(({ status }) => status === 500),
    slowRequests: requests.filter(({ ms }) => ms > SLOW_MS),
    problemPages: pages.filter(({ ms, error }) => ms > SLOW_MS || error),
  };
}

export type Memory = { api: number; worker: number | null; browser: number };
export type Report = {
  database: "postgres" | "embedded";
  loadMinutes: number;
  requests: RequestSample[];
  pages: PageSample[];
  browserErrors: Array<{
    at: number;
    actor: string;
    url: string;
    error: string;
  }>;
  pool: Array<{ at: number; sample: PoolSample }>;
  eventLoop: { p50: number; p95: number; worst: number } | null;
  postgres: PgSample[];
  worker: WorkerSample[];
  published: number;
  memory: { start: Memory; end: Memory } | null;
  harnessErrors: string[];
};

const peak = (values: number[]) =>
  values.reduce((max, n) => Math.max(max, n), 0);
const ms = (value: number | null) => (value === null ? "—" : value.toFixed(1));
const mib = (value: number | null) =>
  value === null ? "shared" : (value / 1024).toFixed(1);
const cell = (value: string) =>
  value
    .replaceAll("|", "&#124;")
    .replace(/[\r\n]/gu, " ")
    .replaceAll("<", "&lt;");

export function summary(report: Report) {
  const { serverErrors, slowRequests, problemPages } = findings(
    report.requests,
    report.pages,
  );
  const pools = [
    ...report.pool.map(({ sample }) => sample),
    ...report.requests.flatMap(({ poolStart, poolEnd }) =>
      [poolStart, poolEnd].filter((item) => item !== undefined),
    ),
  ];
  const locks = report.postgres.flatMap((sample) => sample.locks);
  const durations = distribution(report.requests.map((request) => request.ms));
  const pages = distribution(report.pages.map((page) => page.ms));
  const loop = report.eventLoop;
  const memory = report.memory;
  const reasons = new Map<string, number>();
  for (const item of serverErrors) {
    const key = `${item.method} ${item.route} — ${item.reason?.code ?? item.reason?.type ?? "unavailable"}`;
    reasons.set(key, (reasons.get(key) ?? 0) + 1);
  }
  const actions = new Map<string, { total: number; errors: number }>();
  for (const page of report.pages) {
    if (page.probe) continue;
    const count = actions.get(page.operation) ?? { total: 0, errors: 0 };
    count.total++;
    if (page.error) count.errors++;
    actions.set(page.operation, count);
  }
  return [
    "# Research heavy-use test",
    "",
    `Database: **${report.database}** · Planned load: ${report.loadMinutes} min · ${PEOPLE} people × ${TABS_PER_PERSON} tabs`,
    "",
    "| Measurement | Result |",
    "| --- | --- |",
    `| Requests · p50 / p95 / worst | ${durations.count} · ${ms(durations.p50)} / ${ms(durations.p95)} / ${ms(durations.worst)} ms |`,
    `| Page actions · p50 / p95 / worst | ${pages.count} · ${ms(pages.p50)} / ${ms(pages.p95)} / ${ms(pages.worst)} ms |`,
    `| 500s / requests over 5 s / slow or failed page actions / browser errors | ${serverErrors.length} / ${slowRequests.length} / ${problemPages.length} / ${report.browserErrors.length} |`,
    `| Word-timing attempts / full transcripts published | ${report.worker.length} / ${report.published} |`,
    `| Peak API pool in use / waiting | ${pools.length ? `${peak(pools.map((p) => p.inUse))} / ${peak(pools.map((p) => p.waiting))}` : "—"} |`,
    `| Longest sampled active query / lock wait / granted-lock transaction age | ${report.postgres.length ? `${ms(peak(report.postgres.flatMap((sample) => sample.queries.map((query) => query.ms))))} / ${ms(peak(locks.filter((lock) => !lock.granted).map((lock) => lock.ms)))} / ${ms(peak(locks.filter((lock) => lock.granted).map((lock) => lock.ms)))} ms` : "—"} |`,
    `| API event-loop delay · p50 / p95 / worst | ${loop ? `${ms(loop.p50)} / ${ms(loop.p95)} / ${ms(loop.worst)} ms` : "—"} |`,
    ...(memory
      ? (["api", "worker", "browser"] as const).map(
          (kind) =>
            `| ${kind} RSS · start → end | ${mib(memory.start[kind])} → ${mib(memory.end[kind])} MiB |`,
        )
      : []),
    "",
    "| Slowest routes | Status counts | p50 ms | p95 ms | Worst ms |",
    "| --- | --- | ---: | ---: | ---: |",
    ...requestTable(report.requests)
      .slice(0, 10)
      .map(
        (row) =>
          `| ${cell(row.route)} | ${Object.entries(row.status)
            .map(([status, count]) => `${status}: ${count}`)
            .join(
              ", ",
            )} | ${ms(row.p50)} | ${ms(row.p95)} | ${ms(row.worst)} |`,
      ),
    "",
    "| Research action | Completed | Errors |",
    "| --- | ---: | ---: |",
    ...[...actions.entries()].map(
      ([name, count]) =>
        `| ${cell(name)} | ${count.total - count.errors} | ${count.errors} |`,
    ),
    "",
    ...Array.from(reasons.entries())
      .slice(0, 10)
      .map(([reason, count]) => `- 500 × ${count}: ${cell(reason)}`),
    ...slowRequests
      .filter(({ route }) => route === "/__heavy-use/slow")
      .map(({ ms: time }) => `- Injected slow request: ${ms(time)} ms`),
    ...report.harnessErrors.map((error) => `- Harness error: ${cell(error)}`),
    "",
    "Full request samples, pool readings, PostgreSQL snapshots, and page details are in the JSON artifact.",
    "",
  ].join("\n");
}
