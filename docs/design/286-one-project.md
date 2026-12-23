# #286: one project, one name, a script on first open

Status: design. Baselines: Research `25458fa`, Authoring (vera-script-to-timeline)
`fae0bb0a`. Requirements: issue #286 and ONE-VERA-PROJECT section 3. Builds on
[shared-catalog.md](../operations/shared-catalog.md) and Authoring's
`docs/design/1256-catalog-authority.md`. Shared mode is off and nothing here turns it on.

**Slice 1** (this branch pair): first open (section 2) and one name (section 3).
**Slice 2** (not built): archive, restore, delete, handed-out work and replay (sections 4–7).

## 1. States, and who may change them

A project's state is one column on `public.projects`, owned by the catalog.

| State      | Reached by                          | Who                                              | Research and Authoring                          |
| ---------- | ----------------------------------- | ------------------------------------------------ | ----------------------------------------------- |
| `active`   | create; restore                     | anyone signed in; any Producer                   | normal                                          |
| `archived` | archive                             | any Producer (stored `owner` or `administrator`) | read-only; off the home page's main list        |
| `closed`   | delete, from `active` or `archived` | the stored `owner` only                          | nobody is a member; nothing opens, nothing runs |

`closed` is final. "No script yet" is not a state: a project without a script row is
complete, and the first open adds the script.

## 2. First open (slice 1)

`ProjectDocumentService.openCatalogProject(projectId, principal)`, reached by
`POST /v1/projects/:id/open` and, from a signed-in browser, `POST /authoring/projects/:id/open`.

One SERIALIZABLE transaction on the restricted Authoring login:

1. `authorizeInTransaction(view_document)`. This refuses pre-cutover archived ids and
   takes the catalog's user and member locks **before** any Authoring row is read, as
   every other shared write does. A non-member, a removed member and a disabled account
   stop here with nothing stored.
2. If the script exists, return it.
3. Read `projects.name`. Insert `stt_projects` with `ON CONFLICT (id) DO NOTHING`, then
   the document head and revision 0, then settings revision 1. All commit or none does.

- **Any member may do it**, Viewers included: the plan says both modes are open from the
  first second, and the script is empty whoever opens it first. The first opener is
  recorded as the author of revision 0.
- **The project id is the repeat key.** The document id is new, made by the server, and
  never supplied by a browser. Two tabs: one insert wins; the other gets a serialization
  failure, retries on a new snapshot and returns the winner's script.
- **No member row** and no membership audit row. Roles come only from the catalog.
- **Settings are stored empty of choices** (id, project, version, hash). Every unset key
  already has a default filled in on read. Storing today's defaults would freeze them.
- The page load itself stays a plain read. The page calls the open step only when the
  script read answers 404, so opening an existing project writes nothing.
- `POST /v1/projects` (create with a client-made id) stays refused in shared mode, and
  `open` stays refused in development QA mode.

## 3. One name (slice 1)

`projects.name` is the name. The catalog command is
`renameProject(actor, projectId, { name, expectedVersion, idempotencyKey })`, reached by
`PATCH /api/projects/:projectId`.

- It uses the same path as every governance command (`memberWrite`): project row locked,
  role read under lock, Producer only, exact replay before the version check, one
  `project_renamed` audit event, `projects.version` + 1. The same name again changes
  nothing and records nothing.
- Migration 0100 widens the audit event check. No row is rewritten.
- **How it reaches Authoring:** Authoring reads `name` and `version` from the catalog row
  in the same transaction as the membership check. There is no copy to refresh, so no
  message can be lost. Its login gains `SELECT` on those two columns and no write.
  Both repositories list these columns exactly and refuse a difference, so shared mode
  needs both changes.
- `stt_projects.title` keeps the name as it was at first open, because the column is
  required. Nothing reads it in shared mode. `stt_project_title_mutations` is untouched.
- **Renaming from Authoring** is the same catalog command. The approved name field in
  Authoring's Project settings sends it from the browser to Research's address on the same
  origin, with Research's own session and anti-forgery token. Authoring's service gets no
  new power and its own name `PATCH` stays refused in shared mode. The alternative, the
  Authoring service calling Research as a person, would need a new trusted direction.
- The script document has its own `title` inside History. It is the script's content, set
  to the name at first open and not rewritten by a rename: that would be an unasked edit to
  an append-only record. Screens that show a project name use the project's name.

## 4. Archive and restore (slice 2)

Commands `archiveProject` and `restoreProject`, any Producer, with version and idempotency
key, through `memberWrite`.

**Research.** Two layers, because 83 call sites use an unlocked `authorize`:

- `authorize`, `authorizeLocked` and `memberWrite` refuse every permission except `read`
  while archived (`project_archived`, 409). Restore and delete are the two exceptions.
- A database trigger on every project-scoped table takes a shared advisory lock for the
  project and refuses unless `active`. Archive, restore and delete take that lock
  exclusively before the project row. This orders a state change against writes that hold
  no member lock, and against worker writes, which have no member at all. A deadlock with
  another governance command aborts one of them, which is safe to repeat.

