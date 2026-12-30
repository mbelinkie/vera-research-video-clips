import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ProjectRole } from "@research-video/contracts";
import {
  ProjectAuthoringSettingCards,
  type AuthoringCard,
} from "./project-authoring-setting-cards.tsx";
import { renderPanel } from "./test-support/render-panel.ts";

const project = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const path = `/authoring/projects/${project}/settings`;
const video = ["still", "motion", "bg", "bars"] as const;
const onUnavailable = vi.fn();
const render = (
  ids: readonly AuthoringCard[] = video,
  role: ProjectRole = "owner",
  authoringSettings = true,
) => (
  <ProjectAuthoringSettingCards
    key={role}
    role={role}
    ids={ids}
    source={{
      projectId: project,
      projectName: "Fixture",
      selfUserId: project,
      openToJoin: false,
      authoringSettings,
      auth: { authorization: "", csrfToken: "synthetic-csrf", onUnavailable },
    }}
  />
);

/** Authoring's settings address: one revision for all, a conflict only when
 * the same setting changed since the base, and a repeated command is one. */
function authoring(settings: Record<string, unknown> | null = null) {
  const history: (Record<string, unknown> | null)[] = [settings];
  const done = new Set<string>();
  const state = {
    history,
    patches: [] as Record<string, unknown>[],
    /** Replaces the next answers to a save, after it was or wasn't stored. */
    lose: undefined as "before" | "after" | undefined,
    set(key: string, value: unknown) {
      history.push({ ...history.at(-1), [key]: value });
    },
  };
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe(path);
    const headers = new Headers(init.headers);
    expect(headers.get("x-vera-authoring")).toBe("1");
    expect(headers.get("x-vera-csrf")).toBe("synthetic-csrf");
    expect(headers.get("authorization")).toBeNull();
    if (init.method === "GET")
      return Response.json({
        projectId: project,
        settingsRevision: history.length - 1,
        digest: null,
        settings: history.at(-1),
        effective: {},
      });
    const patch = JSON.parse(String(init.body)) as {
      setting: string;
      value: unknown;
      baseSettingsRevision: number;
      clientMutationId: string;
    };
    state.patches.push(patch);
    const lose = state.lose;
    state.lose = undefined;
    if (lose === "before") throw new TypeError("connection lost");
    if (!done.has(patch.clientMutationId)) {
      const { setting } = patch;
      if (
        JSON.stringify(history[patch.baseSettingsRevision]?.[setting]) !==
        JSON.stringify(history.at(-1)?.[setting])
      )
        return Response.json({ error: "setting_conflict" }, { status: 409 });
      const next = { ...history.at(-1) };
      if (patch.value === null) delete next[setting];
      else next[setting] = patch.value;
      history.push(next);
      done.add(patch.clientMutationId);
    }
    if (lose === "after") throw new TypeError("connection lost");
    return Response.json({ projectId: project });
  });
  vi.stubGlobal("fetch", fetch);
  return Object.assign(state, { fetch });
}

let panel: Awaited<ReturnType<typeof renderPanel>> | undefined;
afterEach(async () => {
  await panel?.unmount();
  panel = undefined;
  vi.unstubAllGlobals();
  onUnavailable.mockReset();
});
const card = (id: string) => panel!.find(`[data-sub="${id}"]`);
const input = (id: string, label?: string) => {
  const inputs = [...card(id).querySelectorAll("input")];
  return label
    ? inputs.find(
        (node) =>
          node.getAttribute("aria-label") === label ||
          node.closest("label")?.textContent === label,
      )!
    : inputs[0]!;
};
const press = (node: HTMLElement) => act(async () => panel!.click(node));
async function choose(node: HTMLInputElement) {
  node.checked = true;
  await press(node);
}
async function type(node: HTMLInputElement, text: string) {
  await act(async () => panel!.type(node, text));
  await act(async () => {
    const enter = new window.Event("keydown", {
      bubbles: true,
      cancelable: true,
    });
    Object.assign(enter, { key: "Enter" });
    node.dispatchEvent(enter);
  });
}

it("shows Authoring's defaults, saves each setting, and says so only once read back", async () => {
  const server = authoring();
  panel = await renderPanel(render());
  expect(input("still").value).toBe("3");
  expect(input("motion", "Automatic zoom (default)").checked).toBe(true);
  expect(input("bg", "Black (default)").checked).toBe(true);
  expect(input("bars").checked).toBe(false);

  await type(input("still"), "4.5");
  expect(card("still").textContent).toContain(
    "Saved · 4.5 seconds · applies from the next build",
  );
  await choose(input("motion", "None"));
  await choose(input("bg", "Solid color"));
  await choose(input("bars"));
  expect(server.history.at(-1)).toEqual({
    visualOnlyStillDurationMs: 4500,
    imageMotionDefault: { mode: "none" },
    imageBackground: { mode: "solid", color: "#2f353e" },
    hideEncodedBars: true,
  });
  // The default is no saved value, as in Authoring.
  await choose(input("motion", "Automatic zoom (default)"));
  expect(server.history.at(-1)).not.toHaveProperty("imageMotionDefault");
  expect(server.patches.map((patch) => patch.baseSettingsRevision)).toEqual([
    0, 1, 2, 3, 4,
  ]);
  await panel.unmount();
  vi.stubGlobal("fetch", server.fetch);
  panel = await renderPanel(render());
  expect(input("still").value).toBe("4.5");
  expect(input("bars").checked).toBe(true);
});

