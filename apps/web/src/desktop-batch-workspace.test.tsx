import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  processingBatch,
  processingFixture,
  processingItem,
} from "../../../tests/fixtures/batches/source-processing.ts";
import { BatchWorkspace } from "./desktop-batch-workspace.tsx";

const { projectId, userId, batchId, videoId, itemId } = processingFixture;
const otherProjectId = "019fbb95-cd76-7920-93fa-000000000021";
const at = "2026-12-10T12:00:00.000Z";
let root: ReturnType<typeof createRoot> | undefined;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function batch(project: string, id: string, name: string) {
  const item = processingItem(videoId, itemId, "transcribing", 3, id);
  const detail = processingBatch(project, [
    { ...item, catalogVideoId: undefined, title: `${name} video` },
  ]);
  return { ...detail, batch: { ...detail.batch, name } };
}

async function openWorkspace(
  configure: (server: ReturnType<typeof fixtures>) => void = () => {},
) {
  vi.useFakeTimers({
    toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"],
  });
  const { window, document } = parseHTML(
    "<html><body><div id='root'></div></body></html>",
  );
  const server = fixtures();
  configure(server);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "window",
    Object.create(
      window,
      Object.getOwnPropertyDescriptors({
        setInterval,
        clearInterval,
        setTimeout,
        clearTimeout,
        researchVideoDesktop: {
          request: async ({ path, body }: { path: string; body?: string }) => {
            const response = await server.respond(path, body);
            return { status: 200, body: JSON.stringify(response) };
          },
        },
      }),
    ),
  );

  const mounted = createRoot(
    document.getElementById("root")! as unknown as HTMLElement,
  );
  root = mounted;
  const batchScope = {};
  const show = (project: string) =>
    act(async () => {
      const props: ComponentProps<typeof BatchWorkspace> = {
        authorization: "fixture",
        currentUserId: userId,
        projectId: project,
        projects: [
          {
            id: project,
            name: "Fixture project",
            description: "",
            kind: "shared",
            visibility: "invitation_only",
            currentUserRole: "owner",
            memberCount: 1,
            version: 1,
            createdAt: at,
            updatedAt: at,
          },
        ],
        destination: "videos",
        batchScope,
        bulkAddRequest: 0,
        transcriptionExecutionPolicy: {
          schemaVersion: 1,
          execution: "local",
          fallback: "local",
        },
        onAuthorizationChange: () => {},
        onProjectChange: () => {},
        onProjectsChange: () => {},
        onOpenSourceClip: () => {},
        onOpenReadyVideo: () => {},
        onUnreadActivityChange: () => {},
      };
      mounted.render(<BatchWorkspace {...props} />);
    });

  const button = (name: string) =>
    [...document.querySelectorAll("button")].find((entry) =>
      entry.textContent?.startsWith(name),
    );
  await show(projectId);
  return {
    server,
    show,
    press: (name: string) =>
      act(async () => {
        button(name)!.dispatchEvent(
          new window.Event("click", { bubbles: true }),
        );
      }),
    listItem: (name: string) => button(name)?.textContent,
    detail: () =>
      document.querySelector(".batch-detail tbody")?.textContent ?? "",
    advance: (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms)),
  };
}

