import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

type FakeElement = {
  hidden: boolean;
  disabled: boolean;
  value: string;
  checked: boolean;
  textContent: string;
  href?: string;
  children: FakeElement[];
  attributes: Record<string, string>;
  setAttribute(name: string, value: string): void;
  selectedOptions: Array<{ text: string }>;
  focus(): void;
  replaceChildren(...children: unknown[]): void;
  add(...children: unknown[]): void;
  append(...children: unknown[]): void;
  onsubmit?: (event: { preventDefault(): void }) => Promise<void>;
  onchange?: () => void;
  oninput?: () => void;
  onclick?: () => void | Promise<void>;
};

function element(): FakeElement {
  return {
    hidden: true,
    disabled: false,
    value: "",
    checked: false,
    textContent: "",
    selectedOptions: [{ text: "Editorial" }],
    focus() {},
    children: [],
    attributes: {},
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
    replaceChildren(...children) {
      this.children = children as FakeElement[];
    },
    add() {},
    append(...children) {
      this.children.push(...(children as FakeElement[]));
    },
  };
}

async function runConfirmation(
  options: {
    draft?: Record<string, unknown>;
    sourceReason?: string | null;
    reviewedReason?: string;
    delayReason?: Promise<void>;
    projects?: Array<{ id: string; name: string }>;
    lookupForProject?: (path: string) => Promise<unknown>;
    captureResponses?: Array<unknown | Error>;
    formStore?: Map<string, string>;
    freshId?: string;
    lastProject?: string;
    topics?: string[];
    sourceTopics?: string[];
    repairPayload?: Record<string, unknown>;
    accountMatches?: (binding: unknown, verified: unknown) => Promise<boolean>;
    accountBinding?: Record<string, unknown>;
    discard?: boolean;
    /** Answers to "is an ad playing?", in turn. */
    ads?: boolean[];
    /** Whether an ad stops each reading of the time, in turn. */
    playheadAds?: boolean[];
    expectedStatus?: string;
  } = {},
) {
  const requestId = "3874ec11-5ba7-4249-8985-e16bbe14dbde";
  const draft = options.draft ?? {
    kind: "youtube",
    requestId,
    url: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
  };
  const paired = { origin: "https://vera.example", key: "fixture" };
  let currentPairing = paired;
  const elements = new Map<string, FakeElement>();
  const captures: unknown[] = [];
  const formStore = options.formStore ?? new Map<string, string>();
  const close = vi.fn();
  const wait = vi.fn();
  const confirm = vi.fn(() => options.discard ?? false);
  const document: any = {
    getElementById: (id: string) => byId(id),
    createElement: () => element(),
  };
  const rememberProject = vi.fn(async () => {});
  const byId = (id: string) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id)!;
  };
  let captureIndex = 0;
  let lookupIndex = 0;
  const gateway = vi.fn(
    async (_origin: string, path: string, body: unknown, _key?: string) => {
      if (path === "projects")
        return (
          options.projects ?? [
            { id: "11111111-1111-4111-8111-111111111111", name: "Editorial" },
          ]
        );
      if (path.endsWith("/capture-topics")) return options.topics ?? [];
      if (path.endsWith("/capture-source")) {
        if (options.lookupForProject) return options.lookupForProject(path);
        return {
          sourceId: "22222222-2222-4222-8222-222222222222",
          quoteCount: 0,
          topics: options.sourceTopics ?? [],
        };
      }
      if (path.endsWith("/youtube-source")) {
        if (options.lookupForProject) return options.lookupForProject(path);
        await options.delayReason;
        const reviewed =
          lookupIndex++ > 0 && options.reviewedReason !== undefined;
        return {
          sourceId: "22222222-2222-4222-8222-222222222222",
          topics: options.sourceTopics ?? [],
          reasonVersion: reviewed ? 2 : options.sourceReason === null ? 0 : 1,
          reason:
            options.sourceReason === null
              ? null
              : {
                  text: reviewed
                    ? options.reviewedReason
                    : (options.sourceReason ?? "Compare this video."),
                  updatedBy: "member-id",
                  updatedByName: "Researcher",
                  updatedAt: "2026-11-20T00:00:00.000Z",
                },
        };
      }
      captures.push(body);
      const response = options.captureResponses?.[captureIndex++];
      if (response instanceof Error) throw response;
      return (
        response ?? {
          batchId: "batch-id",
          status: "queued",
          sourceId: "22222222-2222-4222-8222-222222222222",
          sourcePath:
            "/?projectId=11111111-1111-4111-8111-111111111111&sourceId=22222222-2222-4222-8222-222222222222",
        }
      );
    },
  );
  const sendMessage = vi.fn(async (message: { type: string }) => {
    if (message.type === "vera.capture.read") return { ...draft };
    if (message.type === "vera.capture.repair-pictures")
      return { ok: true, payload: options.repairPayload };
    if (message.type === "vera.capture.youtube-ad")
      return { adPlaying: options.ads?.shift() ?? false };
    if (message.type === "vera.capture.youtube-playhead")
      return options.playheadAds?.shift()
        ? { ok: false, adPlaying: true }
        : { ok: true, playheadMs: 193001 };
    return undefined;
  });
  const script = await readFile(
    new URL("../confirm.js", import.meta.url),
    "utf8",
  );
  await runInNewContext(
    script
      .replace(/^(?:import [\s\S]*?;\s*)+/u, "")
      .replace("void load();\n", "load();\n"),
    {
      document,
      window: { close, confirm },
      setTimeout: wait,
      setInterval: vi.fn(),
      clearInterval: vi.fn(),
      sessionStorage: {
        getItem: (key: string) => formStore.get(key) ?? null,
        setItem: (key: string, value: string) => formStore.set(key, value),
        removeItem: (key: string) => formStore.delete(key),
      },
      location: { hash: "#" + requestId },
      URL,
      URLSearchParams,
      Option: class {},
      crypto: { randomUUID: () => options.freshId ?? "fresh-request-id" },
      chrome: {
        runtime: {
          sendMessage,
          openOptionsPage: vi.fn(),
        },
      },
      connection: async () => currentPairing,
      verifiedConnection: async () => currentPairing,
      captureConnection: async () => currentPairing,
      captureProjects: async () =>
        gateway(currentPairing.origin, "projects", {}, currentPairing.key),
      isTemporary: (error: { temporary?: boolean }) =>
        error?.temporary === true,
      saves: {
        submit: (
          paired: typeof currentPairing,
          projectId: string,
          _name: string,
          body: unknown,
          kind: string,
        ) =>
          gateway(
            paired.origin,
            "projects/" +
              encodeURIComponent(projectId) +
              (kind === "pdf" ? "/pdf" : "/captures"),
            body,
            paired.key,
          ),
      },
      captureBinding: async () => options.accountBinding ?? null,
      sameCaptureAccount: options.accountMatches ?? (async () => true),
      rememberedProject: async (
        _paired: unknown,
        list: Array<{ id: string }>,
      ) =>
        list.some((p) => p.id === options.lastProject)
          ? options.lastProject
          : "",
      rememberProject,
      gateway,
    },
  );
  await vi.waitFor(() =>
    expect(byId("status").textContent).toContain(
      options.expectedStatus ?? "Connected",
    ),
  );
  return {
    byId,
    gateway,
    captures,
    sendMessage,
    requestId,
    formStore,
    close,
    confirm,
    wait,
    press: (key: string, modifiers = {}) =>
      document.onkeydown({ key, preventDefault() {}, ...modifiers }),
    rememberProject,
    replacePairing(next: typeof paired) {
      currentPairing = next;
    },
  };
}

