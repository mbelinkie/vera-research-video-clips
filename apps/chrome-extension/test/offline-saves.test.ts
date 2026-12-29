import { describe, expect, it, vi } from "vitest";
// @ts-expect-error Extension JavaScript runs directly in Chrome.
import { pendingSaves, saves } from "../src/offline-saves.mjs";

// @ts-expect-error Extension JavaScript runs directly in Chrome.
import { gateway, isTemporary } from "../connect.js";
import { sendPage } from "../src/held-page.mjs";

const original = {
  origin: "https://vera.test",
  key: "secret",
  accountId: "alice",
};
const savedAt = "2026-12-01T10:00:00.000Z";
function fixture() {
  const entries = new Map<string, any>();
  const store = {
    all: async () =>
      [...entries.values()].map((entry) => structuredClone(entry)),
    put: vi.fn(async (entry: any) => {
      entries.set(entry.id, structuredClone(entry));
    }),
    putMany: vi.fn(async (values: any[]) => {
      for (const entry of values) entries.set(entry.id, structuredClone(entry));
    }),
    remove: vi.fn(async (id: string) => {
      entries.delete(id);
    }),
  };
  let paired = original;
  let time = savedAt;
  const send = vi.fn(async (..._args: any[]) => ({ captureId: "receipt" }));
  const deps = {
    store,
    lock: (work: () => Promise<unknown>) => work(),
    current: async () => paired,
    verify: async () => paired,
    send,
    now: () => time,
  };
  return {
    store,
    entries,
    deps,
    send,
    queue: pendingSaves(deps),
    restart: () => pendingSaves(deps),
    time: (value: string) => {
      time = value;
    },
    pair: (value: typeof original) => {
      paired = value;
    },
  };
}

