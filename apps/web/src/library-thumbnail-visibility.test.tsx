import { act, StrictMode, useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import {
  observeLibraryThumbnailRows,
  useLibraryThumbnailVisibility,
} from "./library-thumbnail-visibility.ts";
import { useResearchImage } from "./research-catalog.tsx";
import { renderPanel, deferredResponse } from "./test-support/render-panel.ts";
import type { ResearchRequest } from "./research-library-data.ts";
import {
  thumbnailRaster,
  displayRaster,
} from "../../../tests/perf/fixtures/image-raster.ts";

type Entry = Pick<IntersectionObserverEntry, "target" | "isIntersecting">;
class TestObserver {
  static current: TestObserver;
  targets = new Set<Element>();
  disconnected = false;
  constructor(private callback: (entries: Entry[]) => void) {
    TestObserver.current = this;
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.disconnected = true;
    this.targets.clear();
  }
  emit(entries: Entry[]) {
    this.callback(entries);
  }
  show(...ids: string[]) {
    this.callback(
      [...this.targets].map((target) => ({
        target,
        isIntersecting: ids.includes(target.getAttribute("data-row") ?? ""),
      })),
    );
  }
}

class TestMutationObserver {
  static current: TestMutationObserver;
  disconnected = false;
  constructor(private callback: () => void) {
    TestMutationObserver.current = this;
  }
  observe() {}
  disconnect() {
    this.disconnected = true;
  }
  reconcile() {
    this.callback();
  }
}

const raster = thumbnailRaster();
const fullRaster = displayRaster();
const ids = Array.from({ length: 30 }, (_, index) => String(index));
const response = (bytes = raster) =>
  new Response(new Uint8Array(bytes), {
    headers: { "content-type": "image/png" },
  });

function PictureRow({
  id,
  request,
  revision,
  visible,
}: {
  id: string;
  request: ResearchRequest;
  revision: number;
  visible: boolean;
}) {
  const image = useResearchImage(
    request,
    visible ? `/project/stills/${id}/thumbnail` : undefined,
    revision,
  );
  return (
    <div data-row={id} role="option" tabIndex={id === "0" ? 0 : -1}>
      <span style={{ width: 76, height: 44 }}>
        {image?.url ? <img alt="" src={image.url} /> : "Placeholder"}
      </span>
    </div>
  );
}

function Fixture({
  request,
  revision = 1,
  enabled = true,
  eager = false,
  rows = ids,
}: {
  request: ResearchRequest;
  revision?: number;
  enabled?: boolean;
  eager?: boolean;
  rows?: string[];
}) {
  const [list, setList] = useState<HTMLDivElement | null>(null);
  const visible = useLibraryThumbnailVisibility(list, enabled);
  return (
    <div role="listbox" ref={setList}>
      {rows.map((id) => (
        <PictureRow
          key={id}
          id={id}
          request={request}
          revision={revision}
          visible={eager || visible(id)}
        />
      ))}
    </div>
  );
}

let panel: Awaited<ReturnType<typeof renderPanel>> | undefined;
const decode = vi.fn(async () => {});
const create = vi.fn();
const revoke = vi.fn();
let counter = 0;
function instrument() {
  decode.mockClear();
  create.mockReset().mockImplementation(() => `blob:generated-${++counter}`);
  revoke.mockClear();
  vi.stubGlobal("IntersectionObserver", TestObserver);
  vi.stubGlobal("MutationObserver", TestMutationObserver);
  vi.stubGlobal(
    "Image",
    class {
      src = "";
      decode = decode;
    },
  );
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = create;
      static revokeObjectURL = revoke;
    },
  );
}

afterEach(async () => {
  await panel?.unmount();
  panel = undefined;
  vi.unstubAllGlobals();
});

test("StrictMode requests each mounted picture once and reauthorizes after hiding", async () => {
  instrument();
  const request = vi.fn<ResearchRequest>(async () => response());
  const picture = (visible: boolean) => (
    <StrictMode>
      {visible && <PictureRow id="0" request={request} revision={1} visible />}
    </StrictMode>
  );
  panel = await renderPanel(picture(false));
  expect(request).not.toHaveBeenCalled();
  await panel.rerender(picture(true));
  expect(request).toHaveBeenCalledTimes(1);
  const firstUrl = panel.find("img").getAttribute("src");
  await panel.rerender(picture(false));
  expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  expect(revoke).toHaveBeenCalledWith(firstUrl);
  expect(panel.host.querySelector("img")).toBeNull();
  await panel.rerender(picture(true));
  expect(request).toHaveBeenCalledTimes(2);
  expect(panel.find("img").getAttribute("src")).not.toBe(firstUrl);
});

