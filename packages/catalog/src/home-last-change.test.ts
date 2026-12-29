// Who Home says last changed Research (#1103), through the real writes. A name
// always goes with the time of that person's own act.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import {
  CreateItemRequestSchema,
  CreateSourceRequestSchema,
  UpdateItemRequestSchema,
  type AuthenticatedActor,
} from "@research-video/contracts";
import { EditPageRequestSchema } from "@research-video/contracts/page-library";
import { currentExportWorkerAdvertisement } from "@research-video/export-settings";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { confirmRightsBasis } from "../../../tests/fixtures/rights-basis.ts";
import { SharedProjectCatalog } from "./index.ts";

let database: PGlite;
let catalog: SharedProjectCatalog;
let project: string;
let alice: AuthenticatedActor, bob: AuthenticatedActor, carol: typeof bob;
let clock: number;
/** Give each act a distinct timestamp without expiring a worker registration. */
const act = async <T>(run: () => Promise<T>) => {
  clock += 1_000;
  return { done: await run(), at: new Date(clock).toISOString() };
};
beforeEach(async () => {
  clock = Date.parse("2026-12-20T09:00:00Z");
  database = await createMigratedCloudTestDatabase();
  catalog = new SharedProjectCatalog(
    database,
    new MemoryTranscriptObjectStore(),
    () => new Date(clock),
  );
  const person = async (name: string) => {
    const actor = { userId: randomUUID(), externalSubject: "fixture:" + name };
    await catalog.registerUser(actor, name);
    return actor;
  };
  [alice, bob, carol] = [
    await person("Alice"),
    await person("Bob"),
    await person("Carol"),
  ];
  project = (await catalog.createProject(alice, { name: "Harbor" })).id;
  for (const { userId } of [bob, carol])
    await inviteAndAcceptFixtureMember(
      catalog,
      alice,
      project,
      userId,
      "editor",
    );
});
afterEach(() => database.close());

const home = async (reader: AuthenticatedActor) => {
  const state = await catalog.getOwnHomeState(reader, true);
  const row = state.projects.find(({ projectId }) => projectId === project)!;
  return [row.researchUpdated, row.researchLastChange];
};
const open = async (reader: AuthenticatedActor) => {
  const { admissionEpoch } = await catalog.getOwnMembership(reader, project);
  await catalog.recordOwnResearchOpened(reader, project, {
    mode: "research",
    admissionEpoch,
  });
};
const by = (name: string, at: string) => ({ who: "member", name, at });
const range = {
  selectionType: "player_time_range" as const,
  sourceStartMs: 10_000,
  sourceEndMs: 12_000,
  exportStartMs: 9_500,
  exportEndMs: 12_500,
  origin: "manual_player" as const,
  speechStatus: "speech" as const,
};
const words = {
  text: "Synthetic words",
  trackId: randomUUID(),
  timingPrecision: "cue" as const,
};
/** Only a clip with its transcript's words can be exported. */
const spoken = {
  selection: {
    ...words,
    transcriptVersion: 1,
    firstSegmentId: randomUUID(),
    lastSegmentId: randomUUID(),
    transcriptStartMs: 10_000,
    transcriptEndMs: 12_000,
    exportStartMs: 9_500,
    exportEndMs: 12_500,
  },
  languageEvidence: {
    schemaVersion: 2 as const,
    native: {
      ...words,
      role: "native" as const,
      language: "en",
      trackVersion: 1,
    },
    english: {
      ...words,
      role: "english" as const,
      language: "en",
      trackVersion: 1,
    },
  },
};
const logClip = (
  who: AuthenticatedActor,
  picked: typeof spoken | { selection: typeof range } = { selection: range },
) =>
  act(() =>
    catalog.createClipCandidate(who, project, {
      idempotencyKey: randomUUID(),
      video: {
        youtubeVideoId: "M7lc1UVf-VE",
        canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
        title: "Synthetic",
      },
      ...picked,
      notes: "",
      tags: [],
    }),
  );

const queueExport = async (clip: string) => {
  await confirmRightsBasis(catalog, alice, project);
  const settingsSelection = {
    base: "application_default" as const,
    overrides: {},
  };
  const preview = await catalog.previewProjectExportSettings(alice, project, {
    sourceLanguageClass: "confirmed_english",
    selection: settingsSelection,
  });
  return act(() =>
    catalog.createClipExport(alice, project, clip, {
      idempotencyKey: "export",
      requestOrigin: "clip_library",
      sourceLanguageClass: "confirmed_english",
      settingsSelection,
      expectedResolutionFingerprint: preview.snapshot.resolutionFingerprint!,
      sourceRights: {
        schemaVersion: 1,
        source: "youtube",
        youtubeVideoId: "M7lc1UVf-VE",
        disclosureVersion: 1,
        confirmation: "authorized_to_process",
      },
    }),
  );
};

it("1103 keeps a clip's own author and editor when somebody else exports it", async () => {
  const logged = await logClip(bob, spoken);
  const clip = logged.done.id;
  expect(await home(alice)).toEqual([true, by("Bob", logged.at)]);
  await open(alice);

  const edited = await act(() =>
    catalog.updateClipCandidate(carol, project, clip, {
      expectedVersion: 1,
      notes: "Tide lights",
      tags: [],
    }),
  );
  expect(await home(alice)).toEqual([true, by("Carol", edited.at)]);
  expect(await home(carol)).toEqual([true, by("Bob", logged.at)]);
  await open(alice);

  const expected = [false, by("Carol", edited.at)];
  const { done: request } = await queueExport(clip);
  expect((await catalog.getClipCandidate(alice, project, clip)).version).toBe(
    3,
  );
  expect(await home(alice)).toEqual(expected);
  await act(() =>
    catalog.cancelLoggedExport(alice, project, request.id, {
      idempotencyKey: "cancel",
    }),
  );
  expect((await catalog.getClipCandidate(alice, project, clip)).version).toBe(
    4,
  );
  expect(await home(alice)).toEqual(expected);
  expect(await home(bob)).toEqual([true, by("Carol", edited.at)]);
});

