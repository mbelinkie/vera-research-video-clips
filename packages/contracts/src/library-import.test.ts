import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  canonicalImportSelection,
  canonicalDialogSelection,
  DialogImportSelectionListSchema,
  DialogImportRequestSchema,
  DialogImportReceiptSchema,
  DialogImportStatusSchema,
  LibraryImportCommandSchema,
  LibraryImportRequestSchema,
  LibraryImportProvenanceSchema,
  LibraryImportOriginSchema,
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
  const snapshots = {
    ...provenance,
    importerDisplayName: "Import Person",
    originalLoggerDisplayName: "Original Person",
    originalLoggedAt: "2026-12-01T09:00:00.000Z",
  };
  expect(LibraryImportProvenanceSchema.parse(snapshots)).toEqual(snapshots);
  expect(
    LibraryImportProvenanceSchema.safeParse({
      ...provenance,
      originalLoggerDisplayName: "Original Person",
    }).success,
  ).toBe(false);
  expect(
    LibraryImportProvenanceSchema.safeParse({
      ...provenance,
      currentProjectName: "Live name",
    }).success,
  ).toBe(false);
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

it("RS#292 dialog commands and receipts are strict and account for every outcome", () => {
  const originProjectId = randomUUID();
  const targetProjectId = randomUUID();
  const operationId = randomUUID();
  const items = Array.from({ length: 4 }, () => ({
    originProjectId,
    itemId: randomUUID(),
    version: 1,
  }));
  const request = { kind: "dialog", operationId, items };
  expect(LibraryImportCommandSchema.parse(request)).toEqual(request);
  expect(LibraryImportRequestSchema.safeParse(request).success).toBe(false);
  expect(
    DialogImportRequestSchema.safeParse({ ...request, originProjectId })
      .success,
  ).toBe(false);
  expect(
    DialogImportRequestSchema.safeParse({
      ...request,
      items: Array(501).fill(items[0]),
    }).success,
  ).toBe(false);
  const identities = items.map(({ itemId }) => ({
    originProjectId,
    originItemId: itemId,
    requestedVersion: 1,
  }));
  const firstTargetId = randomUUID();
  const receipt = {
    kind: "dialog",
    operationId,
    targetProjectId,
    importedBy: randomUUID(),
    importedAt: "2026-12-29T10:00:00Z",
    imported: 1,
    already: 1,
    deleted: 1,
    unavailable: 1,
    changed: 1,
    items: [
      {
        ...identities[0]!,
        status: "imported",
        originVersion: 2,
        targetItemId: firstTargetId,
        targetVersion: 1,
      },
      {
        ...identities[1]!,
        status: "already",
        originVersion: 3,
        targetItemId: randomUUID(),
        targetVersion: 5,
      },
      { ...identities[2]!, status: "deleted" },
      { ...identities[3]!, status: "unavailable" },
    ],
  };
  expect(DialogImportReceiptSchema.parse(receipt)).toEqual(receipt);
  expect(
    DialogImportStatusSchema.parse({ status: "committed", receipt }),
  ).toEqual({ status: "committed", receipt });
  expect(DialogImportStatusSchema.parse({ status: "unknown" })).toEqual({
    status: "unknown",
  });
  for (const invalid of [
    { ...receipt, changed: 2 },
    { ...receipt, deleted: 0 },
    { ...receipt, targetProjectId: originProjectId },
    {
      ...receipt,
      items: [receipt.items[0], receipt.items[0], ...receipt.items.slice(2)],
    },
    {
      ...receipt,
      items: [
        receipt.items[0],
        { ...receipt.items[1], targetItemId: firstTargetId },
        ...receipt.items.slice(2),
      ],
    },
    {
      ...receipt,
      items: [
        ...receipt.items.slice(0, 2),
        { ...receipt.items[2], targetItemId: randomUUID() },
        receipt.items[3],
      ],
    },
    {
      ...receipt,
      items: [
        { ...receipt.items[0], requestedVersion: 3 },
        ...receipt.items.slice(1),
      ],
    },
  ])
    expect(DialogImportReceiptSchema.safeParse(invalid).success).toBe(false);
});

it("keeps live resolution separate and rejects live metadata on unavailable responses", () => {
  const identity = {
    projectId: randomUUID(),
    itemId: randomUUID(),
    originProjectId: randomUUID(),
    originItemId: randomUUID(),
    originVersion: 1,
  };
  const unavailable = { ...identity, access: "unavailable" };
  const member = {
    ...identity,
    access: "member",
    currentProjectName: "Renamed",
  };
  const archived = { ...identity, access: "archived" };
  expect(LibraryImportOriginSchema.parse(archived)).toEqual(archived);
  expect(
    LibraryImportOriginSchema.safeParse({
      ...archived,
      currentProjectName: "Private",
    }).success,
  ).toBe(false);
  expect(LibraryImportOriginSchema.parse(unavailable)).toEqual(unavailable);
  expect(LibraryImportOriginSchema.parse(member)).toEqual(member);
  expect(
    LibraryImportOriginSchema.safeParse({
      ...unavailable,
      currentProjectName: "Private",
    }).success,
  ).toBe(false);
  expect(
    LibraryImportOriginSchema.safeParse({ ...identity, access: "member" })
      .success,
  ).toBe(false);
});
