/** Test-only, synthetic identity and listener binding for RS#280. */
export const peopleFixture = {
  issuer: "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test",
  publicOrigin: "https://127.0.0.1:43177",
  protocol: 2,
  operatorToken: "synthetic-fixture-token-".padEnd(43, "x"),
  operatorPort: 43178,
  subjects: {
    producer280: "28000000-0000-4000-8000-000000000001",
    guest280: "28000000-0000-4000-8000-000000000002",
    other280: "28000000-0000-4000-8000-000000000003",
  },
} as const;

// Independent fixture identities for #285; never reuse operator-admission accounts.
export const role285Codes = [
  "role285owner",
  "role285producer",
  "role285editor",
  "role285researcher",
  "role285viewer",
  "role285outsider",
] as const;

// #632 shares a real catalog across viewport cases, but must not spend the
// alice/bob invitation quota used by the rest of browser-auth.spec.ts.
export const members632Codes = [
  "owner632",
  "producer632",
  "editor632",
] as const;

// The settings matrix exercises the real invitation rate limit independently.
export const settings735Codes = {
  owner: "settings735owner",
  administrator: "settings735producer",
  editor: "settings735editor",
  researcher: "settings735researcher",
  viewer: "settings735viewer",
  invitee: "settings735invitee",
} as const;

// The roster mutation journey is isolated from the settings inventory so
// both viewport pairs retain their own real invitation rate-limit budget.
export const settings735RosterCodes = {
  owner: "settings735rosterowner",
  administrator: "settings735rosterproducer",
  editor: "settings735rostereditor",
  researcher: "settings735rosterresearcher",
  viewer: "settings735rosterviewer",
  invitee: "settings735rosterinvitee",
} as const;
