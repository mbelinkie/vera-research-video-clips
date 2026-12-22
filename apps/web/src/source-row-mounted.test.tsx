import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LibrarySourceSchema } from "@research-video/contracts";
import { VisibleSourceRow } from "./research-catalog.tsx";
import * as researchRefresh from "./research-refresh.ts";
import { renderPanel, deferredResponse } from "./test-support/render-panel.ts";
import { deferred } from "./test-support/render-record-hook.ts";
import type {
  CountedSource,
  ResearchRequest,
} from "./research-library-data.ts";
import { processingItem } from "../../../tests/fixtures/batches/source-processing.ts";

const projectId = "00000000-0000-4000-8000-000000000001";
const sourceId = "00000000-0000-4000-8000-000000000002";
const member = "00000000-0000-4000-8000-000000000003";
const other = "00000000-0000-4000-8000-000000000004";
const sha256 = "a".repeat(64);
const source = (kind = "image", details: object = {}): CountedSource => ({
  ...LibrarySourceSchema.parse({
    id: sourceId,
    projectId,
    version: 1,
    kind,
    bibliography: { title: { value: "Synthetic source", state: "confirmed" } },
    details,
    ...(kind === "youtube"
      ? {
          sourceIdentity: {
            schemaVersion: 1,
            provider: "youtube",
            providerMediaId: "abcdefghijk",
            canonicalUrl: "https://www.youtube.com/watch?v=abcdefghijk",
          },
        }
      : {}),
  }),
  loggedCounts: [],
});
const localImage = source("image", {
  localFile: { sha256, byteSize: 100, format: "png" },
});
const png = () =>
  new Response(new Uint8Array([1, 2, 3]), {
    headers: { "content-type": "image/png" },
  });
const options = (request: ResearchRequest, s = localImage) => ({
  source: s,
  projectId,
  request,
  userId: member,
  memberList: undefined,
  enabled: true,
  refresh: 0,
  transcriptReady: false,
  item: undefined,
  wide: true,
  fresh: false,
  canWrite: false,
  onOpen: vi.fn(),
  onToggleHidden: vi.fn(),
  onProcessingRefresh: vi.fn(),
});
let panel: Awaited<ReturnType<typeof renderPanel>> | undefined;

