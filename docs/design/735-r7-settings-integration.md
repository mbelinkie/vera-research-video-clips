# Research Project settings inventory (#735)

Research main inspected at `2e745b95` on 2026-12-27, after
[PR #1003](https://github.com/mbelinkie/vera-research-video-clips/pull/1003)
and [PR #1051](https://github.com/mbelinkie/vera-research-video-clips/pull/1051).
The authority is the [approved r7 package from TL#1106](https://github.com/mbelinkie/vera-script-to-timeline/tree/main/docs/prototypes/issue-1106)
(SHA-256 `0349c9b469360cad750cc9d407b2300fbf2f1c6b37ff41e7906c52606bfb2e9b`).
[TL PR #1993](https://github.com/mbelinkie/vera-script-to-timeline/pull/1993)
landed the Authoring implementation at `0670d5e4`.
[TL#1170](https://github.com/mbelinkie/vera-script-to-timeline/issues/1170)
tracks shared settings. Research mounts the r7 shell in
`research-settings-r7.tsx` and uses the existing Members lift and scoped
Research adapters.

## Gear and access

The Research header gear is **Project settings**. It opens the dialog directly
on Members. Close and Escape return focus to the gear. The six sections are
Members, General, Paid services, Research & script, Video & audio, and Delivery.
Section shortcuts scroll to their card and move focus there. Owner, Producer
(the `administrator` project role), Editor, Researcher and Viewer all get the
same section and card titles at 1280×800 and 1024×768. Editors, Researchers and
Viewers see the Producer-only explanation and the current shared values.

Your settings lives under the account name. View settings is a separate header
control, tracked by [R#267](https://github.com/mbelinkie/vera-research-video-clips/issues/267).
Archive, Bring back and Delete moved to the project list in
[R#980](https://github.com/mbelinkie/vera-research-video-clips/issues/980).
Paid requests and approvals are outside the mounted cards and held in
[R#334](https://github.com/mbelinkie/vera-research-video-clips/issues/334).

## Working controls

| Section and control                                                      | Owner                                                                                                      | Producer                    | Editor, Researcher, Viewer                                             | Storage or behavior                                                                                                                                                                            |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Members · roster, find by name, show all                                 | Read, search, expand                                                                                       | Same                        | Same, with contact and pending invite details omitted                  | `GET /members`. Search and expansion apply to this dialog. Producers can also search the contact text they see.                                                                                |
| Members · invite by email and choose role, withdraw a pending invitation | Manage                                                                                                     | Manage                      | Read roster                                                            | `POST /members/by-email` and versioned withdrawal. A pending invitation survives reload. The invitee accepts from their own account.                                                           |
| Members · role selector, promote to Producer, remove                     | Manage except the Owner row                                                                                | Manage except the Owner row | Read roster                                                            | Versioned `PATCH` or `DELETE /members/:userId`. Promotion asks for confirmation.                                                                                                               |
| Members · change your own role, leave                                    | Owner protected                                                                                            | Confirm then save or leave  | These actions are absent in the gear                                   | Same member commands. Both actions ask for confirmation and can change the current account's access.                                                                                           |
| Members · hand ownership on                                              | To another Producer                                                                                        | Owner-only explanation      | Owner-only explanation                                                 | Versioned `POST /members/transfer`. The previous Owner becomes a Producer.                                                                                                                     |
| Members · Open to join                                                   | Turn on or off                                                                                             | Turn off if enabled         | Read-only                                                              | Versioned `PATCH /governance`. Turning it on allows registered accounts to join as Researchers.                                                                                                |
| General · Project name                                                   | Save or cancel                                                                                             | Same                        | Read-only field with reason                                            | Versioned `PATCH /projects/:id`. [R#286](https://github.com/mbelinkie/vera-research-video-clips/issues/286)                                                                                    |
| General · Description                                                    | Save, cancel, resolve stale save                                                                           | Same                        | Read-only field with reason                                            | Versioned `PATCH /projects/:id/description`. PRs #1003 and #1051                                                                                                                               |
| General · Rights basis                                                   | Confirm or change basis                                                                                    | Same                        | Read current basis and who can change it                               | Versioned `PUT /projects/:id/rights-basis`. A change keeps earlier exports on their confirmed version. [R#335](https://github.com/mbelinkie/vera-research-video-clips/issues/335)              |
| Paid services · Transcripts                                              | Toggle source captions preference                                                                          | Same                        | Read-only checkbox with reason                                         | Versioned `PATCH /projects/:id/settings/source-captions`. [R#348](https://github.com/mbelinkie/vera-research-video-clips/issues/348)                                                           |
| Research & script · Keywords                                             | Quick add, add with details, edit, disable or restore keywords and phrases, approve or decline suggestions | Same                        | Read keywords, search, filter, sort and follow available source counts | Project `/keywords` and suggestion commands. Readers' list controls apply to the dialog or open filtered Sources. [R#1008](https://github.com/mbelinkie/vera-research-video-clips/issues/1008) |

The signed-in Playwright spec uses the real web app, HTTPS browser-auth service
and a disposable synthetic catalog. The #735 cases open every section at both
sizes with all five project roles, exercise the live writes and reloads, check
role-specific controls and polite refusals, and follow the Delivery shortcut to
its focused card. General also saves the description after renaming while the
project list refresh is held, using the version returned by the rename.
Existing signed-in cases cover keyboard traversal and
return focus, delayed Members reads, stale member and captions changes,
description recovery and project switches, rights-basis replay and changes,
and the detailed keyword, suggestion and Sources flows. The functional
`members-long-roster.browser.mjs` and `members-find-refresh.browser.mjs` specs
exercise Members search, Show all and live roster changes. Search, filters,
shortcuts and dialog actions apply to the current view.

## Switched-off cards

The 22 disabled cards below match the settings entries in
[`unavailableControls`](../../design/fidelity/composition.json). **Images**
is a heading card, followed by Still length, Image motion and Background behind
images. All roles see the heading and the disabled cards. Producer action
buttons on Presenter image, Transitions, Wall of Text countdown, Drive uploads
and Render presets are omitted for readers. Four cards explicitly say
**Later**. Ticket states were checked in both repositories on 2026-12-27.
A shared feature ticket identifies the dependency or owner where its scope
covers the work. A closed backend ticket and the #735 placeholder do not
supply an owner for a Research card.

| Section · card                                  | Open owner or dependency                                                                                                                                                                                                                                                                                               | Research status                                                    |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Paid services · Online transcription            | No card ticket. [R#332](https://github.com/mbelinkie/vera-research-video-clips/issues/332) delivered the policy API. R#334 covers job approvals.                                                                                                                                                                       | Disabled policy selector                                           |
| Paid services · Online translation              | No card ticket. R#332 delivered the policy API. R#334 covers job approvals.                                                                                                                                                                                                                                            | Disabled policy selector                                           |
| Paid services · Narration voices                | No policy-card ticket. [TL#1320](https://github.com/mbelinkie/vera-script-to-timeline/issues/1320) owns the paid narration lifecycle and explicitly leaves its screens to TL#1170 and splits.                                                                                                                          | Disabled policy selector                                           |
| Paid services · Monthly limit                   | No card ticket. [R#333](https://github.com/mbelinkie/vera-research-video-clips/issues/333) delivered the versioned limit and role-based spend projection.                                                                                                                                                              | Disabled limit radios and amount                                   |
| Research & script · Presenter image             | [TL#2261](https://github.com/mbelinkie/vera-script-to-timeline/issues/2261) owns upload and crops. [TL PR #2285](https://github.com/mbelinkie/vera-script-to-timeline/pull/2285) was open.                                                                                                                             | Shared dependency, disabled upload                                 |
| Research & script · Narration pace              | [TL#2257](https://github.com/mbelinkie/vera-script-to-timeline/issues/2257) owns measured pace. No ticket for mounting manual and measured pace in Research.                                                                                                                                                           | Disabled manual and measured choices                               |
| Research & script · B-roll cut warnings         | [TL#331](https://github.com/mbelinkie/vera-script-to-timeline/issues/331) owns warnings and range correction.                                                                                                                                                                                                          | Later                                                              |
| Video & audio · Video format                    | [TL#2265](https://github.com/mbelinkie/vera-script-to-timeline/issues/2265) owns the shared format controls.                                                                                                                                                                                                           | Shared dependency, disabled frame rate, resolution and sample rate |
| Video & audio · Narrator voice                  | [TL#1320](https://github.com/mbelinkie/vera-script-to-timeline/issues/1320) owns the voice applied in Build. No ticket for the picker and sample in Research.                                                                                                                                                          | Deferred paid narration, disabled voice and preview                |
| Video & audio · Transitions                     | [TL#1318](https://github.com/mbelinkie/vera-script-to-timeline/issues/1318) owns the transition library, with discovery in [TL#1317](https://github.com/mbelinkie/vera-script-to-timeline/issues/1317) and build-computer verification in [TL#2083](https://github.com/mbelinkie/vera-script-to-timeline/issues/2083). | Shared dependency, disabled Resolve controls                       |
| Video & audio · Default transitions             | TL#1318 owns project defaults.                                                                                                                                                                                                                                                                                         | Shared dependency, disabled choices, durations and apply-all       |
| Video & audio · Graphics templates              | [TL#2264](https://github.com/mbelinkie/vera-script-to-timeline/issues/2264) owns template selection.                                                                                                                                                                                                                   | Shared dependency, disabled Resolve check and template selectors   |
| Video & audio · Add a template from a file      | [R#1065](https://github.com/mbelinkie/vera-research-video-clips/issues/1065) owns the pending Producer decision.                                                                                                                                                                                                       | Later                                                              |
| Video & audio · Wall of Text countdown          | No Research card ticket. [TL#1323](https://github.com/mbelinkie/vera-script-to-timeline/issues/1323) delivered the project setting in Timeline. [TL#610](https://github.com/mbelinkie/vera-script-to-timeline/issues/610) covers use in Build.                                                                         | Disabled folder chooser                                            |
| Video & audio · Still length                    | No card ticket. The shared settings schema has `visualOnlyStillDurationMs`.                                                                                                                                                                                                                                            | Disabled duration                                                  |
| Video & audio · Image motion                    | No card ticket. The shared settings schema has `imageMotionDefault`.                                                                                                                                                                                                                                                   | Disabled motion choices                                            |
| Video & audio · Background behind images        | No Research card ticket. [TL#1380](https://github.com/mbelinkie/vera-script-to-timeline/issues/1380) covers blurred-copy rendering only.                                                                                                                                                                               | Disabled background choices                                        |
| Video & audio · Hide black bars in footage      | No Research card ticket. [TL#635](https://github.com/mbelinkie/vera-script-to-timeline/issues/635) covers extending the existing opt-in to other Resolve routes.                                                                                                                                                       | Disabled checkbox                                                  |
| Video & audio · Grade and framing per recording | [TL#558](https://github.com/mbelinkie/vera-script-to-timeline/issues/558) owns recording ingest.                                                                                                                                                                                                                       | Later                                                              |
| Video & audio · Color conversion                | R#1065 owns the pending Producer decision.                                                                                                                                                                                                                                                                             | Later                                                              |
| Delivery · Drive uploads                        | [TL#2253](https://github.com/mbelinkie/vera-script-to-timeline/issues/2253) owns connecting the project account.                                                                                                                                                                                                       | Shared dependency, disabled connection                             |
| Delivery · Render presets                       | [TL#1319](https://github.com/mbelinkie/vera-script-to-timeline/issues/1319) owns verified project presets and the Build choice.                                                                                                                                                                                        | Shared dependency, disabled Resolve controls                       |

This inventory leaves #735 open for the remaining card work, Mac verification,
visual acceptance including the five Members pictures, and the description
history decision. Rename concurrency and stale keyword suggestion review are
tracked independently by [R#1034](https://github.com/mbelinkie/vera-research-video-clips/issues/1034)
and [R#1033](https://github.com/mbelinkie/vera-research-video-clips/issues/1033).
