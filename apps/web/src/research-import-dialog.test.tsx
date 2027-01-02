import { act } from "react";
import { expect, test, vi } from "vitest";
import {
  ResearchImportDialog,
  initialImportFilters,
} from "./research-import-dialog.tsx";
import { readPendingImport } from "./research-import-data.ts";
import {
  ProjectDraftContext,
  ProjectDraftRegistry,
} from "./project-expiry-drafts.tsx";
import { renderPanel, deferredResponse } from "./test-support/render-panel.ts";
import {
  actorId,
  targetProjectId,
  id,
  makePage,
  makeRow,
  makeReceipt,
} from "./research-import-test-fixtures.ts";
import type { DialogImportRequest } from "@research-video/contracts";

const base = {
  actorId,
  targetProjectId,
  projectName: "Target film",
  filters: initialImportFilters,
  onFilters: vi.fn(),
  onClose: vi.fn(),
};
test("viewer can preview but cannot tick or import; no other projects has its own state", async () => {
  const request = vi.fn(async () =>
    Response.json(
      makePage([makeRow(10, { canImport: false })], { targetRole: "viewer" }),
    ),
  );
  const panel = await renderPanel(
    <ResearchImportDialog {...base} request={request} onImported={vi.fn()} />,
  );
  try {
    expect(document.querySelector("[data-tick]")).toBeNull();
    expect(document.body.textContent).toContain("You’re a Viewer here");
    expect(document.body.textContent).toContain(
      "A Producer can change your role in Project settings.",
    );
    await act(async () =>
      panel.click(document.querySelector<HTMLElement>("[data-res-open]")!),
    );
    expect(document.body.textContent).toContain("Exact quotation 10");
    expect(document.body.textContent).toContain("Back to results");
    expect(document.querySelector("[data-pv-close]")?.textContent).toBe(
      "Close ✕",
    );
    expect(document.querySelector(".ri-kind-tag")?.textContent).toBe("Quote");
    expect(document.querySelector(".ri-source-box")).not.toBeNull();
    const empty = vi.fn(async () =>
      Response.json(makePage([], { projects: [] })),
    );
    await panel.rerender(
      <ResearchImportDialog {...base} request={empty} onImported={vi.fn()} />,
    );
    expect(document.body.textContent).toContain(
      "You aren’t a member of any other project",
    );
    expect(document.querySelector(".ri-footer")).toBeNull();
  } finally {
    await panel.unmount();
  }
});
test("unknown outcome check and retry reuse exact frozen body; only verified receipt triggers success", async () => {
  const posts: string[] = [];
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts.push(String(init.body));
      if (posts.length === 1) throw new Error("connection lost");
      return Response.json(
        makeReceipt(JSON.parse(posts[0]!) as DialogImportRequest),
      );
    }
    if (path.includes("/imports/")) return Response.json({ status: "unknown" });
    return Response.json(makePage());
  });
  const onImported = vi.fn();
  const panel = await renderPanel(
    <ResearchImportDialog
      {...base}
      request={request}
      onImported={onImported}
    />,
  );
  try {
    await act(async () =>
      panel.click(document.querySelector<HTMLElement>("[data-res-open]")!),
    );
    await act(async () => panel.click(panel.button("Tick for import")));
    await act(async () => panel.click(panel.button("Import 1 item")));
    expect(document.body.textContent).toContain("The import may have finished");
    expect(onImported).not.toHaveBeenCalled();
    await act(async () => panel.click(panel.button("Check again")));
    expect(document.body.textContent).toContain(
      "No completed import was found yet",
    );
    await act(async () => panel.click(panel.button("Try again")));
    expect(posts).toHaveLength(2);
    expect(posts[0]).toBe(posts[1]);
    expect(onImported).toHaveBeenCalledTimes(1);
  } finally {
    await panel.unmount();
  }
});
test("late read from previous actor cannot populate new dialog", async () => {
  const old = deferredResponse();
  const oldRequest = vi.fn(() => old.promise);
  const request = vi.fn(async () =>
    Response.json(makePage([], { projects: [] })),
  );
  const panel = await renderPanel(
    <ResearchImportDialog
      {...base}
      request={oldRequest}
      onImported={vi.fn()}
    />,
  );
  try {
    await panel.rerender(
      <ResearchImportDialog
        {...base}
        actorId={id(87)}
        request={request}
        onImported={vi.fn()}
      />,
    );
    await act(async () => old.resolve(Response.json(makePage())));
    expect(document.body.textContent).not.toContain("Exact quotation");
    expect(document.body.textContent).toContain(
      "You aren’t a member of any other project",
    );
    expect(document.querySelector(".ri-footer")).toBeNull();
  } finally {
    await panel.unmount();
  }
});

