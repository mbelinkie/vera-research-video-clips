import { afterEach, expect, test, vi } from "vitest";
import { act } from "react";

import { renderPanel } from "./test-support/render-panel.ts";

const list = "./archived-list.tsx";
afterEach(() => {
  vi.doUnmock(list);
  vi.resetModules();
});

const settle = () => act(async () => new Promise((done) => setTimeout(done)));

async function show(request: () => Promise<unknown>) {
  const { ArchivedProjects } = await import("./archived-projects.tsx");
  const panel = await renderPanel(
    <ArchivedProjects request={request} onRestored={async () => {}} />,
  );
  const link = panel.find<HTMLButtonElement>("[data-archived-link]");
  const press = () => act(async () => link.click());
  const body = () =>
    panel.host.querySelector(".archived-body")?.textContent ?? "";
  return { panel, press, body };
}

test("955 the Archived link names what it waits for, then shows the list", async () => {
  let arrive!: () => void;
  const code = new Promise<void>((done) => (arrive = done));
  vi.doMock(list, async (original) => {
    await code;
    return await original();
  });
  const request = vi.fn(async () => []);
  const { panel, press, body } = await show(request);
  await settle();
  expect(request).not.toHaveBeenCalled();

  await press();
  expect(body()).toBe("Loading archived projects…");
  arrive();
  await vi.waitFor(async () => {
    await settle();
    expect(body()).toBe("No archived projects.");
  });
  expect(request).toHaveBeenCalledTimes(1);

  // Closed and opened again, it reads the list again.
  await press();
  expect(body()).toBe("");
  await press();
  await settle();
  expect(body()).toBe("No archived projects.");
  expect(request).toHaveBeenCalledTimes(2);
  await panel.unmount();
});

test("955 the Archived link says so when its code can’t load", async () => {
  vi.doMock(list, () => {
    throw new TypeError("Failed to fetch dynamically imported module");
  });
  const { panel, press, body } = await show(async () => []);
  await press();
  await vi.waitFor(async () => {
    await settle();
    expect(panel.find("[role=alert]").textContent).toBe(
      "Archived projects didn’t load. Reload the page, then open them again.",
    );
  });
  await press();
  expect(body()).toBe("");
  await panel.unmount();
});
