# Header, project switcher and account menu: whole-screen recheck (#791)

**Result:** every row of this family has a recorded result in all five roles.
Three defects were fixed here, each with a test that failed first. Two more have
their own tickets. `account` stays `pending` in `composition.json`: the pictures
were looked at by the session that wrote the fixes, so an independent reviewer
still has to accept them.

- **App commit:** `bff0379f`. Later commits on the branch add only this record,
  tests, a test harness and the recheck script.
- **Data:** synthetic, on this machine only. No paid calls, real research,
  deployment or native Resolve.
- **Rerun:** `npm run build:web && node scripts/recheck-header.mjs`. It uses each
  control on the real cloud API and writes every picture and `report.json` to
  `out/recheck-791`.
- **Checks:** 625 (up to 15 rows, 5 roles, Web and Desktop, 5 sizes). 550 pass.
  The other 75 are two defects with tickets: #820 in every role and size, and
  #819 in every Desktop role and size.
- **Looked at:** the header at 760×768, with and without 125% zoom, and at
  1024×768 in every Web role; the menus and dialogs as a Viewer; the Desktop
  menu, setup dialog and Project Settings. Not every picture the script wrote.

Roles: the project's owner and a second Producer (both read "Producer"), Editor,
Researcher and Viewer. Sizes: 1280×800, 1024×768, 1600×900, 760×768, and 760×768
at 125% zoom.

"Desktop" here is the Desktop entry point in Chromium with a synthetic bridge,
not the packaged Mac app.

## Fixed here

| Defect                                                                                                                       | Seen at                             | Test                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------- |
| The account menu ignored arrows, Home and End (they scrolled the page behind it) and stayed open after Tab left it           | Web and Desktop, every size         | BA "the account menu closes when Tab leaves it"; RC "the Desktop account menu follows…" |
| Account and local setup: pale text on white fields, so the chosen language could not be read                                 | Desktop, every size                 | RC "fields in Account and local setup are dark with pale text"                          |
| The Desktop header began 2px above a narrow window, and in Project Settings it stopped 10px short of each side of the window | Desktop, 760 wide; Project Settings | RC "the Desktop header spans the window from its top edge on every screen"              |

RC is `research-catalog.spec.ts` and BA is `browser-auth.spec.ts`.

| Before                                                                            | After                                                                   |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| ![The language field is white with pale text](r-791-desktop-setup-760-before.png) | ![The field is dark and can be read](r-791-desktop-setup-760-after.png) |

#811, the Desktop header being wider than a zoomed 760px window, was fixed just
before this recheck on the same branch.

## Filed

| Ticket | Defect                                                                                               |
| ------ | ---------------------------------------------------------------------------------------------------- |
| #819   | Desktop still says "Synced" when VERA cannot be reached, and neither app can ever show "Sync failed" |
| #820   | Tab reaches the project switcher last, though it is second on screen                                 |

## Results

Each row passed in every role and at every size, on Web and Desktop, unless it
says otherwise.

| Entry                               | What was done and seen                                                                                                                                                                    | Result                               |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Header at rest                      | Each role reads "Producer", "Editor", "Researcher" or "Viewer · read only"; "Synced"; Sources 10, Library 12. Nothing cut off, overlapping or covered. Spans the window from its top edge | PASS                                 |
| VERA home                           | Enter opens the project list; on Desktop, the older project picker                                                                                                                        | PASS                                 |
| Research                            | The current mode; Enter stays where you are                                                                                                                                               | PASS                                 |
| Authoring                           | Off. "Coming later" on hover and focus, inside the window; Enter does nothing. Owners: #737 for Desktop, #287 for Web                                                                     | Off by design                        |
| View settings                       | Off, the same way. #267 is the only ticket that covers it, and does not say what it should hold                                                                                           | Off by design                        |
| Gear                                | Enter opens Project settings; Escape closes it and returns focus. What is inside belongs to #735                                                                                          | PASS                                 |
| Account menu, Web                   | Sign out only. First item takes focus; arrows, Home, End; Escape returns focus; a press or Tab elsewhere closes it                                                                        | PASS after a fix                     |
| Account menu, Desktop               | Account and local setup, Sign out; the same keys                                                                                                                                          | PASS after a fix                     |
| Planned downtime notice…            | Not in the menu, as expected (`isAdmin={false}`)                                                                                                                                          | Off by design                        |
| Account and local setup (Desktop)   | Opens inside the window; Escape and Close return focus                                                                                                                                    | PASS after a fix                     |
| Sign out                            | Web shows sign-in, also after a reload. Desktop closes the project                                                                                                                        | PASS                                 |
| Tabs                                | Enter opens Sources and Library; focus stays on the tab, and it is marked current                                                                                                         | PASS                                 |
| Switcher: each project              | Opened another project and came back; focus stays. A 93-letter name is cut with … and moves nothing. An empty project reads Sources 0, Library 0                                          | PASS                                 |
| Switcher: New project… (Web)        | Tab stays inside; Escape returns focus; an empty name is refused; the new project opens, and is in the list after a reload                                                                | PASS                                 |
| Switcher: Project access… (Web)     | "No pending invitations or open projects."; Escape and Close return focus. Accepting an invitation there was not tried                                                                    | PASS                                 |
| Switcher: Refresh projects (Web)    | A project made elsewhere appears; the open project and focus stay                                                                                                                         | PASS                                 |
| Tab order                           | Every control is reached once, with a visible ring, but the project switcher comes last                                                                                                   | FAIL #820                            |
| Connection lost, Web                | The whole screen becomes "VERA is unavailable", with Try now                                                                                                                              | PASS                                 |
| Connection lost, Desktop            | Still "Synced" after 9 seconds of failed requests                                                                                                                                         | FAIL #819                            |
| "Sync failed" with the longest text | The real header, drawn alone with "Viewer · read only", a long project name and a long account name: nothing is cut off or overlaps at any size, and Try again works                      | PASS, not reachable in the app: #819 |
| Project tools (Desktop)             | Project Settings opens the older settings page; Sources goes back                                                                                                                         | PASS                                 |

A reload with a project open goes back to the project list. That is #810.

![A Viewer at 760px](r-791-web-viewer-760.png)
![Sync failed for a Viewer at 760px, and at 125% zoom](r-791-sync-failed-viewer-760.png)
![Account menu on the web](r-791-web-account-1280.png)
![Desktop still says Synced with no connection](r-791-desktop-offline-1280.png)
![Project Settings on Desktop, with the header edge to edge](r-791-desktop-project-settings-1280-after.png)

## Seen and left to its owner

- **#770 (polish):** the Desktop account menu is set larger than the Web one. At
  760px the header takes a second line for a Researcher or Viewer, and in every
  role at 125% zoom.
- **#267:** the older Project Settings page on Desktop, with its "Milestone 3 in
  progress" badge and "invitation_only" wording.
- **#803:** the older Desktop screen shown when no project is open.

## Not proven

- The packaged Mac app, its real sign-in, and a real lost connection.
- Accepting or declining an invitation from Project access…, and a failed
  Refresh projects.
- Screen readers. Names, roles and focus were checked, not speech.
- Independent visual acceptance.
