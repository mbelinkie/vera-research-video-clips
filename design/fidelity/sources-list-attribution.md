# Sources list structure differences (#630, refs #504)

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

- The hearing duration is 2:41:07 and its verified synthetic poster replaces
  the icon; the thermal image shows the exact decoded thumbnail and Ready.
  Spanish captions and saved image dimensions are truthful. Production
  YouTube posters still fall back when the scoped route refuses them; no
  production reference-picture ownership permission was widened.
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

Extract the Linux CI `design-fidelity` artifact and run the read-only CLI
with the directory containing `report.json` (or the explicit JSON file):

```sh
node scripts/report-sources-structure-attribution.mjs /path/to/design-fidelity
```

The output is JSON, ordered by desktop/Web region and viewport. Each measured
pair has the original `reportedTotal`, `retained` report examples, `analyzed`
entries, `unretained` count, `coverage`, named `counts`, and up to 40
`unknownExamples`. Missing and unmeasured pairs have explicit reasons.
The Book control is not included. A valid failed fidelity report is diagnostic
input, not a successful fidelity gate. Malformed input or no measured default
pair exits nonzero.

Ordinary reports can classify the element-count check and the narrow root
height/16 px width observations. Every other retained difference is
unexplained; omitted differences are also included in `counts.unexplained`,
not estimated from the sample. The sum of counts equals the reported total.
`unexplainedRetained` counts analyzed-but-unclassified entries, separate from
`unretained`. Complete coverage means all original entries were analyzed,
not that every cause was identified.

If independently retained full structures are available, supply them explicitly:

```sh
node scripts/report-sources-structure-attribution.mjs /path/to/report.json --structures /path/to/structures.json
```

The companion is version 1 JSON with a `results` array. Each entry is keyed by
the exact region and viewport and has the original collector arrays as
`design` and `app`. For example, a minimal synthetic single-root pair is:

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

Use actual full arrays, not reconstructed elements, for real evidence. The CLI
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
