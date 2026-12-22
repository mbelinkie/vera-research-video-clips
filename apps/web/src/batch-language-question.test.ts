import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import type { CreateTranscriptionBatchResponse } from "@research-video/contracts";
import { runCloudMigrations } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { BatchDetail as HostedBatchDetail } from "./batch-workspace.tsx";
import { BatchDetail as DesktopBatchDetail } from "./desktop-batch-workspace.tsx";

const QUESTION = "Language confirmation required";

/** Whether each batch screen asks for the spoken language. */
function asks(batch: CreateTranscriptionBatchResponse) {
  const props = {
    batch,
    busy: false,
    projectId: batch.batch.projectId,
    languageDecisionDrafts: {},
    timedImportDrafts: {},
    showCanceledItems: false,
    loadComments: async () => [],
    onControl: vi.fn(),
    onArchive: vi.fn(),
    onCancelItem: vi.fn(),
    onShowCanceledItemsChange: vi.fn(),
    onHostedApproval: vi.fn(),
    onLanguageDraftChange: vi.fn(),
    onConfirmLanguage: vi.fn(),
    onTimedImportFile: vi.fn(),
    onCreateTimedImport: vi.fn(),
    onReviewPage: vi.fn(),
    onActivateCandidate: vi.fn(),
  } satisfies ComponentProps<typeof HostedBatchDetail> &
    ComponentProps<typeof DesktopBatchDetail>;
  const shows = (markup: string) => {
    expect(markup).toContain("Pasted link fixture");
    return markup.includes(QUESTION);
  };
  return {
    hosted: shows(
      renderToStaticMarkup(createElement(HostedBatchDetail, props)),
    ),
    desktop: shows(
      renderToStaticMarkup(createElement(DesktopBatchDetail, props)),
    ),
  };
}

/** Paste a link nobody reported a language for, then report what captions say. */
async function pasteAndDiscover(reportedLanguage?: string) {
  const database = new PGlite();
  try {
    await runCloudMigrations(database);
    const catalog = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    );
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:batch-language-question",
    };
    await catalog.registerUser(actor, "Batch language question");
    const project = await catalog.createProject(actor, { name: "Paste" });
    const pasted = await catalog.createTranscriptionBatch(actor, {
      projectId: project.id,
      name: "Pasted link",
      options: {
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy: "prefer-existing",
        executionLocation: "local",
        priority: "normal",
      },
      items: [
        {
          inputIndex: 0,
          input: "https://youtu.be/M7lc1UVf-VE",
          status: "ready",
          processingNeed: "transcription",
          youtubeVideoId: "M7lc1UVf-VE",
          canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
          title: "Pasted link fixture",
        },
      ],
    });
    const item = pasted.items[0]!;
    await catalog.markTranscriptionJobQueueDelivered(item.jobId!, "local");
    const claimed = (await catalog.claimTranscriptionJob(
      actor,
      "local",
      120,
      true,
    ))!;
    await catalog.observeWorkerLanguageEvidence(actor, claimed.job.id, {
      attempt: claimed.lease.attempt,
      evidence: {
        id: randomUUID(),
        projectId: project.id,
        videoId: item.catalogVideoId!,
        source: "caption",
        provider: "caption-discovery",
        captionKind: "manual",
        ...(reportedLanguage ? { reportedLanguage } : {}),
        jobId: claimed.job.id,
        attempt: claimed.lease.attempt,
        createdAt: "2024-01-01T00:00:00.000Z",
      },
    });
    const discovered = await catalog.getTranscriptionBatch(
      actor,
      project.id,
      pasted.batch.id,
    );
    return { pasted, discovered };
  } finally {
    await database.close();
  }
}

describe("the language question on the batch screens", () => {
  it("is never shown for a pasted link whose captions settle the language", async () => {
    const { pasted, discovered } = await pasteAndDiscover("en");
    expect(asks(pasted)).toEqual({ hosted: false, desktop: false });
    expect(asks(discovered)).toEqual({ hosted: false, desktop: false });
    // Publishing moves the item to review and leaves its saved gate alone.
    const ready = {
      ...discovered,
      items: discovered.items.map((item) => ({
        ...item,
        state: "ready_for_review" as const,
      })),
    };
    expect(asks(ready)).toEqual({ hosted: false, desktop: false });
  });

  it("is shown once captions could not settle the language", async () => {
    const { pasted, discovered } = await pasteAndDiscover();
    expect(asks(pasted)).toEqual({ hosted: false, desktop: false });
    expect(discovered.items[0]!.state).toBe("needs_language_confirmation");
    expect(asks(discovered)).toEqual({ hosted: true, desktop: true });
  });
});
