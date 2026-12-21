# Sources list structure differences (#500)

**The ten sources are in the same order.** Most differences disappear when
we compare the same element in each row. The first missing “Why added” note
shifts subsequent comparisons by four elements. Later notes, moments
and thumbnail replacements change that offset again.

Measured on Linux against main `81326103f535e8bd91b1a2b24d7813e5dce97781`
with the built app, bundled Inter and system Chromium 156.0.8078.79. All
three design renders agreed at each size. The locked Book control
(`research.sources.list`) matched exactly at both sizes, with zero pixel
and structure differences.

| Default list, per mode | Design bounds | App bounds | Structure differences | Disappear after matching elements |
| ---------------------- | ------------- | ---------- | --------------------: | --------------------------------: |
| 1280×800               | 1280×715      | 1264×964   |                 4,220 |                             3,249 |
| 1024×768               | 1024×685      | 1008×964   |                 4,229 |                             3,213 |

The pending `research.sources.list.desktop` and `research.sources.list.web`
captures had identical structure arrays for each side at each size. The
counts below apply to **each** mode. The Web reference uses limited mode
but the app uses the same signed-in fixture for both. This comparison does
not establish Web permissions. Unequal bounds prevent a like-for-like
pixel count. The structure comparison still includes offscreen rows.

## Where the counts come from

The gate compares elements in document order. At zero-based index 47,
it compares the FAQ date with the next row's container. The date is still
present at app index 43. Such comparisons can report changes to tags,
fonts and colors even where the corresponding elements agree.

In the tables, `L` means `[role="list"][aria-label="Sources"]`, and `R3`
means `L > [role="listitem"]:nth-child(3)`, counting from one. Selectors
refer to the design. Each row below counts only properties that agree
once paired by path. The offset is the design index minus the app index
of the matching element.

| Cause of the current offset                                 | Example selector              |  1280×800 |  1024×768 |
| ----------------------------------------------------------- | ----------------------------- | --------: | --------: |
| FAQ note omitted, offset 4                                  | `R1 > span:nth-child(4)`      |       509 |       486 |
| Hearing poster replaced by four fallback elements, offset 1 | `R3 > div:first-child > span` |       148 |       141 |
| Hearing note and moment omitted, offset 8                   | `R3 > span:nth-child(3)`      |       717 |       712 |
| Shade article note omitted, offset 12                       | `R5 > span:nth-child(3)`      |       130 |       130 |
| Thermal map replaced by four fallback elements, offset 9    | `R6 > div:first-child > span` |     1,745 |     1,744 |
| **Subtotal from comparing different elements**              |                               | **3,249** | **3,213** |

These remaining differences count the original reported properties that
also differ on the matching element, plus missing elements and the single
element-count check. A property can have several influences. For example,
the hearing title gains space when its duration disappears even though the
page loses 16 px. That change is counted under the missing duration.
A cell that moves with its row counts as row movement. This includes
both elements of the Book status cell, which is empty on both sides.
Eight missing badges contribute differences directly. The ninth badge
falls beyond the 267 elements compared by index.

