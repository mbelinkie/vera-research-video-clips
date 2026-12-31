import { act, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import type { LibrarySource } from "@research-video/contracts";
import {
  ProjectDraftContext,
  ProjectDraftRegistry,
} from "./project-expiry-drafts.tsx";
import { CitationEditor } from "./citation-editor.tsx";
import { PdfCaptureForm } from "./pdf-box-tools.tsx";
import { useSourceReason } from "./source-reason.ts";
import { renderPanel } from "./test-support/render-panel.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const sourceId = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const source = {
  id: sourceId,
  projectId,
  version: 1,
  kind: "pdf",
  bibliography: { publisher: { state: "confirmed", value: "Original" } },
} as LibrarySource;
function editor() {
  const drafts = new ProjectDraftRegistry();
  const mount = (node: ReactNode) =>
    renderPanel(
      <ProjectDraftContext.Provider value={drafts}>
        {node}
      </ProjectDraftContext.Provider>,
    );
  return { drafts, mount };
}

it("requires review when a returning Why draft predates the shared note", async () => {
  const { drafts, mount } = editor();
  let version = 1;
  const request = vi.fn(async () =>
    Response.json({
      projectId,
      sourceId,
      reasonVersion: version,
      reason: {
        text: "Shared " + version,
        updatedBy: sourceId,
        updatedByName: "Editor",
        updatedAt: "2026-11-19T12:00:00.000Z",
      },
    }),
  );
  let head!: ReturnType<typeof useSourceReason>;
  function Why() {
    head = useSourceReason(request, projectId, sourceId, true);
    return null;
  }
  const first = await mount(<Why />);
  await act(async () => {
    head.controller.edit();
    head.controller.change("Mine");
  });
  drafts.retainForNavigation();
  await first.unmount();
  version++;
  const second = await mount(<Why />);
  try {
    expect(head.state.draft).toBe("Mine");
    await act(async () => head.controller.save());
    expect(request).toHaveBeenCalledTimes(2);
    expect(head.state.needsReload).toBe(true);
    await act(async () => head.controller.load());
    expect(head.state.needsReload).toBe(false);
    expect(head.state.confirmed?.reason?.text).toBe("Shared 2");
  } finally {
    await second.unmount();
  }
});

it("retries a PDF quote with the submitted key after navigating and a citation revision", async () => {
  const { drafts, mount } = editor();
  const bodies: string[] = [];
  const form = (version: number) => (
    <PdfCaptureForm
      mode="typed"
      source={{ ...source, version }}
      digest={"a".repeat(64)}
      page={1}
      box={undefined}
      preview={undefined}
      request={async (_, init) => {
        bodies.push(String(init?.body));
        throw new Error("lost response");
      }}
      onBusy={vi.fn()}
      onCancel={vi.fn()}
      onSaved={vi.fn()}
    />
  );
  for (const text of ["Mine", "Mine", "Edited"]) {
    const ui = await mount(form(bodies.length ? 2 : 1));
    try {
      vi.stubGlobal(
        "FormData",
        class {
          get(name: string) {
            return ui.host.querySelector<HTMLTextAreaElement>(
              '[name="' + name + '"]',
            )?.value;
          }
        },
      );
      const input = ui.find<HTMLTextAreaElement>("textarea");
      if (bodies.length === 1) expect(input.value).toBe(text);
      else await act(async () => ui.type(input, text));
      await act(async () => {
        ui.find("form").dispatchEvent(
          new window.Event("submit", { bubbles: true }),
        );
      });
      drafts.retainForNavigation();
    } finally {
      await ui.unmount();
    }
  }
  expect(bodies).toHaveLength(3);
  expect(bodies[1]).toBe(bodies[0]);
  expect(JSON.parse(bodies[2]!).idempotencyKey).not.toBe(
    JSON.parse(bodies[1]!).idempotencyKey,
  );
});

it("clears undone citation fields and reviews a changed publisher on return", async () => {
  const { drafts, mount } = editor();
  const open = (item: LibrarySource) =>
    mount(
      <CitationEditor
        source={item}
        request={vi.fn()}
        canWrite
        onSourceChange={vi.fn()}
      />,
    );
  const first = await open(source);
  try {
    const input = first.find<HTMLInputElement>("div:nth-child(4) input");
    await act(async () => first.type(input, "Mine"));
    expect(drafts.hasUnsaved()).toBe(true);
    await act(async () => first.type(input, "Original"));
    expect(drafts.hasUnsaved()).toBe(false);
    await act(async () => first.type(input, "Mine"));
    drafts.retainForNavigation();
  } finally {
    await first.unmount();
  }
  const second = await open({
    ...source,
    version: 2,
    bibliography: { publisher: { state: "confirmed", value: "Theirs" } },
  });
  try {
    expect(second.find<HTMLInputElement>("div:nth-child(4) input").value).toBe(
      "Mine",
    );
    expect(second.button("Save citation").disabled).toBe(true);
    expect(second.host.textContent).toContain("Saved Publisher: Theirs");
    await act(async () =>
      second.click(second.button("Keep my draft and edit reviewed version")),
    );
    expect(second.button("Save citation").disabled).toBe(false);
  } finally {
    await second.unmount();
  }
});
