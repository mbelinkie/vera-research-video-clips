import { act } from "react";
import {
  ProjectDraftContext,
  ProjectDraftRegistry,
} from "./project-expiry-drafts.tsx";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDiscussionCounts, SourceDiscussion } from "./source-discussion.tsx";
import type { ResearchRequest } from "./research-library-data.ts";
import { deferredResponse, renderPanel } from "./test-support/render-panel.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const sourceId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const otherId = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const commentId = "019fbb95-cd76-7920-93fa-e23ba755ee43";
const project = `/api/projects/${projectId}`;
const base = `${project}/sources/${sourceId}/discussion`;
const countsPath = `${project}/source-discussion-counts`;
const counts = { [sourceId]: { total: 1, unread: 0 } };
const comment = {
  id: commentId,
  authorName: "jordan.okafor",
  body: "Existing source comment",
  createdAt: "2026-12-01T12:00:00.000Z",
  unread: false,
};
const page = { comments: [comment], canReply: true, more: false };
let panel: Awaited<ReturnType<typeof renderPanel>> | undefined;

afterEach(async () => {
  await panel?.unmount();
  panel = undefined;
});

describe("getDiscussionCounts", () => {
  it("requests exactly the supplied source IDs with the caller's signal", async () => {
    const result = { ...counts, [otherId]: { total: 4, unread: 2 } };
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValue(Response.json(result));
    const signal = new AbortController().signal;
    await expect(
      getDiscussionCounts(request, projectId, [sourceId, otherId], signal),
    ).resolves.toEqual(result);
    expect(request).toHaveBeenCalledExactlyOnceWith(
      `${countsPath}?ids=${sourceId}%2C${otherId}`,
      { signal },
      undefined,
    );
  });

  it.each([
    { [sourceId]: { total: -1, unread: 0 } },
    { "not-a-source-id": { total: 1, unread: 0 } },
    { [sourceId]: { total: 1 } },
  ])("rejects malformed count maps", async (body) => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValue(Response.json(body));
    await expect(
      getDiscussionCounts(
        request,
        projectId,
        [sourceId],
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledOnce();
  });
});

function fixture({
  canReply = true,
  post = (body: { id: string; body: string }) => Response.json({ id: body.id }),
}: {
  canReply?: boolean;
  post?: (body: { id: string; body: string }) => Response | Promise<Response>;
} = {}) {
  const request = vi
    .fn<ResearchRequest>()
    .mockImplementation(async (path, init) => {
      if (path === `${countsPath}?ids=${sourceId}` && !init?.method)
        return Response.json(counts);
      if (path === `${base}?offset=0` && !init?.method)
        return Response.json({ ...page, canReply });
      if (path === base && init?.method === "POST")
        return post(JSON.parse(String(init.body)));
      throw new Error(`Unexpected discussion request: ${path}`);
    });
  const onChanged = vi.fn();
  const posts = () =>
    request.mock.calls.filter(
      ([path, init]) => path === base && init?.method === "POST",
    );
  async function mount(canWrite = true, registry?: ProjectDraftRegistry) {
    panel = await renderPanel(
      <ProjectDraftContext.Provider value={registry}>
        <SourceDiscussion
          request={request}
          projectId={projectId}
          sourceId={sourceId}
          refresh={0}
          canWrite={canWrite}
          onChanged={onChanged}
        />
      </ProjectDraftContext.Provider>,
    );
    return panel;
  }
  return { request, onChanged, posts, mount };
}

async function openThread(ui: Awaited<ReturnType<typeof renderPanel>>) {
  await act(async () => ui.click(ui.find('button[aria-haspopup="dialog"]')));
}

async function submit(ui: Awaited<ReturnType<typeof renderPanel>>) {
  // Linkedom does not implement the default action of a submit button.
  await act(async () => {
    ui.find("form").dispatchEvent(
      new window.Event("submit", { bubbles: true, cancelable: true }),
    );
  });
}

describe("SourceDiscussion", () => {
  it("renders the email-free comment author's name as text", async () => {
    const { mount } = fixture();
    const ui = await mount();
    await openThread(ui);
    expect(ui.find("strong").textContent).toBe("jordan.okafor");
  });

  it("rehydrates a comment and its original intent only in an admitted writable owner", async () => {
    const { mount, posts } = fixture();
    const registry = new ProjectDraftRegistry();
    const before = await mount(true, registry);
    await openThread(before);
    await act(async () =>
      before.type(before.find<HTMLTextAreaElement>("textarea"), "Unsent reply"),
    );
    const snapshot = registry.snapshot();
    const intent = snapshot.get(`discussion:${sourceId}:intent`)?.value;
    expect(intent).toEqual(expect.any(String));
    await before.unmount();
    panel = undefined;
    const after = await mount(true, new ProjectDraftRegistry(snapshot));
    expect(after.find<HTMLTextAreaElement>("textarea").value).toBe(
      "Unsent reply",
    );
    expect(posts()).toHaveLength(0);
    await submit(after);
    expect(JSON.parse(String(posts()[0]?.[1]?.body))).toEqual({
      id: intent,
      body: "Unsent reply",
    });
    await after.unmount();
    panel = undefined;
    const viewer = await mount(false, new ProjectDraftRegistry(snapshot));
    expect(viewer.host.querySelector("textarea")).toBeNull();
    expect(viewer.host.textContent).not.toContain("Unsent reply");
    expect(posts()).toHaveLength(1);
  });

  it("loads counts initially and loads the exact source thread only when opened", async () => {
    const { request, mount } = fixture();
    const ui = await mount();
    expect(ui.host.querySelector("dialog")).toBeNull();
    expect(request.mock.calls).toEqual([
      [
        `${countsPath}?ids=${sourceId}`,
        { signal: expect.any(AbortSignal) },
        undefined,
      ],
    ]);
    await openThread(ui);
    expect(request.mock.calls).toEqual([
      [
        `${countsPath}?ids=${sourceId}`,
        { signal: expect.any(AbortSignal) },
        undefined,
      ],
      [`${base}?offset=0`, { signal: expect.any(AbortSignal) }, undefined],
    ]);
    expect(ui.find("dialog").textContent).toContain(comment.body);
    expect(ui.find("dialog").textContent).toContain(comment.authorName);
  });

  it.each([
    [false, true],
    [true, false],
  ])(
    "cannot post when canWrite=%s or server canReply=%s denies it",
    async (canWrite, canReply) => {
      const { mount, posts, onChanged } = fixture({ canReply });
      const ui = await mount(canWrite);
      await openThread(ui);
      expect(ui.find("dialog").textContent).toContain(comment.body);
      expect(ui.host.querySelector("form")).toBeNull();
      expect(ui.host.querySelector("textarea")).toBeNull();
      expect(ui.host.textContent).not.toContain("Post reply");
      expect(posts()).toHaveLength(0);
      expect(onChanged).not.toHaveBeenCalled();
    },
  );

  it("posts the draft with a UUID, clears it on the matching receipt and notifies the caller", async () => {
    const { mount, posts, request, onChanged } = fixture();
    const ui = await mount();
    await openThread(ui);
    const draft = ui.find<HTMLTextAreaElement>("textarea");
    expect(ui.button("Post reply").disabled).toBe(true);
    await act(async () => ui.type(draft, "A useful reply"));
    expect(ui.button("Post reply").disabled).toBe(false);
    await submit(ui);
    expect(posts()).toHaveLength(1);
    const init = posts()[0]?.[1];
    expect(init).toMatchObject({
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: expect.any(AbortSignal),
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      body: "A useful reply",
    });
    expect(onChanged).toHaveBeenCalledOnce();
    expect(draft.value).toBe("");
    expect(ui.button("Post reply").disabled).toBe(true);
    expect(
      request.mock.calls.filter(([path]) => path === `${base}?offset=0`),
    ).toHaveLength(2);
  });

  it("shows a failed post without losing text and retries with the same UUID", async () => {
    const post = vi
      .fn<(body: { id: string; body: string }) => Response>()
      .mockImplementationOnce(() =>
        Response.json(
          {
            error: {
              code: "unavailable",
              message: "Comment service offline.",
              retryable: true,
            },
          },
          { status: 503 },
        ),
      )
      .mockImplementationOnce((body) => Response.json({ id: body.id }));
    const { mount, posts, onChanged } = fixture({ post });
    const ui = await mount();
    await openThread(ui);
    const draft = ui.find<HTMLTextAreaElement>("textarea");
    await act(async () => ui.type(draft, "Keep my typed reply"));
    await submit(ui);
    expect(ui.find('[role="alert"]').textContent).toBe(
      "Comment service offline.",
    );
    expect(draft.value).toBe("Keep my typed reply");
    expect(ui.button("Post reply").disabled).toBe(false);
    expect(onChanged).not.toHaveBeenCalled();
    await submit(ui);
    expect(posts()).toHaveLength(2);
    expect(post.mock.calls[1]).toEqual(post.mock.calls[0]);
    expect(onChanged).toHaveBeenCalledOnce();
    expect(draft.value).toBe("");
    expect(ui.host.querySelector('[role="alert"]')).toBeNull();
  });
  it("rejects a mismatched receipt and preserves the draft and reply ID", async () => {
    const post = vi
      .fn<(body: { id: string; body: string }) => Response>()
      .mockReturnValueOnce(Response.json({ id: otherId }))
      .mockImplementationOnce((body) => Response.json({ id: body.id }));
    const { mount, onChanged, request } = fixture({ post });
    const ui = await mount();
    await openThread(ui);
    const draft = ui.find<HTMLTextAreaElement>("textarea");
    await act(async () => ui.type(draft, "Keep until acknowledged"));
    await submit(ui);
    expect(ui.host.querySelector('[role="alert"]')?.textContent).toBe(
      "Comment response did not match the submitted reply.",
    );
    expect(draft.value).toBe("Keep until acknowledged");
    expect(onChanged).not.toHaveBeenCalled();
    expect(
      request.mock.calls.filter(([path]) => path === `${base}?offset=0`),
    ).toHaveLength(1);
    await submit(ui);
    expect(post.mock.calls[1]).toEqual(post.mock.calls[0]);
    expect(onChanged).toHaveBeenCalledOnce();
    expect(draft.value).toBe("");
  });

  it("admits only one reply while the first receipt is pending", async () => {
    const pending = deferredResponse();
    const { mount, posts, onChanged } = fixture({
      post: () => pending.promise,
    });
    const ui = await mount();
    await openThread(ui);
    const draft = ui.find<HTMLTextAreaElement>("textarea");
    await act(async () => ui.type(draft, "Only one reply"));
    await act(async () => {
      const form = ui.find("form");
      for (let index = 0; index < 2; index++)
        form.dispatchEvent(
          new window.Event("submit", { bubbles: true, cancelable: true }),
        );
    });
    expect(posts()).toHaveLength(1);
    expect(ui.button("Post reply").disabled).toBe(true);
    const { id } = JSON.parse(String(posts()[0]?.[1]?.body));
    await act(async () => pending.resolve(Response.json({ id })));
    expect(posts()).toHaveLength(1);
    expect(onChanged).toHaveBeenCalledOnce();
    expect(draft.value).toBe("");
  });
});