it("prefills and explicitly clears a general YouTube reason", async () => {
  const fixture = await runConfirmation();
  expect(fixture.byId("reason").value).toBe("Compare this video.");
  expect(fixture.gateway).toHaveBeenCalledWith(
    "https://vera.example",
    expect.stringContaining("/youtube-source"),
    {
      url: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
      reasonScope: "author",
    },
    "fixture",
  );
  fixture.byId("reason").value = "";
  fixture.byId("reason").oninput!();
  fixture.byId("project").value = "11111111-1111-4111-8111-111111111111";
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.captures[0]).toEqual({
    kind: "youtube",
    requestId: fixture.requestId,
    url: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
    youtubeDetails: {
      kind: "author-reason",
      reason: "",
      expectedReasonVersion: 1,
    },
  });
});

it("retains the draft but never lists projects or saves after reconnecting another account", async () => {
  const binding = { origin: "https://vera.example", accountId: "original" };
  const accountMatches = vi.fn(async () => false);
  const fixture = await runConfirmation({
    draft: {
      kind: "quote",
      requestId: "3874ec11-5ba7-4249-8985-e16bbe14dbde",
      url: "https://example.test/article",
      metadata: {},
      quote: { text: "Original passage" },
      captureBinding: binding,
    },
    accountBinding: binding,
    accountMatches,
    expectedStatus: "different account",
  });
  expect(accountMatches).toHaveBeenCalledWith(binding, expect.anything());
  expect(fixture.byId("excerpt").textContent).toBe("Original passage");
  expect(fixture.byId("fields").disabled).toBe(true);
  expect(fixture.byId("submit").disabled).toBe(true);
  expect(fixture.gateway).not.toHaveBeenCalled();
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.captures).toEqual([]);

  accountMatches.mockResolvedValue(true);
  fixture.byId("retry").onclick!();
  await vi.waitFor(() => expect(fixture.byId("fields").disabled).toBe(false));
  expect(accountMatches).toHaveBeenLastCalledWith(binding, expect.anything());
  fixture.byId("notes").value = "Draft note";
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.captures[0]).toMatchObject({
    kind: "quote",
    quote: { text: "Original passage" },
    notes: "Draft note",
  });
});

it("refuses to submit when the installation pairing changes after project admission", async () => {
  const fixture = await runConfirmation();
  fixture.byId("reason").value = "Keep this draft";
  fixture.byId("reason").oninput!();
  fixture.replacePairing({ origin: "https://vera.example", key: "new-key" });
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.captures).toEqual([]);
  expect(fixture.byId("status").textContent).toContain("connection changed");
  expect(fixture.byId("reason").value).toBe("Keep this draft");
});

it("waits for the selected project's reason before enabling an untouched general save", async () => {
  let finishLookup!: () => void;
  const delayReason = new Promise<void>((resolve) => {
    finishLookup = resolve;
  });
  const fixture = await runConfirmation({ delayReason });
  expect(fixture.byId("submit").disabled).toBe(true);
  finishLookup();
  await vi.waitFor(() => expect(fixture.byId("submit").disabled).toBe(false));
  expect(fixture.byId("reason").value).toBe("Compare this video.");
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.captures[0]).toMatchObject({
    youtubeDetails: { kind: "author-reason" },
  });
  expect(fixture.captures[0]).not.toHaveProperty("youtubeDetails.reason");
});

it("samples a frozen time once and sends a separate moment note", async () => {
  const fixture = await runConfirmation({ sourceReason: null });
  expect(fixture.byId("time").checked).toBe(false);
  expect(fixture.byId("time-text").textContent).toBe("Moment");
  fixture.byId("time").checked = true;
  await fixture.byId("time").onchange!();
  await vi.waitFor(() =>
    expect(fixture.byId("time-text").textContent).toBe("Moment at 3:13"),
  );
  expect(fixture.byId("video-reason").hidden).toBe(true);
  expect(fixture.byId("moment-note-field").hidden).toBe(false);
  fixture.byId("note").value = "Revisit the opening claim.";
  fixture.byId("note").oninput!();
  fixture.byId("project").value = "11111111-1111-4111-8111-111111111111";
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.captures[0]).toEqual({
    kind: "youtube",
    requestId: fixture.requestId,
    url: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
    youtubeDetails: {
      kind: "moment",
      timecodeMs: 193001,
      note: "Revisit the opening claim.",
    },
  });
  expect(
    fixture.sendMessage.mock.calls.filter(
      ([message]) => message.type === "vera.capture.youtube-playhead",
    ),
  ).toHaveLength(1);
});

it.each([
  ["author-reason", "Close"],
  ["moment", "Escape"],
  ["author-reason", "link"],
  ["moment", "link"],
] as const)("keeps an acknowledged %s until %s", async (kind, action) => {
  const fixture = await runConfirmation({ sourceReason: null });
  if (kind === "moment") {
    fixture.byId("time").checked = true;
    await fixture.byId("time").onchange!();
    await vi.waitFor(() =>
      expect(fixture.byId("time-text").textContent).toBe("Moment at 3:13"),
    );
    fixture.byId("note").value = "A saved note";
    fixture.byId("note").oninput!();
  }
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.captures).toHaveLength(1);
  expect(fixture.captures[0]).toMatchObject({ youtubeDetails: { kind } });
  expect(fixture.byId("status").textContent).toContain(
    kind === "moment" ? "Moment saved" : "Video saved",
  );
  const link = fixture.byId("open-source");
  expect(link.hidden).toBe(false);
  expect(link.href).toBe(
    "https://vera.example/?projectId=11111111-1111-4111-8111-111111111111&sourceId=22222222-2222-4222-8222-222222222222",
  );
  expect(fixture.byId("cancel").textContent).toBe("Close");
  expect(fixture.byId("cancel").disabled).toBe(false);
  expect(fixture.byId("submit").disabled).toBe(true);
  expect(fixture.wait).not.toHaveBeenCalledWith(expect.any(Function), 900);
  expect(fixture.close).not.toHaveBeenCalled();
  expect(fixture.sendMessage).toHaveBeenCalledWith({
    type: "vera.capture.discard",
    requestId: fixture.requestId,
  });
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.captures).toHaveLength(1);
  if (action === "link") {
    const before = fixture.wait.mock.calls.length;
    link.onclick!();
    expect(fixture.close).not.toHaveBeenCalled();
    expect(fixture.wait.mock.calls.slice(before)).toEqual([
      [expect.any(Function), 0],
    ]);
    fixture.wait.mock.calls[before]![0]();
  } else if (action === "Escape") fixture.press("Escape");
  else await fixture.byId("cancel").onclick!();
  await vi.waitFor(() => expect(fixture.close).toHaveBeenCalledOnce());
  expect(fixture.confirm).not.toHaveBeenCalled();
});

