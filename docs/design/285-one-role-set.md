# #285 — One VERA role set: authorization design (review candidate)

**Status:** design only; independent fresh Opus PASS on the exact commit is
mandatory before any product code. No implied approval from this document.
Source baseline: `102de819ffca752055ae8f91c3b28d8ff783c47a`, freshly fetched
origin/main. Authority: RS#285 released 2026-12-07, its added checks 3–6,
copied Producer-approved ONE-VERA-PROJECT section 4, Q3/Q8/Q9 as recorded in
the prep brief, and the five-phase conductor plan. The standalone conductor
document is not mounted in Linux and the public raw URL returned 404; the
ticket's verbatim section 4 and prep trace are the available source. Reviewer
should verify against the actual conductor document, including sections 3/11.
No dependency is added; TL#1256 is downstream.

## Closed permission matrix

A role is always the live stored project membership of the authenticated
registered user (exact user ID and external subject, not admission-disabled).
Never infer it from the UI label, platform capability, request or stale receipt.

| Capability                                                    | owner | administrator | editor | researcher | viewer | outsider |
| ------------------------------------------------------------- | ----- | ------------- | ------ | ---------- | ------ | -------- |
| R: read project, sources, Library, safe roster/settings       | yes   | yes           | yes    | yes        | yes    | no       |
| W: Research write, add/log/edit/hide Library items            | yes   | yes           | yes    | yes        | no     | no       |
| P: settings, shared project governance, member administration | yes   | yes           | no     | no         | no     | no       |
| O: transfer, delete, enabling open-to-join                    | yes   | no            | no     | no         | no     | no       |
| Import into target AND from source with W                     | yes   | yes           | yes    | yes        | no     | no       |
| Authoring script/checkpoint/preview (F2)                      | yes   | yes           | yes    | no         | no     | no       |
| Authoring read/comment (F2)                                   | yes   | yes           | yes    | yes        | yes    | no       |
| Authoring approve/release (F2)                                | yes   | yes           | no     | no         | no     | no       |

Producer is display label only for owner/administrator. Editor is no longer
an alias. Existing researchers remain researchers; no backfill. Existing
Research comments keep W for own create/edit/delete/follow and P for
moderation, plus ownership checks. Source discussion read-receipt is R
and posting W. Authoring's all-member comment policy is not a change to
Research comments. Existing read gates on Research integration endpoints
including build snapshot creation are preserved (F2 owns authoring changes).
Search of sources is R where currently a read; preflight or lookup that
adds sources is W. Personal resources and platform/worker/lease checks are
orthogonal; a project role never grants paid access or a worker identity.

## One membership decision, one lock boundary

Current `packages/auth/src/index.ts` allows administrator only
manage_researchers/manage_project; requireProjectRoleAssignment tests only
proposed administrator/researcher. Replace with closed role matrix and
operation-aware decision (operation, actor stored role or none, target current
role or none, proposed role or none, trusted context). Keep compatibility
permission names only as aliases to P if callers need them; do not use P
as a substitute for O. Exhaustively test all current/proposed role pairs.

- Invite and withdraw: current actor P, proposed/immutable invite role one of
  administrator/editor/researcher/viewer, no owner target; creating requires
  no existing membership, no self-target. Withdraw requires same project,
  pending invitation, version. Do not use proposed role to decide who can
  act. Both Producers may manage every nonowner role, including each other.
- Accept: special authority is authenticated bound eligible invitee consuming
  an immutable pending invitation, not a member granting themselves a role.
  Re-read current inviter membership/identity and admission under project
  lock; require inviter P for acceptance, and target not already member.
  Reject/expire remains possible for bound invitee even if inviter lost P.
  Preserve existing pending rows, fail stale unauthorized pending acceptance
  without granting; a current Producer can withdraw/reissue. No caller role.
- Change/remove: P, current target exists and is not owner, proposed role
  assignable (or none for remove). Reject proposed owner even from owner.
  Versioned compare-and-swap, no owner demotion/removal through any ordinary
  path. Permit nonowner self-demotion/removal only consistently in both API
  families: response must not depend on post-removal project access. For
  governance response snapshot, construct from transaction's authorized
  project state rather than querying as removed user; use receipt scoped to
  actor and command, never a new roster disclosure after removal. Reviewer
  should confirm this treatment versus explicit leave workflow.
- Transfer: O, different existing target role exactly administrator, validate
  both member versions (and project version where supplied). One transaction:
  demote old owner to administrator then promote target to owner with row
  count checks and version bumps. No transient second owner, rollback restores
  prior owner if second update fails. Partial unique index enforces at most
  one; transaction ensures exactly one. No transfer to Editor/Researcher/Viewer,
  no self-transfer and no claim ownership.
- Join: explicit exception for registered eligible nonmember on shared
  open_to_join project; only researcher, never caller role. Reuse revoked
  version floor. Creation owner bootstrap is not a sharing admission.

Catalog centralizes these decisions; API may preflight but never substitutes
for locked authority. Generalize `memberWrite` (index.ts ~19566) to
typed callback result and operation context. Transaction connection affinity
is mandatory. Lock project first FOR UPDATE, then resolve locked actor/target
and invitation rows (consistent order; sort multi-member locks by user ID);
verify current registered identity, roles and target/version. For acceptance
look up invitation project by ID + invitee to choose lock, re-read under lock.
For email resolve under same transaction and verified email registry SHARE
lock; exact normalized, unique fresh association; two matches including one
stale is ambiguous. Preserve attempt limiter (10/10 minutes per actor,
bounded map), generic refusal, no disclosure or account creation. Lock target
user/admission state before grant. Audit and receipt commit with writes.
No nested independent transaction. Other policy-sensitive writes retain
membership share locks through dependent write; no authorization cache.
Cross-project import, when implemented, locks both projects in deterministic
order and checks W in each; no source-ID guessing.

### Admission, receipts and versions

Use existing invitation table; no second admission store. Both handle
and verified-email endpoints call one pending helper. Email API returns
201 invitation receipt, strict role/idempotencyKey/expiresInDays (existing
1–30 day limit, default 7), not 204 immediate membership. Existing target
and duplicate role conflicts remain; duplicate same role returns existing
pending receipt without changing expiry. Expire stale pending row before
new insert. Personal first invitation atomically converts to shared +
invitation_only, project version bump and conversion event in same
transaction as invitation + receipt; failed invite leaves personal/private.
No caller-selected visibility in conversion. Direct public POST /members
by ID is retired with explicit 410 after valid authentication/shape; no
exported ordinary actor direct grant; fixture-only SQL or accept helper
for test seeding. Existing PATCH/DELETE/transfer compatibility paths remain
but route to same decision and locked mutation, preserve response contracts.

