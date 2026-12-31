# RS#293 — Research Library import provenance

Authority: RS#293 (dependencies None, December 29 hold lifted), TL1258 r3 approved December 8. Locked source `docs/design/claude-design/tl1258-r3-lift/TL1258 Import from other projects r3.dc.html`, SHA-256 `9826d4587bbfe3b75a57da6f7e2c0dbfe45e5925452a8f4413c4c837fc0220b6`. Source lines 157–167 (From, Imported by, Originally), 774–776 (new-tab tooltip), 840–867 (card and detail values). Preserve real controls; no changes to locked source.

## Phase 1 contract

- New copies snapshot importer display name and the immediate origin record's logger name and creation timestamp inside the existing locked import transaction. Missing names are not invented; logger name/date are a pair. Historical copies retain nullable fields, no backfill or foreign key to origin. Current target-created metadata remains unchanged. Dedup/replay preserves existing history; a recreated deleted target receives fresh snapshots.
- Single-origin and RS#292 multi-origin import paths must call the same `recordImportProvenance` helper after `copyRecord`. RS#292's concurrent branch already factors shared `copySelectedRecord`; when integrating, replace its one provenance INSERT with this helper. Do not duplicate the attribution logic or add a dependency on #292.
- `GET /api/projects/:projectId/items/:itemId/import-origin` returns strict `LibraryImportOrigin` identity (projectId, itemId, originProjectId, originItemId, originVersion) and access `member` with currentProjectName, or `unavailable` without it. No caller-supplied origin, no writes, private/no-store. Registered target read authorization plus exact live target row and membership in the same SQL query; only active origin membership including Viewer exposes current name. No origin existence probe for inaccessible origins. Accessible project with absent original still returns member; normal destination admission and item lookup provide Library fallback. Native or missing target is 404.
- Immutable provenance projects through the common item view (ordinary and legacy) including list/search/changes. No live authorization state or current name enters the revision hash or stored receipt.

## Later phases

Use static historical card text, plain label while resolving, confirmed inaccessible label per r3, new-tab link only after exact scoped member response. Cancel on scope changes; never equate pending/error with revocation. Use real UUID route and ordinary admission, not mockup hash. Preserve source, player and controls. Phase 4 owns mutation campaign, hosted gate, independent Opus review and Claude's approved-r3 Mac pairs at both sizes.
