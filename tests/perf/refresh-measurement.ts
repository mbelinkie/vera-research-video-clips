import {
  SourceKeywordHitsDeltaSchema,
  SourceKeywordHitsReadRequestSchema,
  type SourceKeywordHitsQuery,
} from "@research-video/contracts";
import { PERF_ORIGIN, SAMPLE_COUNT, VIEWPORT } from "./measurement.ts";
import { projectId } from "./fixtures/large-project.ts";
import {
  REFRESH_FIXTURE_SEED,
  REFRESH_FIXTURE_VERSION,
} from "./fixtures/refresh-project.ts";

export const REFRESH_VIEWS = [
  "sources",
  "library",
  "filtered-library",
] as const;
export const REFRESH_STAGES = ["baseline", "idle", "changed"] as const;
export type RefreshView = (typeof REFRESH_VIEWS)[number];
export type RefreshStage = (typeof REFRESH_STAGES)[number];
type RowKind = "full" | "compact" | "delta" | "keyword" | "other";

export type RefreshRequest = {
  url: string;
  startedMs: number;
  settledMs: number;
  status: number;
  jsonBytes: number;
  fullRows: number;
  compactRows: number;
  keywordQuery?: SourceKeywordHitsQuery;
};

export function refreshRequest(input: {
  url: string;
  method: string;
  status: number;
  startedMs: number;
  settledMs: number;
  // Pass the exact JSON text sent by the synthetic route, not an estimate
  // from a row count or a reserialized/truncated response.
  body: string;
  requestBody?: string | null;
  rowKind: RowKind;
}): RefreshRequest {
  const url = new URL(input.url);
  const keyword =
    input.rowKind === "keyword" &&
    url.pathname ===
      `/cloud-api/api/projects/${projectId}/sources/keyword-hits` &&
    !url.search &&
    input.method === "POST";
  if (
    url.origin !== PERF_ORIGIN ||
    url.username ||
    url.password ||
    !url.pathname.startsWith(`/cloud-api/api/projects/${projectId}/`) ||
    (input.rowKind === "keyword" ? !keyword : input.method !== "GET") ||
    input.status !== 200
  )
    throw new Error("Unexpected refresh response");
  if (
    !Number.isFinite(input.startedMs) ||
    !Number.isFinite(input.settledMs) ||
    input.startedMs < 0 ||
    input.settledMs < input.startedMs
  )
    throw new Error("Invalid refresh request timing");
  const payload: unknown = JSON.parse(input.body);
  if (keyword) {
    const { known, ...query } = SourceKeywordHitsReadRequestSchema.parse(
      JSON.parse(input.requestBody ?? ""),
    );
    const page = SourceKeywordHitsDeltaSchema.parse(payload);
    if (
      !known ||
      page.projectId !== projectId ||
      JSON.stringify(page.query) !== JSON.stringify(query) ||
      new Set(page.rows.map((r) => r.id)).size !== page.rows.length ||
      page.rows.length !==
        Math.max(
          0,
          Math.min(query.limit, page.matchedSourceCount - query.offset),
        ) ||
      page.rows.some(({ id, revision, row }) =>
        row
          ? row.source.id !== id || row.source.projectId !== projectId
          : !known.includes(revision),
      )
    )
      throw new Error("Invalid keyword refresh page");
    return {
      url: url.pathname,
      startedMs: input.startedMs,
      settledMs: input.settledMs,
      status: input.status,
      jsonBytes: Buffer.byteLength(input.body, "utf8"),
      fullRows: page.rows.filter((entry) => entry.row !== undefined).length,
      compactRows: page.rows.length,
      keywordQuery: query,
    };
  }

  // List responses are arrays; a full detail GET returns a single row.
  const singleton =
    input.rowKind === "full" &&
    payload !== null &&
    typeof payload === "object" &&
    "id" in payload &&
    typeof payload.id === "string" &&
    "projectId" in payload &&
    payload.projectId === projectId;
  if (input.rowKind !== "other" && !Array.isArray(payload) && !singleton)
    throw new Error("Expected rows or a scoped full detail row");
  const rows = Array.isArray(payload) ? payload.length : singleton ? 1 : 0;
  const changed =
    input.rowKind === "delta" && Array.isArray(payload)
      ? payload.filter((entry) => entry.row !== undefined).length
      : 0;
  return {
    url: url.pathname + url.search,
    startedMs: input.startedMs,
    settledMs: input.settledMs,
    status: input.status,
    jsonBytes: Buffer.byteLength(input.body, "utf8"),
    fullRows: input.rowKind === "full" ? rows : changed,
    compactRows:
      input.rowKind === "compact" || input.rowKind === "delta" ? rows : 0,
  };
}

