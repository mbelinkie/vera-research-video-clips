import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SourceKeywordHitsQuerySchema,
  type ProjectRole,
} from "@research-video/contracts";
import { R7_SECTIONS, ResearchSettingsR7 } from "./research-settings-r7.tsx";
import { keywordCatalogFixture } from "./test-support/keyword-fixtures.ts";
import { renderPanel, deferredResponse } from "./test-support/render-panel.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const unconfirmedRights = {
  projectId,
  state: "not_confirmed",
  version: 0,
  exportsCovered: 0,
};
const confirmedRights = {
  ...unconfirmedRights,
  state: "confirmed",
  version: 1,
  basis: "fair_use",
  confirmedBy: {
    userId: projectId,
    displayName: "Alex Rivera",
    handle: "alex",
  },
  confirmedAt: "2026-12-07T12:00:00.000Z",
  exportsCovered: 47,
};
const nextProject = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const source = (id = projectId) => ({
  projectId: id,
  projectName: "Synthetic project",
  selfUserId: "019fbb95-cd76-7920-93fa-e23ba755ee42",
  openToJoin: false,
  auth: { authorization: "Bearer synthetic" },
});
const emptyKeywords = {
  ...keywordCatalogFixture([]),
  projectId,
  currentUserId: source().selfUserId,
};
const emptyKeywordProjection = (init?: RequestInit) => ({
  projectId,
  keywordSetVersion: 1,
  query: SourceKeywordHitsQuerySchema.parse(JSON.parse(String(init?.body))),
  revision: "0".repeat(64),
  visibleSourceCount: 0,
  visiblePendingSourceCount: 0,
  visibleErrorSourceCount: 0,
  matchedSourceCount: 0,
  totals: [],
  rows: [],
});
const render = (role: ProjectRole, id = projectId) => (
  <ResearchSettingsR7
    key={id}
    source={source(id)}
    role={role}
    members={<span>Verified Members</span>}
    onClose={vi.fn()}
    onProjectSaved={vi.fn()}
  />
);
let panel: Awaited<ReturnType<typeof renderPanel>> | undefined;
afterEach(async () => {
  await panel?.unmount();
  panel = undefined;
  vi.unstubAllGlobals();
});
// Paid settings are fetched alongside captions. Keep existing captions
// fixtures and call assertions focused on their own endpoint.
function stubCaptionsFetch(
  fetch: (path: string, init?: RequestInit) => Promise<Response>,
) {
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
    path.endsWith("/paid-services")
      ? Promise.resolve(
          Response.json({
            canEdit: false,
            services: ["transcription", "translation", "narration"].map(
              (service) => ({
                service,
                policy: "off",
                version: 0,
                provider: null,
                forYou: "not_set_up",
              }),
            ),
          }),
        )
      : fetch(path, init),
  );
}
const select = async (id: string) => {
  const p = panel!;
  await act(async () => p.click(p.find(`[data-set-nav="${id}"]`)));
};
// Ticket references and our own words for the work, never a user's.
const INTERNAL =
  /#\d|\b(?:this|first|later) slice\b|tracked by|held by|approved scope|not implemented|not connected|metadata|lifecycle/i;
const captions = () =>
  panel!.find<HTMLInputElement>('[data-sub="transcripts"] input');
const toggle = async (value: boolean) => {
  const input = captions();
  input.checked = value;
  await act(async () => panel!.click(input));
};

