import { act } from "react";
import { expect, test, vi } from "vitest";
import type { ProjectSummary } from "@research-video/contracts";
import { ProjectReleaseDialog } from "./project-release-dialog.tsx";
import { renderPanel } from "./test-support/render-panel.ts";
const project = {
  id: "project",
  name: "Film",
  releaseRevision: 0,
} as ProjectSummary;
test("typing does not search; refused link still permits releasing without video", async () => {
  const request = vi.fn(async () => {
    throw Object.assign(new Error("bad"), { status: 400 });
  });
  const onSave = vi.fn(async () => {
    throw new Error("Not confirmed");
  });
  const panel = await renderPanel(
    <ProjectReleaseDialog
      project={project}
      request={request}
      onSave={onSave}
      onClose={vi.fn()}
    />,
  );
  try {
    const form = document.querySelector("form")!;
    const input = form.querySelector("input")!;
    await act(async () => panel.type(input, "https://not-youtube.test/a"));
    expect(request).not.toHaveBeenCalled();
    await act(async () =>
      form.dispatchEvent(
        new window.Event("submit", { bubbles: true, cancelable: true }),
      ),
    );
    expect(request).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain(
      "That link isn’t a YouTube video.",
    );
    await act(async () =>
      panel.click(
        document.querySelector<HTMLButtonElement>(".release-theater")!,
      ),
    );
    expect(onSave).toHaveBeenCalledExactlyOnceWith(null);
    expect(document.body.textContent).toContain("VERA didn’t confirm this.");
    expect(document.querySelector(".release-success")).toBeNull();
  } finally {
    await panel.unmount();
  }
});
test("change video starts unchanged and explicit removal enables Save", async () => {
  const released = {
    ...project,
    release: {
      markId: "m",
      revision: 1,
      markedBy: "p",
      markedAt: "2026-12-25T09:00:00Z",
      video: {
        videoId: "abcdefghijk",
        title: "Original",
        publishedAt: "2026-12-01T00:00:00Z",
        metadataFetchedAt: "2026-12-25T00:00:00Z",
      },
    },
  };
  const onSave = vi.fn(async () => {});
  const panel = await renderPanel(
    <ProjectReleaseDialog
      project={released}
      request={vi.fn()}
      onSave={onSave}
      onClose={vi.fn()}
    />,
  );
  try {
    const buttons = () =>
      Array.from(document.querySelectorAll<HTMLButtonElement>("button"));
    const save = buttons().find((b) => b.textContent === "Save")!;
    expect(save.disabled).toBe(true);
    await act(async () =>
      panel.click(buttons().find((b) => b.textContent === "Remove")!),
    );
    expect(save.disabled).toBe(false);
    expect(document.body.textContent).toContain("December 25, 2026");
    await act(async () => panel.click(save));
    expect(onSave).toHaveBeenCalledExactlyOnceWith(null);
  } finally {
    await panel.unmount();
  }
});

test("an answer to an older search never replaces a newer choice", async () => {
  let answer!: (value: unknown) => void;
  const request = vi.fn(
    () => new Promise<unknown>((resolve) => (answer = resolve)),
  );
  const panel = await renderPanel(
    <ProjectReleaseDialog
      project={project}
      request={request}
      onSave={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  try {
    const form = document.querySelector("form")!;
    const input = form.querySelector("input")!;
    await act(async () => panel.type(input, "https://youtu.be/abcdefghijk"));
    const submit = () =>
      act(async () =>
        form.dispatchEvent(
          new window.Event("submit", { bubbles: true, cancelable: true }),
        ),
      );
    await submit();
    await submit();
    expect(request).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Searching YouTube…");
    await act(async () => panel.type(input, "something else"));
    await act(async () =>
      answer({
        video: {
          videoId: "abcdefghijk",
          title: "Late",
          publishedAt: "2026-12-01T00:00:00Z",
          metadataFetchedAt: "2026-12-25T00:00:00Z",
        },
      }),
    );
    expect(document.body.textContent).not.toContain("Late");
  } finally {
    await panel.unmount();
  }
});
