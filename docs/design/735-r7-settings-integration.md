# Research r7 Project settings — integration inventory (#735)

Authority: [TL#1106](https://github.com/mbelinkie/vera-script-to-timeline/issues/1106),
`docs/prototypes/issue-1106/tl1106-project-settings-r7-approved.zip`
(SHA-256 `0349c9b469360cad750cc9d407b2300fbf2f1c6b37ff41e7906c52606bfb2e9b`),
source `TL1106 Project settings r7.dc.html`, spec and decisions in that archive.
This is an implementation inventory, not a replacement design or visual acceptance.

## Ownership and baseline

Inspected Research main `bd5712b1` and Timeline main `f155b0b6` on
2026-12-20. The existing Research gear mounts the r2 Members lift
(`research-project-settings.tsx`, `lifted/vera-project-settings-values.ts`).
Its Members operations are real; the Narration pace and Delivery entries
are placeholders. The existing region `research.frame.project-settings`
is pending, not a claim of r7 fidelity.

[TL#1170](https://github.com/mbelinkie/vera-script-to-timeline/issues/1170)
owns shared presentation. Its active pipeline claim and retained/published
branch at `9f29c4e36b057bc8a031c33b5bd0d733517cbccb` are unchanged.
[TL PR #1773](https://github.com/mbelinkie/vera-script-to-timeline/pull/1773)
is open, draft and reported not mergeable. Its three commits implement an
isolated image-background controller/card and tests, not a consumable
cross-app r7 panel. The Producer's December 20 comment on TL#1170
explicitly assigns Research integration and acceptance here, not a competing
shared panel. Do not touch that owner's work or edit the existing generated
r2 lift to simulate r7. A shared shell/component contract and its Research
mount are a real dependency on TL#1170; merging the background-only PR
alone does not satisfy it.

## Project settings inventory

State describes the Research gear, not whether a backend ticket is closed.
"Missing" means no live r7 control in Research. "Shared" means a dependency
on TL#1170 and its corresponding Authoring contract; it does not establish
that that contract is completely implemented.

| r7 card/control (source selector)                                                                                                   | State and concrete integration authority                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Members: roster, search, show all, invite by email, roles, remove, withdraw invitation, ownership transfer, open to join            | Wired in r2, not r7-accepted. Existing `research-project-settings.tsx`, `project-settings-command.ts`, `/members`, `/invitations`, `/governance`. Preserve owner/administrator permissions and email projection; reuse in shared mount.                   |
| Project name (`name`)                                                                                                               | Wired through the versioned catalog rename command in `project-name-card.tsx`.                                                                                                                                                                            |
| Description (`desc`)                                                                                                                | Wired via #1003’s Producer-only `PATCH /api/projects/:projectId/description`. Reopening refreshes saved text. Verified Producer recovery restores the exact retry. Refusals show the confirmed value. Stale saves offer keep or reapply.                  |
| Rights basis (`rights`)                                                                                                             | Explicitly held [R#335](https://github.com/mbelinkie/vera-research-video-clips/issues/335); do not replace per-export or desktop confirmations.                                                                                                           |
| Archive/bring back (`archive`), owner delete (`delete`)                                                                             | Missing; Research governance schema does not offer these actions. Shared lifecycle/retention authority required in TL#1170, destructive operations separately authorized.                                                                                 |
| Paid services: transcription, translation, narration policy/provider disclosure (`data-svc`)                                        | Missing; [R#332](https://github.com/mbelinkie/vera-research-video-clips/issues/332) GET `/paid-services`, PUT `/paid-services/:service`, per-role decisions. No paid operation from settings. Narration enforcement is TL#1320; no Ask substitute.        |
| Paid services: limit, no limit, spend/held/remaining and warning (`limit`)                                                          | Missing; [R#333](https://github.com/mbelinkie/vera-research-video-clips/issues/333) released Dec 9, GET `/paid-services`, PUT `/paid-service-limit`; response projections are role-dependent. Preserve privacy; no fabricated figures.                    |
| Paid requests/approvals, approve/decline/release/revoke (`requests`, `approved`)                                                    | Deferred [R#334](https://github.com/mbelinkie/vera-research-video-clips/issues/334). Approval-required is not permission to run.                                                                                                                          |
| Transcripts: source captions preference and acquisition-order explanation (`transcripts`)                                           | Missing live card; backend R#331 split [R#348](https://github.com/mbelinkie/vera-research-video-clips/issues/348), GET/PATCH `/settings/source-captions`. Research adapter delivered here; shared card must mount it. Server value/version authoritative. |
| Keywords: quick add, detailed label/description/phrases/languages, enable/disable, edit aliases, counts/filter, rescan (`keywords`) | Missing; [R#331](https://github.com/mbelinkie/vera-research-video-clips/issues/331), GET/POST `/keywords`, PATCH `/keywords/:keywordId` and `/aliases/:aliasId`, POST `/keywords/rescan`. Preserve version/phrase ownership and actual Sources filter.    |
| Presenter image, upload/remove and two stored crops (`presenter`)                                                                   | Shared Authoring settings, `presenterStill` in TL `authoring-project-settings-v2.schema.json`; Research mount/storage authority missing.                                                                                                                  |
| Narration pace, manual and timed speech sample (`pace`)                                                                             | r2 placeholder; shared TL settings v2 `narrationPace`; no Research integration proved.                                                                                                                                                                    |
| B-roll cut warnings (`cutwarn`)                                                                                                     | Explicit Later, disabled in r7.                                                                                                                                                                                                                           |
| Video format, frame rate, frame size and reset (`fmt`)                                                                              | Shared TL settings v2 `videoFormat`; no Research integration proved.                                                                                                                                                                                      |
| Narrator voice, preview, reset and policy reason (`voice`)                                                                          | Shared TL settings v2 `narratorVoice`; paid narration TL#1320 and R#332 policy. No paid preview.                                                                                                                                                          |
| Transitions, verified library, duration, remove, recheck (`trlist`); defaults, apply to all (`trans`)                               | Shared Authoring/Resolve; no Research transport proved. No native operations.                                                                                                                                                                             |
| Graphics templates, selection and unavailable reason (`tpl`)                                                                        | Shared Authoring/Resolve, no Research transport proved. Add from file (`tplfile`) explicitly Later.                                                                                                                                                       |
| Wall of Text countdown, choose/replace/remove folder, thumbnail frame and reset (`wot`)                                             | Shared TL#1323; countdown-settings.js exists on Timeline main; no Research integration, no native file operations.                                                                                                                                        |
| Still length (`still`), image motion (`motion`)                                                                                     | Shared TL settings v2 `visualOnlyStillDurationMs`, `imageMotionDefault`; no Research integration proved.                                                                                                                                                  |
| Background behind images (`bg`), modes/color/reset                                                                                  | Shared TL settings v2 `imageBackground`, retained TL#1170 PR #1773 independent slice; not a reusable shared panel.                                                                                                                                        |
| Hide encoded black bars (`bars`)                                                                                                    | Shared TL settings v2 `hideEncodedBars`; no Research integration proved.                                                                                                                                                                                  |
| Grade and framing per recording (`grade`), color conversion (`color`)                                                               | Explicit Later, disabled in r7.                                                                                                                                                                                                                           |
| Delivery: Drive uploads (`drive`), render presets, choose/recheck/remove/default (`presets`)                                        | r2 placeholder; shared TL Delivery and Resolve; Research export presets endpoint is not a substitute for verified Resolve MP4 presets.                                                                                                                    |

Account menu and Your settings are separate from the project gear. R#336
supplies account/profile and computer status contracts; paid services
across projects are R#332. Do not move name/handle, preferred language,
computer folders/free space/models/packs/tools/working-file clearing or
administrator state into project settings. View settings remain separate.

## First independent Research seam

`apps/web/src/project-source-captions-settings.ts` provides the shared
Transcripts card with strict reads and immutable project/version/key-bound
commands, Producer-only writes (server still enforces authorization),
stale conflict refresh without implicit reapply, exact retry after ambiguous
failure, and checked PATCH receipt plus GET readback. The caller supplies
the current verified roster role, project/account lifetime, signal and
transport auth. Keep cancels; explicit Apply again creates a new command
against the refreshed version. Never display Saved on an unverified read.
This is not yet mounted in the r2 gear: it avoids introducing a duplicate
panel or falsely implying that the approved r7 design is present.

The new focused tests use the real scoped settings transport with synthetic
IPC responses, not production data. They establish wire envelopes, readback,
role checks, stale/refused/malformed response and lifetime guards. They do
not prove real app interaction or backend persistence by themselves.
R#348's existing catalog and PostgreSQL tests cover the server contract.

## Remaining bounded work / acceptance

1. TL#1170: deliver a consumable shared shell and role-aware card interface
   for both apps; coordinate retained owner and exact revision. R#735 then
   mounts the Research adapter and real Members path without regressing
   focus, project switching or existing locks.
2. Independent Research integrations: keywords and paid policy/limit cards
   against existing contracts; use actual server projections and explicit
   versioned conflict/reload behavior. R#334 and R#335 stay deferred/held.
3. Shared General/Script/Video & audio/Delivery integration and truthful
   unavailable states for unsupported/deferred controls. Do not close
   R#735 based on the captions seam or backend ticket status.
4. Final phase: real synthetic app gear at 1280×800 and 1024×768 and
   wide/narrow; keyboard/Escape/focus, scroll, every section and supported
   role, loading/error, save/reopen, stale conflict and project switch.
   Capture full-window and panel images against approved r7, require
   independent visual acceptance, and preserve locks. Until shared mount
   exists these remain unverified, not passing. Run focused guard mutations
   on disposable checkout, restored green, then managed full check on final
   SHA and protected review. Do not use native Resolve, paid calls or real data.

## December 23 — first slice resumed

Timeline PR #1993 landed the approved r7 dialog at `0670d5e4`. The previous
dependency on the shell no longer blocks the first Research slice. The
Timeline implementation is imperative DOM code coupled to Authoring
controllers, not a package that Research can directly import. The Research
mount follows its six-section navigation, card anchors, modal layout and CSS
at that pinned revision. The existing approved Research Members body is
lifted using a separate generator entry, with the existing roster adapter,
commands and role checks unchanged. No hand-edit of the frozen prototype or
generated output was made. The source captions control uses the scoped
versioned adapter above. All other cards in this first slice are non-writable,
with explicit unavailable reasons and no invented current values.

This is a first-slice mount, not final visual acceptance or full r7 delivery.
The pending Project settings comparison now points to the byte-for-byte
approved r7 authority (TL#1106, December 8 approval); the stable region and
state identifiers and every other existing lock are unchanged. Independent
visual acceptance of the new comparison remains required.
The browser-auth regression covers real persistence, stale version, explicit
reapply, reader access, project switch, delayed Members load and keyboard
focus, and writes panel/full-window screenshots at both requested sizes when
run. Browser execution, image-capable review, full check and guard mutations
are deferred to phase 2. Keywords, paid policies/limit, shared project
metadata and other card integrations remain separate later slices. PR #741
must stay non-closing (Refs #735); do not close R735 on this first slice.