| Cause                                                             | Example selector                                   |  1280×800 |  1024×768 |
| ----------------------------------------------------------------- | -------------------------------------------------- | --------: | --------: |
| Element count, 283 design vs 267 app                              | `div:has(> L)`                                     |         1 |         1 |
| Document scrolling changes root and list heights                  | `L`                                                |         2 |         2 |
| 8 px side gutters narrow the frame, toolbar and header            | `div:has(> L) > div:first-child`                   |        11 |        11 |
| Same 16 px change to row widths, column and Hide button positions | `R1 button[aria-label^="Hide"]`                    |       116 |       116 |
| Final title wraps differently inside the narrower button          | `R10 button:first-child > span`                    |         0 |         1 |
| Missing “Why added” elements                                      | `R1 > div:nth-child(2) > span:nth-child(3)`        |       187 |       188 |
| Missing moment elements                                           | `R3 > div:nth-child(2) > span:nth-child(4)`        |        58 |        58 |
| Shorter title stacks and rows without notes or moments            | `R3 > div:nth-child(2)`                            |         7 |         8 |
| Later rows and their descendants move up                          | `R4`                                               |       153 |       194 |
| Missing status badges, including text, styling and size           | `R1 > span:nth-child(3)`                           |       345 |       345 |
| Hearing poster replaced by an icon                                | `R3 img`                                           |        19 |        19 |
| Thermal map replaced by an icon, including border and fill        | `R6 img`                                           |        41 |        41 |
| Missing hearing duration (2:41:07) and resulting title space      | `R3 button:first-child + span`                     |        10 |        11 |
| Ortiz audio duration (42:10 vs 30:00)                             | `R8 button:first-child + span > span`              |         1 |         1 |
| Missing subscriber-only label and resulting text width            | `R2 > div:nth-child(2) > span:nth-child(2) > span` |         2 |         2 |
| Missing image dimensions and resulting text width                 | `R6 > div:nth-child(2) > span:nth-child(2) > span` |         2 |         2 |
| Missing Spanish captions label and resulting text width           | `R9 > div:nth-child(2) > span:nth-child(2) > span` |         2 |         2 |
| “Nothing in Library yet” vs “None yet” and resulting text widths  | `R1 > span:last-child > span`                      |         4 |         4 |
| Different Library totals and resulting text widths                | `R3 > span:last-child > span`                      |        10 |        10 |
| Unexplained                                                       |                                                    |         0 |         0 |
| **Subtotal**                                                      |                                                    |   **971** | **1,016** |
| **Total including offset differences**                            |                                                    | **4,220** | **4,229** |

## Follow-ups before locking the default list

