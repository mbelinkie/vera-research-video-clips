import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { CloudProviderDescriptor } from "@research-video/contracts";
import type {
  LocalModelCandidate,
  LocalModelSource,
  SignedLocalModelCatalogRelease,
} from "@research-video/contracts";

import {
  directProviderOptions,
  afterFailedLanguageRead,
  currentProjectProvider,
  BatchTranscriptionProviderPanel,
  localTranscriptionPolicy,
  PlatformPanelDidNotLoad,
  createLanguageServiceClient,
  transcriptionProviderOptions,
  translationLanguageOptions,
} from "./language-service-panels.tsx";
import { PlatformLanguageServicesPanel } from "./platform-language-services-panel.tsx";

const localModelSource: LocalModelSource = {
  id: "argos-package-index",
  adapter: "argos-package-index",
  sourceUrl: "https://example.test/argos/index.json",
  state: "enabled",
  refreshIntervalHours: 24,
  version: 7,
};

const translatedProvider: CloudProviderDescriptor = {
  id: "provider-aurora",
  service: "translation" as const,
  displayName: "Aurora Translate",
  adapterContractVersion: 1,
  configurationRevision: "cfg-1",
  capabilityRevision: "cap-1",
  supportedLanguages: [
    {
      language: "fr",
      roles: ["target"],
      supportsAutoDetection: false,
    },
    {
      language: "es",
      roles: ["source", "target"],
      supportsAutoDetection: true,
    },
  ],
  inputModes: ["text_segments"],
  disclosure: {
    version: 1,
    title: "Transcript text",
    summary: "Selected transcript text leaves this device.",
    dataCategories: ["transcript_text"],
    publishedAt: "2026-08-26T00:00:00.000Z",
  },
  pricing: {
    currency: "USD",
    unit: "characters" as const,
    amountMicros: 1,
    quantity: 1,
    effectiveAt: "2026-08-26T00:00:00.000Z",
  },
  state: "enabled" as const,
};

