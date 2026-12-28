import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  BatchPreflightResponse,
  CloudTranslationConsent,
  ProjectProviderConsent,
  TranscriptionExecutionPolicy,
} from "@research-video/contracts";
import {
  processingBatch,
  processingFixture,
  processingItem,
} from "../../../tests/fixtures/batches/source-processing.ts";
import { BatchWorkspace as HostedBatchWorkspace } from "./batch-workspace.tsx";
import { BatchWorkspace as DesktopBatchWorkspace } from "./desktop-batch-workspace.tsx";

const { projectId } = processingFixture;
const link = "https://www.youtube.com/watch?v=M7lc1UVf-VE";
const cloud: TranscriptionExecutionPolicy = {
  schemaVersion: 1,
  execution: "cloud",
  providerId: "fixture-transcribe",
  fallback: "local",
};
const local: TranscriptionExecutionPolicy = {
  schemaVersion: 1,
  execution: "local",
  fallback: "local",
};
const speechConsent: ProjectProviderConsent = {
  providerId: "fixture-transcribe",
  service: "transcription",
  disclosureVersion: 1,
  consentAccepted: true,
};
const consent: CloudTranslationConsent = {
  provider: "fixture-translate",
  disclosureVersion: 1,
  transcriptTextTransferAccepted: true,
};
const usd = (estimateMicros: number | null, fits = true) =>
  ({ currency: "USD", estimateMicros, fits }) as const;

type Choices = {
  policy: TranscriptionExecutionPolicy;
  consent?: CloudTranslationConsent;
  speechConsent?: ProjectProviderConsent;
};

