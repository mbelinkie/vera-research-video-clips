import { act } from "react";
import {
  ProjectKeywordCatalogSchema,
  type ProjectKeywordCatalog,
} from "@research-video/contracts";
import { visibleKeywordFixture } from "./test-support/source-keyword-fixtures.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectKeywordsCard } from "./project-keywords-card.tsx";
import { deferredResponse, renderPanel } from "./test-support/render-panel.ts";
import {
  keywordCatalogFixture,
  keywordFixture,
  keywordSuggestionFixture,
  keywordProject,
  keywordUser,
  keywordId,
} from "./test-support/keyword-fixtures.ts";

// Keep the legacy write assertions on their own requests. The newly mounted
// read is a separate scoped POST with a current-version fixture.
function stubKeywordFetch(
  fetch: (...args: any[]) => Promise<Response>,
  projectTotals?: (catalog: ProjectKeywordCatalog) => ProjectKeywordCatalog,
) {
  let catalog: ProjectKeywordCatalog | undefined;
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    if (path.endsWith("/sources/keyword-hits")) {
      if (!catalog) return new Response(null, { status: 404 });
      return Response.json(
        visibleKeywordFixture(
          projectTotals?.(catalog) ?? catalog,
          JSON.parse(String(init.body)),
        ),
      );
    }
    const result = await fetch(path, init);
    if (
      path.endsWith("/keywords") &&
      (!init.method || init.method === "GET") &&
      result.ok
    ) {
      const parsed = ProjectKeywordCatalogSchema.safeParse(
        await result.clone().json(),
      );
      if (parsed.success) catalog = parsed.data;
    }
    return result;
  });
}