describe("mounted r7 settings first slice", () => {
  it("shows all six approved sections, retains Members, and refuses unconnected settings", async () => {
    const fetch = vi.fn(async (path: string, _init?: RequestInit) =>
      Response.json(
        path.endsWith("/rights-basis")
          ? unconfirmedRights
          : path.endsWith("/sources/keyword-hits")
            ? emptyKeywordProjection(_init)
            : emptyKeywords,
      ),
    );
    vi.stubGlobal("fetch", fetch);
    panel = await renderPanel(render("owner"));
    expect(panel.host.textContent).toContain("Verified Members");
    expect(
      [...panel.host.querySelectorAll("[data-set-nav]")].map((el) =>
        el.getAttribute("data-set-nav"),
      ),
    ).toEqual(["members", "general", "paid", "script", "video", "delivery"]);
    for (const id of ["general", "script", "video", "delivery"]) {
      await select(id);
      if (id === "script") {
        expect(panel.find<HTMLInputElement>("[data-kw-quick]").disabled).toBe(
          false,
        );
        expect(panel.button("Add").disabled).toBe(false);
      }
      expect(panel.host.querySelectorAll("[data-sub]").length).toBeGreaterThan(
        1,
      );
      for (const control of panel.host.querySelectorAll(
        "[data-set-body] button[disabled], [data-set-body] input[disabled], [data-set-body] textarea[disabled], [data-set-body] select[disabled]",
      )) {
        if (control.closest('[data-sub="rights"]')) continue;
        expect(control.getAttribute("aria-description"), id).toMatch(/\S/);
      }
      expect(
        [
          ...panel.host.querySelectorAll<HTMLInputElement>(
            "[data-set-body] input, [data-set-body] button, [data-set-body] select, [data-set-body] textarea",
          ),
        ]
          .filter(
            (el) => !el.closest('[data-sub="rights"], [data-sub="keywords"]'),
          )
          .every((el) => el.disabled),
      ).toBe(true);
      expect(
        panel.host.querySelectorAll(
          '[data-sub="archive"], [data-sub="delete"], [data-closure-open]',
        ),
      ).toHaveLength(0);
    }
    await select("members");
    expect(panel.host.textContent).toContain("Verified Members");
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenCalledWith(
      `/cloud-api/api/projects/${projectId}/sources/keyword-hits`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          limit: 1,
          offset: 0,
          hidden: "exclude",
          selectedKeywordIds: [],
          sort: "date",
          direction: "desc",
        }),
      }),
    );
    expect(fetch.mock.calls.map(([path]) => path)).toContain(
      `/cloud-api/api/projects/${projectId}/keywords`,
    );
    expect(fetch).toHaveBeenCalledWith(
      `/cloud-api/api/projects/${projectId}/rights-basis`,
      expect.objectContaining({ method: "GET" }),
    );
  });

  it.each([
    "owner",
    "administrator",
    "editor",
    "researcher",
    "viewer",
  ] as const)("speaks plainly to a %s in every section", async (role) => {
    stubCaptionsFetch(
      vi.fn(async (url: string, init?: RequestInit) =>
        Response.json(
          url.endsWith("/sources/keyword-hits")
            ? emptyKeywordProjection(init)
            : url.endsWith("/rights-basis")
              ? unconfirmedRights
              : url.endsWith("/keywords")
                ? emptyKeywords
                : { preferred: true, version: 1 },
        ),
      ),
    );
    panel = await renderPanel(render(role));
    for (const { id, cards } of R7_SECTIONS) {
      await select(id);
      expect(panel.host.textContent, id).not.toMatch(INTERNAL);
      for (const named of panel.host.querySelectorAll(
        "[aria-label], [title], [placeholder]",
      ))
        for (const name of ["aria-label", "title", "placeholder"])
          expect(named.getAttribute(name) ?? "", id).not.toMatch(INTERNAL);
      // Every card that cannot be used yet still says so, in a sentence.
      for (const [card] of cards)
        expect(
          [...panel.host.querySelectorAll(`[data-sub="${card}"] .ps-note`)].at(
            -1,
          )?.textContent,
          card,
        ).toMatch(/\S.*[.:]$/);
    }
  });

  it("uses the design's shorter name for black bars in the navigation", async () => {
    panel = await renderPanel(render("owner"));
    expect(panel.find('[data-set-sub="bars"]').textContent).toBe(
      "Hide black bars",
    );
    await select("video");
    expect(panel.find('[data-sub="bars"] .ps-title').textContent).toBe(
      "Hide black bars in footage",
    );
    expect(panel.find('[data-sub="grade"] .ps-title').textContent).toBe(
      "Grade and framing per recording",
    );
  });

  it("uses real scoped transport, verifies the save, and rereads on reopen", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ preferred: true, version: 1 }))
      .mockResolvedValueOnce(Response.json({ preferred: false, version: 2 }))
      .mockResolvedValueOnce(Response.json({ preferred: false, version: 2 }))
      .mockResolvedValueOnce(Response.json({ preferred: false, version: 2 }));
    stubCaptionsFetch(fetch);
    panel = await renderPanel(render("owner"));
    await select("paid");
    expect(captions().checked).toBe(true);
    await toggle(false);
    expect(
      fetch.mock.calls.map((call) => [call[0], call[1].method ?? "GET"]),
    ).toEqual([
      [`/cloud-api/api/projects/${projectId}/settings/source-captions`, "GET"],
      [
        `/cloud-api/api/projects/${projectId}/settings/source-captions`,
        "PATCH",
      ],
      [`/cloud-api/api/projects/${projectId}/settings/source-captions`, "GET"],
    ]);
    expect(JSON.parse(fetch.mock.calls[1]![1].body)).toMatchObject({
      preferred: false,
      expectedVersion: 1,
      idempotencyKey: expect.any(String),
    });
    expect(panel.host.textContent).toContain("Saved");
    await select("members");
    await select("paid");
    expect(captions().checked).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("refreshes a stale conflict without implicit reapply and requires a new explicit command", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ preferred: true, version: 1 }))
      .mockResolvedValueOnce(
        Response.json(
          {
            error: {
              code: "stale_change",
              message: "Stale change",
              retryable: false,
            },
          },
          { status: 409 },
        ),
      )
      .mockResolvedValueOnce(Response.json({ preferred: true, version: 3 }))
      .mockResolvedValueOnce(Response.json({ preferred: false, version: 4 }))
      .mockResolvedValueOnce(Response.json({ preferred: false, version: 4 }));
    stubCaptionsFetch(fetch);
    panel = await renderPanel(render("administrator"));
    await select("paid");
    await toggle(false);
    expect(panel.host.textContent).toContain("Changed by another session");
    expect(panel.host.textContent).not.toContain("Saved ·");
    expect(fetch).toHaveBeenCalledTimes(3);
    await act(async () => panel!.click(panel!.button("Apply again")));
    expect(JSON.parse(fetch.mock.calls[3]![1].body)).toMatchObject({
      preferred: false,
      expectedVersion: 3,
    });
    expect(JSON.parse(fetch.mock.calls[3]![1].body).idempotencyKey).not.toBe(
      JSON.parse(fetch.mock.calls[1]![1].body).idempotencyKey,
    );
    expect(captions().checked).toBe(false);
  });

  it("lets an Editor read but not write, and discards a late read on project switch", async () => {
    const late = deferredResponse();
    const fetch = vi
      .fn()
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(Response.json({ preferred: false, version: 6 }));
    stubCaptionsFetch(fetch);
    panel = await renderPanel(render("owner"));
    await select("paid");
    expect(panel.host.textContent).toContain("Reading captions preference");
    await panel.rerender(render("editor", nextProject));
    await select("paid");
    expect(captions().checked).toBe(false);
    expect(captions().disabled).toBe(true);
    await act(async () =>
      late.resolve(Response.json({ preferred: true, version: 1 })),
    );
    expect(captions().checked).toBe(false);
    expect(fetch.mock.calls.map((call) => call[0])).toEqual([
      `/cloud-api/api/projects/${projectId}/settings/source-captions`,
      `/cloud-api/api/projects/${nextProject}/settings/source-captions`,
    ]);
    expect(fetch.mock.calls[0]![1].signal.aborted).toBe(true);
  });
});

