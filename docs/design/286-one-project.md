# #286: one project, one name, a script on first open

Status: design, reviewed by an agent that did not write it; every finding is settled in
section 10. Sections 4 to 7 had their own second review by another fresh agent, settled in
section 11. Baselines: Research `25458fa`, Authoring (vera-script-to-timeline)
`fae0bb0a`. Requirements: issue #286 and ONE-VERA-PROJECT section 3. Builds on
[shared-catalog.md](../operations/shared-catalog.md) and Authoring's
`docs/design/1256-catalog-authority.md`. Shared mode is off and nothing here turns it on.

**Slice 1** (this branch pair): first open (section 2) and one name (section 3).
**Slice 2** (`claude/286-archive-delete` pair): archive, restore, delete, handed-out work and
replay (sections 4–7).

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

One **READ COMMITTED** transaction on the restricted Authoring login:

1. `authorizeInTransaction(view_document)`. It refuses pre-cutover archived ids, then takes
   the catalog's user and member locks and holds them to the end. A non-member, a removed
   member and a disabled account stop here with nothing stored.
2. If the script exists, return it.
3. Read `projects.name`. Insert `stt_projects` with `ON CONFLICT (id) DO NOTHING RETURNING`.
   No row back means another tab won and has committed: read and return its script.
4. The winner inserts the document head, revision 0 and settings revision 1. All commit or
   none does.

Every other Authoring write is SERIALIZABLE. This one must not be: on nearly empty tables,
first opens of _different_ projects abort each other, and the reviewer measured a third
to a half failing after the three attempts the service allows. The member lock orders the
open against a removal, and the primary key orders two opens, so nothing here needs more.

- **Any member may do it**, Viewers included: the plan says both modes are open from the
  first second, and the script is empty whoever opens it first. The first opener is
  recorded as the author of revision 0.
- **The project id is the repeat key.** The document id is new, made by the server, and
  never supplied by a browser. Two tabs: one insert wins; the other waits for it, inserts
  nothing and returns the winner's script.
- **The browser gateway needs an exact exemption.** It asks every change for a write
  session, which Viewers and Researchers can never hold. `POST …/projects/<uuid>/open`
  joins the short list that needs none. Origin, session and anti-forgery checks stay, and
  the body must be empty.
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
  nothing and adds no event, but its receipt is kept so a lost reply can be replayed.
- One name rule for create and rename: trimmed, 1 to 160 characters. Authoring's field uses
  the same limit in shared mode. Two projects may share a name on the server, as today; only
  the create screen advises against it.
- Migration 0107 widens the audit event check. No row is rewritten. (It was 0100, then 0103,
  until main reached 0106. No kept database ran it.)
- **How it reaches Authoring:** Authoring reads `name` and `version` from the catalog row
  in the same transaction as the membership check. There is no copy to refresh, so no
  message can be lost. Its login alone gains `SELECT` on those two columns, and no write.
  Both repositories list these columns exactly and refuse a difference, so shared mode
  needs both changes.
- `stt_projects.title` keeps the name as it was at first open, because the column is
  required. Nothing reads it in shared mode. `stt_project_title_mutations` is untouched.
- **Renaming from Research** is the Project name field in Project settings, General. It sends the
  version the page last saw. If the project changed meanwhile it shows the current name and asks
  before applying the new one. An answer that never came is asked for again with the same key, and
  is not called saved. It works with the switch off too, when it changes only Research's name.
- **Renaming from Authoring** is the same catalog command. The approved name field in
  Authoring's Project settings sends it from the browser to Research's address on the same
  origin, with Research's own session and anti-forgery token. It first checks that
  Research's session is the same person as Authoring's, and refuses otherwise. Authoring's service gets no
  new power and its own name `PATCH` stays refused in shared mode. The alternative, the
  Authoring service calling Research as a person, would need a new trusted direction.
- The script document has its own `title` inside History. It is the script's content, set
  to the name at first open and not rewritten by a rename: that would be an unasked edit to
  an append-only record. Screens that show a project name use the project's name.

## 4. Archive and restore (slice 2)

