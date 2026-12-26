import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectKeywordsCard } from "./project-keywords-card.tsx";
import { deferredResponse, renderPanel } from "./test-support/render-panel.ts";
import {
  keywordCatalogFixture,
  keywordFixture,
  keywordProject,
  keywordUser,
  keywordId,
} from "./test-support/keyword-fixtures.ts";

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
    vi.stubGlobal("fetch", fetch);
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
    expect(panel.host.textContent).toContain("Added Ocean.");
    expect(changed).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetch.mock.calls[1]![1].body)).toMatchObject({
      label: "Ocean",
      idempotencyKey: expect.any(String),
    });
    await act(async () => panel!.click(panel!.button("Disable")));
    expect(panel.host.textContent).toContain("Not marked while disabled");
    await act(async () => panel!.click(panel!.button("Enable")));
    expect(panel.host.textContent).toContain("No matches");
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
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(keywordCatalogFixture())),
    );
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

  it("ignores a late read from a switched project and shows no unverified keywords", async () => {
    const old = deferredResponse();
    const next = deferredResponse();
    const fetch = vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(next.promise);
    vi.stubGlobal("fetch", fetch);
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
    vi.stubGlobal("fetch", fetch);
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
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(panel.host.textContent).toContain("No matches");
    await panel.unmount();
    panel = undefined;
    await vi.advanceTimersByTimeAsync(9000);
    expect(fetch).toHaveBeenCalledTimes(5);
  });
});