function fixtures() {
  const a = batch(projectId, batchId, "Batch A");
  const b = batch(projectId, "019fbb95-cd76-7920-93fa-000000000022", "Batch B");
  const c = batch(
    otherProjectId,
    "019fbb95-cd76-7920-93fa-000000000023",
    "Batch C",
  );
  const server = {
    a,
    read: vi.fn(async (detail: typeof a) => detail),
    pause: vi.fn(async () => {}),
    async respond(path: string, body?: string) {
      if (path === "/api/activity/clip-comments")
        return { notices: [], unreadCount: 0, fetchedAt: at };
      const [, project, route] = /^\/api\/projects\/([^/]+)\/(.*)$/.exec(path)!;
      const batches = project === projectId ? [server.a, b] : [c];
      if (route === "transcription-batches") return { batches };
      if (route === `transcription-batches/${a.batch.id}/control`) {
        expect(JSON.parse(body!)).toMatchObject({ action: "pause_pending" });
        await server.pause();
        server.a = {
          ...server.a,
          batch: { ...server.a.batch, dispatchStatus: "paused", version: 2 },
        };
        return server.a;
      }
      if (route?.startsWith("transcription-batches/")) {
        return server.read(
          batches.find(({ batch }) => route.endsWith(batch.id))!,
        );
      }
      if (route?.startsWith("worklist?")) return { items: [], total: 0 };
      if (route?.startsWith("activity?")) return { items: [], unreadCount: 0 };
      if (route === "local-processing") {
        return {
          projectId: project,
          policy: { state: "automatic", version: 1 },
          workload: {
            queuedJobs: 0,
            activeJobs: 0,
            queuedKnownDurationMs: 0,
            activeKnownDurationMs: 0,
            queuedUnknownDurationCount: 0,
            activeUnknownDurationCount: 0,
            unprocessedActiveVideoCount: 0,
          },
        };
      }
      if (route === "keywords") {
        return {
          projectId: project,
          keywordSetVersion: 1,
          counts: {
            updating: false,
            pendingSourceCount: 0,
            failedSourceCount: 0,
            notCurrentSourceCount: 0,
            countedSourceCount: 0,
          },
          keywords: [],
          suggestions: [],
          phraseConflicts: [],
        };
      }
      throw new Error(`Unexpected request ${path}`);
    },
  };
  return server;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("desktop batch details", () => {
  it("shows and updates details when each read takes longer than a poll", async () => {
    const screen = await openWorkspace(({ read }) =>
      read.mockImplementation(async (detail) => {
        await new Promise((resolve) => setTimeout(resolve, 6_000));
        return detail;
      }),
    );
    await screen.advance(5_000);
    expect(screen.server.read).toHaveBeenCalledTimes(2);
    await screen.advance(1_000);
    expect(screen.detail()).toContain("Batch A video");

    const current = screen.server.a;
    screen.server.a = {
      ...current,
      items: [{ ...current.items[0]!, title: "Updated video" }],
    };
    await screen.advance(11_000);
    expect(screen.detail()).toContain("Updated video");
  });

  it.each(["batch", "project"])(
    "discards a pending read after switching %s",
    async (scope) => {
      const screen = await openWorkspace();
      expect(screen.detail()).toContain("Batch A video");
      const pending = deferred<typeof screen.server.a>();
      screen.server.read.mockImplementationOnce(() => pending.promise);
      await screen.advance(5_000);
      const expected = scope === "batch" ? "Batch B video" : "Batch C video";
      if (scope === "batch") await screen.press("Batch B");
      else await screen.show(otherProjectId);
      expect(screen.detail()).toContain(expected);
      await act(async () => pending.resolve(screen.server.a));
      expect(screen.detail()).toContain(expected);
    },
  );

  it("keeps newer details when an older read finishes later", async () => {
    const screen = await openWorkspace();
    const older = screen.server.a;
    const pending = deferred<typeof older>();
    screen.server.read.mockImplementationOnce(() => pending.promise);
    await screen.advance(5_000);
    screen.server.a = {
      ...older,
      items: [{ ...older.items[0]!, title: "Updated video" }],
    };
    await screen.advance(5_000);
    expect(screen.detail()).toContain("Updated video");
    await act(async () => pending.resolve(older));
    expect(screen.detail()).toContain("Updated video");
  });

  it("updates the paused batch in the list without reopening it", async () => {
    const pending = deferred<void>();
    const screen = await openWorkspace(({ pause }) =>
      pause.mockImplementation(() => pending.promise),
    );
    expect(screen.detail()).toContain("Batch A video");
    await screen.press("Pause pending");
    expect(screen.server.pause).toHaveBeenCalledOnce();
    await screen.press("Batch B");
    expect(screen.detail()).toContain("Batch B video");
    await act(async () => pending.resolve());
    expect(screen.detail()).toContain("Batch B video");
    expect(screen.listItem("Batch A")).toContain("paused");
  });
});