/**
 * Each independently scheduled reader may start another full walk before
 * another reader's refresh finishes. Validate every observed walk, including
 * its terminal page. A second complete walk must not permanently poison the
 * predicate; its requests still count in the sample. Do not accept a partial,
 * mixed-generation or out-of-order walk.
 */
export function completeRefreshPage(
  rows: readonly RefreshRequest[],
  resource: "/sources" | "/items",
  query: string | null,
  count: number,
) {
  const scope = `/cloud-api/api/projects/${projectId}`;
  const pages = rows.filter((row) => {
    const url = new URL(row.url, PERF_ORIGIN);
    return (
      url.pathname === scope + resource &&
      url.searchParams.get("limit") === "100" &&
      url.searchParams.get("q") === query &&
      (query !== null || url.searchParams.size === 2)
    );
  });
  const length = Math.floor(count / 100) + 1;
  if (pages.length === 0 || pages.length % length !== 0) return undefined;
  for (let index = 0; index < pages.length; index++) {
    const page = pages[index]!;
    const offset = (index % length) * 100;
    if (
      new URL(page.url, PERF_ORIGIN).searchParams.get("offset") !==
        String(offset) ||
      page.fullRows !== Math.min(100, count - offset)
    )
      return undefined;
  }
  return pages.at(-1)?.url;
}

/** The atomic compact snapshot replaces a full multi-page walk. Every
 * observed response for this exact query must carry the complete row count. */
export function completeCompactSnapshot(
  rows: readonly RefreshRequest[],
  resource: "/sources" | "/items",
  query: string | null,
  count: number,
) {
  const scope = `/cloud-api/api/projects/${projectId}`;
  const snapshots = rows.filter((row) => {
    const url = new URL(row.url, PERF_ORIGIN);
    // The Library asks for saved Pages with its items (#808).
    const includesPages = url.searchParams.get("includePages") === "true";
    if (includesPages !== (resource === "/items")) return false;
    url.searchParams.delete("includePages");
    return (
      url.pathname === scope + resource + "/snapshot" &&
      url.searchParams.get("q") === query &&
      (query === null
        ? url.search === ""
        : url.searchParams.size === 2 &&
          url.searchParams.get("hidden") === "exclude")
    );
  });
  return snapshots.length &&
    snapshots.every((row) => row.compactRows === count && row.fullRows === 0)
    ? snapshots.at(-1)?.url
    : undefined;
}

function totals(requests: readonly RefreshRequest[]) {
  return requests.reduce(
    (sum, request) => ({
      requests: sum.requests + 1,
      jsonBytes: sum.jsonBytes + request.jsonBytes,
      fullRows: sum.fullRows + request.fullRows,
      compactRows: sum.compactRows + request.compactRows,
    }),
    { requests: 0, jsonBytes: 0, fullRows: 0, compactRows: 0 },
  );
}

export function refreshSample(input: {
  view: RefreshView;
  stage: RefreshStage;
  requests: readonly RefreshRequest[];
  // Caller must await the authoritative snapshot response(s), then verify
  // the expected DOM state and two-frame stabilization before recording this.
  paintedMs: number;
  completedSnapshotPath: string;
  blocked: readonly string[];
  pageErrors: readonly string[];
}) {
  const {
    view,
    stage,
    requests,
    paintedMs,
    completedSnapshotPath,
    blocked,
    pageErrors,
  } = input;
  if (blocked.length || pageErrors.length)
    throw new Error(
      "Refresh fixture encountered blocked traffic or page errors",
    );
  if (!REFRESH_VIEWS.includes(view) || !REFRESH_STAGES.includes(stage))
    throw new Error("Unknown refresh scenario");
  const resource = view === "sources" ? "sources" : "items";
  const expectedPath = `/cloud-api/api/projects/${projectId}/${resource}`;
  const snapshotPath = completedSnapshotPath.split("?")[0];
  if (
    (snapshotPath !== expectedPath &&
      snapshotPath !== expectedPath + "/snapshot") ||
    !requests.length ||
    !requests.some((r) => r.url === completedSnapshotPath)
  )
    throw new Error("Missing completed snapshot response for active view");
  const start = Math.min(...requests.map((r) => r.startedMs));
  const settled = Math.max(...requests.map((r) => r.settledMs));
  if (!Number.isFinite(paintedMs) || paintedMs < settled || paintedMs <= start)
    throw new Error("Paint must follow completed refresh responses");
  const endpoints = new Map<string, RefreshRequest[]>();
  for (const request of requests) {
    const endpoint = request.url.split("?")[0]!;
    const records = endpoints.get(endpoint) ?? [];
    records.push(request);
    endpoints.set(endpoint, records);
  }
  return {
    view,
    stage,
    activeMs: paintedMs - start,
    ...totals(requests),
    byEndpoint: Object.fromEntries(
      [...endpoints].map(([endpoint, rows]) => [endpoint, totals(rows)]),
    ),
    requestsDetail: [...requests],
    completedSnapshotPath,
    paintedMs,
  };
}

