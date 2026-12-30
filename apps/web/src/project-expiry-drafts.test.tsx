import { act, StrictMode } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  ProjectDraftContext,
  ProjectDraftRegistry,
  projectDraftLabels,
  useExpiryField,
} from "./project-expiry-drafts.tsx";
import { AddSourceDialog } from "./add-source-dialog.tsx";
import { ProjectExpiryNotice } from "./project-expiry-notice.tsx";
import type { LibraryClip } from "./library-clip-metadata.ts";
import { LibraryClipMetadataEditor } from "./library-clip-metadata-editor.tsx";
import { renderPanel } from "./test-support/render-panel.ts";

describe("project expiry draft registry", () => {
  it("copies plain drafts, excludes live capabilities, and leaves cleanup scoped to its owner", () => {
    const registry = new ProjectDraftRegistry();
    const value = { text: "unsent", topics: ["one"] };
    const cleanup = registry.bind("source:1", value, "Quote");
    value.topics.push("changed");
    registry.bind("file", new File(["private"], "local.pdf"));
    registry.bind("request", () => undefined);
    registry.bind("url", new URL("https://example.test/"));
    const snapshot = registry.snapshot();
    expect([...snapshot.keys()]).toEqual(["source:1"]);
    const fresh = new ProjectDraftRegistry(snapshot);
    expect(fresh.peek("source:1")?.value).toEqual({
      text: "unsent",
      topics: ["one"],
    });
    const retrieved = fresh.peek<typeof value>("source:1")!;
    retrieved.value.text = "changed";
    expect(fresh.peek("source:1")?.value).toEqual({
      text: "unsent",
      topics: ["one"],
    });
    expect(projectDraftLabels(snapshot)).toEqual(["Quote"]);
    registry.bind("source:1", "new owner");
    cleanup();
    expect(registry.snapshot().get("source:1")?.value).toBe("new owner");
    expect(fresh.peek("source:2")).toBeUndefined();
    fresh.consume("source:1");
    expect(fresh.peek("source:1")).toBeUndefined();
    fresh.discardPending();
    expect(fresh.snapshot().size).toBe(0);
  });

  it("keeps named edits with their anchors only when navigating inside the same registry", () => {
    const project = new ProjectDraftRegistry();
    const otherProject = new ProjectDraftRegistry();
    const otherPerson = new ProjectDraftRegistry();
    const close = project.bind("editor:1", { page: 3 });
    expect(project.hasUnsaved()).toBe(false);
    const release = project.bind("note:1", "private", "Quote note");
    expect(project.hasUnsaved()).toBe(true);
    const stillMounted = project.bind("batch", "links", "Batch");
    project.retainForNavigation();
    close();
    release();
    project.finishNavigation();
    stillMounted();
    expect(project.peek("batch")).toBeUndefined();
    expect(project.hasUnsaved()).toBe(true);
    expect(project.peek("editor:1")?.value).toEqual({ page: 3 });
    expect(project.peek("note:1")?.value).toBe("private");
    expect(project.peek("note:2")).toBeUndefined();
    expect(otherProject.peek("note:1")).toBeUndefined();
    expect(otherPerson.peek("note:1")).toBeUndefined();
    project.consume("note:1");
    expect(project.hasUnsaved()).toBe(false);
  });

  it("restores an actual intake owner's typed address without making a request", async () => {
    const request = vi.fn(async () => new Response(null, { status: 500 }));
    const registry = new ProjectDraftRegistry();
    function Dialog() {
      vi.stubGlobal("HTMLElement", window.HTMLElement);
      vi.stubGlobal("HTMLTextAreaElement", window.HTMLTextAreaElement);
      return (
        <AddSourceDialog
          request={request}
          projectId="fixture-project"
          canWrite
          pilot
          canChooseFile={false}
          onAdded={vi.fn()}
          onChooseTypedSource={vi.fn()}
          onBatchCreated={vi.fn()}
          onClose={vi.fn()}
          onSaved={vi.fn()}
        />
      );
    }
    const mount = (drafts: ProjectDraftRegistry) =>
      renderPanel(
        <ProjectDraftContext.Provider value={drafts}>
          <Dialog />
        </ProjectDraftContext.Provider>,
      );
    const pdfUrl = '[data-f="addpdf-link"]';
    const old = await mount(registry);
    let snapshot;
    try {
      await act(async () => old.click(old.find('[data-f="addkind-pdf"]')));
      await act(async () => old.click(old.find('[data-f="addpdf-url"]')));
      await act(async () =>
        old.type(
          old.find<HTMLInputElement>(pdfUrl),
          "https://example.test/unsent.pdf",
        ),
      );
      snapshot = registry.snapshot();
      expect(projectDraftLabels(snapshot)).toEqual(["PDF address"]);
    } finally {
      await old.unmount();
    }
    const fresh = new ProjectDraftRegistry(snapshot);
    const ui = await mount(fresh);
    try {
      expect(ui.find<HTMLInputElement>(pdfUrl).value).toBe(
        "https://example.test/unsent.pdf",
      );
      expect(fresh.peek("add:pdf-url")).toBeUndefined();
      expect(request).not.toHaveBeenCalled();
    } finally {
      await ui.unmount();
    }
    const differentAccount = await mount(new ProjectDraftRegistry());
    try {
      await act(async () =>
        differentAccount.click(differentAccount.find('[data-f="addkind-pdf"]')),
      );
      await act(async () =>
        differentAccount.click(differentAccount.find('[data-f="addpdf-url"]')),
      );
      expect(differentAccount.find<HTMLInputElement>(pdfUrl).value).toBe("");
      expect(request).not.toHaveBeenCalled();
    } finally {
      await differentAccount.unmount();
    }
  });

  it("does not bind a surviving editor's old field under a changed record key", async () => {
    const registry = new ProjectDraftRegistry();
    function Field({ id }: { id: string }) {
      const [value, setValue] = useExpiryField(id, "");
      return (
        <button onClick={() => setValue("draft")}>{value || "Edit"}</button>
      );
    }
    const root = (id: string) => (
      <ProjectDraftContext.Provider value={registry}>
        <Field id={id} />
      </ProjectDraftContext.Provider>
    );
    const ui = await renderPanel(root("item:1:version:1"));
    try {
      await act(async () => ui.click(ui.button("Edit")));
      expect(registry.snapshot().get("item:1:version:1")?.value).toBe("draft");
      await ui.rerender(root("item:2:version:1"));
      expect(registry.snapshot().size).toBe(0);
    } finally {
      await ui.unmount();
    }
  });
});

