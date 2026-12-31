import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, expect, it, vi } from "vitest";
import {
  CreateManualTimedTranscriptImportRequestSchema,
  FinalizeManualTimedTranscriptImportRequestSchema,
  type CreateManualTimedTranscriptImportRequest,
  type FinalizeManualTimedTranscriptImportRequest,
} from "@research-video/contracts";
import {
  processingBatch,
  processingFixture,
  processingItem,
} from "../../../tests/fixtures/batches/source-processing.ts";
import { BatchWorkspace } from "./desktop-batch-workspace.tsx";

afterEach(() => vi.unstubAllGlobals());

it("retries the mounted timed-import form with fresh IDs only after confirmed expiry", async () => {
  const { projectId, videoId, itemId, batchId, userId } = processingFixture;
  const decisionId = "019fbb95-cd76-7920-93fa-000000000099";
  const at = "2026-12-10T12:00:00.000Z";
  const batch = processingBatch(projectId, [
    {
      ...processingItem(videoId, itemId, "blocked"),
      languageGate: {
        state: "needs_transcript",
        status: "confirmed",
        remediationReason: "select_supported_provider",
        decision: {
          id: decisionId,
          projectId,
          videoId,
          decisionVersion: 1,
          status: "confirmed",
          basis: "user_confirmation",
          resolvedLanguage: "es",
          actorId: userId,
          createdAt: at,
        },
      },
    },
  ]);
  const { document, window } = parseHTML(
    "<html><body><div id='root'></div></body></html>",
  );
  const creates: CreateManualTimedTranscriptImportRequest[] = [];
  const finalizes: {
    path: string;
    body: FinalizeManualTimedTranscriptImportRequest;
  }[] = [];
  const uploads: { importId: string; role: string; bytes: Uint8Array }[] = [];
  const expired = {
    error: {
      code: "timed_transcript_import_expired",
      message: "Timed transcript import grant has expired.",
      retryable: false,
    },
  };
  const importId = (n: number) =>
    `019fbb95-cd76-7920-93fa-${n.toString().padStart(12, "0")}`;
  const common = {
    projectId,
    catalogVideoId: videoId,
    batchItemId: itemId,
    sourceLanguage: "es",
    languageDecisionId: decisionId,
    languageDecisionVersion: 1,
    expiresAt: "2026-12-10T12:15:00.000Z",
  };
  const reply = (status: number, payload: unknown) => ({
    status,
    body: JSON.stringify(payload),
  });
  const bridge = {
    request: async ({
      path,
      method,
      body,
    }: {
      path: string;
      method: string;
      body?: string;
    }) => {
      if (path.endsWith(`/transcription-batches/${batchId}`))
        return reply(200, batch);
      if (method === "POST" && path.endsWith("/timed-transcript-imports")) {
        creates.push(
          CreateManualTimedTranscriptImportRequestSchema.parse(
            JSON.parse(body!),
          ),
        );
        if (creates.length === 2) return reply(409, expired);
        const id = importId(20 + creates.length);
        return reply(200, {
          ...common,
          importId: id,
          targets: ["original", "english"].map((role) => ({
            role,
            format: "srt",
            objectKey: `${id}/${role}`,
            uploadUrl: `https://fixture.invalid/${id}/${role}`,
          })),
        });
      }
      if (method === "POST" && path.endsWith("/finalize")) {
        finalizes.push({
          path,
          body: FinalizeManualTimedTranscriptImportRequestSchema.parse(
            JSON.parse(body!),
          ),
        });
        if (finalizes.length === 1)
          return reply(503, {
            error: {
              code: "unavailable",
              message: "Confirmation response lost.",
              retryable: true,
            },
          });
        if (finalizes.length === 2) return reply(409, expired);
        return reply(200, {
          ...common,
          importId: importId(24),
          state: "finalized",
          version: 2,
          targetLanguage: "en",
          createdAt: at,
          candidate: {
            candidateId: importId(30),
            transcriptVersionId: importId(31),
            timingPrecision: "cue",
            finalizedAt: at,
          },
        });
      }
      return reply(404, {
        error: { code: "not_found", message: "Not found", retryable: false },
      });
    },
    uploadTimedTranscript: async (input: {
      importId: string;
      role: string;
      bytes: Uint8Array;
    }) => {
      uploads.push(input);
      if (input.importId === importId(21))
        throw new Error("Upload response lost.");
      return { objectVersionId: `${input.importId}/${input.role}` };
    },
  };
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "window",
    Object.create(
      window,
      Object.getOwnPropertyDescriptors({
        researchVideoDesktop: bridge,
        setInterval: () => 0,
        clearInterval: () => {},
        setTimeout: () => 0,
        clearTimeout: () => {},
        requestAnimationFrame: () => 0,
      }),
    ),
  );
  const root = createRoot(
    document.getElementById("root")! as unknown as HTMLElement,
  );
  const button = () =>
    [...document.querySelectorAll("button")].find(
      (entry) => entry.textContent === "Import timed transcripts",
    );
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i += 1)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
    expect(check()).toBe(true);
  };
  const press = async (expected: string) => {
    expect(button()?.hasAttribute("disabled")).toBe(false);
    await act(async () => {
      button()!.dispatchEvent(new window.Event("click", { bubbles: true }));
    });
    await until(() => document.body.textContent!.includes(expected));
  };
  try {
    await act(async () =>
      root.render(
        <BatchWorkspace
          {...({
            authorization: "fixture",
            projectId,
            currentUserId: userId,
            projects: [
              { id: projectId, name: "Harbor", currentUserRole: "owner" },
            ],
            destination: "videos",
            notificationTarget: { kind: "transcription", projectId, batchId },
            desktopAuthStatus: { state: "signed_in" },
            batchScope: {},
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
          } as unknown as ComponentProps<typeof BatchWorkspace>)}
        />,
      ),
    );
    await until(() => Boolean(button()));
    const files = [
      new File(["original"], "original.srt"),
      new File(["english"], "english.srt"),
    ];
    const inputs = [...document.querySelectorAll('input[type="file"]')].filter(
      (input) => input.parentElement?.textContent?.includes("Timed "),
    );
    expect(inputs).toHaveLength(2);
    for (const [i, input] of inputs.entries()) {
      Object.defineProperty(input, "files", {
        value: [files[i]],
        configurable: true,
      });
      await act(async () => {
        input.dispatchEvent(new window.Event("change", { bubbles: true }));
      });
    }
    await press("Upload response lost.");
    await press("Timed transcript import grant has expired.");
    expect(creates[1]).toEqual(creates[0]);
    await press("Confirmation response lost.");
    expect(creates[2]!.idempotencyKey).not.toBe(creates[0]!.idempotencyKey);
    expect(creates[2]!.original).toEqual(creates[0]!.original);
    expect(creates[2]!.english).toEqual(creates[0]!.english);
    await press("Timed transcript import grant has expired.");
    expect(finalizes[1]).toEqual(finalizes[0]);
    expect(creates).toHaveLength(3);
    await press("Timed bilingual candidate finalized for review.");
    expect(creates).toHaveLength(4);
    expect(creates[3]!.idempotencyKey).not.toBe(creates[2]!.idempotencyKey);
    expect(finalizes[2]!.body.idempotencyKey).not.toBe(
      finalizes[0]!.body.idempotencyKey,
    );
    expect(finalizes[2]!.path).toContain(importId(24));
    expect(uploads.filter(({ importId: id }) => id === importId(24))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "original",
          bytes: new TextEncoder().encode("original"),
        }),
        expect.objectContaining({
          role: "english",
          bytes: new TextEncoder().encode("english"),
        }),
      ]),
    );
    expect(uploads.map(({ importId }) => importId)).toEqual([
      importId(21),
      importId(21),
      importId(23),
      importId(23),
      importId(24),
      importId(24),
    ]);
  } finally {
    await act(async () => root.unmount());
  }
});