Keep actor+idempotency key uniqueness, project/command/request hash identity,
stored response, and version conflicts. Recheck current actor authority
before Producer replay and invitee identity before decision replay; old
receipt is historical response, not current authorization. Acceptance replay
after removal may return its own immutable receipt but never regrant; no
resurrection on revoke/expiry/disabled user. Old open-action receipts cannot
authorize a new open action. Ensure stale receipts do not leak private data
or silently renew invitations. Reuse `revoked_project_member_versions`
(max prior version on removal, next version on regrant); no version reset
on acceptance/self-join. Preserve existing historical receipt schemas and
migration rows. Governance project version and audit events are preserved;
new mutation uses same semantics across families where compatible.

Create personal/private or shared/invitation_only only, enforced in schema
AND catalog (no direct-call bypass). Convert only to invitation_only.
Both Producers may close sharing; only actual owner may enable open_to_join
through explicit set_visibility with true confirmation field and warning
“Anyone registered who joins can read this project's script.” Reject false,
missing, or wrong type for enable and any create/convert-open request.
Existing open projects left intact until F6 cutover; no new implicit open.
Discovery gives bounded existing open project metadata only, not project read.

### Membership writer inventory (catalog index.ts at baseline)

| Current writer / SQL anchor                                  | Current behavior                                                                          | Required disposition                                                              |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| createProject ~3111/3151                                     | inserts project + owner, permits open                                                     | registered actor, atomic owner bootstrap, safe default                            |
| listMyProjectInvitations / listProjectInvitations ~6776/6802 | expire pending rows while listing                                                         | keep expiry scoped; project list P, personal inbox bound actor                    |
| createProjectInvitation ~6816/6901                           | pre-lock role check, handle, shared only                                                  | locked decision and pending helper, atomic personal conversion                    |
| decideProjectInvitation ~6934/6990/6998                      | invitee, direct version 1 insert ON CONFLICT DO NOTHING                                   | locked accept branch and shared versioned grant, conflict not ignored             |
| revokeProjectInvitation ~7029/7090                           | proposed-role check pre/post invitation lock                                              | project-first P and immutable invitation target                                   |
| joinOpenProject ~7121/7159                                   | shared/open, insert researcher v1                                                         | explicit open guard + shared grant and replay discipline                          |
| updateProjectGovernance ~7188/7286/7292/7326/7332            | owner-only convert/visibility; transfer any nonviewer; bare delete; role assignment split | same decision and swap/revoke helpers, both Producers settings except open enable |
| addMemberByVerifiedEmail ~7424                               | owner-era immediate grant, email lock                                                     | pending helper, preserve registry/limiter                                         |
| addMember ~7452                                              | public direct grant, prelock role check                                                   | retire ordinary callable path, fixture-only seed                                  |
| grantMember ~7492/7535                                       | checks disabled, project kind, existing, revoked version                                  | internal insertion for accepted invite/open join/approved operator only           |
| changeMemberRole ~7542/7571                                  | legacy memberWrite, alias, owner count                                                    | shared ordinary target decision, CAS                                              |
| removeMember ~7579/7625                                      | legacy memberWrite/owner check                                                            | shared decision and revokeMemberRow                                               |
| revokeMemberRow ~7608                                        | revoked version UPSERT and versioned DELETE                                               | common removal helper, require CAS count                                          |
| transferOwnership ~7630/7667/7677                            | owner/versions, no target role gate                                                       | same O/administrator swap as governance                                           |
| changePilotPerson ~1330                                      | local operator direct grant/revoke, account clock                                         | explicit privileged boundary below                                                |

The above matches all non-test non-migration INSERT/UPDATE/DELETE on
project_members/project_invitations found by case-insensitive source search.
Historical migration statements are not runtime admission paths.

**Review decision required (operator):** preserve closed #280's distinct
local-only operator provisioning semantics, as explicitly approved one-step
account provision/removal, not a normal public project invitation. This is
an exception to the literal “every admission” rule and must receive explicit
independent design adjudication, not silently assume approval. Current
pilotPeopleProjects/Roster/State/changePilotPerson (~1195–1402) require actual
owner's external subject, selected shared project, Cognito subject, target
not owner or administrator anywhere, no live pending invitation, revision
including admission generation/revoked version; remove only if no other
memberships. Preserve those stronger gates; do not grant administrator global
account authority. Share target-role/owner invariant and grant/revoke helpers,
remove alias, role set limited editor/researcher/viewer. If reviewer rejects
exception, change operator provisioning to pending invitation atomically and
adapt operator status/acceptance without touching actual accounts. Verify
local runner/CLI boundary and no public route or platform impersonation.
No actual Access/Cognito operations.

## Research route and catalog changes

See exhaustive baseline route inventory below. R/W/P/O definitions are
above; A = registered self/account with own-resource checks, S = special
workflow authority (explicit notes, not granted by role alone), X = retired.
A route's positive fixture must satisfy the non-role guards; forbidden actors
must not alter rows, emit objects, spend, or leak metadata. GET is not
automatically R (manual timed review endpoints currently require W).
Existing additional constraints remain: object existence/project binding,
creator/author, moderation, local-file and source type, worker identity/lease,
provider policy, quotas, admission, version/receipt. A role permission alone
never implies access to an unrelated resource.

- Settings: change shared export preset creation/revision/default from W to P;
  keep read/preview/availability R and personal preset operations A.
  Local processing/source captions/paid policy, keyword definitions, aliases,
  approval/rescan, video governance/priority/triage and hosted approval are P
  as current catalog. Suggestions/withdraw and explicit per-video scan W;
  lease operations W + lease. Retain owner-specific local automatic submission
  filter (`producerSubmission` ~947, ~13352/13386/13439) for owner-supplied
  automatic Mac processing: it selects the actual owner who added the source,
  not a generic role right to transcribe. Reviewer to confirm against current
  hosted queue policy; do not broaden provider or owner-local spending.
- `project-library.ts` write() ~800 locks member FOR SHARE, requires W.
  `setItemHidden` ~1984 currently explicit P, change to W (Library item hide
  required); preserve transactional idempotency/target checks. `updateSource`
  ~887 has separate P gate for source-wide hide; retain per separate source
  governance decision, normal edit W. `repairLocalVideoDisplayDimensions`
  ~984 remains P for verified geometry repair. DeleteQuote is scoped existing
  quote deletion, not project deletion. Source discussion and reference picture
  routes retain their distinct own/object predicates.
