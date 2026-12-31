import { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, expect, it, vi } from "vitest";
import {
  LibraryItemSchema,
  LibrarySourceSchema,
} from "@research-video/contracts";
import { DesktopLibraryDetailExport } from "./library-detail-export.tsx";
import { localFilePath, useLocalOriginal } from "./local-file-player.tsx";
import type { ResearchRequest } from "./research-library-data.ts";

afterEach(() => vi.unstubAllGlobals());

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const sourceId = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const itemId = "019fbb95-cd76-7920-93fa-e23ba755ee43";
const item = LibraryItemSchema.parse({
  id: itemId,
  projectId,
  sourceId,
  kind: "clip",
  content: { startMs: 1000, endMs: 2000, text: "Synthetic" },
  notes: "",
  topics: [],
  createdBy: projectId,
  version: 1,
  createdAt: "2026-11-20T12:00:00.000Z",
  updatedAt: "2026-11-20T12:00:00.000Z",
});
const source = LibrarySourceSchema.parse({
  id: sourceId,
  projectId,
  kind: "local_video",
  version: 1,
  bibliography: {},
  details: {
    localFile: { sha256: "a".repeat(64), byteSize: 100, format: "mp4" },
  },
});

it.each([true, false])(
  "shows the verified-original refusal in Export (canWrite=%s) without enabling export",
  async (canWrite) => {
    if (item.kind !== "clip") throw new Error("Fixture must be a clip");
    const clip = item;
    const { document, window } = parseHTML(
      "<html><body><div id='root'></div></body></html>",
    );
    let status: "available" | "relink_required" = "available";
    const chooseLocalFile = vi.fn(async () => {
      status = "available";
      return source;
    });
    vi.stubGlobal(
      "window",
      Object.create(window, {
        researchVideoDesktop: { value: { chooseLocalFile } },
      }),
    );
    vi.stubGlobal("document", document);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const path = localFilePath(projectId, sourceId) + "/availability";
    const request = vi.fn<ResearchRequest>(async (url, _init, target) => {
      if (url === path && target === "local") return Response.json({ status });
      return Response.json({}, { status: 404 });
    });
    function Panel() {
      const original = useLocalOriginal(request, projectId, sourceId);
      return (
        <DesktopLibraryDetailExport
          request={request}
          item={clip}
          source={source}
          canWrite={canWrite}
          authorization="fixture"
          original={original}
        />
      );
    }
    const root = createRoot(
      document.getElementById("root")! as unknown as HTMLElement,
    );
    const click = async (element: Element) => {
      await act(async () =>
        element.dispatchEvent(new window.Event("click", { bubbles: true })),
      );
    };
    try {
      await act(async () => root.render(<Panel />));
      const toggle = document.querySelector('[data-f="export"]')!;
      // The original moves while the Library detail is already mounted.
      status = "relink_required";
      await click(toggle);
      const sheet = document.querySelector('[data-f="export-sheet"]')!;
      expect(sheet.querySelector('[role="status"]')?.textContent).toBe(
        "Relink required on this Mac",
      );
      const start = sheet.querySelector('[data-f="export-start"]')!;
      expect(start.hasAttribute("disabled")).toBe(true);
      const relink = Array.from(sheet.querySelectorAll("button")).find(
        (button) => button.textContent === "Relink",
      );
      if (canWrite) {
        expect(relink).toBeDefined();
        await click(relink!);
        expect(chooseLocalFile).toHaveBeenCalledExactlyOnceWith({
          projectId,
          sourceId,
        });
        expect(sheet.querySelector('[role="status"]')?.textContent).toBe(
          "Original available on this Mac",
        );
        expect(start.hasAttribute("disabled")).toBe(true);
        expect(sheet.textContent).toContain(
          "This source has no supported local export candidate.",
        );
      } else {
        expect(relink).toBeUndefined();
        expect(chooseLocalFile).not.toHaveBeenCalled();
      }
      await click(toggle);
      if (!canWrite)
        expect(toggle.textContent).toContain("Relink required on this Mac");
      expect(
        request.mock.calls.filter(([url]) => url === path).length,
      ).toBeGreaterThanOrEqual(2);
      expect(
        request.mock.calls.every(
          ([, init]) => !init?.method || init.method === "GET",
        ),
      ).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  },
);
