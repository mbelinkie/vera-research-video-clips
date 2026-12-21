# Sources list structure differences (#630, refs #504)

> **Historical capture only.** The counts and arrays below describe the
> measured candidate `01b81d61c5aa4811535b659c8237b0c3828fa81b`, not the
> current retained branch. That capture's synthetic fidelity host supplied a
> YouTube poster through a fixture-only route. A later review confirmed the
> production reference-picture route authorizes offline-source owners only.
> The 2026-12-21 recovery removes the synthetic route and skips the unsupported
> YouTube request, so the current row intentionally uses its film fallback.
> The performance route model also blocks this endpoint and no longer exempts
> its 404 from browser error accounting.
> Fresh exact-head captures, full-array recount and the locked Book comparison
> are required before these historical totals can be used as current acceptance.

The ten sources remain in the same order. This replaces the historical #500
measurement with a fresh baseline and the #630 candidate. Both were built on
Linux with locked dependencies, Node 24.19.0, bundled Inter and Playwright
Chromium 151.0.7922.34 (revision 1234). The baseline was
`df8e5e6a79ab3ad6c65ac3374c634a16f290f783`, with only the collector-output
instrumentation applied; the measured candidate was
`01b81d61c5aa4811535b659c8237b0c3828fa81b`. Subsequent attribution-only
changes do not alter the app or fixture. Both gates exited 0; all three
reference renders agreed at each size. The locked Book region
(`research.sources.list`) matched exactly at both sizes, with zero pixel and
structure differences and unchanged captured PNGs and full arrays.

| Default list, per mode | Design bounds | App bounds, both commits | Baseline differences | Candidate differences |
| ---------------------- | ------------- | ------------------------ | -------------------: | --------------------: |
| 1280×800               | 1280×715      | 1280×527                 |                 4199 |                  4376 |
| 1024×768               | 1024×685      | 1024×497                 |                 4208 |                  4383 |

The pending desktop and Web captures have equal arrays per side at each size
for each commit. Counts apply to **each mode**, not their sum. The Web design
uses limited mode but the app uses the same signed-in fixture for both; this
is not permissions proof. Unequal capture bounds prevent a like-for-like
pixel count. The structure comparison includes offscreen rows.

## Exact attribution of original comparator entries

The gate compares document order, not matching paths. Restoring the two
images removes the fallback subtrees (three net elements each). App element
count is now 261 rather than 267 (design 283). Omitted notes and moments
therefore shift corresponding indices by 4, 11 and 15 rather than 4, 1, 8, 12
and 9. The raw total rises even though the poster, image, duration and badge
fields improve. The offset rules require observed subtree changes, equal
paired field values and matching remaining prefix paths, tags and roles.
Remaining actual field and geometry differences are counted separately;
this is attribution, not an alternative gate, tolerance or exception.

| Cause ID                     | Base 1280 | Base 1024 | Candidate 1280 | Candidate 1024 |
| ---------------------------- | --------: | --------: | -------------: | -------------: |
| `offset-faq-note`            |       527 |       504 |            818 |            783 |
| `offset-hearing-poster`      |       151 |       145 |              0 |              0 |
| `offset-hearing-note-moment` |       739 |       734 |            927 |            922 |
| `offset-shade-note`          |       136 |       136 |           1985 |           1985 |
| `offset-thermal-map`         |      1803 |      1803 |              0 |              0 |
| `element-count`              |         1 |         1 |              1 |              1 |
| `scroll-heights`             |         2 |         2 |              2 |              2 |
| `missing-why`                |       187 |       188 |            247 |            248 |
| `missing-moments`            |        58 |        58 |             70 |             70 |
| `shorter-stacks-rows`        |         7 |         8 |              7 |              8 |
| `later-row-movement`         |       152 |       192 |            151 |            196 |
| `missing-status-badges`      |       345 |       345 |            135 |            135 |
| `photo-essay-text-pending`   |         0 |         0 |             16 |             16 |
| `hearing-poster`             |        19 |        20 |              0 |              0 |
| `thermal-map-icon`           |        42 |        42 |              0 |              0 |
| `hearing-duration`           |        11 |        11 |              0 |              0 |
| `ortiz-duration`             |         1 |         1 |              1 |              1 |
| `subscriber-only`            |         2 |         2 |              2 |              2 |
| `spanish-captions`           |         2 |         2 |              0 |              0 |
| `empty-library-wording`      |         4 |         4 |              4 |              4 |
| `library-totals`             |        10 |        10 |             10 |             10 |
| `unexplained`                |         0 |         0 |              0 |              0 |
| **Total**                    |  **4199** |  **4208** |       **4376** |       **4383** |

