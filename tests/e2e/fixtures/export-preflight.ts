import { createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  DesktopApiRequest,
  DesktopApiResponse,
  SetupSelectionTarget,
  SetupSnapshot,
} from "@research-video/contracts";
import {
  LibraryItemSchema,
  LibrarySourceSchema,
} from "@research-video/contracts";
import { DesktopLibraryDetailExport } from "../../../apps/web/src/library-detail-export.tsx";
import { apiFetch } from "../../../apps/web/src/api-client.ts";
import { ClipQueue } from "../../../apps/web/src/desktop-clip-queue.tsx";
import "../../../apps/web/src/styles.css";

const fixture = window as unknown as {
  fixtureRequest(request: DesktopApiRequest): Promise<DesktopApiResponse>;
  fixtureCompleted: string[];
  fixtureChooseSetupTarget(
    target: SetupSelectionTarget,
  ): Promise<SetupSnapshot>;
};

fixture.fixtureCompleted = [];
Object.defineProperty(window, "researchVideoDesktop", {
  value: {
    chooseSetupTarget(target: SetupSelectionTarget) {
      return fixture.fixtureChooseSetupTarget(target);
    },
    async request(request: DesktopApiRequest) {
      const response = await fixture.fixtureRequest(request);
      fixture.fixtureCompleted.push(request.path);
      return response;
    },
  },
});

const fixtureCloudRequest = (
  path: string,
  init: RequestInit = {},
  target: "cloud" | "local" = "cloud",
) => apiFetch(target, path, init);

function Harness() {
  const [projectId, setProjectId] = useState(
    "019fbb95-cd76-7920-93fa-e23ba755ee40",
  );
  const detail = new URLSearchParams(window.location.search).has("detail");
  const clipId = projectId.endsWith("40")
    ? "019fbb95-cd76-7920-93fa-e23ba755ee41"
    : "019fbb95-cd76-7920-93fa-e23ba755ee45";
  const sourceId = "019fbb95-cd76-7920-93fa-e23ba755ee48";
  const now = "2026-11-20T12:00:00.000Z";
  const [canWrite, setCanWrite] = useState(true);
  const item = LibraryItemSchema.parse({
    id: clipId,
    projectId,
    sourceId,
    kind: "clip",
    content: {
      startMs: 0,
      endMs: 12000,
      text: "Synthetic selection",
    },
    notes: "",
    topics: [],
    createdBy: "019fbb95-cd76-7920-93fa-e23ba755ee36",
    version: 1,
    createdAt: now,
    updatedAt: now,
  });
  if (item.kind !== "clip") throw new Error("Expected fixture clip");
  return createElement(
    "main",
    { className: detail ? "research-project" : undefined },
    createElement(
      "button",
      {
        onClick: () => setProjectId("019fbb95-cd76-7920-93fa-e23ba755ee44"),
      },
      "Switch fixture project",
    ),
    detail
      ? createElement(
          "button",
          { onClick: () => setCanWrite(false) },
          "Make read-only",
        )
      : null,
    detail
      ? createElement(DesktopLibraryDetailExport, {
          request: fixtureCloudRequest,
          item,
          source: LibrarySourceSchema.parse({
            id: sourceId,
            projectId,
            kind: "youtube",
            version: 1,
            bibliography: {
              title: { value: "Synthetic clip", state: "confirmed" },
            },
            sourceIdentity: {
              schemaVersion: 1,
              provider: "youtube",
              providerMediaId: "abcdefghijk",
              canonicalUrl: "https://www.youtube.com/watch?v=abcdefghijk",
            },
            details: {},
          }),
          canWrite,
          authorization: "desktop-connected",
        })
      : createElement(ClipQueue, {
          projectId,
          authorization: "desktop-connected",
          request: async (path) => {
            if (path === `/api/projects/${projectId}/clip-tags`) return [];
            // Optional preset lookup is allowed to be unavailable.
            throw new Error("No fixture cloud response for " + path);
          },
          onOpenSourceClip: () => {
            throw new Error("Unexpected source navigation");
          },
        }),
  );
}

createRoot(document.getElementById("root")!).render(createElement(Harness));
