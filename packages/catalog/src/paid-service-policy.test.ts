import { describe, expect, it } from "vitest";
import {
  AccountPaidServicesSchema,
  ApiErrorSchema,
  LanguageServiceKindSchema,
  PaidServiceDenialSchema,
  PaidServicePolicySchema,
  ProjectPaidServicesSchema,
  UpdatePaidServicePolicySchema,
  type PaidServiceDecision,
  type ProjectRole,
} from "@research-video/contracts";
import {
  decidePaidUse,
  DEFAULT_PAID_SERVICE_POLICIES,
  PaidServiceNotAllowedError,
} from "./paid-service-policy.ts";

describe("paid service policy", () => {
  const decisions: [ProjectRole | null | undefined, PaidServiceDecision[]][] = [
    ["owner", ["off", "approval_required", "allowed", "allowed", "allowed"]],
    [
      "administrator",
      ["off", "approval_required", "allowed", "allowed", "allowed"],
    ],
    [
      "editor",
      ["off", "approval_required", "approval_required", "allowed", "allowed"],
    ],
    [
      "researcher",
      [
        "off",
        "approval_required",
        "approval_required",
        "approval_required",
        "allowed",
      ],
    ],
    ["viewer", Array<PaidServiceDecision>(5).fill("not_for_viewers")],
    [null, Array<PaidServiceDecision>(5).fill("not_for_viewers")],
    [undefined, Array<PaidServiceDecision>(5).fill("not_for_viewers")],
  ];
  it.each(decisions)(
    "decides every policy for %s with and without provider",
    (role, expected) => {
      expect(
        PaidServicePolicySchema.options.map((policy) =>
          decidePaidUse(role, policy, true),
        ),
      ).toEqual(expected);
      expect(
        PaidServicePolicySchema.options.map((policy) =>
          decidePaidUse(role, policy, false),
        ),
      ).toEqual(
        Array(5).fill(
          !role || role === "viewer" ? "not_for_viewers" : "not_set_up",
        ),
      );
    },
  );
  it("keeps independent defaults and does not expand cloud providers", () => {
    expect(DEFAULT_PAID_SERVICE_POLICIES).toEqual({
      transcription: "approval_required",
      translation: "approval_required",
      narration: "producers_and_editors",
    });
    expect(LanguageServiceKindSchema.safeParse("narration").success).toBe(
      false,
    );
  });
  it("exposes only a stable denial code and known decision", () => {
    for (const decision of PaidServiceDenialSchema.options) {
      const error = new PaidServiceNotAllowedError(decision);
      expect(error).toMatchObject({
        statusCode: 403,
        code: "paid_service_not_allowed",
        decision,
      });
      expect(
        ApiErrorSchema.safeParse({
          error: {
            code: error.code,
            message: error.message,
            retryable: false,
            decision,
          },
        }).success,
      ).toBe(true);
    }
    expect(PaidServiceDenialSchema.safeParse("allowed").success).toBe(false);
  });
  it("validates strict bounded updates", () => {
    for (const expectedVersion of [0, 1, 2147483647])
      expect(
        UpdatePaidServicePolicySchema.safeParse({
          policy: "off",
          expectedVersion,
        }).success,
      ).toBe(true);
    for (const expectedVersion of [-1, 0.5, 2147483648, "1"])
      expect(
        UpdatePaidServicePolicySchema.safeParse({
          policy: "off",
          expectedVersion,
        }).success,
      ).toBe(false);
    expect(
      UpdatePaidServicePolicySchema.safeParse({
        policy: "everyone",
        expectedVersion: 0,
      }).success,
    ).toBe(false);
    expect(
      UpdatePaidServicePolicySchema.safeParse({
        policy: "off",
        expectedVersion: 0,
        service: "translation",
      }).success,
    ).toBe(false);
  });
  it("requires each service once and disallows extra fields in read models", () => {
    const services = Object.entries(DEFAULT_PAID_SERVICE_POLICIES).map(
      ([service, policy]) => ({
        service,
        policy,
        version: 0,
        provider: null,
        forYou: "approval_required",
      }),
    );
    expect(
      ProjectPaidServicesSchema.safeParse({ services, canEdit: true }).success,
    ).toBe(true);
    expect(
      ProjectPaidServicesSchema.safeParse({
        services: [services[0], services[0], services[2]],
        canEdit: true,
      }).success,
    ).toBe(false);
    expect(
      ProjectPaidServicesSchema.safeParse({
        services,
        canEdit: true,
        spending: {},
      }).success,
    ).toBe(false);
    const project = {
      projectId: "12345678-1234-4234-8234-123456789abc",
      name: "Fixture",
      role: "viewer",
      services: services.map(({ service }) => ({
        service,
        forYou: "not_for_viewers",
      })),
    };
    expect(AccountPaidServicesSchema.safeParse([project]).success).toBe(true);
    expect(
      AccountPaidServicesSchema.safeParse([{ ...project, services }]).success,
    ).toBe(false);
    expect(
      AccountPaidServicesSchema.safeParse([
        {
          ...project,
          services: [
            project.services[0],
            project.services[0],
            project.services[2],
          ],
        },
      ]).success,
    ).toBe(false);
  });
});
