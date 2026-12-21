# Catalog PostgreSQL benchmark (Research #697)

This opt-in benchmark measures the real authorized `SharedProjectCatalog.library`
paths, not the browser's stub routes or a local hosting/HTTP estimate. The
benchmark-only commit is the baseline (production query and index code is
unchanged from its parent). Run it on a **clean pinned Linux-local checkout**
with the repository's locked dependencies, inside the shared validation slot.

Provision a brand-new named database with the disposable Zodex PostgreSQL
helper, then run the benchmark as the normal test user. Use a different database
name for every run: the script refuses any existing public table, and does not
drop or reset data.

```bash
# Within the shared validation slot; do not nest the lock.
url="$(vera-pg "vera697_test_$(date +%s)")"
VERA697_TEST_PG_URL="$url" npm run --silent test:perf:catalog-postgres \
  > /tmp/vera697-report.json 2> /tmp/vera697-progress.log
```

The managed focused-check runner can instead pass the pre-provisioned fresh
URL as `npm run --silent test:perf:catalog-postgres -- --database-url "$url"`.
Provision with `vera-pg` before admission if the test user cannot start the
cluster; do not reuse a database from a failed or completed benchmark.

Save the report, progress log, checkout SHA, exact command and exit status in
the ticket folder outside the checkout. Use the same samples per reader
(default 20, opt-in `VERA697_SAMPLES=20…100`), PostgreSQL settings, hardware,
fixture and test user for before/after runs. A report is valid only if the
process exits successfully and includes every case and the concurrent-write
proof. Reports are not timings of HTTP transfer, browser rendering, or a
hosted deployment: response bytes are UTF-8 serialized catalog results.

- The generated fixture includes 2,000 sources, 10,000 logged items including
  500 legacy clips, a large source with 2,005 items, a separate excluded Page
  record, two topics, source/item hides, historical/latest keyword scans,
  timestamp ties, a second project with a reused source UUID, and distinct
  owner, researchers, viewer and outsider identities.
- The 19 measured operations cover counts, list filters, deep pages,
  logged counts, compact snapshots and unchanged refreshes. Each runs with
  one and three concurrent readers using independent connections. The
  authorized collaborator edit races three compact snapshot reads; the
  result must be exactly the pre- or post-write snapshot, and a subsequent
  snapshot must reflect the edit.
- Each steady case records nearest-rank p50/p95, samples, rows, serialized
  bytes, order-sensitive SHA-256 and actual SQL count including authorization.
  EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) captures the exact observed statements
  outside timed samples. The deep-page plan must materialize the selected
  50 rows before all three topic and hide projections, with no outer
  projection loop exceeding the page size. There is no wall-clock test
  threshold.
- Compare identical case names, fixture sizes, response digests, rows and
  visibility/count assertions across the baseline and candidate before
  interpreting timings. Compare execution plans and buffers as well as
  latency. A slower or inconsistent isolated run is not evidence for a
  change. Do not claim a gain without a same-fixture before/after receipt.

No production query, schema, role, cache policy, browser refresh budget,
real data, service or deployment is changed by this harness. If the baseline
does not demonstrate a bounded hot query, retain the evidence without
inventing a production optimization. If it does, check current ownership
before changing shared query or schema files.

## Measured page-first repair

The authorized deep page (offset 8,000, limit 50) previously evaluated
expensive topic and hide projections on discarded rows. The list query now
materializes the filtered, ordered page before those projections and reapplies
the same stable order (including the C-collated source-title sort key). It
does not change membership checks, filters, schema, snapshot/refresh semantics,
or the browser performance budgets. The full filtered snapshot is a separate
measured cost: it returns the complete matching identity set, not a bounded
page, and is not changed by this repair.

On PostgreSQL 16.15, Node 24.19.0, the same generated fixture and 20 samples
per reader, the benchmark-only baseline `5b714c028b85ee59ec62ddbdb972e785f1d61024`
and page-first candidate `f6bd8e55d202b10e1de8c44e58dc8ea85498f78f` had identical
ordered payload digests, row counts, bytes and SQL counts in all 19 cases
under both reader loads. Deep-page three-reader p95 was 193.03 ms vs 18.10 ms;
EXPLAIN SQL execution was 162.925 ms vs 12.508 ms and shared buffer hits were
79,789 vs 771. The candidate's three projection subplans each looped exactly
50 times. These are local measurements, not hosted latency guarantees.
