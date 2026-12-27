import { expect, test } from "vitest";
import { hostedProjectCreationPolicy } from "./project-creation-policy.ts";

const cognitoIssuer =
  "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Example";
const subject = `cognito:${cognitoIssuer}#11111111-1111-4111-8111-111111111111`;
const browser = {
  cloudAuthMode: "browser",
  cognitoIssuer,
  nodeEnv: "production",
  runtimeMode: "mac-pilot",
} as Parameters<typeof hostedProjectCreationPolicy>[0];

test("hosted sign-in enforces the permission, with only the configured Administrator implicit", () => {
  expect(hostedProjectCreationPolicy(browser, subject)).toEqual({
    ownerSubject: subject,
  });
  // Nobody, a malformed subject or another issuer's: refuse, never fall open.
  for (const missing of [
    undefined,
    "",
    "cognito:someone",
    subject.replace("us-east-1_Example", "us-east-1_Other"),
  ])
    expect(hostedProjectCreationPolicy(browser, missing)).toEqual({});
  expect(
    hostedProjectCreationPolicy(
      { ...browser, cloudAuthMode: "cognito" },
      undefined,
    ),
  ).toEqual({});
});

test("local, desktop and managed-local installs stay unrestricted", () => {
  for (const config of [
    { ...browser, runtimeMode: "managed-local" as const },
    {
      ...browser,
      cloudAuthMode: "development" as const,
      nodeEnv: "development" as const,
    },
    {
      ...browser,
      cloudAuthMode: "cognito" as const,
      nodeEnv: "development" as const,
    },
  ])
    expect(hostedProjectCreationPolicy(config, subject)).toBeUndefined();
});