test("generated workload: 30 eager transfers/decodes vs only visible rows; scroll, hide and reopen reauthorize", async () => {
  instrument();
  const request = vi.fn<ResearchRequest>(async () => response());
  panel = await renderPanel(<Fixture request={request} eager />);
  expect(request).toHaveBeenCalledTimes(30);
  expect(decode).toHaveBeenCalledTimes(30);
  const eagerBytes = request.mock.calls.length * raster.length;
  await panel.unmount();
  panel = undefined;

  instrument();
  request.mockClear();
  panel = await renderPanel(<Fixture request={request} />);
  expect(request).not.toHaveBeenCalled();
  const observer = TestObserver.current;
  expect(observer.targets.size).toBe(30);
  await act(async () => observer.show("0", "1", "2", "3", "4"));
  expect(request).toHaveBeenCalledTimes(5);
  expect(decode).toHaveBeenCalledTimes(5);
  expect(request.mock.calls.length * raster.length).toBe(eagerBytes / 6);
  expect(fullRaster.length).toBeGreaterThan(raster.length);
  expect(panel.host.querySelectorAll("img")).toHaveLength(5);
  expect(panel.find('[data-row="0"]').getAttribute("tabindex")).toBe("0");
  expect(panel.find("img").getAttribute("alt")).toBe("");
  await act(async () => observer.show("0", "1", "2", "3", "4"));
  expect(request).toHaveBeenCalledTimes(5);
  await act(async () => observer.show("3", "4", "5", "6", "7"));
  expect(request).toHaveBeenCalledTimes(8);
  expect(revoke).toHaveBeenCalledTimes(3);
  expect(panel.host.querySelectorAll("img")).toHaveLength(5);
  await panel.rerender(<Fixture request={request} enabled={false} />);
  expect(observer.disconnected).toBe(true);
  expect(revoke).toHaveBeenCalledTimes(8);
  expect(panel.host.querySelectorAll("img")).toHaveLength(0);
  await panel.rerender(<Fixture request={request} />);
  await act(async () => TestObserver.current.show("3", "4"));
  expect(request).toHaveBeenCalledTimes(10);
  expect(
    request.mock.calls.every(([, init]) => init?.cache === "no-store"),
  ).toBe(true);
  console.info(
    JSON.stringify({
      eagerRequests: 30,
      eagerBytes,
      eagerDecodes: 30,
      initialVisibleRequests: 5,
      initialVisibleBytes: raster.length * 5,
      initialVisibleDecodes: 5,
      thumbnailBytes: raster.length,
      displayBytes: fullRaster.length,
    }),
  );
});

test("revision, request scope and delayed responses cannot publish stale pictures", async () => {
  instrument();
  const old = deferredResponse();
  const request = vi
    .fn<ResearchRequest>()
    .mockImplementationOnce(() => old.promise)
    .mockImplementation(async () => response());
  panel = await renderPanel(<Fixture request={request} rows={["0"]} />);
  await act(async () => TestObserver.current.show("0"));
  const signal = request.mock.calls[0]?.[1]?.signal;
  await panel.rerender(<Fixture request={request} revision={2} rows={["0"]} />);
  expect(signal?.aborted).toBe(true);
  const fresh = panel.find("img").getAttribute("src");
  await act(async () => old.resolve(response()));
  expect(panel.find("img").getAttribute("src")).toBe(fresh);
  expect(decode).toHaveBeenCalledTimes(1);
  const unavailable = vi.fn<ResearchRequest>(
    async () => new Response(null, { status: 403 }),
  );
  await panel.rerender(
    <Fixture request={unavailable} revision={2} rows={["0"]} />,
  );
  expect(revoke).toHaveBeenCalledWith(fresh);
  expect(panel.host.querySelector("img")).toBeNull();
  expect(panel.find('[data-row="0"]').textContent).toContain("Placeholder");
  expect(unavailable).toHaveBeenCalledTimes(1);
});

test("membership changes unobserve departed rows and cannot publish late entries", async () => {
  instrument();
  const request = vi.fn<ResearchRequest>(async () => response());
  panel = await renderPanel(<Fixture request={request} rows={["0", "1"]} />);
  const observer = TestObserver.current;
  const mutations = TestMutationObserver.current;
  await act(async () => observer.show("0"));
  expect(request).toHaveBeenCalledTimes(1);
  const retired = panel.find("img").getAttribute("src");
  await panel.rerender(<Fixture request={request} rows={["1", "2"]} />);
  await act(async () => mutations.reconcile());
  expect(revoke).toHaveBeenCalledWith(retired);
  expect(observer.targets.size).toBe(2);
  await act(async () => observer.show("2"));
  expect(request).toHaveBeenCalledTimes(2);
  expect(panel.find('[data-row="2"] img')).toBeTruthy();
  await panel.rerender(
    <Fixture request={request} rows={["1", "2"]} enabled={false} />,
  );
  expect(mutations.disconnected).toBe(true);
  await act(async () => {
    observer.show("1");
    mutations.reconcile();
  });
  expect(request).toHaveBeenCalledTimes(2);
  expect(panel.host.querySelector("img")).toBeNull();
});

test("a thumbnail leaving the viewport during decode revokes its URL and never paints", async () => {
  instrument();
  const pending = deferredResponse();
  decode.mockImplementationOnce(async () => {
    await pending.promise;
  });
  const request = vi.fn<ResearchRequest>(async () => response());
  panel = await renderPanel(<Fixture request={request} rows={["0"]} />);
  await act(async () => TestObserver.current.show("0"));
  expect(decode).toHaveBeenCalledTimes(1);
  const objectUrl = create.mock.results[0]?.value;
  expect(objectUrl).toBeTruthy();
  await act(async () => TestObserver.current.show());
  expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  expect(revoke).toHaveBeenCalledWith(objectUrl);
  await act(async () => pending.resolve(response()));
  expect(panel.host.querySelector("img")).toBeNull();
  await act(async () => TestObserver.current.show("0"));
  expect(request).toHaveBeenCalledTimes(2);
  expect(panel.find("img").getAttribute("src")).not.toBe(objectUrl);
});

test("disconnected observer ignores already queued entries from the retired list", async () => {
  instrument();
  panel = await renderPanel(
    <div data-list>
      <div data-row="0" />
    </div>,
  );
  const list = panel.find("[data-list]") as HTMLElement;
  const row = panel.find('[data-row="0"]');
  const publish = vi.fn();
  const stop = observeLibraryThumbnailRows(list, publish);
  const observer = TestObserver.current;
  stop();
  observer.emit([{ target: row, isIntersecting: true }]);
  expect(publish).not.toHaveBeenCalled();
});