test("already-here result stays in the dialog with truthful counts", async () => {
  const request = vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method === "POST")
      return Response.json(
        makeReceipt(JSON.parse(String(init.body)), "already"),
      );
    return Response.json(makePage());
  });
  const onImported = vi.fn();
  const panel = await renderPanel(
    <ResearchImportDialog
      {...base}
      request={request}
      onImported={onImported}
    />,
  );
  try {
    await act(async () =>
      panel.click(document.querySelector<HTMLElement>("[data-res-open]")!),
    );
    await act(async () => panel.click(panel.button("Tick for import")));
    await act(async () => panel.click(panel.button("Import 1 item")));
    expect(document.body.textContent).toContain(
      "All 1 items are already in this Library. Someone imported them while you were choosing, so nothing new was added.",
    );
    expect(onImported).not.toHaveBeenCalled();
    expect(document.querySelector("dialog[open]")).not.toBeNull();
  } finally {
    await panel.unmount();
  }
});

test("a post-confirmation authorization failure cannot be reported as rollback", async () => {
  let posted = false;
  const request = vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posted = true;
      return Response.json(makeReceipt(JSON.parse(String(init.body))));
    }
    if (posted)
      return Response.json(
        {
          error: { code: "not_found", message: "Not found", retryable: false },
        },
        { status: 404 },
      );
    return Response.json(makePage());
  });
  const onImported = vi.fn();
  const panel = await renderPanel(
    <ResearchImportDialog
      {...base}
      request={request}
      onImported={onImported}
    />,
  );
  try {
    await act(async () =>
      panel.click(document.querySelector<HTMLElement>("[data-res-open]")!),
    );
    await act(async () => panel.click(panel.button("Tick for import")));
    await act(async () => panel.click(panel.button("Import 1 item")));
    expect(document.body.textContent).toContain("The import may have finished");
    expect(document.body.textContent).not.toContain("Nothing was imported");
    expect(document.querySelector("[data-res-open]")).toBeNull();
    expect(panel.button("Check again")).not.toBeNull();
    expect(onImported).not.toHaveBeenCalled();
  } finally {
    await panel.unmount();
  }
});

test("revoking one origin removes its ticks and results without removing another origin's tick", async () => {
  const a = makeRow(10);
  const other = { id: id(55), name: "Second film", role: "editor" as const };
  const b = makeRow(11, { project: other });
  let revoked = false;
  const request = vi.fn(async () =>
    Response.json(
      revoked
        ? makePage([b], { projects: [other] })
        : makePage([a, b], { projects: [a.project, other] }),
    ),
  );
  const onImported = vi.fn();
  const panel = await renderPanel(
    <ResearchImportDialog
      {...base}
      request={request}
      onImported={onImported}
    />,
  );
  try {
    for (const button of [
      ...document.querySelectorAll<HTMLElement>("[data-res-open]"),
    ]) {
      await act(async () => panel.click(button));
      await act(async () => panel.click(panel.button("Tick for import")));
    }
    expect(panel.button("Import 2 items")).not.toBeNull();
    revoked = true;
    await panel.rerender(
      <ResearchImportDialog
        {...base}
        request={request}
        onImported={onImported}
        refreshRevision={1}
      />,
    );
    expect(document.body.textContent).toContain(
      "You no longer have access to Other film",
    );
    expect(document.body.textContent).not.toContain("Exact quotation 10");
    expect(panel.button("Import 1 item")).not.toBeNull();
    expect(document.querySelectorAll("[data-res-open]")).toHaveLength(1);
  } finally {
    await panel.unmount();
  }
});

test("a pending write freezes inputs and duplicate clicks, and Check again can confirm receipt", async () => {
  const pending = deferredResponse();
  let body: DialogImportRequest | undefined;
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      body = JSON.parse(String(init.body)) as DialogImportRequest;
      return pending.promise;
    }
    if (path.includes("/imports/"))
      return Response.json({
        status: "committed",
        receipt: makeReceipt(body!),
      });
    return Response.json(makePage());
  });
  const onImported = vi.fn();
  const panel = await renderPanel(
    <ResearchImportDialog
      {...base}
      request={request}
      onImported={onImported}
    />,
  );
  try {
    await act(async () =>
      panel.click(document.querySelector<HTMLElement>("[data-res-open]")!),
    );
    await act(async () => panel.click(panel.button("Tick for import")));
    const go = panel.button("Import 1 item");
    await act(async () => {
      panel.click(go);
      panel.click(go);
    });
    expect(
      request.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(1);
    expect(document.querySelector("dialog")?.getAttribute("aria-busy")).toBe(
      "true",
    );
    expect(document.querySelector("[data-imp-busyline]")?.textContent).toBe(
      "This takes a few seconds and can’t be stopped partway.",
    );
    expect(
      document.querySelector("[data-imp-q]")?.hasAttribute("disabled"),
    ).toBe(true);
    await act(async () => pending.resolve(Response.json({ unexpected: true })));
    expect(document.body.textContent).toContain("The import may have finished");
    await act(async () => panel.click(panel.button("Check again")));
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(
      request.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(1);
  } finally {
    await panel.unmount();
  }
});

