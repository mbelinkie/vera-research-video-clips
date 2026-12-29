import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import {
  cognitoEnrollmentAdmission,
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
  account!.UserStatus = "FORCE_CHANGE_PASSWORD";
  const emailAttribute = account!.UserAttributes!.find(
    (a) => a.Name === "email",
  )!;
  emailAttribute.Value = "different@example.test";
  await expect(adapter.provision(input)).rejects.toMatchObject({
    statusCode: 409,
  });
  emailAttribute.Value = input.email;
  const subjectAttribute = account!.UserAttributes!.find(
    (a) => a.Name === "sub",
  )!;
  subjectAttribute.Value = "not-a-provider-subject";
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
  await expect(
    passwords.setPassword({ ...passwordInput, requestId: randomUUID() }),
  ).rejects.toMatchObject({ statusCode: 410 });
  account!.Enabled = false;
  await expect(passwords.setPassword(passwordInput)).rejects.toMatchObject({
    statusCode: 410,
  });
  account!.Enabled = true;
  const emailAttribute = account!.UserAttributes!.find(
    (a) => a.Name === "email",
  )!;
  emailAttribute.Value = "different@example.test";
  await expect(passwords.setPassword(passwordInput)).rejects.toMatchObject({
    statusCode: 410,
  });
  emailAttribute.Value = email;
  expect(transport.adminSetUserPassword).not.toHaveBeenCalled();
  await passwords.setPassword(passwordInput);
  await expect(passwords.setPassword(passwordInput)).rejects.toMatchObject({
    statusCode: 410,
  });
  expect(transport.adminSetUserPassword).toHaveBeenCalledTimes(1);
});

it("reconciles a confirmed enrollment only with its previously reserved exact subject", async () => {
  const requestId = randomUUID(),
    sub = randomUUID(),
    email = "invite@example.test";
  let account: Awaited<
    ReturnType<RegistrationCognitoTransport["adminGetUser"]>
  >;
  const transport = {
    adminGetUser: async () => account,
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
      },
    ),
    adminSetUserPassword: vi.fn(async () => {
      account!.UserStatus = "CONFIRMED";
      throw new Error("response lost");
    }),
  };
  const adapter = cognitoEnrollmentAdmission("fixture", transport);
  const input = { requestId, email, displayName: "New Person" };
  const { subject } = await adapter.provision(input);
  const completion = {
    requestId,
    email,
    subject,
    password: "syntheticPassword",
  };
  await expect(
    adapter.complete({
      ...completion,
      subject: "cognito:fixture#" + randomUUID(),
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(transport.adminSetUserPassword).not.toHaveBeenCalled();
  await adapter.complete(completion);
  await adapter.complete(completion);
  expect(transport.adminSetUserPassword).toHaveBeenCalledTimes(1);
  await expect(adapter.provision(input)).rejects.toMatchObject({
    statusCode: 409,
  });
  await expect(
    adapter.complete({ ...completion, requestId: randomUUID() }),
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(transport.adminCreateUser).toHaveBeenCalledTimes(1);
});
