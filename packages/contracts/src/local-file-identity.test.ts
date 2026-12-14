import { expect, it } from "vitest";
import {
  LocalFileIdentitySchema,
  LocalFilePickRequestSchema,
  LocalFileSelectionReceiptSchema,
  LocalFileCommitRequestSchema,
  LocalFileDiscardRequestSchema,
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

it("allows only typed project and receipt inputs, never a renderer-provided file path", () => {
  const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee42";
  const token = "019fbb95-cd76-7920-93fa-e23ba755ee43";
  expect(LocalFilePickRequestSchema.parse({ projectId })).toEqual({
    projectId,
  });
  expect(
    LocalFilePickRequestSchema.safeParse({ projectId, path: "/private/file" })
      .success,
  ).toBe(false);
  expect(
    LocalFilePickRequestSchema.safeParse({ projectId, sourceId: token })
      .success,
  ).toBe(false);
  for (const schema of [
    LocalFileCommitRequestSchema,
    LocalFileDiscardRequestSchema,
  ]) {
    expect(schema.parse({ projectId, token })).toEqual({ projectId, token });
    expect(
      schema.safeParse({ projectId, token, path: "/private/file" }).success,
    ).toBe(false);
    expect(schema.safeParse({ projectId, token: "invalid" }).success).toBe(
      false,
    );
    expect(schema.safeParse({ projectId }).success).toBe(false);
  }
  expect(
    LocalFileSelectionReceiptSchema.parse({ token, name: "音声.wav" }),
  ).toEqual({ token, name: "音声.wav" });
  for (const name of [
    "",
    "/private/file",
    "dir\\file",
    "bad\u0000name",
    "a".repeat(1025),
  ]) {
    expect(
      LocalFileSelectionReceiptSchema.safeParse({ token, name }).success,
    ).toBe(false);
  }
  expect(
    LocalFileSelectionReceiptSchema.safeParse({
      token,
      name: "file.wav",
      path: "/private/file",
    }).success,
  ).toBe(false);
});
