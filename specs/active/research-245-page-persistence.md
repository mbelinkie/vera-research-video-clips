# Research #245: Page persistence (backend slice)

Issue: https://github.com/mbelinkie/vera-research-video-clips/issues/245.
Delivery is **Part of #245**; the RS-DF workspace consumer, browser fixtures,
Timeline placement updates and native Spotlight delivery are not part of this
slice. Research base: `a61110a8d97a0b44d77f9881d40b76fc04fcbd4c`.

## Upstream contract provenance

Timeline `1daeb9d575a80dd4e1c45ad88d52410b0f73769e` (origin/main at
intake) is the pinned source, including #1098 refresh evidence and head-hash
checks. The source is copied verbatim from
`packages/contracts/src/page-revision.ts`; the accompanying
`PAGE-REVISIONS.upstream.md` is upstream `PAGE-REVISIONS.md`.
The files in `packages/contracts/test/fixtures/page-revision/` have the
same upstream paths. They are conformance fixtures, not production evidence.
The adjacent `PAGE-REVISIONS.sha256` records byte checksums.
Run `(cd packages/contracts && sha256sum -c PAGE-REVISIONS.sha256)`
and compare with `git show <pinned-sha>:<upstream-path>` in a Timeline
checkout. To update, select a reviewed exact commit, compare contract and
fixture changes, copy verbatim, regenerate checksums and run the contract and
consumer tests. No install-time dependency on another checkout or branch.
The formatting exceptions preserve upstream bytes; Research-authored adapters
remain subject to normal formatting.

The node-only package subpaths `@research-video/contracts/page-revision`
and `@research-video/contracts/page-library` intentionally do not change
the package root export or the four-kind legacy LibraryItem schema.

## API and persistence boundary

The Page identity is the Page Library item UUID, unique per project/source;
source comments and independent quotes remain unchanged. Initial revision
has no groups. Each edit/Undo appends a complete immutable revision. Only
the exact head revision AND hash permits a save; never accept a client
history or a client timestamp. Historical reads validate the stored canonical
revision. The Page-specific item response includes its matching head and
latest revision; historical reads use the exact revision response instead.

Proposed routes under `/api/projects/:projectId`: source Page create/read
at `/sources/:sourceId/page`, Page listing at `/pages`, detail at
`/pages/:pageId`, exact read at `/pages/:pageId/revisions/:revision`,
edits at `/pages/:pageId/edits`, reviewed refresh at
`/pages/:pageId/refresh`. Strict input schemas are in page-library.ts.
Create uses expected source version and exact capture reference. Edits use
expected head and idempotency key. Refresh Save names a server-held review
UUID, expected source version/head, exact capture, confirmation digest and
one explicit decision per region; Cancel names the review only and performs
no publication. Review preparation and resolution are server responsibilities
of the later phase, not an endpoint implemented here. Retry keys are scoped
to project, actor and operation; replay must check authorization and match
the original request fingerprint. No generic create/PATCH/delete of Pages.

A captureId is an immutable raster revision ID, NOT extension action ID,
source ID or arbitrary object key. Resolve scope, exact digest, dimensions,
byte count, storage version and provenance against independently verified
bytes. Existing extension top/passage are not guaranteed complete Page
pictures: do not promote them by assumption. Admit only an explicitly
confirmed intended Page raster with verified extent; retain it independently
of a quote's deletion. No new capture engine or remote fetch in this slice.
Historical raster reads are authorized, pinned and private/no-store.

## Evidence seam

