# #291 — Import Library items as record copies (review candidate)

**Status: design only; independent pre-code review pending.** No product code
is authorized by this document. Baseline: freshly fetched origin/main
`b99620b7013de0344500450c51e1d195d091f7cc`. Authority: #291, the December 8
Producer correction, December 17 release, and December 25 prep brief. The
brief records #289/#290/#294 as closed and cites ONE-VERA-PROJECT §§5–9; the
standalone conductor plan is not mounted here. Review against that plan.

## Proposed record and lifetime model

- Import copies clip, quote, still and audio records, not unrelated Pages,
  media bytes, comments, jobs, hides, local paths or agent sessions. Use new
  target identities, initial version, importer attribution, copied notes and
  normalized Topics. Preserve the legacy clip representation where present;
  the unified Library projection must show precisely one logical item.
- Target attachment reuses the existing provider/source identity. Existing
  target metadata, active transcript and source assets must not be replaced.
  Imported item evidence must therefore have an independent item-scoped
  binding when the source has different current evidence.
- The target project owns the copy, not its historical publication identity.
  Origin IDs, name and version are immutable provenance, not live foreign
  keys or access grants. Preserve the original publication identity in
  server-owned typed bindings. For an import of an import, carry forward
  the actual immutable publication identity and capture the immediate origin
  item/version as provenance. No lookup into a departed origin on target reads.
- Each binding is owned by the target project and the appropriate target
  record/representation. Preserve existing native publication validation and
  exact version/digest/size/type/geometry checks. Imported bindings are
  created only from verified catalog records in the import transaction; no
  request supplies object keys or storage descriptors. A missing or inconsistent
  binding fails closed. No generalized foreign-object read interface.

## Pointer matrix — current schema and proposed ownership

All rows below describe proposed changes for independent review, not an
implemented or verified migration. An exact object reference retains its
published object key, store version and digest/size plus kind-specific evidence.

| Evidence | Current owner and identity (migration) | Proposed target ownership and behavior |
| --- | --- | --- |
| Still original/display/thumbnail | `library_still_assets`: project/item/role; key/version/hash, dimensions and original provenance (0055) | Copy complete role set into target item-owned references; retain immutable publishing identity separately from new item identity. Native still key and media checks remain unchanged. |
| Reference picture | `library_reference_pictures`: project/source-or-quote owner/role; common revision, key/version/hash and dimensions (0062) | Quote-owned pictures bind to new quote; source-owned pictures bind to imported item's evidence if target source has a different picture. Preserve complete original revision. Ordinary source edits replace only its own head, not pinned imported evidence. |
| Audio playback | `library_audio_assets`: project/source; version, digest, bytes, MIME and manifest (0056); current key derived by reader | Persist explicit exact key; backfill native references from current key constructor. Bind copied item to original playback evidence without replacing existing target source audio. Preserve manifest and selection range. |
| Local preview/thumbnail and transcript | `library_local_file_assets`: project/source/role, digest/version/size; `library_local_video_transcripts`: project/source JSON (0066) | Keep exact derivative reference and immutable transcript text/fingerprint with copied evidence; preserve target source head. No original file path or device binding copied; existing unavailable/relink state applies. |
| Legacy PDF and native PDF quote | `library_pdf_documents` and `library_pdf_pages` (0086); `library_pdf_page_representations` and `library_pdf_quote_revisions` (0106); page identity, manifest/digest, geometry and globally unique representation IDs | Preserve document and raster exact versions and immutable quote revision evidence. New target read identities map to original publication IDs without copying globally unique IDs as new primary keys. Never repoint quote to target source's different PDF page. Resolve existing item FK and representation uniqueness in reviewed schema. |
| Extension quote capture | `extension_captures`, `extension_capture_assets` (0059), including unique revision IDs and per-project object uniqueness | Copy selected quote's necessary evidence into target-owned immutable binding, with original capture/role/revision and rectangles. Do not clone extension request receipt or pretend a new browser capture occurred. |
| Web saved-page quote | `library_saved_pages`, `library_saved_page_strips` (0104), `library_saved_page_quotes` (0105), immutable words/strips and word range | Target-owned evidence for selected quote's exact words and raster strips, geometry and range. Reuse identical pinned saved evidence if appropriate; no unrelated Page, head or pending capture. |
| Other captured Page raster referenced by selected quote | `library_page_captures`, revisions, heads (0077); globally unique object key/version pair | Verify which quote representations actually depend on this path; if used, pin only needed raster and metadata, not editable Page history. Do not duplicate global uniqueness or move an origin head. |
| Shared transcript and translations | `transcript_versions`, `project_videos` (0001), `transcript_artifacts` (0002), translation lineages/versions/artifacts (0009 and subsequent migrations) | Create durable target version/representation with its own catalog identity and independently owned artifact bindings. Preserve actual immutable manifest identity and track evidence; verify manifest and artifact descriptors against exact stored evidence, not against invented rewritten bytes. Map target clip/track references consistently. Preserve target's existing active version; if absent, select an imported version only according to reviewed normal attachment semantics. No origin-owned cascade. |