- `listProjectMembers` ~6683 gives safe summaries to all and extra details
  only owner. Make safe name/handle/role roster readable by all and detailed
  email restricted to P; `listMembers` ~7388 owner-only legacy roster must
  follow same policy without exposing arbitrary verified-email lookup.
  Q8 settings read R. Project invitation management list P; own inbox A.
- SQL explicit W role sets missing editor: claimProjectKeywordScan ~8066,
  getProjectKeywordScanInput ~8136, createProjectKeywordScanArtifactUpload
  ~8245, worklist claim/review ~10569/11100/11145 and transcription claim
  ~13436. Add editor to W lists, retain existing owner/admin-only branches,
  lease/processing origin/worker ID and attempt. `listProjects(writableOnly)`
  ~3224 and ~12116 already include editor. Audit all direct lists and
  authorization helpers, including paid-service-policy/store, language
  services and limit stores. Paid narration policy distinguishes editor and
  researcher intentionally; do not replace with generic W. Keep platform
  capability checks separate. `authorize`/authorizeLocked type should
  include P/O semantics where needed, not trust callers' role.
- Authoring bridge routes remain compatible; F2 handles shared DB role mapping
  owner/admin -> producer, researcher distinct, generation and live delivery.
  F3 handles rename/archive/delete project, none of which should be invented
  here; #290/#291 cross-project search/import forthcoming. F6 cutover resets
  existing visibility and lists researchers for manual promotion.
- Browser: project-members-panel.tsx, project-governance.tsx, workspace-shell.tsx,
  hosted-main.tsx and browser-api consumers must use stored roles, four
  labels, pending receipt (no success claim of immediate access), no old
  Editor alias, both Producers' controls, only owner transfer/open confirm;
  target transfer list administrators only. Preserve visual locks and no new
  screen/re-lift. Update strict response contracts, historical receipt parser
  and fixtures; UI gates not security authority.

## Migration reservation and forward proof

Fresh main highest `0079_project_keyword_settings.sql` (not prep's stale
0074). Public GitHub REST open PR list and per-PR changed-file list (all
six PRs below returned fewer than 100 files, no further pages) checked:

| PR   | Head                                     | Cloud migration reservation                                              |
| ---- | ---------------------------------------- | ------------------------------------------------------------------------ |
| #437 | 62f1584ec77c120830dd15964089d2fd1381c5ea | none                                                                     |
| #436 | 8fd16d78646a6d74fd7bfb7dfa981588cae38d3e | none                                                                     |
| #435 | 41f3487549026ef405b1a7fcacee4e21b93bf951 | 0080_pilot_transcription_queue.sql, 0081_pilot_queue_cancel_commands.sql |
| #394 | eeecdb7723e0effe4b71e34efaf4dbc89cebf5c3 | none                                                                     |
| #386 | e04a918ac9cf42760637642189e758ad0f889b44 | 0072_project_paid_service_limits.sql                                     |
| #376 | 375b84436ff27fb5ecd14973c5213c0e5596ff77 | 0077_concurrent_editor_attribution.sql                                   |

Reserve `0082_one_vera_project_roles.sql`; recheck open PRs and in-flight
local reservations before implementation and final integration. Do not reuse
another ticket's number or edit historical files. 0027 previously converted
editor to researcher and installed project_members_role_check plus
project_owner_once partial unique index. 0040 creates inline invitation role
CHECK (verify name via pg_constraint), one pending target partial index,
receipt and audit tables. New forward-only transaction drops/readds just
the two role CHECK constraints, members allow owner/administrator/editor/
researcher/viewer, invitations four assignable roles (never owner). No UPDATE,
no backfill, no visibility reset, no pending loss. Preserve FK, indexes,
all versions, receipts, and audit. Check embedded migration runner ordering
and counts, apply empty and prior schema fixture with all existing stored
roles, pending/accepted/rejected/revoked/expired invitations, revoked versions
and audit/receipt snapshots. Verify exact stored values before/after; negative
invalid roles, second owner, owner invite, duplicate pending rejected.
Real disposable PostgreSQL fixture plus PGlite migration tests; never real DB.

## Test plan and gates

1. Independent Opus reviews exact design SHA against plan, actual route
   manifest and direct writers, explicitly resolves operator/source-hide/
   local-queue/Research-comment and self-removal response assumptions.
   No product changes until recorded PASS or reviewed fixes.
2. Red-first contract/auth tests: all five stored roles, four assignable
   roles, no owner or unknown assignment, complete actor/current/proposed
   pairs, safe defaults and strict confirmation. Migration unit + prior-schema
   and fresh fixtures; preserve old records and index.
3. Red-first catalog/API real fixture: owner signed out, administrator invites
   researcher and editor via handle/email, pending shows no membership until
   bound invitee accepts, settings mutation, remove editor; verify invited
   editor stored distinctly. Both Producers manage all nonowners; reject
   administrator (or owner through ordinary paths) remove/demote owner,
   owner-only transfer/delete/open, transfer to every nonadmin target and self;
   successful owner-to-admin swap leaves two Producers, exactly one owner.
   Project delete is F3 contract, not test an imaginary route.
   Test personal conversion success and rollback, wrong/expired/ambiguous
   email, limiter, duplicate pending, wrong project, stale actor/target/version,
   revoked/rejected/expired/wrong invitee, disabled account, inviter loses
   authority, replay after remove, open default/confirmation/close/rejoin,
   direct user-ID refusal, old-version CAS after regrant, no unintended
   receipt/audit on failure. Test local operator exception or pending variant
   per reviewer and verify ordinary admin cannot use it.
4. Parameterized Fastify injection for each role plus outsider and mismatched
   actor identity; independent explicit R/W/P/O expectations from this
   design, not policy functions. Use valid request/fixture, expected status
   plus positive control, no 400/schema/missing fixture as denial proof.
   Include registered modules and indirect job/upload paths, separate
   account/platform/worker/lease cases, all governance action variants,
   source hide vs item hide, own vs other's comments, paid grants independent,
   project isolation, both sides of import when implemented. Verify unchanged
   data, versions, audit, objects and spend on denial. Guard route manifest
   against drift via actual Fastify registered route list (including conditional
   registration configs); compare each fixture route/method, no unclassified
   additions. Catalog direct invocation must be equally safe.
