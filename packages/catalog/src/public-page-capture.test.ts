import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createRetainedPublicPageCaptureService } from "./public-page-capture.ts";
import {
  fakePageCaptureEngine,
  fixturePdf,
  fixturePng,
} from "../../../tests/fixtures/page-capture/engines/fake/index.ts";
import { captureFixtureUrl } from "../../../tests/fixtures/page-capture/pages.ts";
import {
  findCaptureQuote,
  type PageCapturePiece,
} from "@research-video/contracts";
const verifyFixture = async (piece: PageCapturePiece) => {
  expect(Buffer.from(piece.pdf)).toEqual(
    fixturePdf(piece.geometry.pageBox.width, piece.geometry.pageBox.height),
  );
  expect(Buffer.from(piece.png)).toEqual(
    fixturePng(piece.rasterWidth, piece.rasterHeight),
  );
};
it("runs a full fake request through immutable storage and reads it without an engine", async () => {
  const project = randomUUID(),
    source = randomUUID();
  const store = new MemoryTranscriptObjectStore();
  const service = createRetainedPublicPageCaptureService(
    store,
    [fakePageCaptureEngine()],
  );
  const saved = await service.captureAndSave(project, source, {
    url: captureFixtureUrl("long"),
    widthPoints: 600,
    quote: {
      text: "element",
      surroundingWords: { before: "Deep", after: "there" },
    },
  });
  if (saved.status !== "saved") throw new Error("fixture refused");
  const offline = createRetainedPublicPageCaptureService(store, []);
  const read = await offline.read(project, source, saved.pin);
  expect(read.engine).toEqual({ name: "fixture", version: "1" });
  expect(read.observation.top.geometry.pageBox.height).toBe(8000);
  expect(
    findCaptureQuote(read.observation.passage!.words, {
      text: "element",
      surroundingWords: { before: "Deep", after: "there" },
    }),
  ).toHaveLength(1);
  expect(
    await store.list(
      `projects/${project}/public-page-captures/${source}/${saved.pin.captureId}/`,
    ),
  ).toHaveLength(5);
  await expect(
    offline.read(project, source, {
      ...saved.pin,
      digest: "sha256:" + "0".repeat(64),
    }),
  ).rejects.toThrow("could not be verified");
  await expect(offline.read(project, randomUUID(), saved.pin)).rejects.toThrow(
    "could not be verified",
  );
});
it("does not publish a manifest for an engine refusal", async () => {
  const store = new MemoryTranscriptObjectStore();
  const service = createRetainedPublicPageCaptureService(
    store,
    [fakePageCaptureEngine()],
    verifyFixture,
  );
  expect(
    await service.captureAndSave(randomUUID(), randomUUID(), {
      url: captureFixtureUrl("blocked-frame"),
      widthPoints: 600,
    }),
  ).toEqual({ status: "refused", reason: "blocked_address" });
  expect(await store.list("projects/")).toEqual([]);
});
