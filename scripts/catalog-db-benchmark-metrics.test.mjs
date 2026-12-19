import assert from "node:assert/strict";
import test from "node:test";
import {
  benchmarkUrl,
  disposableUrl,
  sampleResult,
  summarize,
} from "./catalog-db-benchmark-metrics.mjs";

test("only explicit disposable loopback database URLs are allowed", () => {
  assert.equal(
    disposableUrl("postgres://root@127.0.0.1:5432/vera697_test_run"),
    "postgres://root@127.0.0.1:5432/vera697_test_run",
  );
  for (const url of [
    "postgres://root@example.com/vera697_test_run",
    "postgres://root@127.0.0.1/pilot",
    "postgres://root@127.0.0.1/vera697_test_run?host=example.com",
    "https://127.0.0.1/vera697_test_run",
  ])
    assert.throws(() => disposableUrl(url), /disposable/);
});

test("queued and manual database inputs share the same safety guard", () => {
  const url = "postgres://root@127.0.0.1:5432/vera697_test_queue";
  assert.equal(benchmarkUrl(["--database-url", url]), url);
  assert.equal(benchmarkUrl([], url), url);
  assert.throws(() => benchmarkUrl(["--database-url", url], url));
  assert.throws(() => benchmarkUrl([url]));
  assert.throws(() =>
    benchmarkUrl(["--database-url", "postgres://root@127.0.0.1/pilot"]),
  );
});

test("metrics preserve order-sensitive payload identity, byte size, query count and tail latency", () => {
  const value = [{ id: "é" }, { id: "b" }];
  const samples = [10, 2, 6, 4].map((ms) => sampleResult(value, ms, 3));
  assert.deepEqual(summarize(samples), {
    samples: 4,
    p50Ms: 4,
    p95Ms: 10,
    rows: 2,
    responseBytes: Buffer.byteLength(JSON.stringify(value)),
    queryCount: 3,
    sha256: samples[0].sha256,
  });
  assert.throws(() => summarize([]), /No benchmark/);
  assert.throws(
    () => summarize([samples[0], sampleResult([...value].reverse(), 4, 3)]),
    /changed/,
  );
  assert.throws(
    () => summarize([samples[0], sampleResult(value, 4, 4)]),
    /changed/,
  );
});
