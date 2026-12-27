import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  ProjectKeywordCatalogSchema,
  ProjectSchema,
} from "@research-video/contracts";
import { BatchWorkspace } from "./batch-workspace.tsx";
import { ProjectKeywordSuggestions } from "./desktop-batch-workspace.tsx";

const project = ProjectSchema.parse({
  id: "019fbb95-cd76-7920-93fa-e23ba755ee41",
  name: "Synthetic project",
  kind: "personal",
  visibility: "private",
  version: 1,
  createdAt: "2026-11-19T12:00:00.000Z",
  updatedAt: "2026-11-19T12:00:00.000Z",
});

function render(allowLegacyBatchUI: boolean) {
  return renderToStaticMarkup(
    createElement(BatchWorkspace, {
      allowLegacyBatchUI,
      batchScope: {},
      bulkAddRequest: 0,
      hideProjectPicker: true,
      membersInHeader: true,
      authorization: "synthetic-session",
      browserSession: true,
      autoConnect: false,
      onAuthorizationChange: vi.fn(),
      onOpenVideo: vi.fn(),
      onOpenSource: vi.fn(),
      onProjectChange: vi.fn(),
      onProjectsChange: vi.fn(),
      projectId: project.id,
      projects: [project],
    }),
  );
}

describe("hosted batch workspace retirement", () => {
  it("does not render a second batch intake, management or review surface in the signed-in frame", () => {
    const markup = render(false);
    expect(markup).not.toContain("Create a transcription batch");
    expect(markup).not.toContain(">Batches<");
    expect(markup).not.toContain("Ready for review");
    // Canonical Library owns metadata, export filtering and exact item opening.
    expect(markup).not.toContain("Refresh projects");
    expect(markup).not.toContain("Create a project");
    expect(markup).not.toContain(">Clip queue<");
    expect(markup).not.toContain(">Project tools<");
    expect(markup).toBe("");
  });

  it("preserves the fallback batch and review workflow", () => {
    const markup = render(true);
    expect(markup).toContain("Create a transcription batch");
    expect(markup).toContain("Refresh projects");
    expect(markup).toContain("Create a project");
    expect(markup).toContain(">Batches<");
    expect(markup).toContain("Ready for review");
    expect(markup).toContain(">Clip queue<");
  });
});

describe("legacy Mac keyword suggestions", () => {
  it.each([true, false])(
    "retains suggestions but never approval (Producer=%s)",
    (canManage) => {
      const userId = "019fbb95-cd76-7920-93fa-e23ba755ee42";
      const catalog = ProjectKeywordCatalogSchema.parse({
        projectId: project.id,
        currentUserId: userId,
        keywordSetVersion: 1,
        counts: {
          updating: false,
          pendingSourceCount: 0,
          failedSourceCount: 0,
          notCurrentSourceCount: 0,
          countedSourceCount: 0,
        },
        phraseConflicts: [],
        keywords: [],
        suggestions: [
          {
            id: "019fbb95-cd76-7920-93fa-e23ba755ee43",
            projectId: project.id,
            proposedLabel: "Canopy",
            language: "en",
            phrase: "tree cover",
            normalizedPhrase: "tree cover",
            state: "pending",
            version: 1,
            proposedBy: { userId, handle: "fixture", displayName: "Fixture" },
            createdAt: project.createdAt,
            updatedAt: project.updatedAt,
          },
        ],
      });
      const markup = renderToStaticMarkup(
        createElement(ProjectKeywordSuggestions, {
          catalog,
          canManage,
          currentUserId: userId,
          targetId: "new",
          label: "Canopy",
          description: "",
          language: "en",
          phrase: "tree cover",
          rationale: "",
          busy: false,
          onTargetChange: vi.fn(),
          onLabelChange: vi.fn(),
          onDescriptionChange: vi.fn(),
          onLanguageChange: vi.fn(),
          onPhraseChange: vi.fn(),
          onRationaleChange: vi.fn(),
          onSuggest: vi.fn(),
          onReject: vi.fn(),
          onWithdraw: vi.fn(),
        }),
      );
      expect(markup).toContain("Suggest project keyword");
      expect(markup).toContain('aria-label="Withdraw tree cover"');
      expect(markup).not.toContain('aria-label="Approve tree cover"');
      expect(markup.includes('aria-label="Reject tree cover"')).toBe(canManage);
    },
  );
});