[Issue #504](https://github.com/mbelinkie/vera-research-video-clips/issues/504)
tracks the remaining default-view work. The Producer has kept these
differences open for correction.

- **Page gutters and scroll ownership.** The r14 review frame scrolls
  within a 633.06 or 603.06 px list. The app list expands to 881.88 px
  at both sizes. Resolve the frame width and height with the surrounding
  page layout. A local row change would also affect the matching Book view.
- **Notes, moments and thumbnails.** In
  `apps/web/src/lifted/sources-row-values.ts`, both flags are false and
  the thumbnail helper receives no pictures. Four notes and two moment
  groups remove 22 elements. Two icon fallbacks add six net elements.
  The final note and moments start beyond the 267 compared elements, so
  they affect the count and row height without getting separate entries.
- **Status and metadata.** `apps/web/src/source-row-data.ts` always returns
  an empty status and omits details such as the thermal map dimensions,
  even though the seed includes them. Review the catalog mapping and
  Library totals separately from the fixture durations in
  `tests/fidelity/sample-data.ts`. The Ortiz seed respects the 30-minute
  audio limit.

No isolated row CSS defect or independent font mismatch remained after
matching the rows. No exception was applied.

## Reproduction

After building the web app, run the gate with Inter installed.

```sh
npm run fidelity:gate -- --region research.sources.list,research.sources.list.desktop,research.sources.list.web
```

The normal report retains only 40 examples. For the breakdown, save the
arrays returned by `collectStructure` for each side and call
`compareStructure(design, app, { limit: Infinity })`. Verify that the full
difference array length equals the gate's `differenceCount`. Check the ten
title strings in order, then look up each design path in the app array.
For every original index and property, count a missing path by its subtree,
a matching value by its index offset, and a remaining mismatch by the field
or layout change above. Count the element-count difference once. This
preserves the gate total without adding differences revealed only by
matching paths.

### Attribute an existing saved report (no capture)

The hosted **Design fidelity** job (`design-fidelity` in
`.github/workflows/test.yml`) uploads `out/fidelity` as the GitHub Actions
artifact named `design-fidelity`. Download and extract the artifact from the
run being investigated, recording its run ID and commit. Upload is attempted
even on failure, but a run that failed before writing the report may not have
one; artifacts are retained for 30 days.

The required input is the extracted top-level `report.json` (or the directory
containing it), not `summary.md`, per-region `metrics.json`, screenshots or
contact sheets. Run the read-only CLI with a synthetic example path:

```sh
node scripts/report-sources-structure-attribution.mjs /tmp/example/design-fidelity/report.json
```

The output is JSON on stdout, ordered by desktop/Web region and viewport. Each measured
pair has the original `reportedTotal`, `retained` report examples, `analyzed`
entries, `unretained` count, `coverage`, named `counts`, and up to 40
`unknownExamples`. Missing and unmeasured pairs have explicit reasons.
The Book control is not included. `pairCoverage` describes whether all four
default region/viewport pairs are measured, separately from each pair's
difference coverage. A valid failed fidelity report is diagnostic input;
CLI exit zero does not mean the fidelity gate passed. Malformed input or no
measured default pair exits nonzero.

Ordinary reports can classify the element-count check and, with no applied
exceptions, two numeric geometry patterns at index 0, path `div`: app height
greater than design height, or design width exactly 16 px greater than app
width. These are observations, not proof of the historical layout mechanisms.
Every other retained difference is
unexplained; omitted differences are also included in `counts.unexplained`,
not estimated from the sample. The sum of counts equals the reported total.
`unexplainedRetained` counts analyzed-but-unclassified entries, separate from
`unretained`. Complete coverage means all original entries were analyzed,
not that every cause was identified.

For example, a synthetic report with five differences and three retained
examples (one element count, one root height and one unknown) has
`retained = analyzed = 3`, `unexplainedRetained = 1`, `unretained = 2`,
`counts.unexplained = 3`, and partial coverage. The two named counts plus
the three unexplained entries sum to five. A missing-root difference is
also unexplained, not an unmeasured pair.

The ordinary artifact does not contain the original collector arrays. If both
full structures from the same comparison were retained independently, supply
them in one optional JSON file using `--structures`:

```sh
node scripts/report-sources-structure-attribution.mjs /tmp/example/design-fidelity/report.json --structures /tmp/example/structures.json
```

The companion is version 1 JSON with a `results` array. Each entry is keyed by
the exact region and viewport and has the original ordered collector arrays as
`design` (left) and `app` (right). There are no separate left/right flags.
For example, a minimal synthetic single-root pair is:

```json
{
  "schemaVersion": 1,
  "results": [
    {
      "region": "research.sources.list.desktop",
      "viewport": "1280x800",
      "design": [
        {
          "path": "div",
          "tag": "div",
          "role": "",
          "text": "",
          "aria": {},
          "box": { "x": 0, "y": 0, "width": 1280, "height": 715 },
          "style": {}
        }
      ],
      "app": [
        {
          "path": "div",
          "tag": "div",
          "role": "",
          "text": "",
          "aria": {},
          "box": { "x": 0, "y": 0, "width": 1264, "height": 964 },
          "style": {}
        }
      ]
    }
  ]
}
```

Use actual full arrays, not elements reconstructed from screenshots or
retained differences, for real evidence. The CLI
validates unique preorder paths and collector value shapes, recomputes
`compareStructure` with an unlimited difference list, and requires identical
element counts, difference count and serialized retained prefix. Unsupported
exceptions, missing roots, wrong or duplicate pairs and mismatched companions
are errors. A companion can cover a subset of measured pairs; the others retain
ordinary report-only coverage. No artifacts are modified.

For full arrays, row identity requires one Sources list per side and the same
unique ordered title-button strings. Known title, duration, subtitle, status,
date, Library and thumbnail slots are corroborated within each corresponding
row. The five historical offset groups require the named row and observed
missing note/moment or specific image-to-icon subtree, the expected cumulative
net offset, and matching remaining prefix paths. Actual field rules require
the corresponding observed text or geometry pattern; hearing duration takes
precedence over general row width, and an empty status cell is not a missing
badge. Ambiguous shapes, unrecognized property changes and unsupported offsets
remain unexplained. Only original comparator entries are counted.

The historical tables above were computed from full structures during the
one-off #517 investigation. The normal CI writer does not persist those arrays
or the full difference list. The CLI neither generates new browser captures
nor hard-codes the historical totals. Without the original complete arrays,
the historical named counts cannot be independently reproduced from ordinary
saved reports alone; even with arrays, conservative rules may leave unknowns
rather than forcing the historical grouping.
