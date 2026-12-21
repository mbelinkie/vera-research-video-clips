# Sources list structure differences (#630, refs #504)

## Current measured application and fixture

On 2026-12-21 the ten sources remain in the same order. Both captures used
Linux, matching locked dependencies, Node 24.19.0, bundled Inter, and
Playwright Chromium 151.0.7922.34 (revision 1234). The pinned main baseline
was `de9085be02863b445bc3cbd48b41a58d9d6b5346` with only the collector-output
instrumentation applied; the measured candidate was
`9668bc6c13ff005880e2ff11ef1715c1689fb4c9`. The attribution-only update
does not change the application or fixture. Both gates exited 0. Three
reference renders agreed per region and size. Locked Book
(`research.sources.list`) was identical to the design at both sizes and
its captured app/design PNGs and full structures were byte-identical
between baseline and candidate.

| Default list, per mode | Design bounds | App bounds, both commits | Baseline differences | Candidate differences |
| ---------------------- | ------------- | ------------------------ | -------------------: | --------------------: |
| 1280×800               | 1280×715      | 1280×527                 |                 4199 |                  4190 |
| 1024×768               | 1024×685      | 1024×497                 |                 4208 |                  4199 |

Counts apply to each desktop/Web pair, not their sum. The Web design uses
limited mode but the capture uses the signed-in fixture for both modes;
this is not permissions proof. Unequal crop heights prevent a like-for-like
pixel count. The structure comparison includes offscreen rows.

## Exact attribution of original comparator entries

The gate compares document order rather than matching paths. The verified
thermal image removes a three-element fallback subtree; the hearing retains
its film fallback. App elements number 264 versus 267 on main (design 283).
Missing notes and moments shift corresponding indices. The offset rules
require observed subtree changes and matching corresponding fields; actual
field and geometry differences are counted separately. Attribution is not
an alternative gate, tolerance, or exception.

| Cause ID                     | Base 1280 | Base 1024 | Candidate 1280 | Candidate 1024 |
| ---------------------------- | --------: | --------: | -------------: | -------------: |
| `offset-faq-note`            |       527 |       504 |            597 |            573 |
| `offset-hearing-poster`      |       151 |       145 |            161 |            153 |
| `offset-hearing-note-moment` |       739 |       734 |            786 |            781 |
| `offset-shade-note`          |       136 |       136 |           2034 |           2034 |
| `offset-thermal-map`         |      1803 |      1803 |              0 |              0 |
| `element-count`              |         1 |         1 |              1 |              1 |
| `scroll-heights`             |         2 |         2 |              2 |              2 |
| `missing-why`                |       187 |       188 |            214 |            215 |
| `missing-moments`            |        58 |        58 |             58 |             58 |
| `shorter-stacks-rows`        |         7 |         8 |              7 |              8 |
| `later-row-movement`         |       152 |       192 |            154 |            197 |
| `missing-status-badges`      |       345 |       345 |            124 |            124 |
| `photo-essay-text-pending`   |         0 |         0 |             16 |             16 |
| `hearing-poster`             |        19 |        20 |             19 |             20 |
| `thermal-map-icon`           |        42 |        42 |              0 |              0 |
| `hearing-duration`           |        11 |        11 |              0 |              0 |
| `ortiz-duration`             |         1 |         1 |              1 |              1 |
| `subscriber-only`            |         2 |         2 |              2 |              2 |
| `spanish-captions`           |         2 |         2 |              0 |              0 |
| `empty-library-wording`      |         4 |         4 |              4 |              4 |
| `library-totals`             |        10 |        10 |             10 |             10 |
| `unexplained`                |         0 |         0 |              0 |              0 |
| **Total**                    |  **4199** |  **4208** |       **4190** |       **4199** |

All eight full-array comparisons reproduce the original differenceCount and
retained prefix, with zero unretained or unexplained entries. Each comparison
counts the original element-count difference once.

## Corrections and remaining #504 polish

- The hearing duration is 2:41:07. Its film fallback is intentional:
  the production reference-picture route authorizes offline-source owners
  only, and the unsupported YouTube request and synthetic success fixture
  have been removed. The performance route model blocks this endpoint and
  does not exempt its 404. The thermal image shows its verified thumbnail
  and Ready. Spanish captions and saved image dimensions remain truthful;
  production ownership authorization was not widened.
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

Ticket evidence under `.pipeline/630/recover-226cb177-baseline` and
`recover-226cb177-candidate` contains original PNGs, repeat captures,
overlays, diffs, metrics, reports and per-pair full arrays. The
`recover-226cb177-base-capture.log` and
`recover-226cb177-capture-corrected.log` record the builds/captures;
the paired `recover-226cb177-base-structures.json` and
`recover-226cb177-structures.json`, with their corresponding
`*-attribution.json` results, retain the full count reconciliation.
The baseline collector patch is
`recover-226cb177-base-instrumentation.patch`.

Historical evidence: the older candidate
`01b81d61c5aa4811535b659c8237b0c3828fa81b` measured 4376/4383
against baseline `df8e5e6a79ab3ad6c65ac3374c634a16f290f783` at
4199/4208, respectively. It included a synthetic-only hearing poster
and is superseded. Its complete original table is available in the
prior revision of this document and the retained `phase4-*` artifacts.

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
