import { randomUUID } from "node:crypto";
import { SharedProjectCatalog } from "@research-video/catalog";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { expect, test } from "vitest";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { createCloudApi } from "./app.ts";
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

test("POST /api/projects refuses without the permission, writes nothing, and follows it at once", async () => {
  const database = await createMigratedCloudTestDatabase();
  const administrator = { userId: randomUUID(), externalSubject: subject };
  const person = { userId: randomUUID(), externalSubject: subject + "-other" };
  const catalog = new SharedProjectCatalog(
    database,
    new MemoryTranscriptObjectStore(),
    undefined,
    undefined,
    undefined,
    undefined,
    hostedProjectCreationPolicy(browser, subject),
  );
  await catalog.registerUser(administrator, "Administrator");
  await catalog.registerUser(person, "Person");
  const app = createCloudApi({
    catalog,
    authenticate: (request: { headers: Record<string, unknown> }) =>
      Promise.resolve(
        request.headers["x-who"] === "administrator" ? administrator : person,
      ),
  } as unknown as Parameters<typeof createCloudApi>[0]);
  const create = async (who: string, name: string) =>
    (
      await app.inject({
        method: "POST",
        url: "/api/projects",
        headers: { "x-who": who },
        payload: { name },
      })
    ).statusCode;
  const allowed = async () =>
    (await app.inject({ method: "GET", url: "/api/session/profile" })).json()
      .canStartProjects;
  try {
    expect(await create("administrator", "First")).toBe(201);
    expect(await create("person", "Refused")).toBe(403);
    expect(await allowed()).toBe(false);
    expect((await database.query("SELECT 1 FROM projects")).rows).toHaveLength(
      1,
    );
    await database.query(
      "UPDATE users SET can_start_projects=true WHERE id=$1",
      [person.userId],
    );
    expect(await allowed()).toBe(true);
    expect(await create("person", "Allowed")).toBe(201);
  } finally {
    await app.close();
    await database.close();
  }
});
