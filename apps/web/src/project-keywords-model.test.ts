import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canEditKeywords,
  detailsKeyword,
  keywordDraft,
  hasKeywordCountLink,
  keywordCount,
  keywordSaveNotice,
  otherPhraseOwner,
  quickKeyword,
  readKeywords,
  toggleKeyword,
  visibleKeywords,
  writeKeyword,
  type KeywordScope,
} from "./project-keywords-model.ts";
import {
  keywordCatalogFixture,
  keywordFixture,
  keywordId,
  keywordProject,
  keywordUser,
} from "./test-support/keyword-fixtures.ts";

const scope = (writable = true): KeywordScope => ({
  projectId: keywordProject,
  selfUserId: keywordUser,
  auth: { authorization: "Bearer synthetic" },
  signal: new AbortController().signal,
  isCurrent: () => true,
  writable: () => writable,
});
afterEach(() => vi.unstubAllGlobals());

describe("project keyword model and transport", () => {
  it("sorts enabled first, searches descriptions and disabled aliases without mutating the catalog", () => {
    const off = keywordFixture(12, "A disabled", false, 99);
    const z = keywordFixture(13, "Zebra", true, 10);
    const a = {
      ...keywordFixture(14, "Apple"),
      description: "Food",
      aliases: [
        {
          ...keywordFixture(14, "Apple").aliases[0]!,
          phrase: "Pomme",
          normalizedPhrase: "pomme",
          language: "fr",
          enabled: false,
        },
      ],
    };
    const catalog = keywordCatalogFixture([off, z, a]);
    expect(visibleKeywords(catalog).map((k) => k.label)).toEqual([
      "Apple",
      "Zebra",
      "A disabled",
    ]);
    expect(
      visibleKeywords(catalog, "", "all", "most").map((k) => k.label),
    ).toEqual(["Zebra", "Apple", "A disabled"]);
    expect(visibleKeywords(catalog, " POMME ")).toEqual([a]);
    expect(visibleKeywords(catalog, "food")).toEqual([a]);
    expect(visibleKeywords(catalog, "", "off")).toEqual([off]);
    expect(catalog.keywords).toEqual([off, z, a]);
    expect(otherPhraseOwner(catalog, "  A DISABLED ")).toEqual(off);
    expect(otherPhraseOwner(catalog, "a disabled", off.id)).toBeUndefined();
  });

  it("creates and toggles only scoped versioned commands", () => {
    const catalog = keywordCatalogFixture();
    const k = catalog.keywords[0]!;
    expect(quickKeyword(keywordProject, " Ocean ", "key").body).toEqual({
      label: "Ocean",
      idempotencyKey: "key",
    });
    expect(() => quickKeyword(keywordProject, " ", "key")).toThrow();
    expect(() =>
      quickKeyword(keywordProject, "a".repeat(121), "key"),
    ).toThrow();
    expect(toggleKeyword(catalog, k, "key")).toMatchObject({
      projectId: keywordProject,
      path: "/keywords/" + k.id,
      method: "PATCH",
      body: {
        enabled: false,
        expectedKeywordVersion: 1,
        expectedKeywordSetVersion: 1,
        idempotencyKey: "key",
      },
    });
    expect(() => toggleKeyword(catalog, { ...k, version: 2 }, "key")).toThrow();
    expect(() =>
      toggleKeyword(catalog, { ...k, projectId: keywordId(99) }, "key"),
    ).toThrow();
    expect(
      [
        undefined,
        "owner",
        "administrator",
        "editor",
        "researcher",
        "viewer",
      ].map((r) => canEditKeywords(r as Parameters<typeof canEditKeywords>[0])),
    ).toEqual([false, true, true, false, false, false]);
    expect(canEditKeywords("owner", true)).toBe(false);
    expect(keywordCount(k, true)).toBe("Counting…");
    expect(keywordCount(k, false)).toBe("No matches");
    expect(keywordCount(k, false, true)).toBe("Count unavailable");
    expect(
      keywordCount({ ...k, matchCount: 4, sourceCount: 1 }, false, true),
    ).toBe("4 · not current");
    expect(keywordCount({ ...k, matchCount: 4, sourceCount: 1 }, false)).toBe(
      "4 in 1 source",
    );
    expect(keywordCount({ ...k, enabled: false }, true)).toBe(
      "Not marked while disabled",
    );
  });

  it("does not dispatch unauthorized or foreign writes and rejects foreign catalog responses", async () => {
    const fetch = vi.fn(async () =>
      Response.json({ ...keywordCatalogFixture(), projectId: keywordId(99) }),
    );
    vi.stubGlobal("window", {});
    vi.stubGlobal("fetch", fetch);
    const command = quickKeyword(keywordProject, "Ocean", "key");
    await expect(writeKeyword(scope(false), command)).rejects.toThrow(
      "Only Producers",
    );
    await expect(
      writeKeyword({ ...scope(), projectId: keywordId(99) }, command),
    ).rejects.toThrow("another project");
    expect(fetch).not.toHaveBeenCalled();
    await expect(readKeywords(scope())).rejects.toThrow("verify");
  });

  it("keeps an ambiguous browser write retryable but forwards actual session expiry and read outages", async () => {
    vi.stubEnv("VITE_BROWSER_AUTH", "true");
    vi.resetModules();
    try {
      const browser = await import("./project-keywords-model.ts");
      expect((await import("./browser-api.ts")).browserMode).toBe(true);
      const unavailable = vi.fn();
      const current = {
        ...scope(),
        auth: {
          authorization: "",
          csrfToken: "synthetic",
          onUnavailable: unavailable,
        },
      };
      vi.stubGlobal("window", {});
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockRejectedValueOnce(new TypeError("Lost reply"))
          .mockResolvedValueOnce(
            Response.json(
              {
                error: {
                  code: "unauthenticated",
                  message: "Sign in again",
                  retryable: false,
                },
              },
              { status: 401 },
            ),
          )
          .mockRejectedValueOnce(new TypeError("Read outage")),
      );
      const command = browser.quickKeyword(keywordProject, "Ocean", "same-key");
      await expect(browser.writeKeyword(current, command)).rejects.toThrow(
        "Lost reply",
      );
      expect(unavailable).not.toHaveBeenCalled();
      await expect(
        browser.writeKeyword(current, command),
      ).rejects.toMatchObject({ status: 401 });
      expect(unavailable).toHaveBeenCalledExactlyOnceWith("expired");
      await expect(browser.readKeywords(current)).rejects.toThrow(
        "Read outage",
      );
      expect(unavailable.mock.calls).toEqual([["expired"], ["unavailable"]]);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("preserves typed refusal through native transport and checks mutation receipt identity", async () => {
    const k = keywordFixture(10, "Ocean");
    const bridge = vi
      .fn()
      .mockResolvedValueOnce({
        status: 409,
        body: JSON.stringify({
          error: { code: "phrase_owned", message: "Owned", retryable: false },
        }),
      })
      .mockResolvedValueOnce({
        status: 200,
        body: JSON.stringify({
          projectId: keywordProject,
          keywordSetVersion: 2,
          keyword: { ...k, id: keywordId(99), enabled: false, version: 2 },
        }),
      });
    vi.stubGlobal("window", { researchVideoDesktop: { request: bridge } });
    const command = quickKeyword(keywordProject, "Ocean", "key");
    await expect(writeKeyword(scope(), command)).rejects.toMatchObject({
      status: 409,
      code: "phrase_owned",
      message: expect.stringContaining("already used"),
    });
    const toggle = toggleKeyword(keywordCatalogFixture([k]), k, "other");
    await expect(writeKeyword(scope(), toggle)).rejects.toThrow("verify");
    expect(bridge.mock.calls[0]![0]).toMatchObject({
      target: "cloud",
      method: "POST",
      path: `/api/projects/${keywordProject}/keywords`,
      body: JSON.stringify(command.body),
    });
  });
});

it("preserves the complete saved alias snapshot and refuses ownership by disabled keywords", () => {
  const k = keywordFixture(10, "Ocean", true, 2);
  const other = keywordFixture(11, "Sand", false);
  const catalog = keywordCatalogFixture([k, other]);
  const draft = keywordDraft("", k);
  draft.label = "Sea";
  draft.aliases.push({
    key: "new",
    phrase: "Mar",
    language: "es",
    enabled: true,
  });
  expect(detailsKeyword(catalog, draft, "key").body).toMatchObject({
    label: "Sea",
    description: null,
    expectedKeywordVersion: 1,
    aliases: [
      {
        id: k.aliases[0]!.id,
        expectedAliasVersion: 1,
        phrase: "Ocean",
        language: "mul",
        enabled: true,
      },
      { phrase: "Mar", language: "es", enabled: true },
    ],
  });
  draft.aliases[1]!.phrase = "SAND";
  expect(() => detailsKeyword(catalog, draft, "key")).toThrow(
    "“SAND” already matches under the keyword “Sand”, which is disabled. Restore that keyword or choose another phrase.",
  );
  expect(() =>
    detailsKeyword(
      keywordCatalogFixture([k, { ...other, enabled: true }]),
      draft,
      "key",
    ),
  ).toThrow(
    "“SAND” already matches under the keyword “Sand”. A phrase can belong to only one keyword.",
  );
  expect(hasKeywordCountLink(k, catalog)).toBe(true);
  expect(hasKeywordCountLink(k, keywordCatalogFixture([k], true))).toBe(false);
  expect(hasKeywordCountLink(other, catalog)).toBe(false);
});

it("counts the keyword itself and only enabled nonimplicit phrases in r7 save notices", () => {
  const k = keywordFixture(10, "Ocean");
  const command = quickKeyword(keywordProject, "Ocean", "key");
  expect(keywordSaveNotice(command, k)).toBe(
    "Added “Ocean”. Match counts are updating.",
  );
  const alias = {
    ...k.aliases[0]!,
    id: keywordId(999),
    language: "en",
    phrase: "Sea",
    normalizedPhrase: "sea",
  };
  expect(
    keywordSaveNotice(command, { ...k, aliases: [...k.aliases, alias] }),
  ).toBe("Added “Ocean” with 2 phrases. Match counts are updating.");
  expect(
    keywordSaveNotice(command, {
      ...k,
      aliases: [...k.aliases, { ...alias, enabled: false }],
    }),
  ).toBe("Added “Ocean”. Match counts are updating.");
});
