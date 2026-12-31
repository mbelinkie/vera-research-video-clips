import { act } from "react";
import { expect, it, vi } from "vitest";
import { LibraryImportMarkView } from "./library-import-mark-view.tsx";
import { libraryImportMark } from "./library-import-mark.ts";
import { useLibraryImportOrigin } from "./library-import-origin-read.ts";
import {
  importMarkItem as item,
  importMarkOrigin as origin,
} from "./test-support/import-mark-fixtures.ts";
import { deferredResponse, renderPanel } from "./test-support/render-panel.ts";
import type { ResearchRequest } from "./research-library-data.ts";

it("mounts only eligible links, exposes the renamed tooltip on focus and dismisses on Escape", async () => {
  const mark = libraryImportMark(item, "", origin)!;
  const panel = await renderPanel(<LibraryImportMarkView mark={mark} />);
  try {
    const link = panel.find<HTMLAnchorElement>("a");
    expect(link.textContent).toBe("Original project");
    expect(link.getAttribute("href")).toBe(mark.href);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener");
    const tooltip = panel.find<HTMLElement>('[role="tooltip"]');
    expect(tooltip.hidden).toBe(true);
    const event = (type: string, props = {}) =>
      Object.assign(new window.Event(type, { bubbles: true }), props);
    await act(async () => {
      link.dispatchEvent(event("focusin"));
    });
    expect(tooltip.hidden).toBe(false);
    expect(tooltip.textContent).toContain("now called Renamed project");
    expect(tooltip.textContent).toContain("in a new tab");
    expect(link.getAttribute("aria-describedby")).toBe(tooltip.id);
    await act(async () => {
      link.dispatchEvent(event("keydown", { key: "Escape" }));
    });
    expect(tooltip.hidden).toBe(true);
    await act(async () => {
      link.dispatchEvent(event("focusin"));
    });
    await act(async () => {
      link.dispatchEvent(event("focusout"));
    });
    expect(tooltip.hidden).toBe(true);
    await panel.rerender(
      <LibraryImportMarkView mark={libraryImportMark(item)} />,
    );
    expect(panel.host.querySelector("a,button")).toBeNull();
    expect(panel.host.textContent).not.toContain("no longer");
    const { currentProjectName: _, ...identity } = origin;
    await panel.rerender(
      <LibraryImportMarkView
        mark={libraryImportMark(item, "", {
          ...identity,
          access: "unavailable",
        })}
      />,
    );
    expect(panel.host.querySelector("a,button")).toBeNull();
    expect(panel.host.textContent).toContain("you no longer have access to it");
    await panel.rerender(
      <LibraryImportMarkView
        mark={libraryImportMark(item, "", { ...identity, access: "archived" })}
      />,
    );
    expect(panel.host.querySelector("a,button")).toBeNull();
    expect(panel.host.textContent).toContain("Original project");
    expect(panel.host.textContent).not.toContain("no longer");
    await panel.rerender(<LibraryImportMarkView />);
    expect(panel.host.querySelector("[data-f=from-block]")).toBeNull();
    const open = vi.fn();
    await panel.rerender(<LibraryImportMarkView mark={mark} onOpen={open} />);
    await act(async () => {
      panel.click(panel.button("Original project"));
    });
    expect(open).toHaveBeenCalledWith(mark.address);
    expect(panel.host.querySelector("a")).toBeNull();
    // The owner front door has no preload/onOpen callback.
    vi.stubGlobal("navigator", {
      userAgent: "Mozilla/5.0 Chrome/132.0 Electron/34.0.0",
    });
    await panel.rerender(<LibraryImportMarkView mark={mark} />);
    const ownerLink = panel.find<HTMLAnchorElement>("a");
    expect(ownerLink.getAttribute("href")).toBe(mark.href);
    expect(ownerLink.getAttribute("target")).toBeNull();
    expect(ownerLink.getAttribute("rel")).toBeNull();
    await act(async () => {
      ownerLink.dispatchEvent(event("focusin"));
    });
    expect(
      panel.find<HTMLElement>('[role="tooltip"]').textContent,
    ).not.toContain("in a new tab");
  } finally {
    await panel.unmount();
  }
});

it("retires link receipts immediately on refresh or scope change and ignores late success", async () => {
  const late = deferredResponse();
  const requests = [
    Promise.resolve(Response.json(origin)),
    late.promise,
    Promise.resolve(Response.json({}, { status: 503 })),
  ];
  const request = vi.fn<ResearchRequest>(() => requests.shift()!);
  const scope = {};
  function View({ refresh, scope }: { refresh: number; scope: object }) {
    const live = useLibraryImportOrigin(
      request,
      item.projectId,
      item,
      scope,
      true,
      refresh,
    );
    return <LibraryImportMarkView mark={libraryImportMark(item, "", live)} />;
  }
  const panel = await renderPanel(<View scope={scope} refresh={0} />);
  try {
    await vi.waitFor(() =>
      expect(panel.host.querySelector("a")).not.toBeNull(),
    );
    await panel.rerender(<View scope={scope} refresh={1} />);
    expect(panel.host.querySelector("a")).toBeNull();
    await panel.rerender(<View scope={{}} refresh={1} />);
    await act(async () => {
      late.resolve(Response.json(origin));
    });
    expect(panel.host.querySelector("a")).toBeNull();
    expect(panel.host.textContent).not.toContain("no longer");
    expect(request).toHaveBeenCalledTimes(3);
  } finally {
    await panel.unmount();
  }
});
