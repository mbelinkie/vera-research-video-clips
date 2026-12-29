import { SourceKeywordHitsReadRequestSchema } from "@research-video/contracts";
import { FIXTURE_SEED, FIXTURE_VERSION } from "./fixtures/large-project.ts";

export const TIMING_KEYS = [
  "sourcesColdMs",
  "sourcesFilterMs",
  "transcriptOpenMs",
  "transcriptEndScrollMs",
  "transcriptNextMatchMs",
] as const;
export type TimingKey = (typeof TIMING_KEYS)[number];
export type TimingSample = Record<TimingKey, number>;
export const SAMPLE_COUNT = 5;
export const VIEWPORT = { width: 1280, height: 800 } as const;
export const PERF_ORIGIN = "http://127.0.0.1:43118";
export const RECEIPT_ENV = "VERA_PERF_RECEIPT";
export type TimingSamples = Record<TimingKey, number[]>;

export function timingSamples(rows: readonly TimingSample[]): TimingSamples {
  if (rows.length !== SAMPLE_COUNT)
    throw new Error(`Expected exactly ${SAMPLE_COUNT} complete samples`);
  const result = {} as TimingSamples;
  for (const row of rows) {
    if (
      Object.keys(row).length !== TIMING_KEYS.length ||
      TIMING_KEYS.some((key) => !Number.isFinite(row[key]) || row[key] <= 0)
    )
      throw new Error("Invalid or incomplete timing sample");
  }
  for (const key of TIMING_KEYS) result[key] = rows.map((row) => row[key]);
  return result;
}

/** Character offsets for the fixture's space-separated single-word tokens. */
export function wordOffsets(words: readonly string[]): number[] {
  let offset = 0;
  return words.map((word) => {
    const start = offset;
    offset += word.length + 1;
    return start;
  });
}

export function isSourcePageRequest(
  url: string,
  projectId: string,
  query: string,
  body?: string | null,
): boolean {
  const parsed = new URL(url);
  const params = parsed.searchParams;
  if (
    parsed.origin === PERF_ORIGIN &&
    parsed.pathname ===
      `/cloud-api/api/projects/${projectId}/sources/keyword-hits` &&
    !parsed.search &&
    body
  ) {
    try {
      const result = SourceKeywordHitsReadRequestSchema.parse(JSON.parse(body));
      return (
        (result.q ?? "") === query &&
        result.offset === 0 &&
        result.limit === 30 &&
        result.hidden === "exclude" &&
        result.sort === "date" &&
        result.direction === "desc" &&
        result.selectedKeywordIds.length === 0
      );
    } catch {
      return false;
    }
  }
  return (
    parsed.origin === PERF_ORIGIN &&
    parsed.pathname === `/cloud-api/api/projects/${projectId}/sources` &&
    (params.get("q") ?? "") === query &&
    params.get("offset") === "0" &&
    params.get("limit") === "30" &&
    params.get("includeLoggedCounts") === "true" &&
    params.get("sort") === "recent"
  );
}

export function rawReceipt(
  rows: readonly TimingSample[],
  browserVersion: string,
) {
  if (!browserVersion.trim()) throw new Error("Missing browser version");
  return {
    schemaVersion: 1,
    fixtureSeed: FIXTURE_SEED,
    fixtureVersion: FIXTURE_VERSION,
    environment: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      browserVersion,
      viewport: VIEWPORT,
      locale: "en-US",
      timezone: "UTC",
    },
    samples: timingSamples(rows),
  };
}
