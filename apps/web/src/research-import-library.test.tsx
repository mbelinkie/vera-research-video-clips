import { expect, test, vi } from "vitest";
import {
  importedLibraryReader,
  importedTargetIds,
  importSessionInterrupted,
  ImportReceiptToast,
} from "./research-import-library.tsx";
import { renderPanel } from "./test-support/render-panel.ts";
import {
  actorId,
  date,
  id,
  makeReceipt,
  makeRow,
  originId,
  targetProjectId,
} from "./research-import-test-fixtures.ts";
import { DialogImportReceiptSchema } from "@research-video/contracts";
import { itemSnapshotRows } from "../../../tests/fixtures/catalog-snapshot.ts";
import { ResearchScopeError } from "./research-library-data.ts";

const receipt = DialogImportReceiptSchema.parse({
  ...makeReceipt({
    kind: "dialog",
    operationId: id(77),
    items: [
      { originProjectId: originId, itemId: id(10), version: 1 },
      { originProjectId: originId, itemId: id(11), version: 1 },
    ],
  }),
  imported: 1,
  already: 1,
  items: [
    {
      status: "imported",
      originProjectId: originId,
      originItemId: id(10),
      requestedVersion: 1,
      originVersion: 1,
      targetItemId: id(900),
      targetVersion: 1,
    },
    {
      status: "already",
      originProjectId: originId,
      originItemId: id(11),
      requestedVersion: 1,
      originVersion: 1,
      targetItemId: id(901),
      targetVersion: 1,
    },
  ],
});
test("receipt selects only actually imported target IDs, never skipped or another actor/project", () => {
  expect(importedTargetIds(receipt, targetProjectId, actorId)).toEqual([
    id(900),
  ]);
  expect(importedTargetIds(receipt, originId, actorId)).toBeUndefined();
  expect(importedTargetIds(receipt, targetProjectId, id(88))).toBeUndefined();
  expect(
    importedTargetIds({ ...receipt, imported: 2 }, targetProjectId, actorId),
  ).toBeUndefined();
});
test("reads only receipt identities even beyond the first ordinary page; hidden and deleted targets drop out", async () => {
  const item = (n: number, hidden = false) => ({
    ...makeRow(n).item,
    projectId: targetProjectId,
    hidden,
    createdAt: n < 900 ? "2026-12-01T12:00:00.000Z" : date,
  });
  const rows = [
    ...Array.from({ length: 40 }, (_, n) => item(n + 100)),
    item(900),
    item(902, true),
    item(903),
  ];
  const request = vi.fn(async (path: string) => {
    if (path.includes("/snapshot?"))
      return Response.json(itemSnapshotRows(rows));
    return Response.json(rows.find((r) => path.includes("/items/" + r.id)));
  });
  const reader = importedLibraryReader(request, targetProjectId, [
    id(900),
    id(902),
    id(904),
  ]);
  expect((await reader(new AbortController().signal)).map((r) => r.id)).toEqual(
    [id(900)],
  );
  expect(request).toHaveBeenCalledTimes(2);
  const forged = vi.fn(async (path: string) =>
    Response.json(
      path.includes("/snapshot?") ? itemSnapshotRows(rows) : item(903),
    ),
  );
  await expect(
    importedLibraryReader(forged, targetProjectId, [id(900)])(
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(ResearchScopeError);
});
test("toast presents actual counts and a dismiss control", async () => {
  const onDismiss = vi.fn();
  const panel = await renderPanel(
    <ImportReceiptToast receipt={receipt} onDismiss={onDismiss} />,
  );
  try {
    expect(document.body.textContent).toContain(
      "Imported 1 item · 1 was already here",
    );
    panel.click(
      document.querySelector<HTMLButtonElement>(
        '[aria-label="Dismiss import notice"]',
      )!,
    );
    expect(onDismiss).toHaveBeenCalledOnce();
  } finally {
    await panel.unmount();
  }
});

test("session interruption warns only the same actor in the same project on transport change", () => {
  const request = vi.fn();
  const fresh = vi.fn();
  const prior = { open: true, request, projectId: targetProjectId, actorId };
  expect(importSessionInterrupted(prior, fresh, targetProjectId, actorId)).toBe(
    true,
  );
  expect(
    importSessionInterrupted(prior, request, targetProjectId, actorId),
  ).toBe(false);
  expect(importSessionInterrupted(prior, fresh, originId, actorId)).toBe(false);
  expect(importSessionInterrupted(prior, fresh, targetProjectId, id(88))).toBe(
    false,
  );
  expect(
    importSessionInterrupted(
      { ...prior, open: false },
      fresh,
      targetProjectId,
      actorId,
    ),
  ).toBe(false);
});