it.each(["ready_for_review", "blocked", "canceled", "transcribing"])(
  "retains the acknowledged YouTube receipt with status %s",
  async (status) => {
    const fixture = await runConfirmation({
      captureResponses: [
        {
          status,
          sourceId: "22222222-2222-4222-8222-222222222222",
        },
      ],
    });
    await fixture.byId("save").onsubmit!({ preventDefault() {} });
    expect(fixture.byId("status").textContent).toContain("Video saved");
    expect(fixture.byId("open-source").hidden).toBe(false);
    expect(fixture.wait).not.toHaveBeenCalledWith(expect.any(Function), 900);
    expect(fixture.close).not.toHaveBeenCalled();
  },
);

it.each([
  ["author-reason", "Video"],
  ["moment", "Moment"],
] as const)(
  "reports language confirmation for a %s capture",
  async (kind, label) => {
    const fixture = await runConfirmation({
      captureResponses: [
        {
          status: "needs_language_confirmation",
          sourceId: "22222222-2222-4222-8222-222222222222",
          sourcePath:
            "/?projectId=11111111-1111-4111-8111-111111111111&sourceId=22222222-2222-4222-8222-222222222222",
        },
      ],
    });
    if (kind === "moment") {
      fixture.byId("time").checked = true;
      await fixture.byId("time").onchange!();
    }
    await fixture.byId("save").onsubmit!({ preventDefault() {} });
    expect(fixture.captures).toHaveLength(1);
    expect(fixture.captures[0]).toMatchObject({ youtubeDetails: { kind } });
    expect(fixture.byId("open-source").hidden).toBe(false);
    expect(fixture.byId("open-source").href).toBe(
      "https://vera.example/?projectId=11111111-1111-4111-8111-111111111111&sourceId=22222222-2222-4222-8222-222222222222",
    );
    expect(fixture.byId("status").textContent).toBe(
      `${label} saved in Editorial. Open Research and confirm the spoken language before transcription can continue.`,
    );
    expect(fixture.wait).not.toHaveBeenCalledWith(expect.any(Function), 900);
    expect(fixture.close).not.toHaveBeenCalled();
  },
);

it.each(["rejects", "resolves"] as const)(
  "keeps the completed moment save unchanged when the pending reason lookup %s",
  async (outcome) => {
    let finishLookup!: () => void;
    let failLookup!: (error: Error) => void;
    const delayReason = new Promise<void>((resolve, reject) => {
      finishLookup = resolve;
      failLookup = reject;
    });
    const fixture = await runConfirmation({ delayReason });
    const lookupIndex = fixture.gateway.mock.calls.findIndex(([, path]) =>
      path.endsWith("/youtube-source"),
    );
    expect(lookupIndex).toBeGreaterThanOrEqual(0);
    const lookup = fixture.gateway.mock.results[lookupIndex]!.value;
    expect(fixture.byId("submit").disabled).toBe(true);
    fixture.byId("time").checked = true;
    await fixture.byId("time").onchange!();
    expect(fixture.byId("submit").disabled).toBe(false);
    fixture.byId("note").value = "A moment to revisit";
    fixture.byId("note").oninput!();
    await fixture.byId("save").onsubmit!({ preventDefault() {} });
    expect(fixture.captures).toHaveLength(1);
    expect(fixture.captures[0]).toMatchObject({
      youtubeDetails: {
        kind: "moment",
        timecodeMs: 193001,
        note: "A moment to revisit",
      },
    });
    const savedStatus =
      "Moment saved in Editorial. The video is in the transcription queue.";
    expect(fixture.byId("status").textContent).toBe(savedStatus);
    expect(fixture.byId("retry").hidden).toBe(true);
    expect(fixture.byId("fields").disabled).toBe(true);
    expect(fixture.byId("reason").value).toBe("");
    if (outcome === "rejects") {
      failLookup(new Error("Lookup failed"));
      await expect(lookup).rejects.toThrow("Lookup failed");
    } else {
      finishLookup();
      await expect(lookup).resolves.toMatchObject({
        reason: { text: "Compare this video." },
      });
    }
    expect(fixture.byId("status").textContent).toBe(savedStatus);
    expect(fixture.byId("retry").hidden).toBe(true);
    expect(fixture.byId("reason").value).toBe("");
    expect(fixture.byId("fields").disabled).toBe(true);
    expect(fixture.captures).toHaveLength(1);
  },
);

it("reports a reason lookup failure and refuses an edit without a revision", async () => {
  let failLookup!: (error: Error) => void;
  const delayReason = new Promise<void>((_resolve, reject) => {
    failLookup = reject;
  });
  const fixture = await runConfirmation({ delayReason });
  failLookup(new Error("Lookup failed"));
  await vi.waitFor(() => expect(fixture.byId("retry").hidden).toBe(false));
  expect(fixture.byId("status").textContent).toContain("Refresh projects");
  fixture.byId("reason").value = "Explicit reason";
  fixture.byId("reason").oninput!();
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.captures).toHaveLength(0);
  expect(fixture.byId("reason").value).toBe("Explicit reason");
  expect(fixture.byId("status").textContent).toContain("not loaded yet");
  expect(fixture.byId("retry").hidden).toBe(false);
});

it("restores separate reason and moment drafts across mode switches", async () => {
  const fixture = await runConfirmation({ sourceReason: null });
  fixture.byId("reason").value = "General context";
  fixture.byId("reason").oninput!();
  fixture.byId("time").checked = true;
  await fixture.byId("time").onchange!();
  fixture.byId("note").value = "A point to revisit";
  fixture.byId("note").oninput!();
  fixture.byId("time").checked = false;
  fixture.byId("time").onchange!();
  expect(fixture.byId("reason").value).toBe("General context");
  fixture.byId("time").checked = true;
  await fixture.byId("time").onchange!();
  expect(fixture.byId("note").value).toBe("A point to revisit");
});

