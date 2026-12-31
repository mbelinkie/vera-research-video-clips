import { expect, it } from "vitest";
import {
  activeNotice,
  downtimeMenuSubtitle,
  noticeCommand,
  visibleNotice,
} from "./planned-downtime.tsx";

const now = Date.parse("2026-12-09T12:00:00Z");
it("validates exact future time, explicit zone and message", () => {
  expect(noticeCommand(" ", "", now)).toEqual({
    error: "Write the message people will see.",
  });
  for (const value of [
    "tomorrow",
    "2026-12-10T16:00:00",
    "2026-12-09T12:00:00Z",
  ]) {
    expect(noticeCommand("offline", value, now)).toHaveProperty("error");
  }
  expect(noticeCommand(" offline ", "2026-12-10T16:00:00-05:00", now)).toEqual({
    command: { message: "offline", endsAt: "2026-12-10T16:00:00-05:00" },
  });
});
it("hides only the notice this person dismissed, and expires at the exact instant", () => {
  const notice = {
    message: "offline",
    endsAt: "2026-12-09T12:00:00Z",
    revision: "revision1",
  };
  expect(activeNotice(notice, now - 1)).toBe(notice);
  expect(activeNotice(notice, now)).toBeNull();
  const mine = (dismissedRevision?: string) =>
    visibleNotice(
      {
        canManage: false,
        notice,
        ...(dismissedRevision ? { dismissedRevision } : {}),
      },
      now - 1,
    );
  expect(mine()).toBe(notice);
  expect(mine("revision1")).toBeNull();
  // Dismissing an earlier notice does not hide this one.
  expect(mine("revision0")).toBe(notice);
});

it("only the host-authorized projection exposes the downtime item", () => {
  const notice = {
    message: "offline",
    endsAt: "2026-12-10T12:00:00Z",
    revision: "revision1",
  };
  expect(downtimeMenuSubtitle(undefined, now)).toBeUndefined();
  expect(
    downtimeMenuSubtitle({ canManage: false, notice }, now),
  ).toBeUndefined();
  expect(
    downtimeMenuSubtitle(
      { canManage: false, notice: null, unavailable: true },
      now,
    ),
  ).toBeUndefined();
  expect(
    downtimeMenuSubtitle(
      { canManage: true, notice, dismissedRevision: notice.revision },
      now,
    ),
  ).toBe("On now: offline");
  expect(
    downtimeMenuSubtitle({ canManage: true, notice, unavailable: true }, now),
  ).toBe("Notice unavailable.");
  expect(
    downtimeMenuSubtitle(
      { canManage: true, notice },
      Date.parse(notice.endsAt),
    ),
  ).toBe("Shown to everyone in VERA. Only you see this item.");
  expect(downtimeMenuSubtitle({ canManage: true, notice: null }, now)).toBe(
    "Shown to everyone in VERA. Only you see this item.",
  );
});
