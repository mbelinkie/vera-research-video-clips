import { expect, it } from "vitest";
import {
  ENROLLMENT_STATUS_SECONDS,
  MemoryEnrollmentStatusStore,
} from "./enrollment-status.ts";

const invite = {
  kind: "invitation",
  id: "invite-one",
  subject: "discord:123",
} as const;
const request = {
  kind: "discord_request",
  id: "request-two",
  subject: "discord:456",
} as const;

it("binds the status selector to a distinct credential and exact receipt", () => {
  const store = new MemoryEnrollmentStatusStore();
  const first = store.issue(invite, undefined)!;
  const second = store.issue(request, undefined)!;
  expect(store.lookup(first.credential, first.selector)).toEqual(invite);
  expect(store.lookup(second.credential, second.selector)).toEqual(request);
  expect(store.lookup(undefined, first.selector)).toBeUndefined();
  expect(store.lookup(second.credential, first.selector)).toBeUndefined();
  expect(store.lookup(first.credential, second.selector)).toBeUndefined();
});

it("rotates browser scope, expires credentials, and bounds retained entries", () => {
  let now = 100;
  const store = new MemoryEnrollmentStatusStore(() => now, 1);
  const first = store.issue(invite, undefined)!;
  expect(store.issue(request, undefined)).toBeUndefined();
  const second = store.issue(request, first.credential)!;
  expect(store.lookup(first.credential, first.selector)).toBeUndefined();
  expect(store.lookup(second.credential, second.selector)).toEqual(request);
  now += ENROLLMENT_STATUS_SECONDS * 1000;
  expect(store.lookup(second.credential, second.selector)).toBeUndefined();
  const third = store.issue(invite, undefined)!;
  store.revoke(third.credential);
  expect(store.lookup(third.credential, third.selector)).toBeUndefined();
});
