# #287: one front door for Research and Authoring (Tier H design)

Status: **design for attack, before product code.** Nothing here is live. The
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
second person record and no database change.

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

| #   | Address                                                                | Methods               | Origin              | CSRF                | Notes                                                               |
| --- | ---------------------------------------------------------------------- | --------------------- | ------------------- | ------------------- | ------------------------------------------------------------------- |
| 1   | `/p/<project>/authoring`                                               | GET                   | not required        | –                   | The page. Also needs membership                                     |
| 2   | `/next/<file>.js`, `.css`, `/next/fonts/<face>.ttf`                    | GET                   | if sent, must match | –                   | Page files                                                          |
| 3   | `/<name>.js`, `/<name>.css`, `/contracts/browser/authoring-v2-json.js` | GET                   | if sent, must match | –                   | Page files shared with the older screen                             |
| 4   | `/authoring/account`                                                   | GET                   | if sent, must match | –                   | Who is signed in, and the CSRF token                                |
| 5   | `/authoring/account/sign-out`                                          | POST                  | required            | required            | Answered by the front door itself                                   |
| 6   | `/authoring/projects/<project>[/…]`                                    | GET, POST, PUT, PATCH | required unless GET | required unless GET | Script data, comments, history, and the pages' own pairing requests |
| 7   | `/authoring/projects/<project>/collaboration-ticket`                   | POST                  | required            | required            | One-use ticket                                                      |
| 8   | `/authoring/research/<project>/…`                                      | GET                   | if sent, must match | –                   | Library reads                                                       |
| 9   | `/authoring/<command>`                                                 | POST                  | required            | required            | Editing commands                                                    |
| 10  | `/api/problem-reports`                                                 | POST                  | required            | required            | Report a problem                                                    |
| 11  | `/authoring/projects/<project>/collaboration`                          | upgrade               | required            | ticket              | Live editing                                                        |

Every row needs a live session, page files included. Deliberately **not** listed:

- `/v1/…`: the build agent's own calls (consume a pairing, heartbeat, fetch work)
  and the raw API. They stay local and machine-authenticated.
- `POST /authoring/projects` and first open of a script: #286 owns them.
- `/authoring/account/sign-in`, `/authoring/session`, Authoring's own `/` and
  `/next/` pages: the front door has the only sign-in and the only page address.

### Order of checks

A live-editing upgrade is routed through the same Fastify instance as an ordinary
request, so it passes the same hooks in the same order. There is no second copy of
the gate for upgrades.

1. Shared maintenance admission; the pilot's update hold.
2. Cloudflare Access token (public listener), or loopback, exact host and no proxy
   header (the Mac-only listener from #271).
3. Exact `Host`, no bearer credential, no untrusted forwarded header.
4. The tunnel switch (section 6).
5. The address list above.
6. `Origin`, exact, on every change and every upgrade. If a GET sends one, it must
   match too. A page load or bookmark sends none and works.
7. The session, its idle and absolute limits, and account admission in the catalog.
8. The session's CSRF token on every change.
9. For the page, membership of that project.

Checks 1–3 are today's hooks, unchanged. A signed-out page load goes to sign-in
and comes back to the same address. A person who is not a member is sent to
`/p/<project>/research`, which already explains that.

## 4. The handover

One header, `x-vera-front-door: v1.<claims>.<signature>`. The claims are the
person's catalog id, an opaque session id, the session's CSRF token, the session's
last possible moment, the time, and the exact kind (`http`, `upgrade` or
`control`), method and path. The signature is HMAC-SHA-256 with the shared secret.

- The secret itself never crosses the wire. If another program were listening on
  Authoring's port, it would receive one 30-second statement for one address, not
  the secret and not the person's cookie.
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
`x-vera-frame-name`; for upgrades the WebSocket key and protocol. Cookies, bearer
credentials, `cf-*`, `forwarded`, `x-forwarded-*` and any `x-vera-front-door*` from
the browser are never copied. `Host` and `Origin` are replaced with Authoring's own
loopback values after the front door has checked the real ones. Responses use an
allow-list too, so Authoring can never set a cookie on VERA's address.

## 5. How connections end

| Event                                          | What happens                                                                                                                              |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Sign-out in any tab, from either mode          | The session ends in memory. Authoring is told and closes that session's connections with 4401; the browser discards the old binding       |
| Idle or absolute expiry                        | A 5-second check of every session with an open connection ends it the same way, without counting as activity                              |
| Account disabled, or Cognito refuses a refresh | Same path                                                                                                                                 |
| Mac-only session replaced by a new launch      | Same path                                                                                                                                 |
| Removed from a project, or role changed        | #1256: no further frame after the removal commits; the connection closes with 4403 or 4409, at the latest on Authoring's 5-second recheck |
| Authoring unreachable or slow to answer        | One second after a session ends, the front door drops the sockets itself. It never depends on Authoring to end access                     |
| Front door stops or crashes                    | Its sockets close, so Authoring's do                                                                                                      |
| Maintenance drain                              | Connections are closed before the listener, so a backup never waits for a typist                                                          |

Authoring remembers ended session ids until their last possible moment, so a
request already in flight cannot open anything for a session that has just ended.

**Activity.** A session ends after 30 idle minutes, and typing travels on the live
connection, where the front door's session clock cannot see it. Without care, a
person who only types would be signed out mid-sentence. The relay therefore reads
frame headers and the first byte of each browser message, and counts only stored
edits (`clientUpdate`). Presence and heartbeats, which an abandoned tab also sends,
do not count.

## 6. The tunnel switch

`AUTHORING_THROUGH_TUNNEL` is off unless it is exactly `true`. While it is off, the
public listener serves an Authoring address only when **all** of these hold: the
peer is loopback, no proxy or Cloudflare header is present, and `Host` is a loopback
name. The real public host never satisfies the third, so a tunnel that dropped its
headers is still refused. The Mac-only listener from #271 is never a tunnel target
and refuses proxy headers itself, so Authoring works there: that is "from the Mac
itself". The refusal is 403 `authoring_not_available`, before the session is read.

## 7. Configuration, off by default

| Research setting                   | Meaning                                                        |
| ---------------------------------- | -------------------------------------------------------------- |
| `AUTHORING_PORT`                   | Authoring's loopback port. Absent: no Authoring address exists |
| `AUTHORING_FRONT_DOOR_SECRET_FILE` | The shared secret's private file                               |
| `AUTHORING_THROUGH_TUNNEL`         | Section 6                                                      |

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
- The front door keeps sessions in memory, so restarting it signs everyone out.
  That is today's behaviour.
