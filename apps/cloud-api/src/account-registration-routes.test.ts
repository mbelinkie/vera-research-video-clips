import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { AuthorizationError } from "@research-video/auth";
import { createCloudApi, type CloudApiDependencies } from "./app.ts";
import {
  installPublicRegistrationLimits,
  registerAccountRegistrationRoutes,
} from "./account-registration-routes.ts";
import { publicClientKey } from "./public-client-limit.ts";

function registerRoutes(
  app: ReturnType<typeof Fastify>,
  deps: CloudApiDependencies,
) {
  installPublicRegistrationLimits(app, deps);
  registerAccountRegistrationRoutes(app, deps);
}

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
      registerRoutes(app, {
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
    registerRoutes(app, {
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
    registerRoutes(app, {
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

it("bounds catalog work separately by public route and leaves room for another network", async () => {
  const submit = vi.fn();
  const choosePassword = vi.fn();
  const app = Fastify();
  try {
    registerRoutes(app, {
      catalog: {
        accountRegistrationSupported: true,
        accountRegistrationRequests: { submit, choosePassword },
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
    const post = (url: string, network: string) =>
      app.inject({
        method: "POST",
        url,
        remoteAddress: "127.0.0.1",
        headers: {
          origin: "https://vera.example",
          "cf-connecting-ip": network,
        },
        payload:
          url === "/auth/account-request"
            ? { displayName: "Fixture", email: "fixture@example.test" }
            : { token: "a".repeat(43), password: "syntheticPassword" },
      });

    for (let n = 0; n < 16; n++) {
      const response = await post("/auth/account-request", "203.0.113.1");
      expect(response.statusCode).toBe(202);
      expect(response.json()).toEqual({
        message: "Thank you. Check your email for what to do next.",
      });
    }
    expect.soft(submit).toHaveBeenCalledTimes(15);
    expect(
      (await post("/auth/account-request", "203.0.113.2")).statusCode,
    ).toBe(202);
    expect.soft(submit).toHaveBeenCalledTimes(16);

    for (let n = 0; n < 15; n++) {
      expect(
        (await post("/auth/choose-registration-password", "203.0.113.1"))
          .statusCode,
      ).toBe(204);
    }
    const held = await post(
      "/auth/choose-registration-password",
      "203.0.113.1",
    );
    expect.soft(held.statusCode).toBe(429);
    expect.soft(Number(held.headers["retry-after"])).toBeGreaterThan(0);
    expect(
      (await post("/auth/choose-registration-password", "203.0.113.2"))
        .statusCode,
    ).toBe(204);
    expect.soft(choosePassword).toHaveBeenCalledTimes(16);
  } finally {
    await app.close();
  }
});

it("keeps approval choices frozen when the catalog refuses after provisioning", async () => {
  const app = Fastify();
  const actor = { userId: randomUUID(), externalSubject: "fixture:owner" };
  const reopen = vi.fn();
  const provision = vi.fn(async () => ({ subject: "cognito:fixture" }));
  const finishAccountRegistration = vi.fn(async () => {
    throw Object.assign(new Error("Catalog refused the grant."), {
      statusCode: 409,
    });
  });
  try {
    registerRoutes(app, {
      catalog: {
        accountRegistrationSupported: true,
        accountRegistrationRequests: {
          prepareApproval: async () => ({
            state: "approving",
            revision: randomUUID(),
            email: "fixture@example.test",
            displayName: "Fixture",
          }),
          reopen,
        },
        finishAccountRegistration,
      },
      authenticate: async () => actor,
      browserAuth: {},
      accountCreatorSubject: actor.externalSubject,
      publicApiOrigin: "https://vera.example",
      registrationAdmission: { provision },
      registrationPassword: { setPassword: vi.fn() },
      registrationMail: { send: vi.fn() },
      accountRegistrationEnabled: true,
    } as unknown as CloudApiDependencies);
    const response = await app.inject({
      method: "POST",
      url: `/api/account-requests/${randomUUID()}/approve`,
      payload: { projects: [], canStartProjects: true },
    });
    expect(response.statusCode).toBe(409);
    expect(provision).toHaveBeenCalledOnce();
    expect(finishAccountRegistration).toHaveBeenCalledOnce();
    expect(reopen).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it("takes shared leases only for registration work admitted by the public limits", async () => {
  const enter = vi.fn(async () => ({ complete: vi.fn() }));
  const submit = vi.fn();
  const choosePassword = vi.fn();
  const app = createCloudApi({
    catalog: {
      accountRegistrationSupported: true,
      accountRegistrationRequests: { submit, choosePassword },
    },
    browserAuth: { routes: vi.fn() },
    accountCreatorSubject: "fixture",
    publicApiOrigin: "https://vera.example",
    registrationAdmission: { provision: vi.fn() },
    registrationPassword: { setPassword: vi.fn() },
    registrationMail: { send: vi.fn() },
    accountRegistrationEnabled: true,
    sharedAdmission: { enter },
  } as unknown as CloudApiDependencies);
  try {
    for (const [route, payload, admitted, refused, work] of [
      [
        "account-request",
        { displayName: "Fixture", email: "fixture@example.test" },
        202,
        202,
        submit,
      ],
      [
        "choose-registration-password",
        { token: "a".repeat(43), password: "syntheticPassword" },
        204,
        429,
        choosePassword,
      ],
    ] as const) {
      enter.mockClear();
      const post = (origin = "https://vera.example") =>
        app.inject({
          method: "POST",
          url: `/cloud-api/auth/${route}`,
          headers: { origin },
          payload,
        });
      expect((await post("https://other.example")).statusCode).toBe(403);
      for (let n = 0; n < 15; n++) {
        expect((await post()).statusCode).toBe(admitted);
      }
      expect((await post()).statusCode).toBe(refused);
      expect.soft(work).toHaveBeenCalledTimes(15);
      expect.soft(enter).toHaveBeenCalledTimes(15);
    }
  } finally {
    await app.close();
  }
});
