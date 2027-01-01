# #287: one front door for Research and Authoring (Tier H design)

Status: **attacked by an independent reviewer on 2026-12-23; every finding is
settled in section 11, before product code.** Nothing here is live. The
Authoring path stays off unless configured, the tunnel switch is off by default,
and no deployment, database or live service is touched.

Baseline 2026-12-23: Research `25458fa7`, Script to Timeline `fae0bb0a`. Both
#1256 pull requests are on `main` (Timeline #1900, Research #759).

## 1. What #1256 already decided

Authoring's shared mode has exactly one seam for people:
`startSharedCatalogServer` takes a `BrowserAccountPort` (who has a session) and a
`VerifiedCatalogIdentityPort` (which catalog person a credential is). It then
checks membership, role, membership number and account-admission number in the
catalog on every request, every live frame and every save. This design supplies
those two ports from a signed handover. It adds no second membership check, no
second person record and no database change. Authoring's upgrade code must also
hand the signed header to that port, because today it passes only the cookie.

## 2. Proof that the live connection survives

`front-door/socket.ts` joins the browser's socket to Authoring's socket after the
gate has said yes. Bytes are copied, not interpreted, so the ticket, frames,
pings, close codes and back-pressure stay end to end.

Run against the real shared Authoring server on a throwaway PostgreSQL 16, under
its restricted login, with two people typing at once:

| Question                              | Result                                                                                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Edits lost or reordered               | 4 runs of 25 s, 3 of them at the same time on one machine: 576 edits in each measured run, all present at both ends, nothing unsynced |
| One-use ticket                        | Second use of the same ticket: 403 through the relay                                                                                  |
| Browser closes (code 4000)            | Both sockets gone                                                                                                                     |
| Authoring closes for a removed member | The browser receives 4403                                                                                                             |
| Authoring stops                       | The browser receives 1001; about 50 stops, 12–45 ms each                                                                              |
| Relay drops both sides                | The browser sees 1006                                                                                                                 |
| Heartbeats                            | 10 s pings answered through the relay                                                                                                 |

The connection passes reliably, so the fallback in the issue (send Script
addresses to Authoring from the tunnel) is **not** used. It would also break the
later "No bypass" rule. The ten-minute run is `npm run front-door:live-edit`.

## 3. Every Authoring address, and its gate

The adapter matches the **raw, undecoded** path against this closed list. A path
that is not listed is 404 and never reaches Authoring.

| #   | Address                                                                                                                   | Methods               | Origin              | CSRF                | Notes                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------- | --------------------- | ------------------- | ------------------- | ------------------------------------------------------------------- |
| 1   | `/p/<project>/authoring`                                                                                                  | GET                   | not required        | –                   | The page. Also needs membership                                     |
| 2   | `/next/<file>.js`, `.css`, `/next/fonts/<face>.ttf`, `/next/youtube-logo.svg`                                             | GET                   | if sent, must match | –                   | Page files                                                          |
| 3   | `/<name>.js`, `/<name>.css`, `/contracts/browser/authoring-v2-json.js`, `/contracts/browser/graphic-background-effect.js` | GET                   | if sent, must match | –                   | Named shared page files and browser contract modules                |
| 4   | `/authoring/account`                                                                                                      | GET                   | if sent, must match | –                   | Who is signed in, and the CSRF token                                |
| 5   | `/authoring/account/sign-out`                                                                                             | POST                  | required            | required            | Answered by the front door itself                                   |
| 6   | `/authoring/projects/<project>[/…]`                                                                                       | GET, POST, PUT, PATCH | required unless GET | required unless GET | Script data, comments, history, and the pages' own pairing requests |
| 6a  | `/authoring/projects/<project>/agent-pairing-offers/<id>`, `…/agents/<id>`                                                | DELETE                | required            | required            | Revoke a pairing offer or a paired agent                            |
| 6b  | `/authoring/projects/<project>/dictionary/words/<word>`                                                                   | DELETE                | required            | required            | Remove a dictionary word                                            |
| 7   | `/authoring/projects/<project>/collaboration-ticket`                                                                      | POST                  | required            | required            | One-use ticket                                                      |
| 8   | `/authoring/research/<project>/…`                                                                                         | GET                   | if sent, must match | –                   | Library reads                                                       |
| 9   | `/authoring/<command>`                                                                                                    | POST                  | required            | required            | Editing commands                                                    |
| 10  | `/api/problem-reports`                                                                                                    | POST                  | required            | required            | Report a problem                                                    |
| 11  | `/authoring/projects/<project>/collaboration`                                                                             | upgrade               | required            | ticket              | Live editing                                                        |