it("keeps the request ID for an unchanged retry and refreshes it after intent changes", async () => {
  const fixture = await runConfirmation({
    sourceReason: null,
    captureResponses: [
      new Error("temporary outage"),
      new Error("temporary outage"),
      { batchId: "batch-id", status: "queued" },
    ],
  });
  fixture.byId("project").value = "11111111-1111-4111-8111-111111111111";
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  const first = fixture.captures[0] as { requestId: string };
  const second = fixture.captures[1] as { requestId: string };
  expect(second.requestId).toBe(first.requestId);
  fixture.byId("reason").value = "Changed intent";
  fixture.byId("reason").oninput!();
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect((fixture.captures[2] as { requestId: string }).requestId).toBe(
    "fresh-request-id",
  );
});

it("retains a refused Why draft and requires explicit review before retry", async () => {
  const fixture = await runConfirmation({
    captureResponses: [
      new Error("Your Why changed; reload to see it before saving."),
    ],
    reviewedReason: "My newer saved Why",
  });
  fixture.byId("reason").value = "My draft";
  fixture.byId("reason").oninput!();
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.byId("reason").value).toBe("My draft");
  expect(fixture.byId("status").textContent).toContain("Your Why changed");
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.captures).toHaveLength(1);
  expect(fixture.byId("submit").disabled).toBe(true);
  await fixture.byId("why-reload").onclick!();
  expect(fixture.byId("why-saved").textContent).toContain("My newer saved Why");
  expect(fixture.byId("reason").value).toBe("My draft");
  expect(fixture.byId("submit").disabled).toBe(true);
  await fixture.byId("why-accept").onclick!();
  expect(fixture.byId("submit").disabled).toBe(false);
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.captures[1]).toMatchObject({
    youtubeDetails: { reason: "My draft", expectedReasonVersion: 2 },
  });
  expect((fixture.captures[1] as { requestId: string }).requestId).not.toBe(
    fixture.requestId,
  );
  expect(fixture.captures[0]).toMatchObject({
    youtubeDetails: {
      kind: "author-reason",
      reason: "My draft",
      expectedReasonVersion: 1,
    },
  });
});

it.each([
  "Why changed by Bob; reload to see it before saving.",
  "Your Why changed; reload to see it before saving.",
])(
  "the actual extension gateway forwards the authorized Why conflict: %s",
  async (message) => {
    const script = await readFile(
      new URL("../connect.js", import.meta.url),
      "utf8",
    );
    const gateway = runInNewContext(
      script.replaceAll("export ", "") + "\ngateway;",
      {
        URL,
        AbortSignal,
        fetch: async () => ({
          ok: false,
          status: 409,
          json: async () => ({
            error: {
              code: "conflict",
              message,
            },
          }),
        }),
      },
    );
    await expect(
      gateway("https://vera.example", "projects/p/captures", {}, "key"),
    ).rejects.toThrow(message);
  },
);

it("shows reuse only from the acknowledged receipt and opens its exact source", async () => {
  const projectId = "11111111-1111-4111-8111-111111111111";
  const sourceId = "22222222-2222-4222-8222-222222222222";
  const fixture = await runConfirmation({
    sourceReason: null,
    captureResponses: [
      {
        status: "queued",
        sourceDisposition: "reused",
        sourceId,
        sourcePath: `/?projectId=${projectId}&sourceId=${sourceId}`,
      },
    ],
  });
  expect(fixture.byId("reason").value).toBe("");
  fixture.byId("reason").value = "My own reason";
  fixture.byId("reason").oninput!();
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.byId("status").textContent).toContain(
    "Already in this project",
  );
  expect(fixture.byId("open-source").href).toBe(
    `https://vera.example/?projectId=${projectId}&sourceId=${sourceId}`,
  );
  expect(fixture.captures[0]).toMatchObject({
    youtubeDetails: {
      kind: "author-reason",
      reason: "My own reason",
      expectedReasonVersion: 0,
    },
  });
});

it.each([
  "https://evil.example/",
  "/?projectId=wrong&sourceId=22222222-2222-4222-8222-222222222222",
  "/?projectId=11111111-1111-4111-8111-111111111111&sourceId=wrong",
])("does not navigate to an unverified receipt path %s", async (sourcePath) => {
  const fixture = await runConfirmation({
    captureResponses: [
      {
        status: "queued",
        sourceId: "22222222-2222-4222-8222-222222222222",
        sourcePath,
      },
    ],
  });
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.byId("open-source").hidden).toBe(true);
  expect(fixture.byId("open-source").onclick).toBeUndefined();
  expect(fixture.byId("open-source").href).toBeUndefined();
  expect(fixture.wait).not.toHaveBeenCalledWith(expect.any(Function), 900);
  expect(fixture.close).not.toHaveBeenCalled();
  expect(fixture.byId("status").textContent).not.toContain(
    "Already in this project",
  );
  await fixture.byId("cancel").onclick!();
  expect(fixture.close).toHaveBeenCalledOnce();
});

it("retains quote draft and offers automatic repair on reuse, with a verified source link", async () => {
  const requestId = "3874ec11-5ba7-4249-8985-e16bbe14dbde";
  const sourceId = "22222222-2222-4222-8222-222222222222";
  const fixture = await runConfirmation({
    draft: {
      kind: "quote",
      requestId,
      url: "https://example.test/article",
      quote: { text: "A selected passage" },
    },
    captureResponses: [
      new Error("lost receipt"),
      {
        captureId: requestId,
        sourceId,
        sourceDisposition: "reused",
        missingPictures: ["top"],
      },
    ],
  });
  fixture.byId("notes").value = "My quote draft";
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.captures[0]).toEqual(fixture.captures[1]);
  expect(fixture.captures[1]).toMatchObject({
    requestId,
    notes: "My quote draft",
    quote: { text: "A selected passage" },
  });
  expect(fixture.byId("status").textContent).toContain(
    "existing source citation retained",
  );
  expect(fixture.byId("status").textContent).not.toContain(requestId);
  expect(fixture.byId("repair-pictures").hidden).toBe(false);
  expect(fixture.byId("open-source").href).toContain(sourceId);
  expect(fixture.wait).not.toHaveBeenCalledWith(expect.any(Function), 900);
});