describe("dynamic language-service UI seams", () => {
  it("derives provider-neutral translation language and transcription options", () => {
    const transcription: CloudProviderDescriptor = {
      ...translatedProvider,
      id: "provider-nova",
      service: "transcription" as const,
      displayName: "Nova Speech",
      supportedLanguages: [
        {
          language: "de",
          roles: ["source"],
          supportsAutoDetection: true,
        },
      ],
    };
    expect(
      translationLanguageOptions([translatedProvider, transcription]),
    ).toEqual([
      { value: "es", label: "es" },
      { value: "fr", label: "fr" },
    ]);
    expect(
      transcriptionProviderOptions([translatedProvider, transcription]),
    ).toEqual([transcription]);
    expect(
      directProviderOptions(
        [translatedProvider, transcription],
        "transcription",
        "allowed",
      ),
    ).toEqual([transcription]);
    for (const decision of [
      "off",
      "approval_required",
      "not_set_up",
      "not_for_viewers",
      undefined,
    ] as const) {
      expect(
        directProviderOptions(
          [translatedProvider, transcription],
          "transcription",
          decision,
        ),
      ).toEqual([]);
      expect(
        directProviderOptions(
          [translatedProvider, transcription],
          "translation",
          decision,
        ),
      ).toEqual([]);
    }
    expect(
      directProviderOptions(
        [translatedProvider, { ...transcription, state: "disabled" }],
        "transcription",
        "allowed",
      ),
    ).toEqual([]);
  });

  it("keeps saved translation choices separate from consent and retires old request commands", async () => {
    const preference = {
      service: "translation",
      providerId: translatedProvider.id,
      version: 1,
      updatedAt: "2026-08-26T00:00:00.000Z",
    };
    const request = vi.fn(
      async (
        _path: string,
        _options?: Pick<RequestInit, "body" | "method" | "signal">,
      ) => Response.json(preference),
    );
    const client = createLanguageServiceClient(request);
    await expect(
      client.updateTranslationProviderPreference(translatedProvider),
    ).resolves.toEqual(preference);
    expect(request).toHaveBeenCalledWith(
      "/api/account/cloud-provider-selection-preferences/translation",
      expect.objectContaining({ method: "PUT" }),
    );
    expect(JSON.parse(request.mock.calls[0]![1]?.body as string)).toEqual({
      providerId: translatedProvider.id,
      expectedVersion: 0,
      idempotencyKey: expect.any(String),
    });
    expect(client).not.toHaveProperty("issueLaunchGrant");
    expect(client).not.toHaveProperty("requestAccess");
    expect(client).not.toHaveProperty("withdrawAccess");
  });

  it("invalidates a project choice when its policy or disclosure changes and shows local as the default", () => {
    const selection = { provider: translatedProvider, policyVersion: 2 };
    const project = {
      canEdit: false,
      services: [
        {
          service: "translation",
          policy: "producers",
          version: 2,
          provider: translatedProvider,
          forYou: "allowed",
        },
      ],
    } satisfies import("@research-video/contracts").ProjectPaidServices;
    const read = {
      project,
      providers: [translatedProvider],
      preferredTranslationProviderId: translatedProvider.id,
    };
    expect(currentProjectProvider(read, selection, "translation")).toEqual(
      translatedProvider,
    );
    expect(
      currentProjectProvider(undefined, selection, "translation"),
    ).toBeUndefined();
    expect(
      currentProjectProvider(
        {
          ...read,
          providers: [
            {
              ...translatedProvider,
              disclosure: { ...translatedProvider.disclosure, version: 2 },
            },
          ],
        },
        selection,
        "translation",
      ),
    ).toBeUndefined();
    expect(
      currentProjectProvider(
        {
          ...read,
          project: {
            ...project,
            services: [{ ...project.services[0]!, version: 3 }],
          },
        },
        selection,
        "translation",
      ),
    ).toBeUndefined();
    // One failed background check keeps the choice, but never across projects.
    const identity = {};
    const prior = { identity, read, status: "Current" };
    expect(afterFailedLanguageRead(prior, identity, "Offline")).toBe(prior);
    for (const [before, scope] of [
      [prior, {}],
      [undefined, identity],
    ] as const)
      expect(afterFailedLanguageRead(before, scope, "Offline")).toEqual({
        identity: scope,
        status: "Offline",
      });
    const markup = renderToStaticMarkup(
      createElement(BatchTranscriptionProviderPanel, {
        choices: {
          read,
          status: "",
          transcriptionExecutionPolicy: localTranscriptionPolicy,
          transcriptionConsent: undefined,
          translationConsent: undefined,
          savedTranslation: undefined,
          choose: vi.fn(),
        },
      }),
    );
    expect(markup).toContain("saved preference");
    expect(markup).toContain("I accept disclosure v1");
    expect(markup).toMatch(/checked=""[^>]*> Local Argos/);
    expect(markup).not.toMatch(/Request access|Withdraw access/);
  });

  it("includes optimistic version and audit fields in dynamic model commands", async () => {
    const request = vi.fn(
      async (
        _path: string,
        _options?: Pick<RequestInit, "body" | "method" | "signal">,
      ) => new Response(JSON.stringify(localModelSource), { status: 200 }),
    );
    const client = createLanguageServiceClient(request);
    const candidate = {
      id: "00000000-0000-4000-8000-000000000005",
      version: 9,
    } as LocalModelCandidate;
    const version = {
      id: "00000000-0000-4000-8000-000000000006",
      availability: { version: 4 },
    } as SignedLocalModelCatalogRelease["versions"][number];

    await client.evaluateCandidate(candidate);
    await client.updateSourceState(localModelSource, "disabled");
    await client.updateModelAvailability(
      version,
      "enabled_by_override",
      "Reviewed advisory finding.",
      "License provenance was independently verified.",
    );

    expect(JSON.parse(request.mock.calls[0]![1]?.body as string)).toMatchObject(
      {
        expectedVersion: 9,
        expectedState: "discovered",
      },
    );
    expect(JSON.parse(request.mock.calls[1]![1]?.body as string)).toMatchObject(
      {
        state: "disabled",
        expectedVersion: 7,
      },
    );
    expect(JSON.parse(request.mock.calls[2]![1]?.body as string)).toMatchObject(
      {
        state: "enabled_by_override",
        expectedVersion: 4,
        reason: "Reviewed advisory finding.",
        overrideReason: "License provenance was independently verified.",
      },
    );
  });

  it("keeps platform administration when its panel loads apart from startup", () => {
    expect(
      renderToStaticMarkup(
        createElement(PlatformLanguageServicesPanel, {
          client: createLanguageServiceClient(vi.fn()),
          signedIn: true,
        }),
      ),
    ).toContain("Platform language administration</summary>");
    expect(
      renderToStaticMarkup(createElement(PlatformPanelDidNotLoad)),
    ).toContain("Reload VERA to try again.");
  });
});
