import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AHEAD_DELAY_MS,
  authoringFileList,
  fetchAuthoringFiles,
  useAuthoringFilesAhead,
} from "./authoring-files-ahead.ts";
import { renderPanel } from "./test-support/render-panel.ts";

const LIST = "/next/bundle-files.js";
const FILES = [
  "/next/bundle-1a2b.js",
  "/next/bundle-3c4d.css",
  "/next/fonts/Inter-Regular.ttf?v=0123456789abcdef",
  "/next/10-z10-header.region.js",
];

/** A server that publishes `list`, and what it was asked for. */
function server(list: unknown, status = 200) {
  const asked: [string, RequestInit & { priority?: string }][] = [];
  const read: string[] = [];
  let open = 0;
  let most = 0;
  const fetch = vi.fn(async (path: string, init: RequestInit = {}) => {
    asked.push([path, init]);
    if (path === LIST)
      return new Response(JSON.stringify(list), {
        status,
        headers: { "content-type": "text/javascript" },
      });
    most = Math.max(most, ++open);
    await Promise.resolve();
    return {
      arrayBuffer: async () => {
        open--;
        read.push(path);
        return new ArrayBuffer(0);
      },
    } as Response;
  });
  vi.stubGlobal("fetch", fetch);
  return { asked, read, most: () => most, fetch };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("1317 Authoring's files, fetched ahead", () => {
  it("takes only a short list of page files under /next/", () => {
    expect(authoringFileList(FILES)).toEqual(FILES);
    expect(authoringFileList([])).toEqual([]);
    for (const other of [
      "/p/92bc1832-bd6c-4abb-bcb1-22fbe211fdec/authoring",
      "https://outside.invalid/next/a.js",
      "//outside.invalid/next/a.js",
      "/next/../secret.js",
      "/next/nested/a.js",
      "/next/a.js?x=1",
      "/next/a.js?v=../x",
      "/next/a.js?v=0123456789abcdef&x=1",
      "/next/picture.svg",
      "/next/.hidden.js",
      "/cloud-api/api/projects",
      7,
    ])
      expect(
        authoringFileList([...FILES, other]),
        String(other),
      ).toBeUndefined();
    expect(authoringFileList({ files: FILES })).toBeUndefined();
    expect(
      authoringFileList(Array.from({ length: 41 }, (_, n) => `/next/${n}.js`)),
    ).toBeUndefined();
  });

  it("reads every listed file, two at a time, at low priority", async () => {
    const pages = server(FILES);
    await fetchAuthoringFiles(new AbortController().signal);
    expect(pages.asked.map(([path]) => path)).toEqual([LIST, ...FILES]);
    expect(pages.asked[0]![1]).toMatchObject({
      credentials: "same-origin",
      cache: "no-store",
    });
    for (const [, init] of pages.asked.slice(1)) {
      expect(init.priority).toBe("low");
      // As the Authoring page asks for them, so the copy is the one it uses.
      expect(init).not.toHaveProperty("cache");
      expect(init).not.toHaveProperty("mode");
      expect(init).not.toHaveProperty("credentials");
    }
    expect([...pages.read].sort()).toEqual([...FILES].sort());
    expect(pages.most()).toBe(2);
  });

  it("stays silent when there is no usable list or a file fails", async () => {
    for (const [list, status] of [
      [FILES, 404],
      [["/elsewhere.js"], 200],
      ["not a list", 200],
    ] as const) {
      const pages = server(list, status);
      await fetchAuthoringFiles(new AbortController().signal);
      expect(pages.asked).toHaveLength(1);
    }
    const pages = server(FILES);
    const answer = pages.fetch.getMockImplementation()!;
    pages.fetch.mockImplementation(async (path, init) => {
      if (path === FILES[0]) throw new TypeError("offline");
      return answer(path, init);
    });
    await fetchAuthoringFiles(new AbortController().signal);
    expect([...pages.read].sort()).toEqual(FILES.slice(1).sort());
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("offline");
    });
    await expect(
      fetchAuthoringFiles(new AbortController().signal),
    ).resolves.toBeUndefined();
  });

  it("asks for nothing more once it is stopped", async () => {
    const pages = server(FILES);
    const stop = new AbortController();
    const answer = pages.fetch.getMockImplementation()!;
    pages.fetch.mockImplementation(async (path, init) => {
      if (path !== LIST) stop.abort();
      return answer(path, init);
    });
    await fetchAuthoringFiles(stop.signal);
    expect(pages.asked.map(([path]) => path)).toEqual([LIST, FILES[0]]);
  });

  function Probe(props: { userId?: string | undefined; ready: boolean }) {
    useAuthoringFilesAhead(props.userId, props.ready);
    return null;
  }
  const wait = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(AHEAD_DELAY_MS);
    });

  it("waits for a shown project, runs once, and stops at sign-out", async () => {
    const pages = server(FILES);
    const ui = await renderPanel(<Probe userId="a" ready={false} />);
    try {
      vi.useFakeTimers();
      await wait();
      expect(pages.asked).toEqual([]);
      await ui.rerender(<Probe userId="a" ready />);
      expect(pages.asked).toEqual([]);
      await wait();
      await vi.waitFor(() => expect(pages.read).toHaveLength(FILES.length));
      await ui.rerender(<Probe userId="a" ready={false} />);
      await ui.rerender(<Probe userId="a" ready />);
      await wait();
      expect(pages.asked).toHaveLength(1 + FILES.length);
      const signal = pages.asked[0]![1].signal!;
      expect(signal.aborted).toBe(false);
      await ui.rerender(<Probe ready={false} />);
      expect(signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
      await ui.unmount();
    }
  });

  it("fetches nothing when Authoring is closed or data is being saved", async () => {
    const pages = server(FILES);
    const ui = await renderPanel(<Probe userId="a" ready={false} />);
    try {
      vi.useFakeTimers();
      await wait();
      vi.stubGlobal("navigator", { connection: { saveData: true } });
      await ui.rerender(<Probe userId="a" ready />);
      await wait();
      expect(pages.asked).toEqual([]);
    } finally {
      vi.useRealTimers();
      await ui.unmount();
    }
  });
});
