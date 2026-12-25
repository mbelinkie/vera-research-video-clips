# Recheck of sign-in, first visit, Home and no access (#797)

App tested: `c9e7a0ae` on `claude/797-sign-in-home-recheck` (PR #789's branch
at `f486eb14` with main `fb8cf64b`, so PR #790 is in). December 22, 2026.

Built app, synthetic accounts, fake sign-in provider, Chromium on Linux. No
real sign-in, real research or paid call. "Desktop" is the real Desktop page in
Chromium with a stand-in for the native bridge, not the Mac app.

Every state below was captured at 1280×800, 1024×768, 1600×900, 760×768 and
760×768 with 125% zoom: 28 states, 140 pictures. Zoom is laid out as the
browser does it, in a 608×614 page. The required Check scales the page instead,
which can report cut-offs that nobody would see. I looked at every state's
full-window picture at 1280 and at both 760 sizes, and at eight of them at 1024
and 1600. This is the builder's own reading, not an independent review.

**Fixed afterwards** on `claude/800-sign-in-home-faults`: #800, #801, #802 and
#803. The tables below keep what was seen at `c9e7a0ae`; the before and after
pictures are `r-800-*`, `r-801-*`, `r-802-*` and `r-803-*` in this folder.

Repeat it with `npm run build:web`, then:

- `node scripts/capture-recheck-797.mjs`: pictures and `report.json` in `out/recheck-797`
- `node scripts/check-recheck-797.mjs`: the actions, marked **A** below

BA is `tests/e2e/browser-auth.spec.ts`, WS is `workspace.spec.ts`.

## Web

| Screen and action                              | Role         | Expected                                                      | Seen                                                       | Result         |
| ---------------------------------------------- | ------------ | ------------------------------------------------------------- | ---------------------------------------------------------- | -------------- |
| Sign-in: welcome                               | Signed out   | One Sign in button, centered card                             | As expected at all sizes                                   | PASS           |
| Sign-in: returning                             | Signed out   | "Checking your invitation…", no button                        | As expected                                                | PASS           |
| Sign-in: failed                                | Signed out   | Says it didn't finish; Try again; no account data             | As expected; BA "refused callback"                         | PASS           |
| Sign-in: unavailable                           | Signed out   | Says VERA may be offline; Try now; retries                    | Works; shows "20:35"                                       | FAIL, #802     |
| Session ended                                  | Producer     | Private project hidden, Sign in again                         | Hidden; whole page replaced instead of the small notice    | FAIL, #772     |
| Your name: empty, typed, Tab, Enter            | New account  | Empty is refused with a message; saved after reload           | As expected (**A**, BA "573")                              | PASS           |
| Your name: Sign out                            | New account  | Signs out, creates no profile                                 | BA "538"                                                   | PASS           |
| No project yet                                 | No project   | Explains why; New project                                     | As expected                                                | PASS           |
| New project: Escape, Cancel, focus             | No project   | Focus goes to the header's New project button (design r2)     | As expected from both buttons (**A**, BA "573")            | PASS           |
| New project: empty, repeated, too long, failed | Producer     | Message in the dialog; text kept                              | As expected (BA "611 Home dialog")                         | PASS           |
| New project: create, reload                    | Producer     | Opens; in the list after reload with name, description, Owner | As expected (**A**)                                        | PASS           |
| Home: 6 projects, long name                    | Producer     | Rows readable, long name shortened                            | Fine at 1024 and wider; names cut and text overlaps at 760 | FAIL, #801     |
| Home: 25 projects, Tab to the last row         | Producer     | Row and its members list scroll into view                     | As expected (**A**)                                        | PASS           |
| Home: members list, Escape                     | Producer     | Lists people by role; Escape closes it                        | As expected (**A**, BA "611 Home list")                    | PASS           |
| Home: search, no match, Clear search           | Producer     | Filters name and description                                  | As expected; wide gaps inside the quotes, for #770         | PASS           |
| Home: Sort Name, Last update                   | Producer     | Order changes and returns                                     | As expected (**A**)                                        | PASS           |
| Home: open a project by keyboard               | Viewer       | Opens; header says Viewer, read only                          | As expected (**A**)                                        | PASS           |
| Home: loading                                  | Producer     | Says it is loading                                            | As expected; text larger than its neighbors, for #770      | PASS           |
| Home: list failed, Try again                   | Producer     | Says so, not "no projects"; loads on retry                    | As expected (**A**, BA "611 Home loading")                 | PASS           |
| Home: offline                                  | Producer     | VERA is unavailable; no project names left                    | BA "611 Home loading … offline session privacy"            | PASS           |
| Home: activity since the last visit            | Producer     | Coming later                                                  | "Last update unavailable", "Coming later"                  | deferred, #306 |
| No access to a linked project                  | Not a member | Names no project; same for one that doesn't exist             | As expected (BA "RS-DF-10 linked refusal")                 | PASS           |
| Go to your projects, reload                    | Not a member | Home; link gone; still Home after reload                      | As expected (**A**, BA "Not a member")                     | PASS           |
| Access check running, failed; Retry            | Not a member | Clear page; both buttons work                                 | Buttons work (**A**); page is unstyled                     | FAIL, #800     |

## Desktop

| Screen and action                            | Role        | Expected                                 | Seen                                                             | Result                |
| -------------------------------------------- | ----------- | ---------------------------------------- | ---------------------------------------------------------------- | --------------------- |
| Signed out; sign-in failed                   | Signed out  | Says so; Sign in                         | Works; developer wording; Account button blank at 760 with 125%  | FAIL, #803            |
| First visit: profile, first project          | New account | Profile and project saved                | WS "onboards a first Cognito desktop user"                       | PASS                  |
| No project: create one, reload               | Producer    | Opens again after reload                 | As expected (**A**)                                              | PASS                  |
| Project list failed, Connect                 | Producer    | Says it failed; loads on retry           | Said "Create your first project"; now says it failed (**A**, WS) | PASS after a fix here |
| VERA home, then choose a project             | Producer    | Home with nothing selected; choose again | As expected (**A**, RC "RS-DF-24 Desktop Home")                  | PASS                  |
| Designed Home, sign-in and no-access screens | Any         | Same as Web                              | Not built on Desktop                                             | BLOCKED on #736       |

## Fixed here

**Desktop said "Create your first project" when the list had only failed to
load.** Someone with projects could have made a duplicate. It now says "Your
projects didn’t load. Choose Connect to try again." The WS test "Desktop says
the project list failed, and Connect loads it" failed before the fix.
[After](r-797-desktop-list-failed-after.png)

## Pictures of what is still wrong

- [#800, access check failed](r-797-access-check-failed-1280.png)
- [#801, Home at 760 with 125% zoom](r-797-home-760-large-text.png)
- [#802, 24-hour time](r-797-unavailable-1280.png)
- [#803, Desktop with no project](r-797-desktop-no-project-760-large-text.png)

## Not proven

- The Mac app, a real sign-in provider, and Safari or Firefox.
- Independent review of the pictures.
- The required Check does not run these captures. It needs a role badge that
  sign-in and Home do not have, and its script was not to be edited here.
- The geometry check reads controls, not text. #801 was found by eye.