export type RefreshSample = ReturnType<typeof refreshSample>;

export function refreshReceipt(
  samples: readonly RefreshSample[],
  browserVersion: string,
) {
  if (!browserVersion.trim()) throw new Error("Missing browser version");
  const expected = REFRESH_VIEWS.flatMap((view) =>
    REFRESH_STAGES.map((stage) => ({ view, stage })),
  );
  if (samples.length !== expected.length * SAMPLE_COUNT)
    throw new Error("Incomplete refresh sample set");
  const metrics = [
    "activeMs",
    "requests",
    "jsonBytes",
    "fullRows",
    "compactRows",
  ] as const;
  const scenarios = expected.map(({ view, stage }) => {
    const rows = samples.filter(
      (sample) => sample.view === view && sample.stage === stage,
    );
    if (rows.length !== SAMPLE_COUNT)
      throw new Error("Missing or extra scenario samples");
    return {
      view,
      stage,
      samples: rows,
      summary: Object.fromEntries(
        metrics.map((metric) => {
          const sorted = rows.map((row) => row[metric]).sort((a, b) => a - b);
          if (
            sorted.some((value) => !Number.isFinite(value) || value < 0) ||
            ((metric === "activeMs" ||
              metric === "requests" ||
              metric === "jsonBytes") &&
              sorted[0] === 0)
          )
            throw new Error("Invalid refresh metric");
          return [
            metric,
            {
              median: sorted[Math.floor(SAMPLE_COUNT / 2)]!,
              max: sorted.at(-1)!,
            },
          ];
        }),
      ),
    };
  });
  return {
    schemaVersion: 1,
    fixtureSeed: REFRESH_FIXTURE_SEED,
    fixtureVersion: REFRESH_FIXTURE_VERSION,
    environment: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      browserVersion,
      viewport: VIEWPORT,
      locale: "en-US",
      timezone: "UTC",
    },
    scenarios,
  };
}

/** #481 has no refresh metric. Use its committed Sources-filter limit for
 * an already-open list interaction, not a newly blessed timing baseline. */
export function refreshComparison(
  receipt: ReturnType<typeof refreshReceipt>,
  reference: {
    metrics: { sourcesFilterMs: number; sourcesColdMs: number };
    tolerance: number;
  },
) {
  const filterLimitMs =
    reference.metrics.sourcesFilterMs * (1 + reference.tolerance);
  const coldLimitMs =
    reference.metrics.sourcesColdMs * (1 + reference.tolerance);
  if (
    !Number.isFinite(filterLimitMs) ||
    filterLimitMs <= 0 ||
    !Number.isFinite(coldLimitMs) ||
    coldLimitMs <= 0
  )
    throw new Error("Invalid #481 comparison limit");
  const scenarios = receipt.scenarios.map(({ view, stage, summary }) => {
    const timing = summary.activeMs;
    if (!timing || !Number.isFinite(timing.median) || timing.median <= 0)
      throw new Error("Missing refresh timing");
    return {
      view,
      stage,
      ...summary,
      withinBudget: timing.median <= filterLimitMs,
    };
  });
  return {
    filterLimitMs,
    coldLimitMs,
    scenarios,
    withinBudget: scenarios.every((scenario) => scenario.withinBudget),
  };
}