5. Real PostgreSQL two-connection races with controlled barriers: invite vs
   actor demotion/removal, accept vs revoke/transfer/disable, simultaneous
   invites/personal conversion, duplicate acceptance/regrant, simultaneous
   ownership transfers, email reassociation during invite. Assert no stale
   authority, exactly one owner, no duplicate member/pending, receipt
   integrity, transaction rollback. Verify prior schema migration on actual PG.
   Reversible isolated mutation tests for actor/target owner protection,
   transfer target guard, invitee/version/state/inviter/admission, direct
   grant, open confirmation, atomic conversion, regrant version, email
   freshness, editor/viewer gates, paid/lease boundaries. Require red and
   restore before proceeding; no production state.
6. Final phase only: synthetic separate-session UI acceptance and isolated
   Mac restore drill per docs/operations/mac-pilot-data.md (manifest/hashes,
   roles/pending/invariants after restore; no real data). Exact clean SHA,
   unchanged npm run check via managed Linux slot, preserve terminal
   evidence. If Mac unavailable hand off READY_FOR_MAC_CHECK exact SHA.
   Independent tier H Opus review + one fix check before merge; no deployment.

## Baseline HTTP route inventory (app.ts)

Lines are at the pinned main SHA. S routes preserve their existing identity, token, worker, or lease authority; project claims require W where project-scoped. A includes public health or maintenance where existing configuration allows it. Conditional routes must be exercised with their real registration enabled. Catalog call column records direct calls; transitive paths described above.