describe("r7 Rights basis", () => {
  const clickButton = async (label: string) =>
    act(async () => panel!.click(panel!.button(label)));
  const pick = async (basis: string) => {
    const radio = panel!.find<HTMLInputElement>(
      `[data-rt-opt="${basis}"] input`,
    );
    radio.checked = true;
    await act(async () => panel!.click(radio));
  };

  it("moves focus when the change form opens and closes without waiting for a frame", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(confirmedRights)),
    );
    vi.stubGlobal("requestAnimationFrame", () => 1);
    panel = await renderPanel(render("owner"));
    await select("general");
    const focus = vi.spyOn(window.HTMLElement.prototype, "focus");
    try {
      await clickButton("Change basis…");
      const firstChoice = panel.find<HTMLInputElement>(
        '[data-rt-opt="licensed_or_public_domain"] input',
      );
      expect(firstChoice.disabled).toBe(false);
      expect(focus.mock.contexts.at(-1)).toBe(firstChoice);

      await clickButton("Cancel");
      expect(focus.mock.contexts.at(-1)).toBe(panel.button("Change basis…"));
    } finally {
      focus.mockRestore();
    }
  });

  it("confirms a selected basis and asks before a later change", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(unconfirmedRights))
      .mockResolvedValueOnce(
        Response.json({
          ...confirmedRights,
          exportsCovered: 0,
          previousExportsCovered: 0,
        }),
      )
      .mockResolvedValueOnce(Response.json(confirmedRights))
      .mockResolvedValueOnce(Response.json(confirmedRights))
      .mockResolvedValueOnce(
        Response.json({
          ...confirmedRights,
          basis: "permission_on_file",
          version: 2,
          exportsCovered: 0,
          previousExportsCovered: 47,
        }),
      );
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      setTimeout(callback, 0),
    );
    panel = await renderPanel(render("owner"));
    await select("general");
    expect(panel.button("Confirm for this project").disabled).toBe(true);
    await pick("fair_use");
    expect(fetch).toHaveBeenCalledTimes(1);
    await clickButton("Confirm for this project");
    expect(JSON.parse(fetch.mock.calls[1]![1].body)).toMatchObject({
      basis: "fair_use",
      expectedVersion: 0,
      expectedExportsCovered: 0,
      idempotencyKey: expect.any(String),
    });
    expect(panel.host.textContent).toContain(
      "Confirmed by Alex Rivera on 7 Dec 2026 · covers 0 exports so far",
    );

    await clickButton("Change basis…");
    expect(panel.host.textContent).toContain(
      "Confirmed by Alex Rivera on 7 Dec 2026 · covers 47 exports so far",
    );
    expect(
      panel.find<HTMLInputElement>('[data-rt-opt="fair_use"] input').disabled,
    ).toBe(true);
    await pick("permission_on_file");
    expect(panel.find("[data-rt-change-text]").textContent).toContain(
      "The 47 earlier exports keep Fair use (research and commentary).",
    );
    await clickButton("Cancel");
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls[2]![1].method).toBe("GET");
    await clickButton("Change basis…");
    expect(panel.button("Change basis").disabled).toBe(true);
    await pick("permission_on_file");
    await clickButton("Change basis");
    expect(JSON.parse(fetch.mock.calls[4]![1].body)).toMatchObject({
      basis: "permission_on_file",
      expectedVersion: 1,
      expectedExportsCovered: 47,
      idempotencyKey: expect.any(String),
    });
    expect(panel.find("[data-rt-current]").textContent).toContain(
      "Permission on file",
    );
  });

  it("lets a reader see the basis and requires explicit approval to apply a stale change again", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(confirmedRights))
      .mockResolvedValueOnce(Response.json(confirmedRights))
      .mockResolvedValueOnce(Response.json(confirmedRights))
      .mockResolvedValueOnce(
        Response.json(
          {
            error: {
              code: "conflict",
              message:
                "Another Producer changed the rights basis; reload before trying again.",
              retryable: false,
            },
          },
          { status: 409 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({
          ...confirmedRights,
          basis: "licensed_or_public_domain",
          version: 2,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          ...confirmedRights,
          basis: "licensed_or_public_domain",
          version: 2,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          ...confirmedRights,
          basis: "permission_on_file",
          version: 3,
          previousExportsCovered: 47,
        }),
      );
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      setTimeout(callback, 0),
    );
    panel = await renderPanel(render("researcher"));
    await select("general");
    expect(panel.host.textContent).toContain("Only a Producer can change it.");
    expect(panel.host.querySelector("[data-rt-change]")).toBeNull();
    await select("members");
    await panel.rerender(render("administrator"));
    await select("general");
    await clickButton("Change basis…");
    await pick("permission_on_file");
    await clickButton("Change basis");
    expect(panel.find("[data-ps-conflict=rights]").textContent).toContain(
      "Alex Rivera changed this while you had settings open",
    );
    expect(panel.find("[data-rt-current]").textContent).toContain(
      "Licensed or public domain",
    );
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(panel.button("Keep Licensed or public domain")).toBeDefined();
    await clickButton("Apply Permission on file again");
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(fetch.mock.calls[5]![1].method).toBe("GET");
    await clickButton("Change basis");
    const first = JSON.parse(fetch.mock.calls[3]![1].body);
    const reapplied = JSON.parse(fetch.mock.calls[6]![1].body);
    expect(reapplied).toMatchObject({
      basis: "permission_on_file",
      expectedVersion: 2,
    });
    expect(reapplied.idempotencyKey).not.toBe(first.idempotencyKey);
    expect(panel.find("[data-rt-current]").textContent).toContain(
      "Permission on file",
    );
  });
});
