import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  processingBatch,
  processingFixture,
  processingItem,
} from "../../../tests/fixtures/batches/source-processing.ts";
import { BatchDetail as HostedBatchDetail } from "./batch-workspace.tsx";
import { BatchDetail as DesktopBatchDetail } from "./desktop-batch-workspace.tsx";

const { projectId, videoId, itemId, siblingId, siblingItemId } =
  processingFixture;

function render(
  surface: "hosted" | "desktop",
  retryable: boolean,
  busy: boolean,
) {
  const ready = processingItem(videoId, itemId, "ready_for_review");
  const failed = {
    ...processingItem(siblingId, siblingItemId, "failed"),
    error: { code: "temporary_failure", message: "Fixture failure", retryable },
  };
  const canceled = processingItem(
    "019fbb95-cd76-7920-93fa-000000000010",
    "019fbb95-cd76-7920-93fa-000000000011",
    "canceled",
  );
  const base = processingBatch(projectId, [ready, failed, canceled]);
  const batch = {
    ...base,
    batch: { ...base.batch, dispatchStatus: "canceled" as const },
    progress: {
      ...base.progress,
      active: 0,
      readyForReview: 1,
      failed: 1,
      retryableFailed: retryable ? 1 : 0,
      canceled: 1,
    },
  };
  const props = {
    batch,
    projectId,
    busy,
    onControl: vi.fn(),
    onCancelItem: vi.fn(),
    languageDecisionDrafts: {},
    onLanguageDraftChange: vi.fn(),
    onConfirmLanguage: vi.fn(),
  };
  return surface === "hosted"
    ? renderToStaticMarkup(
        createElement(HostedBatchDetail, {
          ...props,
          loadComments: async () => [],
        }),
      )
    : renderToStaticMarkup(
        createElement(DesktopBatchDetail, {
          ...props,
          onArchive: vi.fn(),
          showCanceledItems: true,
          onShowCanceledItemsChange: vi.fn(),
          onHostedApproval: vi.fn(),
          timedImportDrafts: {},
          onTimedImportFile: vi.fn(),
          onCreateTimedImport: vi.fn(),
          onReviewPage: vi.fn(),
          onActivateCandidate: vi.fn(),
        }),
      );
}

describe.each(["hosted", "desktop"] as const)(
  "%s canceled batch details",
  (surface) => {
    it("offers explicit retry for a retained failure but does not offer resume or cancel", () => {
      const markup = render(surface, true, false);
      expect(markup).toContain('<button type="button">Retry failed</button>');
      expect(markup).not.toContain(">Resume</button>");
      expect(markup).not.toContain(">Pause pending</button>");
      expect(markup).not.toContain(">Cancel unstarted</button>");
      expect(markup).not.toContain(">Cancel batch</button>");
      expect(markup).not.toContain(">Cancel</button>");
      expect(markup).not.toContain(">Remove from list</button>");
    });

    it("disables retry when busy and hides it for permanent failures", () => {
      expect(render(surface, true, true)).toContain(
        '<button type="button" disabled="">Retry failed</button>',
      );
      expect(render(surface, false, false)).not.toContain(
        ">Retry failed</button>",
      );
    });
  },
);