function rasterMock(decode: () => Promise<void> = async () => {}) {
  const create = vi
    .spyOn(URL, "createObjectURL")
    .mockReturnValue("blob:verified");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.stubGlobal(
    "Image",
    class {
      src = "";
      decode = decode;
    },
  );
  return { create, revoke };
}
afterEach(async () => {
  await panel?.unmount();
  panel = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("mounted Sources row media boundary", () => {
  it("renders non-media source kinds without mounting a reader", async () => {
    const read = vi.spyOn(researchRefresh, "useResearchRead");
    const request = vi.fn(async () => new Response(null, { status: 404 }));
    const props = options(request, source("web_page"));
    panel = await renderPanel(<VisibleSourceRow {...props} />);
    expect(panel.host.textContent).toContain("Synthetic source");
    expect(panel.host.textContent).toContain("Text pending");
    await panel.rerender(
      <VisibleSourceRow {...props} refresh={1} wide={false} />,
    );
    expect(panel.host.textContent).toContain("Text pending");
    expect(read).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("avoids empty still lookups and follows counted-source changes", async () => {
    const pending = deferredResponse();
    const request = vi.fn(
      async (_path: string, _init?: RequestInit) => pending.promise,
    );
    const props = options(request, source());
    panel = await renderPanel(<VisibleSourceRow {...props} />);
    expect(request).not.toHaveBeenCalled();
    const row = panel.host.firstElementChild;
    expect(row).not.toBeNull();
    const counted: CountedSource = {
      ...props.source,
      loggedCounts: [{ kind: "still", count: 1 }],
    };
    await panel.rerender(<VisibleSourceRow {...props} source={counted} />);
    expect(panel.host.firstElementChild).toBe(row);
    expect(request).toHaveBeenCalledExactlyOnceWith(
      `/api/projects/${projectId}/items?kind=still&sourceId=${sourceId}&hidden=exclude&limit=9&offset=0`,
      { signal: expect.any(AbortSignal) },
      undefined,
    );
    const signal = request.mock.calls[0]![1]?.signal;
    await panel.rerender(<VisibleSourceRow {...props} />);
    expect(signal?.aborted).toBe(true);
    expect(panel.host.firstElementChild).toBe(row);
    await act(async () => pending.resolve(Response.json([])));
    expect(request).toHaveBeenCalledTimes(1);
    expect(panel.host.querySelector("img")).toBeNull();
  });

  it.each([true, false])(
    "shows decoded exact source thumbnail and readiness, wide=%s",
    async (wide) => {
      const { create, revoke } = rasterMock();
      const request = vi.fn(async () => png());
      const props = { ...options(request), wide };
      panel = await renderPanel(<VisibleSourceRow {...props} />);
      expect(panel.host.querySelector("img")?.getAttribute("src")).toBe(
        "blob:verified",
      );
      expect(panel.host.textContent).toContain("Ready");
      expect(request).toHaveBeenCalledExactlyOnceWith(
        "/api/projects/" +
          projectId +
          "/local-files/" +
          sourceId +
          "/thumbnail",
        { signal: expect.any(AbortSignal), cache: "no-store" },
      );
      expect(create).toHaveBeenCalledTimes(1);
      await panel.rerender(<VisibleSourceRow {...props} enabled={false} />);
      expect(panel.host.querySelector("img")).toBeNull();
      expect(panel.host.textContent).not.toContain("Ready");
      expect(revoke).toHaveBeenCalledWith("blob:verified");
    },
  );

  it("shows a kept file import with an Original image URL as Ready", async () => {
    rasterMock();
    const originalUrl = "https://example.test/original.png";
    const asset = {
      versionId: "v1",
      sha256,
      byteCount: 100,
      mimeType: "image/png",
      width: 10,
      height: 10,
    };
    const receipt = {
      id: other,
      projectId,
      sourceId,
      kind: "still",
      content: {},
      createdBy: member,
      version: 1,
      notes: "",
      topics: [],
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    };
    const request = vi.fn(async (path: string) => {
      if (path.includes("/items?")) return Response.json([receipt]);
      if (path.endsWith("/assets"))
        return Response.json({
          assets: { original: asset, display: asset, thumbnail: asset },
          provenance: {
            kind: "file",
            sourceUrl: originalUrl,
            inputSha256: sha256,
          },
        });
      expect(path).toBe(
        `/api/projects/${projectId}/stills/${other}/assets/thumbnail`,
      );
      return png();
    });
    panel = await renderPanel(
      <VisibleSourceRow
        {...options(request, {
          ...source("image", { originalUrl }),
          loggedCounts: [{ kind: "still", count: 1 }],
        })}
      />,
    );
    expect(panel.host.querySelector("img")?.getAttribute("src")).toBe(
      "blob:verified",
    );
    expect(panel.host.textContent).toContain("Ready");
  });

  it.each([401, 403, 404, 503])(
    "falls back on refused or missing bytes (%s)",
    async (status) => {
      const { create } = rasterMock();
      panel = await renderPanel(
        <VisibleSourceRow
          {...options(async () => new Response(null, { status }))}
        />,
      );
      expect(panel.host.querySelector("img")).toBeNull();
      expect(panel.host.textContent).not.toContain("Ready");
      expect(create).not.toHaveBeenCalled();
    },
  );

  it("refuses invalid MIME and failed decode, and releases failed object URLs", async () => {
    const { create, revoke } = rasterMock(async () => {
      throw new Error("not a raster");
    });
    const props = options(
      async () =>
        new Response("not an image", {
          headers: { "content-type": "text/html" },
        }),
    );
    panel = await renderPanel(<VisibleSourceRow {...props} />);
    expect(create).not.toHaveBeenCalled();
    await panel.rerender(
      <VisibleSourceRow {...props} request={async () => png()} />,
    );
    expect(create).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith("blob:verified");
    expect(panel.host.querySelector("img")).toBeNull();
    expect(panel.host.textContent).not.toContain("Ready");
  });

  it("does not publish a late image receipt after a scope switch", async () => {
    const pending = deferredResponse();
    const { create } = rasterMock();
    const request = vi.fn(
      async (_path: string, _init?: RequestInit) => pending.promise,
    );
    const props = options(request);
    panel = await renderPanel(<VisibleSourceRow {...props} />);
    expect(request).toHaveBeenCalledTimes(1);
    const signal = request.mock.calls[0]![1]?.signal;
    await panel.rerender(<VisibleSourceRow {...props} projectId={other} />);
    expect(signal?.aborted).toBe(true);
    await act(async () => pending.resolve(png()));
    expect(create).not.toHaveBeenCalled();
    expect(panel.host.querySelector("img")).toBeNull();
    expect(panel.host.textContent).not.toContain("Ready");
  });

  it("drops a late decode after auth change and does not reuse its object URL", async () => {
    const decode = deferred<void>();
    const { create, revoke } = rasterMock(() => decode.promise);
    const props = options(async () => png());
    panel = await renderPanel(<VisibleSourceRow {...props} />);
    expect(create).toHaveBeenCalledTimes(1);
    await panel.rerender(
      <VisibleSourceRow
        {...props}
        userId={other}
        request={async () => new Response(null, { status: 403 })}
      />,
    );
    expect(revoke).toHaveBeenCalledWith("blob:verified");
    await act(async () => decode.resolve());
    expect(panel.host.querySelector("img")).toBeNull();
    expect(panel.host.textContent).not.toContain("Ready");
  });

  it("shows only positive saved audio evidence, clears it on scoped refusal", async () => {
    const transcript = {
      audioSha256: sha256,
      language: "en",
      model: "synthetic",
      segments: [{ startMs: 0, endMs: 100, text: "Synthetic speech" }],
    };
    const request = vi.fn(async () => Response.json({ transcript }));
    const props = options(request, source("audio", { role: "speech" }));
    panel = await renderPanel(<VisibleSourceRow {...props} />);
    expect(panel.host.textContent).toContain("Transcript ready");
    expect(panel.host.textContent).not.toContain("Synthetic speech");
    expect(request).toHaveBeenCalledTimes(1);
    await panel.rerender(
      <VisibleSourceRow {...props} source={{ ...props.source }} />,
    );
    expect(request).toHaveBeenCalledTimes(1);
    await panel.rerender(
      <VisibleSourceRow
        {...props}
        refresh={1}
        request={async () => new Response(null, { status: 403 })}
      />,
    );
    expect(panel.host.textContent).not.toContain("Transcript ready");
  });

  it("does not disclose saved YouTube IDs through automatic poster requests", async () => {
    const decode = vi.fn(async () => {});
    rasterMock(decode);
    const read = vi.spyOn(researchRefresh, "useResearchRead");
    const request = vi.fn(async () => png());
    panel = await renderPanel(
      <VisibleSourceRow {...options(request, source("youtube"))} />,
    );
    expect(read).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(decode).not.toHaveBeenCalled();
    expect(panel.host.querySelector("img")).toBeNull();
    expect(panel.host.textContent).not.toContain("Transcript ready");
    await panel.rerender(
      <VisibleSourceRow
        {...options(request, source("youtube"))}
        enabled={false}
      />,
    );
    expect(panel.host.querySelector("img")).toBeNull();
  });

  it("retains current processing precedence and the poster fallback", async () => {
    rasterMock(async () => {
      throw new Error("Poster unavailable");
    });
    const request = vi.fn(async () => new Response(null, { status: 404 }));
    const props = options(request, source("youtube"));
    const item = processingItem(sourceId, other, "failed");
    panel = await renderPanel(
      <VisibleSourceRow {...props} item={item} transcriptReady />,
    );
    expect(request).not.toHaveBeenCalled();
    expect(panel.host.textContent).toContain("Failed");
    expect(panel.host.textContent).not.toContain("Transcript ready");
    expect(panel.host.querySelector("img")).toBeNull();
  });
});