Manual author-confirmed pixel geometry is distinct from #41 OCR evidence.
Requests cannot supply remap markers or trusted evidence. For accepted found
outcomes, load authoritative review and immutable #41 records server-side;
bind each destination confirmation to the exact project/source/page/base
head/new raster AND specific region, including old confirmation association.
The v1 upstream non-remap carry-over check does not independently enforce
that region association (#1121), so the consumer must. Persist associations
per revision, clearing on changed geometry and restoring on Undo. A browser
cannot provide both sides of proof. No Research production #41 connector
has been established; absent evidence must fail closed or be explicitly
classified missing/ambiguous for author redraw/remove. Test-only evidence
fixtures are not a production substitute. Save publishes the entire reviewed
refresh in one transaction; cancellation/refusal never changes current head.

## Compatibility

Page-aware listing/detail are explicitly separate from existing generic
Library reads. Existing unfiltered lists must exclude Pages before
pagination and parsing, not hide them after paging. Existing web renderers
assume every other kind is clip/audio; do not widen their schema or change
apps/web/src. Final API, durable storage, authorization, and independent
evidence verification remain subsequent phases.

## Phase 2 storage implementation

Migration 0070 stores the Page identity in the shared Library item namespace
and keeps its head, append-only canonical revisions, source-version-bound
capture receipts and operation retry receipts in companion tables. Page
capture bytes use independent project-scoped, checksum-addressed keys and
pinned object versions. The catalog admission seam is restricted to web-page
sources and requires a trusted server adapter that has decoded the PNG and
obtained explicit intended-extent confirmation; the catalog checks the
digest, exact pinned object bytes and PNG header dimensions. The header
check alone is not a full PNG decoder. Phase 3 must wire the trusted decoder
and authorization before exposing this seam; do not pass a client JSON flag
through as trusted confirmation. Existing extension assets are not implicitly
promoted. Failed object publication may leave an unreachable stored object;
no Page or receipt becomes visible until the database transaction commits.

Ordinary saves and Undo use the pinned upstream contract and a transactional
head number/hash CAS. Retry responses refer to the original committed
revision, not the latest head. The legacy item listing/detail queries exclude
Pages before pagination. Reviewed refresh, durable region evidence and the
HTTP adapter remain phase 3 work.

## Phase 3 HTTP and reviewed refresh

The registered Page routes are the proposed routes above, plus
`POST /sources/:sourceId/page-captures` with
`{expectedSourceVersion, extent:"confirmed_page_picture", pngBase64}`
(canonical base64, author explicitly asserts intended extent, server decodes
PNG using the existing still decoder, bounded to its limits).
This verifies actual image bytes and dimensions, not that a webpage was
completely captured or that the author owns its copyright. No extension
top/passage promotion, remote capture, or paid service. Capture upload is
an independent retention action; a cancelled review does not delete bytes.
`GET /pages/:pageId/revisions/:revision/raster?revisionHash=...` serves
the exact retained PNG. `GET /sources/:sourceId/page` returns the Page or
null; `GET /pages?sourceId=...&limit=...&offset=...` opts into Page discovery.
All paths above are relative to /api/projects/:projectId and use the
existing authentication, maintenance and project authorization boundaries.

`POST /pages/:pageId/refresh/reviews` takes expectedSourceVersion, expected
head and capture; returns reviewId, expectedSourceVersion and the review.
The stored review is actor-bound and linked to its immutable base revision.
Save uses the contract confirmation digest over the returned review and the
decisions; the server reloads independent evidence in the write transaction,
checks the review has not changed, checks source version and head and pinned
bytes, calls the upstream commit, then atomically appends, projects, records
the retry receipt and consumes the review. Cancel consumes only the review.
Refused saves retain the review for correction; stale reviews cannot publish.
No review/evidence object is accepted in a Save payload.

PageEvidenceProvider is a server-only transaction-bound interface. Its
implementation must load independent authoritative per-region bindings and
records, including old/destination confirmation IDs, exact project/source/
page/head/raster/region scope and verified original #41 provenance, never
derive those associations from the client or from rectangle equality.
The consumer independently validates binding IDs, old geometry, destination
geometry and raster identity, old remap association and duplicate evidence;
the pinned contract validates remap proposal/decision linkage. Accepted
refresh markers are stored in immutable revision bodies; ordinary geometry
changes clear them and revision Undo restores the historical marker through
the upstream contract. No production #41 adapter exists in Research; HTTP accepts only a server-configured provider dependency and the current
production wiring supplies none, so all unproven regions are missing and can
only be explicitly removed/redrawn. Ordinary manual text selection does not
establish OCR evidence. Provider fixture tests are synthetic and no real
OCR verification or browser workspace is claimed.

## Legacy portable export and validation

The legacy four-kind portable CSV export uses the same exclusion as the
legacy Library list when counting and paging items. It does not serialize
Page histories or retained Page rasters; the Page-aware API and durable
catalog/object-store records are the supported access path. A portable
Page-history export format is a separate follow-up, not a backup claim.

Synthetic acceptance exercises a new HTTP application and catalog instance
over the same test database and object store, independent writer commands,
mixed text/box geometry, ordered groups, Undo, reviewed carry-over with
independent test-only records, changed evidence refusal, redraw/removal,
and retained old/new rasters and quote/discussion data. The opt-in
`npm run test:page:postgres` starts a fresh loopback cluster as an
unprivileged user for the independent-connection race.
`npm run test:page:mutations` is restricted to Conductor's managed disposable
checkout; it requires baseline success, assertion failures for named
guards, restores original files and reruns the baseline. Neither is a
production OCR or native browser acceptance.