describe("durable extension saves", () => {
  it.each([
    [
      "quote",
      {
        kind: "quote",
        quote: { text: "words", highlight: {} },
        passage: "pixels",
        notes: "notes",
        topics: ["topic"],
      },
    ],
    ["page", { kind: "page", top: "pixels", notes: "notes" }],
    ["still", { kind: "still", data: "pixels", credit: "credit" }],
    ["audio", { kind: "audio", url: "https://example.test/audio" }],
    [
      "youtube",
      {
        kind: "youtube",
        youtubeDetails: { kind: "moment", timecodeMs: 123, note: "note" },
      },
    ],
    [
      "youtube",
      {
        kind: "youtube",
        youtubeDetails: { kind: "author-reason", topics: ["topic"] },
      },
    ],
    ["pdf", { url: "https://example.test/paper.pdf", topics: ["topic"] }],
  ])(
    "retains and replays the exact %s intent after restart",
    async (kind, payload) => {
      const f = fixture();
      const body = { requestId: "stable", ...payload };
      f.send.mockRejectedValueOnce({ temporary: true });
      expect(
        await f.queue.submit(original, "project", "Project", body, kind),
      ).toMatchObject({ queued: true });
      expect(await f.queue.list()).toEqual([
        expect.objectContaining({ body, savedAt, accountId: "alice" }),
      ]);
      expect(JSON.stringify(await f.queue.list())).not.toContain("secret");
      await f.restart().replay();
      expect(f.send).toHaveBeenCalledTimes(2);
      expect(f.send.mock.calls[0]).toEqual(f.send.mock.calls[1]);
      expect(f.send.mock.calls[1]?.[2]).toEqual({
        ...body,
        offlineSave: { accountId: "alice", savedAt },
      });
      expect(f.send.mock.calls[1]?.[1]).toBe(
        "projects/project/" + (kind === "pdf" ? "pdf" : "captures"),
      );
      expect(await f.queue.list()).toEqual([]);
      await f.restart().replay();
      expect(f.send).toHaveBeenCalledTimes(2);
    },
  );

  it("keeps text and removes picture-dependent coordinates only after quota rejection", async () => {
    const f = fixture();
    f.store.put.mockRejectedValueOnce(
      new DOMException("Full", "QuotaExceededError"),
    );
    const body = {
      kind: "quote",
      requestId: "stable",
      quote: { text: "words", highlight: {} },
      passage: "pixels",
      notes: "note",
      topics: ["topic"],
    };
    await f.queue.submit({ ...original, offline: true }, "p", "P", body);
    expect(await f.queue.list()).toEqual([
      expect.objectContaining({
        picturesDropped: true,
        body: {
          kind: "quote",
          requestId: "stable",
          quote: { text: "words" },
          notes: "note",
          topics: ["topic"],
        },
      }),
    ]);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("retains still words without claiming that discarded pixels were saved", async () => {
    const f = fixture();
    f.store.put.mockRejectedValueOnce(
      new DOMException("Full", "QuotaExceededError"),
    );
    const body = {
      kind: "still",
      requestId: "stable",
      data: "pixels",
      title: "Original title",
      altText: "Caption",
      topics: ["topic"],
    };
    expect(await f.queue.submit(original, "p", "P", body)).toMatchObject({
      queued: true,
      problem: "picture",
    });
    expect(await f.queue.list()).toEqual([
      expect.objectContaining({
        problem: "picture",
        body: {
          kind: "still",
          requestId: "stable",
          title: "Original title",
          altText: "Caption",
          topics: ["topic"],
        },
      }),
    ]);
    await f.restart().replay();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("keeps the original live whole-page refusal distinct from a delayed project refusal", async () => {
    const f = fixture();
    f.send.mockRejectedValueOnce({ status: 422 });
    await expect(
      f.queue.submitWholePage(original, "p", "stable", { words: [] }),
    ).rejects.toMatchObject({ status: 422 });
    expect(await f.queue.list()).toEqual([]);
    f.send.mockRejectedValueOnce({ status: 404 });
    expect(
      await f.queue.submitWholePage(original, "p", "stable", { words: [] }),
    ).toMatchObject({ queued: true, problem: "project" });
    const [legacy] = await f.queue.list();
    await expect(f.queue.move(legacy.id, "new", "New")).rejects.toThrow(
      "original account",
    );
    expect(await f.queue.list()).toHaveLength(1);
  });

  it("moves a retained whole page together with the parent capture", async () => {
    const f = fixture();
    await f.queue.submit({ ...original, offline: true }, "p", "P", {
      kind: "page",
      requestId: "stable",
    });
    await f.queue.submitWholePage(
      { ...original, offline: true },
      "p",
      "stable",
      { words: ["one"] },
    );
    f.send.mockRejectedValueOnce({ status: 403 });
    await f.restart().replay();
    const [parent] = (await f.queue.list()).filter(
      (entry: any) => !entry.wholePage,
    );
    await f.queue.move(parent.id, "new", "New");
    await f.restart().replay();
    expect(f.send.mock.calls.map((args: any[]) => args[1])).toEqual([
      "projects/p/captures",
      "projects/new/captures",
      "projects/new/captures/stable/saved-page",
    ]);
    expect(await f.queue.list()).toEqual([]);
  });

  it("moves an orphaned whole page after its quick parent was delivered", async () => {
    const f = fixture();
    const body = {
      kind: "quote",
      requestId: "stable",
      quote: { text: "words", speaker: "Speaker" },
      notes: "note",
      topics: ["topic"],
      passage: "pixels",
    };
    f.send.mockResolvedValueOnce({ captureId: "old-capture" });
    const receipt = await f.queue.submit(
      original,
      "p",
      "P",
      body,
      "quote",
      true,
    );
    expect(await f.queue.list()).toEqual([]);
    const page = {
      words: [{ text: "original words" }],
      strips: [{ data: "pixels" }],
    };
    const childTime = "2026-12-01T10:01:00.000Z";
    f.time(childTime);
    f.send.mockRejectedValueOnce({ status: 404 });
    await f
      .restart()
      .submitWholePage(
        { ...original, parentIntent: receipt.parentIntent },
        "p",
        "old-capture",
        page,
        false,
      );
    const [entry] = await f.queue.list();
    expect(entry).toMatchObject({
      problem: "project",
      parentIntent: { body, savedAt },
      savedAt: childTime,
    });
    expect(JSON.stringify(entry)).not.toContain(original.key);
    await f.restart().replay();
    expect(f.send).toHaveBeenCalledTimes(2);
    for (const paired of [
      { ...original, accountId: "bob" },
      { ...original, origin: "https://other.test" },
    ]) {
      f.pair(paired);
      await expect(f.restart().move(entry.id, "new", "New")).rejects.toThrow(
        "original account",
      );
      expect(f.send).toHaveBeenCalledTimes(2);
      expect(await f.queue.list()).toEqual([entry]);
    }
    f.pair(original);
    await expect(f.restart().move(entry.id, "p", "P")).rejects.toThrow(
      "original account",
    );
    f.store.putMany.mockRejectedValueOnce(new Error("storage interrupted"));
    await expect(f.restart().move(entry.id, "new", "New")).rejects.toThrow(
      "storage interrupted",
    );
    expect(await f.queue.list()).toEqual([entry]);
    expect(f.send).toHaveBeenCalledTimes(2);
    // An interrupted parent response leaves both intents durable. Replay the
    // parent with its same key before sending the attachment to the new project.
    f.send.mockRejectedValueOnce({ temporary: true });
    await f.restart().move(entry.id, "new", "New");
    expect(await f.queue.list()).toHaveLength(2);
    await f.restart().replay();
    expect(f.send.mock.calls.map((args: any[]) => args[1])).toEqual([
      "projects/p/captures",
      "projects/p/captures/old-capture/saved-page",
      "projects/new/captures",
      "projects/new/captures",
      "projects/new/captures/stable/saved-page",
    ]);
    expect(f.send.mock.calls[2]?.[2]).toEqual(f.send.mock.calls[0]?.[2]);
    expect(f.send.mock.calls[3]).toEqual(f.send.mock.calls[2]);
    expect(f.send.mock.calls[4]?.[2]).toEqual(f.send.mock.calls[1]?.[2]);
    expect(await f.queue.list()).toEqual([]);
    await f.restart().replay();
    expect(f.send).toHaveBeenCalledTimes(5);
  });

  it("does not claim a save that could not be retained", async () => {
    const f = fixture();
    f.store.put.mockRejectedValue(
      new DOMException("Full", "QuotaExceededError"),
    );
    await expect(
      f.queue.submit(original, "p", "P", {
        kind: "quote",
        requestId: "stable",
        quote: { text: "words" },
      }),
    ).rejects.toThrow("Full");
    expect(f.send).not.toHaveBeenCalled();
  });

  it("does not transmit to another account or server and resumes after reconnect", async () => {
    const f = fixture();
    await f.queue.submit({ ...original, expired: true }, "p", "P", {
      kind: "page",
      requestId: "stable",
    });
    f.pair({ ...original, accountId: "bob" });
    await f.restart().replay();
    f.pair({ ...original, origin: "https://other.test" });
    await f.restart().replay();
    expect(f.send).not.toHaveBeenCalled();
    f.pair({ ...original, key: "renewed" });
    await f.restart().replay();
    expect(f.send).toHaveBeenCalledExactlyOnceWith(
      original.origin,
      "projects/p/captures",
      expect.objectContaining({ offlineSave: { accountId: "alice", savedAt } }),
      "renewed",
    );
    expect(await f.queue.list()).toEqual([]);
  });

  it("retains a refused project until the original author explicitly chooses another", async () => {
    const f = fixture();
    await f.queue.submit({ ...original, offline: true }, "p", "P", {
      kind: "page",
      requestId: "stable",
    });
    f.send.mockRejectedValueOnce({ status: 403 });
    await f.restart().replay();
    const [entry] = await f.queue.list();
    expect(entry.problem).toBe("project");
    await f.restart().replay();
    expect(f.send).toHaveBeenCalledTimes(1);
    await f.queue.move(entry.id, "new", "New");
    expect(f.send.mock.calls[1]?.[1]).toBe("projects/new/captures");
    expect(f.send.mock.calls[1]?.[2]).toEqual(f.send.mock.calls[0]?.[2]);
    expect(await f.queue.list()).toEqual([]);
  });

  // VERA answers 422 when YouTube, or the site a file is on, can't be reached
  // just now. Nothing about the save is wrong, so it must still arrive alone.
  it.each([
    ["youtube", { kind: "youtube", youtubeDetails: { kind: "general" } }],
    ["audio", { kind: "audio", url: "https://example.test/audio" }],
    ["pdf", { url: "https://example.test/paper.pdf" }],
  ])(
    "sends a waiting %s by itself after VERA could not look it up at first",
    async (kind, payload) => {
      const f = fixture();
      await f.queue.submit(
        { ...original, offline: true },
        "p",
        "P",
        { requestId: "stable", ...payload },
        kind,
      );
      f.send.mockRejectedValueOnce({ status: 422 });
      await f.restart().replay();
      expect(await f.queue.list()).toHaveLength(1);
      // Not again at once: a lookup that keeps failing isn't asked every minute.
      await f.restart().replay();
      expect(f.send).toHaveBeenCalledTimes(1);
      f.time("2026-12-01T11:00:00.000Z");
      await f.restart().replay();
      expect(f.send).toHaveBeenCalledTimes(2);
      expect(f.send.mock.calls[1]).toEqual(f.send.mock.calls[0]);
      expect(await f.queue.list()).toEqual([]);
    },
  );

  it("keeps a new save before waiting for older ones that are still being sent", async () => {
    const f = fixture();
    // Another context holds the lock, and this window closes before its turn.
    const queue = pendingSaves({
      ...f.deps,
      lock: () => new Promise(() => {}),
    });
    const body = { kind: "page", requestId: "stable", notes: "note" };
    void queue.submit(original, "p", "P", body);
    await vi.waitFor(async () =>
      expect(await f.queue.list()).toEqual([
        expect.objectContaining({ body, savedAt }),
      ]),
    );
    await f.restart().replay();
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(await f.queue.list()).toEqual([]);
  });

  it("does not carry one project's Why version into the project chosen instead", async () => {
    const f = fixture();
    const youtubeDetails = {
      kind: "author-reason",
      reason: "My why",
      expectedReasonVersion: 2,
    };
    await f.queue.submit({ ...original, offline: true }, "p", "P", {
      kind: "youtube",
      requestId: "stable",
      youtubeDetails,
    });
    f.send.mockRejectedValueOnce({ status: 403 });
    await f.restart().replay();
    const [entry] = await f.queue.list();
    await f.queue.move(entry.id, "new", "New");
    expect(f.send.mock.calls[1]?.[2]).toMatchObject({
      requestId: "stable",
      youtubeDetails: { ...youtubeDetails, expectedReasonVersion: 0 },
    });
  });

  it("replays an identical request after a remote commit and local deletion failure", async () => {
    const f = fixture();
    f.store.remove.mockRejectedValueOnce(new Error("storage interrupted"));
    await f.queue.submit(original, "p", "P", {
      kind: "page",
      requestId: "stable",
    });
    expect(await f.queue.list()).toHaveLength(1);
    await f.restart().replay();
    expect(f.send.mock.calls[0]).toEqual(f.send.mock.calls[1]);
    expect(await f.queue.list()).toEqual([]);
  });
});

it("uses the durable whole-page path for live and closed windows", async () => {
  const submit = vi
    .spyOn(saves, "submitWholePage")
    .mockResolvedValue({ queued: true });
  try {
    const paired = { ...original, projectId: "project", captureId: "stable" };
    const page = { words: ["one"] };
    await expect(sendPage(paired, page)).resolves.toEqual({ queued: true });
    await expect(
      sendPage(paired, page, { foreground: false }),
    ).resolves.toEqual({ queued: true });
    expect(submit.mock.calls).toEqual([
      [paired, "project", "stable", page, true],
      [paired, "project", "stable", page, false],
    ]);
  } finally {
    submit.mockRestore();
  }
});

it("keeps the whole-page words locally if its picture exceeds quota", async () => {
  const f = fixture();
  f.store.put.mockRejectedValueOnce(
    new DOMException("Full", "QuotaExceededError"),
  );
  const page = {
    words: [{ text: "original words" }],
    strips: [{ data: "pixels" }],
  };
  const parent = {
    body: {
      kind: "page",
      requestId: "stable",
      top: "quick pixels",
      notes: "parent note",
    },
    savedAt,
  };
  expect(
    await f.queue.submitWholePage(
      { ...original, parentIntent: parent },
      "p",
      "stable",
      page,
    ),
  ).toEqual({
    queued: true,
    problem: "picture",
  });
  expect(await f.queue.list()).toEqual([
    expect.objectContaining({
      wholePage: true,
      problem: "picture",
      body: { captureId: "stable", page: { words: page.words } },
      parentIntent: {
        body: { kind: "page", requestId: "stable", notes: "parent note" },
        savedAt,
      },
    }),
  ]);
  await f.restart().replay();
  expect(f.send).not.toHaveBeenCalled();
});

it("never transmits a quota-reduced child after its parent is moved", async () => {
  const f = fixture();
  await f.queue.submit({ ...original, offline: true }, "p", "P", {
    kind: "page",
    requestId: "stable",
  });
  f.store.put.mockRejectedValueOnce(
    new DOMException("Full", "QuotaExceededError"),
  );
  await f.queue.submitWholePage(original, "p", "stable", {
    words: [{ text: "words" }],
    strips: [{ data: "pixels" }],
  });
  f.send.mockRejectedValueOnce({ status: 403 });
  await f.restart().replay();
  const parent = (await f.queue.list()).find((entry: any) => !entry.wholePage);
  await f.queue.move(parent.id, "new", "New");
  await f.restart().replay();
  expect(f.send.mock.calls.map((args: any[]) => args[1])).toEqual([
    "projects/p/captures",
    "projects/new/captures",
  ]);
  expect(await f.queue.list()).toEqual([
    expect.objectContaining({
      projectId: "new",
      wholePage: true,
      problem: "picture",
    }),
  ]);
});

describe("a website that is too slow, while VERA answers (#948)", () => {
  const pdf = { requestId: "stable", url: "https://example.test/paper.pdf" };
  const slow = () => ({ status: 504, slowSite: true });

  it("tells it apart from VERA being unreachable", async () => {
    const answer = async (body: string, status: number, path: string) => {
      vi.stubGlobal("fetch", async () => new Response(body, { status }));
      try {
        return await gateway("https://vera.test", path, {}, "key").then(
          () => undefined,
          (error: Error) => error,
        );
      } finally {
        vi.unstubAllGlobals();
      }
    };
    const said = JSON.stringify({
      error: {
        code: "pdf_request_failed",
        message: "The PDF download timed out.",
      },
    });
    const refused = await answer(said, 504, "projects/p/pdf");
    expect(isTemporary(refused)).toBe(false);
    expect(refused?.message).toBe(
      "VERA couldn't open this PDF. Download it, then add the file in Research.",
    );
    // A gateway in front of VERA, when VERA is asleep.
    for (const [body, status] of [
      ["<html>Gateway time-out</html>", 504],
      ["", 504],
      ["{}", 504],
      ["<html>Bad gateway</html>", 502],
      [JSON.stringify({ error: { code: "pilot_updating" } }), 503],
    ] as const)
      expect(isTemporary(await answer(body, status, "projects/p/pdf"))).toBe(
        true,
      );
  });

  it("stops a waiting file until someone tries again", async () => {
    const f = fixture();
    await f.queue.submit({ ...original, offline: true }, "p", "P", pdf, "pdf");
    f.send.mockRejectedValue(slow());
    await f.restart().replay();
    f.time("2026-12-03T10:00:00.000Z");
    await f.restart().replay();
    expect(f.send).toHaveBeenCalledTimes(1);
    const [entry] = await f.queue.list();
    expect(entry).toMatchObject({ problem: "site", body: pdf, savedAt });
    expect(entry.retryAt).toBeUndefined();

    expect(await f.queue.retry(entry.id)).toMatchObject({ problem: "site" });
    await f.restart().replay();
    expect(f.send).toHaveBeenCalledTimes(2);

    // VERA goes away during another try: an ordinary waiting save again.
    f.send.mockReset();
    f.send.mockRejectedValueOnce({ temporary: true });
    expect(await f.queue.retry(entry.id)).toMatchObject({ queued: true });
    await f.restart().replay();
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.send.mock.calls[1]).toEqual(f.send.mock.calls[0]);
    expect(await f.queue.list()).toEqual([]);
  });

  it("lets another account neither send nor hide it, and removes only what is stuck", async () => {
    const f = fixture();
    await f.queue.submit({ ...original, offline: true }, "p", "P", pdf, "pdf");
    const [waiting] = await f.queue.list();
    await expect(f.queue.discard(waiting.id)).rejects.toThrow("changed");
    f.send.mockRejectedValueOnce(slow());
    await f.queue.replay();
    f.pair({ ...original, accountId: "bob" });
    await expect(f.queue.retry(waiting.id)).rejects.toThrow("original account");
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(await f.queue.list()).toHaveLength(1);
    f.pair(original);
    await f.queue.discard(waiting.id);
    expect(await f.queue.list()).toEqual([]);
  });
});
