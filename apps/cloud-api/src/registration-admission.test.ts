import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import {
  cognitoRegistrationAdmission,
  cognitoRegistrationPassword,
  type RegistrationCognitoTransport,
} from "./registration-admission.ts";

it("reconciles a crash after create, adopts only the exact unused enabled identity", async () => {
  const requestId = randomUUID();
  const sub = randomUUID();
  const input = {
    requestId,
    email: "new@example.test",
    displayName: "New Person",
  };
  let account: Awaited<
    ReturnType<RegistrationCognitoTransport["adminGetUser"]>
  >;
  const create = vi.fn<RegistrationCognitoTransport["adminCreateUser"]>(
    async (request) => {
      expect(request.MessageAction).toBe("SUPPRESS");
      expect(request.Username).toBe(input.email);
      account = {
        Enabled: true,
        UserStatus: "FORCE_CHANGE_PASSWORD",
        UserAttributes: [
          ...request.UserAttributes,
          { Name: "sub", Value: sub },
        ],
      };
      throw new Error("response lost after create");
    },
  );
  const adapter = cognitoRegistrationAdmission("fixture", {
    adminGetUser: async () => account,
    adminCreateUser: create,
  });
  const expected = { subject: `cognito:fixture#${sub}` };
  expect(await adapter.provision(input)).toEqual(expected);
  expect(await adapter.provision(input)).toEqual(expected);
  expect(create).toHaveBeenCalledTimes(1);
  await expect(
    adapter.provision({ ...input, requestId: randomUUID() }),
  ).rejects.toMatchObject({ statusCode: 409 });
  account!.Enabled = false;
  await expect(adapter.provision(input)).rejects.toMatchObject({
    statusCode: 409,
  });
  account!.Enabled = true;
  account!.UserStatus = "CONFIRMED";
  await expect(adapter.provision(input)).rejects.toMatchObject({
    statusCode: 409,
  });
  expect(create).toHaveBeenCalledTimes(1);
});

it("retries after process loss and never resets an already initialized or foreign password", async () => {
  const requestId = randomUUID(),
    sub = randomUUID(),
    email = "new@example.test";
  const input = { requestId, email, displayName: "New Person" };
  let account: Awaited<
    ReturnType<RegistrationCognitoTransport["adminGetUser"]>
  >;
  let unavailable = false;
  const transport = {
    adminGetUser: async () => {
      if (unavailable) throw new Error("offline");
      return account;
    },
    adminCreateUser: vi.fn<RegistrationCognitoTransport["adminCreateUser"]>(
      async (request) => {
        account = {
          Enabled: true,
          UserStatus: "FORCE_CHANGE_PASSWORD",
          UserAttributes: [
            ...request.UserAttributes,
            { Name: "sub", Value: sub },
          ],
        };
        unavailable = true;
        throw new Error("process lost");
      },
    ),
    adminSetUserPassword: vi.fn(async () => {
      account!.UserStatus = "CONFIRMED";
    }),
  };
  await expect(
    cognitoRegistrationAdmission("fixture", transport).provision(input),
  ).rejects.toThrow("offline");
  unavailable = false;
  const identity = await cognitoRegistrationAdmission(
    "fixture",
    transport,
  ).provision(input);
  expect(identity.subject).toBe(`cognito:fixture#${sub}`);
  expect(transport.adminCreateUser).toHaveBeenCalledTimes(1);
  const passwords = cognitoRegistrationPassword("fixture", transport);
  const passwordInput = {
    ...identity,
    email,
    requestId,
    password: "syntheticPassword",
  };
  await expect(
    passwords.setPassword({
      ...passwordInput,
      subject: `cognito:fixture#${randomUUID()}`,
    }),
  ).rejects.toMatchObject({ statusCode: 410 });
  await passwords.setPassword(passwordInput);
  await expect(passwords.setPassword(passwordInput)).rejects.toMatchObject({
    statusCode: 410,
  });
  expect(transport.adminSetUserPassword).toHaveBeenCalledTimes(1);
});
