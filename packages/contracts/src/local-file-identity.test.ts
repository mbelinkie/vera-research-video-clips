import { expect, it } from "vitest";
import {
  LocalFileIdentitySchema,
  LocalFileVisualRegistrationSchema,
  sameLocalFile,
} from "./local-file-identity.ts";

const identity = { sha256: "a".repeat(64), byteSize: 42 };

it("uses both parts of content identity and rejects private locator fields", () => {
  expect(sameLocalFile(identity, { ...identity })).toBe(true);
  expect(sameLocalFile(identity, { ...identity, byteSize: 41 })).toBe(false);
  expect(sameLocalFile(identity, { ...identity, sha256: "b".repeat(64) })).toBe(
    false,
  );
  expect(
    LocalFileIdentitySchema.safeParse({ ...identity, path: "/private/file" })
      .success,
  ).toBe(false);
});

it("accepts only derivative fields in the visual registration payload", () => {
  const image = {
    kind: "image",
    title: "Still",
    identity: { ...identity, format: "png" },
    width: 10,
    height: 10,
    thumbnail: "AAAA",
  };
  expect(LocalFileVisualRegistrationSchema.safeParse(image).success).toBe(true);
  for (const extra of [
    { original: "AAAA" },
    { preview: "AAAA" },
    { path: "/private/file" },
  ]) {
    expect(
      LocalFileVisualRegistrationSchema.safeParse({ ...image, ...extra })
        .success,
    ).toBe(false);
  }
});