it("saves a manual pace, keeps a measured one, and refuses numbers out of range", async () => {
  const measured = { wordsPerMinute: 171, spokenWords: 90, durationMs: 31_579 };
  const server = authoring({
    narrationPace: { source: "measured", manualWordsPerMinute: 150, measured },
  });
  panel = await renderPanel(render(["pace"]));
  expect(input("pace", "Calculate from footage").checked).toBe(true);
  expect(card("pace").textContent).toContain(
    "Pace in use: 171 wpm · measured from footage",
  );
  await choose(input("pace", "Manual pace"));
  expect(card("pace").textContent).toContain("Saved · 150 words per minute");
  const wpm = "Manual narration pace, words per minute";
  await type(input("pace", wpm), "300");
  expect(card("pace").textContent).toContain(
    "Enter a whole number from 60 to 260",
  );
  expect(server.patches).toHaveLength(1);
  await type(input("pace", wpm), "160");
  expect(server.history.at(-1)).toEqual({
    narrationPace: { source: "manual", manualWordsPerMinute: 160, measured },
  });
  await choose(input("pace", "Calculate from footage"));
  expect(card("pace").textContent).toContain(
    "171 words per minute, from footage",
  );
});

it("resets each video setting to its default, for Producers only", async () => {
  const stored = {
    visualOnlyStillDurationMs: 4500,
    imageMotionDefault: { mode: "none" },
    imageBackground: { mode: "blurred_copy" },
    hideEncodedBars: true,
  };
  const server = authoring(stored);
  const reset = (id: string) =>
    card(id).querySelector<HTMLButtonElement>('[aria-label^="Reset "]');
  panel = await renderPanel(render(video, "editor"));
  for (const id of video) expect(reset(id)).toBeNull();
  await panel.unmount();
  vi.stubGlobal("fetch", server.fetch);
  panel = await renderPanel(render());
  for (const id of video) {
    await press(reset(id)!);
    expect(reset(id)).toBeNull();
  }
  expect(server.history.at(-1)).toEqual({});
  expect(server.patches.map((patch) => patch.value)).toEqual([
    null,
    null,
    null,
    null,
  ]);
});

it("says where to choose a speech sample when none was measured", async () => {
  authoring();
  panel = await renderPanel(render(["pace"]));
  expect(input("pace", "Calculate from footage").disabled).toBe(true);
  expect(card("pace").textContent).toContain(
    "choose a speech sample in Authoring",
  );
});

it("shows a conflict without overwriting it, and applies again only when asked", async () => {
  const server = authoring();
  panel = await renderPanel(render());
  server.set("imageMotionDefault", { mode: "none" });
  server.set("visualOnlyStillDurationMs", 8000);
  // Another setting changed meanwhile: not this one's conflict.
  await choose(input("bars"));
  expect(card("bars").textContent).toContain("Saved · On");
  server.set("visualOnlyStillDurationMs", 9000);
  await type(input("still"), "5");
  expect(card("still").textContent).toContain(
    "Current: 9 seconds. Your change: 5 seconds.",
  );
  expect(server.history.at(-1)).toMatchObject({
    visualOnlyStillDurationMs: 9000,
  });
  expect(input("bars").disabled).toBe(true);
  await press(panel.button("Apply again"));
  expect(server.history.at(-1)).toMatchObject({
    visualOnlyStillDurationMs: 5000,
  });
  expect(card("still").textContent).toContain("Saved · 5 seconds");
});

it("finds out whether a save with a lost answer was kept, and repeats the same command", async () => {
  const server = authoring();
  panel = await renderPanel(render());
  server.lose = "after";
  await choose(input("bars"));
  expect(card("bars").textContent).toContain("Saved · On");
  server.lose = "before";
  await type(input("still"), "6");
  expect(card("still").textContent).toContain("didn’t confirm the change");
  expect(card("still").textContent).not.toContain("Saved");
  await press(panel.button("Try again"));
  expect(card("still").textContent).toContain("Saved · 6 seconds");
  expect(server.patches.at(-1)).toEqual(server.patches.at(-2));
  // Authoring being out of reach is not Research being out of reach.
  expect(onUnavailable).not.toHaveBeenCalledWith("expired");
});

it.each(["editor", "researcher", "viewer"] as const)(
  "lets a %s read the values and change nothing",
  async (role) => {
    const server = authoring({ hideEncodedBars: true });
    panel = await renderPanel(render(video, role));
    expect(input("bars").checked).toBe(true);
    for (const id of video) {
      for (const node of card(id).querySelectorAll("input")) {
        expect(node.disabled).toBe(true);
        expect(node.getAttribute("aria-description")).toBe(
          "Only Producers can change project settings.",
        );
      }
    }
    expect(server.patches).toEqual([]);
  },
);

it("asks nothing and points to Authoring where it has no address here", async () => {
  const server = authoring();
  panel = await renderPanel(render(video, "owner", false));
  expect(server.fetch).not.toHaveBeenCalled();
  for (const id of video) {
    expect(card(id).textContent).toContain(
      "Change this in Authoring, under Project settings.",
    );
    expect(input(id).disabled).toBe(true);
    expect(input(id).checked).toBe(false);
  }
  expect(input("still").value).toBe("");
});

it("explains a project Authoring has not opened yet, and retries a failed read", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({}, { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  panel = await renderPanel(render(["pace"]));
  expect(card("pace").textContent).toContain(
    "Open this project in Authoring once.",
  );
  await panel.unmount();
  vi.stubGlobal("fetch", fetch);
  fetch.mockResolvedValueOnce(Response.json({}, { status: 503 }));
  panel = await renderPanel(render(["pace"]));
  expect(card("pace").textContent).toContain("Could not read these settings");
  expect(fetch).toHaveBeenCalledTimes(2);
  authoring({ narrationPace: { source: "manual", manualWordsPerMinute: 140 } });
  await press(panel.button("Retry read"));
  expect(input("pace", "Manual narration pace, words per minute").value).toBe(
    "140",
  );
});
