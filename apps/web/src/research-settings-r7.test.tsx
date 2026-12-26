import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectRole } from "@research-video/contracts";
import { R7_SECTIONS, ResearchSettingsR7 } from "./research-settings-r7.tsx";
import { keywordCatalogFixture } from "./test-support/keyword-fixtures.ts";
import { renderPanel, deferredResponse } from "./test-support/render-panel.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const nextProject = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const source = (id = projectId) => ({
  projectId: id,
  projectName: "Synthetic project",
  selfUserId: "019fbb95-cd76-7920-93fa-e23ba755ee42",
  openToJoin: false,
  auth: { authorization: "Bearer synthetic" },
});
const render = (role: ProjectRole, id = projectId) => (
  <ResearchSettingsR7
    key={id}
    source={source(id)}
    role={role}
    members={<span>Verified Members</span>}
    onClose={vi.fn()}
  />
);
let panel: Awaited<ReturnType<typeof renderPanel>> | undefined;
afterEach(async () => {
  await panel?.unmount();
  panel = undefined;
  vi.unstubAllGlobals();
});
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
    const fetch = vi.fn(async (_path: string) =>
      Response.json({
        ...keywordCatalogFixture([]),
        projectId,
        currentUserId: source().selfUserId,
      }),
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
        expect(control.getAttribute("aria-description"), id).toMatch(/\S/);
      }
      expect(
        [
          ...panel.host.querySelectorAll<HTMLInputElement>(
            "[data-set-body] input, [data-set-body] button, [data-set-body] select, [data-set-body] textarea",
          ),
        ]
          .filter((el) => !el.closest('[data-sub="keywords"]'))
          .every((el) => el.disabled),
      ).toBe(true);
    }
    await select("general");
    expect(
      panel.host.querySelectorAll(
        '[data-sub="archive"], [data-sub="delete"], [data-closure-open]',
      ),
    ).toHaveLength(0);
    await select("members");
    expect(panel.host.textContent).toContain("Verified Members");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe(
      `/cloud-api/api/projects/${projectId}/keywords`,
    );
  });

  it.each([
    "owner",
    "administrator",
    "editor",
    "researcher",
    "viewer",
  ] as const)("speaks plainly to a %s in every section", async (role) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) =>
        Response.json(
          path.endsWith("/keywords")
            ? {
                ...keywordCatalogFixture([]),
                projectId,
                currentUserId: source().selfUserId,
              }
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
    vi.stubGlobal("fetch", fetch);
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
    vi.stubGlobal("fetch", fetch);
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
    vi.stubGlobal("fetch", fetch);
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
