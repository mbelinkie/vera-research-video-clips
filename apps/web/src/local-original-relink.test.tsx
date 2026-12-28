import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, expect, it, vi } from "vitest";
import {
  LocalOriginalStatus,
  localFilePath,
  useLocalOriginal,
} from "./local-file-player.tsx";
import { deferredResponse } from "./test-support/render-panel.ts";

afterEach(() => vi.unstubAllGlobals());

it("checks a ready original only once on a StrictMode mount", async () => {
  const { document, window } = parseHTML(
    "<html><body><div id='root'></div></body></html>",
  );
  vi.stubGlobal(
    "window",
    Object.create(window, {
      researchVideoDesktop: { value: { chooseLocalFile: vi.fn() } },
    }),
  );
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const request = vi.fn(async () =>
    Response.json({ status: "relink_required" }),
  );
  function Original() {
    const original = useLocalOriginal(request, "project", "source");
    return <LocalOriginalStatus original={original} canWrite />;
  }
  const root = createRoot(
    document.getElementById("root")! as unknown as HTMLElement,
  );
  try {
    await act(async () =>
      root.render(
        <StrictMode>
          <Original />
        </StrictMode>,
      ),
    );
    expect(request).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="status"]')?.textContent).toBe(
      "Relink required on this Mac",
    );
  } finally {
    await act(async () => root.unmount());
  }
});

it.each(["available", "relink_required"] as const)(
  "shows the result of a relink whose reply failed when the new check reports %s",
  async (status) => {
    const { document, window } = parseHTML(
      "<html><body><div id='root'></div></body></html>",
    );
    const projectId = "fixture-project";
    const sourceId = "fixture-source";
    const message = "The relink could not be confirmed.";
    const chooseLocalFile = vi.fn(async () => {
      throw new Error(message);
    });
    vi.stubGlobal(
      "window",
      Object.create(window, {
        researchVideoDesktop: { value: { chooseLocalFile } },
      }),
    );
    vi.stubGlobal("document", document);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const freshCheck = deferredResponse();
    const request = vi
      .fn<() => Promise<Response>>()
      .mockImplementationOnce(async () =>
        Response.json({ status: "relink_required" }),
      )
      .mockImplementationOnce(() => freshCheck.promise);
    function Original() {
      const original = useLocalOriginal(request, projectId, sourceId);
      return <LocalOriginalStatus original={original} canWrite />;
    }
    const root = createRoot(
      document.getElementById("root")! as unknown as HTMLElement,
    );
    try {
      await act(async () => root.render(<Original />));
      const relink = document.querySelector("button")!;
      expect(relink.textContent).toBe("Relink");
      await act(async () => {
        relink.dispatchEvent(new window.Event("click", { bubbles: true }));
      });
      expect(chooseLocalFile).toHaveBeenCalledExactlyOnceWith({
        projectId,
        sourceId,
      });
      expect(request).toHaveBeenCalledTimes(2);
      expect(request).toHaveBeenLastCalledWith(
        localFilePath(projectId, sourceId) + "/availability",
        { signal: expect.any(AbortSignal) },
        "local",
      );
      expect(document.querySelector('[role="alert"]')?.textContent).toBe(
        message,
      );
      await act(async () => freshCheck.resolve(Response.json({ status })));
      if (status === "available") {
        expect(document.querySelector('[role="status"]')?.textContent).toBe(
          "Original available on this Mac",
        );
        expect(document.querySelector('[role="alert"]')).toBeNull();
      } else {
        expect(document.querySelector('[role="status"]')?.textContent).toBe(
          "Relink required on this Mac",
        );
        expect(document.querySelector('[role="alert"]')?.textContent).toBe(
          message,
        );
      }
    } finally {
      await act(async () => root.unmount());
    }
  },
);