`archiveProject` and `restoreProject`: any Producer, with the project's version and an
idempotency key, through `memberWrite`. The project row lock orders two Producers; the
second gets a stale version, 409. An exact replay is answered before the state is checked,
with the answer it first got, so a client re-reads the project after a replay.

**Research refuses in three places.**

- `authorize` and `authorizeLocked` refuse every permission except `read` with
  `project_archived`, 409. So does `requireActiveWorkerLease`, for reads as well as writes.
- A trigger on every content and work table reads the project's state in its own statement
  and refuses unless `active`. It catches the sites with their own role check, and workers.
  The API turns its error into the same 409. A test lists every table that hangs off a
  project: each is guarded or named as exempt with a reason, so a new table cannot be missed.
- A trigger on `projects` refuses changes to its content columns (name, captions, keyword and
  local-processing settings) while archived.

**The guard takes no lock.** Each statement sees the state as it is then. A write whose last
statement ran before the archive committed counts as made before it; one with a statement
after it fails whole. The first draft used an advisory lock per project. It deadlocked with
ordinary edits and workers, because they reach it last and an archive reaches it first.

**Search across projects** (`GET /api/research/search`, #289) leaves archived projects out, as the
main list does. A deleted project has no members, so nobody finds anything in it.

**One project must not disturb another.** Work that spans projects skips the ones that are
not `active`: the expired-cancel sweep, every claim, the word-timing sweep, the dispatch
list and marks, and the trigger that a shared `videos` row fires into every project using it.

**Exempt tables:** membership, invitations, governance and authority; what a person has
seen; and paid-operation records, so real spending is still recorded. New paid work is refused.

**While archived, who may do what:**

| Allowed                                                                                                                                  | Refused                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| read; restore; delete; remove a member; leave; hand ownership on; reject or withdraw an invitation; disable an account; mark things seen | everything else, including rename, invite, accept, join, change a role, visibility, grant access, revoke an agent |

**Work in progress when a project is archived:**

- Queued work waits. A running transcript, scan or timing job is refused and its lease
  lapses; it can be claimed again after a restore.
- **An export a computer has already accepted finishes.** It can never be claimed twice, so
  refusing it would leave its clip "processing" for good. Only its start, heartbeat and result
  are let through, and never once the project is closed.
- A running Authoring build ends and must be started again after a restore.

**Authoring.** `check()` reads the state in a statement of its own after the lock function
returns, so the lock functions do not change. While archived only `view_document`,
`view_history`, `view_comments`, `view_build_results` and `capture_read` pass; the rest get
`project_archived`, 409. It must not be 403: a build agent takes 403 to mean its pairing is
dead. First open of an archived project without a script answers 409 and creates nothing.

Authoring transactions are SERIALIZABLE and may hold an older snapshot. Archive and restore
therefore also touch `updated_at` on every member row, which makes such a transaction fail
and retry. The membership number stays, so no sign-in or pairing dies.

A live connection notices on its next message or five-second check, closes with "membership
changed", and the page reconnects with what the person may do now. In an archived project
everyone's role is reported as Viewer, so both Authoring pages use their existing read-only
state. After a restore the settings come back by themselves. A script that was open for
editing when the project was archived needs a reload before typing in it again, as after any
demotion.

Text accepted before the archive is still saved by the background step. Archive is not
journaled: it takes nobody's access away.

## 5. Delete (slice 2)

A closure, never an erasure. Export batches restrict row deletion (migration 0019) and
script History is append-only, so rows stay, closed and unreachable.

`deleteProject`, stored `owner` only, in one READ COMMITTED transaction:

1. The project row, then all members' user and member rows in UUID order.
2. Everything that needs no permit: withdraw pending invitations, turn off "open to join",
   write the audit event and the receipt.
3. One authority permit holding a `member-remove` for every member, the owner included.
4. Mark the project closed and delete the member rows.

**The owner's removal is the closure.** Ownership is otherwise only ever transferred, so the
journal needs no new kind of record. A permit may remove an owner only if it holds nothing but
removals from that one project. A deferred check refuses to commit a closed project that has a
member or a pending invitation, or an owner's removal from a project that is not closed. So
the journal cannot say one thing and the project another.

- **Nothing in the project's work is rewritten**: no job cancelled, no lease deleted. Section 6
  shows what stops each. That also leaves nothing to wait for after the permit except the
  membership clock, as for any removal today.
- **Locks before the permit give up after half a second** and the whole command is tried again,
  up to five times. PostgreSQL would otherwise pick a victim after one second, perhaps someone's
  edit. A failure after the permit still closes both services, as for any removal.
- **A lost reply is confirmed**: the owner's exact receipt is read before the role check, as for
  someone who removed themselves.
- The broker's message limit rises from 64 KiB to 2 MiB. It allowed about 390 members.
- Triggers refuse any later change to a closed project, and any new member or invitation.

**Rolling back the release:** older code cannot read a journal that contains a closure, so it
refuses to start shared maintenance. After the first closure, go forward only.

## 6. Work already handed out when a project closes (slice 2)

| Handed out                                                                         | What stops it                                                                                                   |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Authoring write session, ticket, live connection                                   | no member row: the next save, delivery or 5-second sweep refuses and closes it                                  |
| Pairing offer, paired agent, agent job                                             | the lock function returns no row, 401                                                                           |
| Research page or API request                                                       | `authorize` finds no member                                                                                     |
| Worker lease: transcription, translation, word timing, keyword scan, logged export | claims, keyword scans and exports need the worker to be a member; the lease check and the trigger stop the rest |
| File grant `/__objects/:token`                                                     | the token names the project that authorized it; its state is checked on every use                               |
| Paid provider operation                                                            | a new one is refused; one already sent settles, so its cost is recorded                                         |
| Text accepted live but not yet in History                                          | nothing; it is finished (below)                                                                                 |
| S3 presigned link                                                                  | nothing we can recall; shared mode refuses to start with a remote issuer                                        |
| Chrome connection                                                                  | every project call is checked; the pairing belongs to the person and stays                                      |

- **File grants:** an upload needs an `active` project, a download one that is not closed.
  A browser must also be a member of the project named in the token. Checking that project,
  not the one in the file's key, keeps a shared file readable after its first project closes.
  Local-model downloads belong to no project and say so. A token without the field is refused.
- **Accepted live text is still saved once after a closure.** It was accepted while the
  person had access, and a maintenance drain waits for it. After it History is frozen.
- A download that has begun finishes. It was allowed when it started, and is bounded.

## 7. Other projects, and restores (slice 2)

- **Imported items stay.** Closing removes no stored file. An imported item is a row of the
  importing project, authorized against that project only, and no read of it may join the
  source project's state or members. Any future clean-up must count references from every
  project, closed ones included. Import itself is not on `main` yet (#290 series), so the
  proof uses a shared video and stored file until it is.
- **A backup from before a closure:** the journal is outside the backup. Replay meets the
  owner's removal, closes the project in the copy and removes every member it has there,
  whatever their number. The project gets no replacement owner. If the project was made after
  the backup there is nothing to close.
- **A project made and closed after a backup** has no member left to explain it. The comparison
  with the backup accepts it on the strength of its owner's journaled removal.
- **A backup from after a closure:** the "every project has one owner" checks skip closed
  projects and require that they have no member.
- **A backup from before an archive or a rename** brings back the earlier state or name. No
  access changes. The operator sees it as any other lost edit.
- **The original database is gone** (`restore-lost`, #1256). The journal gives each change
  whole, with or without the database's receipt. With it, the project is closed in the copy.
  Without it the deletion may never have happened, and closing is final, so the project is only
  left with nobody in it. No Owner is asked for, or accepted, for either, nor for a project
  already closed in the backup. If the journal is lost too, nobody can tell: the preview says
  that a project deleted since would open again for the Owner named.
- **A crash part-way through a delete** is reconciled like any removal: made or not made.
- **The migration replaces functions that shared provisioning gives to another owner.** It must
  be in the release that is provisioned at cutover. Shared mode is off, so none exists yet.

## 8. Races

| Race                                        | Outcome                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------- |
| Two tabs open a new project                 | one script; the second waits, then reads it                               |
| Several different projects opened at once   | no interference (READ COMMITTED)                                          |
| Removal during first open                   | open holds the member lock, so removal waits. Removal first: open refuses |
| Closure during first open or a save         | the same lock. The save lands before the closure or not at all            |
| Two Producers archive and restore at once   | project row lock; one wins, the other's version is stale, 409             |
| Rename against rename                       | project row lock; the second gets a stale version, 409                    |
| Rename against closure                      | project row lock; the loser finds no membership or a new version          |
| Join or accept against closure              | project row lock, then the closed-project trigger                         |
| Archive or closure against a Research write | the write's last statement ran first, or the whole write is refused       |
| Archive against a stale Authoring snapshot  | touched member row; the transaction retries and is refused                |

## 9. Proof

Slice 1, on real PostgreSQL under the restricted login where it matters: simultaneous first
opens of one project and of several; a Viewer through the browser gateway; non-member, removed and disabled; no partial rows after a failure; no member row; a
new project's preview accepted; rename seen by both modes and the project list; rename from
Authoring's field; replay, stale version and non-Producers refused.

Slice 2, all on real PostgreSQL:

- `scripts/pilot-host/project-state.postgres.test.ts`: every table guarded or exempt; who may
  archive, restore and delete; refusals; work and file links handed out before; an export
  batch; neighbours; each Research race.
- `scripts/pilot-host/shared-closure.postgres.test.ts`: both services with the real journal,
  backups before and after a delete, and an interrupted one. With `VERA_AUTHORING_CHECKOUT`
  it runs the real Authoring services; CI uses the stand-in.
- Authoring's `shared-server.postgres.test.ts` (live connections, a paired agent holding a job,
  text accepted but not saved, archive and closure against a save, a stale snapshot) and
  `project-settings-shared.browser.test.ts` (an open page follows).

## 10. Independent review, and how each finding was settled

A fresh agent attacked the first draft and ran races on a throwaway PostgreSQL.

| #   | Finding                                                            | Settled                                                      |
| --- | ------------------------------------------------------------------ | ------------------------------------------------------------ |
| 1   | First opens of different projects abort each other                 | Section 2: READ COMMITTED for this one operation             |
| 2   | The gateway would refuse open for everyone without a write session | Section 2: exact exemption, tested as a Viewer               |
| 3   | Name limits differ (160 and 300); duplicates unstated              | Section 3: one rule, 160; duplicates allowed                 |
| 4   | An unrecorded same-name rename breaks replay                       | Section 3: receipt kept                                      |
| 5   | The grant could widen two protected owners                         | Section 3: Authoring's login alone                           |
| 6   | A rename could run as a different person                           | Section 3: same-person check                                 |
| 7   | A deadlock after the permit closes both services                   | Section 4: lock order, nothing waited for after the permit   |
| 8   | The state trigger would block closures, removals and restores      | Section 4: content and work tables only; ending work allowed |
| 9   | A backup taken after a closure cannot be restored                  | Section 7: owner checks skip closed projects                 |
| 10  | Background saving needs no membership                              | Section 6: finishes accepted text once, by decision          |
| 11  | A waited-for lock can return an old state                          | Section 4: state read in its own statement                   |
| 12  | Jobs do not serve several projects                                 | Section 6: claim removed; stop by `project_id`               |
| 13  | File grants are partly bound already, by the wrong project         | Section 6: bind the authorizing project                      |
| 14  | Actor and archive rows are read before the catalog locks           | Section 2 text corrected                                     |
| 15  | The contract's event list also needs `project_renamed`             | Built with the migration                                     |

## 11. Second review: sections 4 to 7

A second fresh agent attacked those sections against the code and a throwaway PostgreSQL
before any of slice 2 was written.

| #   | Finding                                                                  | Settled                                                                            |
| --- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| 1   | An archived project blocks title changes of a video other projects share | Section 4: the shared-video trigger skips projects that are not active             |
| 2   | One archived project stops every transcription claim                     | Section 4: sweeps, claims and marks skip them                                      |
| 3   | Cancelling work after the permit can deadlock and close both services    | Section 5: no work is cancelled                                                    |
| 4   | The advisory lock inverts every writer's lock order                      | Section 4: no lock in the guard. Section 5: short waits and retries                |
| 5   | Accepted exports and running builds cannot resume after a restore        | Section 4: exports finish; builds are started again                                |
| 6   | Live editors would be dropped and could not reconnect to look            | Section 4: they reconnect read-only                                                |
| 7   | A project made and closed after a backup spoils that backup              | Section 7                                                                          |
| 8   | A lost reply to a delete or archive could not be confirmed               | Sections 4 and 5: receipt first                                                    |
| 9   | Which membership changes work while archived was contradictory           | Section 4: table                                                                   |
| 10  | Guarded tables were not named; read marks and spending would break       | Section 4: exempt list and a test over every table                                 |
| 11  | File keys do not always start with a project; models have none           | Section 6: the token says                                                          |
| 12  | Most workers do need membership                                          | Section 6 corrected                                                                |
| 13  | Authoring may not read the state                                         | Both repositories grant and expect `SELECT (state)`                                |
| 14  | The migration would fail on a provisioned database                       | Lock functions untouched; the rest noted in section 7                              |
| 15  | Discovery offers archived projects; joining a closed one is a 500        | Discovery lists active ones; joining any other answers "not found"                 |
| 16  | "View" included commenting and first open                                | Section 4: exact list                                                              |
| 17  | The trigger's refusal reached people as a 500                            | Section 4: one translation                                                         |
| 18  | A new journal action touches many places and could be ignored            | Section 5: no new action; replay refuses kinds it does not know                    |
| 19  | A project with some 390 members could not be deleted                     | Section 5: larger limit                                                            |
| 20  | Later data migrations could be refused by the guard                      | A migration that must rewrite such rows disables the guard itself, in its own text |
| 21  | Older releases cannot read a closure                                     | Section 5: go forward only                                                         |

**Made simpler, and what was dropped:** the advisory lock; cancelling jobs and deleting
leases at closure; the `project-close` journal action; new versions of the lock functions;
re-reading the member set (the project row lock already fixes it). The reviewer suggested one
close action without per-member records instead. Keeping a record for each member needs no new
kind of record, and #1256 asks for it.

## 12. The screens

Approved by the Producer on December 23, 2026: Archive asks once, Delete needs the project's
exact name, and an Archived link under the project list shows archived projects with Restore.

- **What a page reads.** `GET /api/projects/:id/my-membership` also returns the project's name,
  version and state (`active` or `archived`). The dialogs, the check below and Authoring all use it.
  Authoring knows Producers but not which one is the owner, so it asks before offering Delete.
- **When a page says it worked.** A repeated request gets its first answer again, which may be out
  of date. After an archive or restore the page reads the project before saying so. An unclear
  answer is asked for again with the same key. A deletion is final, so its receipt is enough.
- **When a page says it did not work.** The server refuses a stranger and a member with too small a
  role with the same 403, so the page reads the project before it says which. "The project is busy" is
  its own answer (`project_busy`): the same request, sent before, may still be running, so the page
  keeps that request and does not say that nothing happened after an unclear answer.
- **An open page.** Research asks every five seconds and when the window is looked at again.
  Authoring hears it on its live connection. Both go to the project list with the reason.
  Research drops what was being typed there and says so. In Authoring, words never saved make the
  browser ask first, and stay on the page to copy if the person stays.
- **Deleted, or removed?** The server does not tell a non-member which, so the page says either.
- **Authoring to the list.** It leaves `vera:project-left` in this tab's session storage: who it is
  for, the kind and the name. The list shows it once, to that person only.
- **Opened while archived.** Both open it read-only, from its link or from Open in the Archived list.
  The page treats everyone as a Viewer there. Restored, it gives each person their own role back.
- **All projects archived.** The empty list says "You have no open projects", with the Archived link
  under it. Someone with no projects at all keeps the approved "You haven’t been added to a project
  yet". It is an exception in the design rules, decided on December 24, 2026. Neither sentence shows
  until the archived list has answered; if that read fails, the approved one does.
- **Someone else signs in.** The address keeps the project (#287), and this tab remembers whose it was
  (#810). A different person gets their own list, the address is dropped, and nothing asks about that
  project. A link opened in a tab without that memory still says they have no access.
- **Not here:** the desktop app's settings keep both buttons off, and an archived project must be
  restored before it can be deleted on screen (the server allows either).
