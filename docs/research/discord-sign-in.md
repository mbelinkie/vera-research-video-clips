# Discord identity-only sign-in: gate decision (#1047)

Decision recorded December 26, 2026, from the ticket's vendor-documentation
research and the current repository. This is a disabled server foundation,
not a live Discord federation or authorization approval.

## Cognito: keep the existing pool

The low-cost template (`infra/aws/low-cost-development.yaml`) uses email as
the username, auto-verifies email, recovers accounts through verified email,
allows admin-created accounts only, and declares a Cognito-only client.
Cognito requires the external provider to return mapped required attributes;
OIDC federation needs valid OIDC identity tokens and userinfo. Username
attributes are a pool-creation choice. Discord documents OAuth authorization
code with S256 PKCE and `identify`, which supplies its stable account ID and
username without email. The discovery metadata observed in the prep brief
lists RS256 ID tokens and userinfo, but the documented scopes do not establish
an interoperable `openid` flow. Direct email-free federation into this pool
is not demonstrated. Do not manufacture email or migrate the pool.

Instead use the existing VERA browser BFF, with a narrow Discord OAuth
adapter beside Cognito: fixed HTTPS code/token/revoke endpoints and a
server-authenticated GET of `/users/@me` after exchange and refresh. No
browser-provided identity, unverified JWT or email scope. Discord account ID
is a decimal string, not a floating-point number. Identity proof is separate
from account admission and project permission. Explicit authenticated linking
must preserve the canonical VERA account and must never match names or email.

Sources checked in the ticket brief on December 26, 2026:

- [AWS OIDC identity providers](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-oidc-idp.html)
- [AWS attribute mapping](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-specifying-attribute-mapping.html)
- [AWS user pool attributes](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-attributes.html)
- [Discord OAuth2](https://docs.discord.com/developers/topics/oauth2)
- [Discord OAuth2 and permissions](https://github.com/discord/discord-api-docs/blob/main/developers/platform/oauth2-and-permissions.mdx)

## Cloudflare Access: an unresolved deployment choice

The pilot's explicit-email Access Allow policy cannot admit a Discord-only
user as configured. The tunnel validates Access tokens and the API verifies
issuer and audience again. Bypassing only the callback would not admit the
login bootstrap or later API requests. Generic OIDC Access configuration
requires openid and an email claim (or a configured alternate email claim);
no documented non-email Discord mapping has been demonstrated.

| Option                                                                           | Exposure and cost                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keep the existing gate                                                           | No new exposure or incremental service spend. Email-free users cannot enter.                                                                                                                                                                                                                                                                                                                                                                                         |
| Reviewed edge identity broker/IdP or individually provisioned device credentials | Could retain a closed edge with stable identity allowlist and valid Access assertions. Generic OIDC email requirement remains unresolved. Device certificates/service auth prove device/service identity, not Discord identity; require individual provisioning, revocation and operator changes. Never distribute shared browser service tokens. Cloudflare lists a free tier for up to 50 users; broker hosting, additional seats and provisioning may cost money. |
| Narrow public bootstrap and app-authenticated API on the existing tunnel         | Potentially no new service or seat cost, but relaxes the independent edge gate and exposes at least the bootstrap to anonymous Internet traffic. Needs separately reviewed topology, origin authentication, rate/abuse controls, WAF, CSRF and cookie/redirect safeguards. No blanket Bypass/Everyone; operator, maintenance, worker, owner and database paths must stay unreachable.                                                                                |

Sources from the ticket brief:

- [Cloudflare Access identity provider configuration](https://developers.cloudflare.com/api/zero-trust/identity-providers/methods/create/)
- [Generic OIDC](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/generic-oidc/)
- [Access policy semantics](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/)
- [Common policies](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/common-policies/)
- [Zero Trust plans](https://www.cloudflare.com/plans/zero-trust-services/)

## Recommendation and release boundary

Build the independent offline-testable foundation in the existing BFF and
database with no new service, expenditure or gate relaxation. Keep today's
edge and Cognito unchanged. At go-live consider the narrowly scoped public
bootstrap only if Matthew explicitly approves the changed exposure and #278
validates it; otherwise investigate individually provisioned edge identities.
Confirm actual plan costs and provider behavior before any deployment.
No real provider handshake has been performed.

The configuration is off unless `DISCORD_SIGN_IN_ENABLED` is exactly
`true`. The server-only `DISCORD_CLIENT_ID` and `DISCORD_CLIENT_SECRET`
are required only when enabled in browser cloud API mode. The callback is
derived from the existing exact HTTPS browser origin as
`/cloud-api/auth/discord/callback`, not from a request or arbitrary override.
Phase one implements only the pure provider and configuration, no routes.
Later phases must refuse disabled routes and persisted Discord authority,
enforce one-use state/PKCE, canonical admission and linking, and preserve
the existing Cognito path. The Discord revocation endpoint may revoke the
whole authorization, so other browsers can lose their provider refresh
authorization; local durable session revocation must remain independent.
Logout returns to the configured local origin, not an invented Discord
global logout endpoint. Optional callback issuer, if present, must match
the pinned Discord issuer; route enforcement and actual provider behavior
remain later-phase/release checks. #1045 screens, #1048 invitation workflow
and #278 security review remain separate. Do not enable on the pilot.

## Canonical identity storage (phase two)

A Discord identity is the exact decimal snowflake in
`discord_account_identities`, with one immutable mapping per Discord ID and
per canonical VERA UUID. A standalone account requires explicit trusted
provisioning of both its canonical user row and identity mapping through a
reviewed admission path; an OAuth proof cannot create either row. This ticket
does not add an operator provisioning UI or approval route. Only an exact
provisioned, admitted standalone identity can complete a pending profile.
A linked Cognito account retains its UUID, canonical subject, existing VERA
name and handle, verified email evidence, membership and history. Its Discord
username is separate server-side metadata. Standalone names track the latest
verified observation; the initial handle is the username when available (a
stable UUID-derived suffix resolves collisions). Later username changes do not
rewrite the handle or historical attribution. Equal observation timestamps
retain the first committed name.

The catalog requires a fresh login attempt's admission-clock snapshot for
resolution, an exact canonical actor/generation and unrevoked initiating
session digest for linking, and the exact provider-to-canonical mapping,
current generation and durable revocation status on every Discord session
admission. The route/session phase must check admission before and after
provider refresh and cannot use a fresh login clock to renew an ended session.
It must use only the canonical actor for authorization and keep provider
identifiers out of public projections. The existing Cognito-only pilot People
operator workflow and shared authority broker are not broadened by this slice.

Research accepts handles of 2–32 letters, digits, underscores and periods
(with no consecutive periods). The mention resolver prefers an exact existing
handle, then treats a terminal period as sentence punctuation when that exact
handle does not exist; an exact nonmember still fails closed. Authoring's
separate handle validation in the Timeline repository needs a follow-up; it
is outside this ticket's worktree and must not be assumed compatible until
that change lands.

## Existing name surfaces (phase four)

The identity-only sign-in flag remains off. This phase does not add an
invitation-by-Discord-name workflow or a sign-in screen. A future UI links
an existing account with the CSRF-protected POST link route; the response
provides a navigation target for the separate provider flow.

- Invitations: catalog `listProjectInvitations` joins the current invitee
  by UUID under live Producer membership. The new opt-in is
  `?names=1&inviteeNames=1`; the old `?names=1` shape and unnamed lists
  stay unchanged for strict installed clients. Own invitations only get
  the existing opt-in inviter name. Receipts remain name/contact-free.
  The typed and verified email takes precedence when the existing command
  hash matches; a by-handle invitation never reveals an address.
  `invitation-names.ts`, `project-governance.tsx`,
  `project-members-panel.tsx` and `research-project-settings.tsx` use the
  authorized name before legacy handle fallback.
- Members: catalog `listProjectMembers`, `project-members-panel.tsx` and
  `lifted/vera-project-settings-values.ts` already use current display
  names. Producers may see a real verified address or the truthful
  unavailable label; other roles get no contact field.
- Account: `account-state.ts`, `hosted-main.tsx`, `desktop-main.tsx` and
  `capture-session.ts` use the canonical UUID/name, not email; public
  profile subjects for standalone accounts are opaque account UUIDs.
- Comments and history: `project-library.ts:sourceDiscussion`,
  `source-discussion.tsx`, `batch-workspace.tsx`, catalog
  `videoComments` and `youtubeSourceDetails` / `youtube-source-view.tsx`
  project names via existing user joins. Project video activity receipts
  join current actor names by UUID. Clip comments, mention snapshots and
  notices (`createClipComment`, `persistCommentCollaboration`,
  `mapClipCommentNotice`) keep their recorded name/handle and stable
  UUID; new events use the current name. Governance events retain actor
  and target UUIDs. No historical rewrite or provider ID disclosure.
- Help: `help/pages/invite.md` remains placeholder pending Producer
  approval (#841); no unapproved text is displayed.

An old client opting into the former names shape receives no new invitee
field. Clients with the old handle grammar will need the updated client
before Discord handles with periods or two characters are enabled; this
is not an authorization or release waiver. The separate Authoring client
handle rule remains a cross-repository follow-up.

## Hosted screens (#1045)

The hosted UI uses the server-confirmed capability in the no-store session
response, not a client flag. The admitted account's own methods projection
determines which methods appear in Your settings. Connect Discord starts
the existing authenticated CSRF POST and accepts only the HTTPS Discord
authorization endpoint; the callback's URL marker alone cannot establish
a connection. No unlink operation is exposed. The method projection returns the admitted
canonical Cognito account's own last verified email when available (#1129),
including when that account signs in through linked Discord. The 24-hour
member-email freshness limit does not apply to this own-account display.
Your settings shows it beneath Email and password; missing or null addresses
leave no extra line and do not change the available sign-in methods.
No address is projected for standalone Discord accounts. Discord still requests
only identify scope, and no email is required to use VERA.

The hosted Members screen opts in to current Discord contact names with
`?discordContact=1` only while the feature is confirmed available. Verified
email takes precedence, and live Producer authorization still determines
whether any contact appears. The default roster shape stays unchanged.
The production flag and the ingress, invitation and security-review
release requirements remain unchanged.
