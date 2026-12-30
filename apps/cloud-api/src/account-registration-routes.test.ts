import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { AuthorizationError } from "@research-video/auth";
import type { CloudApiDependencies } from "./app.ts";
import { registerAccountRegistrationRoutes } from "./account-registration-routes.ts";
import { publicClientKey } from "./public-client-limit.ts";

it("keeps every registration mutation and first-visit route off until all private ports are configured", async () => {
  const provision = vi.fn(),
    submit = vi.fn(),
    setPassword = vi.fn();
  for (const config of [
    { accountRegistrationEnabled: false, registrationMail: { send: vi.fn() } },
    { accountRegistrationEnabled: true, registrationMail: undefined },
  ]) {
    const app = Fastify();
    try {
      registerAccountRegistrationRoutes(app, {
        catalog: {
          accountRegistrationSupported: true,
          accountRegistrationRequests: { submit },
        },
        browserAuth: {},
        accountCreatorSubject: "fixture",
        publicApiOrigin: "https://vera.example",
        registrationAdmission: { provision },
        registrationPassword: { setPassword },
        ...config,
      } as unknown as CloudApiDependencies);
      const capability = await app.inject({
        method: "GET",
        url: "/auth/registration-capability",
      });
      expect(capability.json()).toEqual({
        enabled: false,
        ...(config.registrationMail && { reviewEnabled: true }),
      });
      for (const [method, url] of [
        ["POST", "/auth/account-request"],
        ["POST", "/auth/choose-registration-password"],
        ["POST", "/api/account-requests/id/approve"],
        ["POST", "/api/account-requests/id/decline"],
        ["GET", "/api/account-registration/first-visit"],
        ["POST", "/api/account-registration/first-visit"],
      ] as const) {
        expect((await app.inject({ method, url })).statusCode).toBe(404);
      }
      expect(
        app.hasRoute({ method: "GET", url: "/api/account-requests" }),
      ).toBe(Boolean(config.registrationMail));
    } finally {
      await app.close();
    }
  }
  expect(provision).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  expect(setPassword).not.toHaveBeenCalled();
});

it("keeps public responses indistinguishable and rejects foreign origins before writes or provider calls", async () => {
  const actor = { userId: randomUUID(), externalSubject: "fixture:owner" };
  const id = randomUUID();
  const submit = vi.fn();
  const provision = vi.fn();
  const setPassword = vi.fn();
  const choosePassword = vi.fn();
  const finishAccountRegistration = vi.fn();
  const prepareApproval = vi.fn(async () => {
    throw new AuthorizationError("Only the owner may approve.");
  });
  const app = Fastify();
  try {
    registerAccountRegistrationRoutes(app, {
      catalog: {
        accountRegistrationSupported: true,
        accountRegistrationRequests: {
          submit,
          choosePassword,
          prepareApproval,
        },
        finishAccountRegistration,
      },
      authenticate: async () => actor,
      browserAuth: {},
      accountCreatorSubject: actor.externalSubject,
      publicApiOrigin: "https://vera.example",
      registrationAdmission: { provision },
      registrationPassword: { setPassword },
      registrationMail: { send: vi.fn() },
      accountRegistrationEnabled: true,
    } as unknown as CloudApiDependencies);
    expect((await app.inject("/auth/registration-capability")).json()).toEqual({
      enabled: true,
    });
    const payload = { displayName: "New Person", email: "new@example.test" };
    const responses = [];
    for (const kind of ["new", "known", "waiting", "limited"]) {
      submit.mockResolvedValueOnce({ kind, email: payload.email, id });
      const response = await app.inject({
        method: "POST",
        url: "/auth/account-request",
        headers: { origin: "https://vera.example" },
        payload,
      });
      expect(response.statusCode).toBe(202);
      responses.push(response.json());
    }
    expect(responses).toEqual(
      Array.from({ length: 4 }, () => ({
        message: "Thank you. Check your email for what to do next.",
      })),
    );
    for (const origin of [undefined, "https://vera.example.evil.test"]) {
      const headers = origin ? { origin } : {};
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/auth/account-request",
            headers,
            payload,
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/auth/choose-registration-password",
            headers,
            payload: { token: "a".repeat(43), password: "syntheticPassword" },
          })
        ).statusCode,
      ).toBe(403);
    }
    expect(submit).toHaveBeenCalledTimes(4);
    expect(choosePassword).not.toHaveBeenCalled();
    expect(setPassword).not.toHaveBeenCalled();
    const approval = { projects: [], canStartProjects: true };
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/account-requests/${id}/approve`,
          payload: approval,
        })
      ).statusCode,
    ).toBe(403);
    expect(prepareApproval).toHaveBeenCalledWith(actor, id, approval);
    expect(provision).not.toHaveBeenCalled();
    expect(finishAccountRegistration).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it("counts repeated requests by network on the public site, not by the tunnel everyone shares", async () => {
  const submit = vi.fn();
  const app = Fastify();
  try {
    registerAccountRegistrationRoutes(app, {
      catalog: {
        accountRegistrationSupported: true,
        accountRegistrationRequests: { submit },
      },
      browserAuth: {},
      accountCreatorSubject: "fixture",
      publicApiOrigin: "https://vera.example",
      publicClientKey: publicClientKey(["127.0.0.1"]),
      registrationAdmission: { provision: vi.fn() },
      registrationPassword: { setPassword: vi.fn() },
      registrationMail: { send: vi.fn() },
      accountRegistrationEnabled: true,
    } as unknown as CloudApiDependencies);
    const ask = async (network: string | undefined, remoteAddress: string) => {
      const response = await app.inject({
        method: "POST",
        url: "/auth/account-request",
        remoteAddress,
        headers: {
          origin: "https://vera.example",
          ...(network && { "cf-connecting-ip": network }),
        },
        payload: {},
      });
      expect(response.statusCode).toBe(202);
      return submit.mock.lastCall![1] as string;
    };
    const one = await ask("203.0.113.1", "127.0.0.1");
    const again = await ask("203.0.113.1", "127.0.0.1");
    const two = await ask("203.0.113.2", "127.0.0.1");
    // A caller that didn't come through the tunnel can't pick its own network.
    const forged = await ask("203.0.113.3", "198.51.100.9");
    const missing = await ask(undefined, "127.0.0.1");
    const hashed = expect.stringMatching(/^public:[0-9a-f]{64}$/u);
    expect([one, two, forged, missing]).toEqual([
      hashed,
      hashed,
      "public:shared",
      "public:shared",
    ]);
    expect(again).toBe(one);
    expect(two).not.toBe(one);
  } finally {
    await app.close();
  }
});
