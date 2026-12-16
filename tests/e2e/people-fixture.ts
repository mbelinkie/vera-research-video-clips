/** Test-only, synthetic identity and listener binding for RS#280. */
export const peopleFixture = {
  issuer: "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test",
  publicOrigin: "https://127.0.0.1:43177",
  audience: "b".repeat(64),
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
