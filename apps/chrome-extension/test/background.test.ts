import { afterEach, describe, expect, it, vi } from "vitest";

const webProject = "11111111-1111-4111-8111-111111111111";
const webSource = "22222222-2222-4222-8222-222222222222";
const fakeStores = vi.hoisted(() => ({ jobs: new Map<string, any>() }));
vi.mock("../src/toolbar-saves.mjs", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    toolbarSaveStore: () => ({
      put: async (job: any) => {
        fakeStores.jobs.set(job.id, structuredClone(job));
      },
      get: async (id: string) => structuredClone(fakeStores.jobs.get(id)),
      remove: async (id: string) => {
        fakeStores.jobs.delete(id);
      },
      all: async () =>
        [...fakeStores.jobs.values()].map((job) => structuredClone(job)),
    }),
  };
});

vi.mock("../src/offline-saves.mjs", async (importOriginal) => {
  const actual = await importOriginal<any>();
  const entries = new Map<string, any>();
  const receipts = new Map<string, any>();
  const store = {
    all: async () =>
      [...entries.values()].map((entry) => structuredClone(entry)),
    put: async (entry: any) => {
      entries.set(entry.id, structuredClone(entry));
    },
    remove: async (id: string) => {
      entries.delete(id);
    },
  };
  return {
    ...actual,
    saves: actual.pendingSaves({
      store,
      receipts: {
        get: async (id: string) => structuredClone(receipts.get(id)),
        put: async (entry: any) => {
          receipts.set(entry.id, structuredClone(entry));
        },
        remove: async (id: string) => {
          receipts.delete(id);
        },
      },
      lock: (run: () => Promise<unknown>) => run(),
    }),
  };
});

type Tab = {
  id: number;
  windowId: number;
  url: string;
  title?: string;
};

type Event = {
  addListener(listener: (...args: any[]) => any): void;
  dispatch(...args: any[]): any;
  dispatchAll(...args: any[]): void;
};

const REQUEST_ID_PATTERN = /^[0-9a-f-]{36}$/u;
const PNG = Buffer.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 2, 0,
  0, 0, 3,
]);
const PNG_DATA_URL = `data:image/png;base64,${PNG.toString("base64")}`;
const source: Tab = {
  id: 7,
  windowId: 1,
  url: "https://example.test/article?authToken=private&story=7",
  title: "Fixture article",
};

function event(): Event {
  const listeners: Array<(...args: any[]) => any> = [];
  return {
    addListener(listener) {
      listeners.push(listener);
    },
    dispatch(...args) {
      return listeners[0]?.(...args);
    },
    dispatchAll(...args) {
      for (const listener of listeners) listener(...args);
    },
  };
}

function identity(tab: Tab = source) {
  const url = new URL(tab.url);
  url.searchParams.delete("authToken");
  const value = {
    url: url.toString(),
    navigationKey: "fixture-navigation",
    viewport: { width: 800, height: 600 },
    scroll: { x: 17, y: 240 },
  };
  if (url.hostname.endsWith("youtube.com"))
    return {
      ...value,
      youtube: {
        videoId: url.searchParams.get("v"),
        navigationKey: "fixture-navigation",
        videoKey: 1,
      },
    };
  return value;
}

function createFixture(
  options: {
    activeTab?: Tab;
    targetTabs?: Tab[];
    onContent?: (tab: Tab, message: { type: string }) => unknown;
    onCapture?: () => void;
    unknownConfirmationTab?: boolean;
    contentUrl?: string;
    sessionStore?: Record<string, unknown>;
    missingDocumentId?: boolean;
    documentType?: string;
    rejectDocumentType?: boolean;
    toolbarSelection?: string;
  } = {},
) {
  const runtimeOnMessage = event();
  const contextMenusOnClicked = event();
  const tabsOnActivated = event();
  const tabsOnRemoved = event();
  const effectiveActiveTab = options.activeTab ?? source;
  const tabsById = new Map<number, Tab>([
    [effectiveActiveTab.id, effectiveActiveTab],
    ...(options.targetTabs ?? []).map((tab) => [tab.id, tab] as const),
  ]);
  let activeTab = options.activeTab ?? source;
  let nextConfirmationTabId = 100;
  const extensionId = "a".repeat(32);
  const captureTimes: number[] = [];
  const sessionStore = options.sessionStore ?? {};
  const uploads: any[] = [];
  const chrome: any = {
    __uploads: uploads,
    runtime: {
      getURL: (file: string) => `chrome-extension://${extensionId}/${file}`,
      onInstalled: event(),
      onStartup: event(),
      onMessage: runtimeOnMessage,
      onConnect: event(),
    },
    tabs: {
      query: vi.fn(async (query: { active?: boolean; windowId?: number }) => {
        if (query.active) return [activeTab];
        return [...tabsById.values()].filter(
          (tab) =>
            query.windowId === undefined || tab.windowId === query.windowId,
        );
      }),
      get: vi.fn(async (tabId: number) => tabsById.get(tabId)),
      sendMessage: vi.fn(async (tabId: number, message: { type: string }) => {
        const tab = tabsById.get(tabId) ?? source;
        const custom = options.onContent?.(tab, message);
        if (custom !== undefined) return custom;
        const current = identity(tab);
        if (message.type === "vera.capture.prepare-quote") {
          return {
            ok: true,
            value: {
              ...current,
              metadata: { title: tab.title ?? "Fixture" },
              articleText: "Article text only",
              text: "Selected words",
              surroundingWords: { before: "before", after: "after" },
            },
          };
        }
        if (message.type === "vera.capture.quote-data") {
          return {
            ok: true,
            value: {
              ...current,
              metadata: { title: tab.title ?? "Fixture" },
              articleText: "Article text only",
              text: "Selected words",
              surroundingWords: { before: "before", after: "after" },
              rectangles: [{ left: 100, top: 120, width: 220, height: 40 }],
            },
          };
        }
        if (
          message.type === "vera.capture.scroll-top" ||
          message.type === "vera.capture.page-top"
        ) {
          return { ok: true, value: { atTop: true } };
        }
        if (message.type === "vera.capture.page") {
          return {
            ok: true,
            value: {
              ...current,
              metadata: { title: tab.title ?? "Fixture" },
              articleText: "Article text only",
            },
          };
        }
        if (message.type === "vera.capture.still") {
          return {
            ok: true,
            value: {
              url: "https://images.example/kept.png",
              pageUrl: current.url,
              title: "Fixture image",
              data: "aGVsbG8=",
              mimeType: "image/png",
            },
          };
        }
        if (message.type === "vera.capture.youtube-playhead") {
          return { ok: true, value: 193001 };
        }
        return { ok: true, value: current };
      }),
      captureVisibleTab: vi.fn(async () => {
        captureTimes.push(Date.now());
        options.onCapture?.();
        return PNG_DATA_URL;
      }),
      create: vi.fn(async ({ url }: { url: string }) => {
        const tab = {
          id: nextConfirmationTabId++,
          windowId: 2,
          url,
          title: "VERA confirmation",
        } satisfies Tab;
        if (!options.unknownConfirmationTab) tabsById.set(tab.id, tab);
        return { id: 2, tabs: options.unknownConfirmationTab ? [] : [tab] };
      }),
      onActivated: tabsOnActivated,
      onRemoved: tabsOnRemoved,
    },
    windows: {
      update: vi.fn(async () => undefined),
      create: vi.fn(async ({ url }: { url: string }) => {
        const tab = {
          id: nextConfirmationTabId++,
          windowId: 2,
          url,
          title: "VERA confirmation",
        } satisfies Tab;
        if (!options.unknownConfirmationTab) tabsById.set(tab.id, tab);
        return { id: 2, tabs: options.unknownConfirmationTab ? [] : [tab] };
      }),
    },
    scripting: {
      executeScript: vi.fn(async (input: { func?: Function }) => {
        if (input.func) {
          if (options.rejectDocumentType) throw new Error("Restricted viewer");
          if (input.func.toString().includes("getSelection"))
            return [
              {
                frameId: 0,
                result: {
                  title: "Fixture article",
                  selection: options.toolbarSelection ?? "",
                },
              },
            ];
          return [{ frameId: 0, result: options.documentType ?? "text/html" }];
        }
        return options.missingDocumentId
          ? []
          : [{ frameId: 0, documentId: "source-document" }];
      }),
    },
    contextMenus: {
      removeAll: vi.fn((callback: () => void) => callback()),
      create: vi.fn(),
      onClicked: contextMenusOnClicked,
    },
    commands: { onCommand: event() },
    storage: {
      local: {
        setAccessLevel: vi.fn(async () => undefined),
        set: vi.fn(async () => undefined),
        get: vi.fn(async () => ({})),
      },
      session: {
        set: vi.fn(async (value: Record<string, unknown>) => {
          Object.assign(sessionStore, value);
        }),
        get: vi.fn(async (key: string) => ({ [key]: sessionStore[key] })),
        remove: vi.fn(async (key: string) => {
          delete sessionStore[key];
        }),
      },
    },
    action: {
      setBadgeText: vi.fn(async () => undefined),
      setBadgeBackgroundColor: vi.fn(async () => undefined),
    },
  };

  return {
    chrome,
    runtimeOnMessage,
    contextMenusOnClicked,
    tabsOnActivated,
    tabsById,
    captureTimes,
    sessionStore,
    setActiveTab(tab: Tab) {
      activeTab = tab;
    },
    contentUrl: options.contentUrl,
  };
}

