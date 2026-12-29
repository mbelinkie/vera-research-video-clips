import { expect, it } from "vitest";
import { digestSecret, secret } from "./flow.ts";
import { MemoryExtensionEnrollmentStore } from "./extension-enrollment.ts";
import { ENROLLMENT_STATUS_SECONDS } from "./enrollment-status.ts";

const first = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const second = "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const source = {
  kind: "invitation",
  id: "invite-one",
  subject: "discord:123",
} as const;

it("binds a single verified receipt to the installation's own credential and extension origin", () => {
  const store = new MemoryExtensionEnrollmentStore();
  const digest = digestSecret(secret());
  const handoff = store.start(first, digest)!;
  expect(store.lookup(first, digest)).toBe("pending");
  expect(store.lookup(second, digest)).toBeUndefined();
  expect(store.lookup(first, digestSecret(handoff))).toBeUndefined();
  expect(store.bind(secret(), source)).toBe(false);
  expect(store.bind(handoff, source)).toBe(true);
  expect(store.bind(handoff, { ...source, id: "another" })).toBe(false);
  expect(store.lookup(first, digest)).toEqual(source);
  expect(store.lookup(second, digest)).toBeUndefined();
  const receipt = store.lookup(first, digest);
  if (!receipt || receipt === "pending") throw Error("missing receipt");
  expect(store.consume(first, digest, { ...source })).toBe(false);
  expect(store.consume(second, digest, receipt)).toBe(false);
  expect(store.consume(first, digest, receipt)).toBe(true);
  expect(store.consume(first, digest, receipt)).toBe(false);
});

it("expires unbound handoffs and bound status, refuses duplicate digests, and fails closed after restart", () => {
  let now = 0;
  const store = new MemoryExtensionEnrollmentStore(() => now, 1);
  const digest = digestSecret(secret());
  const handoff = store.start(first, digest)!;
  expect(store.start(second, digest)).toBeUndefined();
  expect(store.start(first, digestSecret(secret()))).toBeUndefined();
  now += 5 * 60_000;
  expect(store.bind(handoff, source)).toBe(false);
  const next = store.start(first, digest)!;
  expect(store.bind(next, source)).toBe(true);
  expect(
    new MemoryExtensionEnrollmentStore().lookup(first, digest),
  ).toBeUndefined();
  store.revoke(second, digest);
  expect(store.lookup(first, digest)).toEqual(source);
  now += ENROLLMENT_STATUS_SECONDS * 1000;
  expect(store.lookup(first, digest)).toBeUndefined();
});