it("ignores a late lookup from another project and retains the active own-note draft and version", async () => {
  const first = "11111111-1111-4111-8111-111111111111";
  const second = "33333333-3333-4333-8333-333333333333";
  let resolveFirst!: (value: unknown) => void;
  const pending = new Promise((resolve) => {
    resolveFirst = resolve;
  });
  const fixture = await runConfirmation({
    projects: [
      { id: first, name: "First" },
      { id: second, name: "Second" },
    ],
    lookupForProject: (path) =>
      path.includes(first)
        ? pending
        : Promise.resolve({ sourceId: null, reasonVersion: 0, reason: null }),
  });
  fixture.byId("project").value = first;
  fixture.byId("project").onchange!();
  fixture.byId("project").value = second;
  fixture.byId("project").onchange!();
  await vi.waitFor(() => expect(fixture.byId("submit").disabled).toBe(false));
  fixture.byId("reason").value = "Second project draft";
  fixture.byId("reason").oninput!();
  resolveFirst({
    sourceId: "22222222-2222-4222-8222-222222222222",
    reasonVersion: 3,
    reason: { text: "First project reason" },
  });
  await vi.waitFor(() =>
    expect(fixture.byId("reason").value).toBe("Second project draft"),
  );
  expect(fixture.byId("existing-source").hidden).toBe(true);
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.captures[0]).toMatchObject({
    youtubeDetails: {
      kind: "author-reason",
      reason: "Second project draft",
      expectedReasonVersion: 0,
    },
  });
  expect(fixture.gateway).toHaveBeenLastCalledWith(
    "https://vera.example",
    `projects/${second}/captures`,
    expect.anything(),
    "fixture",
  );
});

it.each(["created", "reused"])(
  "confirms a PDF using only the URL and request ID (%s)",
  async (sourceDisposition) => {
    const url = "https://example.test/download?edition=2";
    const requestId = "3874ec11-5ba7-4249-8985-e16bbe14dbde";
    const sourceId = "22222222-2222-4222-8222-222222222222";
    const fixture = await runConfirmation({
      draft: { kind: "pdf", requestId, url, title: "report.pdf" },
      captureResponses: [{ sourceId, sourceDisposition }],
    });
    expect(fixture.byId("heading").textContent).toBe("Save PDF");
    expect(fixture.byId("source").textContent).toBe(
      "report.pdf · example.test",
    );
    expect(fixture.byId("quote-fields").hidden).toBe(true);
    expect(fixture.byId("video-reason").hidden).toBe(true);
    fixture.byId("project").value = "11111111-1111-4111-8111-111111111111";
    await fixture.byId("save").onsubmit!({ preventDefault() {} });
    expect(fixture.gateway).toHaveBeenCalledWith(
      "https://vera.example",
      "projects/11111111-1111-4111-8111-111111111111/pdf",
      { url, requestId },
      "fixture",
    );
    expect(fixture.byId("status").textContent).toBe(
      sourceDisposition === "reused"
        ? "Already in this project."
        : "Saved to Editorial.",
    );
  },
);

it.each([
  [
    400,
    "VERA couldn't open this PDF. Download it, then add the file in Research.",
  ],
  [
    422,
    "VERA couldn't open this PDF. Download it, then add the file in Research.",
  ],
  [413, "This PDF is over the 20 MB limit."],
  [
    504,
    "VERA couldn't open this PDF. Download it, then add the file in Research.",
  ],
] as const)(
  "uses a PDF-specific failure message for status %s",
  async (status, message) => {
    const script = await readFile(
      new URL("../connect.js", import.meta.url),
      "utf8",
    );
    const gateway = runInNewContext(
      script.replaceAll("export ", "") + "\ngateway;",
      {
        URL,
        AbortSignal,
        fetch: async () => ({ ok: false, status }),
      },
    );
    await expect(
      gateway("https://vera.example", "projects/p/pdf", {}, "key"),
    ).rejects.toThrow(message);
    if (status === 422)
      await expect(
        gateway("https://vera.example", "projects/p/captures", {}, "key"),
      ).rejects.toThrow("The video details are unavailable. Try again later.");
    // A refused page or quote must not talk about a video.
    if (status === 422)
      for (const [path, body] of [
        ["projects/p/captures", { kind: "page" }],
        ["projects/p/captures/c/saved-page", {}],
      ] as const)
        await expect(
          gateway("https://vera.example", path, body, "key"),
        ).rejects.toThrow("VERA could not save this request.");
  },
);

it("restores the selected project and every quote field, including failed-save retry IDs, on reload", async () => {
  const requestId = "3874ec11-5ba7-4249-8985-e16bbe14dbde";
  const projectId = "33333333-3333-4333-8333-333333333333";
  const formStore = new Map<string, string>();
  const options = {
    draft: {
      kind: "quote",
      requestId,
      url: "https://example.test/article",
      quote: { text: "Selected words" },
    },
    projects: [
      { id: "11111111-1111-4111-8111-111111111111", name: "First" },
      { id: projectId, name: "Second" },
    ],
    formStore,
  };
  const first = await runConfirmation({
    ...options,
    captureResponses: [
      new Error("lost receipt"),
      new Error("lost receipt again"),
    ],
  });
  first.byId("project").value = projectId;
  first.byId("project").onchange!();
  const fields = {
    speaker: "Speaker",
    "speaker-title": "Author",
    topics: "news, editorial",
    notes: "First draft",
  };
  for (const [id, value] of Object.entries(fields)) {
    first.byId(id).value = value;
    first.byId(id).oninput!();
  }
  await first.byId("save").onsubmit!({ preventDefault() {} });
  first.byId("notes").value = "Changed draft";
  first.byId("notes").oninput!();
  await first.byId("save").onsubmit!({ preventDefault() {} });
  expect(first.captures[1]).toMatchObject({ requestId: "fresh-request-id" });
  expect(first.sendMessage).not.toHaveBeenCalledWith({
    type: "vera.capture.discard",
    requestId,
  });
  const reloaded = await runConfirmation({
    ...options,
    freshId: "different-after-reload",
  });
  expect(reloaded.byId("project").value).toBe(projectId);
  for (const [id, value] of Object.entries({
    ...fields,
    notes: "Changed draft",
  }))
    expect(reloaded.byId(id).value).toBe(value);
  expect(reloaded.byId("excerpt").textContent).toBe("Selected words");
  await reloaded.byId("save").onsubmit!({ preventDefault() {} });
  expect(reloaded.captures[0]).toEqual(first.captures[1]);
  expect(reloaded.sendMessage).toHaveBeenCalledWith({
    type: "vera.capture.discard",
    requestId,
  });
  expect(formStore.size).toBe(0);
});

it("clears a pending form and explicitly discards the capture before closing on cancel", async () => {
  const requestId = "3874ec11-5ba7-4249-8985-e16bbe14dbde";
  const fixture = await runConfirmation({
    draft: { kind: "page", requestId, url: "https://example.test/article" },
  });
  fixture.byId("project").onchange!();
  expect(fixture.formStore.size).toBe(1);
  await fixture.byId("cancel").onclick!();
  expect(fixture.sendMessage).toHaveBeenCalledWith({
    type: "vera.capture.discard",
    requestId,
  });
  expect(fixture.formStore.size).toBe(0);
  expect(fixture.close).toHaveBeenCalledOnce();
  expect(fixture.captures).toHaveLength(0);
});

