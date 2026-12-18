import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { z } from "zod";
import { FIXTURE_SEED, FIXTURE_VERSION } from "./fixtures/large-project.ts";
import { SAMPLE_COUNT, TIMING_KEYS, VIEWPORT } from "./measurement.ts";

import { startupJsFiles } from "./startup-closure.ts";

export const DEFAULT_TOLERANCE = 0.25;
export const BUNDLE_KEYS = [
  "jsGzipBytes",
  "cssGzipBytes",
  "startupJsGzipBytes",
] as const;
export const METRIC_KEYS = [...BUNDLE_KEYS, ...TIMING_KEYS] as const;
const positive = z.number().finite().positive();
const bytes = positive.int();
const samples = z.array(positive).length(SAMPLE_COUNT);
const identity = {
  schemaVersion: z.literal(1),
  fixtureSeed: z.literal(FIXTURE_SEED),
  fixtureVersion: z.literal(FIXTURE_VERSION),
};
const environment = z.strictObject({
  platform: z.literal("linux"),
  arch: z.string().trim().min(1),
  nodeVersion: z.string().regex(/^v\d+\.\d+\.\d+(?:[-+].+)?$/),
  browserVersion: z.string().trim().min(1),
  viewport: z.strictObject({
    width: z.literal(VIEWPORT.width),
    height: z.literal(VIEWPORT.height),
  }),
  locale: z.literal("en-US"),
  timezone: z.literal("UTC"),
});
const bundleSchema = z
  .strictObject({
    jsGzipBytes: bytes,
    cssGzipBytes: bytes,
    startupJsGzipBytes: bytes,
  })
  .refine((value) => value.startupJsGzipBytes <= value.jsGzipBytes, {
    message: "Startup JS exceeds overall JS",
  });
const metricsSchema = z
  .strictObject({
    ...bundleSchema.shape,
    sourcesColdMs: positive,
    sourcesFilterMs: positive,
    transcriptOpenMs: positive,
    transcriptEndScrollMs: positive,
    transcriptNextMatchMs: positive,
  })
  .refine((value) => value.startupJsGzipBytes <= value.jsGzipBytes, {
    message: "Startup JS exceeds overall JS",
  });
export const receiptSchema = z.strictObject({
  ...identity,
  environment,
  samples: z.strictObject({
    sourcesColdMs: samples,
    sourcesFilterMs: samples,
    transcriptOpenMs: samples,
    transcriptEndScrollMs: samples,
    transcriptNextMatchMs: samples,
  }),
});
export const baselineSchema = z.strictObject({
  ...identity,
  environment,
  runner: z.string().trim().min(1),
  tolerance: z.number().finite().nonnegative(),
  metrics: metricsSchema,
});
export type Receipt = z.infer<typeof receiptSchema>;
export type Baseline = z.infer<typeof baselineSchema>;
export type Metrics = z.infer<typeof metricsSchema>;
export type Bundle = z.infer<typeof bundleSchema>;

export function measureBundle(directory: string): Bundle {
  const result = { jsGzipBytes: 0, cssGzipBytes: 0, startupJsGzipBytes: 0 };
  const jsFiles = new Map<string, number>();
  function visit(path: string) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) visit(child);
      else if (entry.isSymbolicLink())
        throw new Error(`Unexpected symlink in production output: ${child}`);
      else if (entry.isFile()) {
        const key = entry.name.endsWith(".js")
          ? "jsGzipBytes"
          : entry.name.endsWith(".css")
            ? "cssGzipBytes"
            : undefined;
        if (key) {
          const size = gzipSync(readFileSync(child), { level: 9 }).length;
          result[key] += size;
          if (key === "jsGzipBytes")
            jsFiles.set(relative(directory, child).split(sep).join("/"), size);
        }
      }
    }
  }
  visit(directory);
  const manifest: unknown = JSON.parse(
    readFileSync(join(directory, ".vite/manifest.json"), "utf8"),
  );
  for (const file of startupJsFiles(manifest, new Set(jsFiles.keys()))) {
    result.startupJsGzipBytes += jsFiles.get(file)!;
  }
  return bundleSchema.parse(result);
}

export function median(values: readonly number[]): number {
  const sorted = [...samples.parse(values)].sort((a, b) => a - b);
  return sorted[Math.floor(SAMPLE_COUNT / 2)]!;
}

export function measuredMetrics(raw: unknown, bundle: unknown): Metrics {
  const receipt = receiptSchema.parse(raw);
  return metricsSchema.parse({
    ...bundleSchema.parse(bundle),
    ...Object.fromEntries(
      TIMING_KEYS.map((key) => [key, median(receipt.samples[key])]),
    ),
  });
}

export function compareBudget(rawBaseline: unknown, rawMetrics: unknown) {
  const baseline = baselineSchema.parse(rawBaseline);
  const metrics = metricsSchema.parse(rawMetrics);
  return METRIC_KEYS.map((key) => {
    const reference = baseline.metrics[key];
    const limit = reference * (1 + baseline.tolerance);
    if (!Number.isFinite(limit))
      throw new Error(`Invalid budget limit for ${key}`);
    const current = metrics[key];
    return { key, reference, current, limit, pass: current <= limit };
  });
}

export function comparisonTable(
  rows: ReturnType<typeof compareBudget>,
): string {
  return [
    "| Metric | Unit | Baseline | Now | Limit | Result |",
    "| --- | --- | ---: | ---: | ---: | --- |",
    ...rows.map(
      ({ key, reference, current, limit, pass }) =>
        `| ${key} | ${key.endsWith("Bytes") ? "gzip bytes" : "ms"} | ${reference.toFixed(2)} | ${current.toFixed(2)} | ${limit.toFixed(2)} | ${pass ? "PASS" : "FAIL"} |`,
    ),
  ].join("\n");
}
