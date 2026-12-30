import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  canonicalImportSelection,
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
