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
    const nodes = new Map<
      string,
      {
        textContent: string;
        hidden: boolean;
        value: string;
        href?: string;
        replaceChildren: () => void;
        append: (...children: unknown[]) => void;
        setAttribute: (name: string, value: string) => void;
        dataset: Record<string, string>;
        add: () => void;
      }
    >();
    const node = (id: string) => {
      if (!nodes.has(id))
        nodes.set(id, {
          textContent: "",
          hidden: true,
          value: "",
          replaceChildren() {},
          append() {},
          setAttribute() {},
          dataset: {},
          add() {},
        });
      return nodes.get(id)!;
    };
    const sendMessage = vi.fn(async () => ({
      ok: true,
      kind,
      title: "Fixture article",
      selection: "Selected words",
      url: "https://example.test/article",
      canonical: "https://example.test/canonical-story",
      adPlaying,
      ...(failure && {
        status: { ok: false, message: failure },
        retryable: true,
      }),
    }));
    let resolveLookup!: (value: unknown) => void;
    const lookupPromise = new Promise((resolve) => {
      resolveLookup = resolve;
    });
    const gateway = vi.fn(async (_origin: string, path: string) =>
      path === "projects"
        ? (projects ?? [{ id: projectId, name: "Editorial" }])
        : path.endsWith("/capture-topics")
          ? []
          : path === "connection-info"
            ? { canStartProjects }
            : lookup
              ? lookupPromise
              : { sourceId: null, quoteCount: 0 },
    );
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
      URL,
      URLSearchParams,
      document: {
        querySelector: node,
        querySelectorAll: () => buttons,
        createElement: () => ({ setAttribute() {} }),
      },
      chrome: {
        runtime: { sendMessage },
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
    expect(node("#last-failure").hidden).toBe(!failure);
    expect(node("#failure-message").textContent).toBe(failure ?? "");
    if (failure) expect(node("#retry-capture").hidden).toBe(false);
    await vi.waitFor(() => expect(node("#status").textContent).toBe(message));
    expect(node("#source-title").textContent).toBe("Fixture article");
    expect(node("#new-project").hidden).toBe(canStartProjects !== true);
    expect(node("#selected-words").hidden).toBe(kind !== "quote");
    expect(sendMessage).toHaveBeenCalledWith({
      type: "vera.capture.toolbar-state",
      windowId: 7,
    });
    expect(sendMessage).toHaveBeenCalledWith({ type: "vera.capture.status" });
  },
);
