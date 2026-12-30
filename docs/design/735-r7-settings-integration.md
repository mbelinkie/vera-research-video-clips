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

| Section and control                                                        | Owner                                                                                                      | Producer                    | Editor, Researcher, Viewer                                             | Storage or behavior                                                                                                                                                                            |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Members · roster, find by name, show all                                   | Read, search, expand                                                                                       | Same                        | Same, with contact and pending invite details omitted                  | `GET /members`. Search and expansion apply to this dialog. Producers can also search the contact text they see.                                                                                |
| Members · invite by email and choose role, withdraw a pending invitation   | Manage                                                                                                     | Manage                      | Read roster                                                            | `POST /members/by-email` and versioned withdrawal. A pending invitation survives reload. The invitee accepts from their own account.                                                           |
| Members · role selector, promote to Producer, remove                       | Manage except the Owner row                                                                                | Manage except the Owner row | Read roster                                                            | Versioned `PATCH` or `DELETE /members/:userId`. Promotion asks for confirmation.                                                                                                               |
| Members · change your own role, leave                                      | Owner protected                                                                                            | Confirm then save or leave  | These actions are absent in the gear                                   | Same member commands. Both actions ask for confirmation and can change the current account's access.                                                                                           |
| Members · hand ownership on                                                | To another Producer                                                                                        | Owner-only explanation      | Owner-only explanation                                                 | Versioned `POST /members/transfer`. The previous Owner becomes a Producer.                                                                                                                     |
| Members · Open to join                                                     | Turn on or off for shared projects                                                                         | Turn off if enabled         | Read-only                                                              | Versioned `PATCH /governance`. Turning it on allows registered accounts to join as Researchers. Personal projects show a disabled switch with the reason.                                      |
| General · Project name                                                     | Save or cancel                                                                                             | Same                        | Read-only field with reason                                            | Versioned `PATCH /projects/:id`. [R#286](https://github.com/mbelinkie/vera-research-video-clips/issues/286)                                                                                    |
| General · Description                                                      | Save, cancel, resolve stale save                                                                           | Same                        | Read-only field with reason                                            | Versioned `PATCH /projects/:id/description`. PRs #1003 and #1051                                                                                                                               |
| General · Rights basis                                                     | Confirm or change basis                                                                                    | Same                        | Read current basis and who can change it                               | Versioned `PUT /projects/:id/rights-basis`. A change keeps earlier exports on their confirmed version. [R#335](https://github.com/mbelinkie/vera-research-video-clips/issues/335)              |
| Paid services · Transcripts                                                | Toggle source captions preference                                                                          | Same                        | Read-only checkbox with reason                                         | Versioned `PATCH /projects/:id/settings/source-captions`. [R#348](https://github.com/mbelinkie/vera-research-video-clips/issues/348)                                                           |
| Research & script · Keywords                                               | Quick add, add with details, edit, disable or restore keywords and phrases, approve or decline suggestions | Same                        | Read keywords, search, filter, sort and follow available source counts | Project `/keywords` and suggestion commands. Readers' list controls apply to the dialog or open filtered Sources. [R#1008](https://github.com/mbelinkie/vera-research-video-clips/issues/1008) |
| Paid services · Online transcription, Online translation, Narration voices | Choose who can start each service                                                                          | Same                        | Read the policy with reason                                            | Versioned policy write. [R#332](https://github.com/mbelinkie/vera-research-video-clips/issues/332)                                                                                             |
| Paid services · Monthly limit                                              | No limit, or an amount in dollars                                                                          | Same                        | Read the limit with reason                                             | Versioned `PUT /projects/:id/paid-service-limit`, in exact micros. [R#333](https://github.com/mbelinkie/vera-research-video-clips/issues/333). The spending totals are not shown here.         |
| Research & script · Narration pace                                         | Type a pace, or use the measured pace once a presenter recording has one                                   | Same                        | Read with reason                                                       | Authoring setting `narrationPace`                                                                                                                                                              |
| Video & audio · Still length                                               | Seconds, or Reset to default                                                                               | Same                        | Read with reason                                                       | Authoring setting `visualOnlyStillDurationMs`                                                                                                                                                  |
| Video & audio · Image motion                                               | Automatic, Resolve's own zoom, or none                                                                     | Same                        | Read with reason                                                       | Authoring setting `imageMotionDefault`                                                                                                                                                         |
| Video & audio · Background behind images                                   | Black, blurred copy, or a solid color                                                                      | Same                        | Read with reason                                                       | Authoring setting `imageBackground`                                                                                                                                                            |
| Video & audio · Hide black bars in footage                                 | On or off                                                                                                  | Same                        | Read with reason                                                       | Authoring setting `hideEncodedBars`                                                                                                                                                            |

The five Authoring settings have one owner. Research reads and saves them through
Authoring's own `/authoring/projects/:id/settings` behind the shared front door
and keeps no copy. A save names one setting, so only a newer change to that same
setting is a conflict; the card then shows the current value and the attempted
one. Where Research has no Authoring beside it (the Mac app, or a server without
the shared front door), the cards say to change them in Authoring. A project that
Authoring has not opened yet says to open it there once.

The signed-in Playwright spec uses the real web app, HTTPS browser-auth service
and a disposable synthetic catalog. The #735 cases open every section at both
sizes with all five project roles, exercise the live writes and reloads, check
role-specific controls and polite refusals, and follow the Delivery shortcut to
its focused card. Each card title is scrolled into view and checked for
visibility. Tests hold the project list refresh across rename, description and
Open to join saves to verify that Members and General share the returned
project version. A separate test holds membership verification during a project
switch and checks that General reads the latest description when it finishes.
Existing signed-in cases cover keyboard traversal and
return focus, delayed Members reads, stale member and captions changes,
description recovery and project switches, rights-basis replay and changes,
and the detailed keyword, suggestion and Sources flows. The functional
`members-long-roster.browser.mjs` and `members-find-refresh.browser.mjs` specs
exercise Members search, Show all and live roster changes. Search, filters,
shortcuts and dialog actions apply to the current view.

## Switched-off cards

The switched-off cards below match the settings entries in
[`unavailableControls`](../../design/fidelity/composition.json). **Images**
is a heading card, followed by Still length, Image motion and Background behind
images. All roles see the heading and the disabled cards. Producer action
buttons on Presenter image, Transitions, Wall of Text countdown, Drive uploads
and Render presets are omitted for readers. Four cards explicitly say
**Later**. Ticket states were checked in both repositories on 2026-12-30.
A shared feature ticket identifies the dependency or owner where its scope
covers the work. A closed backend ticket and the #735 placeholder do not
supply an owner for a Research card.

| Section · card                                  | Open owner or dependency                                                                                                                                                                           | Research status                                                    |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Research & script · Presenter image             | [TL#2261](https://github.com/mbelinkie/vera-script-to-timeline/issues/2261) delivered the image and its crops in Authoring. Choosing, uploading and framing it from Research needs its own ticket. | Shared dependency, disabled upload                                 |
| Research & script · B-roll cut warnings         | [TL#331](https://github.com/mbelinkie/vera-script-to-timeline/issues/331) owns warnings and range correction.                                                                                      | Later                                                              |
| Video & audio · Video format                    | [TL#2265](https://github.com/mbelinkie/vera-script-to-timeline/issues/2265) owns the shared format controls.                                                                                       | Shared dependency, disabled frame rate, resolution and sample rate |
| Video & audio · Narrator voice                  | [TL#1320](https://github.com/mbelinkie/vera-script-to-timeline/issues/1320) owns the voice and its sample.                                                                                         | Deferred paid narration, disabled voice and preview                |
| Video & audio · Transitions                     | [TL#1318](https://github.com/mbelinkie/vera-script-to-timeline/issues/1318) owns the transition library.                                                                                           | Shared dependency, disabled Resolve controls                       |
| Video & audio · Default transitions             | [TL#1318](https://github.com/mbelinkie/vera-script-to-timeline/issues/1318) owns the project defaults.                                                                                             | Shared dependency, disabled choices, durations and apply-all       |
| Video & audio · Graphics templates              | [TL#2264](https://github.com/mbelinkie/vera-script-to-timeline/issues/2264) owns template selection.                                                                                               | Shared dependency, disabled Resolve check and template selectors   |
| Video & audio · Add a template from a file      | [R#1065](https://github.com/mbelinkie/vera-research-video-clips/issues/1065) owns the pending Producer decision.                                                                                   | Later                                                              |
| Video & audio · Wall of Text countdown          | [TL#1323](https://github.com/mbelinkie/vera-script-to-timeline/issues/1323) delivered the project setting in Authoring. Choosing its folder from Research needs its own ticket.                    | Disabled folder chooser                                            |
| Video & audio · Grade and framing per recording | [TL#558](https://github.com/mbelinkie/vera-script-to-timeline/issues/558) owns recording ingest.                                                                                                   | Later                                                              |
| Video & audio · Color conversion                | R#1065 owns the pending Producer decision.                                                                                                                                                         | Later                                                              |
| Delivery · Drive uploads                        | No Research card ticket. [TL#2253](https://github.com/mbelinkie/vera-script-to-timeline/issues/2253) owns connecting the project account in Authoring.                                             | Shared dependency, disabled connection                             |
| Delivery · Render presets                       | [TL#1319](https://github.com/mbelinkie/vera-script-to-timeline/issues/1319) owns verified project presets and the Build choice.                                                                    | Shared dependency, disabled Resolve controls                       |

This inventory leaves #735 open for the remaining card work, Mac verification,
visual acceptance including the five Members pictures, and the description
history decision. Rename concurrency and stale keyword suggestion review are
tracked independently by [R#1034](https://github.com/mbelinkie/vera-research-video-clips/issues/1034)
and [R#1033](https://github.com/mbelinkie/vera-research-video-clips/issues/1033).
