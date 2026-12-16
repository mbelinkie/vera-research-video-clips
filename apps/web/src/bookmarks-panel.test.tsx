import { act, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BookmarksPanel } from "./bookmarks-panel.tsx";
import { apiFetch } from "./api-client.ts";
import { deferredResponse, renderPanel } from "./test-support/render-panel.ts";

vi.mock("./api-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api-client.ts")>()),
  apiFetch: vi.fn(),
}));

const request = vi.mocked(apiFetch);
const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const videoId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const outboxId = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const base = `/api/projects/${projectId}`;
const now = "2026-12-01T12:00:00.000Z";
const page = {
  projectId,
  items: [],
  outbox: [],
  freshness: "fresh",
  cachedAt: now,
};
const command = {
  outboxId,
  commandType: "bookmark.create.v1",
  state: "conflict",
  code: "version_conflict",
  videoId,
  sourceTimeMs: 1235,
  title: "Scene",
  note: "Keep this",
  createdAt: now,
};
const person = {
  userId: outboxId,
  handle: "researcher",
  displayName: "Researcher",
};
const bookmark = {
  id: outboxId,
  projectId,
  videoId,
  sourceTimeMs: 1235,
  state: "active",
  version: 1,
  createdBy: person,
  updatedBy: person,
  createdAt: now,
  updatedAt: now,
  title: "Cached scene",
  note: "Offline note",
};
const conflict = { state: "conflict", outboxId, command };
let panel: Awaited<ReturnType<typeof renderPanel>> | undefined;

async function mount(currentMs = 1234.6) {
  panel = await renderPanel(
    <BookmarksPanel
      authorization="test-auth"
      projectId={projectId}
      videoId={videoId}
      currentMs={currentMs}
      onSeek={vi.fn()}
      onOpen={vi.fn()}
    />,
  );
  return panel;
}

function fakeRequests(
  create: () => Promise<Response>,
  list: (path: string) => Response | Promise<Response> = () =>
    Response.json(page),
) {
  request.mockImplementation(async (target, path, init, authorization) => {
    expect(target).toBe("local");
    expect(authorization).toBe("test-auth");
    if (path === `${base}/bookmark-outbox/replay` && init?.method === "POST")
      return Response.json({ applied: 0, queued: 0, conflicts: 0 });
    if (path.startsWith(`${base}/bookmarks?`) && !init?.method)
      return list(path);
    if (path === `${base}/bookmarks` && init?.method === "POST")
      return create();
    throw new Error(`Unexpected bookmark request: ${path}`);
  });
}
const creates = () =>
  request.mock.calls
    .filter(
      ([, path, init]) =>
        path === `${base}/bookmarks` && init?.method === "POST",
    )
    .map(([, , init]) => JSON.parse(String(init?.body)));

afterEach(async () => {
  await panel?.unmount();
  panel = undefined;
  request.mockReset();
});