Every row needs a live session. Page files (rows 2 and 3) are the same public
source for everybody. For local or globally enabled access their session is checked
in memory only: no database read and no maintenance lease. One script page loads
about 370 of them. For outside access relying on the named list (section 6), these
files need a verified catalog session under the ordinary shared maintenance lease
and bounded request accounting. Their handover still carries no person or CSRF.
Named-only sign-out also verifies the session, under a separate bounded lookup
lease that ends before durable revocation takes its own lease.

Deliberately **not** listed:

- `/v1/…`: the build agent's own calls (consume a pairing, heartbeat, fetch work)
  and the raw API. They stay local and machine-authenticated.
- `POST /authoring/projects` and first open of a script: #286 owns them.
- `/authoring/account/sign-in`, `/authoring/session`, Authoring's own `/` and
  `/next/` pages: the front door has the only sign-in and the only page address.

### Order of checks

A live-editing upgrade is routed through the same Fastify instance as an ordinary
request, so it passes the same hooks in the same order. There is no second copy of
the gate for upgrades.

1. Cloudflare Access token (public listener), or loopback, exact host and no proxy
   header (the Mac-only listener from #271). First, so a stranger costs nothing.
2. Shared maintenance admission, except for page files.
3. Exact `Host`, no bearer credential, no untrusted forwarded header; then the
   pilot's update hold.
4. The tunnel switch and named account list (section 6). Only when the old rule
   would refuse an outside request and the list is nonempty, verify the session
   and its canonical catalog account ID before deciding admission. Do not look up
   project membership or contact Authoring to decide this gate.
5. The address list above, inside the route's own hook. Never "if it looks like an
   Authoring address, gate it".
6. `Origin`, exact, on every change and every upgrade. If a GET sends one, it must
   match too. A page load or bookmark sends none and works.
7. The session, its idle and absolute limits, and account admission in the catalog
   (reuse the verified session from step 4 when applicable).
8. The session's CSRF token on every change.
9. For the page, membership of that project.

Checks 1–3 are today's hooks. They change in two ways: the Access check moves ahead
of the lease, and route rules hold for the matched route as well as its text. A signed-out page load goes to sign-in
and comes back to the same address. A person who is not a member is sent to
`/p/<project>/research`, which already explains that.

## 4. The handover

One header, `x-vera-front-door: v1.<claims>.<signature>`. The claims are the
person's catalog id, an opaque session id, the session's CSRF token, the session's
last possible moment, the time, and the exact kind (`http`, `upgrade`, `asset` or
`control`), method and path. `asset` and `control` name no person. The signature is HMAC-SHA-256 with the shared secret.

- The secret itself never crosses the wire. If another program were listening on
  Authoring's port, it would not receive the secret or the person's cookie.
- Authoring answers each statement with its own HMAC over it, in
  `x-vera-front-door-answer`. The front door serves nothing, and joins no live
  connection, without a correct answer. Otherwise a program that took the port while
  Authoring was stopped could serve script on VERA's own address.
- One header means there is no unsigned identity field to forge or half-strip. A
  repeated header is joined by Node, fails to parse and is refused.
- The session id is derived from the store's key by hashing, so Authoring can
  never turn it back into a cookie.
- The CSRF token is the front door's own. Both services check the same token, so
  Authoring's session-bound anti-forgery check stays on every change.
- The secret is a private file (owner-only, 0600, 43–128 characters), read by
  both services at start. It is never in an environment value, a log or Git.

Authoring checks the signature, the 30-second window and the exact kind, method
and path **before reading a body**, on requests and upgrades. Without a valid
handover every address on its port answers 403, page files included. The only
exceptions are the build agent's own addresses, which keep their own credentials
and ignore this header.

Inside Authoring the two #1256 ports are filled from the handover. The bearer they
exchange is made with a key that exists only in that process, so nothing sent to
the port can be one.

A live connection outlives the 30-second window. Its handover is verified once at
the upgrade; from then on Authoring asks "has this session ended, or reached its
last moment?" before every frame, together with the catalog checks from #1256.

### What is removed

Requests are rebuilt from an **allow-list**, not cleaned with a block-list. Only
these browser headers go on: `accept`, `content-type`, `content-length`,
`sec-fetch-site`, `x-vera-authoring`, `x-vera-csrf`, `x-vera-write-session`,
`x-vera-frame-name`, `-length` and `-offset`; for upgrades the WebSocket key and protocol. Cookies, bearer
credentials, `cf-*`, `forwarded`, `x-forwarded-*` and any `x-vera-front-door*` from
the browser are never copied. `Host` and `Origin` are replaced with Authoring's own
loopback values after the front door has checked the real ones. Each request uses its own connection (`connection: close`, no reuse), `content-length`
is dropped on GET, and a body without a stated length is refused, so the two
services can never disagree about where a request ends.

Responses use an allow-list too: `content-type`, `content-length`,
`content-disposition`, `content-security-policy`, `cache-control`,
`cross-origin-resource-policy`, `referrer-policy`, `x-content-type-options` and
`x-vera-library-cut`. Authoring can never set a cookie on VERA's address.

## 5. How connections end

| Event                                           | What happens                                                                                                                              |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Sign-out in any tab, from either mode           | The session ends in memory. Authoring is told and closes that session's connections with 4401; the browser discards the old binding       |
| Idle or absolute expiry                         | A 5-second check of every session with an open connection ends it the same way, without counting as activity                              |
| Account disabled, or Cognito refuses a refresh  | Same path                                                                                                                                 |
| Mac-only session replaced by a new launch       | Same path                                                                                                                                 |
| Removed from a project, or role changed         | #1256: no further frame after the removal commits; the connection closes with 4403 or 4409, at the latest on Authoring's 5-second recheck |
| Authoring unreachable or slow to answer         | One second after a session ends, the front door drops the sockets itself. It never depends on Authoring to end access                     |
| Front door stops or crashes                     | Its sockets close, so Authoring's do                                                                                                      |
| Saving is paused (low disk) or blocked (backup) | New live connections are refused and open ones close within 5 seconds, so typing never bypasses the pause. Signing out still works        |
| Maintenance drain                               | Connections are closed before the listener, so a backup never waits for a typist                                                          |

A connection is registered before a second session check. A sign-out therefore
either finds it registered, or is found by that check.

Authoring remembers ended session ids until their last possible moment, so a
request already in flight cannot open anything for a session that has just ended.

**Is this Library item used? (#1058)** Research signs one more message for no
person: `POST /front-door/library-item-use?item=<id>`, answered `{ "used": true }`
or `{ "used": false }`. It covers every project's script and names none of them.
Research takes only a signed answer within five seconds; anything else is "unknown".

**Activity.** A session ends after 30 idle minutes, and typing travels on the live
connection, where the front door's session clock cannot see it. Without care, a
person who only types would be signed out mid-sentence. The relay therefore reads
frame headers and the first byte of each browser message, and counts only submitted
edits (`clientUpdate`). Presence and heartbeats, which an abandoned tab also sends,
do not count. The person's own browser can fake activity, up to the absolute limit;
so can any request today. The 5-second check goes through the session store's own
`get`, so account admission and the Cognito refresh still apply to someone who only
types.

## 6. The tunnel switch

`AUTHORING_THROUGH_TUNNEL` is off unless it is exactly `true`. While it is off, the
public listener serves an Authoring address only when **all** of these hold: the
peer is loopback, no proxy or Cloudflare header is present, and `Host` is a loopback
name. The real public host never satisfies the third, so a tunnel that dropped its
headers is still refused. The Mac-only listener from #271 is never a tunnel target
and refuses proxy headers itself, so Authoring works there: that is "from the Mac
itself". With no named list, the refusal is 403 `authoring_not_available`, before
the session is read.
The page address is the one exception (#306): it goes to the same project's
`/p/<project>/research`, from the address alone, so it says nothing about whether
the project exists. It does so without Authoring configured too. `/api/session` and
`/api/home` report the same answer as `authoringGated`; there is no second switch
for home or the header.

`AUTHORING_PEOPLE` (#1191) adds a server-only list of VERA catalog account IDs.
While the tunnel switch is off, a verified signed-in account on this list can
also reach Authoring from outside the Mac. This does not grant membership or
change project roles, session limits, exact Origin, CSRF, maintenance or Pause
access checks. A signed-out or unlisted person is refused in the same way as
before, regardless of the project; a listed non-member is still sent to Research.
No identity or proxy header can establish a listed account. The list cannot open
Authoring when the service is unconfigured, and the global switch still allows
all otherwise authorized people. Research sign-out remains available even when
Authoring is gated.

The list is an immutable startup setting; removal takes effect on restart. The
service closes its live connections on shutdown, and the removed account cannot
reopen an outside connection with an otherwise valid session. Signing out also
ends the live connection. Local access remains unchanged. The pilot's status
reports only the count of distinct configured accounts (applied on restart),
never their IDs. This is not a deployment instruction or permission to add anyone.

Home also says who last changed each script (#1103). Research asks Authoring with a
signed `control` message, `POST /front-door/last-changes?person=<id>`, and never for a
gated person. The answer is, for each open project of that person, the id of whoever
made the latest change and its time. Research names only a current member and stores
nothing. Without a good answer within half a second, home says "Last update
unavailable". An older Authoring refuses the message, which reads the same. "New"
counts from when the person last opened that project's Authoring page.

## 7. Configuration, off by default

| Research setting                   | Meaning                                                                                                                         |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `AUTHORING_PORT`                   | Authoring's loopback port. Absent: no Authoring address exists                                                                  |
| `AUTHORING_FRONT_DOOR_SECRET_FILE` | The shared secret's private file                                                                                                |
| `AUTHORING_THROUGH_TUNNEL`         | Section 6                                                                                                                       |
| `AUTHORING_PEOPLE`                 | Comma-separated canonical VERA account UUIDs; absent or blank means none. Trim and deduplicate; invalid entries refuse startup. |

The first two come together or not at all, need browser sign-in, and are refused
unless Research runs on the shared catalog. A person id is only meaningful there.

## 8. Research addresses

`/p/<project>/research` opens the project and `?sourceId=` opens a source in it.
`/?projectId=…&sourceId=…` redirects there; other parameters are kept. These work
with or without Authoring configured.

## 9. Rejected

| Alternative                                                           | Why not                                                                                       |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Tunnel straight to Authoring, repeating the checks there              | Two gates to keep equal, and "No bypass" forbids it. The relay passes, so it is not needed    |
| A general reverse proxy                                               | Forwards what nobody listed                                                                   |
| Sending the shared secret, or separate `person` and `session` headers | One wrong strip becomes an identity. Another program on the port would learn a lasting secret |
| Authoring calling back to ask whether a session is live               | A second session authority, a circular start-up, and a call per frame                         |
| Sharing the session cookie or store                                   | Gives Authoring the power to be the person everywhere                                         |
| Ending WebSockets in the front door and re-sending messages           | A new dependency, and it would own flow control and close codes for no gain                   |
| Upgrade checks written separately from the hooks                      | Two copies drift; the unsafe one is the one nobody sees                                       |

## 10. Accepted limits

- A program running as the same Mac user can read the secret file. That is already
  true of the database password.
- The body is not signed. Changing it needs control of loopback traffic.
- A program that takes Authoring's port while Authoring is stopped would still
  receive what a browser sends until its first answer is refused: a request body, a
  ticket, and that session's CSRF token. It cannot use them without the cookie.
- The front door answers from sessions in memory. Since #850 the hosted sign-in is also
  saved in one encrypted file, so a restart keeps it; the Mac-only launcher still ends.
  Every ended session goes through one function, which saves the file and tells Authoring.
  Explicit browser logout first commits the session-key digest to the catalog (#966).
  Admission checks that fence even for sessions loaded from a readable stale vault.
  If the catalog cannot confirm revocation, logout returns an error without clearing
  the cookie, so the browser can retry. The digest contains no cookie or provider token.
- While Cognito cannot be reached, a session that is due for renewal is answered 503 and
  its live connection closes. Nobody is signed out, and signing out still works.

## 11. What the attack found, and the settlement

A fresh reviewer who did not write this attacked it with experiments.

| #   | Severity      | Finding                                                                                                                                                                 | Settlement                                                                                                                                                                                      |
| --- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | High          | Each request takes a durable maintenance lease. Hundreds of page files at once time out, and one timed-out release stopped the service until restart                    | Page files take no lease. Research's copy of the lease queue now has the fix Authoring's copy already had. The Access check runs before the lease. Tested with 400 files at 50 at a time        |
| 2   | High          | Existing route rules were decided only on the text of an address                                                                                                        | They hold for the matched route too, with tests. The Authoring list always ran inside the route's own hook                                                                                      |
| 3   | Medium        | Authoring never proved it was Authoring                                                                                                                                 | The signed answer in section 4                                                                                                                                                                  |
| 4   | Medium        | Signing out was refused while saving was paused, and live typing ignored the pause                                                                                      | Both settled in section 5                                                                                                                                                                       |
| 5   | Medium        | Traps in routing an upgrade through Fastify: a reset during the gate, refused sockets left open, a lease never returned, closing too late, and other `Upgrade` requests | An error listener from the first moment; refused sockets are destroyed; the handler waits for the connection's end; closing in `preClose`; only the exact live address is treated as an upgrade |
| 6   | Low to medium | "Counts only stored edits" was untrue                                                                                                                                   | Reworded, and accepted: see Activity                                                                                                                                                            |
| 7   | Low to medium | One person could use up shared capacity                                                                                                                                 | The frame reader no longer copies; one large save at a time for each session; 16 live connections for each session                                                                              |
| 8   | Low           | Order of the update hold, `content-length` on GET, missing response list, odd upstream statuses                                                                         | Corrected here and in the code. Unknown refusal codes become 503                                                                                                                                |

### One person's share (#890)

Every Authoring request except page files and signing out takes one of the person's
20 running places (60 a project) **before** it may wait for a maintenance lease or
ask the database anything. The person is read from the session in memory; that only
decides whom to count. A request over the limit waits; past 100 waiting it is
refused with 429. The place is given back once, when Authoring has answered, even if
the browser left earlier: leaving early must not start more work. For the same reason
Authoring hears of a request only once its whole body has arrived (large saves, one
at a time for each session, are still passed on as they come).

A live connection holds a place only until it is open. Its edits are paced where the
relay already recognises them: past 40 in 2 seconds for one person, the stream is held
at that edit and then goes on, so nothing is dropped, refused or reordered. Edits held
when a browser leaves still follow it, for at most 30 seconds; ending access drops them. A person far past
the limit who closes the tab while the page still says it is saving can lose what the
browser had not sent yet, as with any unsaved page.

`npm run front-door:busy-person` measures it over both real services.

## 12. As built

| Part                                     | Where                                                                        |
| ---------------------------------------- | ---------------------------------------------------------------------------- |
| Address list, gate, forwarding           | Research `apps/cloud-api/src/front-door/{addresses,adapter}.ts`              |
| Live-connection relay                    | `front-door/socket.ts`                                                       |
| Signed statement and answer              | `front-door/handover.ts`; Authoring `project-service-host/src/front-door.ts` |
| Session-end signal                       | `browser-auth/{sessions,routes,owner}.ts`                                    |
| `/p/<project>/research` and the redirect | `front-door/web-app.ts`, `apps/web/src/project-address.ts`                   |
| Whole path over both real services       | `scripts/front-door/`                                                        |

From Research, regenerate the snapshot using a current Script to Timeline
checkout with its npm dependencies installed:

```sh
node scripts/front-door/authoring-routes.mjs /path/to/vera-script-to-timeline \
  > apps/cloud-api/src/front-door/authoring-routes.json
```

The script reads the service's path literals and patterns, including its raw
API and control routes. It asks Authoring's asset handler which files,
generated assets and bundled fonts it serves. It expands finite alternatives
into address templates. Every retained pattern has explicit front-door
examples in `addresses.test.ts`. The snapshot was verified against Authoring main
at `c27540cc1b77fdd222f472a6fe47e018206d3f39`. The paid requests, paid work,
presenter cut dock and intro/outro scripts and styles use the existing GET-only
page-file rule. Intro/outro versions and pictures use the existing project-scoped
data rule, as do the cached preview plan and its audio. The raw `/projects/…`
and `/v1/projects/…` paths remain refused. The named YouTube logo is a page file; other
SVG paths are not admitted. Review additions against the address table before
updating the snapshot. With `VERA_AUTHORING_CHECKOUT` set, the tests name every addition
and removal against that checkout. GitHub's Research and Authoring together
workflow runs this comparison before merging.
`shared-host.postgres.test.ts` exercises a lost GitHub reply and checks report
readiness before and after restarting Authoring. Run it with an Authoring
checkout that includes Script to Timeline #2521 for retry deduplication and
the token-free readiness flag. An older running Authoring process reports
`setup unknown` in Research's status.

**The ten-minute edit, 2026-12-23** (`npm run front-door:live-edit`): two people,
7,345 edits in 600 seconds, none missing, none repeated, the same text on both
screens and in the saved script, no connection closed, and the slowest measured
arrival 223 ms. It ran on Linux with both services, PostgreSQL and other test
suites on one machine; not on the Mac and not through Cloudflare. A 12-second
version is an ordinary test wherever `VERA_AUTHORING_CHECKOUT` is set.

The start commands, LaunchAgents, backups and refusals that were left out of the
first slice are sections 13 to 15.

## 13. Switching it on: commands, launchd, backups (design, 2026-12-23)

Status: **attacked by a second fresh reviewer; all 16 findings are settled in section
14, before any code.** The text below is the settled design. Off unless one setting is
on. Nothing here is installed, and nothing touches a live service.

### 13.1 One setting

`PILOT_SHARED_CATALOG=on` in `pilot.env` selects all of it. Absent or `off`, every
command and every LaunchAgent is exactly what it is today, byte for byte. Any other
value is refused.

With it on, the host also reads `shared.env` beside `pilot.env` (0600, same format).
It holds places, never secrets:

| Setting                                           | Meaning                                                     |
| ------------------------------------------------- | ----------------------------------------------------------- |
| `SHARED_PG_PORT`, `SHARED_OPERATOR_LOGIN`         | The local PostgreSQL port, and its superuser's name         |
| `SHARED_SECRETS_DIR`                              | One private folder (0700) with the six files below          |
| `SHARED_JOURNAL_PRIMARY`, `SHARED_JOURNAL_SECOND` | The two journal folders, on two disks                       |
| `SHARED_JOURNAL_SAME_DISK` (optional)             | `on`: one disk, and an encrypted copy in iCloud (#1238)     |
| `SHARED_ASSETS_ROOT`                              | Files of databases opened by an update or a restore         |
| `SHARED_COUNTDOWN_ROOT`                           | Authoring's countdown clips                                 |
| `SHARED_AUTHORING_PORT`                           | Authoring's loopback port                                   |
| `SHARED_AUTHORING_REPO`                           | The Script to Timeline checkout that updates are built from |

Secrets are six files (0600, owned by this user, no links) with fixed names:
`research.password`, `authoring.password`, `broker.password`,
`maintenance.password`, `operator.password`, `front-door.secret`. Each process reads
only its own. A seventh, `intake.token`, is optional: Authoring reads it so that "Report a
problem" can file. The gate and the broker's socket live in `PILOT_HOME/shared`.

`AUTHORING_PORT` and `AUTHORING_FRONT_DOOR_SECRET_FILE` in `pilot.env` are then
refused, because there must be one source. `AUTHORING_THROUGH_TUNNEL` keeps its own
meaning (section 6) and stays off. `AUTHORING_PEOPLE` also keeps its own meaning
and is empty by default.

In shared mode the database and the file folders come from the record below, for every
command, including the project export. `PILOT_PG_URL` and `PILOT_OBJECT_ROOT` are then
ignored.

**Turning it off again.** Once the gate's `fence.json` exists, `off` is refused by every
command. Otherwise Research would quietly start on the old, stale database and the two
would drift apart.

### 13.2 What is open: one record

An update or a restore changes the database name, both file roots and both releases.
So these are not settings. `state/shared-release.json` records what was last opened:
the identity (deployment, database, epoch), both commits and release folders, the file
roots, and the approved digests. Only the host writes it, after the gate opens. Every
start compares it with the gate's own `fence.json`.

`state/shared-operation.json` is written before an operation touches anything, the
first opening included, and removed at its end. It names the operation, its kind, its
owner process, what was open before and what would be open after. It is also the lock: a
second operation, `start`, `connect` and `install` are refused while it exists. `stop`
and `disconnect` still work: they save the consent and close the tunnel, and the
operation reads the consent again before it starts anything. The older
`state/update.json` is never written in shared mode.

### 13.3 The start commands

| Command         | Runs                                                                       |
| --------------- | -------------------------------------------------------------------------- |
| `run-broker`    | The journal broker, in the launchd process itself                          |
| `run-authoring` | Supervises Authoring's own `serve:shared` from its recorded release folder |
| `run-api`       | As today, but starts Research's shared entry point                         |
| `run-worker`    | As today, with the shared infrastructure                                   |

Authoring's `serve:shared` receives paths, ports and the expected commit, never a
password or a secret. It reads `authoring.password` and `front-door.secret` itself.

**Order.** launchd starts everything at once after a login. The API and the worker
wait up to 60 seconds for the broker's socket. Authoring needs only PostgreSQL.
Research works without Authoring, and answers 503 on Authoring addresses until it is
back.

**A broker that crashed** leaves its socket file. `run-broker` records its process
before it listens, and removes a leftover socket only if the recorded process is gone
and nothing answers on it. macOS allows 103 bytes for a socket path; longer is refused.

### 13.4 Refusal at start

Before a process is started or a lease is taken, the command checks everything below
and prints one line per thing that is missing. It names files and settings, never
contents.

1. `shared.env` is private, complete and consistent: ports all differ, folders are
   private, outside the backup folder, and the journals are on two disks.
2. This process's own secret files exist, are private and well formed.
3. The record exists, the gate is open, and both say the same deployment, database
   and epoch.
4. Versions: this folder is the recorded Research release; the Authoring folder is
   the recorded Authoring release; and both releases carry the same number in
   `shared-host.json`, which changes whenever the handover, the gate's files or the
   start command change.
5. The database accepts this process's login, and its migrations are exactly this
   release's.
6. For Authoring, its port is free. For the API and the worker, the broker answers.

The last refusal is kept for `status`. launchd tries again after 15 seconds, so a
piece that arrives late starts by itself.

### 13.5 LaunchAgents

Two more entries, `com.vera-research.pilot.broker` and `.authoring`, from the same
`renderPlist`, with the same `Disabled`, consent and log rules. They follow the saved
"API on" consent. A plist holds the path of `pilot.env` and nothing from `shared.env`.
In shared mode the API, Authoring and the broker get 150 seconds to stop, and their
supervisor 120, because a drain may use 90. The worker keeps 40: a transcription cut
short is claimed again later, as it is today.

`install` writes all seven, and `--dry-run` prints them. Every plist is computed from
the record and the settings, so a rollback or a recovery writes them again instead of
keeping copies. With the setting off and no shared catalog ever opened, `install`
stops, disables and removes the two extra entries.

### 13.6 Operations

`backup`, `drill`, `update` and `status` keep their names and select the shared
functions from #1256. All of them run under `state/shared-operation.json`.

**One way to stop, whatever was running.** #1256 closed the gate first and then needed
a receipt from exactly four live processes. On a real Mac a service may be off, crash
looping, or busy. The host now does this instead:

1. Stop all four launchd entries, the broker last, and wait until launchd no longer
   knows them. Each service finishes accepted work, as it does for `stop`.
2. Read every lease. If its process is still alive, nothing is closed: the services
   start again and the operation fails, naming the service.
3. Close the gate. Only a lease whose process is provably gone is retired, with a
   permanent note. A lease of a live process still refuses.
4. Switch off the three logins, end their sessions, and prove none is left.

So nothing can still be writing: no process, no login, no session. A service that was
off or down needs no special case. An unclean stop is reported. The older four-receipt
path stays as it is for its own callers.

- **`backup`** is `runSharedNightlyBackup`; **`drill`** is the same with
  `drill: true`, so it also takes a backup. Results go to the same run records,
  notification and monitor as today. `state/shared-backups.json` lists each backup
  with its time, releases and approved digests.
- **Retention** applies today's rule to that list only. The backup an unfinished
  update needs is never pruned. Release folders are never deleted automatically.
- **`update`** builds both `main` branches, checks the contract numbers and that each
  new release loads. It then rehearses on a throwaway PostgreSQL cluster with the same
  server version, operator name and database owner: a clean install of the running
  pair, dumped and restored once, then the new pair's migrations. Its digests become
  the approved ones. Then `runSharedUpdate`. The marker in the new Research folder
  keeps the public listener, the worker **and Authoring's build-agent addresses**
  closed until every service is healthy. "Committed" is recorded before the marker goes.
- **If the new pair opens but does not start**, saving is still closed.
  `update --recover` tries the start again. `update --undo` restores the backup the
  update took, with the previous releases; it is refused once committed. It has a
  restore's side effects (invitations, open joining, pairings), and says so.
- **`restore OPERATION [--owner PROJECT=USER]`** is `runSharedRestore` for one listed
  backup. It checks the release folders before it stops anything. The standalone
  `recover FILE DIR` is refused in shared mode.
- **`shared-recover`** finishes whatever stopped part-way. A failed operation runs it
  by itself. It first proves the operation's owner is gone, stops all four entries,
  and proves every leaseholder gone. Only then does it remove a left-over
  `update.lock` or `gate.lock`; a journal `writer.lock` goes only if both copies and
  the anchor agree. Then:

| Gate                                                  | What it does                                                                |
| ----------------------------------------------------- | --------------------------------------------------------------------------- |
| Open, equal to the record                             | Starts the services                                                         |
| Open by the recorded operation, same database         | Writes the record for the same pair, then starts                            |
| Open by the recorded operation, that operation's copy | Writes the record for the new pair, then starts                             |
| Open, but a membership change never finished          | Closes under a new operation, settles the change, reopens the same database |
| Closed by an operation, or by the broker              | Settles any membership change and reopens the database that was running     |
| Never opened                                          | Clears the operation; nothing was running                                   |
| Anything else                                         | Refuses and changes nothing                                                 |

- **`shared-activate`** opens a provisioned catalog for the first time and writes the
  first record. The cutover (#288) runs it. It refuses a PostgreSQL that accepts a
  wrong password.
- **`status`** adds both services, the pair of releases, whether the gate is open,
  an unfinished operation, the last refusal of each service, and a signed probe that
  the **running** Research makes with the secret it holds. It proves the program on
  Authoring's port is Authoring and that the two hold the same secret.

### 13.7 Never through the tunnel

The generated tunnel configuration has one origin, Research's public port. The
settings refuse an Authoring port equal to any other port of the pilot. If someone
points a tunnel at Authoring's port anyway, every address already needs a signed
statement, except the build agent's. Those are now refused too when a request carries
any proxy or Cloudflare header.

### 13.8 Limits accepted here

- The nightly backup now stops both services for its duration. Today it only pauses
  saving. Hosted sign-ins survive it (#850); the Mac-only launcher is opened again.
- A restore or an undo deletes the saved sign-ins while Research is stopped. They are
  newer than the restored catalog, and "everyone signs in again" must stay true.
- Countdown clips are not in the backup (#1256 does not collect them; one may be
  1 GB). They are immutable and stay in place, so a restore on the same Mac finds them.
- After a power cut during an operation, both services stay closed until
  `shared-recover` is run. `status` says so first.
- A power cut in the few milliseconds of writing a lease file, or between the two
  journal copies, still needs a person. Recovery refuses and names the file.
- An unclean stop no longer blocks a backup. What that process had committed is in the
  backup; what it had not is rolled back, as in any crash.
- An update or restore leaves the replaced database closed on disk.

## 14. What the second attack found, and the settlement

A different fresh reviewer ran the existing code against the draft of section 13. No
path to a torn backup was found. The serious findings were all ways to stay closed.

| #   | Severity | Finding                                                                                          | Settlement                                                                                                                                 |
| --- | -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | High     | A transcription running at backup time leaves no receipt, and closes both services for the night | The new way to stop needs no receipt. A failed operation recovers by itself                                                                |
| 2   | High     | `gate.lock` and `update.lock` are held for the whole copy, and a crash leaves both               | `shared-recover` removes them after the proofs in 13.6; `writer.lock` only if both journal copies agree                                    |
| 3   | High     | Three crash states needed four live processes that could never start                             | Same new way to stop. The gate also writes its list of leases before it closes, so no crash falls between the two                          |
| 4   | High     | After a reboot launchd has reloaded the entries, and recovery refused                            | Recovery stops the entries first                                                                                                           |
| 5   | High     | Start times read twice never matched; stopping was checked once; the supervisor killed too early | No comparison of start times between two reads. `ps -o lstart` in UTC for "is this a later process". Stopping is polled. Times are in 13.5 |
| 6   | High     | Authoring refuses to start from a release folder, which has no Git                               | A release folder is recognised by its manifest, which also names the commit                                                                |
| 7   | High     | "Down after 45 seconds" could turn a slow start into an outage                                   | Stand-ins and process records are dropped. Leases are read while everything can still be put back                                          |
| 8   | Medium   | Build agents could save during an unfinished update, and undo would lose it                      | Authoring obeys the same marker. "Committed" is durable and ends undo                                                                      |
| 9   | Medium   | Writing `update.json` would block every shared step                                              | Never written in shared mode                                                                                                               |
| 10  | Medium   | "Was ever opened" had no evidence; some commands read the old database                           | `fence.json` is the evidence. The operation is recorded before the first opening. Every command takes its target from the record           |
| 11  | Medium   | "One epoch later" does not say who opened the gate                                               | The gate must name the recorded operation. The copy's name contains that operation                                                         |
| 12  | Medium   | Commands could interfere between stages, or start what was switched off                          | 13.2. Consent is read again before starting                                                                                                |
| 13  | Medium   | Retention ignored shared backups, or could delete one still needed; the list could miss one      | 13.6. Recovery adds a verified backup that was not listed yet                                                                              |
| 14  | Low      | The probe tested the file, not the secret Research had loaded                                    | The running Research makes the probe                                                                                                       |
| 15  | Low      | Swapped passwords go unnoticed if PostgreSQL trusts loopback                                     | `check` and `shared-activate` prove that a wrong password is refused                                                                       |
| 16  | Low      | Rehearsal digests depend on the operator's name and on column numbers                            | Same operator, owner and server version, and one dump and restore before the new migrations                                                |

## 15. Sections 13 and 14 as built

| Part                                            | Where (Research `scripts/pilot-host/` unless noted)           |
| ----------------------------------------------- | ------------------------------------------------------------- |
| The switch, `shared.env`, secrets               | `shared-config.ts`                                            |
| The record, the operation note, the backup list | `shared-state.ts`                                             |
| Checks before a start, the broker's start       | `shared-start.ts`                                             |
| `SharedHost`, all operations, recovery          | `shared-host.ts`                                              |
| Rehearsal of an update                          | `shared-rehearse.ts`                                          |
| `status` in shared mode                         | `shared-status.ts`                                            |
| Research's shared entry point, the signed probe | `apps/cloud-api/src/shared-main.ts`, `front-door/handover.ts` |
| Authoring's start command `serve:shared`        | Script to Timeline `project-service-host/src/serve-shared.ts` |
| The two contract numbers                        | `shared-host.json` in both                                    |
| Commands and LaunchAgents                       | `cli.ts`, `launchd.ts`                                        |
| Whole path, faults, updates                     | `shared-host*.postgres.test.ts`, `testing/`                   |

Added while building:

- One Node program runs both services, and Authoring needs 24.19 or later. Its start
  command refuses an older one, and an update checks this before anything stops.
- When the broker closes the gate, the services that then stop leave ordinary
  receipts. The new way to stop accepts a receipt as well as a retired lease.
- Two optional settings in `pilot.env`: `PILOT_AUTHORING_RELEASE`, an already built
  Authoring folder for the first opening, and `PILOT_START_TIMEOUT_MS`.
- Producer Controls uses the same record. Its "restore a test copy" is refused in
  shared mode; its recovery test runs the shared drill.

The tests run the generated LaunchAgents under a small stand-in for launchd on Linux.
What only a Mac can show is listed in `docs/operations/shared-catalog.md`.