it("preselects the remembered writable project but permits changing it", async () => {
  const projects = [
    { id: "one", name: "One" },
    { id: "two", name: "Two" },
  ];
  const fixture = await runConfirmation({ projects, lastProject: "two" });
  expect(fixture.byId("project").value).toBe("two");
  fixture.byId("project").value = "one";
  fixture.byId("project").onchange!();
  expect(fixture.rememberProject).toHaveBeenCalledWith(
    expect.objectContaining({ origin: "https://vera.example" }),
    "one",
  );
});

it("selects a matching existing topic rather than creating a differently cased duplicate, and sends the selection for stills", async () => {
  const fixture = await runConfirmation({
    draft: {
      kind: "still",
      requestId: "3874ec11-5ba7-4249-8985-e16bbe14dbde",
      url: "https://example.test/still.png",
      pageUrl: "https://example.test",
      title: "Picture",
      mimeType: "image/png",
      data: "aGVsbG8=",
    },
    topics: ["News", "Editorial", "Archive", "Local", "Fifth"],
  });
  await vi.waitFor(() =>
    expect(
      fixture
        .byId("topic-buttons")
        .children.map((button) => button.textContent),
    ).toEqual(["News", "Editorial", "Archive", "Local"]),
  );
  fixture.byId("more-topics").onclick!();
  fixture.byId("topic-search").value = "NEWS";
  fixture.byId("topic-search").oninput!();
  await vi.waitFor(() =>
    expect(fixture.byId("topic-results").children.length).toBe(5),
  );
  expect(fixture.byId("add-topic").disabled).toBe(false);
  expect(fixture.byId("add-topic").textContent).toBe("Use News");
  fixture.byId("add-topic").onclick!();
  expect(
    fixture.byId("topic-buttons").children[0]?.attributes["aria-pressed"],
  ).toBe("true");
  fixture.byId("still-credit").value = "Photographer";
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.captures[0]).toMatchObject({
    kind: "still",
    topics: ["News"],
    credit: "Photographer",
  });
});
it("repairs the acknowledged capture in its original project without entering a code", async () => {
  const requestId = "3874ec11-5ba7-4249-8985-e16bbe14dbde";
  const payload = {
    kind: "page",
    requestId: "33333333-3333-4333-8333-333333333333",
    url: "https://example.test/article",
    metadata: {},
    top: { data: "aGVsbG8=", width: 1, height: 1 },
  };
  const accountMatches = vi.fn(async () => true);
  const fixture = await runConfirmation({
    accountMatches,
    draft: { kind: "page", requestId, url: payload.url, metadata: {} },
    captureResponses: [
      { captureId: requestId, missingPictures: ["top"] },
      { captureId: requestId, missingPictures: [] },
    ],
    repairPayload: payload,
  });
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.sendMessage).not.toHaveBeenCalledWith({
    type: "vera.capture.discard",
    requestId,
  });
  accountMatches.mockResolvedValue(false);
  await fixture.byId("repair-pictures").onclick!();
  expect(fixture.captures).toHaveLength(1);
  expect(fixture.sendMessage).not.toHaveBeenCalledWith({
    type: "vera.capture.repair-pictures",
    requestId,
  });
  accountMatches.mockResolvedValue(true);
  await fixture.byId("repair-pictures").onclick!();
  expect(fixture.captures[1]).toEqual({
    ...payload,
    repairCaptureId: requestId,
  });
  expect(fixture.byId("repair-pictures").hidden).toBe(true);
  expect(fixture.sendMessage).toHaveBeenCalledWith({
    type: "vera.capture.discard",
    requestId,
  });
});

it("keeps audio link-only unless topics are selected, and sends chosen topics only on Save", async () => {
  const draft = {
    kind: "audio",
    requestId: "3874ec11-5ba7-4249-8985-e16bbe14dbde",
    url: "https://example.test/pier-interview.mp3",
    pageUrl: "https://example.test/story",
  };
  const fixture = await runConfirmation({ draft, topics: ["News"] });
  await vi.waitFor(() =>
    expect(fixture.byId("topic-buttons").children).toHaveLength(1),
  );
  expect(fixture.captures).toHaveLength(0);
  fixture.byId("topic-buttons").children[0]!.onclick!();
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.captures[0]).toMatchObject({ ...draft, topics: ["News"] });
  const linkOnly = await runConfirmation({ draft });
  await linkOnly.byId("save").onsubmit!({ preventDefault() {} });
  expect(linkOnly.captures[0]).toEqual(draft);
});

it("cancels on Escape, asking first only when something was typed", async () => {
  const requestId = "3874ec11-5ba7-4249-8985-e16bbe14dbde";
  const draft = {
    kind: "still",
    requestId,
    url: "https://example.test/picture.png",
    title: "Picture",
    credit: "Fixture archive",
    mimeType: "image/png",
    data: "YQ==",
  };
  const untouched = await runConfirmation({ draft });
  expect(untouched.byId("still-credit").value).toBe("Fixture archive");
  untouched.press("Escape");
  await vi.waitFor(() => expect(untouched.close).toHaveBeenCalledOnce());
  expect(untouched.confirm).not.toHaveBeenCalled();

  const typed = await runConfirmation({ draft });
  typed.byId("still-credit").value = "Someone else";
  typed.press("Escape");
  expect(typed.confirm).toHaveBeenCalledOnce();
  expect(typed.close).not.toHaveBeenCalled();
  typed.confirm.mockReturnValue(true);
  typed.press("Escape");
  await vi.waitFor(() => expect(typed.close).toHaveBeenCalledOnce());
});

it("saves on Command-Return and Control-Enter, but only when Save is on", async () => {
  const fixture = await runConfirmation();
  const requestSubmit = vi.fn();
  Object.assign(fixture.byId("save"), { requestSubmit });
  fixture.byId("submit").disabled = false;
  fixture.press("Enter");
  expect(requestSubmit).not.toHaveBeenCalled();
  fixture.press("Enter", { metaKey: true });
  fixture.press("Enter", { ctrlKey: true });
  expect(requestSubmit).toHaveBeenCalledTimes(2);
  fixture.byId("submit").disabled = true;
  fixture.press("Enter", { metaKey: true });
  expect(requestSubmit).toHaveBeenCalledTimes(2);
});