**Authoring.** The two lock functions also return the state, and return no row for a
closed project. `check()` refuses every action outside the view set while archived.
Authoring transactions are SERIALIZABLE and may hold an older snapshot, so locking member
rows is not enough: archive and restore also touch `updated_at` on every member row, which
makes an older snapshot fail and retry. The number stays the same, so no session,
connection or agent dies and restore needs no new pairing. Live connections stay open
read-only.

Text accepted before the archive is still saved by the background step. Nothing new is
accepted. Archive is not journaled: it takes nobody's access away.

## 5. Delete (slice 2)

A closure, never an erasure. Export batches restrict row deletion (migration 0019) and
script History is append-only, so rows stay, closed and unreachable.

`closeProject`, stored `owner` only, in one READ COMMITTED transaction:

1. Project advisory lock, project row, then **all** members' user rows in UUID order
   (`FOR SHARE`), then all member rows (`FOR UPDATE`). Re-read the set; if it changed, abort.
2. One authority permit: a new `project-close` action plus one `member-remove` for every
   member, the owner included.
3. Mark closed, revoke pending invitations, delete every member row, cancel unfinished
   work, delete leases.
4. A deferred check refuses to commit a closed project with a member or a pending
   invitation. Triggers refuse a new member or invitation on a closed project, and refuse
   any later change of state.

**Where #1256 fits:** the journal, permit, receipt and broker protocol; the generation
allocator and tombstones; `applyClosure` in `applyRestoredAuthority`; the rule that member
rows must really be deleted.
**Where it does not fit, and must change:**

- `register_authority_permit` and `validExactIntent` refuse removing an owner. Allow it only
  inside a set that closes that same project.
- `guard_authority_permit` refuses every change to `projects`, and its trigger covers only
  DELETE. It needs the state change to `closed`, with its own receipt.
- The journal's older `closure` record is one the live broker never writes. Closures use
  `exact-actions`, so replay, the canonical baseline and abort proofs must each learn
  `project-close`.
- `exact-actions` replay today removes an owner's membership without closing, which would
  then demand a replacement owner. The close action must be applied first.

## 6. Work already handed out when a project closes (slice 2)

| Handed out                                                                         | Bound to                                         | What stops it                                                                                         |
| ---------------------------------------------------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| Authoring write session, ticket, live connection                                   | person, project, generation                      | no member row: the next save, delivery or 5-second sweep refuses and closes it                        |
| Pairing offer, paired agent, agent job                                             | the pairing person's membership                  | the same lock function; no row, 401                                                                   |
| Research page or API request                                                       | live membership                                  | `authorize` finds no member                                                                           |
| Worker lease: transcription, translation, word timing, keyword scan, logged export | worker and job, **no member**                    | claim skips it; heartbeat, upload, finalize and complete check the state; the trigger is the backstop |
| File grant `/__objects/:token`                                                     | key, method and up to 15 minutes, **no project** | the token carries the project; the route checks its state before the first byte                       |
| S3 presigned link                                                                  | nothing we can recall                            | shared mode refuses to start with a remote issuer                                                     |
| Chrome connection                                                                  | person only                                      | every project call is checked; the pairing itself stays                                               |

- **A job can serve several projects.** A transcription job belongs to a video, and another
  project's batch may depend on it. Its lease stops only when no active project depends on it.
- A download that has begun finishes. It was allowed when it started, and is bounded.
- While **archived**, the same work is refused but not cancelled: leases lapse, and the job
  can be claimed again after a restore.

## 7. Other projects, and restores (slice 2)

- **Imported items stay.** Closing removes no stored file. An imported item is a row of the
  importing project, authorized against that project only, and no read of it may join the
  source project's state or members. Any future clean-up must count references from every
  project, closed ones included. Import itself is not on `main` yet (#290 series), so the
  proof uses a shared transcript and stored file until it is.
- **A backup from before a closure:** the journal is outside the backup. Replay closes the
  project in the restored copy, then every surviving member is renumbered, so old sessions
  and agents are dead either way. Without the applier such a restore refuses, as today.
- **A backup from before an archive or a rename** brings back the earlier state or name. No
  access changes. The operator sees it as any other lost edit.

## 8. Races

| Race                                       | Outcome                                                                |
| ------------------------------------------ | ---------------------------------------------------------------------- |
| Two tabs open a new project                | one script; the second retries and reads it                            |
| Removal during first open                  | open holds the member lock: removal waits. Removal first: open refuses |
| Closure during first open or a save        | the same lock. The save lands before the closure or not at all         |
| Rename against rename                      | project row lock; the second gets a stale version, 409                 |
| Rename against closure                     | project row lock; the loser finds no membership or a new version       |
| Join or accept against closure             | project row lock, then the closed-project trigger                      |
| Archive against a Research write           | advisory lock; the write finishes first or is refused                  |
| Archive against a stale Authoring snapshot | touched member row; the transaction retries and is refused             |

## 9. Proof

Slice 1, on real PostgreSQL under the restricted login where it matters: simultaneous first
opens; non-member, removed and disabled; no partial rows after a failure; no member row; a
new project's preview accepted; rename seen by both modes and the project list; rename from
Authoring's field; replay, stale version and non-Producers refused.

Slice 2: every row of sections 6 and 8, plus an export batch and paired agent through a
delete, and a restore from a backup made before it.