it("gives a restored clip note to its editor when React runs effects twice", async () => {
  const item = {
    id: "clip",
    projectId: "project",
    sourceId: "source",
    version: 3,
    notes: "Saved note",
    topics: ["Saved"],
  } as unknown as LibraryClip;
  const key = "clip-metadata:clip:source:3";
  const saved = { notes: "Unsaved note", topics: "Unsaved", refused: false };
  const registry = new ProjectDraftRegistry(new Map([[key, { value: saved }]]));
  const ui = await renderPanel(
    <StrictMode>
      <ProjectDraftContext.Provider value={registry}>
        <LibraryClipMetadataEditor
          canWrite
          item={item}
          onSaved={vi.fn()}
          request={vi.fn(() => new Promise<never>(() => {}))}
          topicSuggestions={[]}
        />
      </ProjectDraftContext.Provider>
    </StrictMode>,
  );
  try {
    // The note itself is checked in a real browser (RS-772); this DOM has no textarea value.
    ui.find("textarea");
    expect(ui.find<HTMLInputElement>("input").value).toBe("Unsaved");
    expect(registry.peek(key)).toBeUndefined();
    expect(registry.snapshot().get(key)?.value).toEqual(saved);
    vi.stubGlobal("requestAnimationFrame", vi.fn());
    // Cancelling really drops it.
    await act(async () => ui.click(ui.button("Cancel")));
    expect(registry.snapshot().size).toBe(0);
  } finally {
    await ui.unmount();
  }
});