Current readers to retain and adapt: `library-still-assets.ts` (manifest and
object read), `library-reference-pictures.ts` (owner/revision and object read),
`library-audio-assets.ts`, `library-local-file-assets.ts`,
`library-pdf-assets.ts`, `library-pages.ts`, and saved-page/extension readers.
`SharedProjectCatalog.loadTranscriptBundleByVersion` currently queries by
project/video/version, verifies manifest bytes and compares the parsed manifest
identity with that catalog identity before issuing pinned downloads. New
binding must explicitly distinguish target read identity and immutable
publication identity; existing native check must not be relaxed. Existing
consumer contracts may need a compatible explicit representation of these two
identities rather than falsely rewriting the manifest. Reviewer must settle
this contract and translation evidence lifetime before code.

## Contract, schema and transaction proposal

Use a strict request containing originProjectId, operationId and 1–500 item
ID/version selections. Canonicalize exact repeats and reject conflicting
versions of one selected item. Return durable receipt and per-item target
mapping; persist normalized request identity and receipt in the target. A
repeat after a successful commit returns original receipt only with current
required permissions. A new operation with already copied origin item/version
skips it; a new origin version is a new import. Stale unimported versions fail
atomically, not silently replaced by current content.

Both projects require the existing Research-write permission (Producer,
Editor or Researcher), including replay, before reading selected records.
Reuse transaction-affine catalog authorization and project/source lock order;
use deterministic order for two projects. Attach source, copy explicit record
fields and Topics, write all evidence/provenance/receipt together, or roll
back all. No object writes, copy, downloads, provider calls or jobs in this
transaction. Record origin name, immediate item ID/version, importer ID/time,
operation ID and stable target mapping. Design the uniqueness constraint for
origin project/item/version within target so concurrent retries cannot create
another copy. Receipts remain repeat-safe even if target item later changes or
is removed; reviewer should adjudicate deletion/reimport receipt semantics.

At the pinned main the latest migration is 0106. Recheck the next unused
migration against current main and reservations after review. `project_library_items`
(0053) is a union of `library_items` and `clip_candidates`; project-scoped
provenance must map consistently in `library-queries.ts` item/entry projections
and cross-project search without duplicating rows. Existing items omit optional
provenance. Existing source and clip constraints must remain intact. Review
must specify how durable provenance links both representations while keeping
record deletion and receipt lifetime independent. No schema changes made yet.

## Authoring and backup acceptance

`createAuthoringBuildSnapshot` currently resolves `readClipCandidate` and
checks requested clip version before snapshotting. Legacy imported clips need
new target candidate identity and corresponding pinned transcript. Modern
Library-only clips need a narrow target-owned representation accepted by
Authoring, not a fabricated transcript selection. Trace placement and preview
on the real target project; do not claim acceptance from API shape alone.

`scripts/pilot-object-references.ts` has direct reference and manifest linkage
inventory; currently derives local/audio keys and enumerates known pointer
columns. Include all new target-owned exact references, both manifest and
artifacts, and deduplicate physical object identity in inventory. Preserve
unknown-pointer detection. Backup and restore after disposable origin cascade
must open imported audio, still and transcript exact evidence. If #286 real
project-close route is not available, record synthetic cascade proof separately
from real closure acceptance. Preserve #290 record-only removal invariant.

## Required independent decisions and evidence

Before product code, reviewer should approve or correct: (1) item-specific
bindings versus reused source heads for every matrix row; (2) exact transcript
publication/read identity and translated/local evidence contract; (3) PDF and
saved/extension quote identity and uniqueness compatibility; (4) dual-form
provenance ownership and repeat/deletion semantics; (5) Authoring representation
for modern clips; (6) backup and restore inventory/lifetime. Confirm against
actual conductor plan and current code. Record independent verdict on exact
committed design SHA; apply review corrections and obtain approval on revised
SHA if necessary.

Subsequent phases must use generated fixtures: 200 mixed records, exact
versions, no media writes, normalized Topics, no comments, ordinary repeat and
stale handling, existing target head unchanged, both role checks, source edits
and deletion/cascade, target reads and Authoring placement/preview, backup
restore, and native/ordinary regressions. Final aggregate gate and independent
Tier H code review/fix check remain required; none is claimed here.