test.each([
  { status: 400, code: "invalid_request", message: "Refused" },
  {
    status: 429,
    code: "project_write_limit",
    message: "Project quota reached. Try again shortly.",
  },
])(
  "a definitive $status refusal keeps ticks and allows a fresh operation",
  async ({ status, code, message }) => {
    const posts: string[] = [];
    const request = vi.fn(async (_path: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts.push(String(init.body));
        if (posts.length === 1)
          return Response.json(
            {
              error: {
                code,
                message,
                retryable: false,
              },
            },
            { status },
          );
        return Response.json(makeReceipt(JSON.parse(posts[1]!)));
      }
      return Response.json(makePage());
    });
    const onImported = vi.fn();
    const panel = await renderPanel(
      <ResearchImportDialog
        {...base}
        request={request}
        onImported={onImported}
      />,
    );
    try {
      await act(async () =>
        panel.click(document.querySelector<HTMLElement>("[data-res-open]")!),
      );
      await act(async () => panel.click(panel.button("Tick for import")));
      await act(async () => panel.click(panel.button("Import 1 item")));
      expect(document.body.textContent).toContain("Nothing was imported");
      expect(document.body.textContent).toContain(message);
      expect(document.body.textContent).not.toContain(
        "The import may have finished",
      );
      expect(onImported).not.toHaveBeenCalled();
      await act(async () => panel.click(panel.button("Try again")));
      expect(JSON.parse(posts[0]!).items).toEqual(JSON.parse(posts[1]!).items);
      expect(JSON.parse(posts[0]!).operationId).not.toBe(
        JSON.parse(posts[1]!).operationId,
      );
      expect(onImported).toHaveBeenCalledTimes(1);
    } finally {
      await panel.unmount();
    }
  },
);

test("refresh keeps the authorized preview, and paging deduplicates overlapping results", async () => {
  const request = vi.fn(async (path: string) => {
    const offset = new URL(path, "https://fixture.test").searchParams.get(
      "offset",
    );
    return Response.json(
      offset === "100"
        ? makePage([makeRow(10), makeRow(11)])
        : makePage([makeRow(10)], { hasMore: true }),
    );
  });
  const onImported = vi.fn();
  const panel = await renderPanel(
    <ResearchImportDialog
      {...base}
      request={request}
      onImported={onImported}
    />,
  );
  try {
    expect(document.querySelectorAll("[data-res-open]")).toHaveLength(2);
    await act(async () =>
      panel.click(document.querySelector<HTMLElement>("[data-res-open]")!),
    );
    expect(document.querySelector("[data-pv-title]")).not.toBeNull();
    await panel.rerender(
      <ResearchImportDialog
        {...base}
        request={request}
        onImported={onImported}
        refreshRevision={1}
      />,
    );
    expect(document.querySelector("[data-pv-title]")).not.toBeNull();
    expect(document.querySelectorAll("[data-res-open]")).toHaveLength(2);
    expect(
      request.mock.calls.map(([p]) =>
        new URL(p, "https://fixture.test").searchParams.get("offset"),
      ),
    ).toEqual(["0", "100", "0", "100"]);
  } finally {
    await panel.unmount();
  }
});

test("debounces changed search text without leaving the previous results actionable", async () => {
  const request = vi.fn(async (_path: string) => Response.json(makePage()));
  const onImported = vi.fn();
  const panel = await renderPanel(
    <ResearchImportDialog
      {...base}
      request={request}
      onImported={onImported}
    />,
  );
  try {
    expect(request).toHaveBeenCalledTimes(1);
    const renderSearch = (q: string) =>
      panel.rerender(
        <ResearchImportDialog
          {...base}
          request={request}
          onImported={onImported}
          filters={{ ...initialImportFilters, q }}
        />,
      );
    await renderSearch("a");
    expect(document.querySelector("[data-res-open]")).toBeNull();
    await renderSearch("ab");
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 260));
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(
      new URL(
        request.mock.calls[1]![0],
        "https://fixture.test",
      ).searchParams.get("q"),
    ).toBe("ab");
  } finally {
    await panel.unmount();
  }
});