async function loadWorker(chrome: any) {
  fakeStores.jobs.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/connection-info"))
        return new Response(
          JSON.stringify({
            accountId: "44444444-4444-4444-8444-444444444444",
            account: "Fixture account",
            expiresAt: "2099-01-01T00:00:00.000Z",
          }),
        );
      if (url.endsWith("/projects"))
        return new Response(
          JSON.stringify([{ id: webProject, name: "Editorial" }]),
        );
      if (url.endsWith("/captures")) {
        const body = JSON.parse(String(init?.body));
        chrome.__uploads.push(body);
        return new Response(
          JSON.stringify({
            captureId: body.repairCaptureId ?? body.requestId,
            sourceId: webSource,
            missingPictures: ["top", "passage"].filter((role) => !body[role]),
          }),
        );
      }
      if (url.endsWith("/annotation")) {
        const body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ notes: body.note.value }));
      }
      throw new Error("Unexpected test gateway: " + url);
    }),
  );
  (globalThis as Record<string, unknown>).chrome = chrome;
  vi.resetModules();
  // @ts-expect-error The JavaScript service worker is exercised under fake Chrome.
  await import("../background.js");
}

function connectWeb(fixture: ReturnType<typeof createFixture>) {
  fixture.chrome.storage.local.get.mockImplementation(async (key: string) =>
    key === "connection"
      ? { connection: { origin: "https://vera.example", key: "fixture" } }
      : {},
  );
}
async function startWeb(
  fixture: ReturnType<typeof createFixture>,
  kind: string,
  windowId?: number,
) {
  connectWeb(fixture);
  const sender = { url: fixture.chrome.runtime.getURL("popup.html") };
  const state = await runtimeMessage(
    fixture,
    { type: "vera.capture.toolbar-state", windowId },
    sender,
  );
  const result = await runtimeMessage(
    fixture,
    {
      type: "vera.capture.start",
      kind,
      windowId,
      tabId: state.tabId,
      urlDigest: state.urlDigest,
      projectId: webProject,
    },
    sender,
  );
  expect(result.ok).toBe(true);
  return result;
}
async function webUpload(
  fixture: ReturnType<typeof createFixture>,
  start?: { requestId: string },
) {
  await vi.waitFor(
    () => {
      const job = start
        ? fakeStores.jobs.get(start.requestId)
        : [...fakeStores.jobs.values()][0];
      expect(job?.state).toMatch(/^(saved|failed)$/);
      expect(fixture.chrome.__uploads.length).toBeGreaterThan(0);
    },
    { timeout: 5000 },
  );
  expect(fixture.chrome.windows.create).not.toHaveBeenCalled();
  return fixture.chrome.__uploads[0];
}

async function runtimeMessage(
  fixture: ReturnType<typeof createFixture>,
  message: unknown,
  sender: Record<string, unknown>,
) {
  return new Promise<any>((resolve) => {
    fixture.runtimeOnMessage.dispatch(message, sender, resolve);
  });
}

function confirmationSender(url: string, tabId: number, documentId = "doc-1") {
  return { tab: { id: tabId }, frameId: 0, url, documentId };
}

async function readDraft(
  fixture: ReturnType<typeof createFixture>,
  start: { requestId: string },
  tabId: number,
  documentId = "doc-1",
) {
  const create = fixture.chrome.windows.create.mock.results.at(-1)?.value;
  const popup = create ? await create : undefined;
  const url =
    popup?.tabs?.[0]?.url ??
    `chrome-extension://${"a".repeat(32)}/confirm.html#${start.requestId}`;
  return runtimeMessage(
    fixture,
    { type: "vera.capture.read", requestId: start.requestId },
    confirmationSender(url, tabId, documentId),
  );
}