const changed = vi.fn();
const source = {
  projectId: keywordProject,
  projectName: "Synthetic",
  selfUserId: keywordUser,
  openToJoin: false,
  auth: { authorization: "Bearer synthetic" },
  onKeywordsChanged: changed,
};
let panel: Awaited<ReturnType<typeof renderPanel>> | undefined;
afterEach(async () => {
  await panel?.unmount();
  panel = undefined;
  changed.mockClear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("mounted project keywords", () => {
  it("adds, disables and restores using scoped real request shapes, then invalidates keyword consumers", async () => {
    const k = keywordFixture(10, "Ocean");
    const disabled = { ...k, enabled: false, version: 2 };
    const enabled = { ...k, version: 3 };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(keywordCatalogFixture([])))
      .mockResolvedValueOnce(
        Response.json({
          projectId: keywordProject,
          keywordSetVersion: 2,
          keyword: k,
        }),
      )
      .mockResolvedValueOnce(
        Response.json(keywordCatalogFixture([k], false, 2)),
      )
      .mockResolvedValueOnce(
        Response.json({
          projectId: keywordProject,
          keywordSetVersion: 3,
          keyword: disabled,
        }),
      )
      .mockResolvedValueOnce(
        Response.json(keywordCatalogFixture([disabled], false, 3)),
      )
      .mockResolvedValueOnce(
        Response.json({
          projectId: keywordProject,
          keywordSetVersion: 4,
          keyword: enabled,
        }),
      )
      .mockResolvedValueOnce(
        Response.json(keywordCatalogFixture([enabled], false, 4)),
      );
    stubKeywordFetch(fetch);
    panel = await renderPanel(
      <ProjectKeywordsCard source={source} role="owner" />,
    );
    expect(panel.host.textContent).toContain("No keywords yet");
    await act(async () =>
      panel!.type(panel!.find("[data-kw-quick]"), " Ocean "),
    );
    await act(async () => {
      panel!
        .find("form")
        .dispatchEvent(
          new window.Event("submit", { bubbles: true, cancelable: true }),
        );
      panel!
        .find("form")
        .dispatchEvent(
          new window.Event("submit", { bubbles: true, cancelable: true }),
        );
    });
    expect(panel.host.textContent).toContain("Added “Ocean”.");
    // Nothing is waiting to be counted, so nothing says it is.
    expect(panel.host.textContent).not.toContain("are updating");
    expect(changed).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetch.mock.calls[1]![1].body)).toMatchObject({
      label: "Ocean",
      idempotencyKey: expect.any(String),
    });
    await act(async () => panel!.click(panel!.button("Edit")));
    await act(async () => panel!.click(panel!.button("Disable keyword")));
    expect(panel.host.textContent).toContain("Not marked while disabled");
    expect(panel.host.textContent).toContain(
      "Disabled “Ocean”. It stays in the list, and Research stops marking it.",
    );
    await act(async () => panel!.click(panel!.button("Restore")));
    expect(panel.host.textContent).toContain("No matches");
    expect(panel.host.textContent).toContain(
      "Restored “Ocean”. Research marks it again.",
    );
    expect(changed).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls.map((c) => [c[0], c[1].method ?? "GET"])).toEqual([
      [`/cloud-api/api/projects/${keywordProject}/keywords`, "GET"],
      [`/cloud-api/api/projects/${keywordProject}/keywords`, "POST"],
      [`/cloud-api/api/projects/${keywordProject}/keywords`, "GET"],
      [`/cloud-api/api/projects/${keywordProject}/keywords/${k.id}`, "PATCH"],
      [`/cloud-api/api/projects/${keywordProject}/keywords`, "GET"],
      [`/cloud-api/api/projects/${keywordProject}/keywords/${k.id}`, "PATCH"],
      [`/cloud-api/api/projects/${keywordProject}/keywords`, "GET"],
    ]);
  });

  it("reads for read-only members and never exposes write controls on an archived project", async () => {
    stubKeywordFetch(vi.fn(async () => Response.json(keywordCatalogFixture())));
    panel = await renderPanel(
      <ProjectKeywordsCard source={source} role="viewer" />,
    );
    expect(panel.host.textContent).toContain("Ocean");
    expect(panel.host.querySelector("[data-kw-quick]")).toBeNull();
    await panel.rerender(
      <ProjectKeywordsCard
        source={{ ...source, archived: true }}
        role="owner"
      />,
    );
    expect(panel.host.textContent).toContain("Ocean");
    expect(panel.host.querySelector("button")).toBeNull();
  });

  it("refreshes the membership when a cached Producer write is denied", async () => {
    const denied = vi.fn();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(keywordCatalogFixture()))
      .mockResolvedValueOnce(
        Response.json(
          {
            error: {
              code: "project_access_denied",
              message: "You do not have access to this project.",
              retryable: false,
            },
          },
          { status: 403 },
        ),
      )
      .mockResolvedValueOnce(Response.json(keywordCatalogFixture()));
    stubKeywordFetch(fetch);
    const scoped = { ...source, onKeywordPermissionDenied: denied };
    panel = await renderPanel(
      <ProjectKeywordsCard source={scoped} role="administrator" />,
    );
    await act(async () =>
      panel!.type(panel!.find("[data-kw-quick]"), "Denied"),
    );
    await act(async () =>
      panel!
        .find("form")
        .dispatchEvent(
          new window.Event("submit", { bubbles: true, cancelable: true }),
        ),
    );
    expect(denied).toHaveBeenCalledTimes(1);
    expect(changed).not.toHaveBeenCalled();
    expect(panel.host.textContent).not.toContain("Retry save");
    expect(panel.host.querySelector("[data-kw-quick]")).toBeNull();
    // The parent invalidates the cached role before re-reading the roster.
    await panel.rerender(
      <ProjectKeywordsCard source={scoped} role={undefined} />,
    );
    expect(panel.host.querySelector("[data-kw-quick]")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
    await panel.rerender(
      <ProjectKeywordsCard source={scoped} role="researcher" />,
    );
    expect(panel.host.textContent).toContain("Ocean");
    expect(panel.host.querySelector("[data-kw-quick]")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("ignores a late read from a switched project and shows no unverified keywords", async () => {
    const old = deferredResponse();
    const next = deferredResponse();
    const fetch = vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(next.promise);
    stubKeywordFetch(fetch);
    panel = await renderPanel(
      <ProjectKeywordsCard source={source} role="owner" />,
    );
    await panel.rerender(
      <ProjectKeywordsCard
        source={{ ...source, projectId: keywordId(99) }}
        role="owner"
      />,
    );
    await act(async () => old.resolve(Response.json(keywordCatalogFixture())));
    expect(panel.host.textContent).not.toContain("Ocean");
    await act(async () =>
      next.resolve(
        Response.json({
          ...keywordCatalogFixture([]),
          projectId: keywordId(99),
        }),
      ),
    );
    expect(panel.host.textContent).toContain("No keywords yet");
  });

  it("retries the same uncertain command, not a second create, and polls only while open", async () => {
    vi.useFakeTimers();
    const k = keywordFixture(10, "Ocean");
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(keywordCatalogFixture([])))
      .mockRejectedValueOnce(new Error("Connection lost"))
      .mockResolvedValueOnce(
        Response.json({
          projectId: keywordProject,
          keywordSetVersion: 2,
          keyword: k,
        }),
      )
      .mockResolvedValueOnce(Response.json(keywordCatalogFixture([k], true, 2)))
      .mockResolvedValueOnce(
        Response.json(keywordCatalogFixture([k], false, 2)),
      );
    stubKeywordFetch(fetch);
    panel = await renderPanel(
      <ProjectKeywordsCard source={source} role="administrator" />,
    );
    await act(async () => panel!.type(panel!.find("[data-kw-quick]"), "Ocean"));
    await act(async () =>
      panel!
        .find("form")
        .dispatchEvent(
          new window.Event("submit", { bubbles: true, cancelable: true }),
        ),
    );
    expect(changed).not.toHaveBeenCalled();
    await act(async () => panel!.click(panel!.button("Retry save")));
    expect(fetch.mock.calls[1]![1].body).toBe(fetch.mock.calls[2]![1].body);
    expect(panel.host.textContent).toContain("Counting…");
    expect(panel.host.textContent).toContain(
      "Added “Ocean”. Match counts are updating.",
    );
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(panel.host.textContent).toContain("No matches");
    // r7 clears the message once counting ends.
    expect(panel.host.querySelector("[data-kw-status]")).toBeNull();
    await panel.unmount();
    panel = undefined;
    await vi.advanceTimersByTimeAsync(9000);
    expect(fetch).toHaveBeenCalledTimes(5);
  });
});

