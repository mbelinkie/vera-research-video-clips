# Native Research PDF exact-page producer (Research #744)

Wire authority: Timeline #1868, pinned at `e7c840f11fd54e417aaf82035ca9457e2fc90d95`.
The mirrored JSON schema is `contracts/research-pdf-page-manifest-v1.schema.json`;
the contract fixture includes the canonical digest independently calculated by
Timeline's verifier.

## Selecting and reading

A caller explicitly selects a captured native PDF quote. Discover its immutable
representation with authenticated GET
`/api/projects/{projectId}/pdfs/{sourceId}/quotes/{quoteId}/pdf-representation`.
The response is `{ manifest, manifestDigest }`, or 404 if no qualified
representation was published. The source, page ID (the selected quote UUID),
revision (1), revision hash, capture ID and registered raster identity come
from this saved observation, not from the current bibliography or a URL.
Pin all the source and artifact fields described by the Timeline contract.

Read the existing exact Page revision and raster with the discovered quote
UUID as page ID and the exact revision hash. This is an immutable read
projection of a native quote, not a new editable web Page or new list item.
For example, use `/api/projects/{projectId}/pages/{quoteId}/revisions/1`
and `/raster` beneath it, with `?revisionHash=...`. The quote's original
normalized rectangles map outward to integer registered raster line boxes;
the existing Page one-box padding rule applies. Quotes on the same retained
PDF page share capture and artifact identity but have distinct immutable
selection revisions.

The negotiated routes beneath that exact revision are:

- GET `/pdf-representation/digest?revisionHash=...` returns
  `{ "manifestDigest": "sha256:..." }` for a qualified exact PDF revision,
  or `{ "manifestDigest": null }` for an existing exact ordinary Page.
  Authoring may call this read-only route without the manifest digest; an
  unknown or mismatched revision is refused. The canonical Page response
  remains unchanged.
- GET `/pdf-representation?revisionHash=...&manifestDigest=...`
- GET `/pdf-representation/artifacts/{pdfArtifactId}?revisionHash=...&manifestDigest=...`

The latter returns the original PDF bytes, not a new one-page PDF. Each
request authorizes current source-project membership and the exact live
quote/source/page/revision; manifest and opaque artifact IDs are not grants.
The project-wide PDF read permission includes the whole imported document.
No object key, storage version or signed URL is exposed. Responses are private
and no-store. The catalog checks the retained document and picture storage
versions, sizes and digests, and checks current access again after the read.
Destination-project and offline replay authorization remain Timeline-owned.

## Atomic qualification and compatibility

Only a **new** page picture can gain an observation, in the same transaction
as the page picture, original quote link and immutable quote receipt. A
later quote on an already qualified picture shares that observation; a
legacy or unqualified picture never acquires a representation retroactively.
The original document stays byte-identical. Existing PDF import, document,
picture and quote routes retain their response shapes; normal web Page
recapture history and extension PNG captures are unchanged.

The bounded PDF worker independently checks the original document's MediaBox
and CropBox using the locked pdf-lib parser as well as PDF.js's actual
effective viewport, rotation, user unit and picture sizing. Initially only
documents up to 16 MiB and 100 pages and selected full unrotated zero-origin
default-unit pages with equivalent boxes and exact uniform raster geometry
qualify. Rounded/asymmetric geometry, unsupported boxes or unavailable
inspection preserve the existing PNG path.

Rounding both picture edges separately leaves US Letter, Legal, Tabloid and
whole-point A4 pages very slightly off their own shape, so they would never
qualify. A new picture of an unrotated default-unit page therefore uses the
largest whole-pixel size of exactly the page's shape, at most 2% smaller
(`registeredPdfPictureSize`): Letter is 1955×2530 instead of 1966×2544.
Saved pictures never change. A4 measured in metric units (595.276×841.89 or
595.32×841.92 points) has no such size and stays PNG-only under the Timeline
contract. The profile records the
qualified rendering and inspection implementation; it stays with the
observation, even if later software changes. Timeline independently
validates bytes, decodes the PNG, inspects the page and controls attachment.

## Synthetic cross-repo acceptance

Run the real HTTP regression in `apps/cloud-api/src/pdf.test.ts` with
`VERA_RESEARCH_PDF_SYNTHETIC_HANDOFF` set to a new private test output
directory to retain the synthetic original PDF, registered PNG and exact
receipt (manifest, digest, pin, Page revision). These are generated from
the public-safe multi-page fixture, never production data. The Timeline
contract fixture tests and native acceptance ticket #1873 remain separate;
this producer does not perform native Resolve acceptance or enable a
Timeline default.