All eight full-array comparisons reproduce the exact reported differenceCount
and serialized prefix, with zero unretained or unexplained entries. Each
comparison counts the original element-count difference once. The increase
in missing-note/moment counts is due to the original index comparator
encountering different elements, not new omitted content.

## Corrections and remaining #504 polish

- In the historical `01b81d61` capture, the hearing duration is 2:41:07 and a
  fixture-only synthetic poster replaces the icon; the thermal image shows
  the exact decoded thumbnail and Ready. The synthetic poster was not
  production-supported. The current recovery removes that fixture route and
  skips the guaranteed-refused YouTube request, so the current hearing row
  uses the film fallback until an authorized picture owner exists. This new
  visual state has not yet been captured or attributed. Spanish captions and
  saved image dimensions remain truthful; production ownership authorization
  was not widened.
- Real extraction and published-transcript evidence controls badges. The
  photo essay has no saved extraction, so Text pending is correct even though
  the design says Text ready. The blocked article says access blocked, not
  subscriber-only. The hearing and Ortiz have no saved positive transcript
  evidence in the capture, and Spanish language alone does not justify a
  translation-pack warning. Reflective roofs has a real published transcript
  and English captions; the latter is absent from the design. Book status
  remains blank. These are not fabricated fixture states.
- Notes, moments, shorter row stacks and shifted later rows remain; the
  scroll-frame height difference is 188 px at both widths. The old 16 px
  gutter delta is already absent on the fresh baseline. Library totals and
  empty wording remain open; Ortiz remains 30:00 (design 42:10) to preserve
  the supported audio limit. No lock or exception was changed. #504 remains
  open.

## Reproduction and retained evidence

Ticket evidence under `.pipeline/630/phase4-baseline` and `phase4-candidate`
contains original PNGs, repeat captures, overlays, diffs, metrics, reports
and per-pair full arrays. `phase4-capture-second.log` records the commands and
terminal exits. The paired `phase4-*-structures.json` companions and
`phase4-*-attribution.json` results retain full count reconciliation. Baseline
collector instrumentation is recorded separately in
`phase4-capture-instrumentation.patch`.

After building the web app and installing bundled Inter, run:

```sh
npm run build:web
npm run fidelity:gate -- --region research.sources.list,research.sources.list.desktop,research.sources.list.web --retain-structures
```

Each measured pair writes `structures.json` beside its metrics with the exact
collector arrays used for comparison. Assemble the four default region/size
records into a version-1 companion (exclude Book), as described below.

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
missing note/moment or specific image-to-icon subtree, the observed cumulative
net offset, and matching remaining prefix paths. Actual field rules require
the corresponding observed text or geometry pattern; hearing duration takes
precedence over general row width, and an empty status cell is not a missing
badge. Ambiguous shapes, unrecognized property changes and unsupported offsets
remain unexplained. Only original comparator entries are counted.

The normal report writer still retains only 40 examples. The optional capture
flag preserves the actual arrays; the attribution CLI neither generates new
browser captures nor hard-codes totals. Conservative rules leave unknowns
when the saved evidence does not corroborate a cause.
