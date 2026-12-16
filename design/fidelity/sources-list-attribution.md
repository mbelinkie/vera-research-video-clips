# Sources list structure attribution (#500)

## Evidence plan

The phase 1 baseline is main
`10c92be2ef27558db8a03af7c68b575e9e7894f5`. Fresh browser measurements
are deferred to the final pipeline phase. The historical ~4,200 differences
from PR #496 are not current measurements and cannot establish causes.

Measure these exact regions at both 1280×800 and 1024×768:

- `research.sources.list`: locked, Book-filtered control.
- `research.sources.list.desktop`: pending, default list in r14 Desktop.
- `research.sources.list.web`: pending, default list in r14 Web.

The corresponding r14 state overviews are useful context, not substitutes
for list-region totals. All three list regions currently have no exceptions.
The selector on both sides is
`div:has(> [role="list"][aria-label="Sources"])`; the pending design regions
select it inside the corresponding review frame.

## Counting discipline

The existing comparator counts property differences, not pixels or mismatched
elements. It compares elements in preorder by array index, using coordinates
relative to the selected region. A different element count contributes one
difference; insertion, reordering, and missing descendants may then shift
many comparisons to unrelated nodes. The normal report retains only the
first 40 details even when its total is much larger. Do not extrapolate
from that prefix.

For the diagnostic run, obtain the complete ordered difference list using
the existing comparator's `limit: Infinity` option and save both captured
structure arrays. Keep the normal comparator, reference, lock and exception
files unchanged. Require the full list length to equal the reported total,
and compare the count with the normal gate result at the same SHA and size.

Assign each difference index/property pair to exactly one cause. Use the
actual design and app paths and values, and align source rows by title or
stable identity before assigning a difference to row-order or subtree drift.
Distinguish root width/height from propagated row geometry. Inspect matched
elements for font metrics, media, metadata, role and actual CSS differences.
Keep unexplained entries explicit; never assign them to data or geometry
merely to balance a table.

## Candidate causes to verify, not measured findings

| Candidate | Where to investigate |
| --- | --- |
| Frame gutters and scrolling | Region root and `.research-sources-view` in `apps/web/src/styles.css` |
| Seed order or different row shape | `tests/fidelity/sample-data.ts`, `sourceRows.map` in `apps/web/src/research-catalog.tsx` |
| Thumbnail or publication metadata | Paired source-row descendants, after identity alignment |
| Audio duration | Ortiz interview fixture: 30-minute product limit vs design's 42:10 |
| Web limited mode | r14 Web review harness versus the same signed-in app opener |
| Actual app layout defect | Matched row/component and computed styles; fix only if clearly local |

Phase 2 must replace this evidence plan with measured per-cause tables,
example selectors, exact sums at each viewport and named remaining layout
defects. No speculative layout fix is made before measurement.
