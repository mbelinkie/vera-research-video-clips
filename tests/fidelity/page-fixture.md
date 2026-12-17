# RS-DF-23 native synthetic Page fixture

`page-fixture.png` is a 1200 × 1800 offline synthetic article raster, not an app screenshot, a live site capture, or the locked design reference. The adjacent SVG contains its authored article-only content, inspired by the fictional Heat Island Weekly sample in r5. Text/table/region positions are fixture-native coordinates, not measured OCR or claimed design coordinates. The raster was generated with the repository's Sharp 0.35.5 (Linux x64, Liberation Serif/Sans) via `sharp(svgPath).png().toFile(pngPath)`. The checked-in PNG (SHA-256 `8cf51c1d6b6ae24dfd4d5de3b8bde290f71af6fc50c0c06a0d8be0a97fe3a69d`) is the stable byte authority across platforms; do not regenerate per host. No design overlays or app controls are baked into it.

The normal fidelity host retains its original seed. The existing `research.page.workspace` region and `research-r5-workspace.default` state select an isolated **empty** saved Page host, reached through Sources → The block where the shade came back → Page picture. The accepted standalone r5 default has an unsaved synthetic page, not a saved grouped revision. Research currently requires a saved Page to render the native raster in this workspace. The empty saved revision and independent raster are explicit unmeasured residuals, not approved exceptions or an exact design match.

For supplemental hosted evidence, use the exported `startAppHost(mode)`, `newAppContext(browser, app)`, and `openPageWorkspace(page, app, mode)` from `scripts/visual-fidelity-capture.mjs` with a fresh host/context for each case and viewport:

| Host mode | Opener mode | Expected real state                                                                                                                                          |
| --------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| empty     | empty       | Empty saved Page, exact PNG                                                                                                                                  |
| grouped   | grouped     | Revenue figures (two text regions and one box), Top comment (one text region); select group and Spotlight through mounted controls                           |
| failed    | failed      | Saved grouped receipt retained; exact pinned object version deliberately removed only in the temporary fixture store                                         |
| grouped   | newer       | After the original raster decodes, authenticated CAS rename via the real Page edits endpoint; older displayed revision persists until explicit latest switch |

The failure mode is a real retained-raster failure, not proof of a failed upstream acquisition. The newer mode is an already saved head, not prototype candidate recapture approval. The real catalog retains PNG bytes, creates the Page, and commits each edit; no Page records are injected via SQL, and no app or network responses are stubbed. Phase 4 owns actual mounted evidence, comparisons, and any lock decision.

## State scope (RS-DF-23)

The state book (`design/fidelity/states.json`, RS-DF-02) lists one state for RS-DF-23: `research-r5-workspace.default`. This PR follows it, as the ticket allows. The ticket's "reviewed revision" and "changed since review" states belong to r5's recapture review. That review needs a server recapture workflow the catalog doesn't have yet: a pending capture, proposed regions and a decision for each region. #526 tracks it. Until then the workspace shows only a newer saved revision. "Changed since this revision was opened" keeps the open revision on screen until you choose **View latest saved revision** (the `newer` host mode above). `reviewing` stays false.
