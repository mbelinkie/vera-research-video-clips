import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  canonicalImportSelection,
  canonicalDialogSelection,
  DialogImportSelectionListSchema,
  LibraryImportRequestSchema,
  LibraryImportProvenanceSchema,
  LibraryImportReceiptSchema,
} from "./library-import.ts";

it("accepts bounded exact selections and rejects unknown fields or invalid versions", () => {
  const request = {
    originProjectId: randomUUID(),
    operationId: randomUUID(),
    items: [{ itemId: randomUUID(), version: 1 }],
  };
  expect(LibraryImportRequestSchema.parse(request)).toEqual(request);
  for (const invalid of [
    { ...request, items: [] },
    { ...request, items: Array(501).fill(request.items[0]) },
    { ...request, items: [{ ...request.items[0], version: 0 }] },
    { ...request, items: [{ ...request.items[0], version: 2_147_483_648 }] },
    {
      ...request,
      items: [{ ...request.items[0], objectKey: "not a selector" }],
    },
    { ...request, unexpected: true },
  ]) {
    expect(LibraryImportRequestSchema.safeParse(invalid).success).toBe(false);
  }
});

it("canonicalizes identical selections independent of order and rejects mixed versions", () => {
  const first = { itemId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", version: 1 };
  const second = { itemId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", version: 2 };
  expect(
    canonicalImportSelection([
      second,
      first,
      { ...first, itemId: first.itemId.toUpperCase() },
    ]),
  ).toEqual({
    ok: true,
    items: [first, second],
  });
  expect(canonicalImportSelection([first, { ...first, version: 2 }])).toEqual({
    ok: false,
  });
});

it("round trips historical provenance and a durable receipt", () => {
  const common = {
    originProjectId: randomUUID(),
    originProjectName: "Archive",
    operationId: randomUUID(),
    importedBy: randomUUID(),
    importedAt: "2026-12-25T16:00:00.000Z",
  };
  const selection = { originItemId: randomUUID(), originVersion: 3 };
  const provenance = { ...common, ...selection };
  expect(LibraryImportProvenanceSchema.parse(provenance)).toEqual(provenance);
  const receipt = {
    ...common,
    imported: 1,
    skipped: 0,
    items: [
      {
        ...selection,
        targetItemId: randomUUID(),
        targetVersion: 1,
        status: "imported",
      },
    ],
  };
  expect(LibraryImportReceiptSchema.parse(receipt)).toEqual(receipt);
});

it("canonicalizes dialog selections by composite origin and item without loosening the old request", () => {
  const a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const itemId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const first = { originProjectId: a, itemId, version: 1 };
  const second = { originProjectId: b, itemId, version: 2 };
  expect(DialogImportSelectionListSchema.parse([first, second])).toEqual([
    first,
    second,
  ]);
  expect(
    canonicalDialogSelection([
      second,
      first,
      {
        ...first,
        originProjectId: a.toUpperCase(),
        itemId: itemId.toUpperCase(),
      },
    ]),
  ).toEqual({ ok: true, items: [first, second] });
  expect(canonicalDialogSelection([first, { ...first, version: 2 }])).toEqual({
    ok: false,
  });
  for (const input of [
    [],
    Array(501).fill(first),
    [{ ...first, version: 0 }],
    [{ ...first, targetProjectId: b }],
    [{ itemId, version: 1 }],
  ])
    expect(DialogImportSelectionListSchema.safeParse(input).success).toBe(
      false,
    );
  expect(
    LibraryImportRequestSchema.safeParse({
      originProjectId: a,
      operationId: b,
      items: [first],
    }).success,
  ).toBe(false);
});
