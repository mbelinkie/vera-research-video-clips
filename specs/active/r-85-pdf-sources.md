# Research #85 · PDF sources and page quotes

The existing Research Sources **+ Add → PDF** entry accepts a file or a public URL. The source opens in the existing project workspace. A producer can navigate and zoom, select text on one page, confirm its exact wording, and log it with Topics and a note. Opening a saved quote shows the retained page and highlights each selected line.

The cloud API keeps the original in private storage and renders the quote's page from that copy. Migration 0067 ties each captured quote to a project-scoped page record. The same immutable upright page raster serves as the background and Spotlight passage picture. Library consumers use the quote's source ID and `content.highlight.page` to retrieve it. Existing PDF metadata records can still be read and edited. A source without a retained document shows an unavailable state.

Imports verify the PDF bytes before publication and public URLs use the same peer-pinned egress guard as image imports. Page and document reads verify the pinned version and digest. Invalid or password-protected PDFs, invalid selections, denied membership and failed storage writes surface errors. Image-only pages remain readable and show when there is no selectable text.

Scope follows the [accepted Research Sources spec](https://github.com/mbelinkie/vera-script-to-timeline/blob/main/docs/plans/research-sources-spec.md#47-pdf-after-web-quotes) and the [issue](https://github.com/mbelinkie/vera-research-video-clips/issues/85). OCR, multi-page selections and editor/Resolve placement are out of scope. Local verification uses a small repository fixture, an in-memory object store and embedded Postgres, and one focused Chromium flow. Required GitHub checks run the full gate.