| Line | Method / route | Expected policy | Direct catalog calls / boundary |
| --- | --- | --- | --- | --- |
| 409 | `GET /health` | A (health/maintenance) | handler/service boundary |
| 492 | `GET /__maintenance/status` | A (health/maintenance) | handler/service boundary |
| 507 | `PUT /__objects/:token` | S (signed upload) | handler/service boundary |
| 540 | `GET /__objects/:token` | S (signed object + membership) | getOwnMembership |
| 576 | `GET /api/session` | A | handler/service boundary |
| 581 | `POST /api/session/register` | A | registerUser |
| 648 | `GET /api/language-service-providers` | A | handler/service boundary |
| 653 | `GET /api/account/cloud-provider-access` | A | handler/service boundary |
| 657 | `GET /api/account/cloud-provider-preferences` | A | handler/service boundary |
| 663 | `PUT /api/account/cloud-provider-preferences/:service` | A | handler/service boundary |
| 676 | `DELETE /api/account/cloud-provider-preferences/:service` | A | handler/service boundary |
| 691 | `POST /api/account/cloud-provider-requests` | A | handler/service boundary |
| 699 | `POST /api/account/cloud-provider-access/:requestId/withdraw` | A | handler/service boundary |
| 711 | `POST /api/account/cloud-provider-launch-grants` | A | handler/service boundary |
| 722 | `DELETE /api/account/cloud-provider-launch-grants/:grantId` | A | handler/service boundary |
| 735 | `GET /api/admin/language-service-providers` | S (platform) | handler/service boundary |
| 740 | `POST /api/admin/language-service-providers/:providerId/state` | S (platform) | handler/service boundary |
| 753 | `POST /api/admin/language-service-providers/:providerId/configuration` | S (platform) | handler/service boundary |
| 766 | `GET /api/admin/cloud-provider-requests` | S (platform) | handler/service boundary |
| 771 | `POST /api/admin/cloud-provider-requests/:requestId/decision` | S (platform) | handler/service boundary |
| 784 | `GET /api/admin/cloud-provider-usage` | S (platform) | handler/service boundary |
| 789 | `GET /api/admin/local-model-sources` | S (platform) | handler/service boundary |
| 794 | `POST /api/admin/local-model-sources/:sourceId/state` | S (platform) | handler/service boundary |
| 807 | `POST /api/admin/local-model-sources/:sourceId/refresh` | S (platform) | handler/service boundary |
| 821 | `GET /api/admin/local-model-candidates` | S (platform) | handler/service boundary |
| 826 | `GET /api/admin/local-model-versions` | S (platform) | handler/service boundary |
| 831 | `POST /api/admin/local-model-candidates/:candidateId/evaluate` | S (platform) | handler/service boundary |
| 847 | `POST /api/admin/local-model-versions/:versionId/availability` | S (platform) | handler/service boundary |
| 862 | `GET /api/local-model-catalog` | A | handler/service boundary |
| 869 | `GET /api/local-model-catalog/:releaseId/versions/:versionId/download` | A | handler/service boundary |
| 892 | `GET /api/local-model-catalog/:releaseId/versions/:versionId/artifact` | A | handler/service boundary |
| 928 | `PUT /api/export-workers/self` | A+S | registerExportWorker |
| 935 | `POST /api/export-workers/self/heartbeat` | A+S | heartbeatExportWorker |
| 942 | `POST /api/export-workers/self/revoke` | A+S | revokeExportWorker |
| 950 | `POST /api/export-deliveries/claim` | S | claimLoggedExportDelivery |
| 957 | `POST /api/export-deliveries/accept` | S | acceptLoggedExportDelivery |
| 964 | `POST /api/export-deliveries/execution/start` | S | startLoggedExportExecution |
| 971 | `POST /api/export-deliveries/execution/heartbeat` | S | heartbeatLoggedExportExecution |
| 978 | `GET /api/projects/:projectId/export-requests/:requestId/progress` | R | getLoggedExportProgress |
| 992 | `POST /api/projects/:projectId/clips/:clipId/artifact-versions/:artifactVersionId/compatibility` | R | resolveArtifactVersionCompatibility |
| 1021 | `POST /api/projects/:projectId/keyword-suggestions/:suggestionId/withdraw` | W | withdrawProjectKeywordSuggestion |
| 1035 | `PATCH /api/projects/:projectId/keywords/:keywordId` | P | updateProjectKeyword |
| 1047 | `PATCH /api/projects/:projectId/keywords/:keywordId/aliases/:aliasId` | P | updateProjectKeywordAlias |
| 1062 | `GET /api/projects/:projectId/bookmarks` | R | listProjectBookmarks |
| 1071 | `POST /api/projects/:projectId/bookmarks` | W | createProjectBookmark |
| 1080 | `PATCH /api/projects/:projectId/bookmarks/:bookmarkId` | W | updateProjectBookmark |
| 1095 | `POST /api/projects/:projectId/bookmarks/:bookmarkId/archive` | W | archiveProjectBookmark |
| 1110 | `POST /api/projects/:projectId/bookmarks/:bookmarkId/restore` | W | restoreProjectBookmark |
| 1125 | `PATCH /api/projects/:projectId/worklist/triage` | P | updateProjectVideoTriage |
| 1134 | `GET /api/projects/:projectId/activity` | R | listProjectVideoActivity |
| 1143 | `PATCH /api/projects/:projectId/activity/seen` | R | markProjectVideoActivitySeen |
| 1152 | `POST /api/export-deliveries/reconcile-success` | S | reconcileLoggedExportSuccess |
| 1159 | `POST /api/export-deliveries/reconcile-failure` | S | reconcileLoggedExportFailure |
| 1166 | `POST /api/export-deliveries/reconcile-canceled` | S | reconcileLoggedExportCanceled |
| 1173 | `POST /api/projects/:projectId/export-requests/:requestId/cancel` | W | cancelLoggedExport |
| 1188 | `POST /api/projects/:projectId/export-requests/:requestId/retry` | W | retryLoggedExport |
| 1203 | `GET /api/session/profile` | A | getCurrentUser |
| 1214 | `PATCH /api/session/profile` | A | updateSessionProfile |
| 1232 | `GET /api/export-presets` | A | listPersonalExportPresets |
| 1236 | `POST /api/export-settings/preview` | A | previewPersonalExportSettings |
| 1243 | `POST /api/export-presets` | A | createPersonalExportPreset |
| 1251 | `PATCH /api/export-presets` | A | revisePersonalExportPreset |
| 1258 | `GET /api/export-presets/default` | A | getPersonalExportPresetDefault |
| 1267 | `PUT /api/export-presets/default` | A | setPersonalExportPresetDefault |
| 1276 | `GET /api/projects` | A | listProjects |
| 1280 | `GET /api/account/paid-services` | A | getAccountPaidServices |
| 1284 | `GET /api/projects/:projectId/paid-services` | R | getProjectPaidServices |
| 1290 | `PUT /api/projects/:projectId/paid-services/:service` | P | updateProjectPaidService |
| 1308 | `POST /api/projects` | A (owner bootstrap) | createProject |
| 1316 | `GET /api/projects/discover` | A (open discovery) | discoverOpenProjects |
| 1320 | `GET /api/project-invitations` | A (bound invitee) | listMyProjectInvitations |
| 1324 | `PATCH /api/project-invitations/:invitationId` | S | decideProjectInvitation |
| 1333 | `POST /api/projects/:projectId/join` | S | joinOpenProject |
| 1342 | `GET /api/projects/:projectId/members` | R (P detail) | listProjectMembers |
| 1347 | `GET /api/projects/:projectId/governance-events` | R | listGovernanceEvents |
| 1352 | `POST /api/projects/:projectId/invitations` | P | createProjectInvitation |
| 1362 | `GET /api/projects/:projectId/invitations` | P | listProjectInvitations |
| 1370 | `DELETE /api/projects/:projectId/invitations/:invitationId` | P | revokeProjectInvitation |
| 1385 | `PATCH /api/projects/:projectId/governance` | P/O | updateProjectGovernance |
| 1394 | `GET /api/projects/:projectId/export-presets` | R | listProjectExportPresets |
| 1402 | `POST /api/projects/:projectId/export-settings/preview` | R | previewProjectExportSettings |
| 1414 | `POST /api/projects/:projectId/export-workers/availability` | R | compatibleExportWorkerAvailability |
| 1426 | `POST /api/projects/:projectId/export-presets` | P | createProjectExportPreset |
| 1439 | `PATCH /api/projects/:projectId/export-presets` | P | reviseProjectExportPreset |
| 1448 | `GET /api/projects/:projectId/export-presets/default` | R | getProjectExportPresetDefault |
| 1462 | `PUT /api/projects/:projectId/export-presets/default` | P | setProjectExportPresetDefault |
| 1497 | `POST /api/projects/:projectId/members/by-email` | P | addMemberByVerifiedEmail |
| 1522 | `GET /api/projects/:projectId/my-membership` | R (own) | getOwnMembership |
| 1531 | `POST /api/projects/:projectId/members` | X | addMember |
| 1547 | `PATCH /api/projects/:projectId/members/:userId` | P | changeMemberRole |
| 1565 | `DELETE /api/projects/:projectId/members/:userId` | P | removeMember |
| 1584 | `POST /api/projects/:projectId/members/transfer` | O | transferOwnership |
| 1600 | `POST /api/projects/:projectId/videos` | W | addVideo |
| 1635 | `GET /api/projects/:projectId/videos` | R | listVideos |
| 1640 | `GET /api/projects/:projectId/source-capabilities` | R | getProject |
| 1651 | `POST /api/projects/:projectId/source-search` | R | getProject |
| 1707 | `GET /api/projects/:projectId/worklist` | R | listProjectVideoWorklist |
| 1716 | `GET /api/projects/:projectId/local-processing` | R | getProjectLocalProcessingStatus |
| 1724 | `PATCH /api/projects/:projectId/local-processing` | P | updateProjectLocalProcessing |
| 1733 | `GET /api/projects/:projectId/settings/source-captions` | R | getProjectSourceCaptions |
| 1744 | `PATCH /api/projects/:projectId/settings/source-captions` | P | updateProjectSourceCaptions |
| 1756 | `GET /api/projects/:projectId/keywords` | R | listProjectKeywords |
| 1761 | `POST /api/projects/:projectId/keywords` | P | createProjectKeyword |
| 1771 | `POST /api/projects/:projectId/keywords/rescan` | P | rescanProjectKeywords |
| 1780 | `POST /api/projects/:projectId/keyword-suggestions` | W | suggestProjectKeyword |
| 1789 | `POST /api/projects/:projectId/keyword-suggestions/:suggestionId/review` | P | reviewProjectKeywordSuggestion |
| 1803 | `GET /api/projects/:projectId/worklist/:videoId/keyword-scan` | R | getProjectKeywordScanSummary |
| 1817 | `POST /api/projects/:projectId/worklist/:videoId/keyword-scan` | W | scheduleProjectKeywordScan |
| 1831 | `POST /api/projects/:projectId/keyword-scans/claim` | W+S | claimProjectKeywordScan |
| 1844 | `POST /api/keyword-scans/claim` | S | claimProjectKeywordScan |
| 1853 | `POST /api/projects/:projectId/keyword-scans/:scanId/input` | W+S | getProjectKeywordScanInput |
| 1868 | `POST /api/projects/:projectId/keyword-scans/:scanId/heartbeat` | W+S | heartbeatProjectKeywordScan |
| 1883 | `POST /api/projects/:projectId/keyword-scans/:scanId/finalize` | W+S | finalizeProjectKeywordScan |
| 1898 | `POST /api/projects/:projectId/keyword-scans/:scanId/artifact-upload` | W+S | createProjectKeywordScanArtifactUpload |
| 1913 | `GET /api/projects/:projectId/keyword-scans/:scanId/artifact-download` | R+S | getProjectKeywordScanArtifactDownload |
| 1927 | `POST /api/projects/:projectId/keyword-scans/:scanId/fail` | W+S | failProjectKeywordScan |
| 1942 | `PATCH /api/projects/:projectId/worklist/:videoId/flag` | W | updateOwnProjectVideoFlag |
| 1957 | `POST /api/projects/:projectId/worklist/:videoId/claim` | W | updateProjectVideoClaim |
| 1972 | `PATCH /api/projects/:projectId/worklist/priority` | P | bulkUpdateProjectVideoPriority |
| 1981 | `PATCH /api/projects/:projectId/worklist/:videoId/governance` | P | updateProjectVideoGovernance |
| 1996 | `POST /api/projects/:projectId/worklist/:videoId/review` | W/P | updateProjectVideoReview |
| 2011 | `GET /api/projects/:projectId/videos/:videoId/language-gate` | R | getProjectVideoLanguageGate |
| 2025 | `POST /api/projects/:projectId/videos/:videoId/language-decisions` | W | confirmProjectVideoLanguageDecision |
| 2040 | `POST /api/projects/:projectId/videos/:videoId/derived-translations/lookup` | R | getDerivedTranslation |
| 2068 | `POST /api/projects/:projectId/videos/:videoId/derived-translations/resolve` | W | getDerivedTranslation, requestDerivedTranslation |
| 2100 | `POST /api/projects/:projectId/videos/:videoId/derived-translations/publish` | W | authorizeSourceWrite, publishDerivedTranslation |
| 2158 | `POST /api/projects/:projectId/sources` | W | createSource |
| 2168 | `GET /api/projects/:projectId/sources` | R | listSources |
| 2177 | `GET /api/projects/:projectId/source-counts` | R | sourceCounts |
| 2184 | `GET /api/projects/:projectId/item-count` | R | itemCount |
| 2191 | `GET /api/projects/:projectId/sources/:sourceId/youtube-details` | R | youtubeSourceDetails |
| 2206 | `GET /api/projects/:projectId/sources/:sourceId/comments` | R | videoComments |
| 2231 | `GET /api/projects/:projectId/source-discussion-counts` | R | sourceDiscussionCounts |
| 2247 | `GET /api/projects/:projectId/sources/:sourceId/discussion` | R | sourceDiscussion |
| 2268 | `POST /api/projects/:projectId/sources/:sourceId/discussion` | W | addSourceDiscussionComment |
| 2284 | `POST /api/projects/:projectId/sources/:sourceId/discussion/read` | R | readSourceDiscussionComments |
| 2299 | `GET /api/projects/:projectId/sources/:sourceId` | R | getSource |
| 2310 | `PATCH /api/projects/:projectId/sources/:sourceId` | W/P | updateSource |
| 2322 | `POST /api/projects/:projectId/items` | W | createItem, createTranscriptClip |
| 2341 | `GET /api/projects/:projectId/items` | R | listItems |
| 2350 | `GET /api/projects/:projectId/items/:itemId` | R | getItem |
| 2359 | `PATCH /api/projects/:projectId/items/:itemId` | W | updateItem |
| 2369 | `PUT /api/projects/:projectId/items/:itemId/hidden` | W | setItemHidden |
| 2379 | `DELETE /api/projects/:projectId/items/:itemId` | W | deleteQuote |
| 2396 | `POST /api/projects/:projectId/clips` | W | createClipCandidate |
| 2406 | `POST /api/projects/:projectId/clips/hosted` | W | createHostedClipCandidate |
| 2416 | `GET /api/projects/:projectId/clips` | R | listClipCandidates |
| 2421 | `GET /api/projects/:projectId/clip-library` | R | listClipLibrary |
| 2430 | `GET /api/projects/:projectId/clips.csv` | R | exportClipCandidatesCsv |
| 2446 | `GET /api/projects/:projectId/clip-comments.csv` | R | exportClipCommentsCsv |
| 2464 | `GET /api/projects/:projectId/clip-tags` | R | listProjectClipTags |
| 2469 | `GET /api/projects/:projectId/clips/:clipId` | R | getClipCandidate |
| 2478 | `GET /api/projects/:projectId/clips/:clipId/comments` | R | listClipComments |
| 2493 | `GET /api/projects/:projectId/clips/:clipId/comments/:commentId` | R | readClipComment |
| 2507 | `POST /api/projects/:projectId/clips/:clipId/comments` | W | createClipComment |
| 2523 | `PUT /api/projects/:projectId/clips/:clipId/follow` | W | updateClipFollow |
| 2533 | `GET /api/activity/clip-comments` | A | listClipCommentNotices |
| 2537 | `GET /api/notifications` | A | listNotificationFeed |
| 2544 | `PATCH /api/activity/clip-comments/:noticeId/seen` | A | markClipCommentNoticeSeen |
| 2553 | `GET /api/authoring/projects/:projectId/clips` | R | listClipLibrary |
| 2562 | `GET /api/authoring/projects/:projectId/clips/:clipId/comments` | R | listClipComments |
| 2577 | `POST /api/authoring/projects/:projectId/build-snapshots` | R+S | createAuthoringBuildSnapshot |
| 2590 | `PATCH /api/projects/:projectId/clips/:clipId/comments/:commentId` | W | updateClipComment |
| 2605 | `DELETE /api/projects/:projectId/clips/:clipId/comments/:commentId` | W | deleteOwnClipComment |
| 2620 | `POST /api/projects/:projectId/clips/:clipId/comments/:commentId/moderate` | P | moderateClipComment |
| 2635 | `GET /api/projects/:projectId/clips/:clipId/artifact-versions` | R | listArtifactVersionHistory |
| 2650 | `GET /api/projects/:projectId/clips/:clipId/artifact-versions/:artifactVersionId` | R | getArtifactVersion |
| 2669 | `PATCH /api/projects/:projectId/clips/:clipId` | W | updateClipCandidate |
| 2679 | `POST /api/projects/:projectId/clips/:clipId/exports` | W | createClipExport |
| 2695 | `POST /api/projects/:projectId/clips/:clipId/artifact-versions/:artifactVersionId/reexport` | W | reexportArtifactVersion |
| 2716 | `POST /api/projects/:projectId/export-batches` | W | createLoggedExportBatch |
| 2729 | `GET /api/projects/:projectId/export-batches` | R | listLoggedExportBatches |
| 2737 | `GET /api/projects/:projectId/export-batches/:batchId` | R | getLoggedExportBatch |
| 2752 | `POST /api/projects/:projectId/videos/resolve` | W | addVideo |
| 2785 | `POST /api/projects/:projectId/videos/preflight` | W | handler/service boundary |
| 2803 | `POST /api/projects/:projectId/transcription-batches` | W | createTranscriptionBatch |
| 2868 | `GET /api/projects/:projectId/transcription-batches` | R | listTranscriptionBatches |
| 2876 | `GET /api/projects/:projectId/transcription-batches/:batchId` | R | getTranscriptionBatch |
| 2890 | `GET /api/projects/:projectId/review-inbox` | R | listReviewInbox |
| 2895 | `PATCH /api/projects/:projectId/review-inbox/:itemId` | W | updateReviewStatus |
| 2910 | `POST /api/projects/:projectId/transcription-batches/:batchId/items/:itemId/cancel` | W | cancelTranscriptionBatchItem |
| 2926 | `POST /api/projects/:projectId/transcription-batches/:batchId/items/:itemId/retry` | W | retryTranscriptionBatchItem |
| 2942 | `POST /api/projects/:projectId/transcription-batches/:batchId/control` | W | controlTranscriptionBatch |
| 2957 | `POST /api/projects/:projectId/transcription-batches/:batchId/archive` | W | archiveTranscriptionBatch |
| 2972 | `POST /api/projects/:projectId/transcription-batches/:batchId/hosted-approval` | P | updateHostedTranscriptionApproval |
| 2987 | `POST /api/transcription-jobs/claim` | S | claimTranscriptionJob |
| 3001 | `POST /api/transcription-jobs/:jobId/heartbeat` | S | heartbeatTranscriptionJob |
| 3015 | `POST /api/transcription-jobs/:jobId/source-plan` | S | recordTranscriptSourcePlan |
| 3030 | `POST /api/transcription-jobs/:jobId/language-evidence` | S | observeWorkerLanguageEvidence |
| 3042 | `POST /api/transcription-jobs/:jobId/translate` | S | getClaimedTranscriptTranslationPublication, loadClaimedTranscriptTranslationSource, publishClaimedTranscriptTranslation, requireClaimedTranslationGrant |
| 3166 | `POST /api/transcription-jobs/:jobId/fail` | S | failTranscriptionJob |
| 3174 | `POST /api/transcription-jobs/:jobId/transcript-uploads` | S | createClaimedTranscriptUpload |
| 3195 | `POST /api/transcription-jobs/:jobId/transcript-uploads/:uploadId/artifacts` | S | uploadClaimedTranscriptArtifact |
| 3227 | `POST /api/transcription-jobs/:jobId/finalize` | S | finalizeTranscript |
| 3243 | `POST /api/projects/:projectId/videos/:videoId/transcript-uploads` | W | createTranscriptUpload |
| 3264 | `POST /api/projects/:projectId/videos/:videoId/timed-transcript-imports` | W | createManualTimedTranscriptImport |
| 3280 | `POST /api/projects/:projectId/videos/:videoId/timed-transcript-imports/:importId/finalize` | W | finalizeManualTimedTranscriptImport |
| 3295 | `GET /api/projects/:projectId/videos/:videoId/timed-transcript-imports` | W | getManualTimedTranscriptImportForBatchItem |
| 3312 | `GET /api/projects/:projectId/videos/:videoId/timed-transcript-candidates/:candidateId/review` | W | reviewManualTimedTranscriptCandidate |
| 3327 | `POST /api/projects/:projectId/videos/:videoId/timed-transcript-candidates/:candidateId/activate` | W | activateManualTimedTranscriptCandidate |
| 3349 | `POST /api/transcripts/finalize` | S | finalizeTranscript |
| 3356 | `GET /api/projects/:projectId/videos/:videoId/transcripts/active` | R | getActiveTranscript |
| 3384 | `GET /api/projects/:projectId/videos/:videoId/transcripts/:transcriptVersionId/artifacts/:artifactType` | R | getActiveTranscriptArtifact |
| 3409 | `GET /api/projects/:projectId/transcripts/english/:youtubeVideoId` | R | readPublishedEnglishTranscript |
| 3425 | `GET /api/projects/:projectId/transcripts/clip-evidence/:youtubeVideoId` | R | readPublishedClipEvidenceTracks |