describe("BookmarksPanel", () => {
  it("creates only once for two clicks before the pending receipt settles", async () => {
    const pending = deferredResponse();
    fakeRequests(() => pending.promise);
    const ui = await mount();
    const save = ui.button("Bookmark current time");
    await act(async () => {
      ui.click(save);
      ui.click(save);
    });
    expect(creates()).toEqual([
      {
        videoId,
        sourceTimeMs: 1235,
        idempotencyKey: expect.stringMatching(
          /^bookmark-create:[0-9a-f-]{36}$/,
        ),
      },
    ]);
    expect(save.disabled).toBe(true);
    await act(async () => pending.resolve(Response.json(conflict)));
    expect(save.disabled).toBe(false);
    expect(creates()).toHaveLength(1);
  });

  it("replays before listing and sends exact scope, archived and search filters", async () => {
    fakeRequests(() => Promise.resolve(Response.json(conflict)));
    const ui = await mount();
    const calls = () =>
      request.mock.calls.map(([, path, init]) => [path, init?.method ?? "GET"]);
    const replay = [`${base}/bookmark-outbox/replay`, "POST"];
    expect(calls()).toEqual([
      replay,
      [
        `${base}/bookmarks?scope=video&state=active&limit=50&videoId=${videoId}`,
        "GET",
      ],
    ]);
    const [whole, archived] = Array.from(
      ui.host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    );
    expect(whole).toBeDefined();
    expect(archived).toBeDefined();
    await act(async () => {
      whole!.checked = true;
      ui.click(whole!);
    });
    expect(calls().slice(-2)).toEqual([
      replay,
      [`${base}/bookmarks?scope=project&state=active&limit=50`, "GET"],
    ]);
    await act(async () => {
      archived!.checked = true;
      ui.click(archived!);
    });
    expect(calls().slice(-2)).toEqual([
      replay,
      [`${base}/bookmarks?scope=project&state=all&limit=50`, "GET"],
    ]);
    await act(async () =>
      ui.type(
        ui.find<HTMLInputElement>('[aria-label="Search bookmarks"]'),
        "  news & notes  ",
      ),
    );
    expect(calls().slice(-2)).toEqual([
      replay,
      [
        `${base}/bookmarks?scope=project&state=all&limit=50&search=news+%26+notes`,
        "GET",
      ],
    ]);
    expect(calls()).toHaveLength(8);
  });

  it("keeps the latest search when an earlier reply arrives last", async () => {
    const earlier = deferredResponse();
    const later = deferredResponse();
    fakeRequests(
      () => Promise.resolve(Response.json(conflict)),
      (path) => {
        const search = new URL(path, "http://localhost").searchParams.get(
          "search",
        );
        return search === "earlier"
          ? earlier.promise
          : search === "later"
            ? later.promise
            : Response.json(page);
      },
    );
    const ui = await mount();
    const search = ui.find<HTMLInputElement>('[aria-label="Search bookmarks"]');
    await act(async () => ui.type(search, "earlier"));
    await act(async () => ui.type(search, "later"));
    expect(
      request.mock.calls
        .filter(([, path]) => path.includes("&search="))
        .map(([, path]) =>
          new URL(path, "http://localhost").searchParams.get("search"),
        ),
    ).toEqual(["earlier", "later"]);
    await act(async () =>
      later.resolve(
        Response.json({
          ...page,
          items: [{ ...bookmark, title: "Latest result" }],
        }),
      ),
    );
    expect(ui.button("0:01 · Latest result")).toBeDefined();
    await act(async () =>
      earlier.resolve(
        Response.json({
          ...page,
          items: [{ ...bookmark, title: "Earlier result" }],
          freshness: "stale",
          outbox: [command],
        }),
      ),
    );
    expect(ui.host.textContent).toContain("Latest result");
    expect(ui.host.textContent).not.toContain("Earlier result");
    expect(ui.host.textContent).not.toContain("Offline cache");
    expect(
      ui.host.querySelector('[aria-label="Bookmark sync status"]'),
    ).toBeNull();
  });

  it.each([true, false])(
    "ignores superseded list outcomes (latest failure: %s)",
    async (latestFails) => {
      const earlier = deferredResponse();
      const later = deferredResponse();
      const error = (message: string) =>
        Response.json(
          {
            error: { code: "unavailable", message, retryable: true },
          },
          { status: 503 },
        );
      fakeRequests(
        () => Promise.resolve(Response.json(conflict)),
        (path) =>
          path.includes("search=earlier")
            ? earlier.promise
            : path.includes("search=later")
              ? later.promise
              : Response.json(page),
      );
      const ui = await mount();
      const search = ui.find<HTMLInputElement>(
        '[aria-label="Search bookmarks"]',
      );
      await act(async () => ui.type(search, "earlier"));
      await act(async () => ui.type(search, "later"));
      expect(
        request.mock.calls.filter(([, path]) => path.includes("&search=")),
      ).toHaveLength(2);
      await act(async () =>
        later.resolve(
          latestFails
            ? error("Latest error.")
            : Response.json({
                ...page,
                items: [{ ...bookmark, title: "Latest result" }],
              }),
        ),
      );
      if (latestFails) {
        expect(ui.find('[role="status"]').textContent).toBe("Latest error.");
      } else {
        expect(ui.button("0:01 · Latest result")).toBeDefined();
      }
      await act(async () =>
        earlier.resolve(
          latestFails
            ? Response.json({
                ...page,
                items: [{ ...bookmark, title: "Earlier result" }],
                freshness: "stale",
                outbox: [command],
              })
            : error("Earlier error."),
        ),
      );
      if (latestFails) {
        expect(ui.find('[role="status"]').textContent).toBe("Latest error.");
        expect(ui.host.textContent).not.toContain("Earlier result");
        expect(ui.host.textContent).not.toContain("Offline cache");
        expect(
          ui.host.querySelector('[aria-label="Bookmark sync status"]'),
        ).toBeNull();
      } else {
        expect(ui.button("0:01 · Latest result")).toBeDefined();
        expect(ui.host.textContent).not.toContain("Earlier error.");
      }
    },
  );

  it("reloads the latest committed search after a pending create settles", async () => {
    const pending = deferredResponse();
    fakeRequests(
      () => pending.promise,
      (path) =>
        Response.json({
          ...page,
          items: [
            {
              ...bookmark,
              title: path.includes("search=latest")
                ? "Latest result"
                : "Unfiltered result",
            },
          ],
        }),
    );
    const ui = await mount();
    await act(async () => ui.click(ui.button("Bookmark current time")));
    expect(creates()).toHaveLength(1);
    await act(async () =>
      ui.type(
        ui.find<HTMLInputElement>('[aria-label="Search bookmarks"]'),
        "latest",
      ),
    );
    expect(ui.button("0:01 · Latest result")).toBeDefined();
    await act(async () => pending.resolve(Response.json(conflict)));
    const listPaths = request.mock.calls
      .filter(([, path]) => path.includes("/bookmarks?"))
      .map(([, path]) => path);
    expect(listPaths).toHaveLength(3);
    expect(listPaths[2]).toBe(listPaths[1]);
    expect(ui.button("0:01 · Latest result")).toBeDefined();
    expect(ui.host.textContent).not.toContain("Unfiltered result");
  });

  it("discards old video rows and pending receipts on a context change", async () => {
    const otherVideoId = "019fbb95-cd76-7920-93fa-e23ba755ee43";
    const pending = deferredResponse();
    const oldList = deferredResponse();
    const newList = deferredResponse();
    fakeRequests(
      () => pending.promise,
      (path) =>
        path.includes(otherVideoId)
          ? newList.promise
          : path.includes("search=pending")
            ? oldList.promise
            : Response.json({ ...page, items: [bookmark] }),
    );
    function SwitchVideo() {
      const [currentVideo, setCurrentVideo] = useState(videoId);
      return (
        <>
          <button onClick={() => setCurrentVideo(otherVideoId)}>
            Switch video
          </button>
          <BookmarksPanel
            authorization="test-auth"
            projectId={projectId}
            videoId={currentVideo}
            currentMs={1235}
            onSeek={vi.fn()}
            onOpen={vi.fn()}
          />
        </>
      );
    }
    panel = await renderPanel(<SwitchVideo />);
    const ui = panel;
    expect(ui.button("0:01 · Cached scene")).toBeDefined();
    await act(async () => ui.click(ui.button("Bookmark current time")));
    await act(async () =>
      ui.type(
        ui.find<HTMLInputElement>('[aria-label="Search bookmarks"]'),
        "pending",
      ),
    );
    expect(creates()).toHaveLength(1);
    await act(async () => ui.click(ui.button("Switch video")));
    expect(ui.host.textContent).not.toContain("Cached scene");
    const count = request.mock.calls.length;
    expect(request.mock.calls.at(-1)?.[1]).toContain(otherVideoId);
    await act(async () => {
      oldList.resolve(
        Response.json({
          ...page,
          items: [bookmark],
          freshness: "stale",
          outbox: [command],
        }),
      );
      pending.resolve(Response.json(conflict));
    });
    expect(request.mock.calls).toHaveLength(count);
    expect(ui.host.textContent).not.toContain("Cached scene");
    expect(ui.host.textContent).not.toContain("Offline cache");
    expect(ui.host.querySelector('[role="status"]')).toBeNull();
    expect(ui.button("Bookmark current time").disabled).toBe(false);
    await act(async () =>
      newList.resolve(
        Response.json({
          ...page,
          items: [{ ...bookmark, videoId: otherVideoId, title: "Other video" }],
        }),
      ),
    );
    expect(ui.button("0:01 · Other video")).toBeDefined();
  });

  it("displays the stale cache warning and cached bookmark", async () => {
    fakeRequests(
      () => Promise.resolve(Response.json(conflict)),
      () => Response.json({ ...page, freshness: "stale", items: [bookmark] }),
    );
    const ui = await mount();
    expect(ui.find('[role="status"]').textContent).toBe(
      "Showing the last authorized offline bookmark cache.",
    );
    expect(ui.button("0:01 · Cached scene")).toBeDefined();
    expect(ui.host.textContent).toContain("Offline note");
    expect(ui.host.textContent).toContain("Offline cache");
  });

  it.each([
    [
      {
        error: {
          code: "unavailable",
          message: "Bookmark service offline.",
          retryable: true,
        },
      },
      "Bookmark service offline.",
    ],
    [{ unexpected: true }, "Bookmark request failed."],
  ])("shows a failed list response: %s", async (body, message) => {
    fakeRequests(
      () => Promise.resolve(Response.json(conflict)),
      () => Response.json(body, { status: 503 }),
    );
    const ui = await mount();
    expect(ui.find('[role="status"]').textContent).toBe(message);
  });

  it("clamps negative times, retains conflict text and reuses the same intent on retry", async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce(Response.json(conflict))
      .mockResolvedValueOnce(
        Response.json(
          {
            error: {
              code: "unavailable",
              message: "Retry later.",
              retryable: true,
            },
          },
          { status: 503 },
        ),
      )
      .mockResolvedValueOnce(Response.json(conflict));
    fakeRequests(create);
    const ui = await mount(-10.7);
    const title = ui.find<HTMLInputElement>('[aria-label="Bookmark title"]');
    const note = ui.find<HTMLTextAreaElement>('[aria-label="Bookmark note"]');
    await act(async () => ui.type(title, " Scene "));
    await act(async () => ui.type(note, " Keep this "));
    const save = ui.button("Bookmark current time");
    await act(async () => ui.click(save));
    expect(creates()).toEqual([
      {
        videoId,
        sourceTimeMs: 0,
        title: "Scene",
        note: "Keep this",
        idempotencyKey: expect.stringMatching(
          /^bookmark-create:[0-9a-f-]{36}$/,
        ),
      },
    ]);
    expect(title.value).toBe(" Scene ");
    expect(note.value).toBe(" Keep this ");
    await act(async () => ui.click(save));
    expect(creates()[1]).toEqual(creates()[0]);
    expect(ui.find('[role="status"]').textContent).toBe("Retry later.");
    expect(title.value).toBe(" Scene ");
    expect(note.value).toBe(" Keep this ");
    await act(async () => ui.type(note, "Changed note"));
    await act(async () => ui.click(save));
    expect(creates()[2]).toEqual({
      ...creates()[0],
      note: "Changed note",
      idempotencyKey: expect.stringMatching(/^bookmark-create:[0-9a-f-]{36}$/),
    });
    expect(creates()[2].idempotencyKey).not.toBe(creates()[0].idempotencyKey);
  });
});
