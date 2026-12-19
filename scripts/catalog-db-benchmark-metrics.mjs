import { createHash } from "node:crypto";

// Refuse every non-loopback destination, any URL options that could override
// the host, and anything other than the explicitly named disposable database.
export function disposableUrl(value) {
  const url = new URL(value);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    !/^\/vera697_test_[a-z0-9_]+$/.test(url.pathname) ||
    url.search ||
    url.hash
  )
    throw new Error("Expected a disposable loopback vera697_test_ database");
  return url.href;
}

export function sampleResult(value, elapsedMs, queryCount) {
  const json = JSON.stringify(value);
  return {
    elapsedMs,
    queryCount,
    rows: Array.isArray(value) ? value.length : 1,
    responseBytes: Buffer.byteLength(json),
    sha256: createHash("sha256").update(json).digest("hex"),
  };
}

// Nearest rank: p95 of a small population must not conceal its slowest tail.
export function summarize(samples) {
  if (samples.length === 0) throw new Error("No benchmark samples");
  const durations = samples.map((s) => s.elapsedMs).sort((a, b) => a - b);
  const percentile = (p) => durations[Math.ceil(p * durations.length) - 1];
  const { rows, responseBytes, queryCount, sha256 } = samples[0];
  if (
    samples.some(
      (s) =>
        s.rows !== rows ||
        s.responseBytes !== responseBytes ||
        s.queryCount !== queryCount ||
        s.sha256 !== sha256,
    )
  )
    throw new Error(
      "Read results or query counts changed between steady samples",
    );
  return {
    samples: samples.length,
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
    rows,
    responseBytes,
    queryCount,
    sha256,
  };
}
