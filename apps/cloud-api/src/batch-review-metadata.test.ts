import { randomUUID } from "node:crypto";
import { BatchOptionsSchema } from "@research-video/contracts";
import { describe, expect, it } from "vitest";
import { BatchReviewMetadata, reviewScope } from "./batch-review-metadata.ts";

const actor = { userId: randomUUID(), externalSubject: "fixture:reviewer" };
const projectId = randomUUID();
const inputs = ["ReadyVideo1", "OtherVideo1"];
const options = BatchOptionsSchema.parse({});
const scope = reviewScope(actor, projectId, inputs, options);
const video = {
  videoId: inputs[0]!,
  title: "Generated title",
  durationMs: 9000,
};
const metadata = () => new Map([[video.videoId, { ...video }]]);

describe("batch review metadata", () => {
  it("binds the receipt to actor, subject, project, input order and resolved options", () => {
    const cache = new BatchReviewMetadata();
    const id = cache.put(scope, metadata());
    expect(id).toBeDefined();
    expect(cache.get(id, scope)).toEqual(metadata());
    for (const changed of [
      reviewScope(
        { ...actor, userId: randomUUID() },
        projectId,
        inputs,
        options,
      ),
      reviewScope(
        { ...actor, externalSubject: "fixture:other" },
        projectId,
        inputs,
        options,
      ),
      reviewScope(actor, randomUUID(), inputs, options),
      reviewScope(actor, projectId, [...inputs].reverse(), options),
      reviewScope(actor, projectId, ["ReadyVideo1"], options),
      reviewScope(
        actor,
        projectId,
        ["https://youtu.be/ReadyVideo1", inputs[1]!],
        options,
      ),
      reviewScope(actor, projectId, inputs, {
        ...options,
        sourcePolicy: "force-generate",
      }),
      reviewScope(actor, projectId, inputs, {
        ...options,
        translationConsent: {
          provider: "fixture",
          disclosureVersion: 1,
          transcriptTextTransferAccepted: true,
        },
      }),
    ])
      expect(cache.get(id, changed)).toBeUndefined();
    expect(
      reviewScope(
        actor,
        projectId,
        inputs.map((input) => " " + input + " "),
        { ...options },
      ),
    ).toBe(scope);
    expect(cache.get(id, scope)).toEqual(metadata());
  });

  it("expires at the exact TTL boundary and does not share snapshots across instances", () => {
    let now = 10;
    const cache = new BatchReviewMetadata(() => now, 20, 2);
    const id = cache.put(scope, metadata());
    now = 29;
    expect(cache.get(id, scope)).toEqual(metadata());
    expect(new BatchReviewMetadata().get(id, scope)).toBeUndefined();
    now = 30;
    expect(cache.get(id, scope)).toBeUndefined();
  });

  it("bounds entries, does not store empty metadata, and isolates mutable data", () => {
    const cache = new BatchReviewMetadata(() => 0, 20, 2);
    const original = metadata();
    const first = cache.put(scope, original);
    original.get(video.videoId)!.title = "Mutated";
    expect(cache.get(first, scope)).toEqual(metadata());
    cache.get(first, scope)!.get(video.videoId)!.title = "Also mutated";
    expect(cache.get(first, scope)).toEqual(metadata());
    expect(cache.put(scope, new Map())).toBeUndefined();
    expect(cache.get(undefined, scope)).toBeUndefined();
    expect(cache.get(randomUUID(), scope)).toBeUndefined();
    const second = cache.put(scope, metadata());
    const third = cache.put(scope, metadata());
    expect(cache.get(first, scope)).toBeUndefined();
    expect(cache.get(second, scope)).toEqual(metadata());
    expect(cache.get(third, scope)).toEqual(metadata());
  });
});