/** One real batch screen, with a fake server behind it. */
async function open(
  surface: "hosted" | "desktop",
  first: Choices,
  answer: Partial<BatchPreflightResponse>,
) {
  const { window, document } = parseHTML(
    "<html><body><div id='root'></div></body></html>",
  );
  const created: Record<string, unknown>[] = [];
  const server = { answer, loseResponses: 0 };
  const respond = (path: string, method: string, body: unknown) => {
    if (method === "GET" && path.endsWith("/settings/source-captions"))
      return { preferred: false, version: 2 };
    if (method === "POST" && path.endsWith("/videos/preflight")) {
      const { inputs, ...options } = JSON.parse(String(body));
      return {
        projectId,
        reviewId: "019fbb95-cd76-7920-93fa-000000000020",
        options: { sourcePolicy: "force-generate", ...options },
        items: [
          {
            inputIndex: 0,
            input: inputs[0],
            status: "ready",
            processingNeed: "transcription",
            title: "Harbor interview",
          },
        ],
        summary: {
          total: 1,
          ready: 1,
          existingTranscripts: 0,
          duplicates: 0,
          unsupported: 0,
          metadataFailed: 0,
        },
        ...server.answer,
      };
    }
    if (method === "POST" && path.endsWith("/transcription-batches")) {
      created.push(JSON.parse(String(body)));
      if (server.loseResponses > 0) {
        server.loseResponses--;
        throw new TypeError("The connection was lost.");
      }
      return processingBatch(projectId, [
        processingItem(processingFixture.videoId, processingFixture.itemId),
      ]);
    }
    return undefined;
  };
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // linkedom's own window writes through to Node's globals, so give each screen
  // an object of its own.
  const view = Object.create(
    window,
    Object.getOwnPropertyDescriptors({
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
      requestAnimationFrame: () => 0,
      ...(surface === "desktop"
        ? {
            researchVideoDesktop: {
              request: async (input: {
                path: string;
                method: string;
                body?: string;
              }) => {
                const reply = respond(input.path, input.method, input.body);
                return {
                  status: reply ? 200 : 404,
                  body: JSON.stringify(reply ?? {}),
                };
              },
            },
          }
        : {}),
    }),
  );
  vi.stubGlobal("window", view);
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const reply = respond(String(input), init.method ?? "GET", init.body);
    return Response.json(reply ?? {}, { status: reply ? 200 : 404 });
  });
  const batchScope = {};
  const project = {
    id: projectId,
    name: "Harbor",
    currentUserRole: "owner",
  };
  const shared = {
    authorization: "fixture",
    projectId,
    projects: [project],
    batchScope,
    bulkAddRequest: 0,
    externalInputsRequest: { scope: batchScope, inputs: [link] },
    onAuthorizationChange: () => {},
    onProjectChange: () => {},
    onProjectsChange: () => {},
  };
  const root = createRoot(
    document.getElementById("root")! as unknown as HTMLElement,
  );
  const show = (
    choices: Choices,
    handoff = shared.externalInputsRequest,
    at: { projectId?: string; batchScope?: object } = {},
  ) =>
    act(async () => {
      const paid = {
        transcriptionExecutionPolicy: choices.policy,
        ...(choices.consent ? { translationConsent: choices.consent } : {}),
        ...(choices.speechConsent
          ? { transcriptionConsent: choices.speechConsent }
          : {}),
      };
      root.render(
        surface === "hosted" ? (
          <HostedBatchWorkspace
            {...({
              ...shared,
              ...at,
              externalInputsRequest: handoff,
              ...paid,
              autoConnect: false,
              onOpenVideo: () => {},
            } as unknown as ComponentProps<typeof HostedBatchWorkspace>)}
          />
        ) : (
          <DesktopBatchWorkspace
            {...({
              ...shared,
              ...at,
              externalInputsRequest: handoff,
              ...paid,
              destination: "videos",
              desktopAuthStatus: { state: "signed_in" },
              currentUserId: processingFixture.userId,
              onOpenSourceClip: () => {},
              onOpenReadyVideo: () => {},
              onUnreadActivityChange: () => {},
            } as unknown as ComponentProps<typeof DesktopBatchWorkspace>)}
          />
        ),
      );
    });
  const button = (name: string) =>
    [...document.querySelectorAll("button")].find((entry) =>
      entry.textContent?.startsWith(name),
    )!;
  const press = (name: string) =>
    act(async () => {
      button(name).dispatchEvent(new window.Event("click", { bubbles: true }));
    });
  const type = (selector: string, value: string) =>
    act(async () => {
      // React loaded before this document existed, so it can't see typing
      // here. Hand the new text to the field's own handler instead.
      const props = Object.entries(document.querySelector(selector)!).find(
        ([key]) => key.startsWith("__reactProps"),
      )![1] as { onChange(event: unknown): void };
      props.onChange({ target: { value }, currentTarget: { value } });
    });
  await show(first);
  return {
    created,
    server,
    show,
    press,
    /** The same link again, as a new request from the person. */
    addLinkAgain: (choices: Choices) =>
      show(choices, { scope: batchScope, inputs: [link] }),
    /** Connect fails, which clears the project, and then works again. */
    reconnect: async (choices: Choices) => {
      await show(choices, shared.externalInputsRequest, {
        projectId: "",
        batchScope: {},
      });
      await show(choices, shared.externalInputsRequest, { batchScope: {} });
    },
    typeName: (value: string) =>
      type(".batch-create-card input:not([type])", value),
    typeLinks: (value: string) => type(".batch-create-card textarea", value),
    chooseSourcePolicy: (value: string) =>
      type(".batch-create-card .option-grid select", value),
    card: () => document.querySelector(".batch-create-card")!.textContent!,
    /** The line directly under the Create batch row. */
    besideCreate: () =>
      button("Create batch").parentElement!.nextElementSibling?.textContent,
    canCreate: () => !button("Create batch").hasAttribute("disabled"),
    close: () => act(async () => root.unmount()),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe.each(["desktop", "hosted"] as const)(
  "the paid estimate on the %s batch screen",
  (surface) => {
    it("shows the amount beside Create batch and sends exactly that amount", async () => {
      const screen = await open(
        surface,
        { policy: cloud, consent, speechConsent },
        { paidEstimate: usd(1_240_000) },
      );
      await screen.press("Preflight");
      expect(screen.besideCreate()).toBe("Estimated paid processing: $1.24");
      expect(screen.canCreate()).toBe(true);
      await screen.press("Create batch");
      expect(screen.created).toEqual([
        expect.objectContaining({
          inputs: [link],
          acceptedEstimateMicros: 1_240_000,
          transcriptionExecutionPolicy: cloud,
          transcriptionConsent: speechConsent,
          translationConsent: consent,
          reviewedSourcePolicy: "force-generate",
          reviewId: "019fbb95-cd76-7920-93fa-000000000020",
        }),
      ]);
      await screen.close();
    });

    it.each([
      [
        "the server has no estimate",
        usd(null, false),
        "Paid estimate unavailable — exceeds available budget.",
      ],
      ["the estimate is missing", null, "Paid estimate unavailable"],
      ["an older server sends none", undefined, "Paid estimate unavailable"],
      [
        "it is over budget",
        usd(1_240_000, false),
        "Estimated paid processing: $1.24 — exceeds available budget.",
      ],
    ])("starts nothing when %s", async (_, paidEstimate, words) => {
      const screen = await open(surface, { policy: cloud }, { paidEstimate });
      await screen.press("Preflight");
      expect(screen.besideCreate()).toBe(words);
      expect(screen.canCreate()).toBe(false);
      await screen.press("Create batch");
      expect(screen.created).toEqual([]);
      await screen.close();
    });

    it("drops the amount when the choices change after Preflight", async () => {
      const screen = await open(
        surface,
        { policy: cloud },
        { paidEstimate: usd(1_240_000) },
      );
      await screen.press("Preflight");
      expect(screen.card()).toContain("$1.24");
      for (const changed of [
        { policy: { ...cloud, providerId: "another-provider" } },
        { policy: cloud, consent },
        {
          policy: cloud,
          speechConsent: { ...speechConsent, disclosureVersion: 2 },
        },
      ]) {
        await screen.show(changed);
        expect(screen.card()).not.toContain("$1.24");
        expect(screen.canCreate()).toBe(false);
        await screen.press("Create batch");
      }
      await screen.press("Preflight");
      expect(screen.canCreate()).toBe(true);
      await screen.chooseSourcePolicy("captions-then-generate");
      expect(screen.card()).not.toContain("$1.24");
      expect(screen.canCreate()).toBe(false);
      await screen.press("Create batch");
      expect(screen.created).toEqual([]);
      await screen.close();
    });

    it("creates a free local batch as before, with no cost line", async () => {
      const screen = await open(
        surface,
        { policy: local },
        { paidEstimate: null },
      );
      await screen.press("Preflight");
      expect(screen.card()).not.toMatch(/paid|\$/i);
      await screen.press("Create batch");
      expect(screen.created).toEqual([
        {
          name: "Research batch",
          inputs: [link],
          targetLanguage: "en",
          transcriptionProfile: "default",
          executionLocation: "local",
          priority: "normal",
          transcriptionExecutionPolicy: local,
          reviewedSourcePolicy: "force-generate",
          reviewId: "019fbb95-cd76-7920-93fa-000000000020",
          // The desktop names each submission, so a retry can't repeat it (#976).
          ...(surface === "desktop"
            ? { submissionId: expect.stringMatching(/^[0-9a-f-]{36}$/u) }
            : {}),
        },
      ]);
      await screen.close();
    });

    it("leaves paid translation out of a batch that showed no cost", async () => {
      const screen = await open(
        surface,
        { policy: local, consent },
        { paidEstimate: null },
      );
      await screen.press("Preflight");
      expect(screen.canCreate()).toBe(true);
      expect(screen.card()).toContain(
        "Paid translation did not run because its cost could not be estimated.",
      );
      await screen.press("Create batch");
      expect(screen.created).toHaveLength(1);
      expect(screen.created[0]).not.toHaveProperty("translationConsent");
      expect(screen.created[0]).not.toHaveProperty("acceptedEstimateMicros");
      await screen.close();
    });
  },
);

describe("retrying a desktop batch after a lost response (#976)", () => {
  it("repeats the submission, even at a new price, then starts a new one", async () => {
    const choices = { policy: local, consent };
    const screen = await open("desktop", choices, {
      paidEstimate: usd(1_240_000),
    });
    screen.server.loseResponses = 2;
    await screen.press("Preflight");
    await screen.press("Create batch");
    await screen.press("Create batch");
    // The first try committed, so checking again finds nothing left to pay for.
    screen.server.answer = { paidEstimate: null };
    await screen.press("Preflight");
    await screen.press("Create batch");
    expect(screen.created).toHaveLength(3);
    const ids = screen.created.map((body) => body.submissionId);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/u);
    expect(new Set(ids).size).toBe(1);
    expect(screen.created[0]).toHaveProperty("translationConsent");
    expect(screen.created[2]).not.toHaveProperty("translationConsent");
    expect(screen.created[2]).not.toHaveProperty("acceptedEstimateMicros");

    // That one was answered. The same words and link again are a new batch.
    await screen.addLinkAgain(choices);
    await screen.typeName("Research batch");
    await screen.press("Preflight");
    await screen.press("Create batch");
    expect(screen.created).toHaveLength(4);
    expect(screen.created[3]).toMatchObject({
      name: "Research batch",
      inputs: [link],
    });
    expect(screen.created[3]!.submissionId).not.toBe(ids[0]);
    await screen.close();
  });

  it("repeats the submission after reconnecting to the same project", async () => {
    const choices = { policy: local };
    const screen = await open("desktop", choices, { paidEstimate: null });
    await screen.reconnect(choices);
    await screen.typeLinks(link);
    screen.server.loseResponses = 1;
    await screen.press("Preflight");
    await screen.press("Create batch");
    await screen.reconnect(choices);
    await screen.press("Preflight");
    await screen.press("Create batch");
    expect(screen.created).toHaveLength(2);
    expect(screen.created[1]!.submissionId).toBe(
      screen.created[0]!.submissionId,
    );
    await screen.close();
  });

  it("treats a changed form as a new submission", async () => {
    const choices = { policy: local };
    const screen = await open("desktop", choices, { paidEstimate: null });
    screen.server.loseResponses = 1;
    await screen.press("Preflight");
    await screen.press("Create batch");
    await screen.typeName("Another batch");
    await screen.press("Create batch");
    const [first, second] = screen.created;
    expect(second).toMatchObject({ name: "Another batch" });
    expect(second!.submissionId).not.toBe(first!.submissionId);
    await screen.close();
  });
});
