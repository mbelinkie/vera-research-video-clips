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
  outside timed samples. There is no wall-clock test threshold.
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
