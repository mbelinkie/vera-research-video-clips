import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { PlannedDowntime } from "./planned-downtime.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
const admin = { userId: "admin", externalSubject: "verified-subject" };
const friend = { userId: "friend", externalSubject: "other-subject" };
const payload = {
  message: "  Research offline  ",
  endsAt: "2026-12-10T16:00:00-05:00",
};
async function setup(subject: string | undefined = admin.externalSubject) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vera-notice-")));
  roots.push(root);
  let now = Date.parse("2026-12-09T00:00:00Z");
  const make = () => new PlannedDowntime(root, subject, () => now);
  return {
    root,
    make,
    store: make(),
    advance: (value: number) => {
      now = value;
    },
  };
}
it("persists private state with revision changes, exact expiry and durable removal", async () => {
  const { root, make, store, advance } = await setup();
  expect(await store.project(friend)).toEqual({
    canManage: false,
    notice: null,
  });
  const { notice } = await store.set(admin, payload);
  expect(notice).toMatchObject({
    message: "Research offline",
    endsAt: "2026-12-10T21:00:00.000Z",
  });
  expect(await make().project(friend)).toEqual({ canManage: false, notice });
  expect(
    await new PlannedDowntime(root, undefined, () =>
      Date.parse("2026-12-09T00:00:00Z"),
    ).project(admin),
  ).toEqual({ canManage: false, notice });
  const path = join(root, "state", "planned-downtime.json");
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  const revised = await store.set(admin, payload);
  expect(revised.notice?.revision).not.toBe(notice?.revision);
  advance(Date.parse(payload.endsAt));
  expect((await make().project(friend)).notice).toBeNull();
  await store.remove(admin);
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    version: 1,
    notice: null,
  });
});
it("rejects unrelated and missing admin authority before writes; refuses malformed time", async () => {
  const { root, store } = await setup();
  expect(() => store.set(friend, payload)).toThrow("not permitted");
  expect(() => store.remove({ ...admin, userId: "" })).toThrow("not permitted");
  const missing = new PlannedDowntime(root, undefined);
  expect(() => missing.set(admin, payload)).toThrow("not permitted");
  for (const endsAt of [
    "tomorrow",
    "2026-12-10T16:00:00",
    "2026-02-30T16:00:00Z",
    "2020-01-01T00:00:00Z",
  ]) {
    await expect(store.set(admin, { ...payload, endsAt })).rejects.toThrow();
  }
  await expect(
    store.set(admin, { ...payload, message: " " }),
  ).rejects.toThrow();
  await expect(store.set(admin, { ...payload, admin: true })).rejects.toThrow();
  expect((await store.project(admin)).notice).toBeNull();
});
it("serializes changes, and never overwrites corrupt state", async () => {
  const { root, store } = await setup();
  await Promise.all([store.set(admin, payload), store.remove(admin)]);
  expect((await store.project(friend)).notice).toBeNull();
  const path = join(root, "state", "planned-downtime.json");
  await writeFile(path, "broken");
  expect(await store.project(admin)).toEqual({
    canManage: true,
    notice: null,
    unavailable: true,
  });
  await expect(store.set(admin, payload)).rejects.toThrow("unavailable");
  expect(await readFile(path, "utf8")).toBe("broken");
});