it("carries a typed Why to the project picked after the first one closed", async () => {
  const projects = [
    { id: "one", name: "One" },
    { id: "two", name: "Two" },
  ];
  const open = [...projects];
  const fixture = await runConfirmation({
    projects: open,
    lastProject: "one",
    sourceReason: null,
    captureResponses: [Object.assign(new Error("closed"), { status: 403 })],
  });
  await vi.waitFor(() => expect(fixture.byId("submit").disabled).toBe(false));
  fixture.byId("reason").value = "Worth a look";
  fixture.byId("reason").oninput!();
  open.shift();
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.byId("status").textContent).toBe(
    "Pick another project for this capture.",
  );
  expect(fixture.byId("project").value).toBe("");
  fixture.byId("project").value = "two";
  fixture.byId("project").onchange!();
  await vi.waitFor(() =>
    expect(fixture.byId("reason").value).toBe("Worth a look"),
  );
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.captures.at(-1)).toMatchObject({
    youtubeDetails: { kind: "author-reason", reason: "Worth a look" },
  });
});

it("asks before Escape discards a topic name that was typed but not added", async () => {
  const fixture = await runConfirmation({
    draft: {
      kind: "quote",
      requestId: "3874ec11-5ba7-4249-8985-e16bbe14dbde",
      url: "https://example.test/article",
      metadata: {},
      quote: { text: "Words" },
    },
  });
  fixture.byId("topic-search").value = "Harbor";
  fixture.press("Escape");
  expect(fixture.confirm).toHaveBeenCalledOnce();
  expect(fixture.close).not.toHaveBeenCalled();
});

it("turns Moment off while an ad plays, says why, and turns it on afterwards", async () => {
  const fixture = await runConfirmation({ ads: [true, false] });
  const time = fixture.byId("time");
  await vi.waitFor(() => expect(time.disabled).toBe(true));
  expect(fixture.byId("time-text").textContent).toBe(
    "Moment unavailable while an ad is playing.",
  );
  fixture.wait.mock.calls.find(([, ms]) => ms === 1_500)![0]();
  await vi.waitFor(() => expect(time.disabled).toBe(false));
  expect(fixture.byId("time-text").textContent).toBe("Moment");
});

it("turns Moment off when a mid-roll starts later, and on again when it ends", async () => {
  const fixture = await runConfirmation({ ads: [false, false, true, false] });
  const time = fixture.byId("time");
  const text = fixture.byId("time-text");
  const checks = () =>
    fixture.sendMessage.mock.calls.filter(
      ([message]) => message.type === "vera.capture.youtube-ad",
    ).length;
  const waits = () => fixture.wait.mock.calls.filter(([, ms]) => ms === 1_500);
  /** Lets the wait before check number `count` end, and that check finish. */
  const check = async (count: number) => {
    await vi.waitFor(() => expect(waits()).toHaveLength(count - 1));
    waits().at(-1)![0]();
    await vi.waitFor(() => expect(waits()).toHaveLength(count));
    // One check at a time.
    expect(checks()).toBe(count);
  };
  await vi.waitFor(() => expect(waits()).toHaveLength(1));
  await check(2);
  expect(time.disabled).toBe(false);
  expect(text.textContent).toBe("Moment");
  await check(3);
  expect(time.disabled).toBe(true);
  expect(text.textContent).toBe("Moment unavailable while an ad is playing.");
  await check(4);
  expect(time.disabled).toBe(false);
  expect(text.textContent).toBe("Moment");

  time.checked = true;
  await time.onchange!();
  expect(text.textContent).toBe("Moment at 3:13");
  waits().at(-1)![0]();
  await new Promise((resolve) => setTimeout(resolve));
  expect(checks()).toBe(4);
  expect(waits()).toHaveLength(4);
  expect(text.textContent).toBe("Moment at 3:13");
});

it("shows the ad reason at once when Moment is chosen, without a second round of checks", async () => {
  const fixture = await runConfirmation({ playheadAds: [true] });
  const time = fixture.byId("time");
  const waits = () => fixture.wait.mock.calls.filter(([, ms]) => ms === 1_500);
  await vi.waitFor(() => expect(waits()).toHaveLength(1));
  time.checked = true;
  await time.onchange!();
  expect(time.checked).toBe(false);
  expect(time.disabled).toBe(true);
  expect(fixture.byId("time-text").textContent).toBe(
    "Moment unavailable while an ad is playing.",
  );
  await new Promise((resolve) => setTimeout(resolve));
  expect(waits()).toHaveLength(1);
  waits()[0]![0]();
  await vi.waitFor(() => expect(time.disabled).toBe(false));
  expect(fixture.byId("time-text").textContent).toBe("Moment");
});

it.each(["Cancel", "Save"] as const)(
  "stops checking for ads after %s",
  async (how) => {
    const fixture = await runConfirmation({ sourceReason: null });
    const waits = () =>
      fixture.wait.mock.calls.filter(([, ms]) => ms === 1_500);
    await vi.waitFor(() => expect(waits()).toHaveLength(1));
    if (how === "Cancel") await fixture.byId("cancel").onclick!();
    else {
      await vi.waitFor(() =>
        expect(fixture.byId("submit").disabled).toBe(false),
      );
      await fixture.byId("save").onsubmit!({ preventDefault() {} });
      expect(fixture.captures).toHaveLength(1);
    }
    fixture.sendMessage.mockClear();
    waits()[0]![0]();
    await new Promise((resolve) => setTimeout(resolve));
    expect(fixture.sendMessage).not.toHaveBeenCalled();
    expect(waits()).toHaveLength(1);
  },
);

it.each(["author-reason", "moment"] as const)(
  "prefills video topics and retains them across mode switches (%s)",
  async (kind) => {
    const fixture = await runConfirmation({
      sourceTopics: ["Existing"],
      topics: ["New"],
    });
    await vi.waitFor(() =>
      expect(JSON.parse(fixture.byId("topics").value)).toEqual(["Existing"]),
    );
    fixture
      .byId("topic-buttons")
      .children.find((button) => button.textContent === "New")!.onclick!();
    fixture.byId("time").checked = true;
    await fixture.byId("time").onchange!();
    fixture.byId("time").checked = false;
    fixture.byId("time").onchange!();
    if (kind === "moment") {
      fixture.byId("time").checked = true;
      await fixture.byId("time").onchange!();
    }
    await fixture.byId("save").onsubmit!({ preventDefault() {} });
    expect(fixture.captures[0]).toMatchObject({
      youtubeDetails: { kind, topics: ["Existing", "New"] },
    });
  },
);

it.each(["page", "pdf"] as const)(
  "prefills and saves source topics for %s",
  async (kind) => {
    const fixture = await runConfirmation({
      draft: {
        kind,
        requestId: "3874ec11-5ba7-4249-8985-e16bbe14dbde",
        url: "https://example.test/article",
        metadata: {},
        title: "Example",
      },
      sourceTopics: ["Existing"],
      topics: ["New"],
    });
    await vi.waitFor(() =>
      expect(JSON.parse(fixture.byId("topics").value)).toEqual(["Existing"]),
    );
    fixture
      .byId("topic-buttons")
      .children.find((button) => button.textContent === "New")!.onclick!();
    await fixture.byId("save").onsubmit!({ preventDefault() {} });
    expect(fixture.captures[0]).toMatchObject({ topics: ["Existing", "New"] });
  },
);

