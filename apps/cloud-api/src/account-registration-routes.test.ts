import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import type { CloudApiDependencies } from "./app.ts";
import { registerAccountRegistrationRoutes } from "./account-registration-routes.ts";

it("keeps every registration mutation and owner/first-visit entry off until all private ports are configured", async () => {
  const provision = vi.fn(),
    submit = vi.fn(),
    setPassword = vi.fn();
  for (const config of [
    { accountRegistrationEnabled: false },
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
        registrationMail: { send: vi.fn() },
        ...config,
      } as unknown as CloudApiDependencies);
      const capability = await app.inject({
        method: "GET",
        url: "/auth/registration-capability",
      });
      expect(capability.json()).toEqual({ enabled: false });
      for (const [method, url] of [
        ["POST", "/auth/account-request"],
        ["POST", "/auth/choose-registration-password"],
        ["GET", "/api/account-requests"],
        ["POST", "/api/account-requests/id/approve"],
        ["POST", "/api/account-requests/id/decline"],
        ["GET", "/api/account-registration/first-visit"],
        ["POST", "/api/account-registration/first-visit"],
      ] as const) {
        expect((await app.inject({ method, url })).statusCode).toBe(404);
      }
    } finally {
      await app.close();
    }
  }
  expect(provision).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  expect(setPassword).not.toHaveBeenCalled();
});