it("keeps an older clip edit available for review after another person saves", async () => {
  const registry = new ProjectDraftRegistry();
  const release = registry.bind(
    "clip-metadata:clip:source:3",
    { notes: "Mine", topics: "Draft", refused: false },
    "Clip notes and Topics",
  );
  registry.retainForNavigation();
  release();
  const item = {
    id: "clip",
    projectId: "project",
    sourceId: "source",
    version: 4,
    notes: "Theirs",
    topics: [],
  } as unknown as LibraryClip;
  const ui = await renderPanel(
    <StrictMode>
      <ProjectDraftContext.Provider value={registry}>
        <LibraryClipMetadataEditor
          canWrite
          item={item}
          onSaved={vi.fn()}
          request={vi.fn(() => new Promise<never>(() => {}))}
          topicSuggestions={[]}
        />
      </ProjectDraftContext.Provider>
    </StrictMode>,
  );
  try {
    expect(ui.find<HTMLInputElement>("input").value).toBe("Draft");
    ui.button("Reload latest clip");
    expect(
      registry.snapshot().get("clip-metadata:clip:source:4")?.value,
    ).toEqual({ notes: "Mine", topics: "Draft", refused: true });
    expect(registry.snapshot().size).toBe(1);
  } finally {
    await ui.unmount();
  }
});

describe("retained expiry notice", () => {
  it("renders inert text, an actual alertdialog, and removes the previous backdrop after sign-in starts", async () => {
    const signIn = vi.fn();
    const props = {
      presentation: [
        {
          x: 0,
          y: 0,
          w: 400,
          h: 60,
          text: "<img src=private> Previous project",
        },
      ],
      displayName: "Fixture researcher",
      drafts: ["PDF address", "Source comment"],
      onSignIn: signIn,
    };
    const ui = await renderPanel(
      <ProjectExpiryNotice {...props} started={false} />,
    );
    try {
      const notice = ui.find('[data-notice="expired"]');
      expect(notice.getAttribute("role")).toBe("alertdialog");
      expect(notice.getAttribute("aria-modal")).toBe("true");
      expect(notice.textContent).toContain("Fixture researcher");
      expect(notice.textContent).toContain("PDF address");
      expect(notice.textContent).toContain(
        "VERA brings them back only after it confirms that account can still edit this project.",
      );
      const frozen = ui.find("[data-expired-project-presentation]");
      expect(frozen.hasAttribute("inert")).toBe(true);
      expect(frozen.getAttribute("aria-hidden")).toBe("true");
      expect(
        frozen.querySelector("img,button,a,input,iframe,video,audio"),
      ).toBeNull();
      expect(frozen.textContent).toContain("<img src=private>");
      await act(async () => ui.click(ui.button("Sign in again")));
      expect(signIn).toHaveBeenCalledOnce();
      await ui.rerender(<ProjectExpiryNotice {...props} started={true} />);
      expect(
        ui.host.querySelector("[data-expired-project-presentation]"),
      ).toBeNull();
      expect(ui.host.textContent).not.toContain("Previous project");
      expect(ui.host.textContent).toContain("allow pop-ups");
    } finally {
      await ui.unmount();
    }
  });

  it("offers a Discord reauthentication action without replacing the retained draft", async () => {
    const email = vi.fn();
    const discord = vi.fn();
    const ui = await renderPanel(
      <ProjectExpiryNotice
        presentation={undefined}
        displayName="Fixture"
        drafts={["PDF address"]}
        started={false}
        onSignIn={email}
        onDiscordSignIn={discord}
      />,
    );
    try {
      await act(async () => ui.click(ui.button("Continue with Discord")));
      expect(discord).toHaveBeenCalledOnce();
      expect(email).not.toHaveBeenCalled();
      expect(ui.host.textContent).toContain("PDF address");
      await act(async () => ui.click(ui.button("Use email and password")));
      expect(email).toHaveBeenCalledOnce();
    } finally {
      await ui.unmount();
    }
  });

  it("does not invent draft rows for navigation-only expiry", async () => {
    const ui = await renderPanel(
      <ProjectExpiryNotice
        presentation={undefined}
        displayName="Fixture"
        drafts={[]}
        started={false}
        onSignIn={vi.fn()}
      />,
    );
    try {
      expect(ui.host.textContent).toContain(
        "VERA signed you out after a long time away.Sign in again to continue.",
      );
      expect(ui.host.querySelector("li")).toBeNull();
    } finally {
      await ui.unmount();
    }
  });
});