it("keeps the edit time when an export queued before the edit starts", async () => {
  const { done: clip } = await logClip(bob, spoken);
  await queueExport(clip.id);
  await open(alice);
  const edited = await act(() =>
    catalog.updateClipCandidate(carol, project, clip.id, {
      expectedVersion: 2,
      notes: "Edited while queued",
      tags: [],
    }),
  );

  const workerId = randomUUID();
  await catalog.registerExportWorker(alice, {
    workerId,
    epoch: 1,
    ...currentExportWorkerAdvertisement({
      ffmpegVersion: "8.1.2",
      encoders: ["libx264", "mov_text"],
      muxers: ["mp4"],
      filters: ["scale", "fps"],
    }),
  });
  const worker = { workerId, workerEpoch: 1 };
  const { delivery } = await catalog.claimLoggedExportDelivery(alice, worker);
  const execution = {
    ...worker,
    deliveryId: delivery!.deliveryId,
    generation: delivery!.generation,
    reservationToken: delivery!.reservationToken,
  };
  await catalog.acceptLoggedExportDelivery(alice, execution);
  const started = await act(() =>
    catalog.startLoggedExportExecution(alice, execution),
  );
  expect(started.done.status).toBe("started");
  expect(await catalog.getClipCandidate(alice, project, clip.id)).toMatchObject(
    {
      version: edited.done.version,
      exportStatus: "processing",
      updatedAt: started.at,
    },
  );
  expect(await home(alice)).toEqual([true, by("Carol", edited.at)]);
});

it("1103 names whoever set a clip's new range or deleted a comment, not its author", async () => {
  const { done: clip } = await logClip(bob);
  const comment = await act(() =>
    catalog.createClipComment(bob, project, clip.id, {
      idempotencyKey: "comment",
      body: "Too long",
    }),
  );
  expect(await home(carol)).toEqual([true, by("Bob", comment.at)]);
  const deleted = await act(() =>
    catalog.moderateClipComment(alice, project, clip.id, comment.done.id, {
      idempotencyKey: "moderate",
      expectedVersion: 1,
    }),
  );
  expect(await home(carol)).toEqual([true, by("Alice", deleted.at)]);
  const current = await catalog.getClipCandidate(alice, project, clip.id);
  const revised = await act(() =>
    catalog.reviseClipRange(carol, project, clip.id, {
      expectedVersion: current.version,
      selection: { ...range, exportEndMs: 13_000 },
    }),
  );
  expect(await home(bob)).toEqual([true, by("Carol", revised.at)]);
});

it("1103 names the editor of a Library item and of a saved page", async () => {
  const lib = catalog.library;
  const { done: source } = await act(() =>
    lib.createSource(
      bob,
      project,
      CreateSourceRequestSchema.parse({
        kind: "web_page",
        bibliography: {
          url: { value: "https://example.org/page", state: "confirmed" },
        },
      }),
    ),
  );
  const quote = await act(() =>
    lib.createItem(
      bob,
      project,
      CreateItemRequestSchema.parse({
        sourceId: source.id,
        kind: "quote",
        content: { text: "Synthetic quote" },
      }),
    ),
  );
  expect(await home(alice)).toEqual([true, by("Bob", quote.at)]);
  const noted = await act(() =>
    lib.updateItem(
      carol,
      project,
      quote.done.id,
      UpdateItemRequestSchema.parse({
        expectedVersion: quote.done.version,
        notes: "Check the date",
      }),
    ),
  );
  expect(await home(alice)).toEqual([true, by("Carol", noted.at)]);

  const capture = await lib.retainPageCapture(
    bob,
    project,
    source.id,
    source.version,
    {
      bytes: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
        "base64",
      ),
      width: 1,
      height: 1,
      intendedPageExtent: true,
    },
  );
  const page = await act(() =>
    lib.createPage(bob, project, source.id, {
      capture,
      expectedSourceVersion: source.version,
      idempotencyKey: "create",
    }),
  );
  expect(await home(alice)).toEqual([true, by("Bob", page.at)]);
  const grouped = await act(() =>
    lib.editPage(
      carol,
      project,
      page.done.id,
      EditPageRequestSchema.parse({
        expected: page.done.head,
        idempotencyKey: "edit",
        edit: { kind: "add_group", groupId: randomUUID(), name: "First" },
      }),
    ),
  );
  expect(await home(alice)).toEqual([true, by("Carol", grouped.at)]);
  expect(await home(bob)).toEqual([true, by("Carol", grouped.at)]);
});

it("only the latest manual range per clip counts as a Home update", async () => {
  const { done: clip } = await logClip(alice);
  await open(alice);
  const prior = await act(() =>
    catalog.reviseClipRange(bob, project, clip.id, {
      expectedVersion: clip.version,
      selection: { ...range, exportEndMs: 13_000 },
    }),
  );
  const current = await act(() =>
    catalog.reviseClipRange(alice, project, clip.id, {
      expectedVersion: prior.done.version,
      selection: { ...range, exportEndMs: 14_000 },
    }),
  );
  expect(await home(alice)).toEqual([false, { who: "you", at: current.at }]);
});
