import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

it.each([
  { kind: "pdf", actions: ["pdf"], message: "" },
  {
    kind: "page",
    actions: [],
    message: "You don't have a project to save to yet",
    projects: [],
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
    kind: "restricted",
    actions: [],
    message: "Chrome won't let VERA read this page.",
  },
  { kind: "local-pdf", actions: [], message: "Add this file in Research." },
])(
  "offers only actions for $kind and actual shortcuts",
  async ({ kind, actions, message, projects }) => {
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
        replaceChildren: () => void;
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
          add() {},
        });
      return nodes.get(id)!;
    };
    const sendMessage = vi.fn(async () => ({
      ok: true,
      kind,
      title: "Fixture article",
      selection: "Selected words",
    }));
    runInNewContext(script.replace(/^import [\s\S]*?;\s*/u, ""), {
      connection: async () => ({
        origin: "https://vera.example",
        key: "fixture",
      }),
      gateway: async () => projects ?? [{ id: "one", name: "Editorial" }],
      rememberedProject: async () => "",
      rememberProject: async () => {},
      Option: class {},
      URL,
      document: { querySelector: node, querySelectorAll: () => buttons },
      chrome: {
        runtime: { sendMessage },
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
    expect(
      buttons
        .filter((button) => !button.hidden)
        .map((button) => button.dataset.kind),
    ).toEqual(actions);
    expect(buttons.every((button) => button.disabled === button.hidden)).toBe(
      true,
    );
    expect(node("#status").textContent).toBe(message);
    expect(node("#source-title").textContent).toBe("Fixture article");
    expect(node("#new-project").hidden).toBe(projects?.length !== 0);
    expect(node("#selected-words").hidden).toBe(kind !== "quote");
    expect(sendMessage).toHaveBeenCalledWith({
      type: "vera.capture.toolbar-state",
    });
    expect(sendMessage).toHaveBeenCalledWith({ type: "vera.capture.status" });
  },
);