it("does not carry late page topics across projects, and restores a project-local choice", async () => {
  const first = "11111111-1111-4111-8111-111111111111";
  const second = "33333333-3333-4333-8333-333333333333";
  let resolveFirst!: (value: unknown) => void;
  const pending = new Promise((resolve) => {
    resolveFirst = resolve;
  });
  const fixture = await runConfirmation({
    draft: {
      kind: "page",
      requestId: "3874ec11-5ba7-4249-8985-e16bbe14dbde",
      url: "https://example.test/article",
      metadata: {},
    },
    projects: [
      { id: first, name: "First" },
      { id: second, name: "Second" },
    ],
    topics: ["New"],
    lookupForProject: (path) =>
      path.includes(first)
        ? pending
        : Promise.resolve({ topics: ["Second topic"] }),
  });
  const chooseProject = (id: string) => {
    fixture.byId("project").value = id;
    fixture.byId("project").onchange!();
  };
  chooseProject(first);
  await vi.waitFor(() =>
    expect(
      fixture
        .byId("topic-buttons")
        .children.some((button) => button.textContent === "New"),
    ).toBe(true),
  );
  fixture
    .byId("topic-buttons")
    .children.find((button) => button.textContent === "New")!.onclick!();
  chooseProject(second);
  await vi.waitFor(() =>
    expect(JSON.parse(fixture.byId("topics").value)).toEqual(["Second topic"]),
  );
  resolveFirst({ topics: ["First topic"] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(JSON.parse(fixture.byId("topics").value)).toEqual(["Second topic"]);
  chooseProject(first);
  await vi.waitFor(() =>
    expect(JSON.parse(fixture.byId("topics").value)).toEqual([
      "New",
      "First topic",
    ]),
  );
  await fixture.byId("save").onsubmit!({ preventDefault() {} });
  expect(fixture.captures[0]).toMatchObject({ topics: ["New", "First topic"] });
});

it.each(["quote", "page", "still", "audio", "youtube", "pdf"])(
  "finishes an accepted locally retained %s without asking the user to retry",
  async (kind) => {
    const draft = {
      kind,
      requestId: "3874ec11-5ba7-4249-8985-e16bbe14dbde",
      url:
        kind === "youtube"
          ? "https://www.youtube.com/watch?v=M7lc1UVf-VE"
          : "https://example.test/item",
      metadata: {},
      quote: { text: "Selected words" },
    };
    const fixture = await runConfirmation({
      draft,
      captureResponses: [{ queued: true }],
    });
    await fixture.byId("save").onsubmit!({ preventDefault() {} });
    expect(fixture.byId("status").textContent).toMatch(
      /saved (to|in) Editorial/i,
    );
    expect(fixture.byId("cancel").textContent).toBe("Close");
    expect(fixture.byId("settings").hidden).toBe(true);
    expect(fixture.sendMessage).toHaveBeenCalledWith({
      type: "vera.capture.discard",
      requestId: draft.requestId,
    });
    if (kind === "youtube") {
      expect(fixture.wait).not.toHaveBeenCalledWith(expect.any(Function), 900);
      expect(fixture.byId("open-source").hidden).toBe(true);
      expect(fixture.byId("open-source").onclick).toBeUndefined();
      expect(fixture.byId("submit").disabled).toBe(true);
      expect(fixture.close).not.toHaveBeenCalled();
      await fixture.byId("cancel").onclick!();
      expect(fixture.close).toHaveBeenCalledOnce();
    } else {
      expect(fixture.wait).toHaveBeenCalledWith(expect.any(Function), 900);
    }
  },
);

it.each([
  ["moment", undefined],
  ["moment", "connection"],
  ["author-reason", "connection"],
] as const)(
  "keeps the locally queued %s (problem: %s) until Escape",
  async (kind, problem) => {
    const fixture = await runConfirmation({
      sourceReason: null,
      captureResponses: [{ queued: true, problem }],
    });
    if (kind === "moment") {
      fixture.byId("time").checked = true;
      await fixture.byId("time").onchange!();
      await vi.waitFor(() =>
        expect(fixture.byId("time-text").textContent).toBe("Moment at 3:13"),
      );
      fixture.byId("note").value = "Saved locally";
      fixture.byId("note").oninput!();
    }
    await fixture.byId("save").onsubmit!({ preventDefault() {} });
    expect(fixture.captures[0]).toMatchObject({ youtubeDetails: { kind } });
    expect(fixture.byId("status").textContent).toBe(
      problem
        ? "Connect to VERA to send your saved capture."
        : "Moment saved in Editorial.",
    );
    expect(fixture.byId("settings").hidden).toBe(!problem);
    expect(fixture.byId("open-source").hidden).toBe(true);
    expect(fixture.byId("open-source").onclick).toBeUndefined();
    expect(fixture.byId("open-source").href).toBeUndefined();
    expect(fixture.byId("cancel").textContent).toBe("Close");
    expect(fixture.byId("cancel").disabled).toBe(false);
    expect(fixture.byId("submit").disabled).toBe(true);
    expect(fixture.wait).not.toHaveBeenCalledWith(expect.any(Function), 900);
    expect(fixture.close).not.toHaveBeenCalled();
    expect(fixture.sendMessage).toHaveBeenCalledWith({
      type: "vera.capture.discard",
      requestId: fixture.requestId,
    });
    await fixture.byId("save").onsubmit!({ preventDefault() {} });
    expect(fixture.captures).toHaveLength(1);
    fixture.press("Escape");
    await vi.waitFor(() => expect(fixture.close).toHaveBeenCalledOnce());
    expect(fixture.confirm).not.toHaveBeenCalled();
  },
);

it.each(["quote", "page", "still", "audio", "pdf"])(
  "retains the normal acknowledged %s auto-close",
  async (kind) => {
    const fixture = await runConfirmation({
      draft: {
        kind,
        requestId: "3874ec11-5ba7-4249-8985-e16bbe14dbde",
        url: "https://example.test/item",
        metadata: {},
        quote: { text: "Selected words" },
      },
    });
    await fixture.byId("save").onsubmit!({ preventDefault() {} });
    expect(fixture.captures).toHaveLength(1);
    expect(fixture.byId("status").textContent).toContain("Saved to Editorial.");
    expect(fixture.byId("open-source").hidden).toBe(false);
    expect(fixture.byId("open-source").onclick).toBeUndefined();
    expect(fixture.wait).toHaveBeenCalledWith(expect.any(Function), 900);
    expect(fixture.close).not.toHaveBeenCalled();
  },
);