afterEach(() => {
  delete (globalThis as Record<string, unknown>).chrome;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("PDF capture", () => {
  it.each([
    {
      url: "https://example.test/report.pdf#page=2",
      rejectDocumentType: true,
      documentType: undefined,
    },
    {
      url: "https://example.test/download?edition=2",
      documentType: "application/pdf",
      rejectDocumentType: false,
    },
    {
      url: "https://example.test/report.pdf",
      documentType: "",
      rejectDocumentType: false,
    },
  ])(
    "identifies a PDF and prepares a URL-only draft: $url",
    async ({ url, documentType, rejectDocumentType }) => {
      const fixture = createFixture({
        activeTab: { ...source, url, title: "report.pdf" },
        ...(documentType !== undefined && { documentType }),
        rejectDocumentType,
      });
      await loadWorker(fixture.chrome);
      const sender = { url: fixture.chrome.runtime.getURL("popup.html") };
      expect(
        await runtimeMessage(
          fixture,
          { type: "vera.capture.tab-kind" },
          sender,
        ),
      ).toEqual({ ok: true, pdf: true });
      const start = await runtimeMessage(
        fixture,
        { type: "vera.capture.start", kind: "pdf" },
        sender,
      );
      expect(start.ok).toBe(true);
      const draft = await readDraft(fixture, start, 100);
      const address = new URL(url);
      address.hash = "";
      expect(draft).toEqual({
        kind: "pdf",
        requestId: start.requestId,
        url: address.href,
        title: "report.pdf",
      });
      expect(fixture.chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
      expect(fixture.chrome.tabs.sendMessage).not.toHaveBeenCalled();
    },
  );
  it("routes the Save page shortcut to a PDF draft without pictures", async () => {
    const fixture = createFixture({
      activeTab: { ...source, url: "https://example.test/report.pdf" },
      documentType: "application/pdf",
    });
    await loadWorker(fixture.chrome);
    fixture.chrome.commands.onCommand.dispatch("save-page");
    await vi.waitFor(() =>
      expect(fixture.chrome.windows.create).toHaveBeenCalledOnce(),
    );
    const url = fixture.chrome.windows.create.mock.calls[0][0].url;
    const requestId = new URL(url).hash.slice(1);
    expect(await readDraft(fixture, { requestId }, 100)).toMatchObject({
      kind: "pdf",
      requestId,
      url: "https://example.test/report.pdf",
    });
    expect(fixture.chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
  });
  it.each(["toolbar", "shortcut", "right-click entry"])(
    "saves an HTML page at a .pdf address as a page from the %s",
    async (entry) => {
      const tab = {
        ...source,
        url: "https://example.test/wiki/File:Report.pdf",
      };
      const fixture = createFixture({
        activeTab: tab,
        documentType: "text/html",
      });
      await loadWorker(fixture.chrome);
      const sender = { url: fixture.chrome.runtime.getURL("popup.html") };
      connectWeb(fixture);
      if (entry === "toolbar") {
        expect(
          await runtimeMessage(
            fixture,
            { type: "vera.capture.tab-kind" },
            sender,
          ),
        ).toEqual({ ok: true, pdf: false });
        await startWeb(fixture, "page");
      } else if (entry === "shortcut")
        fixture.chrome.commands.onCommand.dispatch("save-page");
      else
        fixture.contextMenusOnClicked.dispatch(
          { menuItemId: "vera-save-page" },
          tab,
        );
      expect(await webUpload(fixture)).toMatchObject({
        kind: "page",
        articleText: "Article text only",
      });
    },
  );
  it("still offers quote capture from an HTML page at a .pdf address", async () => {
    const fixture = createFixture({
      activeTab: { ...source, url: "https://example.test/blob/report.pdf" },
      documentType: "text/html",
    });
    await loadWorker(fixture.chrome);
    const start = await startWeb(fixture, "auto");
    expect(await webUpload(fixture, start)).toMatchObject({ kind: "quote" });
  });
  it("routes the right-click page entry to a PDF draft on a PDF", async () => {
    const tab = { ...source, url: "https://example.test/download?edition=2" };
    const fixture = createFixture({
      activeTab: tab,
      documentType: "application/pdf",
    });
    await loadWorker(fixture.chrome);
    fixture.contextMenusOnClicked.dispatch(
      { menuItemId: "vera-save-page" },
      tab,
    );
    await vi.waitFor(() =>
      expect(fixture.chrome.windows.create).toHaveBeenCalledOnce(),
    );
    const { url } = fixture.chrome.windows.create.mock.calls[0][0];
    const requestId = new URL(url).hash.slice(1);
    expect(await readDraft(fixture, { requestId }, 100)).toMatchObject({
      kind: "pdf",
      url: tab.url,
    });
    expect(fixture.chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
  });
  it("reads the document type without waiting for the page to load", async () => {
    const fixture = createFixture();
    await loadWorker(fixture.chrome);
    await runtimeMessage(
      fixture,
      { type: "vera.capture.tab-kind" },
      { url: fixture.chrome.runtime.getURL("popup.html") },
    );
    expect(fixture.chrome.scripting.executeScript).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { tabId: source.id },
        injectImmediately: true,
      }),
    );
  });
  it("refuses a PDF link that needs a secret-looking parameter, without repeating it", async () => {
    const fixture = createFixture({
      activeTab: {
        ...source,
        url: "https://example.test/bill.pdf?session=synthetic-2023&bill=12",
      },
      documentType: "application/pdf",
    });
    await loadWorker(fixture.chrome);
    expect(
      await runtimeMessage(
        fixture,
        { type: "vera.capture.start", kind: "pdf" },
        { url: fixture.chrome.runtime.getURL("popup.html") },
      ),
    ).toEqual({
      ok: false,
      error:
        "VERA couldn't open this PDF. Download it, then add the file in Research.",
    });
    expect(fixture.chrome.windows.create).not.toHaveBeenCalled();
    expect(
      JSON.stringify(fixture.chrome.storage.local.set.mock.calls),
    ).not.toContain("synthetic-2023");
  });
  it("does not transmit a local PDF and gives the Research instruction", async () => {
    const fixture = createFixture({
      activeTab: { ...source, url: "file:///fixture/local.pdf" },
    });
    await loadWorker(fixture.chrome);
    const sender = { url: fixture.chrome.runtime.getURL("popup.html") };
    expect(
      await runtimeMessage(fixture, { type: "vera.capture.tab-kind" }, sender),
    ).toEqual({ ok: true, pdf: true });
    expect(
      await runtimeMessage(
        fixture,
        { type: "vera.capture.start", kind: "pdf" },
        sender,
      ),
    ).toEqual({ ok: false, error: "Add this file in Research." });
    expect(fixture.chrome.windows.create).not.toHaveBeenCalled();
    expect(fixture.chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
  });
  it.each([source.url, "https://www.youtube.com/watch?v=M7lc1UVf-VE"])(
    "keeps the ordinary menu for %s",
    async (url) => {
      const fixture = createFixture({ activeTab: { ...source, url } });
      await loadWorker(fixture.chrome);
      expect(
        await runtimeMessage(
          fixture,
          { type: "vera.capture.tab-kind" },
          { url: fixture.chrome.runtime.getURL("popup.html") },
        ),
      ).toEqual({ ok: true, pdf: false });
    },
  );
});

describe("toolbar state", () => {
  it.each([
    { url: source.url, toolbarSelection: "", kind: "page" },
    { url: source.url, toolbarSelection: "Exact quote", kind: "quote" },
    {
      url: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
      toolbarSelection: "",
      kind: "youtube",
    },
    { url: "chrome://settings/", toolbarSelection: "", kind: "restricted" },
    { url: "file:///test.pdf", toolbarSelection: "", kind: "local-pdf" },
  ])(
    "classifies $kind without capturing",
    async ({ url, toolbarSelection, kind }) => {
      const fixture = createFixture({
        activeTab: { ...source, url },
        toolbarSelection,
      });
      await loadWorker(fixture.chrome);
      const message = { type: "vera.capture.toolbar-state" };
      expect(
        await runtimeMessage(fixture, message, {
          url: fixture.chrome.runtime.getURL("popup.html"),
        }),
      ).toMatchObject({ ok: true, kind });
      expect(fixture.chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
      expect(fixture.chrome.windows.create).not.toHaveBeenCalled();
      expect(
        await runtimeMessage(fixture, message, { url: source.url }),
      ).toEqual({ ok: false });
    },
  );
  it("does not offer dead buttons on an HTTP page Chrome refuses to read", async () => {
    const fixture = createFixture({ rejectDocumentType: true });
    await loadWorker(fixture.chrome);
    expect(
      await runtimeMessage(
        fixture,
        { type: "vera.capture.toolbar-state" },
        { url: fixture.chrome.runtime.getURL("popup.html") },
      ),
    ).toEqual({ ok: true, kind: "restricted" });
  });
  it("opens the ordinary verified YouTube capture in moment mode", async () => {
    const fixture = createFixture({
      activeTab: {
        ...source,
        url: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
      },
    });
    await loadWorker(fixture.chrome);
    const result = await runtimeMessage(
      fixture,
      { type: "vera.capture.start", kind: "youtube-moment" },
      { url: fixture.chrome.runtime.getURL("popup.html") },
    );
    expect(result.ok).toBe(true);
    expect(await readDraft(fixture, result, 100)).toMatchObject({
      kind: "youtube",
      initialMoment: true,
      title: source.title,
    });
  });
  it.each([
    {
      change: "video",
      tab: { url: "https://www.youtube.com/watch?v=AAAAAAAAAAA" },
      error: "The capture page changed. Reopen the menu.",
    },
    {
      change: "tab",
      tab: { id: 8 },
      error: "The capture tab is no longer active",
    },
  ])(
    "rejects a YouTube menu save after the $change changed",
    async ({ tab, error }) => {
      const activeTab = {
        ...source,
        url: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
      };
      const fixture = createFixture({ activeTab });
      await loadWorker(fixture.chrome);
      const popup = { url: fixture.chrome.runtime.getURL("popup.html") };
      const state = await runtimeMessage(
        fixture,
        { type: "vera.capture.toolbar-state", windowId: source.windowId },
        popup,
      );
      expect(state.kind).toBe("youtube");
      fixture.setActiveTab({ ...activeTab, ...tab });
      expect(
        await runtimeMessage(
          fixture,
          {
            type: "vera.capture.start",
            kind: "youtube-moment",
            windowId: source.windowId,
            tabId: state.tabId,
            urlDigest: state.urlDigest,
            title: state.title,
          },
          popup,
        ),
      ).toEqual({ ok: false, error });
      expect(fixture.chrome.windows.create).not.toHaveBeenCalled();
    },
  );
});

describe("capture worker", () => {
  it("runs a page capture through the real worker and restores the source tab", async () => {
    const fixture = createFixture();
    await loadWorker(fixture.chrome);

    const start = await startWeb(fixture, "page");

    expect(start.ok).toBe(true);
    expect(REQUEST_ID_PATTERN.test(start.requestId)).toBe(true);
    const draft = await webUpload(fixture, start);
    expect(fixture.chrome.tabs.captureVisibleTab).toHaveBeenCalledTimes(2);
    const [firstCapture, secondCapture] = fixture.captureTimes as [
      number,
      number,
    ];
    expect(secondCapture - firstCapture).toBeGreaterThanOrEqual(500);
    expect(
      fixture.chrome.tabs.sendMessage.mock.calls.map(
        ([, message]: any[]) => message.type,
      ),
    ).toContain("vera.capture.page-restore");

    expect(draft.kind).toBe("page");
    expect(draft.top).toMatchObject({ width: 2, height: 3 });
    expect(draft.passage).toMatchObject({ width: 2, height: 3 });
    expect(draft.articleText).toBe("Article text only");
    expect(fakeStores.jobs.get(start.requestId).state).toBe("saved");
    expect(fakeStores.jobs.get(start.requestId).payload).toBeUndefined();
  }, 10_000);

  it.each(["save", "cancel", "close", "expiry"])(
    "retains a still only in the confirmation tab until %s",
    async (end) => {
      const fixture = createFixture();
      await loadWorker(fixture.chrome);
      const start = await runtimeMessage(
        fixture,
        { type: "vera.capture.start", kind: "still" },
        { url: fixture.chrome.runtime.getURL("popup.html") },
      );
      expect(start.ok).toBe(true);
      const draft = await readDraft(fixture, start, 100);
      expect(draft.kind).toBe("still");
      expect(await readDraft(fixture, start, 101, "another-tab")).toBeNull();
      expect(await readDraft(fixture, start, 100, "reloaded")).toEqual(draft);
      const url = fixture.chrome.windows.create.mock.calls[0][0].url;
      const read = { type: "vera.capture.read", requestId: start.requestId };
      expect(
        await runtimeMessage(fixture, read, {
          ...confirmationSender(url, 100, "reloaded"),
          frameId: 1,
        }),
      ).toBeNull();
      expect(
        await runtimeMessage(
          fixture,
          read,
          confirmationSender(url + "bad", 100, "reloaded"),
        ),
      ).toBeNull();
      const message = {
        type: "vera.capture.discard",
        requestId: start.requestId,
      };
      expect(
        await runtimeMessage(
          fixture,
          message,
          confirmationSender(url, 101, "reloaded"),
        ),
      ).toBe(false);
      expect(
        await runtimeMessage(
          fixture,
          message,
          confirmationSender(url, 100, "doc-1"),
        ),
      ).toBe(false);
      expect(
        await runtimeMessage(fixture, message, {
          ...confirmationSender(url, 100, "reloaded"),
          frameId: 1,
        }),
      ).toBe(false);
      expect(
        await runtimeMessage(
          fixture,
          message,
          confirmationSender(url + "bad", 100, "reloaded"),
        ),
      ).toBe(false);
      expect(
        await runtimeMessage(
          fixture,
          { type: "vera.capture.keepalive", requestId: start.requestId },
          confirmationSender(url, 100, "reloaded"),
        ),
      ).toBe(true);
      if (end === "expiry") {
        vi.useFakeTimers();
        vi.setSystemTime(Date.now() + 120_001);
      } else if (end === "close") {
        fixture.chrome.tabs.onRemoved.dispatch(100);
      } else {
        expect(
          await runtimeMessage(
            fixture,
            message,
            confirmationSender(url, 100, "reloaded"),
          ),
        ).toBe(true);
      }
      expect(await readDraft(fixture, start, 100, "reloaded")).toBeNull();
    },
  );

  it("omits an unreachable page top but saves the passage and restores", async () => {
    const fixture = createFixture({
      onContent: (_tab, message) => {
        if (message.type === "vera.capture.page-top")
          return { ok: true, value: { atTop: false } };
      },
    });
    await loadWorker(fixture.chrome);
    const start = await startWeb(fixture, "page");
    expect(start.ok).toBe(true);
    const draft = await webUpload(fixture, start);
    expect(draft).not.toHaveProperty("top");
    expect(draft.passage).toBeDefined();
    expect(fixture.chrome.tabs.captureVisibleTab).toHaveBeenCalledTimes(1);
    expect(
      fixture.chrome.tabs.sendMessage.mock.calls.map(
        ([, message]: any[]) => message.type,
      ),
    ).toContain("vera.capture.page-restore");
  });

  it("preserves quote geometry and captures both views", async () => {
    const fixture = createFixture();
    await loadWorker(fixture.chrome);

    const start = await startWeb(fixture, "quote");
    const draft = await webUpload(fixture, start);

    expect(fixture.chrome.tabs.captureVisibleTab).toHaveBeenCalledTimes(2);
    expect(draft.quote.text).toBe("Selected words");
    expect(draft.quote.surroundingWords).toEqual({
      before: "before",
      after: "after",
    });
    expect(draft.quote.highlight.rectangles).toHaveLength(1);
  }, 10_000);

  it("keeps a clean quote passage and restores selection when the extra top screenshot fails", async () => {
    const fixture = createFixture({
      onContent: (_tab, message) => {
        if (message.type === "vera.capture.top-next") {
          return {
            ok: true,
            value: {
              delta: 360,
              rect: { left: 0, top: 0, right: 800, bottom: 600 },
              viewport: { width: 800, height: 600 },
            },
          };
        }
      },
    });
    fixture.chrome.tabs.captureVisibleTab
      .mockResolvedValueOnce(PNG_DATA_URL)
      .mockRejectedValueOnce(new Error("second screenshot unavailable"))
      .mockResolvedValueOnce(PNG_DATA_URL);
    await loadWorker(fixture.chrome);

    const start = await startWeb(fixture, "quote");
    expect(start.ok).toBe(true);
    const draft = await webUpload(fixture, start);
    const messages = fixture.chrome.tabs.sendMessage.mock.calls.map(
      ([, message]: any[]) => message.type,
    );
    expect(fixture.chrome.tabs.captureVisibleTab).toHaveBeenCalledTimes(3);
    expect(messages.indexOf("vera.capture.top-next")).toBeLessThan(
      messages.indexOf("vera.capture.scroll-selection"),
    );
    expect(messages.at(-1)).toBe("vera.capture.restore");
    expect(draft.top).toMatchObject({ width: 2, height: 3 });
    expect(draft.passage).toMatchObject({ width: 2, height: 3 });
    expect(draft.quote.highlight.rectangles).toEqual([
      { x: 0, y: 0, width: 0.5, height: 1 / 3 },
    ]);
  }, 10_000);

  it.each(["decode fails", "restore fails"])(
    "keeps the first page-top image when %s and only decodes after restoration",
    async (failure) => {
      const capture = Buffer.from(PNG);
      capture.writeUInt32BE(800, 16);
      capture.writeUInt32BE(600, 20);
      const first = capture.toString("base64");
      const second = Buffer.concat([capture, Buffer.from([1])]).toString(
        "base64",
      );
      const events: string[] = [];
      const decode = vi.fn(async () => {
        events.push("decode");
        throw new Error("bitmap unavailable");
      });
      vi.stubGlobal("createImageBitmap", decode);

      const fixture = createFixture({
        onContent: (_tab, message) => {
          if (message.type === "vera.capture.top-next") {
            return {
              ok: true,
              value: {
                delta: 360,
                rect: { left: 0, top: 0, right: 800, bottom: 600 },
                viewport: { width: 800, height: 600 },
              },
            };
          }
          if (message.type === "vera.capture.page-restore") {
            events.push("restore requested");
            return Promise.resolve().then(() => {
              if (failure === "restore fails")
                return { ok: false, error: "original scroll unavailable" };
              events.push("restored");
              return { ok: true, value: identity() };
            });
          }
        },
      });
      fixture.chrome.tabs.captureVisibleTab
        .mockResolvedValueOnce(PNG_DATA_URL)
        .mockResolvedValueOnce(`data:image/png;base64,${first}`)
        .mockResolvedValueOnce(`data:image/png;base64,${second}`);
      await loadWorker(fixture.chrome);
      const start = await startWeb(fixture, "page");
      const draft = await webUpload(fixture, start);

      expect(fixture.chrome.tabs.captureVisibleTab).toHaveBeenCalledTimes(3);
      expect(draft.top).toEqual({ data: first, width: 800, height: 600 });
      expect(draft.passage).toMatchObject({ width: 2, height: 3 });
      expect(events).toEqual(
        failure === "decode fails"
          ? ["restore requested", "restored", "decode"]
          : ["restore requested"],
      );
    },
    10_000,
  );

  it.each(["Chrome declines capture", "page cannot reach the top"])(
    "can save the quote and passage picture when %s",
    async (reason) => {
      const fixture = createFixture({
        onContent: (_tab, message) => {
          if (
            reason === "page cannot reach the top" &&
            message.type === "vera.capture.scroll-top"
          )
            return { ok: true, value: { atTop: false } };
        },
      });
      if (reason === "Chrome declines capture") {
        fixture.chrome.tabs.captureVisibleTab.mockRejectedValueOnce(
          new Error("capture unavailable"),
        );
      }
      await loadWorker(fixture.chrome);
      const start = await startWeb(fixture, "quote");
      expect(start.ok).toBe(true);
      const draft = await webUpload(fixture, start);
      expect(draft).not.toHaveProperty("top");
      expect(draft.passage).toBeDefined();
      expect(draft.quote.text).toBeTruthy();
    },
  );
  it("rejects a viewport change before attaching a screenshot", async () => {
    let identityCalls = 0;
    const fixture = createFixture({
      onContent: (_tab, message) => {
        if (message.type === "vera.capture.identity") {
          identityCalls += 1;
          const value = identity(source);
          if (identityCalls > 1) value.viewport = { width: 801, height: 600 };
          return { ok: true, value };
        }
      },
    });
    await loadWorker(fixture.chrome);

    const result = await startWeb(fixture, "page");
    await vi.waitFor(() =>
      expect(fakeStores.jobs.get(result.requestId).state).toBe("failed"),
    );
    expect(fakeStores.jobs.get(result.requestId).message).toContain("viewport");
    expect(fixture.chrome.__uploads).toHaveLength(0);
    expect(fixture.chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
  });

  it("uses the right-click target for non-raster captures", async () => {
    const target: Tab = {
      id: 9,
      windowId: 1,
      url: "https://research.example/notes",
      title: "Target tab",
    };
    const fixture = createFixture({ targetTabs: [target] });
    await loadWorker(fixture.chrome);
    fixture.contextMenusOnClicked.dispatch(
      {
        menuItemId: "vera-save-audio",
        tabId: target.id,
        linkUrl: "https://cdn.example/clip.mp3",
      },
      target,
    );
    await vi.waitFor(() =>
      expect(fixture.chrome.windows.create).toHaveBeenCalled(),
    );

    const url = fixture.chrome.windows.create.mock.calls[0][0].url as string;
    const requestId = url.split("#")[1];
    const draft = await runtimeMessage(
      fixture,
      { type: "vera.capture.read", requestId },
      confirmationSender(url, 100),
    );
    expect(draft.kind).toBe("audio");
    expect(draft.pageUrl).toBe(target.url);
  });

  it("defers YouTube playhead sampling until the confirmation checks time", async () => {
    const fixture = createFixture({
      activeTab: {
        ...source,
        url: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
      },
    });
    await loadWorker(fixture.chrome);

    const start = await runtimeMessage(
      fixture,
      { type: "vera.capture.start", kind: "youtube" },
      { url: fixture.chrome.runtime.getURL("popup.html") },
    );
    const draft = await readDraft(fixture, start, 100);
    expect(draft).not.toHaveProperty("playheadMs");
    expect(fixture.chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
    const confirmationUrl = fixture.chrome.windows.create.mock.calls[0][0].url;
    const sampled = await runtimeMessage(
      fixture,
      { type: "vera.capture.youtube-playhead", requestId: start.requestId },
      confirmationSender(confirmationUrl, 100),
    );
    expect(sampled).toEqual({ ok: true, playheadMs: 193001 });
  });

  it("keeps general YouTube capture available when time sampling is refused", async () => {
    const fixture = createFixture({
      activeTab: {
        ...source,
        url: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
      },
      onContent: (_tab, message) => {
        if (message.type === "vera.capture.youtube-playhead") {
          return { ok: true, value: null };
        }
      },
    });
    await loadWorker(fixture.chrome);

    const start = await runtimeMessage(
      fixture,
      { type: "vera.capture.start", kind: "youtube" },
      { url: fixture.chrome.runtime.getURL("popup.html") },
    );
    const draft = await readDraft(fixture, start, 100);
    expect(draft).not.toHaveProperty("playheadMs");
    const confirmationUrl = fixture.chrome.windows.create.mock.calls[0][0].url;
    const sampled = await runtimeMessage(
      fixture,
      { type: "vera.capture.youtube-playhead", requestId: start.requestId },
      confirmationSender(confirmationUrl, 100),
    );
    expect(sampled.ok).toBe(false);
    expect(sampled.error).toContain("unavailable");
  });

  it("leaves general YouTube capture available when Chrome cannot provide a document ID", async () => {
    const fixture = createFixture({
      missingDocumentId: true,
      activeTab: {
        ...source,
        url: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
      },
    });
    await loadWorker(fixture.chrome);
    const start = await runtimeMessage(
      fixture,
      { type: "vera.capture.start", kind: "youtube" },
      { url: fixture.chrome.runtime.getURL("popup.html") },
    );
    expect(start.ok).toBe(true);
    await readDraft(fixture, start, 100);
    const confirmationUrl = fixture.chrome.windows.create.mock.calls[0][0].url;
    const sampled = await runtimeMessage(
      fixture,
      { type: "vera.capture.youtube-playhead", requestId: start.requestId },
      confirmationSender(confirmationUrl, 100),
    );
    expect(sampled.ok).toBe(false);
    expect(sampled.error).toContain("unavailable");
  });

  it("restores a YouTube sample binding after worker suspension without raw navigation data", async () => {
    const sessionStore: Record<string, unknown> = {};
    const first = createFixture({
      sessionStore,
      activeTab: {
        ...source,
        url: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
      },
    });
    await loadWorker(first.chrome);
    first.tabsOnActivated.dispatch({
      windowId: source.windowId,
      tabId: source.id,
    });
    const start = await runtimeMessage(
      first,
      { type: "vera.capture.start", kind: "youtube" },
      { url: first.chrome.runtime.getURL("popup.html") },
    );
    const confirmation =
      await first.chrome.windows.create.mock.results.at(-1)?.value;
    expect(await readDraft(first, start, 100)).toMatchObject({
      title: source.title,
    });
    const saved = Object.values(sessionStore)[0] as Record<string, any>;
    expect(saved.sampleContext.navigationKey).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain("authToken");

    const second = createFixture({
      sessionStore,
      activeTab: {
        ...source,
        url: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
      },
    });
    await loadWorker(second.chrome);
    expect(
      await runtimeMessage(
        second,
        { type: "vera.capture.read", requestId: start.requestId },
        confirmationSender(confirmation.tabs[0].url, 100),
      ),
    ).toMatchObject({ title: source.title });
    const sampled = await runtimeMessage(
      second,
      { type: "vera.capture.youtube-playhead", requestId: start.requestId },
      confirmationSender(confirmation.tabs[0].url, 100),
    );
    expect(sampled).toEqual({ ok: true, playheadMs: 193001 });
  });

  it("returns an explicit CORS failure and binds a confirmation tab that races creation", async () => {
    const fixture = createFixture({
      unknownConfirmationTab: true,
      onContent: (_tab, message) => {
        if (message.type === "vera.capture.still") {
          return {
            ok: true,
            value: {
              pageUrl: source.url,
              url: "https://images.example/kept.png",
              title: "Fixture image",
              error:
                "The image could not be copied from this page because CORS or network access was blocked",
            },
          };
        }
      },
    });
    await loadWorker(fixture.chrome);
    const failed = await runtimeMessage(
      fixture,
      { type: "vera.capture.start", kind: "still" },
      { url: fixture.chrome.runtime.getURL("popup.html") },
    );
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("CORS");

    const target = source;
    fixture.contextMenusOnClicked.dispatch(
      {
        menuItemId: "vera-save-audio",
        tabId: target.id,
        linkUrl: "https://cdn.example/clip.mp3",
      },
      target,
    );
    await vi.waitFor(() =>
      expect(fixture.chrome.windows.create).toHaveBeenCalled(),
    );
    const url = fixture.chrome.windows.create.mock.calls[0][0].url as string;
    const requestId = url.split("#")[1];
    const capture = await runtimeMessage(
      fixture,
      { type: "vera.capture.read", requestId },
      confirmationSender(url, 222),
    );
    expect(capture.kind).toBe("audio");
    expect(fixture.chrome.action.setBadgeText).toHaveBeenCalled();
  });
});

it("repairs only the original web capture, including after reopening it in a new tab", async () => {
  let reloaded = false;
  const fixture = createFixture({
    onContent: (tab, message) => {
      if (!reloaded) return;
      const value = { ...identity(tab), navigationKey: "fixture-reloaded" };
      if (message.type === "vera.capture.identity") return { ok: true, value };
      if (message.type === "vera.capture.page")
        return {
          ok: true,
          value: {
            ...value,
            metadata: { title: tab.title ?? "Fixture" },
            articleText: "Article text only",
          },
        };
    },
  });
  fixture.chrome.tabs.captureVisibleTab.mockRejectedValueOnce(
    new Error("missing picture"),
  );
  await loadWorker(fixture.chrome);
  const start = await startWeb(fixture, "page");
  await webUpload(fixture, start);
  expect(fakeStores.jobs.get(start.requestId).state).toBe("failed");
  const message = { type: "vera.capture.retry", saveId: start.requestId };
  expect(
    await runtimeMessage(fixture, message, { url: source.url }),
  ).toMatchObject({ ok: false });
  const sender = { url: fixture.chrome.runtime.getURL("popup.html") };
  fixture.setActiveTab({
    ...source,
    id: 8,
    url: "https://example.test/different",
  });
  fixture.chrome.tabs.captureVisibleTab.mockClear();
  expect(await runtimeMessage(fixture, message, sender)).toMatchObject({
    ok: false,
  });
  expect(fixture.chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
  const reopened = { ...source, id: 8 };
  fixture.tabsById.set(reopened.id, reopened);
  fixture.setActiveTab(reopened);
  reloaded = true;
  const options = { url: fixture.chrome.runtime.getURL("options.html") };
  expect(
    await runtimeMessage(
      fixture,
      { type: "vera.capture.recoverable" },
      options,
    ),
  ).toMatchObject({
    ok: true,
    saves: [{ id: start.requestId, state: "failed", needsSource: true }],
  });
  expect(
    await runtimeMessage(fixture, { ...message, detached: true }, options),
  ).toMatchObject({ ok: false });
  expect(await runtimeMessage(fixture, message, sender)).toMatchObject({
    ok: true,
  });
  await vi.waitFor(
    () => expect(fakeStores.jobs.get(start.requestId).state).toBe("saved"),
    { timeout: 5000 },
  );
  expect(fixture.chrome.__uploads[1]).toMatchObject({
    repairCaptureId: start.requestId,
    kind: "page",
  });
  expect(fixture.chrome.windows.create).not.toHaveBeenCalled();
});

it("retains a failed action through worker restart but refuses another tab and clears a successful retry", async () => {
  const sessionStore: Record<string, unknown> = {};
  const first = createFixture({
    sessionStore,
    onContent: (_tab, message) => {
      if (message.type === "vera.capture.still")
        return { ok: true, value: { error: "The image could not be copied" } };
    },
  });
  await loadWorker(first.chrome);
  const popup = { url: first.chrome.runtime.getURL("popup.html") };
  expect(
    await runtimeMessage(
      first,
      { type: "vera.capture.start", kind: "still" },
      popup,
    ),
  ).toMatchObject({ ok: false });
  expect(JSON.stringify(sessionStore)).not.toContain("authToken");
  const second = createFixture({ sessionStore });
  await loadWorker(second.chrome);
  expect(
    await runtimeMessage(second, { type: "vera.capture.status" }, popup),
  ).toMatchObject({ retryable: true });
  second.setActiveTab({ ...source, id: 8 });
  expect(
    await runtimeMessage(second, { type: "vera.capture.retry" }, popup),
  ).toMatchObject({ ok: false });
  expect(second.chrome.windows.create).not.toHaveBeenCalled();
  second.setActiveTab({ ...source, url: "https://example.test/other" });
  second.chrome.tabs.get.mockClear();
  expect(
    await runtimeMessage(second, { type: "vera.capture.retry" }, popup),
  ).toMatchObject({ ok: false });
  expect(second.chrome.tabs.get).not.toHaveBeenCalled();
  second.setActiveTab(source);
  second.chrome.storage.local.get.mockImplementation(async (key: string) =>
    key === "connection"
      ? { connection: { origin: "https://vera.example", key: "different" } }
      : {},
  );
  expect(
    await runtimeMessage(second, { type: "vera.capture.retry" }, popup),
  ).toMatchObject({ ok: false });
  expect(second.chrome.windows.create).not.toHaveBeenCalled();
  second.chrome.storage.local.get.mockImplementation(async () => ({}));
  expect(
    await runtimeMessage(second, { type: "vera.capture.retry" }, popup),
  ).toMatchObject({ ok: true });
  expect(second.chrome.windows.create).toHaveBeenCalledOnce();
  expect(
    await runtimeMessage(second, { type: "vera.capture.status" }, popup),
  ).toMatchObject({ retryable: false });
});

it("reads and saves the tab in the toolbar menu's own window, not the last window in front", async () => {
  const fixture = createFixture();
  await loadWorker(fixture.chrome);
  const popup = { url: fixture.chrome.runtime.getURL("popup.html") };
  connectWeb(fixture);
  const state = await runtimeMessage(
    fixture,
    { type: "vera.capture.toolbar-state", windowId: 42 },
    popup,
  );
  expect(fixture.chrome.tabs.query.mock.calls[0]).toEqual([
    { active: true, windowId: 42 },
  ]);
  fixture.chrome.tabs.query.mockClear();
  const start = await runtimeMessage(
    fixture,
    {
      type: "vera.capture.start",
      kind: "page",
      windowId: 42,
      tabId: state.tabId,
      urlDigest: state.urlDigest,
      projectId: webProject,
    },
    popup,
  );
  expect(start.ok).toBe(true);
  // The save is stored first; the page is read right after.
  await webUpload(fixture, start);
  expect(fixture.chrome.tabs.query.mock.calls[0]).toEqual([
    { active: true, windowId: 42 },
  ]);
});

it("names the right-click actions as the menu's buttons do", async () => {
  const fixture = createFixture();
  await loadWorker(fixture.chrome);
  const { create, removeAll } = fixture.chrome.contextMenus;
  create.mockClear();
  removeAll.mock.calls.at(-1)?.[0]?.();
  expect(
    new Set(create.mock.calls.map(([{ title }]: [{ title: string }]) => title)),
  ).toEqual(
    new Set([
      "Log quote",
      "Save page",
      "Save still",
      "Save audio",
      "Save this moment",
      "Save whole video",
    ]),
  );
});

it("clears the warning badge once the failure has been seen", async () => {
  const fixture = createFixture();
  await loadWorker(fixture.chrome);
  fixture.chrome.action.setBadgeText.mockClear();
  await runtimeMessage(
    fixture,
    { type: "vera.capture.status" },
    { url: fixture.chrome.runtime.getURL("popup.html") },
  );
  expect(fixture.chrome.action.setBadgeText).toHaveBeenCalledWith({ text: "" });
});

it("starts a quote from its shortcut on a page that is already saved or not", async () => {
  const fixture = createFixture();
  await loadWorker(fixture.chrome);
  connectWeb(fixture);
  fixture.chrome.commands.onCommand.dispatch("log-quote");
  expect(await webUpload(fixture)).toMatchObject({ kind: "quote" });
  expect(fixture.chrome.tabs.sendMessage).toHaveBeenCalledWith(source.id, {
    type: "vera.capture.prepare-quote",
  });
});

it("clears the previous global shortcut error when a later toolbar save succeeds", async () => {
  const fixture = createFixture();
  await loadWorker(fixture.chrome);
  const popup = { url: fixture.chrome.runtime.getURL("popup.html") };
  fixture.chrome.commands.onCommand.dispatch("save-page");
  await vi.waitFor(() =>
    expect(fixture.chrome.storage.local.set).toHaveBeenCalledWith({
      veraCaptureStatus: expect.objectContaining({ ok: false }),
    }),
  );
  connectWeb(fixture);
  const start = await startWeb(fixture, "page");
  await webUpload(fixture, start);
  await vi.waitFor(() =>
    expect(fixture.chrome.storage.local.set).toHaveBeenCalledWith({
      veraCaptureStatus: expect.objectContaining({ ok: true }),
    }),
  );
  expect(
    await runtimeMessage(fixture, { type: "vera.capture.status" }, popup),
  ).toMatchObject({ ok: true, status: { ok: true } });
});

it("a save finishing in the background leaves another capture's failure to be read", async () => {
  const fixture = createFixture({
    onContent: (_tab, message) => {
      if (message.type === "vera.capture.still")
        return { ok: true, value: { error: "The image could not be copied" } };
    },
  });
  await loadWorker(fixture.chrome);
  const popup = { url: fixture.chrome.runtime.getURL("popup.html") };
  const start = await startWeb(fixture, "page");
  expect(
    await runtimeMessage(
      fixture,
      { type: "vera.capture.start", kind: "still" },
      popup,
    ),
  ).toMatchObject({ ok: false });
  await webUpload(fixture, start);
  expect(fakeStores.jobs.get(start.requestId).state).toBe("saved");
  expect(
    await runtimeMessage(fixture, { type: "vera.capture.status" }, popup),
  ).toMatchObject({ status: { ok: false }, retryable: true });
});

it("warns on every tab when the saved page's own tab is gone, and again after Chrome restarts", async () => {
  let fixture!: ReturnType<typeof createFixture>;
  fixture = createFixture({
    onContent: (tab, message) => {
      if (message.type !== "vera.capture.page") return undefined;
      fixture.tabsById.delete(tab.id);
      throw new Error("No tab with id");
    },
  });
  await loadWorker(fixture.chrome);
  const start = await startWeb(fixture, "page");
  const warned = () =>
    expect(fixture.chrome.action.setBadgeText).toHaveBeenCalledWith({
      text: "!",
    });
  await vi.waitFor(warned);
  expect(fakeStores.jobs.get(start.requestId).state).toBe("failed");

  fixture.chrome.action.setBadgeText.mockClear();
  fixture.chrome.runtime.onStartup.dispatchAll();
  await vi.waitFor(warned);

  // Settings can remove it for good; a web page or the menu can't.
  const remove = { type: "vera.capture.remove", saveId: start.requestId };
  for (const url of [source.url, fixture.chrome.runtime.getURL("popup.html")])
    expect(await runtimeMessage(fixture, remove, { url })).toEqual({
      ok: false,
    });
  expect(
    await runtimeMessage(fixture, remove, {
      url: fixture.chrome.runtime.getURL("options.html"),
    }),
  ).toEqual({ ok: true });
  expect(fakeStores.jobs.size).toBe(0);
});

it("keeps a menu save and its note when the reader switches tabs before VERA answers", async () => {
  const fixture = createFixture();
  await loadWorker(fixture.chrome);
  connectWeb(fixture);
  const sender = { url: fixture.chrome.runtime.getURL("popup.html") };
  const state = await runtimeMessage(
    fixture,
    { type: "vera.capture.toolbar-state" },
    sender,
  );
  const started = runtimeMessage(
    fixture,
    {
      type: "vera.capture.start",
      kind: "page",
      tabId: state.tabId,
      urlDigest: state.urlDigest,
      url: state.url,
      projectId: webProject,
      notes: "Why I need this",
      topics: ["History"],
    },
    sender,
  );
  // Chrome closes the menu here, and what was typed in it is gone.
  fixture.setActiveTab({ ...source, id: 8, url: "https://example.test/other" });
  const { ok, requestId } = await started;
  expect(ok).toBe(true);
  await vi.waitFor(() =>
    expect(fakeStores.jobs.get(requestId).state).toBe("failed"),
  );
  expect(fakeStores.jobs.get(requestId)).toMatchObject({
    notes: "Why I need this",
    topics: ["History"],
    sourceUrl: "https://example.test/article?story=7",
  });
  expect(fixture.chrome.__uploads).toHaveLength(0);
  expect(fixture.chrome.tabs.captureVisibleTab).not.toHaveBeenCalled();
  // Back on the page, Try again sends it once, note included.
  fixture.setActiveTab(source);
  expect(
    await runtimeMessage(
      fixture,
      { type: "vera.capture.retry", saveId: requestId },
      sender,
    ),
  ).toMatchObject({ ok: true });
  await vi.waitFor(
    () => expect(fakeStores.jobs.get(requestId).state).toBe("saved"),
    { timeout: 5000 },
  );
  expect(fixture.chrome.__uploads).toHaveLength(1);
  expect(fixture.chrome.__uploads[0]).toMatchObject({
    notes: "Why I need this",
    topics: ["History"],
  });
});

it("remembers which words were highlighted when a shortcut saves the page", async () => {
  const fixture = createFixture({ toolbarSelection: "Exact words" });
  await loadWorker(fixture.chrome);
  connectWeb(fixture);
  fixture.chrome.commands.onCommand.dispatch("save-page");
  expect(await webUpload(fixture)).toMatchObject({ kind: "page" });
  expect([...fakeStores.jobs.values()][0]).toMatchObject({
    kind: "page",
    highlighted: "Exact words",
  });
  const state = await runtimeMessage(
    fixture,
    { type: "vera.capture.toolbar-state" },
    { url: fixture.chrome.runtime.getURL("popup.html") },
  );
  expect(state.save.highlighted).toBe(state.selection);
});

it.each([
  { action: "close", pageNote: "", note: "Why I saved it" },
  { action: "quote", pageNote: "", note: "Why these words matter" },
  {
    action: "quote",
    pageNote: "Existing page note",
    note: "A separate quote note",
  },
  { action: "quote", pageNote: "Existing page note", note: "" },
])(
  "routes the note after a shortcut page save when the menu action is $action (page note: '$pageNote', draft: '$note')",
  async ({ action, pageNote, note }) => {
    const fixture = createFixture({ toolbarSelection: "Selected words" });
    await loadWorker(fixture.chrome);
    connectWeb(fixture);
    fixture.chrome.commands.onCommand.dispatch("save-page");
    expect(await webUpload(fixture)).toMatchObject({ kind: "page" });
    const sender = { url: fixture.chrome.runtime.getURL("popup.html") };
    const state = await runtimeMessage(
      fixture,
      { type: "vera.capture.toolbar-state", windowId: 1 },
      sender,
    );
    expect(state.save.highlighted).toBe(state.selection);
    const saveId = state.save.id;
    if (pageNote) {
      expect(
        await runtimeMessage(
          fixture,
          {
            type: "vera.capture.annotation",
            saveId,
            windowId: 1,
            notes: pageNote,
          },
          sender,
        ),
      ).toMatchObject({ ok: true });
      await vi.waitFor(() =>
        expect(fakeStores.jobs.get(saveId).confirmedNote).toBe(pageNote),
      );
    }
    vi.mocked(fetch).mockClear();
    const port = {
      name: "vera.capture.page-draft",
      sender,
      onMessage: event(),
      onDisconnect: event(),
      postMessage: vi.fn(),
    };
    fixture.chrome.runtime.onConnect.dispatch(port);
    const fields = {
      saveId,
      tabId: state.tabId,
      urlDigest: state.urlDigest,
      notes: note,
      topics: ["History"],
    };
    port.onMessage.dispatch({ ...fields, type: "draft" });
    if (action === "close") {
      port.onDisconnect.dispatch();
      await vi.waitFor(() =>
        expect(fakeStores.jobs.get(saveId)).toMatchObject({
          notes: note,
          confirmedNote: note,
          topics: ["History"],
        }),
      );
      expect(fixture.chrome.__uploads).toHaveLength(1);
    } else {
      port.onMessage.dispatch({
        ...fields,
        type: "quote",
        projectId: webProject,
        url: state.url,
        selection: state.selection,
      });
      await vi.waitFor(() =>
        expect(port.postMessage).toHaveBeenCalledWith(
          expect.objectContaining({ ok: true }),
        ),
      );
      port.onDisconnect.dispatch();
      const [{ requestId }] = port.postMessage.mock.calls[0]!;
      await webUpload(fixture, { requestId });
      const quote = fixture.chrome.__uploads.find(
        (entry: { kind: string }) => entry.kind === "quote",
      );
      expect(quote).toMatchObject({ kind: "quote", topics: ["History"] });
      expect(quote.notes ?? "").toBe(note);
      expect(fakeStores.jobs.get(saveId).notes).toBe(pageNote);
      expect(
        vi
          .mocked(fetch)
          .mock.calls.some(([url]) => String(url).endsWith("/annotation")),
      ).toBe(false);
    }
  },
);