## Registered route modules

Registered by app.ts ~570–572 and ~2145–2155; Chrome gateway additionally has separate paired identity. The following inventory expands module-local path constants. For writes, upload pre-handler authorization and catalog final-write authorization both need tests.

| Module:line                    | Method / route                                                                      | Policy | Direct catalog/library calls                                                              |
| ------------------------------ | ----------------------------------------------------------------------------------- | ------ | ----------------------------------------------------------------------------------------- |
| audio-import:191               | `POST /api/projects/:projectId/audio/from-file`                                     | W      | module helper; see pre-handler                                                            |
| audio-import:224               | `POST /api/projects/:projectId/audio/from-url`                                      | W      | module helper; see pre-handler                                                            |
| audio-import:258               | `GET /api/projects/:projectId/audio/:sourceId`                                      | R      | getAudioManifest                                                                          |
| audio-import:269               | `GET /api/projects/:projectId/audio/:sourceId/transcript`                           | R      | getAudioTranscript                                                                        |
| audio-import:281               | `POST /api/projects/:projectId/audio/:sourceId/transcript`                          | W+S    | getAudioManifest, getAudioPlayback, getAudioTranscript, getSource, publishAudioTranscript |
| audio-import:372               | `GET /api/projects/:projectId/audio/:sourceId/playback`                             | R      | getAudioPlayback                                                                          |
| still-import:257               | `POST /api/projects/:projectId/stills/from-url`                                     | W      | module helper; see pre-handler                                                            |
| still-import:283               | `POST /api/projects/:projectId/stills/from-file`                                    | W      | module helper; see pre-handler                                                            |
| still-import:298               | `POST /api/projects/:projectId/stills/from-page-picture`                            | W      | getSource                                                                                 |
| still-import:334               | `POST /api/projects/:projectId/stills/:itemId/crop`                                 | W      | getItem, getStillObject                                                                   |
| still-import:362               | `GET /api/projects/:projectId/stills/:itemId/assets`                                | R      | getStillManifest                                                                          |
| still-import:372               | `GET /api/projects/:projectId/stills/:itemId/assets/:role`                          | R      | getStillObject                                                                            |
| local-files:74                 | `POST /api/projects/:projectId/local-files`                                         | W      | publishLocalVisual                                                                        |
| local-files:144                | `POST /api/projects/:projectId/local-files/:sourceId/display-dimensions`            | P      | repairLocalVideoDisplayDimensions                                                         |
| local-files:155                | `GET /api/projects/:projectId/local-files/:sourceId/:role`                          | R      | getLocalFileAsset                                                                         |
| local-files:171                | `GET /api/projects/:projectId/local-files/:sourceId/transcript`                     | R      | getLocalVideoTranscript                                                                   |
| local-files:182                | `POST /api/projects/:projectId/local-files/:sourceId/transcript`                    | W      | publishLocalVideoTranscript                                                               |
| library-reference-pictures:131 | `POST /api/projects/:projectId/library-reference-pictures/:ownerKind/:ownerId`      | W      | putReferencePicture                                                                       |
| library-reference-pictures:159 | `GET /api/projects/:projectId/library-reference-pictures/:ownerKind/:ownerId`       | R      | getReferencePictureManifest                                                               |
| library-reference-pictures:170 | `GET /api/projects/:projectId/library-reference-pictures/:ownerKind/:ownerId/:role` | R      | getReferencePictureObject                                                                 |
| library-reference-pictures:189 | `DELETE /api/projects/:projectId/library-reference-pictures/:ownerKind/:ownerId`    | W      | deleteReferencePicture                                                                    |
| page-routes:39                 | `POST /api/projects/:projectId/sources/:sourceId/page-captures`                     | W      | authorizeSourceWrite, retainPageCapture                                                   |
| page-routes:97                 | `POST /api/projects/:projectId/sources/:sourceId/page`                              | W      | createPage                                                                                |
| page-routes:111                | `GET /api/projects/:projectId/sources/:sourceId/page`                               | R      | listPages                                                                                 |
| page-routes:120                | `GET /api/projects/:projectId/pages`                                                | R      | listPages                                                                                 |
| page-routes:129                | `GET /api/projects/:projectId/pages/:pageId`                                        | R      | getPage                                                                                   |
| page-routes:134                | `GET /api/projects/:projectId/pages/:pageId/revisions/:revision`                    | R      | getPageRevision                                                                           |
| page-routes:148                | `GET /api/projects/:projectId/pages/:pageId/revisions/:revision/raster`             | R      | getPageRaster                                                                             |
| page-routes:166                | `POST /api/projects/:projectId/pages/:pageId/edits`                                 | W      | editPage                                                                                  |
| page-routes:176                | `POST /api/projects/:projectId/pages/:pageId/refresh/reviews`                       | W      | preparePageRefresh                                                                        |
| page-routes:187                | `POST /api/projects/:projectId/pages/:pageId/refresh`                               | W      | refreshPage                                                                               |
| extension-capture:156          | `POST /api/projects/:projectId/extension-captures`                                  | W      | authorizeSourceWrite                                                                      |
| extension-capture:182          | `GET /api/projects/:projectId/extension-captures/:captureId`                        | R      | getExtensionCapture                                                                       |
| extension-capture:195          | `GET /api/projects/:projectId/extension-captures/:captureId/assets/:role`           | R      | getExtensionCaptureAsset                                                                  |
| extension-capture:220          | `GET /api/projects/:projectId/items/:itemId/extension-capture`                      | R      | getExtensionCaptureForItem                                                                |
| extension-capture:233          | `GET /api/projects/:projectId/sources/:sourceId/extension-captures`                 | R      | listExtensionCapturesForSource                                                            |
| chrome-connection:49           | `POST /api/extension-connections`                                                   | A+S    | connectChrome                                                                             |
| chrome-connection:72           | `DELETE /api/extension-connections`                                                 | A+S    | disconnectChrome                                                                          |
| chrome-connection:93           | `POST /pair`                                                                        | A+S    | chromeActor                                                                               |
| chrome-connection:133          | `POST /projects`                                                                    | A+S    | listProjects                                                                              |
| chrome-connection:139          | `POST /projects/:projectId/youtube-source`                                          | W+S    | lookupYouTubeSource                                                                       |
| chrome-connection:157          | `POST /disconnect`                                                                  | A+S    | disconnectChrome                                                                          |
| chrome-connection:172          | `POST /projects/:projectId/captures`                                                | W+S    | authorizeSourceWrite, createTranscriptionBatch, getProjectSourceCaptions                  |