test("a quiet refresh preserves an authorized selection until the response arrives", async () => {
  const refresh = deferredResponse();
  let refreshing = false;
  const request = vi.fn(async (_path: string) =>
    refreshing ? refresh.promise : Response.json(makePage()),
  );
  const onImported = vi.fn();
  const panel = await renderPanel(
    <ResearchImportDialog
      {...base}
      request={request}
      onImported={onImported}
    />,
  );
  try {
    await act(async () =>
      panel.click(document.querySelector<HTMLElement>("[data-res-open]")!),
    );
    await act(async () => panel.click(panel.button("Tick for import")));
    refreshing = true;
    await panel.rerender(
      <ResearchImportDialog
        {...base}
        request={request}
        onImported={onImported}
        refreshRevision={1}
      />,
    );
    expect(document.querySelector("[data-imp-shown]")?.textContent).toContain(
      "1 result in 1 project",
    );
    expect(panel.button("Import 1 item").hasAttribute("disabled")).toBe(false);
    await act(async () => refresh.resolve(Response.json(makePage())));
    expect(panel.button("Import 1 item").hasAttribute("disabled")).toBe(false);
  } finally {
    await panel.unmount();
  }
});

test("r3 nothing-found state names the search and project and offers the reset", async () => {
  const request = vi.fn(async () => Response.json(makePage([])));
  const onFilters = vi.fn();
  const panel = await renderPanel(
    <ResearchImportDialog
      {...base}
      request={request}
      onImported={vi.fn()}
      filters={{
        ...initialImportFilters,
        q: "missing",
        originProjectId: id(3),
      }}
      onFilters={onFilters}
    />,
  );
  try {
    const empty = panel.find("[data-imp-none]");
    expect(empty.textContent).toContain(
      "No items match “missing” in Other film",
    );
    expect(empty.textContent).toContain(
      "Search looks at quote and transcript text, quoted people, source titles, topics and IDs in every project you’re a member of.",
    );
    expect(empty.querySelector("button")?.textContent).toBe("Show all results");
    await act(async () => panel.click(empty.querySelector("button")!));
    expect(onFilters).toHaveBeenCalledWith(initialImportFilters);
  } finally {
    await panel.unmount();
  }
});

test("RS#292 an import cut off by a lost connection is held by identity only and reopens for the same person", async () => {
  const before = new ProjectDraftRegistry();
  const sent: string[] = [];
  let held: ReturnType<ProjectDraftRegistry["snapshot"]> | undefined;
  const dropping = vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      sent.push(String(init.body));
      // The app takes its copy while the request is failing.
      held = before.snapshot();
      throw new Error("connection lost");
    }
    return Response.json(makePage());
  });
  const first = await renderPanel(
    <ProjectDraftContext.Provider value={before}>
      <ResearchImportDialog {...base} request={dropping} onImported={vi.fn()} />
    </ProjectDraftContext.Provider>,
  );
  await act(async () =>
    first.click(document.querySelector<HTMLElement>("[data-res-open]")!),
  );
  await act(async () => first.click(first.button("Tick for import")));
  expect(before.snapshot().size).toBe(0);
  await act(async () => first.click(first.button("Import 1 item")));
  await first.unmount();
  // Closed for good, the dialog leaves nothing behind.
  expect(before.snapshot().size).toBe(0);
  expect(JSON.stringify([...held!])).not.toContain("Exact quotation");

  const after = new ProjectDraftRegistry(held);
  expect(readPendingImport(after, id(87), targetProjectId)).toBeUndefined();
  expect(readPendingImport(after, actorId, id(88))).toBeUndefined();
  const pending = readPendingImport(after, actorId, targetProjectId)!;
  const onImported = vi.fn();
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      sent.push(String(init.body));
      return Response.json(
        makeReceipt(JSON.parse(sent[0]!) as DialogImportRequest),
      );
    }
    if (path.includes("/imports/")) return Response.json({ status: "unknown" });
    return Response.json(makePage());
  });
  const second = await renderPanel(
    <ProjectDraftContext.Provider value={after}>
      <ResearchImportDialog
        {...base}
        filters={pending.filters}
        pending={pending.body}
        request={request}
        onImported={onImported}
      />
    </ProjectDraftContext.Provider>,
  );
  try {
    expect(document.body.textContent).toContain("The import may have finished");
    expect(sent).toHaveLength(1);
    // Another dropped connection would still find it.
    expect(readPendingImport(after, actorId, targetProjectId)).toBeUndefined();
    expect(
      readPendingImport(
        new ProjectDraftRegistry(after.snapshot()),
        actorId,
        targetProjectId,
      )?.body,
    ).toEqual(pending.body);
    await act(async () => second.click(second.button("Check again")));
    await act(async () => second.click(second.button("Try again")));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(after.snapshot().size).toBe(0);
  } finally {
    await second.unmount();
  }
});
