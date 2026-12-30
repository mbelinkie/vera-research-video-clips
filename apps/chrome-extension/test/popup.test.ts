import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

const projectId = "11111111-1111-4111-8111-111111111111";
const sourceId = "22222222-2222-4222-8222-222222222222";

it.each([
  {
    kind: "page",
    actions: [],
    message: "",
    lookup: { sourceId, quoteCount: 2 },
  },
  {
    kind: "pdf",
    actions: [],
    message: "",
    lookup: { sourceId, quoteCount: 0 },
  },
  {
    kind: "quote",
    actions: ["quote"],
    message: "",
    lookup: { sourceId, quoteCount: 1 },
  },
  {
    kind: "youtube",
    actions: ["youtube-moment", "youtube"],
    message: "",
    lookup: { sourceId },
  },
  { kind: "pdf", actions: ["pdf"], message: "" },
  {
    kind: "page",
    actions: [],
    message: "You don't have a project to save to yet",
    projects: [],
    canStartProjects: true,
  },
  {
    kind: "page",
    actions: [],
    message:
      "You don't have a project to save to yet. Ask the person who runs VERA to add you to one.",
    projects: [],
    canStartProjects: false,
  },
  {
    kind: "page",
    actions: [],
    message: "Choose a project.",
    projects: [
      { id: "one", name: "One" },
      { id: "two", name: "Two" },
    ],
  },
  { kind: "page", actions: ["page"], message: "" },
  { kind: "quote", actions: ["quote"], message: "" },
  { kind: "youtube", actions: ["youtube-moment", "youtube"], message: "" },
  {
    kind: "youtube",
    actions: ["youtube-moment", "youtube"],
    message: "Moment unavailable while an ad is playing.",
    adPlaying: true,
  },
  {
    kind: "page",
    actions: ["page"],
    message: "",
    failure: "The image could not be copied from this page",
  },
  {
    kind: "restricted",
    actions: [],
    message: "Chrome won't let VERA read this page.",
  },
  { kind: "local-pdf", actions: [], message: "Add this file in Research." },
  {
    kind: "page",
    actions: ["page"],
    message: "",
    topicNames: ["History", "Politics", "Art", "Music", "Science", "Film"],
  },
  {
    kind: "page",
    actions: ["page"],
    message: "",
    topicNames: ["History", "Politics", "Art", "Music"],
  },
  {
    kind: "page",
    actions: [],
    message: "",
    topicNames: ["History", "Politics", "Art", "Music", "Science"],
    save: {
      id: "shortcut-save",
      kind: "page",
      state: "saved",
      annotate: true,
      notes: "",
      topics: [],
      projectId,
      sourceId,
      message: "Saved to Editorial.",
    },
  },
  {
    // Saved by shortcut while these same words were highlighted.
    kind: "quote",
    actions: ["quote"],
    message: "",
    save: {
      id: "highlighted-save",
      kind: "page",
      state: "saved",
      annotate: true,
      highlighted: "Selected words",
      notes: "",
      topics: [],
      projectId,
      sourceId,
      message: "Saved to Editorial.",
    },
  },
  {
    kind: "quote",
    actions: ["quote"],
    message: "",
    save: {
      id: "highlighted-page-with-note",
      kind: "page",
      state: "saved",
      annotate: true,
      highlighted: "Selected words",
      notes: "Existing page note",
      topics: [],
      projectId,
      sourceId,
      message: "Saved to Editorial.",
    },
  },
  {
    // Other words: a new quote, not the page saved before.
    kind: "quote",
    actions: ["quote"],
    message: "",
    save: {
      id: "earlier-save",
      kind: "page",
      state: "saved",
      annotate: true,
      highlighted: "Different words",
      notes: "Page note",
      topics: [],
      projectId,
      sourceId,
      message: "Saved to Editorial.",
    },
  },
  {
    kind: "quote",
    actions: ["quote"],
    message: "",
    save: {
      id: "queued-save",
      kind: "quote",
      state: "queued",
      notes: "Old queued note",
      topics: ["History"],
      projectId,
      message: "Waiting to send.",
    },
  },
  {
    kind: "page",
    actions: [],
    message: "",
    save: {
      id: "failed-save",
      kind: "quote",
      state: "failed",
      notes: "Preserved note",
      topics: ["History"],
      projectId,
      message: "Select words.",
    },
  },
])(
  "offers only actions for $kind and actual shortcuts",
  async ({
    kind,
    actions,
    message,
    projects,
    lookup,
    adPlaying,
    failure,
    canStartProjects,
    topicNames,
    save,
  }) => {
    const html = await readFile(
      new URL("../popup.html", import.meta.url),
      "utf8",
    );
    const script = await readFile(
      new URL("../popup.js", import.meta.url),
      "utf8",
    );
    const buttons = [
      ...html.matchAll(/<button[^>]*data-kind="([^"]+)"[^>]*>/g),
    ].map(([tag, kind]) => ({
      dataset: { kind },
      hidden: tag.includes("hidden"),
      disabled: tag.includes("disabled"),
      addEventListener: vi.fn(),
    }));
    type FakeNode = {
      textContent: string;
      hidden: boolean;
      value: string;
      href?: string;
      children: FakeNode[];
      replaceChildren: (...children: FakeNode[]) => void;
      append: (...children: FakeNode[]) => void;
      setAttribute: (name: string, value: string) => void;
      dataset: Record<string, string>;
      add: () => void;
      focus: () => void;
      onclick?: () => unknown;
      oninput?: () => unknown;
      onchange?: () => unknown;
    };
    const createNode = (): FakeNode => ({
      textContent: "",
      hidden: true,
      value: "",
      children: [],
      replaceChildren(...children) {
        this.children = children;
      },
      append(...children) {
        this.children.push(...children);
      },
      setAttribute() {},
      dataset: {},
      add() {},
      focus() {},
    });
    const nodes = new Map<string, FakeNode>();
    const node = (id: string) => {
      if (!nodes.has(id)) nodes.set(id, createNode());
      return nodes.get(id)!;
    };
    const sendMessage = vi.fn(async (request: { type: string }) => {
      if (request.type === "vera.capture.recoverable")
        return { ok: true, saves: save ? [save] : [] };
      if (
        ["vera.capture.annotation", "vera.capture.dismiss"].includes(
          request.type,
        )
      )
        return { ok: true };
      return {
        ok: true,
        kind,
        title: "Fixture article",
        selection: "Selected words",
        url: "https://example.test/article",
        canonical: "https://example.test/canonical-story",
        adPlaying,
        save,
        ...(failure && {
          status: { ok: false, message: failure },
          retryable: true,
        }),
      };
    });
    let resolveLookup!: (value: unknown) => void;
    const lookupPromise = new Promise((resolve) => {
      resolveLookup = resolve;
    });
    const gateway = vi.fn(async (_origin: string, path: string) =>
      path === "projects"
        ? (projects ?? [{ id: projectId, name: "Editorial" }])
        : path.endsWith("/capture-topics")
          ? (topicNames ?? [])
          : path === "connection-info"
            ? { canStartProjects }
            : lookup
              ? lookupPromise
              : { sourceId: null, quoteCount: 0 },
    );
    const postMessage = vi.fn();
    const reply = { addListener: vi.fn(), removeListener: vi.fn() };
    const close = vi.fn();
    runInNewContext(script.replace(/^import [\s\S]*?;\s*/u, ""), {
      connection: async () => ({
        origin: "https://vera.example",
        key: "fixture",
      }),
      gateway,
      captureConnection: async (paired: unknown) => paired,
      captureProjects: () => gateway("https://vera.example", "projects"),
      rememberedProject: async () => "",
      rememberProject: async () => {},
      Option: class {},
      window: { close },
      setInterval: vi.fn(),
      URL,
      URLSearchParams,
      document: {
        querySelector: node,
        querySelectorAll: () => buttons,
        createElement: createNode,
      },
      chrome: {
        runtime: {
          sendMessage,
          connect: () => ({
            postMessage,
            onMessage: reply,
            onDisconnect: { addListener: vi.fn(), removeListener: vi.fn() },
          }),
        },
        windows: { getCurrent: async () => ({ id: 7 }) },
        commands: {
          getAll: async () => [
            { name: "log-quote", shortcut: "Ctrl+Shift+L" },
            { name: "save-page", shortcut: "" },
          ],
        },
      },
    });
    await vi.waitFor(() =>
      expect(node("#shortcuts").textContent).toBe(
        "Log quote: Ctrl+Shift+L · Save page: Not set",
      ),
    );
    if (lookup) {
      // Looked up at the address a save stores, not the page's canonical link.
      expect(gateway).toHaveBeenCalledWith(
        "https://vera.example",
        `projects/${projectId}/${kind === "youtube" ? "youtube-source" : "capture-source"}`,
        expect.objectContaining({ url: "https://example.test/article" }),
        "fixture",
      );
      // Never offer a second page/PDF save while the existing-source lookup is pending.
      if (["page", "pdf"].includes(kind))
        expect(buttons.every((button) => button.hidden)).toBe(true);
      resolveLookup(lookup);
      await vi.waitFor(() => expect(node("#saved-source").hidden).toBe(false));
      expect(node("#open-source").hidden).toBe(kind === "quote");
      expect(node("#open-source").href).toBe(
        `https://vera.example/?projectId=${projectId}&sourceId=${sourceId}`,
      );
      if ("quoteCount" in lookup)
        expect(node("#saved-source").textContent).toContain(
          `${lookup.quoteCount} quote${lookup.quoteCount === 1 ? "" : "s"}`,
        );
    }
    await vi.waitFor(() =>
      expect(
        buttons
          .filter((button) => !button.hidden)
          .map((button) => button.dataset.kind),
      ).toEqual(actions),
    );
    for (const button of buttons)
      expect(button.disabled).toBe(
        button.hidden ||
          (adPlaying === true && button.dataset.kind === "youtube-moment"),
      );
    // The last failed save is explained here, with Try again.
    const failedSave = save?.state === "failed";
    expect(node("#last-failure").hidden).toBe(!failure && !failedSave);
    expect(node("#failure-message").textContent).toBe(
      failedSave ? save.message : (failure ?? ""),
    );
    // A failed page or quote gives its reason once, in its own box.
    if (failedSave) {
      expect(node("#web-save-message").textContent).toBe(save.message);
      expect(node("#failure-message").hidden).toBe(true);
    } else if (failure) expect(node("#failure-message").hidden).toBe(false);
    if (failure || failedSave)
      expect(node("#retry-capture").hidden).toBe(false);
    await vi.waitFor(() => expect(node("#status").textContent).toBe(message));
    expect(node("#source-title").textContent).toBe("Fixture article");
    expect(node("#new-project").hidden).toBe(canStartProjects !== true);
    expect(node("#selected-words").hidden).toBe(kind !== "quote");
    expect(sendMessage).toHaveBeenCalledWith({
      type: "vera.capture.toolbar-state",
      windowId: 7,
    });
    expect(sendMessage).toHaveBeenCalledWith({ type: "vera.capture.status" });
    if (topicNames) {
      await vi.waitFor(() =>
        expect(
          node("#toolbar-topics").children.map((child) => child.textContent),
        ).toEqual([
          ...topicNames.slice(0, 4),
          ...(topicNames.length > 4 ? ["More topics…"] : []),
          "+ New topic",
        ]),
      );
      if (topicNames.length > 4) {
        node("#toolbar-topics").children.find(
          (child) => child.textContent === "More topics…",
        )!.onclick!();
        expect(node("#toolbar-topic-panel").hidden).toBe(false);
        expect(
          node("#toolbar-topic-results").children.map(
            (child) => child.textContent,
          ),
        ).toEqual(topicNames.slice(4));
        node("#toolbar-topic-search").value = "science";
        node("#toolbar-topic-search").oninput!();
        expect(
          node("#toolbar-topic-results").children.map(
            (child) => child.textContent,
          ),
        ).toEqual(["Science"]);
      }
    }
    if (save?.id === "shortcut-save") {
      expect(node("#annotation-hint").hidden).toBe(false);
      node("#toolbar-topic-results").children[0]!.onclick!();
      await vi.waitFor(() =>
        expect(sendMessage).toHaveBeenCalledWith({
          type: "vera.capture.annotation",
          saveId: "shortcut-save",
          windowId: 7,
          topics: ["Science"],
          notes: "",
        }),
      );
      node("#toolbar-note").value = "Why I kept this";
      node("#toolbar-note").oninput!();
      await vi.waitFor(() =>
        expect(sendMessage).toHaveBeenCalledWith({
          type: "vera.capture.annotation",
          saveId: "shortcut-save",
          windowId: 7,
          topics: ["Science"],
          notes: "Why I kept this",
        }),
      );
      // Look at another project and come back: the added note is still there,
      // and a topic picked now does not send the older, empty one.
      node("#project").value = "another-project";
      await node("#project").onchange!();
      expect(node("#toolbar-note").value).toBe("");
      node("#project").value = projectId;
      await node("#project").onchange!();
      expect(node("#toolbar-note").value).toBe("Why I kept this");
      await vi.waitFor(() =>
        expect(node("#toolbar-topics").children[0]?.textContent).toBe(
          "History",
        ),
      );
      node("#toolbar-topics").children[0]!.onclick!();
      await vi.waitFor(() =>
        expect(sendMessage).toHaveBeenLastCalledWith({
          type: "vera.capture.annotation",
          saveId: "shortcut-save",
          windowId: 7,
          topics: ["Science", "History"],
          notes: "Why I kept this",
        }),
      );
    }
    if (
      save?.id === "highlighted-save" ||
      save?.id === "highlighted-page-with-note"
    ) {
      expect(node("#annotation-hint").hidden).toBe(false);
      expect(node("#web-save-fields").hidden).toBe(false);
      const note = node("#toolbar-note");
      const originalNote = save.notes;
      note.value = "Why these words matter";
      note.oninput!();
      await Promise.resolve();
      expect(sendMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "vera.capture.annotation" }),
      );
      expect(postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: "draft",
          saveId: save.id,
          notes: note.value,
        }),
      );
      expect(save.notes).toBe(originalNote);

      if (save.id === "highlighted-page-with-note") {
        node("#project").value = "another-project";
        await node("#project").onchange!();
        node("#project").value = projectId;
        await node("#project").onchange!();
        expect(note.value).toBe("Why these words matter");
        const quote = buttons.find(
          (button) => button.dataset.kind === "quote",
        )!;
        const clicked = quote.addEventListener.mock.calls[0]![1]();
        await vi.waitFor(() =>
          expect(postMessage).toHaveBeenLastCalledWith(
            expect.objectContaining({
              type: "quote",
              projectId,
              notes: "Why these words matter",
            }),
          ),
        );
        reply.addListener.mock.calls[0]![0]({ ok: true });
        await clicked;
        expect(close).toHaveBeenCalledOnce();
        expect(save.notes).toBe(originalNote);
      }
    }
    if (save?.id === "earlier-save") {
      expect(node("#annotation-hint").hidden).toBe(true);
      expect(node("#web-save-status").hidden).toBe(true);
      expect(node("#toolbar-note").value).toBe("");
    }
    if (save?.state === "queued") {
      expect(node("#web-save-fields").hidden).toBe(false);
      expect(node("#toolbar-note").value).toBe("");
      expect(node("#web-save-heading").textContent).toBe("Waiting to send");
    }
    if (failedSave) {
      expect(node("#dismiss-save").hidden).toBe(false);
      await node("#dismiss-save").onclick!();
      expect(sendMessage).toHaveBeenCalledWith({
        type: "vera.capture.dismiss",
        saveId: "failed-save",
        windowId: 7,
      });
      expect(
        buttons.find((button) => button.dataset.kind === "page")?.hidden,
      ).toBe(false);
      await vi.waitFor(() =>
        expect(node("#recoverable-list").children[0]?.textContent).toContain(
          "Preserved note",
        ),
      );
    }
  },
);