Module helper publication calls: audio-import publish -> library.publishAudio; still-import publish -> library.publishStill; extension-capture -> library.createExtensionCapture; local-files publishLocalVisual; reference pictures authorizeReferencePictureWrite -> putReferencePicture. Pairing and gateway use catalog.chromeActor, connectChrome/disconnectChrome and listProjects(writableOnly); lookupYouTubeSource/createTranscriptionBatch require W and retain paired-token admission.

### Conditional browser authentication routes

`browserAuth.routes(app, dependencies.plannedDowntime)` at app.ts:456
registers browser-auth/routes.ts below. These are identity/session or
operator operations, not project role capabilities. Preserve the existing
session/CSRF/Access admission rules and planned-downtime operator check.

| Line | Route                          | Authority              |
| ---- | ------------------------------ | ---------------------- |
| 202  | `GET /auth/login`              | A/S, login state       |
| 222  | `GET /auth/callback`           | A/S, verified callback |
| 302  | `GET /api/session`             | A, current session     |
| 326  | `PUT /api/planned-downtime`    | S, existing operator   |
| 329  | `DELETE /api/planned-downtime` | S, existing operator   |
| 333  | `POST /auth/logout`            | A/S, own session       |

Additional route fixture distinctions: worklist review completion under
administrator_only policy is P; under researcher policy it is W, and
reopening is W. Existing review cycle/version/transcript acknowledgment
checks stay. Test both completion policies and reopen independently.
For /videos/preflight, test the actual read-only preflight and provider
access constraints separately from batch submission; enforce W as
the ingest preflight entry point before provider calls if required by
existing policy. For /videos/resolve, authorize W before metadata
resolution as well as catalog addVideo, so forbidden requests do not
trigger provider work. Signed object reads retain exact token/object and
live membership binding. App route aliases under /cloud-api are the
same handlers and authorization, not a second trust boundary.