describe("keyword details and filtering", () => {
  it("submits one complete versioned edit with a language and navigates by keyword ID", async () => {
    const k = keywordFixture(10, "Ocean", true, 3);
    const saved = {
      ...k,
      label: "Sea",
      description: "Water",
      version: 2,
      aliases: [
        {
          ...k.aliases[0]!,
          phrase: "Sea",
          normalizedPhrase: "sea",
          version: 2,
        },
        {
          ...k.aliases[0]!,
          id: keywordId(202),
          phrase: "Mar",
          normalizedPhrase: "mar",
          language: "es",
        },
      ],
    };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(keywordCatalogFixture([k])))
      .mockResolvedValueOnce(
        Response.json({
          projectId: keywordProject,
          keywordSetVersion: 2,
          keyword: saved,
        }),
      )
      .mockResolvedValueOnce(
        Response.json(keywordCatalogFixture([saved], false, 2)),
      );
    stubKeywordFetch(fetch, (catalog) => ({
      ...catalog,
      keywords: catalog.keywords.map((k) => ({
        ...k,
        matchCount: 19,
        sourceCount: 1,
      })),
    }));
    const navigate = vi.fn();
    panel = await renderPanel(
      <ProjectKeywordsCard
        source={{ ...source, onOpenKeywordSources: navigate }}
        role="owner"
      />,
    );
    await act(async () => panel!.click(panel!.button("Edit")));
    await act(async () => panel!.type(panel!.find("[data-kw-f-label]"), "Sea"));
    await act(async () => panel!.type(panel!.find("textarea"), "Water"));
    await act(async () => panel!.click(panel!.button("+ Add phrase")));
    await act(async () =>
      panel!.type(panel!.find('[aria-label="Phrase 1"]'), "Mar"),
    );
    // Linkedom requires clearing the old option before selecting the next.
    const language = panel.find<HTMLSelectElement>(
      '[aria-label="Language for phrase 1"]',
    );
    await act(async () => {
      language.querySelector('option[value="en"]')!.removeAttribute("selected");
      language
        .querySelector('option[value="es"]')!
        .setAttribute("selected", "");
      language.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    await act(async () =>
      panel!
        .find("[data-kw-form]")
        .dispatchEvent(
          new window.Event("submit", { bubbles: true, cancelable: true }),
        ),
    );
    expect(fetch.mock.calls[1]![0]).toContain(`/keywords/${k.id}/details`);
    expect(JSON.parse(fetch.mock.calls[1]![1].body)).toMatchObject({
      label: "Sea",
      description: "Water",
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
    expect(changed).toHaveBeenCalledOnce();
    expect(panel.host.textContent).toContain("Saved “Sea” with 2 phrases.");
    await act(async () =>
      panel!.type(panel!.find('[aria-label="Find keywords"]'), "mar"),
    );
    expect(panel.host.textContent).toContain("Showing 1 of 1 · matching “mar”");
    expect(panel.find("[data-kw-count]").textContent).toContain(
      "19 in 1 source",
    );
    await act(async () => panel!.click(panel!.find("[data-kw-count]")));
    expect(navigate).toHaveBeenCalledWith(saved);
    await act(async () =>
      panel!.type(panel!.find('[aria-label="Find keywords"]'), "  no match  "),
    );
    expect(panel.host.textContent).toContain("No keywords match “no match”.");
    await act(async () =>
      panel!.type(panel!.find('[aria-label="Find keywords"]'), "  "),
    );
    const show = panel.find<HTMLSelectElement>('[aria-label="Show keywords"]');
    await act(async () => {
      show.querySelector('option[value="all"]')!.removeAttribute("selected");
      show.querySelector('option[value="off"]')!.setAttribute("selected", "");
      show.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    expect(panel.host.textContent).toContain("No keywords match this filter.");
  });
});

describe("Researcher keyword suggestions", () => {
  const base = `/cloud-api/api/projects/${keywordProject}`;
  const newKeyword = keywordSuggestionFixture(300, {
    proposedLabel: "Rip current",
    phrase: "riptide",
    language: "en",
    rationale: "Lifeguards say this",
  });
  const newPhrase = keywordSuggestionFixture(301, {
    keywordId: keywordId(10),
    phrase: "mar",
    language: "es",
  });
  const reviewed = (
    suggestion: typeof newKeyword,
    state: "approved" | "rejected",
    id = suggestion.keywordId,
  ) => ({
    ...suggestion,
    ...(id ? { keywordId: id } : {}),
    state,
    version: 2,
    reviewedBy: suggestion.proposedBy,
    reviewedAt: suggestion.createdAt,
  });
  const ocean = keywordFixture(10, "Ocean");
  const withSuggestions = (
    suggestions: unknown[],
    keywords = [ocean],
    version = 1,
  ) => ({ ...keywordCatalogFixture(keywords, false, version), suggestions });
  const refused = (status: number, code: string, message: string) =>
    Response.json({ error: { code, message, retryable: false } }, { status });
  const list = () => panel!.host.querySelector("[data-kw-suggestions]");
  const press = (name: string) =>
    act(async () => panel!.click(panel!.find(`[aria-label="${name}"]`)));

  it("approves a suggested keyword through the review route and refreshes the list", async () => {
    const saved = keywordFixture(11, "Rip current");
    saved.aliases.push({
      ...saved.aliases[0]!,
      id: keywordId(212),
      phrase: "riptide",
      normalizedPhrase: "riptide",
      language: "en",
    });
    const approved = reviewed(newKeyword, "approved", saved.id);
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(withSuggestions([newKeyword, newPhrase])),
      )
      .mockResolvedValueOnce(
        Response.json({
          projectId: keywordProject,
          keywordSetVersion: 2,
          suggestion: approved,
          keyword: saved,
          alias: saved.aliases[1],
        }),
      )
      .mockResolvedValueOnce(
        Response.json(
          withSuggestions([newPhrase, approved], [ocean, saved], 2),
        ),
      );
    stubKeywordFetch(fetch);
    panel = await renderPanel(
      <ProjectKeywordsCard source={source} role="administrator" />,
    );
    expect(list()!.textContent).toContain("Rip current");
    expect(list()!.textContent).toContain("riptide (English)");
    expect(list()!.textContent).toContain("Fixture Member");
    expect(list()!.textContent).toContain("Lifeguards say this");
    expect(list()!.textContent).toContain("mar (Spanish)");
    await press("Approve riptide");
    expect([fetch.mock.calls[1]![0], fetch.mock.calls[1]![1].method]).toEqual([
      `${base}/keyword-suggestions/${newKeyword.id}/review`,
      "POST",
    ]);
    expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({
      action: "approve",
      expectedSuggestionVersion: 1,
      expectedKeywordSetVersion: 1,
      idempotencyKey: expect.any(String),
    });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(panel.host.textContent).toContain(
      "Approved “riptide” for “Rip current”.",
    );
    expect(
      panel.find("[data-kw-list]").querySelectorAll("[data-kw-row]"),
    ).toHaveLength(2);
    expect(list()!.textContent).not.toContain("riptide");
    expect(list()!.textContent).toContain("mar (Spanish)");
  });

  it("rejects a suggestion and leaves the keywords alone", async () => {
    const rejected = reviewed(newPhrase, "rejected");
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(withSuggestions([newPhrase])))
      .mockResolvedValueOnce(
        Response.json({
          projectId: keywordProject,
          keywordSetVersion: 1,
          suggestion: rejected,
        }),
      )
      .mockResolvedValueOnce(Response.json(withSuggestions([rejected])));
    stubKeywordFetch(fetch);
    panel = await renderPanel(
      <ProjectKeywordsCard source={source} role="owner" />,
    );
    expect(list()!.textContent).toContain("Ocean");
    await press("Reject mar");
    expect(JSON.parse(fetch.mock.calls[1]![1].body).action).toBe("reject");
    expect(panel.host.textContent).toContain(
      "Rejected “mar”. Keywords are unchanged.",
    );
    expect(list()).toBeNull();
    expect(changed).not.toHaveBeenCalled();
  });

  it.each(["viewer", "researcher", "editor"] as const)(
    "offers no review to a %s, nor on an archived project",
    async (role) => {
      const fetch = vi.fn(async () =>
        Response.json(withSuggestions([newKeyword])),
      );
      stubKeywordFetch(fetch);
      panel = await renderPanel(
        <ProjectKeywordsCard source={source} role={role} />,
      );
      expect(panel.host.textContent).toContain("Ocean");
      expect(list()).toBeNull();
      await panel.rerender(
        <ProjectKeywordsCard
          source={{ ...source, archived: true }}
          role="owner"
        />,
      );
      expect(panel.host.textContent).toContain("Ocean");
      expect(list()).toBeNull();
    },
  );

  it("drops the review controls when the server refuses someone without the right", async () => {
    const denied = vi.fn();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(withSuggestions([newKeyword])))
      .mockResolvedValueOnce(
        refused(
          403,
          "project_access_denied",
          "You do not have access to this project.",
        ),
      );
    stubKeywordFetch(fetch);
    panel = await renderPanel(
      <ProjectKeywordsCard
        source={{ ...source, onKeywordPermissionDenied: denied }}
        role="administrator"
      />,
    );
    await press("Approve riptide");
    expect(panel.find('[role="alert"]').textContent).toContain(
      "You do not have access",
    );
    expect(denied).toHaveBeenCalledOnce();
    expect(changed).not.toHaveBeenCalled();
    expect(list()).toBeNull();
    expect(panel.host.textContent).not.toContain("Approved");
  });

  it("reads the latest list after another Producer got there first", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(withSuggestions([newKeyword])))
      .mockResolvedValueOnce(
        refused(
          409,
          "conflict",
          "The project keyword set changed; reload before approving.",
        ),
      )
      .mockResolvedValueOnce(
        Response.json(withSuggestions([newKeyword], [ocean], 2)),
      )
      .mockResolvedValueOnce(
        refused(
          409,
          "conflict",
          "The keyword suggestion changed; reload before reviewing it.",
        ),
      )
      .mockResolvedValueOnce(
        Response.json(
          withSuggestions([reviewed(newKeyword, "rejected")], [ocean], 2),
        ),
      );
    stubKeywordFetch(fetch);
    panel = await renderPanel(
      <ProjectKeywordsCard source={source} role="owner" />,
    );
    await press("Approve riptide");
    expect(panel.find('[role="alert"]').textContent).toBe(
      "The keyword list changed first. This is the latest list. Check the suggestion and try again.",
    );
    await press("Approve riptide");
    expect(
      JSON.parse(fetch.mock.calls[3]![1].body).expectedKeywordSetVersion,
    ).toBe(2);
    expect(panel.find('[role="alert"]').textContent).toBe(
      "Someone else already answered this suggestion. This is the latest list.",
    );
    expect(list()).toBeNull();
    expect(changed).not.toHaveBeenCalled();
  });

  it("refuses a phrase another keyword owns before asking the server", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          withSuggestions([newKeyword], [keywordFixture(12, "Riptide")]),
        ),
      );
    stubKeywordFetch(fetch);
    panel = await renderPanel(
      <ProjectKeywordsCard source={source} role="owner" />,
    );
    await press("Approve riptide");
    expect(panel.find('[role="alert"]').textContent).toBe(
      "“riptide” already matches under the keyword “Riptide”. A phrase can belong to only one keyword.",
    );
    expect(fetch).toHaveBeenCalledOnce();
  });
});
